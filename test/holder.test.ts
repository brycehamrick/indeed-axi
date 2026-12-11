import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import type { Browser } from "playwright-core";
import { readDaemonState, writeDaemonState } from "../src/browser/daemon.js";
import { HOLDER_TITLE, holderErrorEvent, runHolder, type HolderDeps, type HolderEvent } from "../src/browser/holder.js";
import {
  extensionFailedError,
  hiddenDefaultProfile,
  withPlaywrightEnvironment,
} from "../src/browser/extension.js";
import { fakeAttachedBrowser, noPlaywrightConfig, tempDir } from "./browser-fixtures.js";

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "indeed-axi-holder-test-"));
}

const BASE_TIME = "2026-09-28T00:00:00.000Z";

interface Harness {
  events: HolderEvent[];
  bound: string[];
  unbound: boolean;
  opened: string[];
  attached: ReturnType<typeof fakeAttachedBrowser>;
}

/** Holder deps over an attached browser: only Playwright's own transports are faked. */
function harness(
  env: NodeJS.ProcessEnv,
  opts: { attached?: ReturnType<typeof fakeAttachedBrowser>; open?: HolderDeps["open"] } = {},
): { deps: HolderDeps; state: Harness } {
  const attached = opts.attached ?? fakeAttachedBrowser();
  const state: Harness = { events: [], bound: [], unbound: false, opened: [], attached };
  const deps: HolderDeps = {
    env,
    cwd: noPlaywrightConfig().cwd,
    pid: 4242,
    now: () => new Date(BASE_TIME),
    // nothing may depend on the machine these tests run on
    profileDiscovery: { platform: "linux" },
    emit: (event) => state.events.push(event),
    open:
      opts.open ??
      (async (target) => {
        state.opened.push(target.kind);
        return { browser: attached.browser };
      }),
    bind: async (_browser, title) => {
      state.bound.push(title);
      return "/tmp/pw-test/browser.sock";
    },
    unbind: async () => {
      state.unbound = true;
    },
  };
  return { deps, state };
}

const ATTACH_ENV = { PLAYWRIGHT_MCP_CDP_ENDPOINT: "chrome" };
const EXTENSION_ENV = { PLAYWRIGHT_MCP_EXTENSION: "true" };

