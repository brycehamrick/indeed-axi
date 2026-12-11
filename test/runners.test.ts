import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { openedNotice, runDiscover, runLogin, runProbe } from "../src/browser/runners.js";
import { readDaemonState, type DaemonState } from "../src/browser/daemon.js";
import { readSessionRecord } from "../src/browser/session.js";
import { fakeAttachedBrowser, noPlaywrightConfig } from "./browser-fixtures.js";

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "indeed-axi-runners-test-"));
}

/**
 * A tab that starts on about:blank and lands on a logged-in employers page
 * once navigated there.
 */
function loginTab(calls: string[], tab: Page): Page {
  let url = "about:blank";
  return Object.assign(tab, {
    url: () => url,
    goto: async (target: string) => {
      calls.push(`page.goto:${target}`);
      url = "https://employers.indeed.com/jobs";
    },
    waitForTimeout: async () => undefined,
    locator: () => ({ count: async () => 0 }),
  });
}

function browserWith(page: Page): Browser {
  const context = {
    pages: () => [page],
    newPage: async () => page,
    addInitScript: async () => undefined,
  } as unknown as BrowserContext;
  return { contexts: () => [context], close: async () => undefined } as unknown as Browser;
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

describe("runners follow the Playwright CLI config", () => {
  it("runLogin launches what the config selects, says which browser, and leaves it running", async () => {
    const dir = tempStateDir();
    const { env, cwd } = noPlaywrightConfig();
    const calls: string[] = [];
    const page = loginTab(calls, {
      evaluate: async (source: string) => source.includes("__iaInstall"),
    } as unknown as Page);
    const notices: string[] = [];
    const result = await runLogin({
      stateDir: dir,
      timeoutMs: 10_000,
      deps: {
        env,
        cwd,
        notice: (line) => notices.push(line),
        probe: async () => ({ ok: true }),
        spawn: () => ({ pid: 4242, hasExited: () => false }),
        connect: async () => browserWith(page),
      },
    });
    expect(result).toMatchObject({ started: true, mode: "launch", label: "Google Chrome (channel: chrome)" });
    expect(notices[0]).toBe(
      "[indeed-axi] opened Indeed employers in a visible window (Google Chrome (channel: chrome))",
    );
    expect(calls).toContain("page.goto:https://employers.indeed.com/");
    expect(readDaemonState(dir)?.browser?.channel).toBe("chrome");
    expect(readSessionRecord(dir)?.url).toBe("https://employers.indeed.com/jobs");
    expect(existsSync(join(dir, "lock"))).toBe(false);
  }, 20_000);

  it("runLogin connects through the extension and works only in its own tab", async () => {
    const dir = tempStateDir();
    const { cwd } = noPlaywrightConfig();
    const attached = fakeAttachedBrowser();
    const holderTab = await attached.context.newPage(); // the holder's tab: page@0000
    loginTab(attached.calls, holderTab);
    attached.calls.length = 0;
    const notices: string[] = [];
    const result = await runLogin({
      stateDir: dir,
      timeoutMs: 10_000,
      deps: {
        env: { PLAYWRIGHT_MCP_EXTENSION: "true" },
        cwd,
        notice: (line) => notices.push(line),
        probe: async () => ({ ok: true }),
        spawnHolder: () => ({
          pid: 5151,
          hasExited: () => false,
          release: () => undefined,
          lines: (async function* (): AsyncIterable<string> {
            // the holder reports the approval wait before it is ready
            yield JSON.stringify({
              event: "notice",
              line: "[indeed-axi] waiting for approval in running Google Chrome (Playwright extension) - click Connect on the Playwright extension page that opened in your browser...",
            });
            yield JSON.stringify({ event: "ready", state: EXTENSION_STATE });
          })(),
        }),
        connect: async () => attached.browser,
      },
    });
    expect(result).toMatchObject({
      started: true,
      mode: "extension",
      label: "running Google Chrome (Playwright extension)",
      url: "https://employers.indeed.com/jobs",
    });
    expect(notices[0]).toContain("waiting for approval in running Google Chrome (Playwright extension)");
    expect(notices[1]).toBe(
      "[indeed-axi] opened an Indeed tab in running Google Chrome (Playwright extension) - your own browser profile, through the Playwright extension; only that tab is touched",
    );
    expect(readDaemonState(dir)).toEqual(EXTENSION_STATE);
    // navigated the holder's tab, never opened another, never touched the user's
    expect(attached.calls).toContain("page.goto:https://employers.indeed.com/");
    expect(attached.ownTabs.length).toBe(1);
    expect(attached.calls).not.toContain("USER TAB CLOSED");
    expect(attached.calls).not.toContain("USER TAB EVALUATED");
  }, 20_000);

  it("runProbe reports which browser it probed", async () => {
    const dir = tempStateDir();
    const { env, cwd } = noPlaywrightConfig();
    const calls: string[] = [];
    const page = loginTab(calls, { evaluate: async () => true } as unknown as Page);
    const result = await runProbe({
      stateDir: dir,
      deps: {
        env,
        cwd,
        notice: () => undefined,
        probe: async () => ({ ok: true }),
        spawn: () => ({ pid: 4242, hasExited: () => false }),
        connect: async () => browserWith(page),
      },
    });
    expect(result).toMatchObject({ state: "logged-in", mode: "launch", started: true });
  }, 20_000);

  it("runDiscover refuses to connect to a running browser: it records the whole context", async () => {
    const dir = tempStateDir();
    const { cwd } = noPlaywrightConfig();
    let started = 0;
    const error = await runDiscover({
      stateDir: dir,
      url: "https://employers.indeed.com/",
      loginTimeoutMs: 10_000,
      maxWaitMs: 60_000,
      deps: {
        env: { PLAYWRIGHT_MCP_EXTENSION: "true" },
        cwd,
        spawn: () => {
          started += 1;
          return { pid: 1, hasExited: () => false };
        },
        spawnHolder: () => {
          started += 1;
          throw new Error("must not start a holder");
        },
      },
    }).catch((error: unknown) => error as AxiError);
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("needs indeed-axi's own browser profile");
    expect(error.suggestions?.join(" ")).toContain("extension setting");
    expect(started).toBe(0);
    expect(existsSync(join(dir, "runs"))).toBe(false);
  });
});

describe("openedNotice", () => {
  it("names the browser and, for the user's own, the one tab that is touched", () => {
    expect(openedNotice({ mode: "launch", browser: { mode: "launch", label: "Google Chrome (channel: chrome)", source: "x" } })).toBe(
      "[indeed-axi] opened Indeed employers in a visible window (Google Chrome (channel: chrome))",
    );
    expect(openedNotice({ mode: "attach", browser: { mode: "attach", label: "running Google Chrome (attached)", source: "x" } })).toContain(
      "only that tab is touched",
    );
    expect(openedNotice({})).toBe("[indeed-axi] opened Indeed employers in a visible window (the browser)");
  });
});
