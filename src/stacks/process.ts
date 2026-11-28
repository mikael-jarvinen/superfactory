import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { connect } from "node:net";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { die, run, sleep } from "../util.js";

// Detached processes for stack scripts: a dev server started from a Claude session's Bash call
// dies with that call's process group when the session stops, so it runs as the leader of a
// session of its own, with a pid file to find it by.

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  // tells it from a later process given the pid: the clock tick it started at on Linux, else ps's lstart
  start: string;
  zombie: boolean;
}

// ps's etime: [[dd-]hh:]mm:ss
function seconds(etime: string): number {
  const [days, clock] = etime.includes("-") ? (etime.split("-") as [string, string]) : ["0", etime];
  return Number(days) * 86400 + clock.split(":").reduce((s, p) => s * 60 + Number(p), 0);
}

const psEnv = () => ({ ...process.env, TZ: "UTC0", LC_ALL: "C" });

// Every process but the caller's own ps. Linux reads /proc, so a poll starts no process.
function processes(): Proc[] {
  if (process.platform === "linux") {
    const out: Proc[] = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      let st: ProcStat | null;
      try {
        st = procStat(Number(d));
      } catch {
        continue;
      }
      if (st) out.push({ pid: Number(d), ppid: st.ppid, pgid: st.pgid, start: st.ticks, zombie: st.state === "Z" });
    }
    return out;
  }
  const r = run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="], { env: psEnv() });
  if (r.status !== 0) die(`ps failed: ${r.stderr.trim()}`);
  return r.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 9 && Number(f[0]) !== r.pid)
    .map(([pid, ppid, pgid, stat, ...lstart]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start: lstart.join(" "), zombie: (stat as string).startsWith("Z") }));
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A pid file's pid, and whether that is still the process it was written for (null: cannot tell).
export function readPidFile(file: string): { pid: number; ours: boolean | null } | null {
  let lines: string[];
  try {
    lines = readFileSync(file, "utf8").split("\n");
  } catch {
    return null;
  }
  const pid = Number.parseInt(lines[0] ?? "", 10);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (!living(pid)) return { pid, ours: false };
  if (!lines[1]) return { pid, ours: startedBefore(pid, file) };
  let recorded: unknown;
  try {
    recorded = JSON.parse(lines[1]);
  } catch {
    return { pid, ours: null };
  }
  if (!isStartStamp(recorded)) return { pid, ours: null };
  try {
    return { pid, ours: sameStart(recorded, processStart(pid)) };
  } catch {
    return { pid, ours: null };
  }
}

// What a lock file says about its holder: "gone" when there is no file, "busy" when it names no
// pid (still being written, or unreadable), "stale" when its pid is another process now, else the
// pid. Only a stale lock may be removed: a file read as gone or busy may be another holder's by now.
export function lockHolder(file: string): number | "gone" | "busy" | "stale" {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "busy";
  }
  const pid = Number.parseInt(text.split("\n")[0] ?? "", 10);
  if (!Number.isInteger(pid) || pid <= 1) return "busy";
  const r = readPidFile(file);
  if (!r) return "busy";
  return r.ours === false ? "stale" : r.pid;
}

// Whether pid started no later than file was last written (ps's etime against the mtime), or null
// when ps or the file cannot say.
function startedBefore(pid: number, file: string): boolean | null {
  const r = run("ps", ["-o", "etime=", "-p", String(pid)], { env: psEnv() });
  const etime = r.stdout.trim();
  if (!etime && r.status !== 0 && !r.stderr.trim()) return false; // gone since
  if (r.status !== 0 || !/^(\d+-)?(\d+:)?\d+:\d+$/.test(etime)) return null;
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  // etime counts whole seconds, so allow the rounding
  return Date.now() - seconds(etime) * 1000 <= mtime + 2000;
}

// A pid file: the pid, then its start stamp. With flag "wx", only if there is none.
export function writePidFile(file: string, pid: number, flag = "w"): void {
  writeFileSync(file, `${pid}\n${JSON.stringify(processStart(pid))}\n`, { flag });
}

export interface ProcStat {
  comm: string;
  state: string;
  ppid: number;
  pgid: number;
  ticks: string;
}

