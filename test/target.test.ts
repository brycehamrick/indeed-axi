import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHROMIUM_CHANNELS,
  DEFAULT_BROWSER_LABEL,
  browserTargetOrError,
  describeTarget,
  displayEndpoint,
  resolvePlaywrightBrowser,
  usesManagedBuild,
} from "../src/browser/target.js";
import { noPlaywrightConfig, tempDir, validationError, writePlaywrightConfig } from "./browser-fixtures.js";

describe("resolvePlaywrightBrowser (mirrors the Playwright CLI)", () => {
  it("applies the Playwright CLI default with no config anywhere: Google Chrome", () => {
    const { env, cwd } = noPlaywrightConfig();
    expect(resolvePlaywrightBrowser(env, { cwd })).toEqual({
      kind: "launch",
      channel: "chrome",
      label: "Google Chrome (channel: chrome)",
      source: "Playwright CLI default",
      unapplied: [],
    });
  });

  it("reads the global config, the way playwright-cli does", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, { browser: { launchOptions: { channel: "chrome" } } });
    expect(resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") })).toMatchObject({
      kind: "launch",
      channel: "chrome",
      source: "~/.playwright/cli.config.json",
    });
  });

  it("lets the project config override the global one key by key", () => {
    const home = tempDir("indeed-axi-home-");
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(home, { browser: { launchOptions: { channel: "msedge", args: ["--x"] } } });
    writePlaywrightConfig(cwd, { browser: { launchOptions: { channel: "chrome" } } });
    const target = resolvePlaywrightBrowser({ HOME: home }, { cwd });
    expect(target).toMatchObject({
      kind: "launch",
      channel: "chrome",
      source: ".playwright/cli.config.json",
    });
    // inherited from the global config, and deliberately not applied here
    expect(target.unapplied).toEqual(["args"]);
  });

  it("honours PLAYWRIGHT_MCP_CONFIG as the project config", () => {
    const cwd = tempDir("indeed-axi-cwd-");
    mkdirSync(join(cwd, "custom"), { recursive: true });
    writeFileSync(
      join(cwd, "custom", "pw.json"),
      JSON.stringify({ browser: { launchOptions: { channel: "chromium" } } }),
    );
    // present, but loses to the variable - exactly as for playwright-cli
    writePlaywrightConfig(cwd, { browser: { launchOptions: { channel: "msedge" } } });
    const target = resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_CONFIG: join("custom", "pw.json") }, { cwd });
    expect(target).toMatchObject({
      channel: "chromium",
      label: "Chrome for Testing (channel: chromium)",
      source: "custom/pw.json",
    });
  });

  it("treats an explicit chromium browserName without a channel as the managed build", () => {
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(cwd, { browser: { browserName: "chromium" } });
    expect(resolvePlaywrightBrowser({}, { cwd })).toEqual({
      kind: "launch",
      label: DEFAULT_BROWSER_LABEL,
      source: ".playwright/cli.config.json",
      unapplied: [],
    });
  });

  it("follows PLAYWRIGHT_MCP_BROWSER and PLAYWRIGHT_MCP_EXECUTABLE_PATH over the files", () => {
    const home = tempDir("indeed-axi-home-");
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(home, { browser: { launchOptions: { channel: "msedge" } } });
    expect(
      resolvePlaywrightBrowser({ HOME: home, PLAYWRIGHT_MCP_BROWSER: "chromium" }, { cwd }),
    ).toMatchObject({ channel: "chrome-for-testing", source: "PLAYWRIGHT_MCP_BROWSER" });
    // a value the Playwright CLI does not recognise is ignored there as well
    expect(
      resolvePlaywrightBrowser({ HOME: home, PLAYWRIGHT_MCP_BROWSER: "not-a-browser" }, { cwd }),
    ).toMatchObject({ channel: "msedge" });

    // relative paths resolve against the working directory, as Playwright does
    writeFileSync(join(cwd, "brave"), "", "utf8");
    expect(resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_EXECUTABLE_PATH: "brave" }, { cwd })).toEqual({
      kind: "launch",
      executablePath: join(cwd, "brave"),
      label: "brave",
      source: "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
      unapplied: [],
    });
  });

  it("refuses engines it cannot drive, naming the setting that asked for them", () => {
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(cwd, { browser: { browserName: "firefox" } });
    expect(validationError(() => resolvePlaywrightBrowser({}, { cwd })).message).toMatch(
      /\.playwright\/cli\.config\.json selects firefox; indeed-axi drives the Chromium family only/,
    );
    const fromEnv = validationError(() =>
      resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_BROWSER: "webkit" }, { cwd: tempDir("indeed-axi-cwd-") }),
    );
    expect(fromEnv.message).toContain("PLAYWRIGHT_MCP_BROWSER selects webkit");
    expect(fromEnv.suggestions?.join(" ")).toContain("Set PLAYWRIGHT_MCP_BROWSER to a Chromium channel");
  });

  it("reports a broken config as VALIDATION_ERROR that names the file", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, "{ not json");
    expect(
      validationError(() => resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") })).message,
    ).toMatch(/~\/\.playwright\/cli\.config\.json is not valid JSON/);

    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(cwd, { browser: { launchOptions: { channel: 5 } } });
    expect(validationError(() => resolvePlaywrightBrowser({}, { cwd })).message).toContain(
      "expected a non-empty string",
    );

    const missing = validationError(() =>
      resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_CONFIG: "missing.json" }, { cwd: tempDir("indeed-axi-cwd-") }),
    );
    expect(missing.message).toContain("PLAYWRIGHT_MCP_CONFIG points at a missing file");
  });

  it("rejects a missing executable before anything launches", () => {
    const error = validationError(() =>
      resolvePlaywrightBrowser(
        { PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/nowhere/chrome" },
        { cwd: tempDir("indeed-axi-cwd-") },
      ),
    );
    expect(error.message).toContain("Browser executable not found");
    expect(error.message).toContain("PLAYWRIGHT_MCP_EXECUTABLE_PATH");
  });

  it("lets an executable path win over a channel, as it does for Playwright, and says so", () => {
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(cwd, { browser: { launchOptions: { channel: "chrome" } } });
    writeFileSync(join(cwd, "chrome-bin"), "", "utf8");
    const target = resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_EXECUTABLE_PATH: "chrome-bin" }, { cwd });
    expect(target).toMatchObject({ kind: "launch", executablePath: join(cwd, "chrome-bin") });
    expect(target.channel).toBeUndefined();
    expect(target.unapplied).toEqual(["channel"]);
  });

  it("lists the launch options it does not apply", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, {
      browser: { launchOptions: { channel: "chrome", args: ["--b"], headless: true } },
    });
    expect(resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") }).unapplied).toEqual([
      "args",
      "headless",
    ]);
  });

  it("says when a profile directory or an isolated profile was configured: the launch profile is its own", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, {
      browser: { userDataDir: "/somewhere/else", isolated: true, remoteEndpoint: "ws://127.0.0.1:1/x" },
    });
    const target = resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") });
    expect(target).toMatchObject({ kind: "launch", channel: "chrome" });
    expect(target.unapplied).toEqual(["isolated", "remoteEndpoint", "userDataDir"]);

    const fromEnv = resolvePlaywrightBrowser(
      { PLAYWRIGHT_MCP_USER_DATA_DIR: "ud", PLAYWRIGHT_MCP_ISOLATED: "true" },
      { cwd: tempDir("indeed-axi-cwd-") },
    );
    expect(fromEnv.unapplied).toEqual(["isolated", "userDataDir"]);
  });
});

