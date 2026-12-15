// Google Antigravity: each session is an `agy acp` owned by a detached supervisor (agy-supervisor.ts).
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Session } from "../fleet.js";
import { claudeEnv, detachedScoped } from "../scope.js";
import { cgroupProcs, currentBoot, killAll, killTree, living, logTail, processStart, spawnDetached, stampMatches, stampString } from "../stacks/process.js";
import { die, sleep } from "../util.js";
import type { AgentBackend, LaunchSpec, ModelUpdate, ModelUpdateResult } from "./backend.js";
import { allStates, type AgyState, controlDir, controlResultPath, enqueue, enqueueControl, inbox, newId, projectDir, readControlResult, readState, scopeUnit, sessionCgroup, sessionDir, transcriptsDir, validId, writeJson } from "./agy-store.js";
import { CAPABILITIES } from "./capabilities.js";
import { renderSettings } from "../settings.js";
import { ensureAgyHook } from "./agy-guard.js";

const SUPERVISOR = join(dirname(fileURLToPath(import.meta.url)), "agy-supervisor.js");

// How long a start waits for its supervisor to send the first prompt, or to fail.
export const START_WAIT_MS = 60_000;
// How long a live control request (e.g. setModel) waits for its supervisor to answer.
export const CONTROL_WAIT_MS = 15_000;

// Remote control and permission mode have no ACP counterpart: every call is put to the supervisor
// whatever the mode, and `agy acp` takes no remote-control flag. Autocompact is enforced by the
// supervisor at turn-end via `/compact`.
function launchArgs(spec: LaunchSpec): string[] {
  const args = ["--name", spec.name, "--role", spec.role];
  if (spec.workspace) args.push("--workspace", spec.workspace);
  if (spec.host) args.push("--from-host", spec.host);
  if (spec.settings) args.push("--settings", spec.settings);
  for (const d of spec.addDirs) args.push("--add-dir", d);
  if (spec.model) args.push("--model", spec.model);
  if (spec.effort) args.push("--effort", spec.effort);
  if (spec.autocompact) args.push("--autocompact", spec.autocompact);
  if (spec.appendixPath) args.push("--appendix", spec.appendixPath);
  if (spec.mcpConfig) args.push("--mcp-config", spec.mcpConfig);
  args.push("--prompt", spec.prompt);
  return args;
}

// Not a zombie, and the same start as recorded; a pid just spawned has no stamp yet.
function up(pid: unknown, stamp: unknown): pid is number {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !living(pid)) return false;
  if (stamp === null || stamp === undefined) return true;
  try {
    return stampMatches(stamp, pid);
  } catch {
    return true;
  }
}

const supervisorUp = (s: { pid?: unknown; stamp?: unknown }): boolean => up(s.pid, s.stamp);

export function sessionAlive(s: Session | null | undefined): s is Session {
  if (!s || s.kind !== "background" || s.backend !== "antigravity") return false;
  if (s.state === "stopped" || s.state === "failed") return false;
  return supervisorUp(s);
}

export const midTurn = (s: Session): boolean => s.state === "working" || s.state === "starting";

const asRow = (st: AgyState): Session => {
  const at = transcriptAt(st as unknown as Session);
  return { ...st, ...(at === undefined ? {} : { activeAt: at }) } as unknown as Session;
};

export function transcriptAt(s: Session): number | undefined {
  if (typeof s.transcript !== "string") return undefined;
  try {
    return statSync(s.transcript).mtimeMs;
  } catch {
    return undefined;
  }
}

// Every session this machine has: without includeDone, those not ended; a session whose supervisor
// died without ending it is listed as it was, and alive() says it is not.
export function listSessions(includeDone = false): Session[] {
  return allStates()
    .filter((s) => includeDone || (s.state !== "stopped" && s.state !== "failed"))
    .map(asRow);
}

export function startSupervisor(cwd: string, args: string[], env: NodeJS.ProcessEnv, waitMs = START_WAIT_MS): string {
  if (!existsSync(cwd)) die(`cannot start an Antigravity session in ${cwd}: no such directory`);
  const id = newId();
  const dir = sessionDir(id);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "supervisor.log");
  // its own scope, so it outlives its caller's cgroup, and a stop ends every process of the session
  const [bin, argv] = detachedScoped(process.execPath, [SUPERVISOR, "--id", id, ...args], process.platform, scopeUnit(id));
  const pid = spawnDetached([bin, ...argv], { log, cwd, env: claudeEnv(env), what: "the Antigravity supervisor" });
  const tail = () => {
    const t = logTail(log);
    return t ? `; its log ends:\n${t}` : "";
  };
  for (const end = Date.now() + waitMs; Date.now() < end; sleep(200)) {
    const st = readState(id);
    if (st?.state === "failed") die(`the Antigravity session did not start: ${st.error ?? "no reason given"} (log: ${log})`);
    if (st && st.state !== "starting") return id;
    if (st ? !supervisorUp(st) : !up(pid, null)) die(`the Antigravity supervisor exited before its session started (log: ${log})${tail()}`);
  }
  die(`the Antigravity session did not start within ${Math.round(waitMs / 1000)} s (log: ${log})${tail()}`);
}

// Why the supervisor's pid no longer names its process group, or null; a group's number is not
// reused while it has a member, within one boot.
function notOurGroup(st: AgyState): string | null {
  if (typeof st.stamp !== "string") return "has no start recorded";
  const boot = currentBoot();
  if (process.platform !== "linux" || !boot) return "cannot be told from another boot's on this platform";
  if (!st.stamp.startsWith(`${boot}:`)) return "is from another boot";
  try {
    const now = processStart(st.pid);
    return now === null || stampString(now) === st.stamp ? null : "is another process's now";
  } catch {
    return "has a start that cannot be read";
  }
}

