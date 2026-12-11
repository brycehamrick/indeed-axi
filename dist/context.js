import { resolveConfig } from "./lib/env.js";
import { loadDotEnv, mergeEnv } from "./lib/dotenv.js";
import { resolveStateDir } from "./browser/session.js";
import { daemonMode, defaultProbe, ensureDaemon, readDaemonState, stopDaemonBrowser, withDaemonPage, } from "./browser/daemon.js";
import { browserTargetOrError } from "./browser/target.js";
import { withAppApi } from "./browser/appapi.js";
import { runDiscover, runLogin, runProbe } from "./browser/runners.js";
export function createCommandContext(browserDeps) {
    // Every command reads the browser selection from the same merged
    // environment (process env + working-dir .env), so one Playwright
    // setting governs them all.
    const env = mergeEnv(loadDotEnv(), process.env);
    const stateDir = resolveStateDir(env);
    const deps = { ...browserDeps, env: browserDeps?.env ?? env };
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
            withPage: (fn) => withDaemonPage(stateDir, fn, deps),
            probe: () => daemonProbe(stateDir, deps),
            stop: () => stopDaemonBrowser(stateDir, deps),
            target: () => browserTargetOrError(env, deps.cwd),
        },
        app: (fn) => withAppApi(stateDir, deps, fn),
    };
}
/** Read-only daemon probe: reports liveness without launching anything. */
async function daemonProbe(stateDir, deps) {
    const probe = deps.probe ?? defaultProbe;
    const state = readDaemonState(stateDir);
    if (!state)
        return { running: false };
    const result = await probe(state);
    if (!result.ok)
        return { running: false };
    return {
        running: true,
        mode: daemonMode(state),
        ...(state.browser?.label ? { label: state.browser.label } : {}),
        ...(state.port !== undefined ? { port: state.port } : {}),
        pid: state.pid,
        ...(result.browserVersion ? { browserVersion: result.browserVersion } : {}),
    };
}
let cached;
export function getCommandContext() {
    cached ??= createCommandContext();
    return cached;
}
