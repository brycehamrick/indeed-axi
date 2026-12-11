# AGENTS.md

Guidance for AI agents working in this repository.

## What this is

`indeed-axi` is an AXI-compliant CLI over the Indeed **employer dashboard**
via a persistent authenticated browser (there is no public employer API):
one that indeed-axi launches on its own profile, or a single tab in the
Chrome the user already has open (Playwright extension / CDP).
Phase 0 covers the transport: browser daemon, auth, ref-based
interactive primitives, and discovery capture. Later phases add domain
commands (candidates, messages, pipeline) built from discovery artifacts.
The requirements source is `REQUIREMENTS.md` in this repo. Keep the AXI
principles in mind for every change:

1. TOON output by default, `--json` opt-in
2. Minimal list schemas by default
3. Truncate with size hints, `--full` escape hatch
4. Pre-computed aggregates (counts, summaries)
5. Definitive empty states ("0 matches")
6. Structured errors on stdout; exit 2 usage / 1 runtime; unknown flags fail
   loud; never prompt
7. Ambient context via `setup hooks`, opt-in only
8. No-args home view is live content, not help
9. `help[]` next-step suggestions after output
10. Every command has a concise `--help`

## Hard rules

- **Never commit secrets or candidate PII.** The repo holds code and skill
  docs only. Resumes, applications, threads, and captured documents live
  under `~/.indeed-axi/` (user-level, gitignored). Tests must pass with no
  browser running.
- **Commit `dist/` with every source change.** After editing `src/`, run
  `npm run build` and commit `dist/` in the same change.
- **Network/browser access lives in `src/browser/` only.** Commands receive
  injected daemon connections and runners; tests pass fakes. Do not call
  `fetch`, spawn Chrome, or import playwright outside `src/browser/`.
- **All browsing is headed.** Never headless, never a background daemon
  doing invisible work - the daemon is a *visible* window the user can
  watch. One browser at a time, enforced by the launch lock.
- **Axi never picks the browser.** `resolvePlaywrightBrowser`
  (`src/browser/target.ts`) resolves it the way the Playwright CLI does:
  `~/.playwright/cli.config.json`, then `PLAYWRIGHT_MCP_CONFIG` or
  `.playwright/cli.config.json` in the working directory, then
  `PLAYWRIGHT_MCP_BROWSER` / `PLAYWRIGHT_MCP_EXECUTABLE_PATH` /
  `PLAYWRIGHT_MCP_CDP_ENDPOINT` / `PLAYWRIGHT_MCP_EXTENSION`; no config means
  the CLI default, Google Chrome. Add nothing Indeed-specific for this (the
  old `INDEED_BROWSER` / `INDEED_BROWSER_BIN` are gone). Only *which* browser
  comes from the config: a launch is always headed, on indeed-axi's own
  profile, other `launchOptions` are not applied (reported as `not_applied`),
  and an executable path wins over a channel exactly as in Playwright.
  Validate before anything opens; a failure surfaces the Playwright error,
  never a retry with another browser. `ensureDaemon` replaces a running
  daemon that is not the browser the config selects now.
- **Connecting to a browser the user already has running is opt-in through
  that same config**, in two shapes: the extension setting (top-level
  `extension` in a config file, or `PLAYWRIGHT_MCP_EXTENSION`) goes through
  the Playwright extension after an approval inside the browser; a
  `browser.cdpEndpoint` (a CDP URL, or a channel such as `chrome`) attaches
  over CDP and wins over the extension. The variables are ordinary
  environment: Bryce exports `PLAYWRIGHT_MCP_EXTENSION=true` (and the
  extension token) from `~/.zshenv`, so by default every command attaches to
  his running Chrome without asking - `PLAYWRIGHT_MCP_EXTENSION=false <cmd>`
  opts one out, whatever the config files say. Either way a small **holder process**
  (`src/browser/holder.ts`, spawned as `dist/browser/holder.js`) makes the
  connection once, opens exactly one tab of its own, and re-shares the
  browser with `browser.bind()` - the mechanism behind `playwright-cli
  attach` - because the extension relay serves a single Playwright client and
  closes when that client disconnects. Commands connect to the bound endpoint
  and find "their" tab by the page guid on record in the state file. **In the
  user's browser, never touch anything else:** no script on the browser
  context (that is every tab they have), no reading or closing of tabs that
  are not ours, `browser close` = our tab + the connection, the browser keeps
  running. `discover` refuses both modes (it records the whole context).
