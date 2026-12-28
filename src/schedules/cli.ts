// `factory schedule <list|show|create|edit|enable|disable|delete|run-now>` CLI CRUD.
import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { FactoryError } from "../util.js";
import type { Workspace } from "../workspace.js";
import { deliverAgentSync, runScheduleNow, tickSchedules, type RunnerOptions } from "./runner.js";
import {
  createSchedule,
  deleteSchedule,
  editSchedule,
  listSchedules,
  requireSchedule,
  type Schedule,
  type ScheduleKind,
  type ScheduleTarget,
} from "./store.js";

export const SCHEDULE_CRUD_USAGE = `  schedule list [--json]          list user schedules
  schedule show <id> [--json]     show a user schedule and its recent runs
  schedule create --name N --kind recurring|once (--cron C [--tz TZ] | --at ISO)
                  (--agent A (--prompt P | --prompt-file F) | --command CMD)
                  [--catch-up-minutes N] [--disabled] [--id SLUG]
                                  create a recurring or one-time user schedule
  schedule edit <id> [--name N] [--kind recurring|once] [--cron C] [--tz TZ] [--at ISO]
                     [--agent A] [--prompt P | --prompt-file F] [--command CMD]
                     [--catch-up-minutes N] [--enabled | --disabled]
                                  edit a user schedule
  schedule enable <id>            enable a user schedule
  schedule disable <id>           disable a user schedule
  schedule delete <id>            delete a user schedule
  schedule run-now <id>           trigger a user schedule immediately without changing its cadence
  schedule tick                   evaluate due user schedules once (for one-shot / launchd use)`;

type Options = NonNullable<ParseArgsConfig["options"]>;

function parse(cmd: string, argv: string[], options: Options, min: number, max: number) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new FactoryError(`${cmd}: ${(e as Error).message}`, 2);
  }
  if (parsed.positionals.length < min) throw new FactoryError(`${cmd}: missing arguments; see factory --help`, 2);
  if (parsed.positionals.length > max) throw new FactoryError(`${cmd}: unexpected ${parsed.positionals.slice(max).join(" ")}`, 2);
  return { v: parsed.values as Record<string, string | boolean | undefined>, p: parsed.positionals };
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function parseCatchUp(raw: string | undefined, cmd: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new FactoryError(`${cmd}: --catch-up-minutes must be a non-negative integer, got ${JSON.stringify(raw)}`, 2);
  }
  return n;
}

function readPrompt(cmd: string, prompt: string | undefined, promptFile: string | undefined): string | undefined {
  if (prompt !== undefined && promptFile !== undefined) {
    throw new FactoryError(`${cmd}: give --prompt or --prompt-file, not both`, 2);
  }
  if (promptFile !== undefined) {
    try {
      return readFileSync(promptFile, "utf8");
    } catch (e) {
      throw new FactoryError(`${cmd}: cannot read --prompt-file ${JSON.stringify(promptFile)}: ${(e as Error).message}`);
    }
  }
  return prompt;
}

function formatSummaryLine(s: Schedule): string {
  const state = s.enabled ? "on " : "off";
  const when = s.kind === "recurring" ? `${s.cron} (${s.timezone})` : `once ${s.runAt}`;
  const target = s.target.type === "agent" ? `agent:${s.target.agent}` : `cmd:${s.target.command.slice(0, 40)}`;
  const next = s.nextDueAt ?? "-";
  const last = s.lastStatus ? `${s.lastStatus}@${s.lastRunAt ?? "-"}` : "-";
  return `${s.id}  [${state}]  ${s.name}  |  ${when}  |  ${target}  |  next=${next}  last=${last}`;
}

