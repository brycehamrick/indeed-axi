import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { AxiError } from "axi-sdk-js";
import { redact } from "../lib/env.js";
/**
 * Which browser to use, decided the way the Playwright CLI decides it.
 *
 * There is nothing Indeed-specific to configure: `playwright-cli` and
 * indeed-axi read the same settings, so the browser that opens is the one
 * the user already picked for Playwright. (REQUIREMENTS.md, Browser
 * transport.)
 */
const PLAYWRIGHT_CONFIG_DIR = ".playwright";
const PLAYWRIGHT_CONFIG_FILE = "cli.config.json";
/**
 * Chromium channels Playwright resolves to a running browser's own profile
 * when used as a CDP endpoint (`connectOverCDP("chrome")`), and the names
 * PLAYWRIGHT_MCP_BROWSER turns into a launch channel.
 */
export const CHROMIUM_CHANNELS = [
    "chrome",
    "chrome-beta",
    "chrome-dev",
    "chrome-canary",
    "msedge",
    "msedge-beta",
    "msedge-dev",
    "msedge-canary",
];
/** The managed Chromium build: Playwright's default, and the `chromium` aliases. */
const MANAGED_CHANNELS = new Set(["chromium", "chrome-for-testing"]);
/** True for the channels that are Playwright's own build rather than a vendor install. */
export function usesManagedBuild(channel) {
    return channel === undefined || MANAGED_CHANNELS.has(channel);
}
export const DEFAULT_BROWSER_LABEL = "Playwright-managed browser (Google Chrome for Testing)";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** One line of plain, redacted text for an error message. */
export function errorDetail(cause) {
    const text = cause instanceof Error ? cause.message : String(cause);
    // Playwright colours its call log and appends it after the actual message;
    // the message alone is what a user needs.
    const plain = text.replace(/\u001b\[[0-9;]*m/g, "").split(/\s+Call log:/)[0] ?? "";
    return redact(plain.replace(/\s+/g, " ").trim());
}
/** A path the way a user would type it: home-relative, else cwd-relative. */
function displayPath(path, anchor) {
    if (anchor.home && (path === anchor.home || path.startsWith(anchor.home + sep))) {
        return `~${path.slice(anchor.home.length)}`;
    }
    if (path === anchor.cwd || path.startsWith(anchor.cwd + sep))
        return relative(anchor.cwd, path);
    return path;
}
/** An endpoint that is safe to show: channel names as-is, URLs without credentials. */
export function displayEndpoint(endpoint) {
    try {
        const url = new URL(endpoint);
        if (url.username || url.password) {
            url.username = "";
            url.password = "";
            return url.toString();
        }
    }
    catch {
        // a channel name, not a URL
    }
    return endpoint;
}
function isChannel(value) {
    return CHROMIUM_CHANNELS.includes(value);
}
function channelLabel(channel) {
    if (channel === "chrome")
        return "Google Chrome (channel: chrome)";
    if (usesManagedBuild(channel))
        return `Chrome for Testing (channel: ${channel})`;
    return `channel: ${channel}`;
}
function attachLabel(endpoint) {
    if (endpoint === "chrome")
        return "running Google Chrome (attached)";
    if (isChannel(endpoint))
        return `running browser (attached by channel: ${endpoint})`;
    return `running browser (attached at ${displayEndpoint(endpoint)})`;
}
function extensionLabel(channel) {
    return channel === "chrome"
        ? "running Google Chrome (Playwright extension)"
        : `running browser (Playwright extension, channel: ${channel})`;
}
function configError(setting, problem, suggestions) {
    return new AxiError(`${setting} ${problem}`, "VALIDATION_ERROR", suggestions);
}
function stringOption(container, key, display) {
    const value = container[key];
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== "string" || value.trim() === "") {
        throw configError(display, `has ${key} set to ${typeof value}; expected a non-empty string`, ["The Playwright CLI reads the same file - fix the value there"]);
    }
    return value.trim();
}
function booleanOption(value, key, display) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== "boolean") {
        throw configError(display, `has ${key} set to ${typeof value}; expected true or false`, [
            "The Playwright CLI reads the same file - fix the value there",
        ]);
    }
    return value;
}
/**
 * `browser.*` keys that decide nothing here: a launch is always headed, on
 * indeed-axi's own profile. They are reported as not applied so nobody is
 * surprised that a setting from the shared config did not take effect.
 */
