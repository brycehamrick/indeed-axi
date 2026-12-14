import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { AxiError } from "axi-sdk-js";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { acquireLock, isPidAlive, profileDir, releaseLock } from "./session.js";
import {
  describeTarget,
  displayEndpoint,
  errorDetail,
  resolvePlaywrightBrowser,
  usesManagedBuild,
  type AttachTarget,
  type BrowserTarget,
  type ExtensionTarget,
  type LaunchTarget,
} from "./target.js";

/**
 * The browser daemon: one headed browser shared by every CLI command.
 *
 * Which browser, and whether it is launched or one the user already has
 * running, is decided by the Playwright CLI config (see target.ts):
 *
 * - launch (default): a browser indeed-axi starts detached on the persistent
 *   Indeed profile with a local CDP port. Commands connect over CDP and
 *   disconnect when done; only `browser close` (or auth logout) stops it.
 * - attach / extension: the user's own browser, already running. A small
 *   holder process makes the connection (over CDP, or through the Playwright
 *   extension after an approval in that browser), opens exactly one tab of
 *   its own, and re-shares the browser on a local endpoint the commands
 *   connect to. `browser close` ends that tab and the connection - the
 *   browser keeps running, and every other tab is left alone.
 *
 * Why a daemon: interactive browsing (snapshot -> click -> fill) needs the
 * page to survive between processes; refs from a snapshot must stay valid
 * for the next command. One browser at a time, headed - never a tab the
 * user already had.
 */

export type DaemonMode = "launch" | "attach" | "extension";

export interface DaemonState {
  /** Absent on state files written before modes existed: a launched browser. */
  mode?: DaemonMode;
  /** launch: DevTools port of the browser indeed-axi started. */
  port?: number;
  /** attach/extension: endpoint the holder bound the browser to. */
  endpoint?: string;
  /** launch: the browser process; otherwise the holder process behind the connection. */
  pid: number;
  startedAt: string;
  /** attach/extension: Playwright's guid for the one tab that is ours, in the user's browser. */
  tab?: string;
  browser?: DaemonBrowserInfo;
}

/** How the running browser was picked and reached, for notices and status. */
export interface DaemonBrowserInfo {
  mode: DaemonMode;
  label: string;
  /** The Playwright setting that selected the browser. */
  source: string;
  channel?: string;
  /** An explicit executable from the Playwright config. */
  executablePath?: string;
  /** launch: the binary actually running (resolved from the channel when not explicit). */
  binary?: string;
  /** attach: the CDP endpoint, with any credentials removed. */
  endpoint?: string;
  /** extension: the profile directory the connection is made through, when not the channel's default. */
  userDataDir?: string;
  /** extension: the profile inside userDataDir that carries the extension. */
  profileDirName?: string;
  /** Engine version reported by the browser, when available. */
  version?: string;
}

export function daemonMode(state: DaemonState): DaemonMode {
  return state.mode ?? "launch";
}

export function daemonStatePath(stateDir: string): string {
  return join(stateDir, "browser-daemon.json");
}

export function readDaemonState(stateDir: string): DaemonState | null {
  const path = daemonStatePath(stateDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DaemonState>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      typeof parsed.startedAt === "string" &&
      (daemonMode(parsed as DaemonState) === "launch"
        ? typeof parsed.port === "number"
        : typeof parsed.endpoint === "string")
    ) {
      return parsed as DaemonState;
    }
  } catch {
    // fall through: corrupt state is treated as absent
  }
  return null;
}