- Extension mode calls the browser factory the playwright-cli daemon uses,
  in-process: `tools.createBrowserWithInfo` from the published-but-undocumented
  `playwright-core/lib/coreBundle` subpath (hence the `^1.63.0` floor; its
  signature changed in 1.64 - feature-detect, never assume). The bridge's own
  `process.env` reads are scoped to the session's environment by
  `withPlaywrightEnvironment` - never let an ambient
  `PLAYWRIGHT_MCP_EXTENSION_TOKEN` approve a connection on its own. A
  macOS terminal without Full Disk Access cannot list Chrome's profiles, so
  Playwright reports the extension as missing; `hiddenDefaultProfile` falls
  back to the `Default` profile in that case and says so.
- **Indeed-only scoping.** Navigation and actions are limited to
  `*.indeed.com`; the authenticated profile is never pointed elsewhere.
- **The Playwright-controlled browser is the only web client for
  indeed.com.** No cookie export, no replaying requests through a separate
  HTTP client.
- **Never log or persist cookies, headers, or credential-shaped keys.**
  Captured artifacts pass through `redactJsonText()`; error paths through
  `redact()`.
- **This is an internal tool** operating on accounts I am authorized to
  manage. Visible, user-invoked Playwright interaction through the normal
  Indeed interface is direct user interaction.
- **Exit codes:** `VALIDATION_ERROR` (and only it) maps to exit 2; everything
  else is 1. The SDK's error mapping owns this - do not hand-roll it.

## Layout

```
bin/indeed-axi.js     entrypoint; fast-path version probe, then dist/
src/lib/              args (strict parseArgs), output, guard, truncate,
                      dotenv (working-dir .env, env wins)
src/browser/session.ts  state dir (~/.indeed-axi), session record, launch
                       lock, Indeed auth classification, login wait
src/browser/target.ts   which browser: the Playwright CLI config resolved
                       the way playwright-cli does (launch / attach /
                       extension targets), labels, not-applied keys
src/browser/daemon.ts   the daemon: launch (detached, CDP port, executable
                       from the Playwright config) or holder (attach /
                       extension); state file, probe, connect, own-tab
                       lookup by page guid, stop; in-page error collector
                       init script
src/browser/holder.ts   the holder process behind a browser the user already
                       has running: connect once, open one tab, bind(), and
                       clean up only what is ours
src/browser/extension.ts the Playwright extension bridge (the code behind
                       `playwright-cli attach --extension`), env scoping,
                       the macOS hidden-profile fallback
src/types/              declarations for playwright-core's internal bundle
src/browser/appapi.ts   in-page GraphQL transport: auth-header sniff from
                       live dashboard traffic (memory only; our tab only
                       in the user's own browser), in-page fetch against
                       apis.indeed.com/graphql, settle+retry for SPA
                       context churn
src/browser/snapshot.ts ref-based page outline (in-page script + pure
                       helpers: clipLines, filterLines, parseTarget)
src/browser/capture.ts  discovery network recorder (Indeed hosts only,
                       redacted)
src/browser/artifacts.ts run dirs + sanitized snapshots
src/browser/runners.ts  login / probe / discover orchestration (daemon)
src/indeed/queries.ts   GraphQL documents extracted verbatim from the
                       discovery run (docs/discovery-2026-09-29.md)
src/indeed/model.ts     canonical summarizers (jobs, candidates, threads)
src/indeed/api.ts       operation wrappers + --job reference resolution
src/store/store.ts      candidate packet store (~/.indeed-axi/store/)
src/commands/           one file per command family
src/index.ts            runAxiCli registration
test/                   vitest, fully mocked daemon + pages;
                        browser-fixtures.ts (a browser the user already had
                        running, with a tab of theirs; config files; a
                        place with no Playwright config)
skills/indeed-axi/      installable agent skill
```

