import { AxiError } from "axi-sdk-js";
import { chromium, type Browser, type Page } from "playwright-core";
import {
  INIT_SCRIPT,
  daemonBrowserInfo,
  deleteDaemonState,
  pageGuid,
  readDaemonState,
  writeDaemonState,
  type DaemonState,
} from "./daemon.js";
import {
  defaultExtensionBridge,
  extensionFailedError,
  hiddenDefaultProfile,
  type ExtensionBridge,
  type ProfileDiscoveryIo,
} from "./extension.js";
import {
  CHROMIUM_CHANNELS,
  displayEndpoint,
  errorDetail,
  resolvePlaywrightBrowser,
  type AttachTarget,
  type ExtensionTarget,
} from "./target.js";

/**
 * The holder: a small background process behind a browser the user already
 * has running (attached over CDP, or through the Playwright extension).
 *
 * Playwright's connection to such a browser cannot be opened per command:
 * the extension relay serves exactly one client and closes the moment that
 * client disconnects, and every connection would ask for approval again.
 * So this process makes the connection once, opens the one tab that is
 * indeed-axi's own, and re-shares the browser on a local endpoint
 * (`browser.bind`, the mechanism behind `playwright-cli attach`). Commands
 * connect to that endpoint, act in that tab, and disconnect.
 *
 * It owns nothing else: on stop it closes its tab, withdraws the endpoint
 * and disconnects. The browser keeps running; every other tab is untouched.
 * It exits as soon as the browser disconnects, and takes the state file
 * with it, so a dead holder never looks like a running browser.
 */

/** Title under which the browser is published to other Playwright clients. */
export const HOLDER_TITLE = "indeed-axi";

/** Startup protocol on the holder's stdout, read by startDaemonHolder. */
export interface HolderEvent {
  event: "notice" | "ready" | "error";
  /** notice: a line to show the user while the connection is being made. */
  line?: string;
  /** ready: the daemon state, already on disk. */
  state?: DaemonState;
  message?: string;
  code?: string;
  suggestions?: string[];
}

export interface HolderDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Opens the browser the config selects (default: Playwright's own transports). */
  open?: (target: AttachTarget | ExtensionTarget, env: NodeJS.ProcessEnv) => Promise<{ browser: Browser; endpoint?: string }>;
  /** Publishes the browser for the CLI's connections; returns the endpoint. */
  bind?: (browser: Browser, title: string) => Promise<string>;
  /** Withdraws the endpoint published by bind. */
  unbind?: (browser: Browser) => Promise<void>;
  pid?: number;
  now?: () => Date;
  /** What the profile lookup may see of the machine (default: the real one). */
  profileDiscovery?: ProfileDiscoveryIo;
  /** Startup channel (default: JSON lines on stdout). */
  emit?: (event: HolderEvent) => void;
}

export interface Holder {
  state: DaemonState;
  /** Close our tab, withdraw the endpoint, disconnect. Safe to call twice. */
  stop(): Promise<void>;
  /** Resolves once the browser has disconnected and everything is cleaned up. */
  done: Promise<void>;
}

function attachFailedError(cause: unknown, target: AttachTarget): AxiError {
  const endpoint = displayEndpoint(target.endpoint);
  return new AxiError(`browser attach failed (${target.label}): ${errorDetail(cause)}`, "LAUNCH_ERROR", [
    (CHROMIUM_CHANNELS as readonly string[]).includes(target.endpoint)
      ? 'In that browser open chrome://inspect/#remote-debugging and check "Allow remote debugging for this browser instance"'
      : `Check that a browser is running with remote debugging enabled at ${endpoint}`,
    `Or remove browser.cdpEndpoint from ${target.source} so indeed-axi launches its own browser instead`,
  ]);
}