describe("runHolder (a browser the user already has running)", () => {
  it("connects, opens one tab of its own, publishes the browser, and records how to reach it", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(ATTACH_ENV);
    const holder = await runHolder({ stateDir: dir, deps });

    expect(state.opened).toEqual(["attach"]);
    expect(state.bound).toEqual([HOLDER_TITLE]);
    expect(holder.state).toEqual({
      mode: "attach",
      endpoint: "/tmp/pw-test/browser.sock",
      pid: 4242,
      startedAt: BASE_TIME,
      tab: "page@0000",
      browser: {
        mode: "attach",
        label: "running Google Chrome (attached)",
        source: "PLAYWRIGHT_MCP_CDP_ENDPOINT",
        endpoint: "chrome",
        version: "158.0.8127.108",
      },
    });
    expect(readDaemonState(dir)).toEqual(holder.state);
    expect(state.events).toEqual([{ event: "ready", state: holder.state }]);

    // exactly one tab, and the collector went on that tab - not on the
    // context, which is every tab the user has open
    expect(state.attached.ownTabs.length).toBe(1);
    expect(state.attached.calls).toEqual([
      "context.newPage",
      "page.addInitScript",
      "page.evaluate:source",
      "browser.on:disconnected",
    ]);
  });

  it("stop closes only the tab on record, withdraws the endpoint, disconnects - and is idempotent", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(ATTACH_ENV);
    const holder = await runHolder({ stateDir: dir, deps });
    state.attached.calls.length = 0;

    await holder.stop();
    await holder.stop();
    await holder.done;

    expect(state.attached.calls).toEqual(["page.close", "browser.close"]);
    expect(state.unbound).toBe(true);
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(false);
  });

  it("closes the tab a command put on record, not one the user has since closed", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(ATTACH_ENV);
    const holder = await runHolder({ stateDir: dir, deps });
    // the user closed the holder's tab; a later command opened a replacement
    await state.attached.context.newPage();
    writeDaemonState(dir, { ...holder.state, tab: "page@0001" });
    state.attached.calls.length = 0;

    await holder.stop();

    // the first tab is gone from the browser, so only the one on record is closed
    expect(state.attached.calls).toEqual(["page.close", "browser.close"]);
  });

  it("cleans up by itself when the browser disconnects", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(ATTACH_ENV);
    const holder = await runHolder({ stateDir: dir, deps });
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(true);

    state.attached.emit("disconnected");
    await holder.done;

    expect(state.unbound).toBe(true);
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(false);
  });

  it("never touches the tab the user had open", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(ATTACH_ENV);
    const holder = await runHolder({ stateDir: dir, deps });
    await holder.stop();
    expect(state.attached.calls).not.toContain("USER TAB CLOSED");
    expect(state.attached.calls).not.toContain("USER TAB EVALUATED");
    expect(state.attached.calls).not.toContain("CONTEXT CLOSED");
    expect(state.attached.calls).not.toContain("CONTEXT addInitScript");
  });

  it("uses the endpoint playwright-core 1.64+ binds inside the factory, without binding twice", async () => {
    const dir = tempStateDir();
    const attached = fakeAttachedBrowser();
    const bound: string[] = [];
    const holder = await runHolder({
      stateDir: dir,
      deps: {
        env: ATTACH_ENV,
        cwd: noPlaywrightConfig().cwd,
        pid: 4242,
        now: () => new Date(BASE_TIME),
        profileDiscovery: { platform: "linux" },
        emit: () => undefined,
        open: async () => ({ browser: attached.browser, endpoint: "/tmp/pw-test/factory.sock" }),
        bind: async (_browser, title) => {
          bound.push(title);
          return "/tmp/pw-test/browser.sock";
        },
      },
    });
    expect(bound).toEqual([]);
    expect(holder.state.endpoint).toBe("/tmp/pw-test/factory.sock");
  });

  it("fails before recording anything when the browser exposes no default context", async () => {
    const dir = tempStateDir();
    const calls: string[] = [];
    const browser = {
      contexts: () => [],
      close: async () => {
        calls.push("browser.close");
      },
    } as unknown as Browser;
    const error = await runHolder({
      stateDir: dir,
      deps: {
        env: ATTACH_ENV,
        cwd: noPlaywrightConfig().cwd,
        profileDiscovery: { platform: "linux" },
        emit: () => undefined,
        open: async () => ({ browser }),
      },
    }).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("exposes no default context");
    expect(calls).toEqual(["browser.close"]);
    expect(readDaemonState(dir)).toBeNull();
  });

  it("fails when this playwright-core cannot identify pages, before publishing anything", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(ATTACH_ENV, {
      attached: fakeAttachedBrowser({ guidOf: () => undefined }),
    });
    const error = await runHolder({ stateDir: dir, deps }).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("does not identify pages");
    expect(state.bound).toEqual([]);
    expect(readDaemonState(dir)).toBeNull();
  });
});

