import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import type { Browser } from "playwright-core";
import { VERSION } from "../version.js";
import { AxiError } from "axi-sdk-js";
import { errorDetail, type ExtensionTarget } from "./target.js";

/**
 * The Playwright extension bridge: the code path behind
 * `playwright-cli attach --extension`, run in-process.
 *
 * Playwright starts a local relay, opens an approval page in the user's
 * browser ("Playwright MCP Bridge" wants to connect), waits for the user to
 * click Connect - or for PLAYWRIGHT_MCP_EXTENSION_TOKEN to approve it - and
 * connects over CDP through that relay. The result is the user's running
 * browser with their everyday profile: every tab they have, every session
 * they are signed into.
 */

export interface ExtensionBrowser {
  browser: Browser;
  /** Set by playwright-core 1.64+, which binds the browser inside the factory. */
  endpoint?: string;
}

/** Opens the browser through the Playwright extension (default: Playwright's own factory). */
export type ExtensionBridge = (
  target: {
    channel: string;
    executablePath?: string;
    userDataDir?: string;
  },
  /** The session's environment; the default bridge scopes Playwright's own env reads to it. */
  env: NodeJS.ProcessEnv,
) => Promise<ExtensionBrowser>;

/** The slice of playwright-core's internal bundle indeed-axi relies on (see types/playwright-core-bundle.d.ts). */
type PlaywrightTools = typeof import("playwright-core/lib/coreBundle").tools;

function loadPlaywrightTools(): PlaywrightTools | undefined {
  try {
    // A CommonJS bundle: `require` is what reliably exposes its namespaces.
    const bundle = createRequire(import.meta.url)("playwright-core/lib/coreBundle") as {
      tools?: PlaywrightTools;
    };
    return bundle.tools;
  } catch {
    return undefined; // reported by the caller, the same as a factory that is no longer there
  }
}

function playwrightCoreVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)("playwright-core/package.json") as { version?: string };
    return pkg.version ?? "unknown version";
  } catch {
    return "unknown version";
  }
}

/**
 * Connect through the Playwright extension by calling the browser factory
 * the playwright-cli daemon itself uses - the same code `playwright-cli
 * attach --extension` runs, in this process, with no daemon of Playwright's
 * involved.
 */
export const defaultExtensionBridge: ExtensionBridge = async (target, env): Promise<ExtensionBrowser> => {
  const tools = loadPlaywrightTools();
  if (typeof tools?.createBrowserWithInfo !== "function") {
    throw new Error(
      `playwright-core ${playwrightCoreVersion()} does not expose Playwright's browser factory here, so the extension cannot be reached from indeed-axi`,
    );
  }
  const info = await withPlaywrightEnvironment(env, () =>
    tools.createBrowserWithInfo!(
      {
        browser: {
          browserName: "chromium",
          launchOptions: { channel: target.channel, headless: false },
          contextOptions: {},
          // Where the extension must be installed. Absent means the channel's
          // own default profile directory.
          ...(target.userDataDir ? { userDataDir: target.userDataDir } : {}),
        },
        extension: true,
      },
      { clientName: "indeed-axi", version: VERSION, workspaceDir: undefined },
      { extension: true, browser: target.channel, executablePath: target.executablePath },
      // playwright-core 1.64+ binds the browser under this title itself;
      // older versions ignore this argument.
      { title: "indeed-axi", workspaceDir: undefined },
    ),
  );
  return { browser: info.browser, ...(info.endpoint ? { endpoint: info.endpoint } : {}) };
};

/** Settings Playwright's bridge reads from process.env by itself. */
const PLAYWRIGHT_BRIDGE_ENV = [
  "PLAYWRIGHT_MCP_EXTENSION_TOKEN",
  "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
  "PLAYWRIGHT_MCP_PROFILE_DIR_NAME",
  "PWTEST_EXTENSION_USER_DATA_DIR",
] as const;

/** The "Playwright MCP Bridge" extension, as Playwright itself identifies it. */
const CHROME_EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm";

export interface ProfileDiscoveryIo {
  platform?: NodeJS.Platform;
  home?: string;
  readdir?: (path: string) => Promise<unknown>;
  access?: (path: string) => Promise<void>;
}

/**
 * macOS keeps a terminal without Full Disk Access from listing Chrome's
 * profiles, so Playwright's search for the profile that carries the extension
 * finds nothing and the extension is reported as missing - although it is
 * installed. When that permission is the only thing in the way and the
 * everyday "Default" profile has the extension, use that one; name another
 * with PLAYWRIGHT_MCP_PROFILE_DIR_NAME.
 */
export async function hiddenDefaultProfile(
  target: ExtensionTarget,
  io: ProfileDiscoveryIo = {},
): Promise<string | undefined> {
  if (target.profileDirName || target.userDataDir || target.channel !== "chrome") return undefined;
  if ((io.platform ?? process.platform) !== "darwin") return undefined;
  const userDataDir = join(io.home ?? homedir(), "Library", "Application Support", "Google", "Chrome");
  let denied = false;
  try {
    await (io.readdir ?? readdir)(userDataDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    denied = code === "EACCES" || code === "EPERM";
  }
  if (!denied) return undefined;
  try {
    await (io.access ?? access)(join(userDataDir, "Default", "Extensions", CHROME_EXTENSION_ID));
    return "Default";
  } catch {
    return undefined;
  }
}

/**
 * Lend the bridge this session's environment (the real one plus a working-dir
 * .env) for exactly those settings, and put the process environment back
 * afterwards. Without this the bridge would act on whatever happens to be in
 * the ambient environment - including a token that approves a connection to
 * the user's browser without asking.
 */
export async function withPlaywrightEnvironment<T>(env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
  const saved = PLAYWRIGHT_BRIDGE_ENV.map((name) => [name, process.env[name]] as const);
  const apply = (values: (readonly [string, string | undefined])[]): void => {
    for (const [name, value] of values) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(PLAYWRIGHT_BRIDGE_ENV.map((name) => [name, env[name]] as const));
  try {
    return await run();
  } finally {
    apply(saved);
  }
}

/** Map a failed extension connection to guidance that fits the cause. */
export function extensionFailedError(cause: unknown, target: ExtensionTarget): AxiError {
  const detail = errorDetail(cause);
  const notFound = /extension not found/i.test(detail);
  const first = notFound
    ? "Install the Playwright extension in that browser profile (the error carries the link), then rerun"
    : /did not connect within/i.test(detail)
      ? "The approval did not come through in time: click Connect on the extension's page in that browser, or check that PLAYWRIGHT_MCP_EXTENSION_TOKEN matches the token shown by the extension"
      : "Approve the connection in the browser - the Playwright extension page asks before it lets indeed-axi in";
  return new AxiError(`browser attach failed (${target.label}): ${detail}`, "LAUNCH_ERROR", [
    first,
    // macOS keeps a terminal without Full Disk Access from listing Chrome's
    // profiles, so an installed extension can still look absent.
    ...(notFound && !target.profileDirName
      ? ["If it is installed already, name the profile so it is not searched for: PLAYWRIGHT_MCP_PROFILE_DIR_NAME=Default"]
      : []),
    `Or turn the extension setting off (${target.source}) so indeed-axi launches its own browser instead`,
  ]);
}
