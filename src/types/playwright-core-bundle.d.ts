/**
 * playwright-core publishes its internal bundle as the subpath
 * `playwright-core/lib/coreBundle` (it is in the package's `exports`). The
 * bundle ships no types, so this declares only what indeed-axi calls:
 *
 * - `tools.createBrowserWithInfo`: the browser factory the playwright-cli
 *   daemon itself uses, which is what makes the Playwright extension
 *   reachable without running that daemon.
 * - `registry`: a channel's installed binary (`registry.registry.findExecutable`,
 *   the same lookup playwright-cli uses to tell whether Chrome is installed).
 *
 * It is not a public Playwright API. Every member is optional on purpose: if
 * a future playwright-core drops or reshapes it, indeed-axi reports that at
 * runtime instead of failing to load.
 */
declare module "playwright-core/lib/coreBundle" {
  import type { Browser } from "playwright-core";

  export interface BrowserWithInfo {
    browser: Browser;
    /**
     * playwright-core 1.64+ binds the browser itself and returns the endpoint
     * clients can connect to; older versions return no endpoint here.
     */
    endpoint?: string;
    /** "own" when Playwright started the browser, "attached" when it connected to one. */
    ownership?: "own" | "attached";
  }

  export interface Executable {
    /** Absolute path when the binary is on disk; undefined when it is not installed. */
    executablePath(): string | undefined;
  }

  export const tools: {
    /**
     * Opens a browser in any of the playwright-cli modes and publishes it for
     * playwright-cli clients. Called with `extension` enabled, it starts the
     * extension relay, opens the approval page in the user's browser, waits
     * for the approval, and connects.
     */
    createBrowserWithInfo?: (
      config: {
        browser: {
          browserName: "chromium";
          launchOptions: Record<string, unknown>;
          contextOptions: Record<string, unknown>;
          userDataDir?: string;
        };
        extension?: boolean;
      },
      clientInfo: { clientName: string; version: string; workspaceDir: string | undefined },
      cliOptions: { extension: true; browser: string; executablePath?: string },
      bindOptions: { title: string; workspaceDir: string | undefined },
    ) => Promise<BrowserWithInfo>;
  };

  /** The bundle's `registry` namespace; the registry instance itself is nested inside it. */
  export const registry: {
    registry?: {
      findExecutable?: (name: string) => Executable | undefined;
    };
  };
}