describe("runHolder through the extension", () => {
  it("says what must be approved before the wait starts", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(EXTENSION_ENV);
    await runHolder({ stateDir: dir, deps });
    expect(state.opened).toEqual(["extension"]);
    expect(state.events[0]).toMatchObject({
      event: "notice",
      line: "[indeed-axi] waiting for approval in running Google Chrome (Playwright extension) - click Connect on the Playwright extension page that opened in your browser...",
    });

    const withToken = harness({ ...EXTENSION_ENV, PLAYWRIGHT_MCP_EXTENSION_TOKEN: "t" });
    await runHolder({ stateDir: tempStateDir(), deps: withToken.deps });
    expect(withToken.state.events[0]?.line).toContain("approves this by itself");
    expect(withToken.state.events[0]?.line).not.toContain("waiting for approval");
  });

  it("records the extension mode and the channel it connected by", async () => {
    const dir = tempStateDir();
    const { deps } = harness(EXTENSION_ENV);
    const holder = await runHolder({ stateDir: dir, deps });
    expect(holder.state.mode).toBe("extension");
    expect(holder.state.browser).toMatchObject({
      mode: "extension",
      channel: "chrome",
      label: "running Google Chrome (Playwright extension)",
    });
  });

  it("reports Chrome's real version when the extension relay answers with a placeholder", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.108 Safari/537.36" });
    const dir = tempStateDir();
    const { deps, state } = harness(EXTENSION_ENV, { attached: fakeAttachedBrowser({ version: "Extension-Bridge" }) });
    try {
      const holder = await runHolder({ stateDir: dir, deps });
      // read from the user agent of our tab - never from a page the user had open
      expect(holder.state.browser?.version).toBe("Chrome/158.0.8127.108");
      expect(state.attached.calls).toContain("page.evaluate:fn");
      expect(state.attached.calls).not.toContain("USER TAB EVALUATED");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("on a macOS terminal that may not list the Chrome profiles, uses the Default profile and says so", async () => {
    const dir = tempStateDir();
    const { deps, state } = harness(EXTENSION_ENV);
    deps.profileDiscovery = {
      platform: "darwin",
      home: "/Users/someone",
      readdir: async () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
      access: async () => undefined,
    };
    let bridgeEnv: NodeJS.ProcessEnv | undefined;
    deps.open = async (target, env) => {
      bridgeEnv = env;
      state.opened.push(target.kind);
      return { browser: state.attached.browser };
    };
    await runHolder({ stateDir: dir, deps });
    // the bridge is told which profile to use, the way Playwright expects it
    expect(bridgeEnv?.["PLAYWRIGHT_MCP_PROFILE_DIR_NAME"]).toBe("Default");
    expect(state.events[0]).toMatchObject({ event: "notice" });
    expect(state.events[0]?.line).toContain("using the Default profile");
    expect(state.events[1]).toMatchObject({ event: "notice" });
    expect(state.events[1]?.line).toContain("waiting for approval");
  });

  it("maps an extension that is not installed to install guidance", async () => {
    const dir = tempStateDir();
    const { deps } = harness(EXTENSION_ENV, {
      open: async () => {
        throw new Error(
          'Playwright Extension not found in "/u/Library/Application Support/Google/Chrome". Install it from https://chromewebstore.google.com/detail/playwright-extension/x, or set the profile.',
        );
      },
    });
    const error = await runHolder({ stateDir: dir, deps }).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("browser attach failed (running Google Chrome (Playwright extension))");
    expect(error.message).toContain("Install it from https://chromewebstore");
    const help = error.suggestions?.join(" ") ?? "";
    expect(help).toContain("Install the Playwright extension in that browser profile");
    // macOS may hide the profile list from the terminal: name the profile instead
    expect(help).toContain("PLAYWRIGHT_MCP_PROFILE_DIR_NAME=Default");
    expect(help).toContain("turn the extension setting off (PLAYWRIGHT_MCP_EXTENSION)");
  });

  it("reaches Playwright's real browser factory (negative path: an empty profile has no extension)", async () => {
    // Exercises the real bridge - the bundle subpath, the factory call, and
    // the error mapping. The profile directory is an empty scratch dir, and
    // HOME is scratch as well, so Playwright stops before starting a relay
    // and never looks at, let alone opens, a real browser profile.
    vi.stubEnv("HOME", tempDir("indeed-axi-fake-home-"));
    try {
      const stateDir = tempStateDir();
      const userDataDir = tempDir("indeed-axi-empty-profile-");
      const error = await runHolder({
        stateDir,
        deps: {
          env: { ...EXTENSION_ENV, PLAYWRIGHT_MCP_USER_DATA_DIR: userDataDir, HOME: process.env["HOME"] },
          cwd: noPlaywrightConfig().cwd,
          profileDiscovery: { platform: "linux" },
          emit: () => undefined,
        },
      }).catch((error: unknown) => error as AxiError);
      expect(error).toBeInstanceOf(AxiError);
      expect(error.code).toBe("LAUNCH_ERROR");
      // the scratch directory is the one that was searched
      expect(error.message).toContain(`Playwright Extension not found in "${userDataDir}"`);
      expect(error.message).not.toContain(homedir());
      expect(readDaemonState(stateDir)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("maps a connection nobody approved to advice that fits the cause", () => {
    const target = {
      kind: "extension",
      channel: "chrome",
      label: "running Google Chrome (Playwright extension)",
      source: "PLAYWRIGHT_MCP_EXTENSION",
      unapplied: [],
    } as const;
    // the timed-out form only occurs with a token set (Playwright waits indefinitely otherwise)
    const timedOut = extensionFailedError(
      new Error("Playwright extension did not connect within 30s after opening the connect page."),
      target,
    );
    expect(timedOut.suggestions?.join(" ")).toContain("The approval did not come through in time");
    expect(timedOut.suggestions?.join(" ")).toContain("PLAYWRIGHT_MCP_EXTENSION_TOKEN matches the token");

    const declined = extensionFailedError(new Error("Target page, context or browser has been closed"), target);
    expect(declined.suggestions?.join(" ")).toContain("Approve the connection in the browser");

    // no profile-naming hint once the profile is already named
    const named = extensionFailedError(new Error("Playwright Extension not found in anywhere"), { ...target, profileDirName: "Default" });
    expect(named.suggestions?.join(" ")).not.toContain("PLAYWRIGHT_MCP_PROFILE_DIR_NAME");
  });
});

describe("hiddenDefaultProfile (macOS terminals without Full Disk Access)", () => {
  const target = {
    kind: "extension",
    channel: "chrome",
    label: "running Google Chrome (Playwright extension)",
    source: "PLAYWRIGHT_MCP_EXTENSION",
    unapplied: [],
  } as const;
  const denied = {
    platform: "darwin" as NodeJS.Platform,
    home: "/Users/someone",
    readdir: async () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    },
    access: async (path: string) => {
      if (!path.includes("/Default/Extensions/")) throw new Error("ENOENT");
    },
  };

  it("names Default when the profile list is hidden but Default carries the extension", async () => {
    expect(await hiddenDefaultProfile(target, denied)).toBe("Default");
    const looked: string[] = [];
    await hiddenDefaultProfile(target, { ...denied, access: async (path) => void looked.push(path) });
    expect(looked).toEqual(["/Users/someone/Library/Application Support/Google/Chrome/Default/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm"]);
  });

  it("stays out of the way when the profiles can be listed, another profile is named, or it is not macOS", async () => {
    expect(await hiddenDefaultProfile(target, { ...denied, readdir: async () => [] })).toBeUndefined();
    expect(await hiddenDefaultProfile({ ...target, profileDirName: "Profile 1" }, denied)).toBeUndefined();
    expect(await hiddenDefaultProfile({ ...target, userDataDir: "/tmp/ud" }, denied)).toBeUndefined();
    expect(await hiddenDefaultProfile({ ...target, channel: "msedge" }, denied)).toBeUndefined();
    expect(await hiddenDefaultProfile(target, { ...denied, platform: "linux" })).toBeUndefined();
    // a listing failure that is not a permission problem is not ours to fix
    expect(await hiddenDefaultProfile(target, { ...denied, readdir: async () => { throw new Error("ENOENT"); } })).toBeUndefined();
  });

  it("leaves it to the real error when Default does not carry the extension either", async () => {
    expect(await hiddenDefaultProfile(target, { ...denied, access: async () => { throw new Error("ENOENT"); } })).toBeUndefined();
  });
});

describe("withPlaywrightEnvironment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("shows the bridge only this session's environment, ambient token included", async () => {
    vi.stubEnv("PLAYWRIGHT_MCP_EXTENSION_TOKEN", "ambient-token");
    vi.stubEnv("PLAYWRIGHT_MCP_EXECUTABLE_PATH", "/ambient/chrome");
    const seen: Array<NodeJS.ProcessEnv> = [];
    await withPlaywrightEnvironment({ PLAYWRIGHT_MCP_EXTENSION_TOKEN: "session-token" }, async () => {
      seen.push({
        token: process.env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"],
        executable: process.env["PLAYWRIGHT_MCP_EXECUTABLE_PATH"],
      });
      throw new Error("the bridge failed");
    }).catch(() => undefined);
    // inside: exactly what the session resolved, and nothing ambient
    expect(seen).toEqual([{ token: "session-token", executable: undefined }]);
    // afterwards: the process environment is untouched, failure or not
    expect(process.env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]).toBe("ambient-token");
    expect(process.env["PLAYWRIGHT_MCP_EXECUTABLE_PATH"]).toBe("/ambient/chrome");
  });
});

describe("holderErrorEvent", () => {
  it("carries a structured error as-is and wraps anything else", () => {
    expect(
      holderErrorEvent(new AxiError("nope", "AUTH_ERROR", ["Run `indeed-axi auth login`"])),
    ).toEqual({
      event: "error",
      message: "nope",
      code: "AUTH_ERROR",
      suggestions: ["Run `indeed-axi auth login`"],
    });
    expect(holderErrorEvent(new Error("socket hang up"))).toMatchObject({
      event: "error",
      code: "LAUNCH_ERROR",
      message: "the browser could not be attached: socket hang up",
    });
  });
});
