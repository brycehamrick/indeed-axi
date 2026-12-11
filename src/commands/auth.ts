import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { optionalInt, parseFlags, type FlagDefinition } from "../lib/args.js";
import { renderResult } from "../lib/output.js";
import { errorMessage } from "../lib/guard.js";
import {
  deleteSessionRecord,
  profileDir,
  profileExists,
  purgeProfile,
  readSessionRecord,
} from "../browser/session.js";
import type { CommandContext } from "../context.js";

export const AUTH_HELP = `indeed-axi auth - employer browser-session state

subcommands:
  auth status            report the browser session state (--browser to probe live)
  auth login             open the browser and wait for manual login
  auth logout            close the browser and clear the session record (--purge deletes the profile)

flags:
  --timeout <ms>         (login) max wait for manual login (default 300000)
  --browser              (status) verify the live session in the browser
  --purge                (logout) delete the browser profile and session record
  --json                 machine-readable JSON instead of TOON

browser: the same one the Playwright CLI is configured to use - there is
nothing Indeed-specific to set. Read in order, later wins per key:
  1. ~/.playwright/cli.config.json
  2. PLAYWRIGHT_MCP_CONFIG, else .playwright/cli.config.json in the working dir
  3. PLAYWRIGHT_MCP_BROWSER, PLAYWRIGHT_MCP_EXECUTABLE_PATH,
     PLAYWRIGHT_MCP_CDP_ENDPOINT, PLAYWRIGHT_MCP_EXTENSION
With none of these the Playwright CLI default applies: Google Chrome.

launch (default): a visible window on a dedicated persistent profile under
~/.indeed-axi/browser-profile - never your primary Chrome profile. Taken
from the config: browser.launchOptions.channel and .executablePath. Always
headed; other launch options stay indeed-axi's own (listed as not_applied).

extension: PLAYWRIGHT_MCP_EXTENSION=true (or "extension": true in the config)
connects to your running Chrome through the Playwright extension ("Playwright
MCP Bridge", from the Chrome Web Store) and works in one tab of its own,
closing only that tab when done. Every connection asks for approval on a
page in that browser unless PLAYWRIGHT_MCP_EXTENSION_TOKEN matches the
extension's token. Nothing else about the browser changes, and no remote
debugging is involved. If the profile cannot be found (macOS may hide the
profile list from the terminal), name it: PLAYWRIGHT_MCP_PROFILE_DIR_NAME=Default
The variable is read from the environment like any other, so exporting it
makes every command attach to that browser; PLAYWRIGHT_MCP_EXTENSION=false
indeed-axi <command> opts a single command out (discover needs that: it
refuses to record in a browser you are also using).

attach: browser.cdpEndpoint opens one tab of its own in a browser that is
already running, and closes only that tab when done:
  "chrome"               your running Chrome and its active profile. Enable
                         once at chrome://inspect/#remote-debugging: "Allow
                         remote debugging for this browser instance"
  http://localhost:9222  a browser started with a remote-debugging port
browser.cdpEndpoint takes precedence over the extension setting.

Login is manual (email + password, 2FA / verification codes included). The
Playwright browser is the only client for indeed.com; cookies are never
exported or replayed.

There is no API key: Indeed exposes no public employer API, so everything
goes through the authenticated browser.

examples:
  indeed-axi auth status
  indeed-axi auth login
  indeed-axi auth login --timeout 600000
  indeed-axi auth logout --purge`;

const STATUS_FLAGS: Record<string, FlagDefinition> = {
  browser: { type: "boolean" },
  json: { type: "boolean" },
};

const LOGIN_FLAGS: Record<string, FlagDefinition> = {
  timeout: { type: "string" },
  json: { type: "boolean" },
};

const LOGOUT_FLAGS: Record<string, FlagDefinition> = {
  purge: { type: "boolean" },
  json: { type: "boolean" },
};

export async function authCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  if (sub === undefined) {
    return { help_text: AUTH_HELP };
  }
  if (sub === "status") return status(args.slice(1), ctx);
  if (sub === "login") return login(args.slice(1), ctx);
  if (sub === "logout") return logout(args.slice(1), ctx);
  throw new AxiError(`auth: unknown subcommand: ${sub}`, "VALIDATION_ERROR", [
    "Implemented: `auth status`, `auth login`, `auth logout`",
    "Run `indeed-axi auth --help` for the reference",
  ]);
}

/** "attach" reads better as "attached" in a sentence; the other modes are fine as they are. */
function modeWord(mode: unknown): string {
  return mode === "attach" ? "attached" : String(mode);
}

/** True when the browser is the user's own: no profile of ours is involved. */
function usesOwnBrowser(target: Record<string, unknown>): boolean {
  return target["mode"] === "attach" || target["mode"] === "extension";
}