describe("attach targets (browser.cdpEndpoint)", () => {
  it("attaches by channel when the config names one", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, { browser: { cdpEndpoint: "chrome" } });
    expect(resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") })).toEqual({
      kind: "attach",
      endpoint: "chrome",
      label: "running Google Chrome (attached)",
      source: "~/.playwright/cli.config.json",
      unapplied: [],
    });
  });

  it("attaches by URL from the environment and never shows embedded credentials", () => {
    const target = resolvePlaywrightBrowser(
      { PLAYWRIGHT_MCP_CDP_ENDPOINT: "http://user:secret-password@localhost:9222" },
      { cwd: tempDir("indeed-axi-cwd-") },
    );
    expect(target).toMatchObject({ kind: "attach", source: "PLAYWRIGHT_MCP_CDP_ENDPOINT" });
    expect(target.label).toBe("running browser (attached at http://localhost:9222/)");
    // the endpoint itself must stay intact for Playwright to dial it...
    expect(target.endpoint).toBe("http://user:secret-password@localhost:9222");
    // ...but nothing that is shown repeats the credentials
    expect(`${target.label} ${target.source} ${displayEndpoint(target.endpoint)}`).not.toContain("secret-password");
    expect(displayEndpoint(target.endpoint)).toBe("http://localhost:9222/");
    expect(displayEndpoint("chrome")).toBe("chrome");
  });

  it("takes the CDP headers and timeout from the config file and from the environment", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, {
      browser: { cdpEndpoint: "http://localhost:9222", cdpHeaders: { Authorization: "Bearer from-file" }, cdpTimeout: 5000 },
    });
    expect(resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") })).toMatchObject({
      kind: "attach",
      headers: { Authorization: "Bearer from-file" },
      timeoutMs: 5000,
    });
    // the environment merges over the file's headers, exactly as the CLI does
    const fromEnv = resolvePlaywrightBrowser(
      {
        HOME: home,
        PLAYWRIGHT_MCP_CDP_HEADERS: "X-Trace: yes",
        PLAYWRIGHT_MCP_CDP_TIMEOUT: "7000",
      },
      { cwd: tempDir("indeed-axi-cwd-") },
    );
    expect(fromEnv).toMatchObject({
      headers: { Authorization: "Bearer from-file", "X-Trace": "yes" },
      timeoutMs: 7000,
    });
    // nothing that is shown repeats a header value
    expect(JSON.stringify(describeTarget(fromEnv))).not.toContain("from-file");
    const bad = validationError(() =>
      resolvePlaywrightBrowser(
        { PLAYWRIGHT_MCP_CDP_ENDPOINT: "chrome", PLAYWRIGHT_MCP_CDP_TIMEOUT: "soon" },
        { cwd: tempDir("indeed-axi-cwd-") },
      ),
    );
    expect(bad.message).toContain("PLAYWRIGHT_MCP_CDP_TIMEOUT");
  });

  it("rejects an endpoint that is neither a channel nor a CDP URL", () => {
    const error = validationError(() =>
      resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_CDP_ENDPOINT: "localhost:9222" }, { cwd: tempDir("indeed-axi-cwd-") }),
    );
    expect(error.message).toContain("expected a CDP URL or a channel");
    expect(error.suggestions?.join(" ")).toContain("chrome, chrome-beta");
  });

  it("takes precedence over launch options and says they were not applied", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, {
      browser: {
        cdpEndpoint: "chrome",
        launchOptions: { channel: "msedge" },
      },
    });
    const target = resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") });
    expect(target).toMatchObject({ kind: "attach", endpoint: "chrome" });
    expect(target.unapplied).toEqual(["channel"]);
  });
});