const UNUSED_BROWSER_KEYS = ["userDataDir", "isolated", "remoteEndpoint", "contextOptions", "initPage", "initScript"];
/** Read a Playwright CLI config file; undefined when it does not exist. */
function readPlaywrightConfig(path, display) {
    if (!existsSync(path))
        return undefined;
    let text;
    try {
        text = readFileSync(path, "utf8");
    }
    catch (error) {
        throw configError(display, `could not be read (${errorDetail(error)})`, [
            "Check the file's permissions, or remove it so the other Playwright config locations apply",
        ]);
    }
    // The CLI strips a byte-order mark before parsing, as here.
    const raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (error) {
        throw configError(display, `is not valid JSON (${errorDetail(error)})`, [
            "The Playwright CLI fails on this file too - fix it or remove it",
            "indeed-axi reads the JSON form only; the legacy .ini config is not supported",
        ]);
    }
    if (!isRecord(parsed)) {
        throw configError(display, "must be a JSON object at the top level", [
            "The Playwright CLI expects the same shape",
        ]);
    }
    return parsed;
}
/** The browser-relevant keys of one config file, plus the keys it sets that no mode applies. */
function layerFromConfig(config, display) {
    const extension = booleanOption(config["extension"], "extension", display);
    const browser = config["browser"];
    if (browser === undefined)
        return { layer: { extension }, unused: [] };
    if (!isRecord(browser)) {
        throw configError(display, "has `browser` that is not an object", [
            "The Playwright CLI expects the same shape",
        ]);
    }
    const launchOptions = browser["launchOptions"];
    if (launchOptions !== undefined && !isRecord(launchOptions)) {
        throw configError(display, "has `browser.launchOptions` that is not an object", [
            "The Playwright CLI expects the same shape",
        ]);
    }
    const options = launchOptions ?? {};
    const cdpHeaders = browser["cdpHeaders"];
    if (cdpHeaders !== undefined &&
        (!isRecord(cdpHeaders) || !Object.values(cdpHeaders).every((value) => typeof value === "string"))) {
        throw configError(display, "has `browser.cdpHeaders` that is not an object of strings", [
            "The Playwright CLI expects the same shape",
        ]);
    }
    const cdpTimeout = browser["cdpTimeout"];
    if (cdpTimeout !== undefined && (typeof cdpTimeout !== "number" || !Number.isFinite(cdpTimeout) || cdpTimeout < 0)) {
        throw configError(display, "has `browser.cdpTimeout` that is not a non-negative number", [
            "The Playwright CLI expects the same shape",
        ]);
    }
    return {
        layer: {
            extension,
            browserName: stringOption(browser, "browserName", display),
            channel: stringOption(options, "channel", display),
            executablePath: stringOption(options, "executablePath", display),
            cdpEndpoint: stringOption(browser, "cdpEndpoint", display),
            userDataDir: stringOption(browser, "userDataDir", display),
            ...(cdpHeaders ? { cdpHeaders: cdpHeaders } : {}),
            ...(cdpTimeout !== undefined ? { cdpTimeout } : {}),
        },
        unused: [
            // Only which browser is taken from launchOptions; how it launches stays here.
            ...Object.keys(options).filter((key) => key !== "channel" && key !== "executablePath"),
            ...UNUSED_BROWSER_KEYS.filter((key) => browser[key] !== undefined && browser[key] !== null),
        ],
    };
}
/** Overlay one layer: defined keys win, and remember where they came from. */
function overlay(base, layer, source) {
    const next = { ...base, sources: { ...base.sources } };
    for (const key of ["browserName", "channel", "executablePath", "cdpEndpoint", "userDataDir"]) {
        const value = layer[key];
        if (value !== undefined) {
            next[key] = value;
            next.sources[key] = source;
        }
    }
    if (layer.cdpHeaders !== undefined)
        next.cdpHeaders = layer.cdpHeaders;
    if (layer.cdpTimeout !== undefined)
        next.cdpTimeout = layer.cdpTimeout;
    if (layer.extension !== undefined) {
        next.extension = layer.extension;
        next.sources.extension = source;
    }
    return next;
}
/**
 * Mirrors the Playwright CLI's resolveBrowserParam, which its `--browser`
 * flag and PLAYWRIGHT_MCP_BROWSER share.
 */
