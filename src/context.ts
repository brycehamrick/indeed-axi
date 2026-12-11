import { resolveConfig, type IndeedConfig } from "./lib/env.js";
import { loadDotEnv, mergeEnv } from "./lib/dotenv.js";
import { resolveStateDir } from "./browser/session.js";
import {
  daemonMode,
  defaultProbe,
  ensureDaemon,
  readDaemonState,
  stopDaemonBrowser,
  withDaemonPage,
  type DaemonConnection,
  type DaemonDeps,
  type DaemonMode,
} from "./browser/daemon.js";
import { browserTargetOrError } from "./browser/target.js";
import { withAppApi, type AppApi } from "./browser/appapi.js";
import { runDiscover, runLogin, runProbe, type LoginResult, type ProbeResult, type RunnerDeps } from "./browser/runners.js";
import type { AxiRenderable } from "./lib/output.js";

/**
 * Shared command context. Commands receive it lazily so `--help` and
 * version probing never touch the browser. Tests construct their own with
 * injected daemon deps and browser runners.
 */

export interface BrowserRunners {
  login(opts: { stateDir: string; timeoutMs: number }): Promise<LoginResult>;
  probe(opts: { stateDir: string }): Promise<ProbeResult>;
  discover(opts: {
    stateDir: string;
    url: string;
    loginTimeoutMs: number;
    maxWaitMs: number;
  }): Promise<{
    runDir: string;
    runId: string;
    url: string;
    exchanges: unknown[];
    documentCount: number;
    consoleErrors: string[];
    files: string[];
  }>;
}

export interface DaemonProbeInfo {
  running: boolean;
  /** launch: a browser indeed-axi started; attach/extension: the user's own. */
  mode?: DaemonMode;
  label?: string;
  port?: number;
  pid?: number;
  browserVersion?: string;
}

export interface DaemonEnsureInfo {
  started: boolean;
  mode: DaemonMode;
  label: string;
  /** launch only: the DevTools port. */
  port?: number;
  pid: number;
  since?: string;
}

export interface DaemonOps {
  ensure(): Promise<DaemonEnsureInfo>;
  withPage<T>(fn: (conn: DaemonConnection) => Promise<T>): Promise<T>;
  /** Read-only: never starts the browser. */
  probe(): Promise<DaemonProbeInfo>;
  stop(): Promise<"stopped" | "detached" | "not-running">;
  /**
   * The browser the Playwright CLI config selects - or why that config is
   * invalid. Read-only: it never starts anything.
   */
  target(): Record<string, unknown>;
}

export interface CommandContext {
  config: IndeedConfig;
  stateDir: string;
  browser: BrowserRunners;
  daemon: DaemonOps;
  /** In-page authenticated GraphQL transport (auto-starts the browser). */
  app<T>(fn: (api: AppApi) => Promise<T>): Promise<T>;
  /** Merged environment (process env + .env file). */
  env: NodeJS.ProcessEnv;
}

export function createCommandContext(browserDeps?: RunnerDeps): CommandContext {
  // Every command reads the browser selection from the same merged
  // environment (process env + working-dir .env), so one Playwright
  // setting governs them all.
  const env = mergeEnv(loadDotEnv(), process.env);
  const stateDir = resolveStateDir(env);
  const deps: DaemonDeps = { ...browserDeps, env: browserDeps?.env ?? env };
  return {
    config: resolveConfig(stateDir),
    stateDir,
    env,
    browser: {
      login: (opts) => runLogin({ ...opts, deps }),
      probe: (opts) => runProbe({ ...opts, deps }),
      discover: (opts) => runDiscover({ ...opts, deps }),
    },
    daemon: {
      ensure: async () => {
        const state = await ensureDaemon(stateDir, deps);
        return {
          started: state.started,
          mode: daemonMode(state),
          label: state.browser?.label ?? "the browser",
          ...(state.port !== undefined ? { port: state.port } : {}),
          pid: state.pid,
          since: state.startedAt,
        };
      },
      withPage: <T>(fn: (conn: DaemonConnection) => Promise<T>) => withDaemonPage(stateDir, fn, deps),
      probe: () => daemonProbe(stateDir, deps),
      stop: () => stopDaemonBrowser(stateDir, deps),
      target: () => browserTargetOrError(env, deps.cwd),
    },
    app: <T>(fn: (api: AppApi) => Promise<T>) => withAppApi(stateDir, deps, fn),
  };
}

/** Read-only daemon probe: reports liveness without launching anything. */
async function daemonProbe(stateDir: string, deps: DaemonDeps): Promise<DaemonProbeInfo> {
  const probe = deps.probe ?? defaultProbe;
  const state = readDaemonState(stateDir);
  if (!state) return { running: false };
  const result = await probe(state);
  if (!result.ok) return { running: false };
  return {
    running: true,
    mode: daemonMode(state),
    ...(state.browser?.label ? { label: state.browser.label } : {}),
    ...(state.port !== undefined ? { port: state.port } : {}),
    pid: state.pid,
    ...(result.browserVersion ? { browserVersion: result.browserVersion } : {}),
  };
}

let cached: CommandContext | undefined;

export function getCommandContext(): CommandContext {
  cached ??= createCommandContext();
  return cached;
}

export type { AxiRenderable };