// SIGTERM to the supervisor; then whatever is left in its scope, or its group, is killed anyway.
export function stopSession(id: string, remove: boolean): void {
  if (!validId(id)) die(`not an Antigravity session id: ${id}`);
  const st = readState(id);
  if (st) {
    if (supervisorUp(st)) {
      try {
        process.kill(st.pid, "SIGTERM");
      } catch {
        // gone already
      }
      for (const end = Date.now() + 15_000; Date.now() < end && supervisorUp(st); sleep(200));
    }
    const who = st.name ?? id;
    let left: number[] = [];
    if (sessionCgroup(id, st.cgroup)) left = killAll(() => cgroupProcs(st.cgroup!), 2000);
    else if (typeof st.pid === "number" && st.pid > 1) {
      const why = notOurGroup(st);
      if (why === null) left = killTree(st.pid, 2000) ? [] : [st.pid];
      else process.stderr.write(`${who}: no scope recorded, and the supervisor's pid ${st.pid} ${why}, so its process group is not killed\n`);
    }
    if (up(st.agentPid, st.agentStamp) && !killTree(st.agentPid, 2000)) left.push(st.agentPid);
    if (left.length) process.stderr.write(`${who}: still running after SIGKILL: ${left.join(", ")}\n`);
    const after = readState(id);
    if (after && after.state !== "stopped" && after.state !== "failed")
      writeJson(join(sessionDir(id), "state.json"), { ...after, state: "stopped", status: "off", updatedAt: new Date().toISOString() });
  }
  // the transcript is under projects/ and stays
  if (remove) {
    dropUndelivered(id);
    rmSync(sessionDir(id), { recursive: true, force: true });
  }
}

// To stderr: a stop can run in the wake hook, whose stdout is its answer.
function dropUndelivered(id: string): void {
  const left = inbox(id);
  if (!left.length) return;
  const st = readState(id);
  const who = st?.name ?? id;
  for (const m of left) {
    process.stderr.write(`${who}: a message from ${m.from ?? "an unknown sender"}${m.at ? ` (${m.at})` : ""} never reached the session, and the stop drops it from the inbox:\n${m.text.replace(/^/gm, "  ")}\n`);
    if (st?.transcript)
      try {
        appendFileSync(st.transcript, JSON.stringify({ type: "undelivered", from: m.from, queuedAt: m.at, text: m.text, timestamp: new Date().toISOString(), sessionId: st.sessionId, cwd: st.cwd }) + "\n");
      } catch (e) {
        process.stderr.write(`${who}: and it could not be kept in the transcript ${st.transcript}: ${(e as Error).message}\n`);
      }
  }
}

// A message for a live session, sent as its next prompt once the one in flight has ended.
export function deliver(s: Session, text: string, from?: string): void {
  if (!validId(s.id) || !sessionAlive(s)) die(`${s.name ?? s.id ?? "the session"} is not running, so the message cannot reach it`);
  enqueue(s.id, text, from);
}

// Update model and/or effort on a live session without stopping it. Applies immediately when idle,
// or validates and queues for right after the current turn ends when mid-turn.
export function setModel(s: Session, update: ModelUpdate, waitMs = CONTROL_WAIT_MS): ModelUpdateResult {
  const who = s.name ?? s.id ?? "the session";
  if (!validId(s.id) || !sessionAlive(s)) die(`${who} is not running, so its model cannot be updated`);
  const model = update.model?.trim();
  const effort = update.effort?.trim();
  if (!model && !effort) die("at least one of model or effort is required");
  const reqFile = enqueueControl(s.id, { op: "setModel", ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  const reqPath = join(controlDir(s.id), reqFile);
  const resPath = controlResultPath(s.id, reqFile);
  const check = () => {
    const res = readControlResult(resPath);
    if (!res) return null;
    if (!res.ok) die(res.error ?? `${who}: failed to update model`);
    if (!res.result) die(`${who}: supervisor returned an empty model update result`);
    return res.result;
  };
  try {
    for (const end = Date.now() + waitMs; Date.now() < end; sleep(25)) {
      const got = check();
      if (got) return got;
      const st = readState(s.id);
      if (!st || st.state === "stopped" || st.state === "failed" || !supervisorUp(st)) {
        die(`${who} is no longer running${st?.error ? `: ${st.error}` : ""}`);
      }
    }
    const got = check();
    if (got) return got;
    die(`${who}'s supervisor did not answer the model update within ${Math.round(waitMs / 1000)} s`);
  } finally {
    rmSync(reqPath, { force: true });
    rmSync(resPath, { force: true });
  }
}

export const antigravityBackend: AgentBackend = {
  name: "antigravity",
  ...CAPABILITIES.antigravity,
  launchArgs,
  start: (req, appendixPath) => startSupervisor(req.cwd, req.args(appendixPath), req.env, req.timeoutMs ? Math.min(req.timeoutMs, START_WAIT_MS) : START_WAIT_MS),
  stop: stopSession,
  sessions: listSessions,
  sessionsAsync: () => Promise.resolve().then(() => listSessions()).catch(() => []),
  alive: sessionAlive,
  midTurn,
  messageTool: null,
  // the hook is written here, at every launch, so it names the factory that starts the session
  installSettings: (ws, s) => {
    ensureAgyHook();
    return renderSettings(ws, s, null);
  },
  deliver,
  setModel,
  whyNot: (id) => `Check the supervisor's log, ${join(sessionDir(id), "supervisor.log")}.`,
  transcriptsDir,
  projectDir,
  transcriptAt,
  planUsage: () => () => Promise.reject(new Error("Antigravity's plan usage is not read")),
};
