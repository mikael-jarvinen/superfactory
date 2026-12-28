// REST API for /api/schedules: CRUD, run-now, cron preview, and read-only system watchers.
import { daemonAlive } from "../scheduler/daemon.js";
import { jobs } from "../scheduler/launchd.js";
import { readState } from "../scheduler/state.js";
import { FactoryError } from "../util.js";
import type { Workspace } from "../workspace.js";
import { defaultTimezone, nextCronOccurrences, validateTimezone } from "./cron.js";
import { runScheduleNow, ScheduleInFlightError, type RunnerOptions } from "./runner.js";
import {
  createSchedule,
  deleteSchedule,
  editSchedule,
  getSchedule,
  listSchedules,
  type ScheduleKind,
  type ScheduleTarget,
} from "./store.js";

export interface ScheduleApiReply {
  code: number;
  body: unknown;
}

const ok = (body: unknown, code = 200): ScheduleApiReply => ({ code, body });
const bad = (error: string, code = 400): ScheduleApiReply => ({ code, body: { ok: false, error } });
const clock = () => new Date().toTimeString().slice(0, 8);

export const isSchedulesApi = (path: string) => path === "/api/schedules" || path.startsWith("/api/schedules/");

function systemWatchersView(ws: Workspace) {
  const st = readState(ws);
  const want = jobs(ws);
  const byLabel = st?.jobs ?? {};
  const seen = new Set<string>();
  const rows = want.map((j) => {
    seen.add(j.label);
    const r = byLabel[j.label];
    return {
      name: j.name,
      label: j.label,
      due: r?.due ?? null,
      lastStart: r?.lastStart ?? null,
      lastEnd: r?.lastEnd ?? null,
      lastExit: r?.lastExit ?? null,
      pid: r?.pid ?? null,
      running: Boolean(r?.pid),
    };
  });
  for (const [label, r] of Object.entries(byLabel)) {
    if (seen.has(label)) continue;
    rows.push({
      name: label.split(".").pop() ?? label,
      label,
      due: r.due ?? null,
      lastStart: r.lastStart ?? null,
      lastEnd: r.lastEnd ?? null,
      lastExit: r.lastExit ?? null,
      pid: r.pid ?? null,
      running: Boolean(r.pid),
    });
  }
  return {
    daemonAlive: daemonAlive(st),
    pid: st?.pid ?? null,
    checkSeconds: st?.checkSeconds ?? null,
    at: st?.at ?? null,
    jobs: rows,
  };
}

function parseTarget(raw: unknown): ScheduleTarget {
  if (!raw || typeof raw !== "object") throw new FactoryError("target is required");
  const t = raw as Record<string, unknown>;
  if (t.type === "agent") {
    return { type: "agent", agent: String(t.agent ?? ""), prompt: String(t.prompt ?? "") };
  }
  if (t.type === "command") {
    return { type: "command", command: String(t.command ?? "") };
  }
  throw new FactoryError(`target.type must be "agent" or "command"`);
}

function parseCatchUpField(raw: unknown, allowEmptyDefault: boolean): number {
  if (allowEmptyDefault && (raw === undefined || raw === null || raw === "")) return 0;
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  throw new FactoryError(`catchUpMinutes must be a non-negative integer, got ${JSON.stringify(raw)}`);
}

