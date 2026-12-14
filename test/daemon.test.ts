import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  awaitHolderReady,
  connectDaemon,
  daemonMode,
  defaultChannelPath,
  ensureDaemon,
  launchExecutable,
  pageGuid,
  readDaemonState,
  startDaemonBrowser,
  startDaemonHolder,
  stopDaemonBrowser,
  writeDaemonState,
  type DaemonDeps,
  type DaemonState,
  type SpawnedHolder,
} from "../src/browser/daemon.js";
import type { AttachTarget, ExtensionTarget, LaunchTarget } from "../src/browser/target.js";
import { fakeAttachedBrowser, noPlaywrightConfig, tempDir, writePlaywrightConfig } from "./browser-fixtures.js";

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "indeed-axi-daemon-test-"));
}

const BASE_TIME = Date.parse("2026-09-28T00:00:00Z");

const CHROME: LaunchTarget = {
  kind: "launch",
  channel: "chrome",
  label: "Google Chrome (channel: chrome)",
  source: "~/.playwright/cli.config.json",
  unapplied: [],
};

const ATTACHED: AttachTarget = {
  kind: "attach",
  endpoint: "chrome",
  label: "running Google Chrome (attached)",
  source: "PLAYWRIGHT_MCP_CDP_ENDPOINT",
  unapplied: [],
};

const EXTENSION: ExtensionTarget = {
  kind: "extension",
  channel: "chrome",
  label: "running Google Chrome (Playwright extension)",
  source: "PLAYWRIGHT_MCP_EXTENSION",
  unapplied: [],
};

/**
 * Daemon deps with nothing real: no Playwright CLI config anywhere, a
 * browser that starts instantly, and processes that die when killed.
 */
function depsWith(overrides: Partial<DaemonDeps> = {}): DaemonDeps {
  const { env, cwd } = noPlaywrightConfig();
  const { kill: onKill, isAlive, ...rest } = overrides;
  const killed = new Set<number>();
  return {
    env,
    cwd,
    freePort: async () => 46000,
    executable: () => "/usr/bin/true-chrome",
    spawn: () => ({ pid: 4242, hasExited: () => false }),
    probe: async () => ({ ok: true, browserVersion: "Chrome/130.0.0.0" }),
    connect: async () => fakeBrowser(),
    sleep: async () => undefined,
    now: () => new Date(BASE_TIME),
    ...rest,
    // whatever a test wants to observe about kills, a killed pid is gone
    kill: (pid, signal) => {
      killed.add(pid);
      onKill?.(pid, signal);
    },
    isAlive: isAlive ?? ((pid) => !killed.has(pid)),
  };
}

function fakeBrowser(): Browser {
  const context = fakeContext();
  return {
    contexts: () => [context],
    close: async () => undefined,
  } as unknown as Browser;
}

function fakeContext(): BrowserContext {
  const page = fakePage();
  const listeners: { page?: (page: Page) => void } = {};
  return {
    pages: () => [page],
    newPage: async () => page,
    addInitScript: async () => undefined,
    on: (event: string, handler: (page: Page) => void) => {
      if (event === "page") listeners.page = handler;
    },
  } as unknown as BrowserContext;
}

export function fakePage(url = "https://employers.indeed.com/c/dashboard"): Page {
  return {
    url: () => url,
    evaluate: async (source: string) => {
      if (source.includes("__iaInstall")) return true;
      if (source.includes("__iaErrors")) return [] as string[];
      return {
        url,
        title: "Employer dashboard",
        lines: ['- link "Candidates" [ref=e1]'],
        refs: 1,
      };
    },
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    locator: () => ({
      count: async () => 1,
      click: async () => undefined,
      fill: async () => undefined,
      selectOption: async () => undefined,
    }),
    keyboard: { press: async () => undefined },
    screenshot: async () => undefined,
    on: () => undefined,
  } as unknown as Page;
}