function formatDetail(s: Schedule): string {
  const lines: string[] = [
    `id:         ${s.id}`,
    `name:       ${s.name}`,
    `enabled:    ${s.enabled}`,
    `kind:       ${s.kind}`,
  ];
  if (s.kind === "recurring") {
    lines.push(`cron:       ${s.cron}`);
    lines.push(`timezone:   ${s.timezone}`);
  } else {
    lines.push(`runAt:      ${s.runAt}`);
    lines.push(`completed:  ${Boolean(s.completed)}`);
  }
  lines.push(`catchUpMin: ${s.catchUpMinutes}`);
  if (s.target.type === "agent") {
    lines.push(`target:     agent ${s.target.agent}`);
    lines.push(`prompt:     ${s.target.prompt}`);
  } else {
    lines.push(`target:     command ${s.target.command}`);
  }
  lines.push(`nextDueAt:  ${s.nextDueAt ?? "-"}`);
  if (s.pendingSlot) lines.push(`pending:    ${s.pendingSlot}`);
  lines.push(`lastRunAt:  ${s.lastRunAt ?? "-"}`);
  lines.push(`lastStatus: ${s.lastStatus ?? "-"}`);
  if (s.lastError) lines.push(`lastError:  ${s.lastError}`);
  lines.push(`createdAt:  ${s.createdAt} (by ${s.createdBy})`);
  lines.push(`updatedAt:  ${s.updatedAt}`);
  if (s.runs.length) {
    lines.push(`recent runs (${s.runs.length}):`);
    for (const r of [...s.runs].reverse()) {
      const extra = r.error ? ` error=${r.error}` : r.detail ? ` (${r.detail})` : "";
      lines.push(`  ${r.at}  slot=${r.slot}  ${r.status}${extra}`);
    }
  }
  return lines.join("\n");
}

export async function runScheduleDeliverWorker(ws: Workspace, out: (line: string) => void = console.log): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const payload = JSON.parse(raw) as { agentName: string; prompt: string; sched: Schedule };
  const result = deliverAgentSync(ws, payload.agentName, payload.prompt, payload.sched);
  out(JSON.stringify(result));
  return 0;
}

export const SCHEDULE_CRUD_VERBS = new Set(["list", "show", "create", "edit", "enable", "disable", "delete", "run-now", "tick"]);