// /proc/<pid>/stat, Linux only: null for no such process; any other failed read throws.
export function procStat(pid: number): ProcStat | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (e) {
    if (["ENOENT", "ESRCH"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
  // the command name in field 2 is in parentheses and may hold spaces; the fields after it are
  // split by single spaces, and starttime is field 22
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = f[19];
  if (!ticks) die(`/proc/${pid}/stat has no start time`);
  return { comm: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), state: f[0] ?? "", ppid: Number(f[1]), pgid: Number(f[2]), ticks };
}

export function signalAll(pids: Iterable<number>, sig: NodeJS.Signals): void {
  for (const p of pids) {
    try {
      process.kill(p, sig);
    } catch {
      // already gone
    }
  }
}

// What tells a process from a later one given its pid: the boot (currentBoot) and, on Linux, the
// start tick, elsewhere ps's start time. Neither moves when the wall clock is stepped.
export interface StartStamp {
  boot: string | null;
  start: string;
}

export function processStart(pid: number): StartStamp | null {
  const boot = currentBoot();
  if (process.platform === "linux") {
    const st = procStat(pid);
    return st ? { boot, start: st.ticks } : null;
  }
  // lstart is printed in local time and the locale's words: pin both, or a TZ change restamps it
  const r = run("ps", ["-o", "lstart=", "-p", String(pid)], { env: psEnv() });
  if (r.status !== 0) {
    if (!r.stdout.trim() && !r.stderr.trim()) return null; // no such process
    die(`ps failed: ${r.stderr.trim()}`);
  }
  return r.stdout.trim() ? { boot, start: r.stdout.trim() } : null;
}

export const isStartStamp = (v: unknown): v is StartStamp =>
  !!v && typeof v === "object" && typeof (v as StartStamp).start === "string" && ((v as StartStamp).boot === null || typeof (v as StartStamp).boot === "string");

export const sameStart = (a: unknown, b: StartStamp | null): boolean => isStartStamp(a) && b !== null && a.boot === b.boot && a.start === b.start;

// A stamp as state files keep it, one string, which superfactory before StartStamp reads too.
export const stampString = (s: StartStamp | null): string | null =>
  s === null ? null : process.platform === "linux" ? `${s.boot}:${s.start}` : s.start;

// Whether pid is still the process a state file's stamp was recorded from.
export function stampMatches(recorded: unknown, pid: number): boolean {
  return typeof recorded === "string" && recorded === stampString(processStart(pid));
}

// Alive and not a zombie, which still answers kill(pid, 0) but no signal can end further.
export function living(pid: number): boolean {
  if (!alive(pid)) return false;
  try {
    return procStat(pid)?.state !== "Z";
  } catch {
    return true;
  }
}

// The process, its descendants and the rest of its group; never the caller or its parent.
function treeOf(pid: number, table: Proc[]): number[] {
  const tree = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of table)
      if (!tree.has(p.pid) && (tree.has(p.ppid) || p.pgid === pid)) {
        tree.add(p.pid);
        grew = true;
      }
  }
  tree.delete(process.pid);
  tree.delete(process.ppid);
  return [...tree];
}

// TERM, then KILL after the grace, to what list() names and has named, while each is the same process.
function* killing(list: (table: Proc[]) => number[], graceMs: number): Generator<number, number[], void> {
  const seen = new Map<number, string>();
  const left = () => {
    const table = processes();
    const byPid = new Map(table.map((p) => [p.pid, p]));
    const named = list(table);
    for (const pid of named) {
      const p = byPid.get(pid);
      if (p && !p.zombie && !seen.has(pid)) seen.set(pid, p.start);
    }
    for (const [pid, start] of seen) {
      const p = byPid.get(pid);
      if (!p || p.zombie || p.start !== start) seen.delete(pid);
    }
    return [...new Set([...seen.keys(), ...named.filter((pid) => !byPid.has(pid) && living(pid))])];
  };
  signalAll(left(), "SIGTERM");
  for (const end = performance.now() + graceMs; performance.now() < end; yield 100) if (!left().length) return [];
  signalAll(left(), "SIGKILL");
  for (const end = performance.now() + 1000; performance.now() < end; yield 100) if (!left().length) return [];
  return left();
}

// For a caller that is not the parent of what it kills: a parent uses killAllAsync, so Node reaps.
export function killAll(list: (table: Proc[]) => number[], graceMs: number): number[] {
  const g = killing(list, graceMs);
  for (let r = g.next(); ; r = g.next()) {
    if (r.done) return r.value;
    sleep(r.value);
  }
}

export async function killAllAsync(list: (table: Proc[]) => number[], graceMs: number): Promise<number[]> {
  const g = killing(list, graceMs);
  for (let r = g.next(); ; r = g.next()) {
    if (r.done) return r.value;
    await delay(r.value);
  }
}

export function killTree(pid: number, graceMs = 10_000): boolean {
  return killAll((table) => treeOf(pid, table), graceMs).length === 0;
}

export async function killTreeAsync(pid: number, graceMs: number): Promise<number[]> {
  return killAllAsync((table) => treeOf(pid, table), graceMs);
}

// The cgroup v2 path this process is in, or null. SF_CGROUP_ROOT and SF_CGROUP_SELF stand in for
// the hierarchy and the path in tests, which may open no real scope (test/helpers.ts).
const cgroupRoot = () => process.env.SF_CGROUP_ROOT || "/sys/fs/cgroup";
export function ownCgroup(): string | null {
  if (process.env.SF_CGROUP_SELF) return process.env.SF_CGROUP_SELF;
  if (process.platform !== "linux") return null;
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"));
    return line ? line.slice(3).trim() || null : null;
  } catch {
    return null;
  }
}

