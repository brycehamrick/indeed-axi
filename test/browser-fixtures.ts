import { afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { expect } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";

/**
 * Fakes for the browser transport: a place with no Playwright CLI config,
 * config files on demand, and a browser the user already had running.
 */

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/**
 * Somewhere with no Playwright CLI config at all: no HOME (so no global
 * config is read) and an empty working directory (so no project config).
 */
export function noPlaywrightConfig(): { env: NodeJS.ProcessEnv; cwd: string } {
  return { env: {}, cwd: tempDir("indeed-axi-pw-") };
}

/** Write a Playwright CLI config to `<dir>/.playwright/cli.config.json`. */
export function writePlaywrightConfig(dir: string, config: unknown): string {
  mkdirSync(join(dir, ".playwright"), { recursive: true });
  const path = join(join(dir, ".playwright"), "cli.config.json");
  writeFileSync(path, typeof config === "string" ? config : `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
}

/** Run a function that must fail with VALIDATION_ERROR and return the error. */
export function validationError(run: () => unknown): AxiError {
  try {
    run();
  } catch (error) {
    expect((error as AxiError).code).toBe("VALIDATION_ERROR");
    return error as AxiError;
  }
  throw new Error("expected a VALIDATION_ERROR");
}

export interface ScriptedPage {
  page: Page;
  /** Lifecycle calls made on the page, e.g. "page.close". */
  calls: string[];
}

/** A Page that records what was done to it. */
export function scriptedPage(url = "about:blank"): ScriptedPage {
  const calls: string[] = [];
  return { page: recordingPage(calls, url), calls };
}

/** A Page whose every call is appended to `calls`. */
export function recordingPage(calls: string[], url = "about:blank", installed = true): Page {
  return {
    url: () => url,
    on: () => undefined,
    off: () => undefined,
    close: async () => {
      calls.push("page.close");
    },
    evaluate: async (source: unknown) => {
      if (typeof source === "string") {
        // the collector check is a "Boolean(window && window.__iaInstall)" probe;
        // anything else is a script run as-is
        if (source.startsWith("Boolean(")) {
          calls.push("page.evaluate:init-check");
          return installed;
        }
        calls.push("page.evaluate:source");
        return undefined;
      }
      // an in-page function runs for real, against whatever globals the test stubbed
      calls.push("page.evaluate:fn");
      return (source as () => unknown)();
    },
    addInitScript: async () => {
      calls.push("page.addInitScript");
    },
  } as unknown as Page;
}

export interface AttachedBrowser {
  browser: Browser;
  context: BrowserContext;
  /** The tab the user had open before indeed-axi came along. */
  userTab: Page;
  /** Tabs indeed-axi opened through context.newPage(), oldest first. */
  ownTabs: Page[];
  /** Everything done to the browser, the context as a whole, or the user's tab. */
  calls: string[];
  /** Fire an event the code under test subscribed to on the browser. */
  emit(event: string): void;
}

export interface AttachedBrowserOptions {
  version?: string;
  /** guid reported for a page indeed-axi opened; defaults to "page@<n>". */
  guidOf?: (page: Page, index: number) => string | undefined;
  /** Whether tabs already carry the error collector (default: yes). */
  installed?: boolean;
}

/**
 * A browser that is already running: it has a tab the user had open before
 * indeed-axi came along. Anything that touches that tab, the context as a
 * whole, or the browser is recorded in `calls`, so a test can prove the
 * session left the rest of the browser alone.
 */
export function fakeAttachedBrowser(opts: AttachedBrowserOptions = {}): AttachedBrowser {
  const calls: string[] = [];
  const handlers = new Map<string, () => void>();
  let next = 0;
  const guidOf = opts.guidOf ?? ((_page: Page, index: number) => `page@${String(index).padStart(4, "0")}`);
  const userTab = {
    url: () => "https://mail.example.com/",
    close: async () => {
      calls.push("USER TAB CLOSED");
    },
    evaluate: async () => {
      calls.push("USER TAB EVALUATED");
      return undefined;
    },
  } as unknown as Page;
  const ownTabs: Page[] = [];
  const context = {
    pages: () => [userTab, ...ownTabs],
    newPage: async () => {
      calls.push("context.newPage");
      const tab = recordingPage(calls, "about:blank", opts.installed ?? true) as Page & { _guid?: string };
      Object.defineProperty(tab, "_guid", { value: guidOf(tab, next++) });
      ownTabs.push(tab);
      return tab;
    },
    addInitScript: async () => {
      calls.push("CONTEXT addInitScript");
    },
    on: () => undefined,
    off: () => undefined,
    close: async () => {
      calls.push("CONTEXT CLOSED");
    },
  } as unknown as BrowserContext;
  const browser = {
    contexts: () => [context],
    version: () => opts.version ?? "158.0.8127.108",
    on: (event: string, handler: () => void) => {
      calls.push(`browser.on:${event}`);
      handlers.set(event, handler);
    },
    close: async () => {
      calls.push("browser.close");
    },
  } as unknown as Browser;
  return {
    browser,
    context,
    userTab,
    ownTabs,
    calls,
    emit: (event) => handlers.get(event)?.(),
  };
}