export function writeDaemonState(stateDir: string, state: DaemonState): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(daemonStatePath(stateDir), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function deleteDaemonState(stateDir: string): void {
  const path = daemonStatePath(stateDir);
  if (existsSync(path)) rmSync(path);
}

/** The browser description recorded with the daemon state. */
export function daemonBrowserInfo(
  target: BrowserTarget,
  extra: { binary?: string; version?: string } = {},
): DaemonBrowserInfo {
  const described = describeTarget(target);
  return {
    mode: target.kind,
    label: target.label,
    source: target.source,
    ...(described["channel"] !== undefined ? { channel: described["channel"] as string } : {}),
    ...(described["executable_path"] !== undefined ? { executablePath: described["executable_path"] as string } : {}),
    ...(target.kind === "attach" ? { endpoint: displayEndpoint(target.endpoint) } : {}),
    ...(target.kind === "extension"
      ? {
          ...(target.userDataDir ? { userDataDir: target.userDataDir } : {}),
          ...(target.profileDirName ? { profileDirName: target.profileDirName } : {}),
        }
      : {}),
    ...(extra.binary ? { binary: extra.binary } : {}),
    ...(extra.version ? { version: extra.version } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Liveness                                                             */
/* ------------------------------------------------------------------ */

export interface EndpointProbe {
  ok: boolean;
  browserVersion?: string;
}

/** DevTools endpoint of a launched browser: a cheap HTTP check, no Playwright connection. */
export async function defaultProbeEndpoint(port: number): Promise<EndpointProbe> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as { Browser?: unknown };
    return {
      ok: true,
      browserVersion: typeof body.Browser === "string" ? body.Browser : undefined,
    };
  } catch {
    return { ok: false };
  }
}

export type ProbeDaemon = (state: DaemonState) => Promise<EndpointProbe>;

/**
 * A launched browser answers on its DevTools port. For an attached browser
 * the holder process is the daemon: it exits the moment the browser
 * disconnects, so its pid says whether the connection is still up.
 */
export const defaultProbe: ProbeDaemon = async (state) => {
  if (daemonMode(state) !== "launch") {
    if (!isPidAlive(state.pid)) return { ok: false };
    return { ok: true, ...(state.browser?.version ? { browserVersion: state.browser.version } : {}) };
  }
  return state.port === undefined ? { ok: false } : defaultProbeEndpoint(state.port);
};

/* ------------------------------------------------------------------ */
/* Executable resolution (launch mode)                                  */
/* ------------------------------------------------------------------ */

export interface ExecutableResolvers {
  /** Playwright's own build: the default, and the `chromium` channels. */
  bundledPath?: () => string | null;
  /** A named Chromium channel's installed binary, when on disk. */
  channelPath?: (channel: string) => string | null;
}

/** Playwright-managed chromium executable, when actually on disk. */
export const defaultBundledPath: NonNullable<ExecutableResolvers["bundledPath"]> = () => {
  try {
    const bundled = chromium.executablePath();
    return bundled && existsSync(bundled) ? bundled : null;
  } catch {
    return null; // not installed
  }
};

/**
 * A Chromium channel's binary (chrome, msedge, ...), located the way
 * playwright-cli locates it - through Playwright's registry. Feature-detected:
 * an older playwright-core without it simply reports "not found".
 */
export const defaultChannelPath: NonNullable<ExecutableResolvers["channelPath"]> = (channel) => {
  try {
    const bundle = createRequire(import.meta.url)("playwright-core/lib/coreBundle") as
      | typeof import("playwright-core/lib/coreBundle")
      | undefined;
    return bundle?.registry?.registry?.findExecutable?.(channel)?.executablePath() || null;
  } catch {
    return null;
  }
};

/**
 * The binary the daemon spawns for a launch target: whatever the Playwright
 * CLI config selects. Fails loud with the fix when it is not installed -
 * there is no fallback to another browser.
 */
export function launchExecutable(target: LaunchTarget, resolvers: ExecutableResolvers = {}): string {
  if (target.executablePath) return target.executablePath; // validated when the config was read
  const channel = target.channel;
  if (channel === undefined || usesManagedBuild(channel)) {
    const bundled = (resolvers.bundledPath ?? defaultBundledPath)();
    if (bundled) return bundled;
    throw new AxiError(`${target.label} is not installed`, "LAUNCH_ERROR", [
      "Run `npx playwright-core install chromium` to install it, or",
      'Select another browser for Playwright, e.g. {"browser":{"launchOptions":{"channel":"chrome"}}} in ~/.playwright/cli.config.json',
    ]);
  }
  const installed = (resolvers.channelPath ?? defaultChannelPath)(channel);
  if (installed) return installed;
  throw new AxiError(`${target.label} is not installed at its standard location`, "LAUNCH_ERROR", [
    `Install that browser, or change browser.launchOptions.channel in ${target.source}`,
    "Or point PLAYWRIGHT_MCP_EXECUTABLE_PATH at a Chrome/Chromium binary",
  ]);
}

/* ------------------------------------------------------------------ */
/* Free port                                                            */
/* ------------------------------------------------------------------ */

export type FreePort = () => Promise<number>;

export const defaultFreePort: FreePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

/* ------------------------------------------------------------------ */
/* Spawn                                                                */
/* ------------------------------------------------------------------ */

export interface SpawnedProcess {
  pid: number;
  hasExited(): boolean;
}

export type SpawnFn = (command: string, args: string[], userDataDir: string) => SpawnedProcess;

export const defaultSpawn: SpawnFn = (command, args, userDataDir) => {
  const child: ChildProcess = spawn(
    command,
    [
      ...args,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1440,900",
      "--window-position=60,60",
      "about:blank",
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  return {
    pid: child.pid ?? -1,
    hasExited: () => exited,
  };
};

/** The process that holds the connection to a browser the user already has running. */
export interface SpawnedHolder {
  pid: number;
  /** Startup protocol: JSON lines until "ready" or "error". */
  lines: AsyncIterable<string>;
  hasExited(): boolean;
  /** Drop the startup pipe; the holder keeps running on its own. */
  release(): void;
}

export type SpawnHolderFn = (opts: { stateDir: string; env: NodeJS.ProcessEnv; cwd: string }) => SpawnedHolder;

export function holderScriptPath(): string {
  return fileURLToPath(new URL("./holder.js", import.meta.url));
}

export const defaultSpawnHolder: SpawnHolderFn = ({ stateDir, env, cwd }) => {
  const child: ChildProcess = spawn(process.execPath, [holderScriptPath(), stateDir], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.unref();
  const stdout = child.stdout;
  if (!stdout) {
    throw new AxiError("the browser connection process has no startup channel", "LAUNCH_ERROR", [
      "Rerun the command; if it persists, reinstall indeed-axi",
    ]);
  }
  const lines = createInterface({ input: stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  return {
    pid: child.pid ?? -1,
    lines,
    hasExited: () => exited,
    release: () => stdout.destroy(),
  };
};

/* ------------------------------------------------------------------ */
/* Dependencies                                                         */
/* ------------------------------------------------------------------ */

export interface DaemonDeps {
  /** Environment the browser selection is read from (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Directory the project-level Playwright config is read from (default: process.cwd()). */
  cwd?: string;
  /** Progress channel during startup waits (default: stderr). */
  notice?: (line: string) => void;
  spawn?: SpawnFn;
  freePort?: FreePort;
  /** The binary to launch for a launch target (default: what the Playwright config selects). */
  executable?: (target: LaunchTarget) => string;
  /** Starts the holder process for attach/extension modes. */
  spawnHolder?: SpawnHolderFn;
  probe?: ProbeDaemon;
  connect?: (state: DaemonState) => Promise<Browser>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Clock, for timestamps and for the start/stop wait deadlines (default: the system clock). */
  now?: () => Date;
}

const START_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 8_000;
const STOP_TIMEOUT_MS = 5_000;
/** Playwright's own default CDP connect timeout is 30s. */
const ATTACH_START_TIMEOUT_MS = 35_000;
/** With a matching token the extension approves by itself within 30s. */
const EXTENSION_TOKEN_START_TIMEOUT_MS = 45_000;
/** Without one, somebody has to click Connect in the browser. */
const EXTENSION_START_TIMEOUT_MS = 180_000;

const sleepDefault = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

export interface EnsureResult extends DaemonState {
  started: boolean;
}

/** True when the running browser is the one the config selects now. */
function sameTarget(state: DaemonState, target: BrowserTarget): boolean {
  const info = state.browser;
  if (!info || daemonMode(state) !== target.kind) return false;
  if (target.kind === "attach") return info.endpoint === displayEndpoint(target.endpoint);
  // The selection, not the binary it resolved to: a channel maps to the
  // same executable on every start. For the extension, the profile the
  // connection must go through is part of the selection too.
  return (
    info.channel === target.channel &&
    (info.executablePath ?? undefined) === target.executablePath &&
    (target.kind === "extension"
      ? (info.userDataDir ?? undefined) === (target.userDataDir ?? undefined) &&
        (info.profileDirName ?? undefined) === (target.profileDirName ?? undefined)
      : true)
  );
}

/**
 * Start the daemon if it is not already running - or if the one that is
 * running is not the browser the Playwright config selects now - and return
 * the live state. The config is validated first: an invalid setting fails
 * before anything opens.
 */
export async function ensureDaemon(stateDir: string, deps: DaemonDeps = {}): Promise<EnsureResult> {
  const target = resolvePlaywrightBrowser(deps.env, { cwd: deps.cwd });
  const probe = deps.probe ?? defaultProbe;
  const existing = readDaemonState(stateDir);
  if (existing && (await probe(existing)).ok) {
    if (sameTarget(existing, target)) return { ...existing, started: false };
    // The browser that is running is not the one the config selects.
    await stopDaemonBrowser(stateDir, deps);
  } else if (existing) {
    deleteDaemonState(stateDir);
  }
  return { ...(await startDaemon(stateDir, target, deps)), started: true };
}

export async function startDaemon(
  stateDir: string,
  target: BrowserTarget,
  deps: DaemonDeps = {},
): Promise<DaemonState> {
  switch (target.kind) {
    case "attach":
    case "extension":
      return startDaemonHolder(stateDir, target, deps);
    default:
      return startDaemonBrowser(stateDir, target, deps);
  }
}

/** Launch the selected browser on the Indeed profile, detached, with a local CDP port. */
export async function startDaemonBrowser(
  stateDir: string,
  target: LaunchTarget,
  deps: DaemonDeps = {},
): Promise<DaemonState> {
  const doSpawn = deps.spawn ?? defaultSpawn;
  const freePort = deps.freePort ?? defaultFreePort;
  const probe = deps.probe ?? defaultProbe;
  const executable = deps.executable ?? ((selected: LaunchTarget) => launchExecutable(selected));
  const sleep = deps.sleep ?? sleepDefault;
  const now = deps.now ?? (() => new Date());

  const port = await freePort();
  // May throw LAUNCH_ERROR before anything opens when the browser is missing.
  const binary = executable(target);

  acquireLock(stateDir);
  try {
    const proc = doSpawn(binary, [`--remote-debugging-port=${port}`], profileDir(stateDir));
    if (proc.pid <= 0) {
      throw new AxiError("the browser failed to start (no pid)", "LAUNCH_ERROR", [
        `Check that ${target.label} is a working browser binary`,
      ]);
    }
    const deadline = now().getTime() + START_TIMEOUT_MS;
    for (;;) {
      if (proc.hasExited()) {
        throw new AxiError(
          `${target.label} exited immediately - another instance may hold the profile`,
          "LAUNCH_ERROR",
          [
            "Close any browser window using this profile (it lives under the indeed-axi state dir) and retry",
            "If none is open, delete the stale profile lock inside the state dir",
          ],
        );
      }
      if ((await probe({ mode: "launch", port, pid: proc.pid, startedAt: "" })).ok) break;
      if (now().getTime() >= deadline) {
        throw new AxiError(
          `${target.label} did not expose its DevTools endpoint within ${START_TIMEOUT_MS}ms`,
          "LAUNCH_ERROR",
          ["Retry; if it persists, point PLAYWRIGHT_MCP_EXECUTABLE_PATH at a known-good browser binary"],
        );
      }
      await sleep(250);
    }
    const state: DaemonState = {
      mode: "launch",
      port,
      pid: proc.pid,
      startedAt: now().toISOString(),
      browser: daemonBrowserInfo(target, { binary }),
    };
    writeDaemonState(stateDir, state);
    return state;
  } finally {
    releaseLock(stateDir);
  }
}

interface HolderEvent {
  event?: string;
  line?: string;
  state?: DaemonState;
  message?: string;
  code?: string;
  suggestions?: string[];
}

function holderStartTimeoutMs(target: AttachTarget | ExtensionTarget, env: NodeJS.ProcessEnv): number {
  if (target.kind === "attach") return ATTACH_START_TIMEOUT_MS;
  return env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] ? EXTENSION_TOKEN_START_TIMEOUT_MS : EXTENSION_START_TIMEOUT_MS;
}

/**
 * Read the holder's startup protocol: notices are forwarded, "ready" ends
 * the wait, "error" and an early exit are failures. Bounded by timeoutMs
 * because nobody may be at the browser to approve the connection.
 */
export async function awaitHolderReady(
  holder: SpawnedHolder,
  opts: { timeoutMs: number; notice: (line: string) => void },
): Promise<DaemonState> {
  const iterator = holder.lines[Symbol.asyncIterator]();
  const deadline = Date.now() + opts.timeoutMs;
  const TIMED_OUT = Symbol("timed out");
  const timedOut = (): AxiError =>
    new AxiError(
      `the browser was not connected within ${opts.timeoutMs}ms`,
      "LAUNCH_ERROR",
      ["Approve the connection in the browser if it is still asking, then rerun"],
    );
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timedOut();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), remaining);
      });
      const next = await Promise.race([iterator.next(), timeout]).finally(() => clearTimeout(timer));
      if (next === TIMED_OUT) throw timedOut();
      if (next.done) {
        throw new AxiError("the browser connection process exited before the browser was connected", "LAUNCH_ERROR", [
          "Rerun the command; if it persists, run `indeed-axi auth status` to check the Playwright config",
        ]);
      }
      const line = next.value.trim();
      if (line.length === 0) continue;
      let event: HolderEvent | undefined;
      try {
        event = JSON.parse(line) as HolderEvent;
      } catch {
        continue; // not part of the protocol
      }
      if (event?.event === "notice" && typeof event.line === "string") {
        opts.notice(event.line);
      } else if (event?.event === "ready" && event.state) {
        return event.state;
      } else if (event?.event === "error") {
        throw new AxiError(
          event.message ?? "the browser could not be attached",
          event.code ?? "LAUNCH_ERROR",
          Array.isArray(event.suggestions) ? event.suggestions : undefined,
        );
      }
    }
  } finally {
    holder.release();
  }
}