// The pids in a cgroup v2 path but the caller; [] once its unit has ended and been collected.
export function cgroupProcs(path: string): number[] {
  try {
    return readFileSync(`${cgroupRoot()}${path}/cgroup.procs`, "utf8").split("\n").filter(Boolean).map(Number).filter((p) => p > 0 && p !== process.pid);
  } catch (e) {
    if (["ENOENT", "ENODEV", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return [];
    throw e;
  }
}

// This boot's id: Linux's boot_id, macOS's kern.bootsessionuuid, null elsewhere. SF_BOOT_ID
// stands in for it in tests, empty for a platform with none.
let bootId: string | null | undefined;
export function currentBoot(): string | null {
  if (process.env.SF_BOOT_ID !== undefined) return process.env.SF_BOOT_ID || null;
  if (bootId !== undefined) return bootId;
  if (process.platform === "linux") bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  else if (process.platform === "darwin") bootId = run("sysctl", ["-n", "kern.bootsessionuuid"]).stdout.trim() || null;
  else bootId = null;
  return bootId;
}

export function stopDetached(pidFile: string, graceMs = 10_000): string {
  const r = readPidFile(pidFile);
  if (r?.ours === null)
    die(`${pidFile} names pid ${r.pid}, which is alive and cannot be told from a later process given that pid: stop it yourself, then remove the file`);
  if (!r?.ours) {
    rmSync(pidFile, { force: true });
    return "nothing was running";
  }
  const ok = killTree(r.pid, graceMs);
  rmSync(pidFile, { force: true });
  if (!ok) die(`pid ${r.pid} or one of its children survived SIGKILL`);
  return `stopped ${r.pid} and its children`;
}

// Starts cmd detached, its stdout and stderr appended to log, and returns its pid: a session
// leader (setsid), so no caller's process group holds it, and unref'd, so the caller can exit.
export function spawnDetached(cmd: string[], o: { log: string; cwd?: string; env?: NodeJS.ProcessEnv; what?: string }): number {
  const [bin, ...rest] = cmd as [string, ...string[]];
  mkdirSync(dirname(o.log), { recursive: true });
  const fd = openSync(o.log, "a");
  try {
    const child = spawn(bin, rest, { cwd: o.cwd, detached: true, stdio: ["ignore", fd, fd], env: o.env ?? process.env });
    child.on("error", () => {});
    if (child.pid === undefined) die(`cannot start ${o.what ?? bin}${o.cwd ? ` in ${o.cwd}` : ""}`);
    child.unref();
    return child.pid;
  } finally {
    closeSync(fd);
  }
}

export function startDetached(cmd: string[], o: { pidFile: string; log: string; cwd?: string }): number {
  mkdirSync(dirname(o.pidFile), { recursive: true });
  const pid = spawnDetached(cmd, { log: o.log, ...(o.cwd ? { cwd: o.cwd } : {}) });
  writePidFile(o.pidFile, pid);
  return pid;
}

export function logTail(file: string, lines = 15): string {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

// Held means something accepts a connection. A dev server may listen on IPv4 or IPv6 alone.
function accepts(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ port, host });
    const done = (held: boolean) => {
      s.destroy();
      resolve(held);
    };
    s.setTimeout(1000, () => done(true));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export async function portHeld(port: number): Promise<boolean> {
  return (await Promise.all([accepts(port, "127.0.0.1"), accepts(port, "::1")])).some(Boolean);
}

// Until the old server lets go, a readiness probe gets its answer from the old server.
export async function waitPortFree(port: number, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; ; await delay(200)) {
    if (!(await portHeld(port))) return true;
    if (Date.now() > end) return false;
  }
}

function answer(target: URL, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const done = (r: IncomingMessage) => {
      r.resume();
      resolve(r.statusCode ?? null);
    };
    // local stacks serve self-signed certificates
    const req = target.protocol === "https:"
      ? httpsGet(target, { rejectUnauthorized: false, timeout: timeoutMs }, done)
      : httpGet(target, { timeout: timeoutMs }, done);
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

// Ready is a status below 400, or with `any` a response at all: an app served under a base path
// answers its bare origin with a 404 by design, and waiting for a 2xx there never ends.
export async function waitHttp(url: string, o: { timeoutS: number; any: boolean }): Promise<{ ok: boolean; code: number | null }> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return die(`wait-http: ${url} is not a URL`);
  }
  let code: number | null = null;
  for (const end = Date.now() + o.timeoutS * 1000; ; await delay(1000)) {
    code = await answer(target, 5000);
    if (code !== null && (o.any || code < 400)) return { ok: true, code };
    if (Date.now() > end) return { ok: false, code };
  }
}
