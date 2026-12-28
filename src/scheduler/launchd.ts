// The scheduler on macOS: launchd agents rendered from [watchers] and installed for this user.
// User schedules (state/schedules/) are evaluated by `factory schedule run` on both Linux and
// macOS (or via `factory schedule tick` for one-shot / launchd-only setups).
//
// Four jobs, and one per [[watchers.scripts]] entry at its every_minutes. The queue watcher, only when there is a tracker to read. The review watcher, every five
// minutes unless [watchers] reviews_every_minutes says otherwise (0 turns it off): it runs no model,
// so its cadence costs GitHub calls and nothing else. The round, once an hour. And `factory up`, at login and twice an hour: the daemon retires a session that sat idle for a
// day and then exits, and `up` starts the lead fresh when nothing is running and
// prints one line when something is.
//
// Rendered into logs/run/launchd/, like the session settings: they carry this machine's absolute
// paths, which never belong in a tracked file, and they are rebuilt from config on every install.
// The installed copy goes to ~/Library/LaunchAgents, because that is the only place launchd loads
// an agent from at login.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Check } from "../check.js";
import { lead } from "../fleet.js";
import { trackerOf } from "../tracker/read.js";
import type { Workspace } from "../workspace.js";
import { promptPath } from "../watchers/job.js";
import { die, run } from "../util.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

export const JOB_NAMES = ["queue", "reviews", "round", "up"] as const;
// The factory's own jobs, or a [[watchers.scripts]] watcher by its name.
export type JobName = (typeof JOB_NAMES)[number] | (string & {});

export const UNSCHEDULED = "[watchers] scheduled is false";

export interface Calendar {
  Hour?: number;
  Minute: number;
}

export interface Job {
  name: JobName;
  label: string;
  args: string[];
  calendar: Calendar[];
  runAtLoad: boolean;
}

// Named for the workspace's lead, so two workspaces on one machine keep apart and no label names
// a company.
export const label = (ws: Workspace, name: JobName) => `superfactory.${lead(ws).name}.${name}`;

// Calendar intervals, not StartInterval: a plain interval timer is not serviced while the laptop
// sleeps, so a closed lid stops it for the night, while a missed calendar fire runs at the next wake.
// A calendar repeats within the hour or the day, so the cadence has to divide one of them evenly.
export function every(minutes: number, setting = "queue_every_minutes"): Calendar[] {
  const steps = (end: number, step: number) => Array.from({ length: end / step }, (_, i) => i * step);
  if (minutes > 0 && 60 % minutes === 0) return steps(60, minutes).map((m) => ({ Minute: m }));
  if (minutes % 60 === 0 && 1440 % minutes === 0) return steps(24, minutes / 60).map((h) => ({ Hour: h, Minute: 0 }));
  return die(`watchers.${setting} = ${minutes}: a calendar job needs a number of minutes that divides 60, or a number of hours that divides 24`);
}

const UP_AT: Calendar[] = [{ Minute: 3 }, { Minute: 33 }];