const defaultOpen: NonNullable<HolderDeps["open"]> = async (target, env) => {
  if (target.kind === "extension") {
    const bridge: ExtensionBridge = defaultExtensionBridge;
    return bridge(
      {
        channel: target.channel,
        ...(target.executablePath ? { executablePath: target.executablePath } : {}),
        ...(target.userDataDir ? { userDataDir: target.userDataDir } : {}),
      },
      env,
    );
  }
  const browser = await chromium.connectOverCDP(target.endpoint, {
    // Leave the attached browser's defaults alone, as the Playwright CLI does.
    noDefaults: true,
    ...(target.headers ? { headers: target.headers } : {}),
    ...(target.timeoutMs !== undefined ? { timeout: target.timeoutMs } : {}),
  });
  return { browser };
};

const defaultBind: NonNullable<HolderDeps["bind"]> = async (browser, title) => {
  if (typeof browser.bind !== "function") {
    throw new AxiError("this playwright-core cannot share a browser that is already running (browser.bind is missing)", "LAUNCH_ERROR", [
      "Update playwright-core (npm install playwright-core@latest) and retry",
    ]);
  }
  const { endpoint } = await browser.bind(title, {});
  return endpoint;
};

const defaultUnbind: NonNullable<HolderDeps["unbind"]> = async (browser) => {
  await browser.unbind?.();
};

/**
 * The engine version for status output. Through the extension the relay
 * answers with a placeholder rather than Chrome's own version, so read it
 * from our tab's user agent there.
 */
