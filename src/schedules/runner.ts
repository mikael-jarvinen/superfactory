// User schedule evaluation and native delivery runner.
// Hot-reloads schedules from <workspace>/state/schedules/ on every tick, delivers agent prompts
// via superfactory's native wake/deliver/inbox mechanisms (handling busy agents with retries),
// and persists run state atomically so restarts never double-fire a slot.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { backendFor } from "../backends/index.js";
import { leaveNote } from "../board/inbox.js";
import { findSession } from "../fleet.js";
import { launch, roleAppendix, roleOf } from "../launch.js";
import { ask, Unreachable } from "../remote.js";
import { transportFor } from "../transport.js";
import { wake } from "../wake.js";
import type { Workspace } from "../workspace.js";
import { defaultTimezone, nextCronDue, sameLocalMinute, zonedParts } from "./cron.js";
import {
  appendRunEntry,
  computeNextDue,
  listSchedules,
  requireSchedule,
  type Schedule,
  type ScheduleRunStatus,
  updateScheduleState,
} from "./store.js";

export interface DeliveryResult {
  status: Extract<ScheduleRunStatus, "ok" | "error" | "busy-retry">;
  detail?: string;
  error?: string;
}

export interface RunnerOptions {
  now?: () => number;
  checkSeconds?: number;
  tickGraceMs?: number;
  defaultRetryMinutes?: number;
  env?: () => NodeJS.ProcessEnv;
  log?: (line: string) => void;
  // Injectable hooks for tests
  deliverAgent?: (ws: Workspace, agentName: string, prompt: string, sched: Schedule) => DeliveryResult | Promise<DeliveryResult>;
  runCommand?: (ws: Workspace, command: string, sched: Schedule, env: NodeJS.ProcessEnv) => Promise<DeliveryResult>;
  awaitCommands?: boolean;
  inFlight?: Set<string>;
}

export interface TickSummary {
  evaluated: number;
  fired: number;
  retried: number;
  missed: number;
  errors: number;
}

export function formatScheduledPrompt(sched: Schedule, prompt: string): string {
  return `[schedule: ${sched.name} (${sched.id})]\n\n${prompt}`;
}

export function defaultDeliverAgent(ws: Workspace, agentName: string, prompt: string, sched: Schedule): DeliveryResult {
  const agent = ws.config.agents.find((a) => a.name === agentName);
  if (!agent) {
    const known = ws.config.agents.map((a) => a.name).join(", ");
    return { status: "error", error: `no fleet agent named ${JSON.stringify(agentName)} (known: ${known || "none"})` };
  }
  const formatted = formatScheduledPrompt(sched, prompt);
  const b = backendFor(agent);
  const t = transportFor(ws, agent);
  const live = ask(() => findSession(t, agent.name));
  if (live instanceof Unreachable) {
    return { status: "busy-retry", error: `${agent.name}'s session could not be listed (${live.brief}); will retry` };
  }

  if (b.deliver) {
    if (t.alive(live)) {
      if (b.midTurn(live)) {
        return { status: "busy-retry", error: `${agent.name} is busy (mid-turn); will retry` };
      }
      try {
        t.deliver(agent.name, live, formatted, "scheduler");
        return { status: "ok", detail: `delivered to ${agent.name} (${live.id ?? "?"})` };
      } catch (e) {
        return { status: "error", error: `delivery to ${agent.name} failed: ${(e as Error).message}` };
      }
    }
    const w = wake(ws, agent, { t, waitS: 60 });
    if (w.is === "unknown") {
      return { status: "busy-retry", error: `${agent.name} could not be checked (${w.why}); will retry` };
    }
    if (w.is === "failed") {
      return { status: "error", error: `${agent.name} is off and did not start: ${w.why}` };
    }
    if (w.is === "live" && b.midTurn(w.s)) {
      return { status: "busy-retry", error: `${agent.name} is busy (mid-turn); will retry` };
    }
    try {
      t.deliver(agent.name, w.s, formatted, "scheduler");
      return {
        status: "ok",
        detail: `delivered to ${agent.name} (${w.s.id ?? "?"})${w.is === "started" ? " after fresh start" : ""}`,
      };
    } catch (e) {
      return { status: "error", error: `delivery to ${agent.name} failed: ${(e as Error).message}` };
    }
  }

  // Backend without live `deliver` (Claude Code):
  // Lead receives notes via native inbox (waking lead first if off).
  if (agent.role === "lead") {
    if (!t.alive(live)) {
      const w = wake(ws, agent, { t, waitS: 60 });
      if (w.is === "unknown") {
        return { status: "busy-retry", error: `${agent.name} could not be checked (${w.why}); will retry` };
      }
      if (w.is === "failed") {
        return { status: "error", error: `${agent.name} is off and did not start: ${w.why}` };
      }
    }
    try {
      leaveNote(ws, formatted);
      return { status: "ok", detail: `delivered to lead ${agent.name} via inbox` };
    } catch (e) {
      return { status: "error", error: `could not write note for lead ${agent.name}: ${(e as Error).message}` };
    }
  }

  // Non-lead Claude agent: if already live, defer until idle/stopped to avoid colliding; if off, launch fresh with prompt.
  if (t.alive(live)) {
    return {
      status: "busy-retry",
      error: `${agent.name} is currently running on ${b.name} (no live deliver); will retry when stopped`,
    };
  }
  const cwd = roleOf(ws, agent).cwd;
  if (!cwd) {
    return { status: "error", error: `${agent.name} (${agent.role}) has no role cwd and cannot be started by scheduler` };
  }
  try {
    const appendix = roleAppendix(ws, agent);
    const s = launch(ws, agent, cwd, formatted, appendix, undefined, t);
    return { status: "ok", detail: `launched ${agent.name} (${s.id ?? "?"})` };
  } catch (e) {
    return { status: "error", error: `failed to launch ${agent.name}: ${(e as Error).message}` };
  }
}