describe("extension targets (PLAYWRIGHT_MCP_EXTENSION)", () => {
  it("connects through the Playwright extension when the setting is on", () => {
    expect(resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_EXTENSION: "true" }, { cwd: tempDir("indeed-axi-cwd-") })).toEqual({
      kind: "extension",
      channel: "chrome",
      label: "running Google Chrome (Playwright extension)",
      source: "PLAYWRIGHT_MCP_EXTENSION",
      unapplied: [],
    });
  });

  it("takes the extension setting from a config file, and lets a project switch it off", () => {
    const home = tempDir("indeed-axi-home-");
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(home, { extension: true });
    expect(resolvePlaywrightBrowser({ HOME: home }, { cwd })).toMatchObject({
      kind: "extension",
      source: "~/.playwright/cli.config.json",
    });
    writePlaywrightConfig(cwd, { extension: false });
    expect(resolvePlaywrightBrowser({ HOME: home }, { cwd })).toMatchObject({ kind: "launch", channel: "chrome" });
  });

  it("gives the extension the selected channel, executable, and profile directory", () => {
    const cwd = tempDir("indeed-axi-cwd-");
    expect(
      resolvePlaywrightBrowser({ PLAYWRIGHT_MCP_EXTENSION: "1", PLAYWRIGHT_MCP_BROWSER: "msedge" }, { cwd }),
    ).toMatchObject({ kind: "extension", channel: "msedge" });
    writeFileSync(join(cwd, "chrome"), "", "utf8");
    const target = resolvePlaywrightBrowser(
      {
        PLAYWRIGHT_MCP_EXTENSION: "true",
        PLAYWRIGHT_MCP_USER_DATA_DIR: "ud",
        PLAYWRIGHT_MCP_EXECUTABLE_PATH: "chrome",
        PLAYWRIGHT_MCP_PROFILE_DIR_NAME: "Profile 1",
      },
      { cwd },
    );
    expect(target).toMatchObject({
      kind: "extension",
      userDataDir: join(cwd, "ud"),
      executablePath: join(cwd, "chrome"),
      profileDirName: "Profile 1",
    });
    // the profile directory is the extension's business, not a launch option left alone
    expect(target.unapplied).toEqual([]);
  });

  it("takes the profile directory from the config file as well, which a launch would have ignored", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, { extension: true, browser: { userDataDir: "/Users/someone/Chrome-Test" } });
    const target = resolvePlaywrightBrowser({ HOME: home }, { cwd: tempDir("indeed-axi-cwd-") });
    expect(target).toMatchObject({ kind: "extension", userDataDir: "/Users/someone/Chrome-Test" });
    expect(target.unapplied).toEqual([]);
  });

  it("a CDP endpoint wins over the extension setting, as it does for the CLI", () => {
    expect(
      resolvePlaywrightBrowser(
        { PLAYWRIGHT_MCP_EXTENSION: "true", PLAYWRIGHT_MCP_CDP_ENDPOINT: "chrome" },
        { cwd: tempDir("indeed-axi-cwd-") },
      ),
    ).toMatchObject({ kind: "attach" });
  });

  it("PLAYWRIGHT_MCP_EXTENSION=false switches it off again for one command, whatever the files say", () => {
    const home = tempDir("indeed-axi-home-");
    writePlaywrightConfig(home, { extension: true });
    for (const off of ["false", "0"]) {
      const target = resolvePlaywrightBrowser({ HOME: home, PLAYWRIGHT_MCP_EXTENSION: off }, { cwd: tempDir("indeed-axi-cwd-") });
      expect(target).toMatchObject({ kind: "launch", channel: "chrome" });
    }
    // any other value is ignored there as well, so the file's setting stands
    expect(resolvePlaywrightBrowser({ HOME: home, PLAYWRIGHT_MCP_EXTENSION: "nope" }, { cwd: tempDir("indeed-axi-cwd-") })).toMatchObject({
      kind: "extension",
    });
  });
});