/** A holder process that prints the given protocol lines, then stays silent. */
function fakeHolder(lines: string[], pid = 5151): SpawnedHolder & { released: boolean } {
  const holder = {
    pid,
    released: false,
    hasExited: () => false,
    release: () => {
      holder.released = true;
    },
    lines: (async function* (): AsyncIterable<string> {
      for (const line of lines) yield line;
      // silent from here on: neither "ready" nor an exit, like a holder
      // that is still waiting for somebody at the browser
      await new Promise<never>(() => undefined);
    })(),
  };
  return holder;
}

/** A holder that prints its lines and then exits. */
function exitedHolder(lines: string[], pid = 5151): SpawnedHolder {
  return {
    pid,
    hasExited: () => false,
    release: () => undefined,
    lines: (async function* (): AsyncIterable<string> {
      for (const line of lines) yield line;
    })(),
  };
}

const EXTENSION_STATE: DaemonState = {
  mode: "extension",
  endpoint: "/tmp/pw-test/browser.sock",
  pid: 5151,
  startedAt: "2026-09-28T00:00:00Z",
  tab: "page@0000",
  browser: {
    mode: "extension",
    label: "running Google Chrome (Playwright extension)",
    source: "PLAYWRIGHT_MCP_EXTENSION",
    channel: "chrome",
    version: "158.0.8127.108",
  },
};

const readyLine = (state: DaemonState = EXTENSION_STATE): string => JSON.stringify({ event: "ready", state });

describe("daemon state", () => {
  it("round-trips and tolerates corruption", () => {
    const dir = tempStateDir();
    expect(readDaemonState(dir)).toBeNull();
    writeDaemonState(dir, { mode: "launch", port: 46000, pid: 99, startedAt: "2026-09-28T00:00:00Z" });
    expect(readDaemonState(dir)).toEqual({ mode: "launch", port: 46000, pid: 99, startedAt: "2026-09-28T00:00:00Z" });
    writeDaemonState(dir, EXTENSION_STATE);
    expect(readDaemonState(dir)).toEqual(EXTENSION_STATE);
  });

  it("reads a state file written before modes existed as a launched browser", () => {
    const dir = tempStateDir();
    writeFileSync(join(dir, "browser-daemon.json"), JSON.stringify({ port: 50141, pid: 27976, startedAt: "x" }));
    const state = readDaemonState(dir);
    expect(state).toEqual({ port: 50141, pid: 27976, startedAt: "x" });
    expect(daemonMode(state as DaemonState)).toBe("launch");
  });

  it("rejects a state file that has neither a port nor an endpoint", () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { mode: "extension", pid: 1, startedAt: "x" });
    expect(readDaemonState(dir)).toBeNull();
  });
});

describe("launchExecutable (the browser the Playwright config selects)", () => {
  const bundled =
    "/cache/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const target = (channel?: string): LaunchTarget => ({
    kind: "launch",
    ...(channel ? { channel } : {}),
    label: channel ? `channel: ${channel}` : "Playwright-managed browser (Google Chrome for Testing)",
    source: "test",
    unapplied: [],
  });
  const resolvers = {
    bundledPath: () => bundled,
    channelPath: (channel: string) => (channel === "chrome" ? system : null),
  };

  it("spawns Google Chrome for the CLI's default channel, chrome", () => {
    expect(launchExecutable(target("chrome"), resolvers)).toBe(system);
  });

  it("spawns Playwright's own build when no channel is configured, and for the chromium channels", () => {
    expect(launchExecutable(target(), resolvers)).toBe(bundled);
    expect(launchExecutable(target("chromium"), resolvers)).toBe(bundled);
    expect(launchExecutable(target("chrome-for-testing"), resolvers)).toBe(bundled);
  });

  it("uses an explicit executable path as given", () => {
    expect(
      launchExecutable({ ...target("chrome"), executablePath: "/custom/chrome" }, { bundledPath: () => null }),
    ).toBe("/custom/chrome");
  });

  it("fails loud, with the fix, when the selected browser is not installed", () => {
    try {
      launchExecutable(target(), { bundledPath: () => null });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AxiError).code).toBe("LAUNCH_ERROR");
      expect((error as AxiError).message).toContain("is not installed");
      expect((error as AxiError).suggestions?.join(" ")).toContain("npx playwright-core install chromium");
    }
    try {
      launchExecutable(target("chrome"), { bundledPath: () => bundled, channelPath: () => null });
      expect.unreachable("must throw");
    } catch (error) {
      expect((error as AxiError).code).toBe("LAUNCH_ERROR");
      expect((error as AxiError).message).toContain("is not installed at its standard location");
      expect((error as AxiError).suggestions?.join(" ")).toContain("PLAYWRIGHT_MCP_EXECUTABLE_PATH");
    }
  });

  it("asks Playwright's registry for a channel's real binary", () => {
    expect(defaultChannelPath("not-a-channel")).toBeNull();
    const chrome = defaultChannelPath("chrome");
    // installed or not, on this machine or another - never a crash
    expect(chrome === null || chrome.endsWith("Google Chrome")).toBe(true);
  });
});

