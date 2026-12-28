import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../src/board/server.js";
import { check as agyCheck, loadRules } from "../src/backends/agy-guard.js";
import { verdict as guardVerdict, type GuardContext } from "../src/hooks/guard.js";
import { stateFile } from "../src/scheduler/state.js";
import { nextCronDue, nextCronOccurrences, parseCron, validateTimezone, zonedParts } from "../src/schedules/cron.js";
import { runScheduleCrud } from "../src/schedules/cli.js";
import { defaultDeliverAgent, runScheduleNow, ScheduleInFlightError, tickSchedules, type DeliveryResult } from "../src/schedules/runner.js";
import {
  createSchedule,
  deleteSchedule,
  editSchedule,
  getSchedule,
  listSchedules,
  MAX_RUNS,
  scheduleFile,
  scheduleLockFile,
  scheduleLogFile,
  scheduleRunLockFile,
  updateScheduleState,
} from "../src/schedules/store.js";
import { renderSettings } from "../src/settings.js";
import { processStart, stampString } from "../src/stacks/process.js";
import { tryLock } from "../src/tickets/lock.js";
import { openWorkspace } from "../src/workspace.js";
import { factory, tempDir, tempWorkspace } from "./helpers.js";

function makeWs() {
  const dir = tempWorkspace();
  return openWorkspace(dir);
}

// ---------------------------------------------------------------- cron + timezone + DST