describe("describeTarget / channels", () => {
  it("renders the target as plain data without secrets", () => {
    const launch = resolvePlaywrightBrowser({}, { cwd: tempDir("indeed-axi-cwd-") });
    expect(describeTarget(launch)).toEqual({
      mode: "launch",
      label: "Google Chrome (channel: chrome)",
      source: "Playwright CLI default",
      channel: "chrome",
    });
    const attached = resolvePlaywrightBrowser(
      {
        PLAYWRIGHT_MCP_CDP_ENDPOINT: "http://u:p@localhost:9222",
        PLAYWRIGHT_MCP_CDP_HEADERS: "Authorization: Bearer cdp-token-value",
      },
      { cwd: tempDir("indeed-axi-cwd-") },
    );
    const described = describeTarget(attached);
    expect(described["endpoint"]).toBe("http://localhost:9222/");
    expect(JSON.stringify(described)).not.toContain("cdp-token-value");
  });

  it("reports an invalid config as an error instead of throwing", () => {
    const cwd = tempDir("indeed-axi-cwd-");
    writePlaywrightConfig(cwd, "{ broken");
    const described = browserTargetOrError({}, cwd);
    expect(Object.keys(described)).toEqual(["error"]);
    expect(String(described["error"])).toMatch(/^\.playwright\/cli\.config\.json is not valid JSON \(.+\)$/);
  });

  it("knows which channels are Playwright's own build", () => {
    expect(usesManagedBuild(undefined)).toBe(true);
    expect(usesManagedBuild("chrome-for-testing")).toBe(true);
    expect(usesManagedBuild("chrome")).toBe(false);
    expect(CHROMIUM_CHANNELS).toContain("chrome");
  });
});