describe("startDaemonBrowser", () => {
  it("spawns the selected browser with the cdp port and user-data-dir, then writes state", async () => {
    const dir = tempStateDir();
    const spawns: { command: string; args: string[]; userDataDir: string }[] = [];
    const deps = depsWith({
      spawn: (command, args, userDataDir) => {
        spawns.push({ command, args, userDataDir });
        return { pid: 4242, hasExited: () => false };
      },
    });
    const state = await startDaemonBrowser(dir, CHROME, deps);
    expect(state).toEqual({
      mode: "launch",
      port: 46000,
      pid: 4242,
      startedAt: "2026-09-28T00:00:00.000Z",
      browser: {
        mode: "launch",
        label: "Google Chrome (channel: chrome)",
        source: "~/.playwright/cli.config.json",
        channel: "chrome",
        binary: "/usr/bin/true-chrome",
      },
    });
    expect(spawns.length).toBe(1);
    expect(spawns[0]?.args).toContain("--remote-debugging-port=46000");
    expect(spawns[0]?.userDataDir).toBe(join(dir, "browser-profile"));
    expect(readDaemonState(dir)).toEqual(state);
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("fails loudly when the browser exits immediately (singleton conflict)", async () => {
    const dir = tempStateDir();
    const deps = depsWith({ spawn: () => ({ pid: 555, hasExited: () => true }) });
    const error = await startDaemonBrowser(dir, CHROME, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("exited immediately");
    expect(readDaemonState(dir)).toBeNull();
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });
});

describe("ensureDaemon", () => {
  it("reuses a reachable daemon without spawning", async () => {
    const dir = tempStateDir();
    const state = await startDaemonBrowser(dir, CHROME, depsWith());
    const deps = depsWith({
      spawn: () => {
        throw new Error("must not spawn");
      },
    });
    const result = await ensureDaemon(dir, deps);
    expect(result.started).toBe(false);
    expect(result.pid).toBe(state.pid);
  });

  it("starts a fresh daemon when the state is stale", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { mode: "launch", port: 46000, pid: 99, startedAt: "old" });
    let spawned = false;
    const deps = depsWith({
      probe: async () => (spawned ? { ok: true, browserVersion: "Chrome/130.0.0.0" } : { ok: false }),
      spawn: () => {
        spawned = true;
        return { pid: 4242, hasExited: () => false };
      },
    });
    const result = await ensureDaemon(dir, deps);
    expect(result.started).toBe(true);
    expect(result.pid).toBe(4242);
  });

  it("replaces a daemon from before modes existed: which browser it was is not on record", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { port: 50141, pid: 27976, startedAt: "old" });
    const kills: [number, string][] = [];
    const deps = depsWith({
      // the old browser answers until it is killed; the new one answers at once
      probe: async (state) => ({ ok: state.pid === 27976 ? !isKilled(27976) : state.pid === 4242 }),
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    const result = await ensureDaemon(dir, deps);
    expect(result.started).toBe(true);
    expect(result.pid).toBe(4242);
    expect(killedOldBrowser()).toBe(true);

    function isKilled(pid: number): boolean {
      return kills.some(([killed]) => killed === pid);
    }
    function killedOldBrowser(): boolean {
      return kills.some(([pid, signal]) => pid === 27976 && signal === "SIGTERM");
    }
  });

  it("follows the Playwright CLI config: launches what it selects", async () => {
    const dir = tempStateDir();
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, { browser: { launchOptions: { channel: "msedge" } } });
    const seen: Array<string | undefined> = [];
    const result = await ensureDaemon(
      dir,
      depsWith({
        env: { HOME: home },
        executable: (target) => {
          seen.push(target.channel);
          return "/usr/bin/true-chrome";
        },
      }),
    );
    expect(seen).toEqual(["msedge"]);
    expect(result.browser?.channel).toBe("msedge");
    expect(result.browser?.source).toBe("~/.playwright/cli.config.json");
  });

  it("rejects an invalid config before anything opens", async () => {
    const dir = tempStateDir();
    let started = 0;
    const deps = depsWith({
      env: { PLAYWRIGHT_MCP_BROWSER: "firefox" },
      spawn: () => {
        started += 1;
        return { pid: 1, hasExited: () => false };
      },
      spawnHolder: () => {
        started += 1;
        throw new Error("must not start a holder");
      },
    });
    await expect(ensureDaemon(dir, deps)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(started).toBe(0);
    expect(readDaemonState(dir)).toBeNull();
  });

  it("replaces a running browser that is not the one the config selects now", async () => {
    const dir = tempStateDir();
    const first = await startDaemonBrowser(dir, CHROME, depsWith());
    const kills: [number, string][] = [];
    let holders = 0;
    const deps = depsWith({
      env: { PLAYWRIGHT_MCP_EXTENSION: "true" },
      // the first browser answers until it is killed
      probe: async (state) => ({ ok: !kills.some(([pid]) => pid === state.pid) }),
      kill: (pid, signal) => kills.push([pid, signal]),
      spawnHolder: () => {
        holders += 1;
        return fakeHolder([readyLine()]);
      },
    });
    const result = await ensureDaemon(dir, deps);
    expect(result.started).toBe(true);
    expect(kills).toEqual([[first.pid, "SIGTERM"]]);
    expect(holders).toBe(1);
    expect(daemonMode(result)).toBe("extension");
    expect(readDaemonState(dir)).toEqual(EXTENSION_STATE);
  });

  it("keeps the running browser when the config still selects it", async () => {
    const dir = tempStateDir();
    await ensureDaemon(dir, depsWith());
    const again = await ensureDaemon(dir, depsWith({ spawn: () => {
      throw new Error("must not spawn");
    } }));
    expect(again.started).toBe(false);
  });

  it("keeps a running extension holder whose profile selection is unchanged", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    let holders = 0;
    const result = await ensureDaemon(
      dir,
      depsWith({
        env: { PLAYWRIGHT_MCP_EXTENSION: "true" },
        spawnHolder: () => {
          holders += 1;
          return fakeHolder([readyLine()]);
        },
      }),
    );
    expect(result.started).toBe(false);
    expect(holders).toBe(0);
  });

  it("replaces a running extension holder when the profile to connect through changed", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    const kills: [number, string][] = [];
    let holders = 0;
    const result = await ensureDaemon(
      dir,
      depsWith({
        env: { PLAYWRIGHT_MCP_EXTENSION: "true", PLAYWRIGHT_MCP_USER_DATA_DIR: "/other/chrome-profile" },
        spawnHolder: () => {
          holders += 1;
          return fakeHolder([readyLine()]);
        },
        kill: (pid, signal) => kills.push([pid, signal]),
      }),
    );
    expect(result.started).toBe(true);
    expect(holders).toBe(1);
    expect(kills).toEqual([[5151, "SIGTERM"]]); // the old holder, not the browser
  });
});