export function defaultRunCommand(
  ws: Workspace,
  command: string,
  sched: Schedule,
  env: NodeJS.ProcessEnv,
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    mkdirSync(ws.logsDir, { recursive: true });
    const logPath = join(ws.logsDir, `schedule-${sched.id}.log`);
    let fd: number;
    try {
      fd = openSync(logPath, "a");
    } catch (e) {
      resolve({ status: "error", error: `cannot open log ${logPath}: ${(e as Error).message}` });
      return;
    }
    let child;
    try {
      child = spawn("/bin/sh", ["-c", command], {
        cwd: ws.dir,
        env,
        stdio: ["ignore", fd, fd],
        detached: true,
      });
    } catch (e) {
      closeSync(fd);
      resolve({ status: "error", error: `failed to spawn command: ${(e as Error).message}` });
      return;
    }
    closeSync(fd);
    child.unref();
    child.once("error", (e: NodeJS.ErrnoException) => {
      resolve({ status: "error", error: `command spawn error: ${e.message}` });
    });
    child.once("exit", (code, sig) => {
      if (code === 0) resolve({ status: "ok", detail: "exit 0" });
      else resolve({ status: "error", error: `command exited with ${code ?? sig ?? "unknown"}` });
    });
  });
}

function nextRecurringAfter(cron: string, tz: string, slotMs: number, nowMs: number): string {
  const after = new Date(Math.max(nowMs, slotMs));
  let cand = nextCronDue(cron, tz, after);
  // Prevent DST fall-back repeated-hour double-fire even when a slot fired slightly after its exact minute.
  if (sameLocalMinute(zonedParts(cand, tz), zonedParts(new Date(slotMs), tz))) {
    cand = nextCronDue(cron, tz, cand);
  }
  return cand.toISOString();
}

function advanceAfterSettle(cur: Schedule, slotMs: number, nowMs: number): Partial<Schedule> {
  if (cur.kind === "recurring") {
    const tz = cur.timezone ?? defaultTimezone();
    return {
      nextDueAt: cur.cron ? nextRecurringAfter(cur.cron, tz, slotMs, nowMs) : null,
      pendingSlot: null,
    };
  }
  return {
    enabled: false,
    completed: true,
    nextDueAt: null,
    pendingSlot: null,
  };
}