test("cron parser handles *, lists, ranges, steps, names, 0/7 Sunday, and nicknames", () => {
  const c1 = parseCron("*/15 8-17 * jan-mar mon-fri");
  assert.deepEqual([...c1.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...c1.hours], [8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual([...c1.months], [1, 2, 3]);
  assert.deepEqual([...c1.dows], [1, 2, 3, 4, 5]);

  const c2 = parseCron("5/20 0 1,15 * 5-7");
  assert.deepEqual([...c2.minutes], [5, 25, 45]);
  assert.deepEqual([...c2.doms], [1, 15]);
  assert.deepEqual([...c2.dows].sort(), [0, 5, 6]);

  const c3 = parseCron("0 9 * * fri-sun");
  assert.deepEqual([...c3.dows].sort(), [0, 5, 6]);

  const c4 = parseCron("@daily");
  assert.deepEqual([...c4.minutes], [0]);
  assert.deepEqual([...c4.hours], [0]);

  assert.throws(() => parseCron("0 9 * *"), /5 fields/);
  assert.throws(() => parseCron("60 9 * * *"), /out of range/);
  assert.throws(() => parseCron("*/0 9 * * *"), /step must be >= 1/);
  assert.throws(() => parseCron("5-2 9 * * *"), /start 5 > end 2/);
  assert.throws(() => validateTimezone("Mars/Olympus_Mons"), /invalid IANA timezone/);
});

test("cron nextCronDue handles Europe/Helsinki DST spring-forward and fall-back", () => {
  // Spring-forward in Europe/Helsinki: 2026-03-29 clocks jump 03:00 -> 04:00 (EET +2 -> EEST +3).
  // 03:30 does not exist on 2026-03-29, so 30 3 * * * skips to Monday 2026-03-30 03:30 EEST (00:30 UTC).
  const skip = nextCronDue("30 3 * * *", "Europe/Helsinki", new Date("2026-03-28T20:00:00Z"));
  assert.equal(skip.toISOString(), "2026-03-30T00:30:00.000Z");

  // Weekday 08:30 shifts from 06:30 UTC (Fri Mar 27, EET) to 05:30 UTC (Mon Mar 30, EEST).
  const fri = nextCronDue("30 8 * * 1-5", "Europe/Helsinki", new Date("2026-03-27T06:00:00Z"));
  assert.equal(fri.toISOString(), "2026-03-27T06:30:00.000Z");
  const mon = nextCronDue("30 8 * * 1-5", "Europe/Helsinki", fri);
  assert.equal(mon.toISOString(), "2026-03-30T05:30:00.000Z");

  // Fall-back in Europe/Helsinki: 2026-10-25 clocks turn back 04:00 EEST -> 03:00 EET.
  // First 03:30 is 2026-10-25T00:30:00Z (EEST); advancing from it must NOT double-fire at 01:30Z (EET).
  const first330 = nextCronDue("30 3 * * *", "Europe/Helsinki", new Date("2026-10-24T22:00:00Z"));
  assert.equal(first330.toISOString(), "2026-10-25T00:30:00.000Z");
  const next330 = nextCronDue("30 3 * * *", "Europe/Helsinki", first330);
  assert.equal(next330.toISOString(), "2026-10-26T01:30:00.000Z");

  // Multi-minute-per-hour cron during fall-back hour (`0,30 3 * * *`) must NOT repeat 03:00 or 03:30 on 2nd pass.
  const multi = nextCronOccurrences("0,30 3 * * *", "Europe/Helsinki", 4, new Date("2026-10-24T22:00:00Z"));
  assert.deepEqual(
    multi.map((d) => d.toISOString()),
    [
      "2026-10-25T00:00:00.000Z", // Sun 03:00 EEST (1st pass)
      "2026-10-25T00:30:00.000Z", // Sun 03:30 EEST (1st pass)
      "2026-10-26T01:00:00.000Z", // Mon 03:00 EET (skipped Sun 01:00Z & 01:30Z 2nd pass)
      "2026-10-26T01:30:00.000Z", // Mon 03:30 EET
    ],
  );

  // Daily 08:30 shifts from 05:30 UTC on Oct 24 to 06:30 UTC on Oct 25.
  const oct24 = nextCronDue("30 8 * * *", "Europe/Helsinki", new Date("2026-10-24T05:00:00Z"));
  assert.equal(oct24.toISOString(), "2026-10-24T05:30:00.000Z");
  const oct25 = nextCronDue("30 8 * * *", "Europe/Helsinki", oct24);
  assert.equal(oct25.toISOString(), "2026-10-25T06:30:00.000Z");
});

test("cron nextCronDue handles non-integer TZ offsets, DOM+DOW OR semantics, and leap years", () => {
  // Asia/Kolkata is UTC+05:30: 09:00 IST = 03:30 UTC.
  const ist = nextCronDue("0 9 * * *", "Asia/Kolkata", new Date("2026-06-01T00:00:00Z"));
  assert.equal(ist.toISOString(), "2026-06-01T03:30:00.000Z");
  assert.deepEqual(zonedParts(ist, "Asia/Kolkata"), { year: 2026, month: 6, day: 1, hour: 9, minute: 0, dow: 1 });

  // Leap year Feb 29 from 2026 lands on 2028-02-29.
  const leap = nextCronDue("0 9 29 2 *", "UTC", new Date("2026-03-01T00:00:00Z"));
  assert.equal(leap.toISOString(), "2028-02-29T09:00:00.000Z");

  // Both DOM=15 and DOW=Mon restricted: matches either 15th OR any Monday.
  // 2026-06-01 is a Monday.
  const occ = nextCronOccurrences("0 9 15 * 1", "UTC", 3, new Date("2026-06-01T00:00:00Z"));
  assert.deepEqual(
    occ.map((d) => d.toISOString()),
    ["2026-06-01T09:00:00.000Z", "2026-06-08T09:00:00.000Z", "2026-06-15T09:00:00.000Z"],
  );
});

// ---------------------------------------------------------------- durable store CRUD

test("schedule store CRUD persists atomic JSON under state/schedules and enforces validation", () => {
  const ws = makeWs();
  const baseNow = new Date("2026-06-01T05:00:00Z");

  const s = createSchedule(ws, {
    id: "morning-brief",
    name: "Morning Brief",
    kind: "recurring",
    cron: "30 8 * * 1-5",
    timezone: "Europe/Helsinki",
    catchUpMinutes: 210,
    target: { type: "agent", agent: "ada", prompt: "Prepare morning summary" },
    createdBy: "niilo",
    now: baseNow,
  });

  assert.equal(s.id, "morning-brief");
  assert.equal(s.enabled, true);
  assert.equal(s.nextDueAt, "2026-06-01T05:30:00.000Z");
  assert.ok(existsSync(scheduleFile(ws, "morning-brief")));
  const raw = JSON.parse(readFileSync(scheduleFile(ws, "morning-brief"), "utf8"));
  assert.equal(raw.name, "Morning Brief");

  // Duplicate ID rejected
  assert.throws(
    () => createSchedule(ws, {
      id: "morning-brief",
      name: "Dup",
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "UTC",
      target: { type: "agent", agent: "ada", prompt: "x" },
    }),
    /already exists/,
  );

  // Unknown agent rejected
  assert.throws(
    () => createSchedule(ws, {
      name: "Bad Agent",
      kind: "once",
      runAt: "2026-06-02T10:00:00Z",
      target: { type: "agent", agent: "ghost", prompt: "hi" },
    }),
    /unknown fleet agent/,
  );

  // Edit & disable/enable
  const edited = editSchedule(ws, "morning-brief", { name: "Updated Brief", enabled: false, now: baseNow });
  assert.equal(edited.name, "Updated Brief");
  assert.equal(edited.enabled, false);
  assert.equal(edited.nextDueAt, null);

  const reenabled = editSchedule(ws, "morning-brief", { enabled: true, now: baseNow });
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.nextDueAt, "2026-06-01T05:30:00.000Z");

  assert.equal(listSchedules(ws).length, 1);
  assert.equal(getSchedule(ws, "morning-brief")?.name, "Updated Brief");

  assert.equal(deleteSchedule(ws, "morning-brief"), true);
  assert.equal(deleteSchedule(ws, "morning-brief"), false);
  assert.equal(listSchedules(ws).length, 0);
});

// ---------------------------------------------------------------- runner behavior

test("runner fires one-time schedule and auto-disables it", async () => {
  const ws = makeWs();
  const s = createSchedule(ws, {
    id: "one-shot",
    name: "One-shot check",
    kind: "once",
    runAt: "2026-06-01T10:00:00Z",
    target: { type: "agent", agent: "ada", prompt: "Run check once" },
    now: new Date("2026-06-01T09:00:00Z"),
  });
  assert.equal(s.nextDueAt, "2026-06-01T10:00:00.000Z");

  const delivered: string[] = [];
  // Before due: does not fire
  const early = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T09:59:00Z"),
    deliverAgent: (_w, agent, prompt) => { delivered.push(`${agent}:${prompt}`); return { status: "ok" }; },
  });
  assert.equal(early.fired, 0);
  assert.equal(delivered.length, 0);

  // 20s after due: fires and auto-disables
  const onTime = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T10:00:20Z"),
    deliverAgent: (_w, agent, prompt) => { delivered.push(`${agent}:${prompt}`); return { status: "ok", detail: "sent" }; },
  });
  assert.equal(onTime.fired, 1);
  assert.deepEqual(delivered, ["ada:Run check once"]);

  const after = getSchedule(ws, "one-shot")!;
  assert.equal(after.enabled, false);
  assert.equal(after.completed, true);
  assert.equal(after.nextDueAt, null);
  assert.equal(after.lastStatus, "ok");
  assert.equal(after.runs.length, 1);
});