export async function runScheduleCrud(
  ws: Workspace,
  verb: string,
  rest: string[],
  out: (line: string) => void = console.log,
  runnerOpts?: RunnerOptions,
): Promise<number> {
  switch (verb) {
    case "list": {
      const { v } = parse("schedule list", rest, { json: { type: "boolean" } }, 0, 0);
      const list = listSchedules(ws);
      if (v.json) {
        out(JSON.stringify(list, null, 2));
      } else if (!list.length) {
        out("no user schedules");
      } else {
        for (const s of list) out(formatSummaryLine(s));
      }
      return 0;
    }

    case "show": {
      const { v, p } = parse("schedule show", rest, { json: { type: "boolean" } }, 1, 1);
      const s = requireSchedule(ws, p[0] as string);
      out(v.json ? JSON.stringify(s, null, 2) : formatDetail(s));
      return 0;
    }

    case "create": {
      const { v } = parse(
        "schedule create",
        rest,
        {
          id: { type: "string" },
          name: { type: "string" },
          kind: { type: "string" },
          cron: { type: "string" },
          tz: { type: "string" },
          at: { type: "string" },
          agent: { type: "string" },
          prompt: { type: "string" },
          "prompt-file": { type: "string" },
          command: { type: "string" },
          "catch-up-minutes": { type: "string" },
          disabled: { type: "boolean" },
          as: { type: "string" },
          json: { type: "boolean" },
        },
        0,
        0,
      );
      const name = str(v.name);
      const kind = str(v.kind) as ScheduleKind | undefined;
      if (!name) throw new FactoryError("schedule create: --name is required", 2);
      if (kind !== "recurring" && kind !== "once") {
        throw new FactoryError(`schedule create: --kind must be "recurring" or "once"`, 2);
      }
      const agent = str(v.agent);
      const command = str(v.command);
      const prompt = readPrompt("schedule create", str(v.prompt), str(v["prompt-file"]));
      if (agent && command) throw new FactoryError("schedule create: give --agent or --command, not both", 2);
      let target: ScheduleTarget;
      if (command !== undefined) {
        target = { type: "command", command };
      } else if (agent !== undefined) {
        if (prompt === undefined) throw new FactoryError("schedule create: --agent requires --prompt or --prompt-file", 2);
        target = { type: "agent", agent, prompt };
      } else {
        throw new FactoryError("schedule create: specify --agent with --prompt/--prompt-file, or --command", 2);
      }
      const created = createSchedule(ws, {
        id: str(v.id),
        name,
        kind,
        cron: str(v.cron),
        timezone: str(v.tz),
        runAt: str(v.at),
        catchUpMinutes: parseCatchUp(str(v["catch-up-minutes"]), "schedule create"),
        enabled: !v.disabled,
        target,
        createdBy: str(v.as) ?? process.env.FACTORY_AGENT ?? "cli",
      });
      out(v.json ? JSON.stringify(created, null, 2) : `created schedule ${created.id} (next=${created.nextDueAt ?? "-"})`);
      return 0;
    }

    case "edit": {
      const { v, p } = parse(
        "schedule edit",
        rest,
        {
          name: { type: "string" },
          kind: { type: "string" },
          cron: { type: "string" },
          tz: { type: "string" },
          at: { type: "string" },
          agent: { type: "string" },
          prompt: { type: "string" },
          "prompt-file": { type: "string" },
          command: { type: "string" },
          "catch-up-minutes": { type: "string" },
          enabled: { type: "boolean" },
          disabled: { type: "boolean" },
          json: { type: "boolean" },
        },
        1,
        1,
      );
      if (v.enabled && v.disabled) throw new FactoryError("schedule edit: give --enabled or --disabled, not both", 2);
      const id = p[0] as string;
      const cur = requireSchedule(ws, id);
      const agent = str(v.agent);
      const command = str(v.command);
      const prompt = readPrompt("schedule edit", str(v.prompt), str(v["prompt-file"]));
      if ((agent !== undefined || prompt !== undefined) && command !== undefined) {
        throw new FactoryError("schedule edit: give --agent/--prompt or --command, not both", 2);
      }
      let target: ScheduleTarget | undefined;
      if (command !== undefined) {
        target = { type: "command", command };
      } else if (agent !== undefined || prompt !== undefined) {
        const prevAgent = cur.target.type === "agent" ? cur.target.agent : undefined;
        const prevPrompt = cur.target.type === "agent" ? cur.target.prompt : undefined;
        const nextAgent = agent ?? prevAgent;
        const nextPrompt = prompt ?? prevPrompt;
        if (!nextAgent) throw new FactoryError("schedule edit: --agent is required when switching target to agent", 2);
        if (nextPrompt === undefined) throw new FactoryError("schedule edit: --prompt or --prompt-file is required when switching target to agent", 2);
        target = { type: "agent", agent: nextAgent, prompt: nextPrompt };
      }
      const updated = editSchedule(ws, id, {
        name: str(v.name),
        kind: str(v.kind) as ScheduleKind | undefined,
        cron: str(v.cron),
        timezone: str(v.tz),
        runAt: str(v.at),
        catchUpMinutes: parseCatchUp(str(v["catch-up-minutes"]), "schedule edit"),
        enabled: v.enabled ? true : v.disabled ? false : undefined,
        target,
      });
      out(v.json ? JSON.stringify(updated, null, 2) : `updated schedule ${updated.id} (next=${updated.nextDueAt ?? "-"})`);
      return 0;
    }

    case "enable": {
      const { p } = parse("schedule enable", rest, {}, 1, 1);
      const updated = editSchedule(ws, p[0] as string, { enabled: true });
      out(`enabled schedule ${updated.id} (next=${updated.nextDueAt ?? "-"})`);
      return 0;
    }

    case "disable": {
      const { p } = parse("schedule disable", rest, {}, 1, 1);
      const updated = editSchedule(ws, p[0] as string, { enabled: false });
      out(`disabled schedule ${updated.id}`);
      return 0;
    }

    case "delete": {
      const { p } = parse("schedule delete", rest, {}, 1, 1);
      const id = p[0] as string;
      const removed = deleteSchedule(ws, id);
      if (!removed) throw new FactoryError(`no schedule with id ${JSON.stringify(id)}`);
      out(`deleted schedule ${id}`);
      return 0;
    }

    case "run-now": {
      const { v, p } = parse("schedule run-now", rest, { json: { type: "boolean" } }, 1, 1);
      const id = p[0] as string;
      const { schedule, result } = await runScheduleNow(ws, id, runnerOpts);
      if (v.json) {
        out(JSON.stringify({ schedule, result }, null, 2));
      } else if (result.status === "ok") {
        out(`ran schedule ${id}: ok${result.detail ? ` (${result.detail})` : ""}`);
      } else {
        out(`ran schedule ${id}: ${result.status}${result.error ? ` (${result.error})` : ""}`);
      }
      return result.status === "ok" ? 0 : 1;
    }

    case "tick": {
      const { v } = parse("schedule tick", rest, { json: { type: "boolean" } }, 0, 0);
      const summary = await tickSchedules(ws, {
        ...runnerOpts,
        awaitCommands: runnerOpts?.awaitCommands ?? false,
        awaitDeliveries: runnerOpts?.awaitDeliveries ?? true,
        log: v.json ? () => {} : out,
      });
      if (v.json) out(JSON.stringify(summary));
      return summary.errors > 0 ? 1 : 0;
    }

    default:
      throw new FactoryError(`schedule: unknown subcommand ${JSON.stringify(verb)}`, 2);
  }
}