export async function tickSchedules(ws: Workspace, opts: RunnerOptions = {}): Promise<TickSummary> {
  const nowFn = opts.now ?? (() => Date.now());
  const checkSeconds = opts.checkSeconds ?? 30;
  const tickGraceMs = opts.tickGraceMs ?? Math.max(2 * checkSeconds * 1000, 60_000);
  const defaultRetryMs = (opts.defaultRetryMinutes ?? 10) * 60_000;
  const log = opts.log ?? (() => {});
  const deliverAgent = opts.deliverAgent ?? defaultDeliverAgent;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const envFn = opts.env ?? (() => ({ ...process.env }));
  const inFlight = opts.inFlight ?? new Set<string>();

  const summary: TickSummary = { evaluated: 0, fired: 0, retried: 0, missed: 0, errors: 0 };
  const schedules = listSchedules(ws);

  for (const s of schedules) {
    if (!s.enabled || (s.kind === "once" && s.completed) || inFlight.has(s.id)) continue;
    summary.evaluated++;

    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const slotIso = s.pendingSlot ?? s.nextDueAt;

    if (!slotIso) {
      updateScheduleState(ws, s.id, (cur) => {
        if (!cur.enabled || cur.nextDueAt) return null;
        return { ...cur, nextDueAt: computeNextDue(cur, new Date(nowMs)), updatedAt: nowIso };
      });
      continue;
    }

    const slotMs = Date.parse(slotIso);
    if (!Number.isFinite(slotMs) || slotMs > nowMs + 1000) continue;

    // Restart safety: never double-fire a slot already settled.
    if (s.lastFiredSlot === slotIso) {
      updateScheduleState(ws, s.id, (cur) => {
        if (cur.lastFiredSlot !== slotIso) return null;
        return { ...cur, ...advanceAfterSettle(cur, slotMs, nowMs), updatedAt: nowIso };
      });
      continue;
    }

    const ageMs = nowMs - slotMs;
    const catchUpMs = Math.max(0, s.catchUpMinutes) * 60_000;
    const windowMs = s.pendingSlot
      ? (s.catchUpMinutes > 0 ? Math.max(tickGraceMs, catchUpMs) : Math.max(tickGraceMs, defaultRetryMs))
      : Math.max(tickGraceMs, catchUpMs);

    if (ageMs > windowMs) {
      const reason = s.pendingSlot ? "busy-retry window expired" : "missed fire outside catch-up window";
      log(`schedule ${s.id}: ${reason} (due ${slotIso})`);
      updateScheduleState(ws, s.id, (cur) => ({
        ...cur,
        ...advanceAfterSettle(cur, slotMs, nowMs),
        lastFiredSlot: slotIso,
        lastRunAt: nowIso,
        lastStatus: "missed",
        lastError: reason,
        updatedAt: nowIso,
        runs: appendRunEntry(cur.runs, { at: nowIso, slot: slotIso, status: "missed", error: reason }),
      }));
      summary.missed++;
      continue;
    }

    inFlight.add(s.id);
    if (s.target.type === "command") {
      // Claim the slot atomically before running so a crash/restart never double-fires it.
      const claimed = updateScheduleState(ws, s.id, (cur) => {
        if (cur.lastFiredSlot === slotIso) return null;
        return {
          ...cur,
          ...advanceAfterSettle(cur, slotMs, nowMs),
          lastFiredSlot: slotIso,
          lastRunAt: nowIso,
          updatedAt: nowIso,
        };
      });
      if (!claimed || claimed.lastFiredSlot !== slotIso) {
        inFlight.delete(s.id);
        continue;
      }
      const cmd = s.target.command;
      const p = runCommand(ws, cmd, s, envFn())
        .then((res) => {
          const doneAt = new Date(nowFn()).toISOString();
          updateScheduleState(ws, s.id, (cur) => ({
            ...cur,
            lastRunAt: doneAt,
            lastStatus: res.status,
            lastError: res.error ?? null,
            updatedAt: doneAt,
            runs: appendRunEntry(cur.runs, {
              at: doneAt,
              slot: slotIso,
              status: res.status,
              ...(res.error ? { error: res.error } : {}),
              ...(res.detail ? { detail: res.detail } : {}),
            }),
          }));
          if (res.status === "ok") summary.fired++;
          else {
            summary.errors++;
            log(`schedule ${s.id}: command failed: ${res.error ?? "unknown"}`);
          }
        })
        .catch((e: unknown) => {
          const doneAt = new Date(nowFn()).toISOString();
          const err = (e as Error)?.message ?? String(e);
          updateScheduleState(ws, s.id, (cur) => ({
            ...cur,
            lastRunAt: doneAt,
            lastStatus: "error",
            lastError: err,
            updatedAt: doneAt,
            runs: appendRunEntry(cur.runs, { at: doneAt, slot: slotIso, status: "error", error: err }),
          }));
          summary.errors++;
          log(`schedule ${s.id}: command threw: ${err}`);
        })
        .finally(() => {
          inFlight.delete(s.id);
        });
      if (opts.awaitCommands) await p;
      continue;
    }

    // Native agent prompt delivery
    try {
      const res = await deliverAgent(ws, s.target.agent, s.target.prompt, s);
      const doneAt = new Date(nowFn()).toISOString();
      if (res.status === "busy-retry") {
        log(`schedule ${s.id}: ${res.error ?? "agent busy"}, retrying later`);
        updateScheduleState(ws, s.id, (cur) => ({
          ...cur,
          pendingSlot: slotIso,
          lastRunAt: doneAt,
          lastStatus: "busy-retry",
          lastError: res.error ?? "agent busy",
          updatedAt: doneAt,
          runs: appendRunEntry(cur.runs, {
            at: doneAt,
            slot: slotIso,
            status: "busy-retry",
            error: res.error ?? "agent busy",
          }),
        }));
        summary.retried++;
      } else {
        if (res.status === "ok") {
          log(`schedule ${s.id}: ${res.detail ?? "delivered"}`);
          summary.fired++;
        } else {
          log(`schedule ${s.id}: failed: ${res.error ?? "unknown"}`);
          summary.errors++;
        }
        updateScheduleState(ws, s.id, (cur) => ({
          ...cur,
          ...advanceAfterSettle(cur, slotMs, nowMs),
          lastFiredSlot: slotIso,
          lastRunAt: doneAt,
          lastStatus: res.status,
          lastError: res.error ?? null,
          updatedAt: doneAt,
          runs: appendRunEntry(cur.runs, {
            at: doneAt,
            slot: slotIso,
            status: res.status,
            ...(res.error ? { error: res.error } : {}),
            ...(res.detail ? { detail: res.detail } : {}),
          }),
        }));
      }
    } catch (e) {
      const doneAt = new Date(nowFn()).toISOString();
      const err = (e as Error)?.message ?? String(e);
      log(`schedule ${s.id}: unexpected error: ${err}`);
      updateScheduleState(ws, s.id, (cur) => ({
        ...cur,
        ...advanceAfterSettle(cur, slotMs, nowMs),
        lastFiredSlot: slotIso,
        lastRunAt: doneAt,
        lastStatus: "error",
        lastError: err,
        updatedAt: doneAt,
        runs: appendRunEntry(cur.runs, { at: doneAt, slot: slotIso, status: "error", error: err }),
      }));
      summary.errors++;
    } finally {
      inFlight.delete(s.id);
    }
  }

  return summary;
}