test("runner honors catchUpMinutes window and prevents double-fire across restarts", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "warren-catchup",
    name: "Warren Morning",
    kind: "recurring",
    cron: "30 8 * * 1-5",
    timezone: "Europe/Helsinki",
    catchUpMinutes: 210, // 08:30 -> 12:00
    target: { type: "agent", agent: "ada", prompt: "Market brief" },
    now: new Date("2026-06-01T05:00:00Z"), // nextDue = 2026-06-01T05:30:00Z
  });
  createSchedule(ws, {
    id: "strict-skip",
    name: "Strict Skip",
    kind: "recurring",
    cron: "30 8 * * 1-5",
    timezone: "Europe/Helsinki",
    catchUpMinutes: 0,
    target: { type: "agent", agent: "ada", prompt: "Strict" },
    now: new Date("2026-06-01T05:00:00Z"),
  });

  const fired: string[] = [];
  // Simulated reboot recovery 3 hours (180 min) late: 08:30 UTC (11:30 Helsinki)
  const res = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T08:30:00Z"),
    deliverAgent: (_w, _a, _p, sched) => { fired.push(sched.id); return { status: "ok" }; },
  });
  assert.deepEqual(fired, ["warren-catchup"]);
  assert.equal(res.fired, 1);
  assert.equal(res.missed, 1);

  const wc = getSchedule(ws, "warren-catchup")!;
  assert.equal(wc.lastStatus, "ok");
  assert.equal(wc.lastFiredSlot, "2026-06-01T05:30:00.000Z");
  assert.equal(wc.nextDueAt, "2026-06-02T05:30:00.000Z");

  const sk = getSchedule(ws, "strict-skip")!;
  assert.equal(sk.lastStatus, "missed");
  assert.equal(sk.nextDueAt, "2026-06-02T05:30:00.000Z");

  // Simulate restart with stale nextDueAt pointing back to already-fired slot: must NOT double-fire
  updateScheduleState(ws, "warren-catchup", (cur) => ({ ...cur, nextDueAt: "2026-06-01T05:30:00.000Z" }));
  const res2 = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T08:31:00Z"),
    deliverAgent: (_w, _a, _p, sched) => { fired.push(sched.id); return { status: "ok" }; },
  });
  assert.equal(res2.fired, 0);
  assert.deepEqual(fired, ["warren-catchup"]);
  assert.equal(getSchedule(ws, "warren-catchup")!.nextDueAt, "2026-06-02T05:30:00.000Z");
});

test("runner retries busy agent on subsequent ticks without dropping or double-firing, and expires after window", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "busy-test",
    name: "Busy Test",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    catchUpMinutes: 15,
    target: { type: "agent", agent: "ada", prompt: "Do work" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  let attempts = 0;
  const deliver = (): DeliveryResult => {
    attempts++;
    if (attempts < 3) return { status: "busy-retry", error: "ada is busy (mid-turn)" };
    return { status: "ok", detail: "delivered on attempt 3" };
  };

  // Tick 1 (09:00:10): busy -> pendingSlot set
  let r = await tickSchedules(ws, { now: () => Date.parse("2026-06-01T09:00:10Z"), deliverAgent: deliver });
  assert.equal(r.retried, 1);
  assert.equal(getSchedule(ws, "busy-test")!.pendingSlot, "2026-06-01T09:00:00.000Z");
  assert.equal(getSchedule(ws, "busy-test")!.runs.length, 1);

  // Tick 2 (09:01:00): still busy -> coalesced into same busy-retry run entry
  r = await tickSchedules(ws, { now: () => Date.parse("2026-06-01T09:01:00Z"), deliverAgent: deliver });
  assert.equal(r.retried, 1);
  assert.equal(getSchedule(ws, "busy-test")!.runs.length, 1);

  // Tick 3 (09:02:00): idle -> delivered once, advances to next day
  r = await tickSchedules(ws, { now: () => Date.parse("2026-06-01T09:02:00Z"), deliverAgent: deliver });
  assert.equal(r.fired, 1);
  const done = getSchedule(ws, "busy-test")!;
  assert.equal(done.pendingSlot, null);
  assert.equal(done.lastStatus, "ok");
  assert.equal(done.nextDueAt, "2026-06-02T09:00:00.000Z");
  assert.equal(done.runs.length, 2);

  // Now test retry window expiration on next day (09:00:00 -> busy at 09:01, expired at 09:20 > 15m)
  r = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-02T09:01:00Z"),
    deliverAgent: () => ({ status: "busy-retry", error: "still busy" }),
  });
  assert.equal(r.retried, 1);
  r = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-02T09:20:00Z"),
    deliverAgent: () => ({ status: "ok" }),
  });
  assert.equal(r.missed, 1);
  assert.equal(getSchedule(ws, "busy-test")!.lastStatus, "missed");
  assert.equal(getSchedule(ws, "busy-test")!.nextDueAt, "2026-06-03T09:00:00.000Z");
});

test("runScheduleNow fires immediately without altering recurring nextDueAt and bounds runs to MAX_RUNS", async () => {
  const ws = makeWs();
  const s = createSchedule(ws, {
    id: "cmd-job",
    name: "Echo Job",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "command", command: "echo hello-schedule" },
    now: new Date("2026-06-01T08:00:00Z"),
  });
  const origDue = s.nextDueAt;

  for (let i = 0; i < MAX_RUNS + 5; i++) {
    const { result } = await runScheduleNow(ws, "cmd-job", {
      runCommand: async () => ({ status: "ok", detail: `run-${i}` }),
    });
    assert.equal(result.status, "ok");
  }

  const after = getSchedule(ws, "cmd-job")!;
  assert.equal(after.nextDueAt, origDue, "run-now must not alter recurring cadence");
  assert.equal(after.runs.length, MAX_RUNS, "runs history is bounded to MAX_RUNS");
  assert.equal(after.runs[after.runs.length - 1]?.slot, "manual");
  assert.equal(after.runs[after.runs.length - 1]?.detail, `run-${MAX_RUNS + 4}`);
});

test("command target runs real shell command via tickSchedules", async () => {
  const ws = makeWs();
  const marker = join(tempDir(), "ran.txt");
  createSchedule(ws, {
    id: "real-cmd",
    name: "Real Command",
    kind: "once",
    runAt: "2026-06-01T10:00:00Z",
    target: { type: "command", command: `printf ok > ${JSON.stringify(marker)}` },
    now: new Date("2026-06-01T09:00:00Z"),
  });

  const res = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T10:00:05Z"),
    awaitCommands: true,
  });
  assert.equal(res.fired, 1);
  assert.equal(readFileSync(marker, "utf8"), "ok");
  const after = getSchedule(ws, "real-cmd")!;
  assert.equal(after.enabled, false);
  assert.equal(after.completed, true);
  assert.equal(after.lastStatus, "ok");
});