function layerFromBrowserParam(value) {
    if (isChannel(value))
        return { browserName: "chromium", channel: value };
    switch (value) {
        case "chromium":
            return { browserName: "chromium", channel: "chrome-for-testing" };
        case "firefox":
        case "webkit":
            return { browserName: value };
        case "moz-firefox":
        case "moz-firefox-beta":
        case "moz-firefox-nightly":
            return { browserName: "firefox", channel: value };
        default:
            // A value the Playwright CLI does not recognise is ignored there as well.
            return {};
    }
}
/**
 * PLAYWRIGHT_MCP_EXTENSION and its siblings are booleans in env form. An
 * explicit "false" / "0" counts too: it switches the setting off even where
 * a config file turned it on, exactly as it does for the Playwright CLI.
 */
function envBoolean(value) {
    const flag = value?.trim();
    if (flag === "1" || flag === "true")
        return true;
    if (flag === "0" || flag === "false")
        return false;
    return undefined;
}
function validateExecutablePath(executablePath, where) {
    if (!existsSync(executablePath)) {
        throw new AxiError(`Browser executable not found: ${redact(executablePath)} (from ${where})`, "VALIDATION_ERROR", [
            `Fix the executable path selected by ${where}, or remove it`,
        ]);
    }
    if (!statSync(executablePath).isFile()) {
        const suggestions = process.platform === "darwin" && executablePath.endsWith(".app")
            ? [
                redact(`Point at the binary inside the bundle: ${join(executablePath, "Contents", "MacOS", basename(executablePath, ".app"))}`),
            ]
            : ["Point at the browser's executable itself"];
        throw new AxiError(`Browser executable path is a directory, not a binary: ${redact(executablePath)} (from ${where})`, "VALIDATION_ERROR", suggestions);
    }
    return executablePath;
}
/**
 * Resolve the browser the way the Playwright CLI does, so `playwright-cli`
 * and indeed-axi use the same browser with nothing Indeed-specific to set.
 * Mirrors @playwright/cli's resolveCLIConfigForCLI without its command-line
 * flags; later layers override earlier ones key by key:
 *
 *   1. ~/.playwright/cli.config.json                   (global)
 *   2. PLAYWRIGHT_MCP_CONFIG, else <cwd>/.playwright/cli.config.json
 *   3. PLAYWRIGHT_MCP_BROWSER, PLAYWRIGHT_MCP_EXECUTABLE_PATH,
 *      PLAYWRIGHT_MCP_CDP_ENDPOINT, PLAYWRIGHT_MCP_EXTENSION
 *
 * A `browser.cdpEndpoint` (a CDP URL, or a channel such as "chrome" for the
 * user's running Chrome) ATTACHES to that browser over CDP. The extension
 * setting (top-level `extension` in a config file, or
 * PLAYWRIGHT_MCP_EXTENSION) connects to the running browser through the
 * Playwright extension instead, after an approval in the browser itself;
 * PLAYWRIGHT_MCP_EXTENSION=false turns it off again for a command, whatever
 * the config files say.
 * Otherwise one is launched, and with neither a browserName nor a channel
 * configured the CLI's own default applies: Google Chrome (`channel:
 * "chrome"`).
 *
 * Invalid settings are VALIDATION_ERROR (exit 2) with the fix in `help[]`.
 */