function browserSection(ctx: CommandContext): Record<string, unknown> {
  const record = readSessionRecord(ctx.stateDir);
  const target = ctx.daemon.target();
  return {
    profile: usesOwnBrowser(target)
      ? `not used (${modeWord(target["mode"])} sessions run in your own browser)`
      : profileExists(ctx.stateDir)
        ? "present"
        : "missing",
    last_login: record?.lastLogin ?? null,
    ...(record ? { last_url: record.url } : {}),
    browser: target,
  };
}

/** Next steps that depend on what the live probe saw. */
function probeHelp(state: string): string[] {
  return state === "logged-in"
    ? []
    : ["Run `indeed-axi auth login` to sign in (the browser opens on the Indeed employers page)"];
}

async function status(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = "indeed-axi auth status";
  const { values } = parseFlags(args, commandPath, STATUS_FLAGS);
  const json = values["json"] === true;

  let browser: Record<string, unknown>;
  const liveHelp: string[] = [];
  if (values["browser"] === true) {
    try {
      const probe = await ctx.browser.probe({ stateDir: ctx.stateDir });
      browser = {
        ...browserSection(ctx),
        live: {
          state: probe.state,
          url: probe.url,
          browser: probe.label,
          mode: probe.mode,
        },
      };
      liveHelp.push(...probeHelp(probe.state));
    } catch (error) {
      browser = {
        ...browserSection(ctx),
        live: { error: errorMessage(error) },
      };
    }
  } else {
    browser = { ...browserSection(ctx), live: "not probed (pass --browser to verify live)" };
  }

  const loggedIn = typeof browser.live === "object" && (browser.live as { state?: string }).state === "logged-in";
  return renderResult(
    {
      auth: {
        browser_session: browser,
      },
      help: loggedIn
        ? [
            "Run `indeed-axi browser open` to start driving the employer dashboard",
            "Run `indeed-axi discover` to record dashboard traffic for domain commands",
          ]
        : [
            "Run `indeed-axi auth login` to establish the employer session",
            "Run `indeed-axi auth status --browser` to re-verify anytime",
            ...liveHelp,
          ],
    },
    json,
  );
}

async function login(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = "indeed-axi auth login";
  const { values } = parseFlags(args, commandPath, LOGIN_FLAGS);
  const json = values["json"] === true;
  const timeoutMs =
    optionalInt(values, "timeout", { min: 10_000, max: 3_600_000 }) ?? 300_000;

  const result = await ctx.browser.login({ stateDir: ctx.stateDir, timeoutMs });
  const mode = result.mode ?? "launch";
  const ownBrowser = mode !== "launch";
  return renderResult(
    {
      auth: {
        browser_session: {
          logged_in: true,
          url: result.url,
          profile:
            mode === "attach"
              ? "your own browser (attached)"
              : mode === "extension"
                ? "your own browser (Playwright extension)"
                : profileDir(ctx.stateDir),
          browser: `running (${result.label ?? mode})`,
        },
      },
      help: ownBrowser
        ? [
            "Run `indeed-axi auth status --browser` to re-verify anytime",
            "The session lives in that browser's own profile; indeed-axi stored nothing but its record",
            "Run `indeed-axi browser close` when done - it closes only the Indeed tab and the connection",
          ]
        : [
            "Run `indeed-axi auth status --browser` to re-verify anytime",
            "Run `indeed-axi browser open` to start driving the dashboard",
            "Run `indeed-axi discover` to record dashboard traffic for domain commands",
          ],
    },
    json,
  );
}

async function logout(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = "indeed-axi auth logout";
  const { values } = parseFlags(args, commandPath, LOGOUT_FLAGS);
  const json = values["json"] === true;

  // A browser the user already had open - attached over CDP or connected
  // through the extension - has no profile of ours to purge, and must never
  // be touched beyond our own tab and connection.
  const target = ctx.daemon.target();
  const ownBrowser = usesOwnBrowser(target);
  const stopped = await ctx.daemon.stop();

  if (values["purge"] === true && !ownBrowser) {
    purgeProfile(ctx.stateDir);
    return renderResult(
      {
        auth: {
          browser_session: { profile: "deleted", session_record: "deleted" },
        },
        browser: stopped,
        help: ["Run `indeed-axi auth login` to create a fresh profile and log in again"],
      },
      json,
    );
  }

  const hadRecord = readSessionRecord(ctx.stateDir) !== null;
  deleteSessionRecord(ctx.stateDir);
  return renderResult(
    {
      auth: {
        browser_session: {
          session_record: hadRecord ? "deleted" : "absent",
          profile: ownBrowser
            ? `not used (${modeWord(target["mode"])} sessions run in your own browser)`
            : profileExists(ctx.stateDir)
              ? "kept (pass --purge to delete)"
              : "missing",
        },
      },
      browser: stopped,
      help: ownBrowser
        ? [
            "Nothing to purge: that browser is not indeed-axi's, so it owns no profile here",
            "Only the Indeed tab and indeed-axi's connection were closed - sign out of Indeed there yourself if that is what you need",
          ]
        : [
            "Run `indeed-axi auth logout --purge` to delete the browser profile too",
            "Run `indeed-axi auth login` to log in again",
          ],
    },
    json,
  );
}