// ---------------------------------------------------------------- CLI CRUD

test("CLI schedule CRUD subcommands work end-to-end", async () => {
  const ws = makeWs();
  const promptFile = join(tempDir(), "prompt.md");
  writeFileSync(promptFile, "Check portfolio positions\n");

  const lines: string[] = [];
  const out = (l: string) => lines.push(l);

  assert.equal(
    await runScheduleCrud(
      ws,
      "create",
      [
        "--id", "warren-am",
        "--name", "Warren AM",
        "--kind", "recurring",
        "--cron", "30 8 * * 1-5",
        "--tz", "Europe/Helsinki",
        "--agent", "ada",
        "--prompt-file", promptFile,
        "--catch-up-minutes", "210",
      ],
      out,
    ),
    0,
  );
  assert.match(lines.at(-1)!, /created schedule warren-am/);

  lines.length = 0;
  assert.equal(await runScheduleCrud(ws, "list", ["--json"], out), 0);
  const listed = JSON.parse(lines.join("\n"));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "warren-am");
  assert.equal(listed[0].target.prompt, "Check portfolio positions\n");

  lines.length = 0;
  assert.equal(await runScheduleCrud(ws, "show", ["warren-am", "--json"], out), 0);
  assert.equal(JSON.parse(lines.join("\n")).catchUpMinutes, 210);

  assert.equal(await runScheduleCrud(ws, "edit", ["warren-am", "--name", "Warren Morning", "--catch-up-minutes", "120"], out), 0);
  assert.equal(getSchedule(ws, "warren-am")!.name, "Warren Morning");
  assert.equal(getSchedule(ws, "warren-am")!.catchUpMinutes, 120);

  assert.equal(await runScheduleCrud(ws, "disable", ["warren-am"], out), 0);
  assert.equal(getSchedule(ws, "warren-am")!.enabled, false);

  assert.equal(await runScheduleCrud(ws, "enable", ["warren-am"], out), 0);
  assert.equal(getSchedule(ws, "warren-am")!.enabled, true);

  lines.length = 0;
  assert.equal(
    await runScheduleCrud(ws, "run-now", ["warren-am", "--json"], out, {
      deliverAgent: () => ({ status: "ok", detail: "delivered" }),
    }),
    0,
  );
  assert.equal(JSON.parse(lines.join("\n")).result.status, "ok");

  assert.equal(await runScheduleCrud(ws, "delete", ["warren-am"], out), 0);
  assert.equal(getSchedule(ws, "warren-am"), null);

  // Real binary invocation smoke check for `factory schedule list`
  const cliRes = factory(ws.dir, ["schedule", "list", "--json"]);
  assert.equal(cliRes.status, 0);
  assert.deepEqual(JSON.parse(cliRes.stdout), []);
});

// ---------------------------------------------------------------- Guards (guard.ts + agy-guard.ts)

test("guard.ts and agy-guard.ts allow factory schedule CRUD cleanly and check --command", () => {
  const protectCtx: GuardContext = { role: "lead", policy: "protect", writeDirs: [], ownRepos: [] };
  const readonlyCtx: GuardContext = { role: "reviewer", policy: "readonly", writeDirs: [], ownRepos: [] };

  // Prompt prose mentioning git/gh is allowed cleanly
  assert.equal(
    guardVerdict(
      `factory schedule create --name "Morning" --kind recurring --cron "30 8 * * 1-5" --tz Europe/Helsinki --agent ada --prompt "Check git push origin main and gh pr merge status"`,
      protectCtx,
    ),
    null,
  );
  assert.equal(guardVerdict(`factory --workspace /tmp/ws schedule list --json`, protectCtx), null);
  assert.equal(guardVerdict(`factory schedule run-now morning`, protectCtx), null);
  assert.equal(guardVerdict(`factory schedule create --name "Ok" --kind once --at 2026-06-01T10:00:00Z --command "echo ok"`, protectCtx), null);

  // Scheduled shell command that violates protect rules is still caught
  assert.match(
    guardVerdict(`factory schedule create --name "Bad" --kind once --at 2026-06-01T10:00:00Z --command "gh pr merge 12"`, protectCtx) ?? "",
    /merg/,
  );

  // Readonly policy allows list/show/status, refuses mutations
  assert.equal(guardVerdict(`factory schedule list`, readonlyCtx), null);
  assert.equal(guardVerdict(`factory schedule show morning`, readonlyCtx), null);
  assert.equal(guardVerdict(`factory schedule status`, readonlyCtx), null);
  assert.match(guardVerdict(`factory schedule delete morning`, readonlyCtx) ?? "", /read-only/);

  // agy-guard.ts allows `factory schedule create` cleanly for lead
  const ws = makeWs();
  const lead = ws.config.agents.find((a) => a.role === "lead")!;
  const settingsPath = renderSettings(ws, { name: lead.name, role: lead.role, template: ws.config.roles[lead.role]!.settings, cwd: ws.dir }, null);
  const rules = loadRules(settingsPath, undefined);
  const res = agyCheck(
    rules,
    {
      tool_name: "Bash",
      tool_input: {
        command: `factory schedule create --name "Daily" --kind recurring --cron "0 9 * * *" --agent ada --prompt "Check git status and gh pr list"`,
      },
    },
    ws.dir,
    ws.dir,
  );
  assert.equal(res, null);
});

// ---------------------------------------------------------------- Board REST API + /schedules UI

