// Durable CRUD store for native user schedules under <workspace>/state/schedules/.
// One atomic JSON file per schedule (<id>.json), guarded by a per-schedule lock so CLI, Web UI
// and the scheduler loop never race or observe a partial write.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../tickets/lock.js";
import { FactoryError } from "../util.js";
import type { Workspace } from "../workspace.js";
import { defaultTimezone, nextCronDue, parseCron, validateTimezone } from "./cron.js";

export type ScheduleKind = "recurring" | "once";
export type ScheduleRunStatus = "ok" | "error" | "busy-retry" | "missed";

export type ScheduleTarget =
  | { type: "agent"; agent: string; prompt: string }
  | { type: "command"; command: string };

export interface ScheduleRunEntry {
  at: string;
  slot: string; // ISO timestamp of the due slot, or "manual" for run-now
  status: ScheduleRunStatus;
  error?: string;
  detail?: string;
}

export interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  kind: ScheduleKind;
  // Recurring fields
  cron?: string;
  timezone?: string;
  // One-time fields
  runAt?: string;
  completed?: boolean;
  // Catch-up window in minutes (0 = skip missed outside normal tick grace)
  catchUpMinutes: number;
  target: ScheduleTarget;
  // Metadata & run history
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  nextDueAt: string | null;
  pendingSlot?: string | null;
  lastFiredSlot?: string | null;
  activePid?: number | null;
  activeStamp?: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduleRunStatus | null;
  lastError: string | null;
  runs: ScheduleRunEntry[];
}

export interface CreateScheduleInput {
  id?: string;
  name: string;
  enabled?: boolean;
  kind: ScheduleKind;
  cron?: string;
  timezone?: string;
  runAt?: string;
  catchUpMinutes?: number;
  target: ScheduleTarget;
  createdBy?: string;
  now?: Date;
}

export interface EditScheduleInput {
  name?: string;
  enabled?: boolean;
  kind?: ScheduleKind;
  cron?: string;
  timezone?: string;
  runAt?: string;
  catchUpMinutes?: number;
  target?: ScheduleTarget;
  now?: Date;
}

export const MAX_RUNS = 20;
export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED_IDS = new Set(["preview"]);
const MAX_NAME = 200;
const MAX_PROMPT = 200_000;
const MAX_COMMAND = 20_000;

export const schedulesDir = (ws: Workspace) => join(ws.stateDir, "schedules");
const locksDir = (ws: Workspace) => join(schedulesDir(ws), ".locks");
export const scheduleFile = (ws: Workspace, id: string) => join(schedulesDir(ws), `${id}.json`);
export const scheduleLockFile = (ws: Workspace, id: string) => join(locksDir(ws), `${id}.lock`);
export const scheduleRunLockFile = (ws: Workspace, id: string) => join(locksDir(ws), `${id}.run.lock`);
export const scheduleLogFile = (ws: Workspace, id: string) => join(ws.logsDir, `schedule-${id}.log`);
const lockFile = scheduleLockFile;

export function validateId(id: string): string {
  if (!ID_RE.test(id)) {
    throw new FactoryError(`invalid schedule id ${JSON.stringify(id)}: use 1-64 lowercase letters, digits, '-' or '_' starting with a letter or digit`);
  }
  if (RESERVED_IDS.has(id)) {
    throw new FactoryError(`schedule id ${JSON.stringify(id)} is reserved`);
  }
  return id;
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = randomBytes(3).toString("hex");
  return base ? `${base}-${suffix}` : `sched-${suffix}`;
}

function writeAtomic(path: string, data: Schedule): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

function validateTarget(ws: Workspace, target: ScheduleTarget): ScheduleTarget {
  if (!target || typeof target !== "object") throw new FactoryError("schedule target is required");
  if (target.type === "agent") {
    const agent = typeof target.agent === "string" ? target.agent.trim() : "";
    const prompt = typeof target.prompt === "string" ? target.prompt : "";
    if (!agent) throw new FactoryError("agent target requires an agent name");
    if (!ws.config.agents.some((a) => a.name === agent)) {
      const known = ws.config.agents.map((a) => a.name).join(", ");
      throw new FactoryError(`unknown fleet agent ${JSON.stringify(agent)}; known agents: ${known || "none"}`);
    }
    if (!prompt.trim()) throw new FactoryError("agent target requires a non-empty prompt");
    if (prompt.length > MAX_PROMPT) throw new FactoryError(`prompt exceeds ${MAX_PROMPT} characters`);
    return { type: "agent", agent, prompt };
  }
  if (target.type === "command") {
    const command = typeof target.command === "string" ? target.command.trim() : "";
    if (!command) throw new FactoryError("command target requires a non-empty shell command");
    if (command.length > MAX_COMMAND) throw new FactoryError(`command exceeds ${MAX_COMMAND} characters`);
    return { type: "command", command };
  }
  throw new FactoryError(`unknown target type: ${JSON.stringify((target as { type?: unknown }).type)}`);
}

