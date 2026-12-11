import type { AxiRenderable } from "../lib/output.js";
import { parseFlags, type FlagDefinition } from "../lib/args.js";
import { renderResult } from "../lib/output.js";
import { profileExists, readSessionRecord } from "../browser/session.js";
import type { CommandContext, DaemonProbeInfo } from "../context.js";

const HOME_FLAGS: Record<string, FlagDefinition> = {
  json: { type: "boolean" },
};

/**
 * AXI principle 8: bare invocation is live content - session state, daemon
 * state, and next steps. It reads files and (cheaply) probes the daemon's
 * DevTools endpoint; it never launches a browser.
 */
export async function homeCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const { values } = parseFlags(args, "indeed-axi", HOME_FLAGS);
  const json = values["json"] === true;

  const record = readSessionRecord(ctx.stateDir);
  const daemon = await ctx.daemon.probe().catch((): DaemonProbeInfo => ({ running: false }));

  return renderResult(
    {
      auth: {
        browser_session: {
          profile: profileExists(ctx.stateDir) ? "present" : "missing",
          last_login: record?.lastLogin ?? null,
          ...(record ? { last_url: record.url } : {}),
        },
      },
      browser: daemon.running
        ? {
            running: true,
            mode: daemon.mode ?? "launch",
            ...(daemon.label ? { label: daemon.label } : {}),
            ...(daemon.port !== undefined ? { port: daemon.port } : {}),
            pid: daemon.pid,
            ...(daemon.browserVersion ? { version: daemon.browserVersion } : {}),
          }
        : { running: false },
      help: [
        "Run `indeed-axi auth login` to establish the employer session (the browser the Playwright CLI config selects, manual login)",
        "Run `indeed-axi browser open` to start browsing the employer dashboard",
        "Run `indeed-axi discover` to record dashboard traffic for domain commands",
        "Run `indeed-axi setup hooks` for ambient session context",
      ],
    },
    json,
  );
}
