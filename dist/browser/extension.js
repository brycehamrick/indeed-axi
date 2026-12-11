import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { VERSION } from "../version.js";
import { AxiError } from "axi-sdk-js";
import { errorDetail } from "./target.js";
function loadPlaywrightTools() {
    try {
        // A CommonJS bundle: `require` is what reliably exposes its namespaces.
        const bundle = createRequire(import.meta.url)("playwright-core/lib/coreBundle");
        return bundle.tools;
    }
    catch {
        return undefined; // reported by the caller, the same as a factory that is no longer there
    }
}
function playwrightCoreVersion() {
    try {
        const pkg = createRequire(import.meta.url)("playwright-core/package.json");
        return pkg.version ?? "unknown version";
    }
    catch {
        return "unknown version";
    }
}
/**
 * Connect through the Playwright extension by calling the browser factory
 * the playwright-cli daemon itself uses - the same code `playwright-cli
 * attach --extension` runs, in this process, with no daemon of Playwright's
 * involved.
 */
export const defaultExtensionBridge = async (target, env) => {
    const tools = loadPlaywrightTools();
    if (typeof tools?.createBrowserWithInfo !== "function") {
        throw new Error(`playwright-core ${playwrightCoreVersion()} does not expose Playwright's browser factory here, so the extension cannot be reached from indeed-axi`);
    }
    const info = await withPlaywrightEnvironment(env, () => tools.createBrowserWithInfo({
        browser: {
            browserName: "chromium",
            launchOptions: { channel: target.channel, headless: false },
            contextOptions: {},
            // Where the extension must be installed. Absent means the channel's
            // own default profile directory.
            ...(target.userDataDir ? { userDataDir: target.userDataDir } : {}),
        },
        extension: true,
    }, { clientName: "indeed-axi", version: VERSION, workspaceDir: undefined }, { extension: true, browser: target.channel, executablePath: target.executablePath }, 
    // playwright-core 1.64+ binds the browser under this title itself;
    // older versions ignore this argument.
    { title: "indeed-axi", workspaceDir: undefined }));
    return { browser: info.browser, ...(info.endpoint ? { endpoint: info.endpoint } : {}) };
};
/** Settings Playwright's bridge reads from process.env by itself. */
const PLAYWRIGHT_BRIDGE_ENV = [
    "PLAYWRIGHT_MCP_EXTENSION_TOKEN",
    "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
    "PLAYWRIGHT_MCP_PROFILE_DIR_NAME",
    "PWTEST_EXTENSION_USER_DATA_DIR",
];
/** The "Playwright MCP Bridge" extension, as Playwright itself identifies it. */
const CHROME_EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm";
/**
 * macOS keeps a terminal without Full Disk Access from listing Chrome's
 * profiles, so Playwright's search for the profile that carries the extension
 * finds nothing and the extension is reported as missing - although it is
 * installed. When that permission is the only thing in the way and the
 * everyday "Default" profile has the extension, use that one; name another
 * with PLAYWRIGHT_MCP_PROFILE_DIR_NAME.
 */
export async function hiddenDefaultProfile(target, io = {}) {
    if (target.profileDirName || target.userDataDir || target.channel !== "chrome")
        return undefined;
    if ((io.platform ?? process.platform) !== "darwin")
        return undefined;
    const userDataDir = join(io.home ?? homedir(), "Library", "Application Support", "Google", "Chrome");
    let denied = false;
    try {
        await (io.readdir ?? readdir)(userDataDir);
    }
    catch (error) {
        const code = error?.code;
        denied = code === "EACCES" || code === "EPERM";
    }
    if (!denied)
        return undefined;
    try {
        await (io.access ?? access)(join(userDataDir, "Default", "Extensions", CHROME_EXTENSION_ID));
        return "Default";
    }
    catch {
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
export async function withPlaywrightEnvironment(env, run) {
    const saved = PLAYWRIGHT_BRIDGE_ENV.map((name) => [name, process.env[name]]);
    const apply = (values) => {
        for (const [name, value] of values) {
            if (value === undefined)
                delete process.env[name];
            else
                process.env[name] = value;
        }
    };
    apply(PLAYWRIGHT_BRIDGE_ENV.map((name) => [name, env[name]]));
    try {
        return await run();
    }
    finally {
        apply(saved);
    }
}
/** Map a failed extension connection to guidance that fits the cause. */
export function extensionFailedError(cause, target) {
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