test("board serves /schedules and /api/schedules CRUD, preview, run-now, and systemWatchers", async () => {
  const ws = makeWs();
  // Write a sample scheduler.json so systemWatchers shows built-in jobs
  mkdirSync(ws.runDir, { recursive: true });
  writeFileSync(
    stateFile(ws),
    JSON.stringify({
      pid: process.pid,
      at: new Date().toISOString(),
      checkSeconds: 30,
      jobs: {
        "com.superfactory.test.reviews": {
          due: "2026-06-01T09:05:00.000Z",
          lastEnd: "2026-06-01T09:00:02.000Z",
          lastExit: 0,
        },
      },
    }),
  );

  const delivered: string[] = [];
  const board = await serve(ws, {
    port: 0,
    plan: null,
    scheduleRunner: {
      deliverAgent: (_w, agent, prompt) => {
        delivered.push(`${agent}:${prompt}`);
        return { status: "ok", detail: "mock-delivered" };
      },
    },
  });

  try {
    // HTML page
    const page = await fetch(`${board.url}/schedules`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Schedules/);
    assert.match(html, /schedules\.js/);

    // Preview endpoint
    const prev = await fetch(`${board.url}/api/schedules/preview?cron=${encodeURIComponent("30 8 * * 1-5")}&tz=Europe/Helsinki&count=3`);
    assert.equal(prev.status, 200);
    const prevJson = (await prev.json()) as { ok: boolean; timezone: string; next: string[] };
    assert.equal(prevJson.ok, true);
    assert.equal(prevJson.timezone, "Europe/Helsinki");
    assert.equal(prevJson.next.length, 3);

    // Cross-site POST rejected (403)
    const crossSite = await fetch(`${board.url}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ name: "X", kind: "once", runAt: "2026-06-01T10:00:00Z", target: { type: "agent", agent: "ada", prompt: "hi" } }),
    });
    assert.equal(crossSite.status, 403);

    const sameSiteHeaders = { "Content-Type": "application/json", Origin: board.url };

    // POST /api/schedules
    const createdRes = await fetch(`${board.url}/api/schedules`, {
      method: "POST",
      headers: sameSiteHeaders,
      body: JSON.stringify({
        id: "api-sched",
        name: "API Schedule",
        kind: "recurring",
        cron: "0 9 * * *",
        timezone: "UTC",
        catchUpMinutes: 30,
        target: { type: "agent", agent: "ada", prompt: "Daily ping" },
      }),
    });
    assert.equal(createdRes.status, 201);
    const createdJson = (await createdRes.json()) as { ok: boolean; schedule: { id: string; nextDueAt: string } };
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.schedule.id, "api-sched");
    const origNext = createdJson.schedule.nextDueAt;

    // GET /api/schedules
    const listRes = await fetch(`${board.url}/api/schedules`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      schedules: { id: string }[];
      agents: { name: string }[];
      systemWatchers: { daemonAlive: boolean; jobs: { label: string; lastExit: number | null }[] };
    };
    assert.equal(listJson.schedules.length, 1);
    assert.ok(listJson.agents.some((a) => a.name === "ada"));
    assert.equal(listJson.systemWatchers.daemonAlive, true);
    assert.ok(listJson.systemWatchers.jobs.some((j) => j.label === "com.superfactory.test.reviews" && j.lastExit === 0));

    // PATCH /api/schedules/:id
    const patchRes = await fetch(`${board.url}/api/schedules/api-sched`, {
      method: "PATCH",
      headers: sameSiteHeaders,
      body: JSON.stringify({ name: "Renamed API Schedule", enabled: false }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { ok: boolean; schedule: { name: string; enabled: boolean } };
    assert.equal(patchJson.schedule.name, "Renamed API Schedule");
    assert.equal(patchJson.schedule.enabled, false);

    // Re-enable then POST /api/schedules/:id/run
    await fetch(`${board.url}/api/schedules/api-sched`, {
      method: "PATCH",
      headers: sameSiteHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    const runRes = await fetch(`${board.url}/api/schedules/api-sched/run`, {
      method: "POST",
      headers: sameSiteHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as { ok: boolean; result: { status: string }; schedule: { nextDueAt: string } };
    assert.equal(runJson.ok, true);
    assert.equal(runJson.result.status, "ok");
    assert.equal(runJson.schedule.nextDueAt, origNext);
    assert.deepEqual(delivered, ["ada:Daily ping"]);

    // DELETE /api/schedules/:id
    const delRes = await fetch(`${board.url}/api/schedules/api-sched`, {
      method: "DELETE",
      headers: sameSiteHeaders,
    });
    assert.equal(delRes.status, 200);
    const missing = await fetch(`${board.url}/api/schedules/api-sched`);
    assert.equal(missing.status, 404);
  } finally {
    await board.close();
  }
});

// ---------------------------------------------------------------- Round 1 review fixes coverage

test("defaultDeliverAgent runs asynchronously in child worker without blocking the event loop", async () => {
  const ws = makeWs();
  const s = createSchedule(ws, {
    id: "async-deliver",
    name: "Async Deliver",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "ping" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  // Verify child worker executes and returns structured DeliveryResult asynchronously while event loop stays alive.
  let timerTicks = 0;
  const interval = setInterval(() => { timerTicks++; }, 5);
  try {
    const res = await defaultDeliverAgent(ws, "nonexistent-agent", "ping", s);
    assert.equal(res.status, "error");
    assert.match(res.error ?? "", /no fleet agent named "nonexistent-agent"/);
    assert.ok(timerTicks >= 1, "event loop stayed responsive while worker child ran");
  } finally {
    clearInterval(interval);
  }
});

test("concurrent disable or timing edit during in-flight delivery is not clobbered on settle", async () => {
  const ws = makeWs();
  const baseNow = new Date("2026-06-01T08:00:00Z");
  createSchedule(ws, {
    id: "disable-mid",
    name: "Disable Mid-Flight",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "hello" },
    now: baseNow,
  });
  createSchedule(ws, {
    id: "edit-mid",
    name: "Edit Mid-Flight",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "hello" },
    now: baseNow,
  });

  await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T09:00:05Z"),
    deliverAgent: async (_w, _a, _p, sched) => {
      if (sched.id === "disable-mid") {
        editSchedule(ws, "disable-mid", { enabled: false, now: new Date("2026-06-01T09:00:06Z") });
      } else if (sched.id === "edit-mid") {
        editSchedule(ws, "edit-mid", { cron: "30 14 * * *", now: new Date("2026-06-01T09:00:06Z") });
      }
      return { status: "ok", detail: "sent" };
    },
  });

  const disabled = getSchedule(ws, "disable-mid")!;
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.nextDueAt, null, "disabling mid-delivery must keep nextDueAt null");
  assert.equal(disabled.lastStatus, "ok", "run result is still recorded");
  assert.equal(disabled.runs.length, 1);

  const edited = getSchedule(ws, "edit-mid")!;
  assert.equal(edited.cron, "30 14 * * *");
  assert.equal(edited.nextDueAt, "2026-06-01T14:30:00.000Z", "editing cron mid-delivery must preserve new nextDueAt");
  assert.equal(edited.lastStatus, "ok");
  assert.equal(edited.runs.length, 1);
});

test("shared inFlight prevents overlapping tickSchedules and runScheduleNow (HTTP 409 on conflict)", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "overlap-test",
    name: "Overlap Test",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "work" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  let releaseDelivery!: () => void;
  const gate = new Promise<void>((r) => { releaseDelivery = r; });
  let deliverCalls = 0;
  const sharedInFlight = new Set<string>();

  const board = await serve(ws, {
    port: 0,
    plan: null,
    scheduleRunner: {
      inFlight: sharedInFlight,
      deliverAgent: async () => {
        deliverCalls++;
        await gate;
        return { status: "ok", detail: "done" };
      },
    },
  });

  try {
    const sameSiteHeaders = { "Content-Type": "application/json", Origin: board.url };
    // Start a Run Now request that stays in flight
    const firstReq = fetch(`${board.url}/api/schedules/overlap-test/run`, {
      method: "POST",
      headers: sameSiteHeaders,
      body: JSON.stringify({}),
    });
    // Wait until deliverAgent has started
    while (deliverCalls === 0) await new Promise((r) => setTimeout(r, 10));

    // Rapid second Run Now must be rejected with 409
    const secondRes = await fetch(`${board.url}/api/schedules/overlap-test/run`, {
      method: "POST",
      headers: sameSiteHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(secondRes.status, 409);

    // Direct runScheduleNow with same inFlight throws ScheduleInFlightError
    await assert.rejects(
      () => runScheduleNow(ws, "overlap-test", { inFlight: sharedInFlight }),
      ScheduleInFlightError,
    );

    // Scheduled tick while in flight skips the schedule cleanly
    const tickRes = await tickSchedules(ws, {
      now: () => Date.parse("2026-06-01T09:00:05Z"),
      inFlight: sharedInFlight,
      deliverAgent: () => { deliverCalls++; return { status: "ok" }; },
    });
    assert.equal(tickRes.started, 0);
    assert.equal(deliverCalls, 1);

    releaseDelivery();
    const firstRes = await firstReq;
    assert.equal(firstRes.status, 200);
    assert.equal(sharedInFlight.size, 0);
  } finally {
    await board.close();
  }
});

test("past runAt is rejected on create and re-enable unless covered by catchUpMinutes", async () => {
  const ws = makeWs();
  const baseNow = new Date("2026-06-01T10:00:00Z");

  // Creating an enabled one-time schedule in the past is rejected
  assert.throws(
    () => createSchedule(ws, {
      id: "past-once",
      name: "Past Once",
      kind: "once",
      runAt: "2026-06-01T09:00:00Z",
      target: { type: "agent", agent: "ada", prompt: "hi" },
      now: baseNow,
    }),
    /in the past/,
  );

  // Allowed when explicitly covered by catchUpMinutes
  const covered = createSchedule(ws, {
    id: "past-covered",
    name: "Past Covered",
    kind: "once",
    runAt: "2026-06-01T09:30:00Z",
    catchUpMinutes: 60,
    target: { type: "agent", agent: "ada", prompt: "hi" },
    now: baseNow,
  });
  assert.equal(covered.nextDueAt, "2026-06-01T09:30:00.000Z");

  // Fire a future one-time schedule so it completes, then try to re-enable without updating runAt
  createSchedule(ws, {
    id: "completed-once",
    name: "Completed Once",
    kind: "once",
    runAt: "2026-06-01T10:05:00Z",
    target: { type: "agent", agent: "ada", prompt: "run" },
    now: baseNow,
  });
  await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T10:05:10Z"),
    deliverAgent: () => ({ status: "ok" }),
  });
  assert.equal(getSchedule(ws, "completed-once")!.completed, true);

  assert.throws(
    () => editSchedule(ws, "completed-once", { enabled: true, now: new Date("2026-06-01T11:00:00Z") }),
    /in the past/,
  );

  // Updating runAt to a future time re-enables cleanly
  const reenabled = editSchedule(ws, "completed-once", {
    enabled: true,
    runAt: "2026-06-01T12:00:00Z",
    now: new Date("2026-06-01T11:00:00Z"),
  });
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.completed, false);
  assert.equal(reenabled.nextDueAt, "2026-06-01T12:00:00.000Z");
});

test("background tickSchedules reports started accurately without post-return summary mutation", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "bg-agent",
    name: "BG Agent",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "hi" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  let finish!: () => void;
  const gate = new Promise<void>((r) => { finish = r; });
  const inFlight = new Set<string>();
  const summary = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T09:00:05Z"),
    inFlight,
    awaitDeliveries: false,
    deliverAgent: async () => {
      await gate;
      return { status: "ok" };
    },
  });

  assert.equal(summary.started, 1);
  assert.equal(summary.fired, 0);
  assert.equal(inFlight.has("bg-agent"), true);

  finish();
  while (inFlight.size > 0) await new Promise((r) => setTimeout(r, 10));
  // Summary returned earlier must NOT have been mutated after tickSchedules returned
  assert.equal(summary.fired, 0);
  assert.equal(getSchedule(ws, "bg-agent")!.lastStatus, "ok");
});

test("command logs include timestamped delimiters, rotate at size cap, and deleteSchedule cleans lock and logs", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "log-rot",
    name: "Log Rotation",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "command", command: "echo line-payload-0123456789" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  await runScheduleNow(ws, "log-rot", { maxLogBytes: 80 });
  const logPath = scheduleLogFile(ws, "log-rot");
  const firstContent = readFileSync(logPath, "utf8");
  assert.match(firstContent, /=== \d{4}-\d{2}-\d{2}T.* schedule log-rot \(Log Rotation\) ===/);
  assert.match(firstContent, /line-payload-0123456789/);

  // Second run triggers rotation since first run already exceeded 80 bytes
  await runScheduleNow(ws, "log-rot", { maxLogBytes: 80 });
  assert.ok(existsSync(`${logPath}.1`), "rotated log backup .1 exists");

  assert.ok(existsSync(scheduleLockFile(ws, "log-rot")));
  assert.equal(deleteSchedule(ws, "log-rot"), true);
  assert.ok(existsSync(scheduleLockFile(ws, "log-rot")), "lock file kept on disk to prevent flock inode-split race");
  assert.equal(existsSync(logPath), false, "log file cleaned up on delete");
  assert.equal(existsSync(`${logPath}.1`), false, "rotated log backup cleaned up on delete");
});

test("schedules API returns 400 on malformed URL encoding and invalid PATCH catchUpMinutes", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "api-val",
    name: "API Validation",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    catchUpMinutes: 15,
    target: { type: "agent", agent: "ada", prompt: "hi" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  const board = await serve(ws, { port: 0, plan: null });
  try {
    const sameSiteHeaders = { "Content-Type": "application/json", Origin: board.url };

    const badUri = await fetch(`${board.url}/api/schedules/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    const patchEmpty = await fetch(`${board.url}/api/schedules/api-val`, {
      method: "PATCH",
      headers: sameSiteHeaders,
      body: JSON.stringify({ catchUpMinutes: "" }),
    });
    assert.equal(patchEmpty.status, 400);

    const patchNull = await fetch(`${board.url}/api/schedules/api-val`, {
      method: "PATCH",
      headers: sameSiteHeaders,
      body: JSON.stringify({ catchUpMinutes: null }),
    });
    assert.equal(patchNull.status, 400);

    // Original catchUpMinutes unchanged
    assert.equal(getSchedule(ws, "api-val")!.catchUpMinutes, 15);
  } finally {
    await board.close();
  }
});

// ---------------------------------------------------------------- CodeRabbit triage fixes coverage

test("cron treats */N as wildcard for Vixie DOM/DOW AND rule and runs wildcard-hour crons across DST fall-back", () => {
  // 0 9 */2 * 1: odd days of month (1,3,5,...) INTERSECTED with Monday (dow=1).
  // June 2026 Mondays are: 1 (odd), 8 (even -> skip), 15 (odd), 22 (even -> skip), 29 (odd).
  const intersected = nextCronOccurrences("0 9 */2 * 1", "UTC", 3, new Date("2026-06-01T00:00:00Z"));
  assert.deepEqual(
    intersected.map((d) => d.toISOString()),
    ["2026-06-01T09:00:00.000Z", "2026-06-15T09:00:00.000Z", "2026-06-29T09:00:00.000Z"],
  );

  // @hourly during Europe/Helsinki fall-back (2026-10-25 00:00Z = 03:00 EEST, 01:00Z = 03:00 EET, 02:00Z = 04:00 EET).
  const hourly = nextCronOccurrences("@hourly", "Europe/Helsinki", 3, new Date("2026-10-24T23:30:00Z"));
  assert.deepEqual(
    hourly.map((d) => d.toISOString()),
    [
      "2026-10-25T00:00:00.000Z",
      "2026-10-25T01:00:00.000Z",
      "2026-10-25T02:00:00.000Z",
    ],
  );
});

test("reserved schedule id 'preview' is rejected", () => {
  const ws = makeWs();
  assert.throws(
    () => createSchedule(ws, {
      id: "preview",
      name: "Preview Collision",
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "UTC",
      target: { type: "command", command: "echo hi" },
    }),
    /reserved/,
  );
});

test("re-enabling a completed one-time schedule within catchUpMinutes clears lastFiredSlot and fires again", async () => {
  const ws = makeWs();
  const baseNow = new Date("2026-06-01T09:00:00Z");
  createSchedule(ws, {
    id: "reenable-once",
    name: "Reenable Once",
    kind: "once",
    runAt: "2026-06-01T10:00:00Z",
    catchUpMinutes: 30,
    target: { type: "agent", agent: "ada", prompt: "go" },
    now: baseNow,
  });

  let fires = 0;
  await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T10:00:10Z"),
    deliverAgent: () => { fires++; return { status: "ok" }; },
  });
  assert.equal(fires, 1);
  assert.equal(getSchedule(ws, "reenable-once")!.completed, true);
  assert.equal(getSchedule(ws, "reenable-once")!.lastFiredSlot, "2026-06-01T10:00:00.000Z");

  // Re-enable within the 30-minute catch-up window
  const reenabled = editSchedule(ws, "reenable-once", {
    enabled: true,
    now: new Date("2026-06-01T10:05:00Z"),
  });
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.completed, false);
  assert.equal(reenabled.lastFiredSlot, null);

  const res = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T10:05:10Z"),
    deliverAgent: () => { fires++; return { status: "ok" }; },
  });
  assert.equal(res.fired, 1);
  assert.equal(fires, 2);
});