// Triggers a schedule immediately without altering its recurring cadence, nextDueAt, pendingSlot,
// or enabled/completed state.
export async function runScheduleNow(
  ws: Workspace,
  id: string,
  opts: RunnerOptions = {},
): Promise<{ schedule: Schedule; result: DeliveryResult }> {
  const sched = requireSchedule(ws, id);
  const nowFn = opts.now ?? (() => Date.now());
  const deliverAgent = opts.deliverAgent ?? defaultDeliverAgent;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const envFn = opts.env ?? (() => ({ ...process.env }));

  let result: DeliveryResult;
  try {
    if (sched.target.type === "agent") {
      result = await deliverAgent(ws, sched.target.agent, sched.target.prompt, sched);
    } else {
      result = await runCommand(ws, sched.target.command, sched, envFn());
    }
  } catch (e) {
    result = { status: "error", error: (e as Error)?.message ?? String(e) };
  }

  const doneAt = new Date(nowFn()).toISOString();
  const updated = updateScheduleState(ws, id, (cur) => ({
    ...cur,
    lastRunAt: doneAt,
    lastStatus: result.status,
    lastError: result.error ?? null,
    updatedAt: doneAt,
    runs: appendRunEntry(cur.runs, {
      at: doneAt,
      slot: "manual",
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
    }),
  }));

  return { schedule: updated ?? sched, result };
}