/** Signal a process and give it STOP_TIMEOUT_MS to exit before forcing it. */
async function terminate(
  pid: number,
  deps: Pick<DaemonDeps, "kill" | "isAlive" | "sleep" | "now">,
): Promise<void> {
  const kill = deps.kill ?? ((target: number, signal: NodeJS.Signals) => process.kill(target, signal));
  const isAlive = deps.isAlive ?? isPidAlive;
  const sleep = deps.sleep ?? sleepDefault;
  const now = deps.now ?? (() => new Date());
  try {
    kill(pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  const deadline = now().getTime() + STOP_TIMEOUT_MS;
  while (isAlive(pid) && now().getTime() < deadline) {
    await sleep(250);
  }
  if (isAlive(pid)) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/**
 * Start the holder for a browser the user already has running. It connects
 * (over CDP, or through the extension after an approval in the browser),
 * opens one tab of its own, and reports the endpoint commands connect to.
 */
export async function startDaemonHolder(
  stateDir: string,
  target: AttachTarget | ExtensionTarget,
  deps: DaemonDeps = {},
): Promise<DaemonState> {
  const doSpawn = deps.spawnHolder ?? defaultSpawnHolder;
  const notice = deps.notice ?? ((line: string) => console.error(line));
  const env = deps.env ?? process.env;

  acquireLock(stateDir);
  try {
    const holder = doSpawn({ stateDir, env, cwd: deps.cwd ?? process.cwd() });
    if (holder.pid <= 0) {
      holder.release();
      throw new AxiError("the browser connection process failed to start (no pid)", "LAUNCH_ERROR", [
        "Rerun the command; if it persists, reinstall indeed-axi",
      ]);
    }
    try {
      const state = await awaitHolderReady(holder, {
        timeoutMs: holderStartTimeoutMs(target, env),
        notice,
      });
      if (state.mode !== target.kind || typeof state.endpoint !== "string" || typeof state.tab !== "string") {
        throw new AxiError("the browser connection process reported an unexpected state", "LAUNCH_ERROR", [
          "Rerun the command; if it persists, reinstall indeed-axi",
        ]);
      }
      // The holder already wrote this; the rewrite only guarantees it is on disk.
      writeDaemonState(stateDir, state);
      return state;
    } catch (error) {
      await terminate(holder.pid, deps);
      throw error instanceof AxiError
        ? error
        : new AxiError(`the browser could not be attached: ${errorDetail(error)}`, "LAUNCH_ERROR", [
            "Rerun the command; run `indeed-axi auth status` to check which browser the Playwright config selects",
          ]);
    }
  } finally {
    releaseLock(stateDir);
  }
}

/* ------------------------------------------------------------------ */
/* Connect                                                              */
/* ------------------------------------------------------------------ */

async function defaultConnect(state: DaemonState): Promise<Browser> {
  if (daemonMode(state) === "launch") {
    if (state.port === undefined) {
      throw new Error("the daemon state has no DevTools port");
    }
    return chromium.connectOverCDP(`http://127.0.0.1:${state.port}`);
  }
  if (state.endpoint === undefined) {
    throw new Error("the daemon state has no browser endpoint");
  }
  return chromium.connect(state.endpoint);
}

/**
 * In-page instrumentation installed on every daemon connection: an error
 * collector that survives across CLI invocations (it lives in the page, not
 * in any single Node process). Idempotent per document.
 */
export const INIT_SCRIPT = `(() => {
  if (window.__iaInstall) return;
  window.__iaInstall = true;
  const errors = (window.__iaErrors = window.__iaErrors || []);
  const push = (entry) => {
    try {
      const text = String(entry && entry.message ? entry.message : entry).slice(0, 500);
      errors.push(text);
      if (errors.length > 200) errors.shift();
    } catch (e) { /* never throw from the collector */ }
  };
  window.addEventListener('error', (event) => push(event.error || event.message));
  window.addEventListener('unhandledrejection', (event) => push(event.reason));
})()`;

export const PAGE_ERRORS_SOURCE = `(() => (window.__iaErrors ? window.__iaErrors.slice() : []))()`;

/**
 * Playwright's id for a page. It is stable for the page's life and identical
 * for every client connected to the same browser - which is how commands
 * recognize the one tab that is theirs in a browser the user is also using.
 */
export function pageGuid(page: Page): string | undefined {
  return (page as unknown as { _guid?: string })._guid;
}

export interface DaemonConnection {
  browser: Browser;
  context: BrowserContext;
  /** The page this session works in - never a tab the user already had. */
  page: Page;
  mode: DaemonMode;
  /** Which browser this is, for notices and output. */
  label: string;
  /** Disconnect this client. The browser keeps running (the daemon owns it). */
  disconnect(): Promise<void>;
}

async function installInstrumentation(page: Page, context: BrowserContext, contextScripts: boolean): Promise<void> {
  try {
    const installed = await page.evaluate<boolean>("Boolean(window && window.__iaInstall)");
    if (!installed) {
      // Only in a browser that is entirely ours may the script go on the
      // context: there it would reach every tab of the user's own browser.
      if (contextScripts) await context.addInitScript(INIT_SCRIPT);
      await page.evaluate(INIT_SCRIPT);
    }
  } catch {
    // instrumentation is best-effort (e.g. a mid-navigation page)
  }
}

/**
 * The one tab that is ours in a browser the user is also using. The holder
 * records its guid in the state file; when the user has closed it, a fresh
 * tab is opened and becomes the one on record.
 */
async function ownTab(context: BrowserContext, stateDir: string, state: DaemonState): Promise<Page> {
  const existing =
    state.tab === undefined ? undefined : context.pages().find((candidate) => pageGuid(candidate) === state.tab);
  if (existing) return existing;
  const page = await context.newPage();
  const tab = pageGuid(page);
  if (tab !== undefined && tab !== state.tab) writeDaemonState(stateDir, { ...state, tab });
  return page;
}

/**
 * Connect to the running daemon and hand the caller its default context
 * and front page. Starts nothing; use ensureDaemon first (or withPage).
 */
export async function connectDaemon(stateDir: string, deps: DaemonDeps = {}): Promise<DaemonConnection> {
  const probe = deps.probe ?? defaultProbe;
  const connect = deps.connect ?? defaultConnect;
  const state = readDaemonState(stateDir);
  if (!state || !(await probe(state)).ok) {
    throw new AxiError("the indeed-axi browser is not running", "DAEMON_NOT_RUNNING", [
      "Run `indeed-axi browser open` to start it (a visible browser window)",
    ]);
  }
  const mode = daemonMode(state);
  let browser: Browser;
  try {
    browser = await withTimeout(connect(state), CONNECT_TIMEOUT_MS);
  } catch (error) {
    // An attached browser is only reachable through its holder: when the
    // endpoint on record no longer answers, that holder is gone for good -
    // stop it (closing our tab) so the next command starts fresh instead of
    // trusting a stale pid.
    if (mode !== "launch") await stopDaemonBrowser(stateDir, deps);
    throw new AxiError(`the browser could not be reached: ${errorDetail(error)}`, "DAEMON_NOT_RUNNING", [
      "Run `indeed-axi browser open` to reconnect it",
    ]);
  }
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => undefined);
    throw new AxiError("the running browser has no default context", "LAUNCH_ERROR", [
      "Run `indeed-axi browser close` and `indeed-axi browser open` to recover",
    ]);
  }
  let page: Page;
  try {
    if (mode === "launch") {
      page = context.pages().find((candidate) => !candidate.url().startsWith("devtools")) ?? (await context.newPage());
    } else {
      page = await ownTab(context, stateDir, state);
    }
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw new AxiError(`could not open a tab in ${state.browser?.label ?? "the browser"}: ${errorDetail(error)}`, "LAUNCH_ERROR", [
      "The browser may have quit or declined the connection - rerun the command",
    ]);
  }
  await installInstrumentation(page, context, mode === "launch");
  return {
    browser,
    context,
    page,
    mode,
    label: state.browser?.label ?? "the browser",
    disconnect: async () => {
      // For connected browsers, close() only disconnects this client.
      await browser.close().catch(() => undefined);
    },
  };
}

/**
 * Ensure the daemon is running, connect, run `fn` with the connection,
 * then disconnect. Auto-starts the browser when needed.
 */
export async function withDaemonPage<T>(
  stateDir: string,
  fn: (conn: DaemonConnection) => Promise<T>,
  deps: DaemonDeps = {},
): Promise<T> {
  await ensureDaemon(stateDir, deps);
  const conn = await connectDaemon(stateDir, deps);
  try {
    return await fn(conn);
  } finally {
    await conn.disconnect();
  }
}

/**
 * Stop the daemon. A launched browser is terminated; an attached one keeps
 * running - only its connection to us (and our tab) ends.
 */
export async function stopDaemonBrowser(
  stateDir: string,
  deps: DaemonDeps = {},
): Promise<"stopped" | "detached" | "not-running"> {
  const probe = deps.probe ?? defaultProbe;
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const isAlive = deps.isAlive ?? isPidAlive;
  const sleep = deps.sleep ?? sleepDefault;
  const now = deps.now ?? (() => new Date());

  const state = readDaemonState(stateDir);
  if (!state) return "not-running";

  if (daemonMode(state) !== "launch") {
    // The holder closes our tab and disconnects when it is asked to stop.
    if (isAlive(state.pid)) await terminate(state.pid, { kill, isAlive, sleep, now });
    deleteDaemonState(stateDir);
    return "detached";
  }

  if (state.port === undefined || !(await probe(state)).ok) {
    deleteDaemonState(stateDir);
    return "not-running";
  }

  if (isAlive(state.pid)) {
    try {
      kill(state.pid, "SIGTERM");
    } catch {
      // already gone
    }
    const deadline = now().getTime() + STOP_TIMEOUT_MS;
    while ((await probe(state)).ok && now().getTime() < deadline) {
      await sleep(250);
    }
    if ((await probe(state)).ok && isAlive(state.pid)) {
      try {
        kill(state.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  deleteDaemonState(stateDir);
  return "stopped";
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`connect timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