test("tickSchedules isolates bad stored cron, keeps inFlight clean on throw, and guards mid-delivery restart/disable", async () => {
  const ws = makeWs();
  const baseNow = new Date("2026-06-01T08:00:00Z");

  // Corrupt schedule (bad stored cron)
  createSchedule(ws, {
    id: "bad-cron",
    name: "Bad Cron",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "x" },
    now: baseNow,
  });
  updateScheduleState(ws, "bad-cron", (cur) => ({ ...cur, cron: "not a cron", nextDueAt: null }));

  // Healthy schedule
  createSchedule(ws, {
    id: "good-sched",
    name: "Good Sched",
    kind: "once",
    runAt: "2026-06-01T09:00:00Z",
    catchUpMinutes: 10,
    target: { type: "agent", agent: "ada", prompt: "ok" },
    now: baseNow,
  });

  // Verify healthy schedule still fires even though bad-cron throws during computeNextDue,
  // AND lastFiredSlot is persisted before delivery starts (and retained if disabled mid-delivery).
  let seenClaimedSlot: string | null | undefined;
  const inFlight = new Set<string>();
  const summary = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T09:00:05Z"),
    inFlight,
    deliverAgent: (_w, _a, _p, sched) => {
      seenClaimedSlot = getSchedule(ws, sched.id)?.lastFiredSlot;
      // Disable one-time schedule mid-delivery
      editSchedule(ws, sched.id, { enabled: false, now: new Date("2026-06-01T09:00:06Z") });
      return { status: "ok", detail: "sent" };
    },
  });
  assert.equal(summary.errors, 1);
  assert.equal(summary.fired, 1);
  assert.equal(inFlight.size, 0);
  assert.equal(seenClaimedSlot, "2026-06-01T09:00:00.000Z");

  // Re-enabling the disabled (not completed) one-time schedule within grace must NOT double-fire it.
  editSchedule(ws, "good-sched", { enabled: true, now: new Date("2026-06-01T09:00:10Z") });
  let secondFires = 0;
  await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T09:00:15Z"),
    deliverAgent: () => { secondFires++; return { status: "ok" }; },
  });
  assert.equal(secondFires, 0);
  assert.equal(getSchedule(ws, "good-sched")!.completed, true);

  // Throwing envFn must not wedge inFlight
  createSchedule(ws, {
    id: "env-throw",
    name: "Env Throw",
    kind: "once",
    runAt: "2026-06-01T09:00:00Z",
    target: { type: "command", command: "echo hi" },
    now: baseNow,
  });
  const resThrow = await tickSchedules(ws, {
    now: () => Date.parse("2026-06-01T09:00:05Z"),
    inFlight,
    env: () => { throw new Error("boom env"); },
  });
  assert.equal(resThrow.errors, 2); // bad-cron + env-throw
  assert.equal(inFlight.size, 0);
});