## Snapshot ref rules

- Refs (`[ref=eN]`) are assigned per snapshot via a `data-ia-ref` attribute;
  click/fill/select resolve them to locators. Public Playwright API only.
- Refs reset on every snapshot and navigation. Stale refs fail as
  `STALE_REF` with re-snapshot guidance - never retry blindly.
- Only viewport-intersecting interactive elements get refs. Hidden/off-canvas
  elements render as `(offscreen)` without a ref; below-fold content becomes
  actionable after scrolling + re-snapshot.

## Domain commands (reads)

The GraphQL transport (`src/browser/appapi.ts`) works like this: ensure the
daemon, land on the dashboard, sniff the exact headers the app itself sends
to `apis.indeed.com/graphql` from live traffic (reloading the page to
trigger its burst when idle; headers live in memory for one command and are
never persisted), let the SPA settle, then run in-page same-origin fetches
with those headers. The traffic listener sits on the browser context in a
launched browser, but on our tab only in the user's own browser. 401/403
surfaces as `AUTH_ERROR` with a login hint; GraphQL `errors[]` surfaces as
`APP_API_ERROR` suggesting a re-discovery.

Queries in `src/indeed/queries.ts` are extracted verbatim from the
discovery run. If a schema drift breaks one, re-run `discover`, re-extract,
and keep the discovery doc updated. Never hand-write queries.

Candidate packets (submissions, application answers, thread refs) are PII:
they persist only under `~/.indeed-axi/store/` and never in the repo.
Syncs pace per-candidate fetches (~300 ms) - keep it human-pace.

## Gated writes

Mutations (`messages send`, `stage move`, `candidates note`) are plan-preview
by default: live resolution + full preview output + **zero mutation calls**;
each gate has a test proving the mutation document is never sent without
`--confirm`. With `--confirm`: one write per invocation, verify-by-reread
(send -> thread re-read; stage -> mutation's own milestone response), and
never any bulk operations. Sends are candidate-facing - the human approves
every one. Notes are employer-internal (the score-sync channel).

Mutation documents live in `src/indeed/queries.ts` beside the reads,
extracted verbatim from discovery.

## Commands

```
npm run build       # tsc -> dist/ (committed to the repo; rebuild on change)
npm test            # vitest run
npm run typecheck
```

Run the CLI locally with `node bin/indeed-axi.js` (after `npm run build`).
It works with no browser running: the home view, `auth status`, and
`browser status` read state files and never launch anything.

Live Indeed testing is an explicit local operation. Prefer read-only
commands (`browser open`, `snapshot`, `find`, `goto`) when verifying against
production. Anything that mutates state (clicks on buttons that submit,
sends) happens under the user's eye in the visible window - narrate what you
are about to do first. Isolate hand checks with `INDEED_STATE_DIR=<scratch>`
and explicit `PLAYWRIGHT_MCP_*` values (or an empty `HOME`), and never run
them under the real `HOME` by accident. That goes doubly for the extension:
with the extension installed in the real profile and a matching
`PLAYWRIGHT_MCP_EXTENSION_TOKEN` in the environment, a holder connects to
the user's actual browser without asking - say so before the first live run,
keep it to a read-only probe, and `browser close` right after. Tests that
touch the real bridge hand it a scratch `userDataDir`, stub `HOME` to
scratch, inject `profileDiscovery`, and assert the scratch path in the error.