export async function schedulesApi(
  ws: Workspace,
  method: string,
  rawUrl: string,
  body?: Record<string, unknown>,
  runnerOpts?: RunnerOptions,
): Promise<ScheduleApiReply | null> {
  const u = new URL(rawUrl, "http://board");
  const path = u.pathname;
  if (!isSchedulesApi(path)) return null;

  const rest = path === "/api/schedules" ? "" : path.slice("/api/schedules/".length);
  let segments: string[];
  try {
    segments = rest ? rest.split("/").map((seg) => decodeURIComponent(seg)) : [];
  } catch (e) {
    if (e instanceof URIError) return bad("invalid URL encoding", 400);
    throw e;
  }

  try {
    if (method === "GET") {
      if (segments.length === 0) {
        return ok({
          at: clock(),
          timezone: defaultTimezone(),
          agents: ws.config.agents.map((a) => ({ name: a.name, role: a.role, backend: a.backend })),
          schedules: listSchedules(ws),
          systemWatchers: systemWatchersView(ws),
        });
      }
      if (segments.length === 1 && segments[0] === "preview") {
        const cron = u.searchParams.get("cron") ?? "";
        const tz = validateTimezone(u.searchParams.get("tz") || defaultTimezone());
        const count = Math.min(10, Math.max(1, Number(u.searchParams.get("count") ?? 3) || 3));
        const next = nextCronOccurrences(cron, tz, count).map((d) => d.toISOString());
        return ok({ ok: true, timezone: tz, next });
      }
      if (segments.length === 1) {
        const s = getSchedule(ws, segments[0] as string);
        if (!s) return bad(`no schedule with id ${JSON.stringify(segments[0])}`, 404);
        return ok({ ok: true, schedule: s });
      }
      return bad("not found", 404);
    }

    if (method === "POST") {
      if (segments.length === 0) {
        const b = body ?? {};
        const created = createSchedule(ws, {
          id: typeof b.id === "string" && b.id.trim() ? b.id.trim() : undefined,
          name: typeof b.name === "string" ? b.name : "",
          kind: b.kind as ScheduleKind,
          cron: typeof b.cron === "string" ? b.cron : undefined,
          timezone: typeof b.timezone === "string" && b.timezone.trim() ? b.timezone.trim() : undefined,
          runAt: typeof b.runAt === "string" ? b.runAt : undefined,
          catchUpMinutes: parseCatchUpField(b.catchUpMinutes, true),
          enabled: b.enabled === undefined ? true : Boolean(b.enabled),
          target: parseTarget(b.target),
          createdBy: ws.config.human.name,
        });
        return ok({ ok: true, schedule: created }, 201);
      }
      if (segments.length === 2 && segments[1] === "run") {
        const id = segments[0] as string;
        const existing = getSchedule(ws, id);
        if (!existing) return bad(`no schedule with id ${JSON.stringify(id)}`, 404);
        const { schedule, result } = await runScheduleNow(ws, id, runnerOpts);
        return ok({ ok: result.status === "ok", busy: result.status === "busy-retry", schedule, result });
      }
      return bad("not found", 404);
    }

    if (method === "PATCH" && segments.length === 1) {
      const id = segments[0] as string;
      const existing = getSchedule(ws, id);
      if (!existing) return bad(`no schedule with id ${JSON.stringify(id)}`, 404);
      const b = body ?? {};
      const updated = editSchedule(ws, id, {
        ...(b.name !== undefined ? { name: typeof b.name === "string" ? b.name : "" } : {}),
        ...(b.kind !== undefined ? { kind: b.kind as ScheduleKind } : {}),
        ...(b.cron !== undefined ? { cron: typeof b.cron === "string" ? b.cron : "" } : {}),
        ...(b.timezone !== undefined ? { timezone: typeof b.timezone === "string" ? b.timezone : "" } : {}),
        ...(b.runAt !== undefined ? { runAt: typeof b.runAt === "string" ? b.runAt : "" } : {}),
        ...(b.catchUpMinutes !== undefined ? { catchUpMinutes: parseCatchUpField(b.catchUpMinutes, false) } : {}),
        ...(b.enabled !== undefined ? { enabled: Boolean(b.enabled) } : {}),
        ...(b.target !== undefined ? { target: parseTarget(b.target) } : {}),
      });
      return ok({ ok: true, schedule: updated });
    }

    if (method === "DELETE" && segments.length === 1) {
      const id = segments[0] as string;
      const removed = deleteSchedule(ws, id);
      if (!removed) return bad(`no schedule with id ${JSON.stringify(id)}`, 404);
      return ok({ ok: true, id });
    }

    return bad("method not allowed", 405);
  } catch (e) {
    if (e instanceof ScheduleInFlightError) return bad(e.message, 409);
    if (e instanceof FactoryError) return bad(e.message, 400);
    throw e;
  }
}