function validateName(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) throw new FactoryError("schedule name is required");
  if (trimmed.length > MAX_NAME) throw new FactoryError(`schedule name exceeds ${MAX_NAME} characters`);
  return trimmed;
}

function validateCatchUp(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || !Number.isInteger(v)) {
    throw new FactoryError(`catchUpMinutes must be a non-negative integer, got ${JSON.stringify(v)}`);
  }
  return v;
}

function validateIso(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new FactoryError(`${label} is required`);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new FactoryError(`${label} is not a valid ISO-8601 timestamp: ${JSON.stringify(raw)}`);
  return new Date(ms).toISOString();
}

const PAST_RUN_AT_GRACE_MS = 60_000;

function validateOnceRunAt(runAtIso: string, now: Date, catchUpMinutes: number): void {
  const runAtMs = Date.parse(runAtIso);
  const graceMs = Math.max(PAST_RUN_AT_GRACE_MS, Math.max(0, catchUpMinutes) * 60_000);
  if (runAtMs < now.getTime() - graceMs) {
    throw new FactoryError(
      `runAt (${runAtIso}) is in the past; pick a future time or set catchUpMinutes to cover it`,
    );
  }
}

export function computeNextDue(
  spec: { kind: ScheduleKind; enabled: boolean; completed?: boolean; cron?: string; timezone?: string; runAt?: string },
  after: Date = new Date(),
): string | null {
  if (!spec.enabled) return null;
  if (spec.kind === "once") {
    if (spec.completed) return null;
    if (!spec.runAt) return null;
    return new Date(Date.parse(spec.runAt)).toISOString();
  }
  if (!spec.cron) return null;
  const tz = spec.timezone || defaultTimezone();
  return nextCronDue(spec.cron, tz, after).toISOString();
}

function readUnchecked(path: string): Schedule | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Schedule;
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") return null;
    if (!Array.isArray(parsed.runs)) parsed.runs = [];
    return parsed;
  } catch {
    return null;
  }
}

export function listSchedules(ws: Workspace): Schedule[] {
  const dir = schedulesDir(ws);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
  const out: Schedule[] = [];
  for (const f of files) {
    const s = readUnchecked(join(dir, f));
    if (s) out.push(s);
  }
  out.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const ad = a.nextDueAt ? Date.parse(a.nextDueAt) : Infinity;
    const bd = b.nextDueAt ? Date.parse(b.nextDueAt) : Infinity;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name);
  });
  return out;
}

export function getSchedule(ws: Workspace, id: string): Schedule | null {
  validateId(id);
  return readUnchecked(scheduleFile(ws, id));
}

export function requireSchedule(ws: Workspace, id: string): Schedule {
  const s = getSchedule(ws, id);
  if (!s) throw new FactoryError(`no schedule with id ${JSON.stringify(id)}`);
  return s;
}

export function createSchedule(ws: Workspace, input: CreateScheduleInput): Schedule {
  const name = validateName(input.name);
  const kind = input.kind;
  if (kind !== "recurring" && kind !== "once") {
    throw new FactoryError(`kind must be "recurring" or "once", got ${JSON.stringify(kind)}`);
  }
  const enabled = input.enabled ?? true;
  const catchUpMinutes = validateCatchUp(input.catchUpMinutes);
  const target = validateTarget(ws, input.target);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  let cron: string | undefined;
  let timezone: string | undefined;
  let runAt: string | undefined;
  if (kind === "recurring") {
    if (!input.cron || typeof input.cron !== "string") throw new FactoryError("recurring schedule requires cron expression");
    parseCron(input.cron);
    cron = input.cron.trim();
    timezone = validateTimezone(input.timezone ?? defaultTimezone());
    // Verify it has at least one future occurrence
    nextCronDue(cron, timezone, now);
  } else {
    runAt = validateIso(input.runAt, "runAt");
    if (enabled) {
      validateOnceRunAt(runAt, now, catchUpMinutes);
    }
  }

  let id: string;
  if (input.id !== undefined) {
    id = validateId(input.id);
  } else {
    id = slugify(name);
    while (existsSync(scheduleFile(ws, id))) id = slugify(name);
  }

  return withLock(lockFile(ws, id), () => {
    const file = scheduleFile(ws, id);
    if (existsSync(file)) throw new FactoryError(`schedule ${JSON.stringify(id)} already exists`);
    const sched: Schedule = {
      id,
      name,
      enabled,
      kind,
      ...(kind === "recurring" ? { cron, timezone } : { runAt, completed: false }),
      catchUpMinutes,
      target,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: input.createdBy?.trim() || "user",
      nextDueAt: computeNextDue({ kind, enabled, completed: false, cron, timezone, runAt }, now),
      pendingSlot: null,
      lastFiredSlot: null,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      runs: [],
    };
    writeAtomic(file, sched);
    return sched;
  });
}