describe("awaitHolderReady (the holder's startup protocol)", () => {
  it("forwards notices and ends on ready", async () => {
    const notices: string[] = [];
    const holder = fakeHolder(["", "not json", readyLine()]);
    const state = await awaitHolderReady(holder, { timeoutMs: 1000, notice: (line) => notices.push(line) });
    expect(state).toEqual(EXTENSION_STATE);
    expect(notices).toEqual([]);
    expect(holder.released).toBe(true);
  });

  it("maps an error event to a structured failure", async () => {
    const holder = fakeHolder([
      JSON.stringify({ event: "error", message: "nope", code: "AUTH_ERROR", suggestions: ["retry"] }),
    ]);
    const error = await awaitHolderReady(holder, { timeoutMs: 1000, notice: () => undefined }).catch(
      (error: unknown) => error as AxiError,
    );
    expect(error).toMatchObject({ code: "AUTH_ERROR", message: "nope", suggestions: ["retry"] });
  });

  it("fails when the holder exits before the browser is connected", async () => {
    const error = await awaitHolderReady(exitedHolder([]), { timeoutMs: 1000, notice: () => undefined }).catch(
      (error: unknown) => error as AxiError,
    );
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("exited before the browser was connected");
  });

  it("gives up after the timeout when nobody approves the connection", async () => {
    const started = Date.now();
    const error = await awaitHolderReady(fakeHolder([]), { timeoutMs: 30, notice: () => undefined }).catch(
      (error: unknown) => error as AxiError,
    );
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("within 30ms");
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});

describe("startDaemonHolder (attach / extension)", () => {
  it("takes the state from the holder's ready event and records it", async () => {
    const dir = tempStateDir();
    const notices: string[] = [];
    const holder = fakeHolder([
      JSON.stringify({ event: "notice", line: "[indeed-axi] waiting for approval..." }),
      readyLine(),
    ]);
    const seen: Array<{ env: NodeJS.ProcessEnv; cwd: string; stateDir: string }> = [];
    const deps = depsWith({
      env: { PLAYWRIGHT_MCP_EXTENSION: "true" },
      notice: (line) => notices.push(line),
      spawnHolder: (opts) => {
        seen.push(opts);
        return holder;
      },
    });
    const state = await startDaemonHolder(dir, EXTENSION, deps);
    expect(state).toEqual(EXTENSION_STATE);
    expect(readDaemonState(dir)).toEqual(EXTENSION_STATE);
    // the holder is handed the session's environment and working directory
    expect(seen[0]?.env["PLAYWRIGHT_MCP_EXTENSION"]).toBe("true");
    expect(seen[0]?.stateDir).toBe(dir);
    expect(seen[0]?.cwd).toBe(deps.cwd);
    expect(notices).toEqual(["[indeed-axi] waiting for approval..."]);
    expect(holder.released).toBe(true);
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("maps the holder's error to a structured failure and stops the holder", async () => {
    const dir = tempStateDir();
    const kills: [number, string][] = [];
    const holder = fakeHolder([
      JSON.stringify({
        event: "error",
        message: "browser attach failed (running Google Chrome (attached)): Could not connect to chrome",
        code: "LAUNCH_ERROR",
        suggestions: ["Open chrome://inspect/#remote-debugging"],
      }),
    ]);
    const deps = depsWith({
      env: { PLAYWRIGHT_MCP_CDP_ENDPOINT: "chrome" },
      spawnHolder: () => holder,
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    const error = await startDaemonHolder(dir, ATTACHED, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("Could not connect to chrome");
    expect(error.suggestions).toEqual(["Open chrome://inspect/#remote-debugging"]);
    expect(kills).toEqual([[5151, "SIGTERM"]]);
    expect(readDaemonState(dir)).toBeNull();
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("refuses a state that is not the one it asked for, and stops the holder", async () => {
    const dir = tempStateDir();
    const kills: [number, string][] = [];
    const deps = depsWith({
      spawnHolder: () => fakeHolder([readyLine({ ...EXTENSION_STATE, mode: "launch" })]),
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    const error = await startDaemonHolder(dir, ATTACHED, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("unexpected state");
    expect(kills).toEqual([[5151, "SIGTERM"]]);
    expect(readDaemonState(dir)).toBeNull();
  });

  it("wraps a crash of the startup channel", async () => {
    const dir = tempStateDir();
    const deps = depsWith({
      spawnHolder: () => ({
        pid: 5151,
        hasExited: () => false,
        release: () => undefined,
        lines: (async function* (): AsyncIterable<string> {
          throw new Error("read EPIPE");
        })(),
      }),
    });
    const error = await startDaemonHolder(dir, ATTACHED, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("read EPIPE");
  });
});

describe("connectDaemon", () => {
  it("hands the caller the default context page and disconnects", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { mode: "launch", port: 46000, pid: 99, startedAt: "2026-09-28T00:00:00Z" });
    let closed = false;
    const seen: DaemonState[] = [];
    const deps = depsWith({
      connect: async (state) => {
        seen.push(state);
        return {
          contexts: () => [fakeContext()],
          close: async () => {
            closed = true;
          },
        } as unknown as Browser;
      },
    });
    const conn = await connectDaemon(dir, deps);
    expect(conn.mode).toBe("launch");
    expect(conn.page.url()).toBe("https://employers.indeed.com/c/dashboard");
    await conn.disconnect();
    expect(closed).toBe(true);
    // a launched browser is reached on its DevTools port
    expect(seen[0]?.port).toBe(46000);
  });

  it("raises DAEMON_NOT_RUNNING when nothing is reachable", async () => {
    const dir = tempStateDir();
    const deps = depsWith({ probe: async () => ({ ok: false }) });
    await expect(connectDaemon(dir, deps)).rejects.toMatchObject({
      code: "DAEMON_NOT_RUNNING",
    });
  });

  it("turns a failed connection into DAEMON_NOT_RUNNING with a way forward", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { mode: "launch", port: 46000, pid: 99, startedAt: "x" });
    const deps = depsWith({
      connect: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:46000");
      },
    });
    const error = await connectDaemon(dir, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("DAEMON_NOT_RUNNING");
    expect(error.message).toContain("ECONNREFUSED");
    expect(error.suggestions?.join(" ")).toContain("browser open");
    // a launched browser is probed on its port again by the next command
    expect(readDaemonState(dir)?.port).toBe(46000);
  });

  it("when an attached browser's endpoint stops answering, stops the holder so the next command starts fresh", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    const kills: [number, string][] = [];
    const deps = depsWith({
      probe: async () => ({ ok: true }), // the pid is still alive...
      connect: async () => {
        throw new Error("connect ENOENT /tmp/pw-test/browser.sock"); // ...but its endpoint is gone
      },
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    const error = await connectDaemon(dir, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("DAEMON_NOT_RUNNING");
    expect(kills).toEqual([[5151, "SIGTERM"]]);
    expect(readDaemonState(dir)).toBeNull();
    // ...so the next command does not trust the stale state and starts a new holder
    const fresh = await ensureDaemon(
      dir,
      depsWith({ env: { PLAYWRIGHT_MCP_EXTENSION: "true" }, spawnHolder: () => fakeHolder([readyLine()]) }),
    );
    expect(fresh.started).toBe(true);
  });

  it("in a browser the user is also using, works only in the tab on record", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    const attached = fakeAttachedBrowser();
    await attached.context.newPage(); // the holder's tab: page@0000
    attached.calls.length = 0;
    const seen: DaemonState[] = [];
    const deps = depsWith({
      probe: async () => ({ ok: true }),
      connect: async (state) => {
        seen.push(state);
        return attached.browser;
      },
    });
    const conn = await connectDaemon(dir, deps);
    expect(conn.mode).toBe("extension");
    expect(conn.label).toBe("running Google Chrome (Playwright extension)");
    // connected on the endpoint the holder published, and handed the holder's tab
    expect(seen[0]?.endpoint).toBe("/tmp/pw-test/browser.sock");
    expect(conn.page).toBe(attached.ownTabs[0]);
    // nothing else in the user's browser was touched: no new tab, no script
    // on the context (which is every tab the user has)
    expect(attached.calls).toEqual(["page.evaluate:init-check"]);
    await conn.disconnect();
    expect(attached.calls).toEqual(["page.evaluate:init-check", "browser.close"]);
    expect(attached.ownTabs.length).toBe(1);
  });

  it("opens a fresh tab of its own when the user closed the one on record", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { ...EXTENSION_STATE, tab: "page@gone" });
    const attached = fakeAttachedBrowser({ installed: false });
    await attached.context.newPage(); // an older tab, not on record any more
    attached.calls.length = 0;
    const deps = depsWith({ probe: async () => ({ ok: true }), connect: async () => attached.browser });
    const conn = await connectDaemon(dir, deps);
    expect(attached.ownTabs.length).toBe(2);
    expect(conn.page).toBe(attached.ownTabs[1]);
    // the state file now points at the new tab, so the holder closes the right one
    expect(readDaemonState(dir)?.tab).toBe("page@0001");
    // the collector goes on that tab only - never on the context
    expect(attached.calls).toEqual(["context.newPage", "page.evaluate:init-check", "page.evaluate:source"]);
  });

  it("refuses a browser that exposes no default context", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    const calls: string[] = [];
    const deps = depsWith({
      probe: async () => ({ ok: true }),
      connect: async () =>
        ({
          contexts: () => [],
          close: async () => {
            calls.push("browser.close");
          },
        }) as unknown as Browser,
    });
    const error = await connectDaemon(dir, deps).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("LAUNCH_ERROR");
    expect(error.message).toContain("no default context");
    expect(calls).toEqual(["browser.close"]);
  });
});

describe("pageGuid", () => {
  it("reads the id every client of the same browser agrees on", () => {
    expect(pageGuid({ _guid: "page@abc" } as unknown as Page)).toBe("page@abc");
    expect(pageGuid({} as unknown as Page)).toBeUndefined();
  });
});

describe("stopDaemonBrowser", () => {
  it("kills the recorded pid of a launched browser and clears the state", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { mode: "launch", port: 46000, pid: 99, startedAt: "2026-09-28T00:00:00Z" });
    const kills: [number, string][] = [];
    const deps = depsWith({
      probe: async (state) => ({ ok: !kills.some(([pid]) => pid === state.pid) }),
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    const result = await stopDaemonBrowser(dir, deps);
    expect(result).toBe("stopped");
    expect(kills).toEqual([[99, "SIGTERM"]]);
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(false);
  });

  it("detaches from a browser the user had running: stops the holder, never the browser", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    const kills: [number, string][] = [];
    const deps = depsWith({
      kill: (pid, signal) => kills.push([pid, signal]),
    });
    const result = await stopDaemonBrowser(dir, deps);
    expect(result).toBe("detached");
    expect(kills).toEqual([[5151, "SIGTERM"]]); // the holder, not the browser
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(false);
  });

  it("escalates to SIGKILL when the holder ignores SIGTERM", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, EXTENSION_STATE);
    const kills: [number, string][] = [];
    let clock = BASE_TIME;
    const deps = depsWith({
      isAlive: () => true,
      kill: (pid, signal) => kills.push([pid, signal]),
      // the stop deadline is 5s; each look at the clock moves 4s
      now: () => new Date((clock += 4_000)),
    });
    const result = await stopDaemonBrowser(dir, deps);
    expect(result).toBe("detached");
    expect(kills).toEqual([
      [5151, "SIGTERM"],
      [5151, "SIGKILL"],
    ]);
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(false);
  });

  it("is a no-op when nothing is running", async () => {
    const dir = tempStateDir();
    const result = await stopDaemonBrowser(dir, depsWith());
    expect(result).toBe("not-running");
  });

  it("clears the state of a launched browser that is already gone", async () => {
    const dir = tempStateDir();
    writeDaemonState(dir, { mode: "launch", port: 46000, pid: 99, startedAt: "x" });
    const result = await stopDaemonBrowser(dir, depsWith({ probe: async () => ({ ok: false }) }));
    expect(result).toBe("not-running");
    expect(existsSync(join(dir, "browser-daemon.json"))).toBe(false);
  });
});
