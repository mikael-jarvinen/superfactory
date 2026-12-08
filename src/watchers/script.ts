// `factory watch <name>` for a [[watchers.scripts]] entry: a watcher of the workspace's own, a command
// run from the workspace directory with no model, every few minutes. What it prints on stdout is
// left for the lead as one note, the way the review watcher tells it about new comments; with
// nothing printed, nothing is left. The script keeps its own state, so whatever it prints is news.
//
// A run that fails, exits non-zero or times out, leaves no note: its stderr goes to its log and a
// line to the failures log the round reads, and its next run tries again. A clean run beats its
// heartbeat, logs/<name>.heartbeat, which the board shows.
import type { ScriptWatcher } from "../config.js";
import { failure } from "../failures.js";
import { run } from "../util.js";
import type { Workspace } from "../workspace.js";
import { beat, logTo, openLog } from "./job.js";
import { DARK_WAKE, darkWake, markAsleep } from "./power.js";
import { deliver } from "./relay.js";

// A run is bounded well inside the shortest cadence, one minute times the default five.
export const SCRIPT_TIMEOUT_S = 240;

export const scriptWatcher = (ws: Workspace, name: string): ScriptWatcher | undefined => ws.config.watchers.scripts.find((s) => s.name === name);

export function runScript(ws: Workspace, s: ScriptWatcher, out: (line: string) => void = console.log): number {
  const log = openLog(ws, s.name);
  if (darkWake()) {
    logTo(log, `outcome=${DARK_WAKE}`);
    markAsleep(ws, s.name);
    out(`${s.name}: dark-wake`);
    return 0;
  }
  const t0 = Date.now();
  const [cmd, ...args] = s.command as [string, ...string[]];
  const r = run(cmd, args, { cwd: ws.dir, timeout: SCRIPT_TIMEOUT_S * 1000, env: { ...process.env, FACTORY_WORKSPACE: ws.dir } });
  if (r.stderr.trim()) logTo(log, r.stderr.trimEnd());
  if (r.status !== 0) {
    const why = r.status === 124 ? `timed out after ${SCRIPT_TIMEOUT_S}s` : r.status === 127 ? `could not start: ${r.stderr.trim()}` : `exited ${r.status}`;
    logTo(log, `outcome=failed ${why} ms=${Date.now() - t0}`);
    failure(ws, `${s.name} FAILED: ${s.command.join(" ")} ${why}`);
    out(`${s.name}: failed, ${why}`);
    return 1;
  }
  const text = r.stdout.trim();
  const delivered = text ? deliver(ws, `[${s.name} watcher]\n${text}`) : true;
  if (delivered) beat(ws, s.name);
  logTo(log, `outcome=${text ? "reported" : "quiet"} ms=${Date.now() - t0}${text ? ` delivered=${delivered}` : ""}`);
  if (text) out(text);
  out(`${s.name}: ${text ? "reported" : "quiet"}`);
  return delivered ? 0 : 1;
}