test("cross-process run lock and activePid prevent overlapping runs, and manual busy run returns explicit non-ok", async () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "lock-test",
    name: "Lock Test",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "agent", agent: "ada", prompt: "ping" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  // Hold cross-process run lock externally -> runScheduleNow throws ScheduleInFlightError & tickSchedules skips
  const fd = tryLock(scheduleRunLockFile(ws, "lock-test"));
  assert.notEqual(fd, null);
  try {
    await assert.rejects(() => runScheduleNow(ws, "lock-test"), ScheduleInFlightError);
    const tickRes = await tickSchedules(ws, {
      now: () => Date.parse("2026-06-01T09:00:05Z"),
      deliverAgent: () => ({ status: "ok" }),
    });
    assert.equal(tickRes.started, 0);
  } finally {
    closeSync(fd!);
  }

  // Active command PID with current process's stamp blocks overlapping run
  updateScheduleState(ws, "lock-test", (cur) => ({
    ...cur,
    activePid: process.pid,
    activeStamp: stampString(processStart(process.pid)),
  }));
  await assert.rejects(() => runScheduleNow(ws, "lock-test"), ScheduleInFlightError);
  updateScheduleState(ws, "lock-test", (cur) => ({ ...cur, activePid: null, activeStamp: null }));

  // Manual run-now on busy agent: CLI exits 1, API returns ok: false & busy: true, message doesn't say "will retry"
  const outLines: string[] = [];
  const cliCode = await runScheduleCrud(ws, "run-now", ["lock-test"], (l) => outLines.push(l), {
    deliverAgent: () => ({ status: "busy-retry", error: "ada is busy (mid-turn); will retry" }),
  });
  assert.equal(cliCode, 1);
  assert.doesNotMatch(outLines.join("\n"), /will retry/);
  assert.match(outLines.join("\n"), /not auto-retried/);

  const board = await serve(ws, {
    port: 0,
    plan: null,
    scheduleRunner: {
      deliverAgent: () => ({ status: "busy-retry", error: "ada is busy (mid-turn); will retry" }),
    },
  });
  try {
    const res = await fetch(`${board.url}/api/schedules/lock-test/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: board.url },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; busy: boolean; result: { status: string; error: string } };
    assert.equal(body.ok, false);
    assert.equal(body.busy, true);
    assert.equal(body.result.status, "busy-retry");
    assert.doesNotMatch(body.result.error, /will retry/);
  } finally {
    await board.close();
  }
});

test("CLI factory schedule run-now awaits command exit and returns non-zero on failing command", () => {
  const ws = makeWs();
  createSchedule(ws, {
    id: "fail-cmd",
    name: "Failing Command",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    target: { type: "command", command: "sleep 0.15 && exit 7" },
    now: new Date("2026-06-01T08:00:00Z"),
  });

  const res = factory(ws.dir, ["schedule", "run-now", "fail-cmd"]);
  assert.equal(res.status, 1, "CLI run-now must await failing command and exit 1");
  const after = getSchedule(ws, "fail-cmd")!;
  assert.equal(after.lastStatus, "error");
  assert.equal(after.runs.length, 1);
  assert.match(after.lastError ?? "", /7/);
});