export function resolvePlaywrightBrowser(env = process.env, opts = {}) {
    const cwd = resolve(opts.cwd ?? process.cwd());
    // HOME/USERPROFILE locates the global config; it is also what keeps tests
    // from reading the real one.
    const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || undefined;
    const anchor = { home, cwd };
    const unused = new Set();
    let tracked = { sources: {} };
    const applyConfig = (path, required) => {
        const display = displayPath(path, anchor);
        const config = readPlaywrightConfig(path, display);
        if (!config) {
            if (required) {
                throw new AxiError(`PLAYWRIGHT_MCP_CONFIG points at a missing file: ${redact(display)}`, "VALIDATION_ERROR", [
                    "Point it at an existing Playwright CLI config, or unset it",
                ]);
            }
            return;
        }
        const parsed = layerFromConfig(config, display);
        tracked = overlay(tracked, parsed.layer, display);
        for (const key of parsed.unused)
            unused.add(key);
    };
    const globalPath = home ? join(home, PLAYWRIGHT_CONFIG_DIR, PLAYWRIGHT_CONFIG_FILE) : undefined;
    if (globalPath)
        applyConfig(globalPath, false);
    const configuredPath = env["PLAYWRIGHT_MCP_CONFIG"]?.trim();
    applyConfig(configuredPath ? resolve(cwd, configuredPath) : join(cwd, PLAYWRIGHT_CONFIG_DIR, PLAYWRIGHT_CONFIG_FILE), Boolean(configuredPath));
    const browserParam = env["PLAYWRIGHT_MCP_BROWSER"]?.trim();
    if (browserParam)
        tracked = overlay(tracked, layerFromBrowserParam(browserParam), "PLAYWRIGHT_MCP_BROWSER");
    const envExecutable = env["PLAYWRIGHT_MCP_EXECUTABLE_PATH"]?.trim();
    if (envExecutable)
        tracked = overlay(tracked, { executablePath: envExecutable }, "PLAYWRIGHT_MCP_EXECUTABLE_PATH");
    const envEndpoint = env["PLAYWRIGHT_MCP_CDP_ENDPOINT"]?.trim();
    if (envEndpoint)
        tracked = overlay(tracked, { cdpEndpoint: envEndpoint }, "PLAYWRIGHT_MCP_CDP_ENDPOINT");
    const envHeaders = env["PLAYWRIGHT_MCP_CDP_HEADERS"]?.trim();
    if (envHeaders) {
        // Same shape as the CLI: one "Name: Value" pair, merged over the config file's headers.
        const colon = envHeaders.indexOf(":");
        const name = (colon === -1 ? envHeaders : envHeaders.slice(0, colon)).trim();
        const value = colon === -1 ? "" : envHeaders.slice(colon + 1).trim();
        tracked.cdpHeaders = { ...(tracked.cdpHeaders ?? {}), [name]: value };
    }
    const envTimeout = env["PLAYWRIGHT_MCP_CDP_TIMEOUT"]?.trim();
    if (envTimeout) {
        const timeoutMs = Number(envTimeout);
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
            throw configError("PLAYWRIGHT_MCP_CDP_TIMEOUT", `is set to "${envTimeout}"; expected a non-negative number`, [
                "Use milliseconds, e.g. PLAYWRIGHT_MCP_CDP_TIMEOUT=5000, or unset it",
            ]);
        }
        tracked.cdpTimeout = timeoutMs;
    }
    const envUserDataDir = env["PLAYWRIGHT_MCP_USER_DATA_DIR"]?.trim();
    if (envUserDataDir) {
        tracked = overlay(tracked, { userDataDir: envUserDataDir }, "PLAYWRIGHT_MCP_USER_DATA_DIR");
        // Only the extension may use it; a launch always runs on indeed-axi's own profile.
        unused.add("userDataDir");
    }
    if (envBoolean(env["PLAYWRIGHT_MCP_ISOLATED"]))
        unused.add("isolated");
    const envExtension = envBoolean(env["PLAYWRIGHT_MCP_EXTENSION"]);
    if (envExtension !== undefined) {
        tracked.extension = envExtension;
        tracked.sources.extension = "PLAYWRIGHT_MCP_EXTENSION";
    }
    const browserName = tracked.browserName ?? "chromium";
    if (browserName !== "chromium") {
        const where = tracked.sources["browserName"] ?? "the Playwright CLI config";
        const fromEnv = where.startsWith("PLAYWRIGHT_");
        throw new AxiError(`${where} selects ${browserName}; indeed-axi drives the Chromium family only`, "VALIDATION_ERROR", [
            fromEnv
                ? `Set ${where} to a Chromium channel such as chrome, or unset it`
                : `Remove browser.browserName from ${where} so Playwright's default (chromium) applies`,
            "Or set PLAYWRIGHT_MCP_BROWSER=chrome for this command",
        ]);
    }
    const sortedUnapplied = () => [...unused].sort();
    if (tracked.cdpEndpoint) {
        const where = tracked.sources["cdpEndpoint"] ?? "the Playwright CLI config";
        const endpoint = tracked.cdpEndpoint;
        if (!isChannel(endpoint) && !/^(ws|wss|https?):\/\//i.test(endpoint)) {
            throw new AxiError(`${where} selects "${redact(displayEndpoint(endpoint))}" as the CDP endpoint; expected a CDP URL or a channel`, "VALIDATION_ERROR", [
                `Use a running browser by channel: ${CHROMIUM_CHANNELS.join(", ")}`,
                "Or a CDP endpoint such as http://localhost:9222",
            ]);
        }
        // Launch options take no part when attaching.
        for (const key of ["channel", "executablePath"]) {
            if (tracked[key] !== undefined)
                unused.add(key);
        }
        return {
            kind: "attach",
            endpoint,
            ...(tracked.cdpHeaders ? { headers: tracked.cdpHeaders } : {}),
            ...(tracked.cdpTimeout !== undefined ? { timeoutMs: tracked.cdpTimeout } : {}),
            label: attachLabel(endpoint),
            source: where,
            unapplied: sortedUnapplied(),
        };
    }
    if (tracked.extension) {
        // Same order as the CLI: a CDP endpoint (handled above) wins, otherwise
        // the extension connects to the installed browser of the channel.
        const configured = tracked.channel;
        const channel = configured && isChannel(configured) ? configured : "chrome";
        for (const key of ["channel", "executablePath", "userDataDir"])
            unused.delete(key);
        const profileDirName = env["PLAYWRIGHT_MCP_PROFILE_DIR_NAME"]?.trim() || undefined;
        return {
            kind: "extension",
            channel,
            ...(tracked.executablePath
                ? {
                    executablePath: validateExecutablePath(resolve(cwd, tracked.executablePath), tracked.sources["executablePath"] ?? "the Playwright CLI config"),
                }
                : {}),
            ...(tracked.userDataDir ? { userDataDir: resolve(cwd, tracked.userDataDir) } : {}),
            ...(profileDirName ? { profileDirName } : {}),
            label: extensionLabel(channel),
            source: tracked.sources.extension ?? "the Playwright CLI config",
            unapplied: sortedUnapplied(),
        };
    }
    const executableWhere = tracked.sources["executablePath"] ?? "the Playwright CLI config";
    const executablePath = tracked.executablePath
        ? validateExecutablePath(resolve(cwd, tracked.executablePath), executableWhere)
        : undefined;
    unused.delete("channel");
    unused.delete("executablePath");
    if (executablePath) {
        // The daemon spawns the executable and ignores any channel, so an
        // explicit binary is what runs - exactly as it does for Playwright.
        if (tracked.channel)
            unused.add("channel");
        return {
            kind: "launch",
            executablePath,
            label: basename(executablePath),
            source: executableWhere,
            unapplied: sortedUnapplied(),
        };
    }
    // The CLI's own default: with neither a browserName, a channel, nor an
    // executable configured, it launches Google Chrome.
    const channel = tracked.channel ?? (tracked.browserName === undefined ? "chrome" : undefined);
    return {
        kind: "launch",
        ...(channel ? { channel } : {}),
        label: channel ? channelLabel(channel) : DEFAULT_BROWSER_LABEL,
        source: channel
            ? tracked.sources["channel"] ?? "Playwright CLI default"
            : tracked.sources["browserName"] ?? "the Playwright CLI config",
        unapplied: sortedUnapplied(),
    };
}
/** The target as plain data, for `auth status` and the daemon state file. */
export function describeTarget(target) {
    return {
        mode: target.kind,
        label: target.label,
        source: target.source,
        ...(target.kind === "attach"
            ? { endpoint: displayEndpoint(target.endpoint) }
            : {
                ...(target.channel ? { channel: target.channel } : {}),
                ...(target.executablePath ? { executable_path: target.executablePath } : {}),
            }),
        // Keys of the shared Playwright config that indeed-axi deliberately
        // leaves alone, so nobody is surprised that a setting did not take effect.
        ...(target.unapplied.length > 0 ? { not_applied: target.unapplied } : {}),
    };
}
/**
 * The browser the Playwright CLI config selects - or why that config is
 * invalid. `auth status` diagnoses; opening the browser enforces it.
 */
export function browserTargetOrError(env, cwd) {
    try {
        return describeTarget(resolvePlaywrightBrowser(env, { cwd }));
    }
    catch (error) {
        return { error: errorDetail(error) };
    }
}