export function editSchedule(ws: Workspace, id: string, patch: EditScheduleInput): Schedule {
  validateId(id);
  return withLock(lockFile(ws, id), () => {
    const file = scheduleFile(ws, id);
    const cur = readUnchecked(file);
    if (!cur) throw new FactoryError(`no schedule with id ${JSON.stringify(id)}`);

    const now = patch.now ?? new Date();
    const nowIso = now.toISOString();
    const kind = patch.kind ?? cur.kind;
    if (kind !== "recurring" && kind !== "once") {
      throw new FactoryError(`kind must be "recurring" or "once", got ${JSON.stringify(kind)}`);
    }
    const name = patch.name !== undefined ? validateName(patch.name) : cur.name;
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled;
    const catchUpMinutes = patch.catchUpMinutes !== undefined ? validateCatchUp(patch.catchUpMinutes) : cur.catchUpMinutes;
    const target = patch.target !== undefined ? validateTarget(ws, patch.target) : cur.target;

    let cron: string | undefined;
    let timezone: string | undefined;
    let runAt: string | undefined;
    let completed = cur.completed;

    const timingChanged =
      patch.kind !== undefined ||
      patch.cron !== undefined ||
      patch.timezone !== undefined ||
      patch.runAt !== undefined ||
      (patch.enabled === true && !cur.enabled);

    let clearLastFired = false;
    if (kind === "recurring") {
      const nextCron = patch.cron ?? cur.cron;
      if (!nextCron) throw new FactoryError("recurring schedule requires cron expression");
      parseCron(nextCron);
      cron = nextCron.trim();
      timezone = validateTimezone(patch.timezone ?? cur.timezone ?? defaultTimezone());
      nextCronDue(cron, timezone, now);
      completed = undefined;
    } else {
      const nextRunAt = patch.runAt ?? cur.runAt;
      runAt = validateIso(nextRunAt, "runAt");
      if (patch.runAt !== undefined || (enabled && (patch.enabled === true || patch.kind !== undefined || cur.completed))) {
        validateOnceRunAt(runAt, now, catchUpMinutes);
      }
      if (patch.runAt !== undefined || (patch.enabled === true && cur.completed)) {
        completed = false;
        clearLastFired = true;
      }
    }

    const updated: Schedule = {
      ...cur,
      name,
      enabled,
      kind,
      catchUpMinutes,
      target,
      updatedAt: nowIso,
      ...(clearLastFired ? { lastFiredSlot: null } : {}),
      ...(kind === "recurring" ? { cron, timezone } : { runAt, completed: completed ?? false }),
    };
    if (kind === "recurring") {
      delete updated.runAt;
      delete updated.completed;
    } else {
      delete updated.cron;
      delete updated.timezone;
    }

    if (!enabled) {
      updated.nextDueAt = null;
      updated.pendingSlot = null;
    } else if (timingChanged || updated.nextDueAt === null) {
      updated.nextDueAt = computeNextDue(updated, now);
      updated.pendingSlot = null;
    }

    writeAtomic(file, updated);
    return updated;
  });
}

function unlinkIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

export function deleteSchedule(ws: Workspace, id: string): boolean {
  validateId(id);
  const file = scheduleFile(ws, id);
  if (!existsSync(file)) return false;
  const removed = withLock(lockFile(ws, id), () => {
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  });
  if (removed) {
    // Keep .locks/<id>.lock on disk to avoid the flock unlink inode-split race between concurrent writers.
    const logPath = scheduleLogFile(ws, id);
    unlinkIfExists(logPath);
    unlinkIfExists(`${logPath}.1`);
  }
  return removed;
}

// Atomic read-modify-write helper for the runner to persist state transitions safely.
export function updateScheduleState(ws: Workspace, id: string, mutate: (s: Schedule) => Schedule | null): Schedule | null {
  validateId(id);
  return withLock(lockFile(ws, id), () => {
    const file = scheduleFile(ws, id);
    const cur = readUnchecked(file);
    if (!cur) return null;
    const next = mutate(cur);
    if (!next) return cur;
    if (next.runs.length > MAX_RUNS) {
      next.runs = next.runs.slice(-MAX_RUNS);
    }
    writeAtomic(file, next);
    return next;
  });
}

export function appendRunEntry(runs: ScheduleRunEntry[], entry: ScheduleRunEntry): ScheduleRunEntry[] {
  const out = [...runs];
  // Coalesce consecutive busy-retry entries for the exact same slot so retries don't spam the log.
  const last = out[out.length - 1];
  if (entry.status === "busy-retry" && last && last.status === "busy-retry" && last.slot === entry.slot) {
    out[out.length - 1] = entry;
  } else {
    out.push(entry);
  }
  return out.length > MAX_RUNS ? out.slice(-MAX_RUNS) : out;
}