async function browserVersion(browser: Browser, page: Page): Promise<string | undefined> {
  try {
    const reported = browser.version();
    if (reported && !/extension-bridge/i.test(reported)) return reported;
  } catch {
    // fall through to the page
  }
  try {
    const agent = await page.evaluate(() => navigator.userAgent);
    const chrome = typeof agent === "string" ? /Chrome\/([\d.]+)/.exec(agent) : null;
    return chrome?.[1] ? `Chrome/${chrome[1]}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Connect to the browser the Playwright config selects, open the tab that is
 * ours, publish the browser, and record how to reach it.
 */
export async function runHolder(opts: { stateDir: string; deps?: HolderDeps }): Promise<Holder> {
  const deps = opts.deps ?? {};
  let env = deps.env ?? process.env;
  const emit = deps.emit ?? ((event: HolderEvent) => void process.stdout.write(`${JSON.stringify(event)}\n`));
  const target = resolvePlaywrightBrowser(env, { cwd: deps.cwd });
  if (target.kind === "launch") {
    throw new AxiError("the holder only runs for a browser that is already running", "VALIDATION_ERROR", [
      "Nothing to do here: a launched browser is its own daemon",
    ]);
  }

  // The approval happens inside the bridge, which can wait for the user:
  // say what is expected before the wait starts.
  if (target.kind === "extension") {
    const hidden = await hiddenDefaultProfile(target, deps.profileDiscovery);
    if (hidden) {
      env = { ...env, PLAYWRIGHT_MCP_PROFILE_DIR_NAME: hidden };
      emit({
        event: "notice",
        line: `[indeed-axi] macOS keeps this terminal from listing the Chrome profiles - using the Default profile (set PLAYWRIGHT_MCP_PROFILE_DIR_NAME to choose another)`,
      });
    }
    emit({
      event: "notice",
      line: env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]
        ? `[indeed-axi] connecting to ${target.label} - the extension approves this by itself (PLAYWRIGHT_MCP_EXTENSION_TOKEN is set)`
        : `[indeed-axi] waiting for approval in ${target.label} - click Connect on the Playwright extension page that opened in your browser...`,
    });
  }

  const open = deps.open ?? defaultOpen;
  let handle: { browser: Browser; endpoint?: string };
  try {
    handle = await open(target, env);
  } catch (error) {
    throw error instanceof AxiError
      ? error
      : target.kind === "extension"
        ? extensionFailedError(error, target)
        : attachFailedError(error, target);
  }

  const browser = handle.browser;
  const unbind = deps.unbind ?? defaultUnbind;
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolveDone) => {
    finish = resolveDone;
  });
  let stopping: Promise<void> | undefined;

  try {
    const context = browser.contexts()[0];
    if (!context) {
      throw new AxiError(`${target.label} exposes no default context to work in`, "LAUNCH_ERROR", [
        "Check that the connection is to a browser, not to a single page",
      ]);
    }
    const page = await context.newPage();
    const tab = pageGuid(page);
    if (tab === undefined) {
      throw new AxiError(`this playwright-core does not identify pages, so no tab can be kept apart in ${target.label}`, "LAUNCH_ERROR", [
        "Update playwright-core (npm install playwright-core@latest) and retry",
      ]);
    }
    // The collector lives in the page and is re-applied on every load for as
    // long as this connection exists - i.e. across CLI invocations.
    await page.addInitScript(INIT_SCRIPT).catch(() => undefined);
    await page.evaluate(INIT_SCRIPT).catch(() => undefined);

    // playwright-core 1.64+ publishes the browser inside the factory; before
    // that, publish it here.
    const endpoint = handle.endpoint ?? (await (deps.bind ?? defaultBind)(browser, HOLDER_TITLE));
    const state: DaemonState = {
      mode: target.kind,
      endpoint,
      pid: deps.pid ?? process.pid,
      startedAt: (deps.now ?? (() => new Date()))().toISOString(),
      tab,
      browser: daemonBrowserInfo(target, { version: await browserVersion(browser, page) }),
    };
    writeDaemonState(opts.stateDir, state);

    const stop = (): Promise<void> => {
      stopping ??= (async () => {
        try {
          // Only what is ours: the tab on record (a command may have replaced
          // it), the published endpoint, the connection.
          const onRecord = readDaemonState(opts.stateDir) ?? state;
          const current = browser.contexts()[0];
          const own =
            onRecord.tab === undefined
              ? undefined
              : current?.pages().find((candidate) => pageGuid(candidate) === onRecord.tab);
          await own?.close().catch(() => undefined);
          await unbind(browser).catch(() => undefined);
          await browser.close().catch(() => undefined);
        } finally {
          deleteDaemonState(opts.stateDir);
          finish();
        }
      })();
      return stopping;
    };

    browser.on("disconnected", () => void stop());
    emit({ event: "ready", state });
    return { state, stop, done };
  } catch (error) {
    await browser.close().catch(() => undefined);
    finish();
    throw error;
  }
}

/** Report a failure the way the CLI that started this process expects it. */
export function holderErrorEvent(error: unknown): HolderEvent {
  const axi = error instanceof AxiError ? error : undefined;
  return {
    event: "error",
    message: axi?.message ?? `the browser could not be attached: ${errorDetail(error)}`,
    code: axi?.code ?? "LAUNCH_ERROR",
    ...(axi?.suggestions ? { suggestions: axi.suggestions } : {}),
  };
}

async function main(): Promise<void> {
  const stateDir = process.argv[2];
  const emit = (event: HolderEvent): void => {
    try {
      process.stdout.write(`${JSON.stringify(event)}\n`);
    } catch {
      // the starter is gone; nothing left to tell
    }
  };
  // Once the starter has the ready event it drops this pipe; nothing written
  // after that may bring the holder down.
  process.stdout.on("error", () => undefined);

  if (!stateDir) {
    emit({ event: "error", message: "usage: node holder.js <state-dir>", code: "VALIDATION_ERROR" });
    process.exit(2);
  }
  try {
    const holder = await runHolder({ stateDir });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      process.once(signal, () => void holder.stop());
    }
    await holder.done;
    process.exit(0);
  } catch (error) {
    emit(holderErrorEvent(error));
    process.exit(1);
  }
}

// Direct execution: the CLI spawns this file (dist/browser/holder.js).
if (process.argv[1]?.endsWith("holder.js")) {
  await main();
}