export function jobs(ws: Workspace): Job[] {
  const w = ws.config.watchers;
  if (!w.scheduled) return [];
  const base = [process.execPath, CLI, "--workspace", ws.dir];
  const out: Job[] = [];
  if (trackerOf(ws).reads)
    out.push({ name: "queue", label: label(ws, "queue"), args: [...base, "watch", "queue"], calendar: every(w.queueEveryMinutes ?? 15), runAtLoad: false });
  const reviews = w.reviewsEveryMinutes ?? 5;
  if (reviews > 0)
    out.push({ name: "reviews", label: label(ws, "reviews"), args: [...base, "watch", "reviews"], calendar: every(reviews, "reviews_every_minutes"), runAtLoad: false });
  out.push({ name: "round", label: label(ws, "round"), args: [...base, "watch", "round"], calendar: [{ Minute: w.roundMinute ?? 7 }], runAtLoad: false });
  out.push({ name: "up", label: label(ws, "up"), args: [...base, "up"], calendar: UP_AT, runAtLoad: true });
  for (const s of w.scripts)
    out.push({ name: s.name, label: label(ws, s.name), args: [...base, "watch", s.name], calendar: every(s.everyMinutes, `scripts.${s.name}.every_minutes`), runAtLoad: false });
  return out;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The job's environment: the PATH of whoever installs it, since launchd's own finds neither claude
// nor gh, and the variables that pin a run to this workspace with memory off.
export function environment(ws: Workspace, env: NodeJS.ProcessEnv): Record<string, string> {
  const e: Record<string, string> = {
    PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin",
    FACTORY_WORKSPACE: ws.dir,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  };
  for (const k of ["CLAUDE_BIN", "GH_BIN"]) if (env[k]) e[k] = env[k] as string;
  return e;
}

export function plist(ws: Workspace, job: Job, env: NodeJS.ProcessEnv = process.env): string {
  const log = join(ws.logsDir, `launchd-${job.name}.log`);
  const cal = job.calendar
    .map((c) => `    <dict>${c.Hour === undefined ? "" : `<key>Hour</key><integer>${c.Hour}</integer>`}<key>Minute</key><integer>${c.Minute}</integer></dict>`)
    .join("\n");
  const vars = Object.entries(environment(ws, env)).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(job.label)}</string>
  <key>ProgramArguments</key>
  <array>
${job.args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(ws.dir)}</string>
  <key>StartCalendarInterval</key>
  <array>
${cal}
  </array>
  <key>RunAtLoad</key><${job.runAtLoad}/>
  <key>EnvironmentVariables</key>
  <dict>
${vars}
  </dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

// A plist without what it took from the environment of whoever installed it: the same job, installed
// from another shell, reads the same.
const ENV_LINES = /^\s*<key>(?:PATH|CLAUDE_BIN|GH_BIN)<\/key><string>.*<\/string>\n/gm;
export const sameJob = (a: string, b: string) => a.replace(ENV_LINES, "") === b.replace(ENV_LINES, "");

export const renderDir = (ws: Workspace) => join(ws.runDir, "launchd");

export function render(ws: Workspace, env: NodeJS.ProcessEnv = process.env): { job: Job; path: string }[] {
  mkdirSync(renderDir(ws), { recursive: true });
  mkdirSync(ws.logsDir, { recursive: true });
  return jobs(ws).map((job) => {
    const path = join(renderDir(ws), `${job.label}.plist`);
    writeFileSync(path, plist(ws, job, env));
    return { job, path };
  });
}

// ---------------------------------------------------------------- launchctl
//
// Everything below touches the user's launchd. Tests render and read plists and never get here.

const launchctl = (...args: string[]) => run(process.env.LAUNCHCTL_BIN || "launchctl", args);
const agentsDir = () => join(homedir(), "Library", "LaunchAgents");
const installed = (l: string) => join(agentsDir(), `${l}.plist`);

// Every job this workspace may have installed: the factory's own, and any under its label prefix,
// such as a script watcher config no longer names.
function knownLabels(ws: Workspace): string[] {
  const prefix = label(ws, "");
  let names: string[] = [];
  try {
    names = readdirSync(agentsDir()).filter((f) => f.startsWith(prefix) && f.endsWith(".plist")).map((f) => f.slice(0, -".plist".length));
  } catch {
    // no LaunchAgents yet
  }
  return [...new Set([...JOB_NAMES.map((n) => label(ws, n)), ...names])];
}
const domain = () => `gui/${process.getuid?.() ?? ""}`;

function requireMac(): void {
  if (process.platform !== "darwin") die("the scheduler uses launchd; other platforms are not built yet");
}

// label -> pid and last exit, from `launchctl list`; null when it cannot be read.
function listed(): Map<string, { pid: string; status: string }> | null {
  const r = launchctl("list");
  if (r.status !== 0) return null;
  const m = new Map<string, { pid: string; status: string }>();
  for (const line of r.stdout.split("\n")) {
    const [pid, status, l] = line.split("\t");
    if (l) m.set(l.trim(), { pid: pid as string, status: status as string });
  }
  return m;
}

// A job whose prompt is missing would run on schedule and fail every time, so it is not installed.
function missingPrompts(ws: Workspace, js: Job[]): string[] {
  return js.some((j) => j.name === "queue") && !existsSync(promptPath(ws, "queue")) ? [promptPath(ws, "queue")] : [];
}

export function install(ws: Workspace, out: (line: string) => void = console.log): number {
  requireMac();
  const rendered = render(ws);
  const missing = missingPrompts(ws, rendered.map((r) => r.job));
  if (missing.length) die(`not installed: ${missing.join(", ")} missing. examples/prompts/ has one of each to start from.`);
  mkdirSync(agentsDir(), { recursive: true });
  let rc = 0;
  for (const { job, path } of rendered) {
    launchctl("bootout", `${domain()}/${job.label}`);
    copyFileSync(path, installed(job.label));
    const r = launchctl("bootstrap", domain(), installed(job.label));
    if (r.status === 0) out(`loaded ${job.label}`);
    else {
      out(`FAILED to load ${job.label}: ${r.stderr.trim()}`);
      rc = 1;
    }
  }
  // A job config no longer asks for, such as the queue watcher after the tracker went to none.
  const labels = new Set(rendered.map((r) => r.job.label));
  if (!rendered.length) out(`nothing to install: ${UNSCHEDULED}`);
  for (const l of knownLabels(ws).filter((l) => !labels.has(l))) remove(l, out);
  return rc;
}

function remove(l: string, out: (line: string) => void): void {
  if (!existsSync(installed(l))) return;
  launchctl("bootout", `${domain()}/${l}`);
  rmSync(installed(l), { force: true });
  out(`removed ${l}`);
}

export function uninstall(ws: Workspace, out: (line: string) => void = console.log): number {
  requireMac();
  for (const l of new Set([...knownLabels(ws), ...jobs(ws).map((j) => j.label)])) remove(l, out);
  return 0;
}

export interface JobState {
  job: Job;
  // "stale" is installed but not what config renders now, whoever's environment it was installed from.
  installed: "no" | "stale" | "current";
  loaded?: { pid: string; status: string };
}

// What launchd has of each job config wants, and the labels installed that config no longer wants.
// Reads only; `status` and the doctor both print from it.
export function jobStates(ws: Workspace): { jobs: JobState[]; unwanted: string[]; listFailed: boolean } {
  requireMac();
  const list = listed();
  const want = jobs(ws);
  return {
    jobs: want.map((job) => {
      const dest = installed(job.label);
      const how = !existsSync(dest) ? "no" : sameJob(readFileSync(dest, "utf8"), plist(ws, job)) ? "current" : "stale";
      return { job, installed: how, loaded: list?.get(job.label) };
    }),
    unwanted: knownLabels(ws).filter((l) => !want.some((j) => j.label === l) && existsSync(installed(l))),
    listFailed: list === null,
  };
}

export function status(ws: Workspace, out: (line: string) => void = console.log): number {
  const s = jobStates(ws);
  if (!s.jobs.length) out(`  no jobs: ${UNSCHEDULED}`);
  let rc = 0;
  for (const { job, installed: how, loaded: row } of s.jobs) {
    const said = how === "no" ? "NOT INSTALLED" : how === "stale" ? "installed, but not what config renders now (install again)" : "installed";
    const state = s.listFailed ? "launchctl list failed" : row ? `loaded pid=${row.pid} last_exit=${row.status}` : "NOT LOADED";
    if (how !== "current" || !row) rc = 1;
    out(`  ${job.label.padEnd(36)} ${said}, ${state}`);
  }
  for (const l of s.unwanted) {
    out(`  ${l.padEnd(36)} installed but not wanted by config (install again removes it)`);
    rc = 1;
  }
  return rc;
}

// For the round: what launchd says about each job config wants.
export function loaded(ws: Workspace): string[] {
  const list = listed();
  if (list === null) return ["  launchd CANNOT list jobs"];
  return jobs(ws).map((j) => {
    const row = list.get(j.label);
    return row ? `  launchd ${j.label} pid=${row.pid} last_exit=${row.status}` : `  launchd ${j.label} NOT LOADED -- factory schedule install`;
  });
}

export function checks(ws: Workspace): Check[] {
  const s = jobStates(ws);
  const fix = "factory schedule install";
  if (!s.jobs.length && !s.unwanted.length) return [{ status: "ok", what: `no scheduled jobs: ${UNSCHEDULED}` }];
  if (s.listFailed) return [{ status: "missing", what: "launchctl list, to see the watchers' jobs", fix: "run it by hand and read its error" }];
  const out: Check[] = s.jobs.map(({ job, installed, loaded }) =>
    installed === "no" ? { status: "missing", what: `launchd job ${job.label} installed`, fix }
    : !loaded ? { status: "missing", what: `launchd job ${job.label} loaded`, fix }
    // it runs, so a difference is worth a word and no more
    : installed === "stale" ? { status: "ok", what: `launchd job ${job.label} loaded, though not as config renders it now; ${fix} updates it` }
    : { status: "ok", what: `launchd job ${job.label} loaded` });
  for (const l of s.unwanted) out.push({ status: "missing", what: `launchd job ${l} removed, since config no longer runs it`, fix });
  return out;
}
