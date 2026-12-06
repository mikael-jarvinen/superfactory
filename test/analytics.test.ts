import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { claudeBackend } from "../src/backends/claude.js";
import { quantile, refreshHosts, report, stat, TranscriptUsage, weekOf } from "../src/board/analytics.js";
import { parseReply, type RemoteQuery, type Runner, sshRunner } from "../src/board/remote-transcripts.js";
import { serve } from "../src/board/server.js";
import { appendEvent, saveRec } from "../src/state.js";
import { openWorkspace, type Workspace } from "../src/workspace.js";
import { worktreePath } from "../src/worktree.js";
import { GROUPED, tempDir, tempWorkspace } from "./helpers.js";

// A fresh workspace with a lead (ada), builders (bea, cal), a reviewer (rae) and two assistants
// (otto, nap), whose history is written with known times, and transcripts under the test's own
// claude config dir.
const NOW = Date.parse("2026-11-11T09:00:00Z");
const H = 3600;

function ev(ws: Workspace, t: string, ticket: string, from: string | null, to: string, agent: string | null) {
  appendEvent(ws, { t, ticket, from, to, agent, evidence: null, note: null, pr: null });
}

function rec(ws: Workspace, ticket: string, state: string, agent: string | null, since: string) {
  saveRec(ws, {
    ticket, state: state as never, stack: null, agent, jira: null, worktree: null, pr: null, asked_you: null,
    since, created: since, blocked_from: null, title: `${ticket} title`,
  });
}

const call = (t: string, id: string, u: Record<string, number>) =>
  JSON.stringify({ type: "assistant", timestamp: t, requestId: `req_${id}`, message: { id, role: "assistant", content: [{ type: "text", text: "x" }], usage: u } });

function transcript(cwd: string, file: string, name: string | null, lines: string[]) {
  const dir = claudeBackend.projectDir(cwd);
  mkdirSync(dir, { recursive: true });
  const head = name ? [JSON.stringify({ type: "agent-name", agentName: name, sessionId: "s" })] : [];
  writeFileSync(join(dir, file), [...head, ...lines].join("\n") + "\n");
}

function workspace(): Workspace {
  const dir = tempWorkspace(GROUPED);
  const ws = openWorkspace(dir);
  // LOCAL-a: otto's, through review and a fix, waiting on the human across a week boundary.
  ev(ws, "2026-11-02T10:00:00Z", "LOCAL-a", null, "building", "otto");
  ev(ws, "2026-11-02T12:00:00Z", "LOCAL-a", "building", "pr-open", "otto");
  ev(ws, "2026-11-02T13:00:00Z", "LOCAL-a", "pr-open", "agent-review", "otto");
  ev(ws, "2026-11-02T14:00:00Z", "LOCAL-a", "agent-review", "fixing", "otto");
  ev(ws, "2026-11-02T15:00:00Z", "LOCAL-a", "fixing", "agent-review", "otto");
  ev(ws, "2026-11-08T12:00:00Z", "LOCAL-a", "agent-review", "gate", "otto");
  ev(ws, "2026-11-10T09:00:00Z", "LOCAL-a", "gate", "your-review", "otto");
  rec(ws, "LOCAL-a", "your-review", "otto", "2026-11-10T09:00:00+00:00");
  // LOCAL-b: also otto's, queued all along, so not a working state.
  ev(ws, "2026-11-02T09:00:00Z", "LOCAL-b", null, "queued", "otto");
  rec(ws, "LOCAL-b", "queued", "otto", "2026-11-02T09:00:00+00:00");
  // WEB-1: bea built it in its worktree and it is done.
  ev(ws, "2026-11-03T00:00:00Z", "WEB-1", null, "building", "bea");
  ev(ws, "2026-11-03T06:00:00Z", "WEB-1", "building", "done", "bea");
  rec(ws, "WEB-1", "done", "bea", "2026-11-03T06:00:00+00:00");
  // LOCAL-gone: its record was removed, so it no longer counts up to now.
  ev(ws, "2026-11-04T00:00:00Z", "LOCAL-gone", null, "queued", null);
  writeFileSync(ws.events, readFileSync(ws.events, "utf8") + '{"torn": \n');

  const otto = join(dir, "assistants");
  const big = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 };
  transcript(otto, "s1.jsonl", "otto", [
    call("2026-11-01T12:00:00Z", "m0", { output_tokens: 7000 }), // before the first change: not counted
    call("2026-11-02T09:30:00Z", "m00", { output_tokens: 7 }), // LOCAL-b, otto's only item yet, is queued
    call("2026-11-02T11:00:00Z", "m1", big),
    call("2026-11-02T11:00:01Z", "m1", { ...big, output_tokens: 12 }), // the same call's last content block, its full output
    call("2026-11-02T13:30:00Z", "m2", { output_tokens: 3 }),
    call("2026-11-02T14:30:00Z", "m3", { output_tokens: 20 }),
    call("2026-11-10T12:00:00Z", "m6", { output_tokens: 11 }), // LOCAL-a with the human
  ]);
  mkdirSync(join(claudeBackend.projectDir(otto), "s1", "subagents"), { recursive: true });
  writeFileSync(join(claudeBackend.projectDir(otto), "s1", "subagents", "agent-x.jsonl"), call("2026-11-02T14:45:00Z", "m4", { output_tokens: 5 }) + "\n");
  // nap shares the cwd and is never an item's agent; a session with no name is nobody's.
  transcript(otto, "s2.jsonl", "nap", [call("2026-11-02T11:00:00Z", "n1", { output_tokens: 9 })]);
  transcript(otto, "s3.jsonl", null, [call("2026-11-02T11:00:00Z", "q1", { output_tokens: 1000 })]);
  transcript(otto, "s4.jsonl", "otto-probe", [call("2026-11-02T11:00:00Z", "p1", { output_tokens: 1000 })]);
  // last written before the first change, so never read
  transcript(otto, "s5.jsonl", "otto", [call("2026-11-02T11:00:00Z", "o1", { output_tokens: 1000 })]);
  utimesSync(join(claudeBackend.projectDir(otto), "s5.jsonl"), new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
  // the lead counts, with no item, whatever it was doing
  transcript(join(dir, "lead"), "l1.jsonl", "ada", [call("2026-11-02T11:00:00Z", "a1", { output_tokens: 1000 })]);
  // bea's worktree of WEB-1
  transcript(worktreePath(ws.config.repos.web!.path, "WEB-1"), "b1.jsonl", "bea", [call("2026-11-03T03:00:00Z", "b1", { output_tokens: 40 })]);
  return ws;
}

test("time, entries and tokens per item and state, and per week", () => {
  const ws = workspace();
  const r = report(ws, new TranscriptUsage(), NOW);
  const item = (k: string) => r.items.find((i) => i.ticket === k)!;
  const a = item("LOCAL-a").states;
  assert.equal(a["building"]!.seconds, 2 * H);
  assert.equal(a["pr-open"]!.seconds, H);
  assert.equal(a["agent-review"]!.entries, 2, "entered twice");
  assert.equal(a["agent-review"]!.seconds, H + (5 * 24 + 21) * H);
  assert.equal(a["fixing"]!.seconds, H);
  assert.equal(a["gate"]!.seconds, 45 * H);
  assert.equal(a["your-review"]!.seconds, 24 * H, "the current state counts up to now");
  assert.deepEqual(item("WEB-1").states["done"], { seconds: 0, entries: 1, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } }, "done counts its entry only");
  assert.equal(item("LOCAL-gone").live, false);
  assert.equal(item("LOCAL-gone").states["queued"]!.seconds, 0, "an item off the board stops at its last change");
  assert.equal(item("LOCAL-b").states["queued"]!.seconds, (9 * 24) * H);

  // tokens: one call counted once with its largest counts, and not to an item its agent is free of
  assert.deepEqual(a["building"]!.tokens, { input: 100, output: 12, cache_read: 1000, cache_write: 50 });
  assert.equal(a["agent-review"]!.tokens.output, 3, "an agent's review fixes are its item's");
  assert.equal(a["your-review"]!.tokens.output, 0, "waiting on the human, the agent is free");
  assert.equal(a["fixing"]!.tokens.output, 25, "a subagent's calls are its session's");
  assert.equal(item("LOCAL-b").states["queued"]!.tokens.output, 0, "nor is a queued one");
  assert.equal(item("WEB-1").states["building"]!.tokens.output, 40, "a builder's worktree is its item's");
  assert.deepEqual(Object.keys(r.unattributed).sort(), ["ada", "nap", "otto"], "before the first change, and sessions of no fleet agent, are not counted");
  assert.equal(r.unattributed["otto"]!.output, 7 + 11, "otto's calls while its items were queued or with the human");
  assert.equal(r.unattributed["nap"]!.output, 9);
  assert.equal(r.unattributed["ada"]!.output, 1000, "the lead's, in its own cwd");
  assert.deepEqual(r.left_out, [], "no agent is on a host");
  assert.deepEqual(r.hosts, {});

  // weeks start on Monday, UTC, and a stay counts whole in the week it ended
  assert.equal(new Date(weekOf(Date.parse("2026-11-08T23:59:00Z"))).toISOString().slice(0, 10), "2026-11-02");
  assert.deepEqual(r.weeks.map((w) => w.week), ["2026-11-02", "2026-11-09"]);
  const [w1, w2] = r.weeks;
  assert.equal(w1!.tickets, 2, "LOCAL-a and WEB-1; LOCAL-b's queue is still open");
  assert.equal(w1!.states["gate"], undefined, "the gate stay ended the next week");
  assert.equal(w2!.states["gate"]!.seconds, 45 * H, "whole, though it began the week before");
  assert.deepEqual(w1!.stats["building"]!.seconds, { n: 2, mean: 4 * H, p50: 4 * H, p80: 5.2 * H, p95: 5.8 * H });
  assert.equal(w1!.stats["agent-review"]!.seconds.mean, 142 * H, "a ticket's two stays in a state are added up");
  assert.equal(w1!.stats["agent-review"]!.entries.mean, 2);
  assert.equal(w1!.states["building"]!.tokens.output, 12 + 40);
  // open stays are in no average, and counted in the week holding now
  assert.equal(w1!.states["queued"], undefined);
  assert.deepEqual(w1!.open, {});
  assert.deepEqual(w2!.open, { "queued": { n: 1, longest: 216 * H }, "your-review": { n: 1, longest: 24 * H } });
  assert.equal(w2!.stats["your-review"], undefined);
  assert.deepEqual(r.all.open, w2!.open);
  assert.equal(r.all.tickets, 2, "LOCAL-gone's last state has no end, so it is in no average");
  assert.equal(r.all.stats["gate"]!.seconds.mean, 45 * H);
  assert.equal(r.all.total!.seconds.mean, (2 + 1 + 142 + 1 + 45 + 6) * H / 2);
});

test("a transcript is read on from where it stopped, and a call is still counted once", () => {
  const ws = workspace();
  const usage = new TranscriptUsage();
  report(ws, usage, NOW);
  const f = join(claudeBackend.projectDir(join(ws.dir, "assistants")), "s1.jsonl");
  writeFileSync(f, readFileSync(f, "utf8") + call("2026-11-02T14:31:00Z", "m3", { output_tokens: 20 }) + "\n" +
    call("2026-11-02T14:40:00Z", "m5", { output_tokens: 100 }) + "\n");
  const r = report(ws, usage, NOW);
  assert.equal(r.items.find((i) => i.ticket === "LOCAL-a")!.states["fixing"]!.tokens.output, 125);
});

test("the page and its JSON are served, and the page renders them at phone width", async () => {
  const ws = workspace();
  process.env.CLAUDE_BIN = join(ws.dir, "bin", "claude");
  const b = await serve(ws, { host: "127.0.0.1", port: 0 });
  after(() => b.close());
  const page = await (await fetch(`${b.url}/analytics`)).text();
  assert.match(page, /analytics\.js/);
  const d = await (await fetch(`${b.url}/api/analytics`)).json();
  assert.deepEqual(d.items.map((i: { ticket: string }) => i.ticket).sort(), ["LOCAL-a", "LOCAL-b", "LOCAL-gone", "WEB-1"]);

  const dom = new JSDOM(page.replace(/<script src[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: `${b.url}/analytics`, pretendToBeVisual: true });
  after(() => dom.window.close());
  const w = dom.window;
  let down = false;
  const ticks: (() => Promise<void>)[] = [];
  Object.assign(w, {
    fetch: async (u: string) => (u.startsWith("/api/analytics") && !down ? { ok: true, json: async () => d } : { ok: false, status: 500, json: async () => ({ error: "boom" }) }),
    matchMedia: () => ({ matches: true }), innerWidth: 375,
    setInterval: (fn: () => Promise<void>, ms: number) => (ms === 30000 && ticks.push(fn), 0),
  });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "analytics.js"])
    new vm.Script(readFileSync(new URL(`../src/board/static/${f}`, import.meta.url), "utf8"), { filename: f }).runInContext(ctx);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  const doc = w.document;
  for (const end = Date.now() + 5000; !doc.querySelector(".wk");) {
    if (Date.now() > end) assert.fail("the page never rendered");
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(doc.querySelectorAll('header nav a[href="/analytics"]').length, 1, "one analytics link");
  // all time first: one bar, labelled, of averages per ticket
  assert.equal(doc.querySelectorAll(".wk").length, 1);
  assert.match(doc.querySelector(".wk")!.textContent!, /^All time.*2 tickets/);
  assert.match(doc.getElementById("barsh")!.textContent!, /Average time per ticket, all time/);
  assert.equal(doc.querySelector("tbody tr td.k b")!.textContent, "LOCAL-b", "the most time first: queued an hour before LOCAL-a started");
  (doc.querySelector('[data-metric="tokens"]') as HTMLElement).click();
  assert.equal(doc.querySelector("tbody tr td.k b")!.textContent, "LOCAL-a");
  assert.match(doc.querySelector("tbody tr")!.textContent!, /1\.2k/, "LOCAL-a's tokens: 1162 + 25");
  const f = doc.getElementById("find") as HTMLInputElement;
  f.value = "web-1";
  f.dispatchEvent(new w.Event("input"));
  assert.deepEqual([...doc.querySelectorAll("tbody td.k b")].map((x) => x.textContent), ["WEB-1"]);
  // a refresh leaves the filter as it is, caret and all, and the table where it was scrolled to
  f.value = "local";
  f.setSelectionRange(2, 2);
  f.dispatchEvent(new w.Event("input"));
  (doc.querySelector(".tbl") as HTMLElement).scrollLeft = 120;
  const later = structuredClone(d);
  later.items.find((i: { ticket: string }) => i.ticket === "LOCAL-a").states["your-review"].seconds += 86400;
  const old = doc.querySelector(".tbl");
  (w as unknown as { render: (x: unknown) => void }).render(later);
  assert.notEqual(doc.querySelector(".tbl"), old, "the table was rebuilt");
  assert.equal(doc.getElementById("find"), f, "the same input");
  assert.equal(f.selectionStart, 2);
  assert.equal((doc.querySelector(".tbl") as HTMLElement).scrollLeft, 120);
  // a report that fails leaves the last good one, and says so
  const at = doc.getElementById("at")!.textContent;
  const table = doc.querySelector(".tbl")!.innerHTML;
  down = true;
  assert.equal(ticks.length, 1);
  await ticks[0]!();
  assert.equal(doc.getElementById("at")!.textContent, "not answering: boom", "with the board's error");
  assert.notEqual(at, "not answering: boom");
  assert.equal(doc.querySelector(".tbl")!.innerHTML, table);
  // the page's own stylesheet keeps the item table, the one wide thing, in a box of its own
  const css = readFileSync(new URL("../src/board/static/analytics.css", import.meta.url), "utf8");
  assert.match(css, /\.tbl\{overflow-x:auto/);
});

test("done counts no time, even for an item forced back out of it", () => {
  const ws = openWorkspace(tempWorkspace(GROUPED));
  ev(ws, "2026-11-05T00:00:00Z", "LOCAL-re", null, "building", null);
  ev(ws, "2026-11-05T01:00:00Z", "LOCAL-re", "building", "done", null);
  ev(ws, "2026-11-06T01:00:00Z", "LOCAL-re", "done", "building", null);
  ev(ws, "2026-11-06T02:00:00Z", "LOCAL-re", "building", "done", null);
  rec(ws, "LOCAL-re", "done", null, "2026-11-06T02:00:00+00:00");
  const s = report(ws, new TranscriptUsage(), NOW).items[0]!.states;
  assert.equal(s["done"]!.seconds, 0);
  assert.equal(s["done"]!.entries, 2);
  assert.equal(s["building"]!.seconds, 2 * H);
});

test("the lead's and reviewers' sessions count as theirs with no item, even in an agent's cwd", () => {
  const ws = workspace();
  const shared = join(ws.dir, "assistants");
  transcript(shared, "lead.jsonl", "ada", [call("2026-11-01T12:00:00Z", "x1", { output_tokens: 1 }), call("2026-11-02T11:00:00Z", "x2", { output_tokens: 500 })]);
  transcript(shared, "rev.jsonl", "rae", [call("2026-11-02T11:00:00Z", "x3", { output_tokens: 500 })]);
  transcript(join(ws.dir, "reviewers"), "rev.jsonl", "rae", [call("2026-11-02T12:00:00Z", "x4", { output_tokens: 70 })]);
  const r = report(ws, new TranscriptUsage(), NOW);
  assert.deepEqual(Object.keys(r.unattributed).sort(), ["ada", "nap", "otto", "rae"]);
  assert.equal(r.unattributed["ada"]!.output, 1000 + 500, "its own cwd's and the shared one's, from the first change on");
  assert.equal(r.unattributed["rae"]!.output, 500 + 70, "the reviewers' cwd is read too");
  assert.equal(r.items.find((i) => i.ticket === "LOCAL-a")!.states["building"]!.tokens.output, 12, "never otto's item's");
});

test("the nav link reaches every other page through common.js", () => {
  for (const f of ["board.html", "messages.html", "tickets.html", "wiki.html"]) {
    const html = readFileSync(new URL(`../src/board/static/${f}`, import.meta.url), "utf8");
    assert.match(html, /\/static\/common\.js/, `${f} loads common.js`);
  }
});

test("percentiles: none, one, two and a few values", () => {
  assert.ok(Number.isNaN(quantile([], 0.5)));
  assert.equal(stat([]), null, "no tickets make no figures");
  assert.deepEqual(stat([7]), { n: 1, mean: 7, p50: 7, p80: 7, p95: 7 }, "one ticket is every percentile of itself");
  const two = stat([10, 0])!;
  assert.deepEqual([two.n, two.mean, two.p50], [2, 5, 5], "sorted first; the median of two is their mean");
  assert.ok(Math.abs(two.p80 - 8) < 1e-9 && Math.abs(two.p95 - 9.5) < 1e-9, "between the two, by rank");
  // 1..5: ranks 0..4, so p80 sits at rank 3.2 and p95 at 3.8
  const five = stat([5, 3, 1, 4, 2])!;
  assert.equal(five.mean, 3);
  assert.equal(five.p50, 3);
  assert.ok(Math.abs(five.p80 - 4.2) < 1e-9);
  assert.ok(Math.abs(five.p95 - 4.8) < 1e-9);
  // a long tail moves p95 and the mean, not the median
  const tail = stat([1, 1, 1, 1, 100])!;
  assert.equal(tail.p50, 1);
  assert.ok(tail.mean > 20 && tail.p95 > 80);
});

test("a stay counts whole in the week and month it ended, across a year end too", () => {
  const ws = openWorkspace(tempWorkspace(GROUPED));
  // Friday noon to the next Tuesday noon: over the month's end (Sunday) and the week's (Monday)
  ev(ws, "2026-10-30T12:00:00Z", "LOCAL-x", null, "building", null);
  ev(ws, "2026-11-03T12:00:00Z", "LOCAL-x", "building", "done", null);
  // over a year's end, forced out of done and back, so building twice in the same week and month
  ev(ws, "2026-12-31T20:00:00Z", "LOCAL-y", null, "building", null);
  ev(ws, "2027-01-01T04:00:00Z", "LOCAL-y", "building", "done", null);
  ev(ws, "2027-01-02T00:00:00Z", "LOCAL-y", "done", "building", null);
  ev(ws, "2027-01-02T01:00:00Z", "LOCAL-y", "building", "done", null);
  rec(ws, "LOCAL-x", "done", null, "2026-11-03T12:00:00+00:00");
  rec(ws, "LOCAL-y", "done", null, "2027-01-02T01:00:00+00:00");
  const r = report(ws, new TranscriptUsage(), Date.parse("2027-01-15T00:00:00Z"));
  const wk = (k: string) => r.weeks.find((w) => w.week === k)!;
  const mo = (k: string) => r.months.find((m) => m.month === k)!;
  assert.equal(wk("2026-10-26").stats["building"], undefined, "nothing ended the week it began");
  assert.deepEqual(wk("2026-11-02").stats["building"]!.seconds, { n: 1, mean: 96 * H, p50: 96 * H, p80: 96 * H, p95: 96 * H });
  assert.equal(mo("2026-10").stats["building"], undefined);
  assert.equal(mo("2026-11").states["building"]!.seconds, 96 * H);
  assert.equal(mo("2026-12").tickets, 0, "the year-end stay ended in January");
  assert.equal(mo("2027-01").stats["building"]!.seconds.mean, 9 * H, "8h and 1h, one ticket");
  assert.equal(mo("2027-01").stats["building"]!.entries.mean, 2);
  assert.equal(wk("2026-12-28").stats["building"]!.seconds.n, 1);
  assert.equal(mo("2027-01").stats["done"]!.seconds.mean, 0, "done counts no time");
  assert.equal(mo("2027-01").stats["done"]!.entries.mean, 2);
  // done has a known end, its own time, so it stays counted after the item is taken off the board
  ev(ws, "2027-01-05T00:00:00Z", "LOCAL-gone", null, "building", null);
  ev(ws, "2027-01-05T02:00:00Z", "LOCAL-gone", "building", "done", null);
  const off = report(ws, new TranscriptUsage(), Date.parse("2027-01-15T00:00:00Z"));
  assert.equal(off.items.find((x) => x.ticket === "LOCAL-gone")!.live, false);
  assert.equal(off.months.find((m) => m.month === "2027-01")!.stats["done"]!.entries.n, 2, "LOCAL-y's and LOCAL-gone's");
  assert.equal(off.all.stats["done"]!.entries.n, 3);
  // a past period does not change as time goes on
  const later = report(ws, new TranscriptUsage(), Date.parse("2027-03-01T00:00:00Z"));
  assert.deepEqual(later.months.find((m) => m.month === "2026-11"), mo("2026-11"));
});

test("a period with nothing in it is listed empty, up to the one holding now", () => {
  const ws = openWorkspace(tempWorkspace(GROUPED));
  ev(ws, "2026-11-03T00:00:00Z", "WEB-1", null, "building", null);
  ev(ws, "2026-11-03T06:00:00Z", "WEB-1", "building", "done", null);
  rec(ws, "WEB-1", "done", null, "2026-11-03T06:00:00+00:00");
  const r = report(ws, new TranscriptUsage(), Date.parse("2027-01-06T00:00:00Z"));
  assert.deepEqual(r.weeks.map((w) => w.week), ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04"]);
  const none = { states: {}, tickets: 0, stats: {}, total: null, open: {} };
  for (const w of r.weeks.slice(1)) assert.deepEqual({ ...w, week: undefined }, { ...none, week: undefined });
  assert.deepEqual(r.months.map((m) => m.month), ["2026-11", "2026-12", "2027-01"]);
  assert.deepEqual({ ...r.months[1]!, month: undefined }, { ...none, month: undefined });

  // a fresh workspace, with no history at all, has the current week and month, empty
  const fresh = report(openWorkspace(tempWorkspace(GROUPED)), new TranscriptUsage(), Date.parse("2026-11-17T10:00:00Z"));
  assert.deepEqual(fresh.weeks, [{ week: "2026-11-16", ...none }]);
  assert.deepEqual(fresh.months, [{ month: "2026-11", ...none }]);
  assert.deepEqual(fresh.all, none);
  assert.deepEqual(fresh.items, []);
});

// The page against a report given to it, at phone width.
async function page(d: unknown) {
  const html = readFileSync(new URL("../src/board/static/analytics.html", import.meta.url), "utf8");
  const dom = new JSDOM(html.replace(/<script src[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "http://board.test/analytics", pretendToBeVisual: true });
  after(() => dom.window.close());
  const w = dom.window;
  const state = { down: false, ticks: [] as (() => Promise<void>)[] };
  Object.assign(w, {
    fetch: async (u: string) => (u.startsWith("/api/analytics") && !state.down ? { ok: true, json: async () => d } : { ok: false, status: 500, json: async () => ({}) }),
    matchMedia: () => ({ matches: true }), innerWidth: 375,
    setInterval: (fn: () => Promise<void>, ms: number) => (ms === 30000 && state.ticks.push(fn), 0),
  });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "analytics.js"])
    new vm.Script(readFileSync(new URL(`../src/board/static/${f}`, import.meta.url), "utf8"), { filename: f }).runInContext(ctx);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  for (const end = Date.now() + 5000; !w.document.getElementById("periods")?.children.length;) {
    if (Date.now() > end) assert.fail("the page never rendered");
    await new Promise((r) => setTimeout(r, 20));
  }
  return { w, doc: w.document, state };
}

const rows = (doc: Document) => [...doc.querySelectorAll("#ptable tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent!.trim()));
const click = (doc: Document, sel: string) => (doc.querySelector(sel) as HTMLElement).click();

test("week and month: labelled bars of averages, a tooltip of the spread, and the change from the period before", async () => {
  const d = JSON.parse(JSON.stringify(report(workspace(), new TranscriptUsage(), Date.parse("2026-11-18T09:00:00Z"))));
  const { doc, state } = await page(d);
  assert.equal(doc.getElementById("per")!.hidden, true, "all time first");
  click(doc, '[data-period="week"]');
  assert.equal(doc.getElementById("all")!.hidden, true);
  assert.deepEqual([...doc.querySelectorAll(".wk .d")].map((x) => x.textContent), ["Week of 16 Nov so far", "Week of 9 Nov", "Week of 2 Nov"]);
  assert.deepEqual([...doc.querySelectorAll(".wk .v")].map((x) => x.textContent), ["0 tickets", "1 ticket", "2 tickets"]);
  // a state with only open stays has no segment to tap, so the longest wait is in the text too
  assert.equal(doc.querySelector(".wk .open")!.textContent, "still in: queued 1 (longest 16.0d), your-review 1 (longest 8.0d)");
  // a tap on a segment shows the state's spread in real units, and a second tap hides it; a tap
  // focuses the segment just before its click, and that must not count as the first of two taps
  (doc.querySelector('.wk:nth-child(3) .stk i[data-s="building"]') as HTMLElement).focus();
  click(doc, '.wk:nth-child(3) .stk i[data-s="building"]');
  const tip = doc.getElementById("tip")!;
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent!, /building/);
  assert.match(tip.textContent!, /Week of 2 Nov/);
  assert.match(tip.textContent!, /average4\.0h/);
  assert.match(tip.textContent!, /median4\.0h/);
  assert.match(tip.textContent!, /p805\.2h/);
  assert.match(tip.textContent!, /p955\.8h/);
  assert.match(tip.textContent!, /n2 tickets/);
  click(doc, '.wk:nth-child(3) .stk i[data-s="building"]');
  assert.equal(tip.hidden, true);
  // an open tip follows a refresh, from the new figures, even when the bars look the same
  click(doc, '.wk:nth-child(3) .stk i[data-s="building"]');
  const nov2 = d.weeks.find((w: { week: string }) => w.week === "2026-11-02");
  nov2.stats.building.seconds.p95 = 7 * H;
  await state.ticks[0]!();
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent!, /p957\.0h/);
  click(doc, '.wk:nth-child(3) .stk i[data-s="building"]');
  assert.equal(tip.hidden, true);
  // the table: averages per ticket, newest first, with the change from the week before
  const r = rows(doc);
  assert.deepEqual(r.map((x) => x[0]), ["Week of 16 Novso far", "Week of 9 Nov", "Week of 2 Nov"]);
  const col = (name: string) => [...doc.querySelectorAll("#ptable thead th")].findIndex((th) => th.textContent === name);
  assert.equal(r[2]![col("tickets")], "2", "the oldest has no week before");
  assert.equal(r[1]![col("tickets")], "1↓1");
  assert.equal(r[1]![col("gate")], "45.0h", "no average the week before: nothing to compare with");
  assert.equal(r[1]![col("tickets")], "1↓1", "a count still changes by how much");
  assert.equal(r[2]![col("building")], "4.0h");
  assert.equal(r[1]![col("building")], "\u00b7", "no stay ended in building: no figure, so no made-up drop");
  assert.equal(r[0]![col("your-review")], "·1 still in");
  assert.equal(doc.querySelectorAll("#ptable tbody tr:first-child .dl").length, 0, "the running week shows no change");
  assert.equal(r[0]![col("tickets")], "\u00b7", "its own figures still show, with no arrow");
  // the trend cards are averages per ticket too, and pick the measure
  assert.equal(doc.querySelectorAll(".trend").length, 4);
  assert.match(doc.querySelector(".trend")!.textContent!, /avg per ticket, so far/);
  // the cards compare the last two finished weeks, labelled, not the running one
  const tcs = [...doc.querySelectorAll(".trend .tc")].map((x) => x.textContent!);
  assert.equal(tcs.length, 4);
  assert.match(tcs[0]!, /^Week of 9 Nov vs 2 Nov: \S+ [↑↓=]/);
  const t0 = doc.querySelector(".trend")!;
  const fin = d.weeks.filter((w: { week: string }) => w.week < "2026-11-16");
  const [w1, w2] = fin.slice(-2).map((w: { total: { seconds: { mean: number } } }) => w.total.seconds.mean);
  assert.equal(t0.querySelector(".tc .dl")!.textContent![0], w2 > w1 ? "↑" : w2 < w1 ? "↓" : "=");
  // the running week is empty: it has no figure, so it carries no point rather than dipping to 0
  assert.match(doc.querySelector(".trend .tv")!.textContent!, /^\u00b7/);
  assert.equal(doc.querySelectorAll(".trend polyline.so").length, 0, "no dashed line to an empty week");
  assert.equal(doc.querySelectorAll(".trend polyline").length, 4, "the finished weeks make one line each");
  click(doc, '.trend[data-metric="entries"]');
  assert.equal(doc.querySelector('#metrics [data-metric="entries"]')!.getAttribute("aria-pressed"), "true");
  assert.match(doc.getElementById("barsh")!.textContent!, /Average entries per ticket, by week/);
  click(doc, '[data-period="month"]');
  assert.deepEqual([...doc.querySelectorAll(".wk .d")].map((x) => x.textContent), ["November 2026 so far"]);
  assert.equal(doc.querySelectorAll(".trend .tc").length, 0, "fewer than two finished months: no change");
  assert.equal(doc.querySelectorAll(".trend svg").length, 0, "one month makes no line");
  // a failed fetch keeps the last good view
  const table = doc.getElementById("ptable")!.innerHTML;
  state.down = true;
  await state.ticks[0]!();
  assert.equal(doc.getElementById("at")!.textContent, "not answering: HTTP 500", "a refusal with no error of its own says its status");
  assert.equal(doc.getElementById("ptable")!.innerHTML, table);
});

test("a fresh workspace's page shows the current period empty", async () => {
  const d = JSON.parse(JSON.stringify(report(openWorkspace(tempWorkspace(GROUPED)), new TranscriptUsage(), Date.parse("2026-11-17T10:00:00Z"))));
  const { doc } = await page(d);
  assert.match(doc.getElementById("weeks")!.textContent!, /No transitions recorded yet/);
  for (const p of ["week", "month"]) {
    click(doc, `[data-period="${p}"]`);
    const r = rows(doc);
    assert.equal(r.length, 1);
    assert.deepEqual(r[0]!.slice(1), ["·"], "no tickets and no state columns");
    assert.match(doc.getElementById("trends")!.textContent!, /time\u00b7avg per ticket, so far/);
  }
});

// rae (a reviewer) and cal (a builder, with its repo api checked out there) run on far, whose
// transcripts sit under its own claude config dir. The runner is far's python3 run here, as ssh
// would run it there, with far's config dir, so the script itself is what is tested.
function hostedWorkspace(): { ws: Workspace; far: string; farDir: (cwd: string) => string } {
  const dir = tempWorkspace(GROUPED.replace(`name = "rae"
role = "reviewer"`, `name = "rae"
role = "reviewer"
host = "far"
cwd = "/far/rae"`).replace(`[repos.api]
remote = "acme/api"`, `[repos.api]
remote = "acme/api"
host = "far"
path = "/far/api"`).replace(`name = "cal"
role = "builder"`, `name = "cal"
role = "builder"
host = "far"`).replace('repos = ["web", "api"]', 'repos = ["web"]').replace(`stack = "app"
appendix = ["briefs/app.md", "repo:AGENTS.md"]
add_dirs = ["web", "api"]`, `stack = "app"
appendix = ["briefs/app.md", "repo:AGENTS.md"]
add_dirs = ["web"]`) + `
[hosts.far]
url = "http://127.0.0.1:9"
token_file = "token"
hash_files = ["daemon.toml", "workspace.toml"]
`);
  const ws = openWorkspace(dir);
  const far = join(dir, "far-claude");
  const farDir = (cwd: string) => join(far, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  ev(ws, "2026-11-05T00:00:00Z", "LOCAL-h", null, "building", "cal");
  ev(ws, "2026-11-05T06:00:00Z", "LOCAL-h", "building", "pr-open", "cal");
  rec(ws, "LOCAL-h", "pr-open", "cal", "2026-11-05T06:00:00+00:00");
  const wt = farDir(worktreePath("/far/api", "LOCAL-h"));
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, "c1.jsonl"), [JSON.stringify({ type: "agent-name", agentName: "cal" }),
    call("2026-11-05T01:00:00Z", "c1", { output_tokens: 40, cache_read_input_tokens: 900 }),
    call("2026-11-05T07:00:00Z", "c2", { output_tokens: 6 })].join("\n") + "\n");
  // a session cal started in the checkout itself, while on LOCAL-h
  mkdirSync(farDir("/far/api"), { recursive: true });
  writeFileSync(join(farDir("/far/api"), "c0.jsonl"), [JSON.stringify({ type: "agent-name", agentName: "cal" }), call("2026-11-05T04:00:00Z", "c0", { output_tokens: 3 })].join("\n") + "\n");
  mkdirSync(join(farDir("/far/rae"), "r1", "subagents"), { recursive: true });
  writeFileSync(join(farDir("/far/rae"), "r1.jsonl"), [JSON.stringify({ type: "agent-name", agentName: "rae" }),
    call("2026-11-05T02:00:00Z", "r1", { output_tokens: 9 })].join("\n") + "\n");
  writeFileSync(join(farDir("/far/rae"), "r1", "subagents", "agent-y.jsonl"), call("2026-11-05T02:10:00Z", "r2", { output_tokens: 5 }) + "\n");
  // last written before the first change, so never sent
  writeFileSync(join(farDir("/far/rae"), "old.jsonl"), JSON.stringify({ type: "agent-name", agentName: "rae" }) + "\n" + call("2026-11-05T02:00:00Z", "o1", { output_tokens: 1000 }) + "\n");
  utimesSync(join(farDir("/far/rae"), "old.jsonl"), new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
  return { ws, far, farDir };
}

const python = (far: string, scripts: string[] = []): Runner => (script) =>
  new Promise((resolve, reject) => {
    scripts.push(script);
    const p = spawn("python3", ["-"], { env: { ...process.env, CLAUDE_CONFIG_DIR: far } });
    let out = "";
    let err = "";
    p.stdout.on("data", (b: Buffer) => (out += b.toString("utf8")));
    p.stderr.on("data", (b: Buffer) => (err += b.toString("utf8")));
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`python3 exited ${code}: ${err}`))));
    p.stdin.end(script);
  });

const query = (script: string): RemoteQuery => JSON.parse(Buffer.from(/b64decode\("([^"]*)"\)/.exec(script)![1]!, "base64").toString("utf8"));

test("agents on another host count, read over its runner, incrementally, and are left out until read", async () => {
  const { ws, far, farDir } = hostedWorkspace();
  const usage = new TranscriptUsage();
  const before = report(ws, usage, NOW);
  assert.deepEqual(before.left_out.sort(), ["cal", "rae"], "far is not read yet");
  assert.deepEqual(before.hosts, { far: { read_at: null, error: null, files: 0 } });
  assert.equal(before.items[0]!.states["building"]!.tokens.output, 0);

  const scripts: string[] = [];
  await refreshHosts(ws, usage, (h) => (assert.equal(h, "far"), python(far, scripts)));
  const q = query(scripts[0]!);
  assert.deepEqual(q.cwds.sort(), ["/far/api", "/far/api/.claude/worktrees/LOCAL-h", "/far/rae"], "the reviewer's cwd, the builder's checkout and worktree, as far's paths");
  assert.deepEqual(q.offsets, {}, "nothing read yet");
  const r = report(ws, usage, NOW);
  assert.deepEqual(r.left_out, []);
  assert.equal(r.hosts["far"]!.error, null);
  assert.equal(r.hosts["far"]!.files, 4, "cal's two, rae's and its subagent's; not the one last written before the first change");
  const h = r.items.find((i) => i.ticket === "LOCAL-h")!.states;
  assert.deepEqual(h["building"]!.tokens, { input: 0, output: 43, cache_read: 900, cache_write: 0 }, "a hosted builder's worktree is its item's, and its checkout's session too");
  assert.equal(h["pr-open"]!.tokens.output, 6);
  assert.equal(r.unattributed["rae"]!.output, 9 + 5, "a hosted reviewer's, its subagent's with it");

  // only what was written since is read: a call's later block and a new call
  const wt = join(farDir(worktreePath("/far/api", "LOCAL-h")), "c1.jsonl");
  writeFileSync(wt, readFileSync(wt, "utf8") + call("2026-11-05T07:00:01Z", "c2", { output_tokens: 8 }) + "\n" + call("2026-11-05T03:00:00Z", "c3", { output_tokens: 2 }) + "\n");
  await refreshHosts(ws, usage, () => python(far, scripts));
  assert.ok((query(scripts[1]!).offsets[wt] ?? 0) > 0, "the second read starts where the first stopped");
  const r2 = report(ws, usage, NOW).items.find((i) => i.ticket === "LOCAL-h")!.states;
  assert.equal(r2["building"]!.tokens.output, 45, "the new call");
  assert.equal(r2["pr-open"]!.tokens.output, 8, "the call counted once, with its largest output");

  // a read that fails keeps what was read, and says why
  await refreshHosts(ws, usage, () => () => Promise.reject(new Error("ssh far exited 255: Connection refused")));
  const r3 = report(ws, usage, NOW);
  assert.deepEqual(r3.left_out, []);
  assert.equal(r3.hosts["far"]!.error, "ssh far exited 255: Connection refused");
  assert.equal(r3.items.find((i) => i.ticket === "LOCAL-h")!.states["building"]!.tokens.output, 45);

  // a host never read is left out, with its reason
  const fresh = new TranscriptUsage();
  await refreshHosts(ws, fresh, () => () => Promise.resolve("not json"));
  const r4 = report(ws, fresh, NOW);
  assert.deepEqual(r4.left_out.sort(), ["cal", "rae"]);
  assert.match(r4.hosts["far"]!.error!, /not the script.s: "not json"/);
});

test("the board reads other hosts in the background, and its page says who is not counted yet", async () => {
  const { ws, far } = hostedWorkspace();
  process.env.CLAUDE_BIN = join(ws.dir, "bin", "claude");
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const b = await serve(ws, { host: "127.0.0.1", port: 0, transcripts: () => async (s) => (await gate, python(far)(s)) });
  after(() => b.close());
  const first = await (await fetch(`${b.url}/api/analytics`)).json();
  assert.deepEqual(first.left_out.sort(), ["cal", "rae"], "served at once, while far is read");
  release();
  let d = first;
  for (const end = Date.now() + 10_000; d.left_out.length;) {
    if (Date.now() > end) assert.fail("far was never counted");
    await new Promise((r) => setTimeout(r, 50));
    d = await (await fetch(`${b.url}/api/analytics`)).json();
  }
  assert.equal(d.unattributed.rae.output, 14);

  const page = await (await fetch(`${b.url}/analytics`)).text();
  const dom = new JSDOM(page.replace(/<script src[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: `${b.url}/analytics`, pretendToBeVisual: true });
  after(() => dom.window.close());
  const w = dom.window;
  Object.assign(w, { fetch: async () => ({ ok: true, json: async () => first }), matchMedia: () => ({ matches: true }), innerWidth: 375, setInterval: () => 0 });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "analytics.js"])
    new vm.Script(readFileSync(new URL(`../src/board/static/${f}`, import.meta.url), "utf8"), { filename: f }).runInContext(ctx);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  for (const end = Date.now() + 5000; !/Not counted yet/.test(w.document.body.textContent ?? "");) {
    if (Date.now() > end) assert.fail(`the page never said who is not counted: ${w.document.body.textContent}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.match(w.document.body.textContent!, /Not counted yet: (cal, rae|rae, cal) \(far is still being read\)/);
});

test("a host's file is counted once, as its item's, however many cwds list it; a host with nothing to read is no one's reason", async () => {
  const { ws, far, farDir } = hostedWorkspace();
  const wt = worktreePath("/far/api", "LOCAL-h");
  // a session with no name, which only the dir says is the item's
  writeFileSync(join(farDir(wt), "u1.jsonl"), call("2026-11-05T02:00:00Z", "u1", { output_tokens: 100 }) + "\n");
  // ada, listed before cal, sits in cal's worktree itself; rae in a path the dir name spells alike
  const cfg = readFileSync(join(ws.dir, "factory.toml"), "utf8").replace(`name = "ada"`, `name = "ada"
host = "far"
cwd = "${wt}"`).replace(`cwd = "/far/rae"`, `cwd = "${wt.replace("/far/api/.claude", "/far.api/_claude")}"`) + `
[hosts.near]
url = "http://127.0.0.1:9"
token_file = "token"
hash_files = ["daemon.toml", "workspace.toml"]
`;
  writeFileSync(join(ws.dir, "factory.toml"), cfg);
  const ws2 = openWorkspace(ws.dir);
  const usage = new TranscriptUsage();
  await refreshHosts(ws2, usage, () => python(far));
  const r = report(ws2, usage, NOW);
  const it = r.items.find((i) => i.ticket === "LOCAL-h")!;
  assert.equal(it.states["building"]!.tokens.output, 43 + 100, "once, and the item's, not ada's: the unnamed session too");
  assert.equal(it.states["pr-open"]!.tokens.output, 6);
  assert.equal(r.unattributed["ada"], undefined);
  assert.equal(r.unattributed["rae"], undefined);
  assert.equal(r.unattributed["?"], undefined);
  assert.deepEqual(Object.keys(r.hosts), ["far"], "near has no agent, so it is never read and never named");
});

test("what stops a host read before it starts is logged, and the report fails with it, for the page to show", async () => {
  const { ws, far } = hostedWorkspace();
  writeFileSync(join(ws.stateDir, "BROKEN.json"), "{ not json");
  const usage = new TranscriptUsage();
  const logged: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    await refreshHosts(ws, usage, () => python(far));
  } finally {
    console.error = was;
  }
  assert.match(logged.join("\n"), /analytics: the board could not work out what to read: .*JSON/);
  assert.throws(() => report(ws, usage), /JSON/, "the report, which /api/analytics answers with as its error");
});

test("ssh: what a login shell prints first is skipped, a reply that is not the script's says what it was, and a refused key says why", async () => {
  const bin = tempDir("sf-ssh-");
  const stub = (body: string) => {
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\ncat >/dev/null\n${body}\n`);
    chmodSync(join(bin, "ssh"), 0o755);
  };
  const path = process.env["PATH"];
  process.env["PATH"] = `${bin}:${path}`;
  try {
    stub(`echo "Welcome to far"; printf '\\n--sf-transcripts--\\n{"listing":{"/x":[]},"data":{}}'`);
    const usage = new TranscriptUsage();
    await usage.refresh("far", ["/x"], 0, sshRunner("far"));
    assert.deepEqual(usage.hostRead("far"), { read_at: usage.hostRead("far")!.read_at, error: null, files: 0 });
    stub(`echo "conda: command not found"`);
    await assert.rejects(sshRunner("far")("x").then(parseReply), /not the script's: "conda: command not found/);
    stub(`echo "far: Permission denied (publickey)." >&2; exit 255`);
    await assert.rejects(sshRunner("far")("x"), /exited 255: far: Permission denied \(publickey\)\. \(the board has no ssh agent/);
  } finally {
    process.env["PATH"] = path;
  }
  assert.throws(() => parseReply('\n--sf-transcripts--\n{"listing"'), /not JSON .*: "\{\\"listing\\""/);
});

test("Antigravity brain subagent transcripts are included and deduped against parent sessions (local and remote)", async () => {
  const emptyClaude = tempDir("sf-agy-empty-claude-");
  const agyHome = tempDir("sf-agy-analytics-");
  const agyBrain = tempDir("sf-agy-brain-");
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevHome = process.env.SF_AGY_HOME;
  const prevBrain = process.env.SF_AGY_BRAIN;
  process.env.CLAUDE_CONFIG_DIR = emptyClaude;
  process.env.SF_AGY_HOME = agyHome;
  process.env.SF_AGY_BRAIN = agyBrain;
  after(() => {
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevHome === undefined) delete process.env.SF_AGY_HOME; else process.env.SF_AGY_HOME = prevHome;
    if (prevBrain === undefined) delete process.env.SF_AGY_BRAIN; else process.env.SF_AGY_BRAIN = prevBrain;
  });

  const dir = tempWorkspace(GROUPED.replace('name = "otto"\nrole = "assistant"\n', 'name = "otto"\nrole = "assistant"\nbackend = "antigravity"\n'));
  const ws = openWorkspace(dir);
  ev(ws, "2026-11-02T10:00:00Z", "LOCAL-agy", null, "building", "otto");
  ev(ws, "2026-11-02T14:00:00Z", "LOCAL-agy", "building", "done", "otto");
  rec(ws, "LOCAL-agy", "done", "otto", "2026-11-02T14:00:00+00:00");

  const parentId = "11111111-1111-4111-8111-111111111111";
  const childByToolId = "22222222-2222-4222-8222-222222222222";
  const childByBrainId = "33333333-3333-4333-8333-333333333333";
  const grandChildId = "44444444-4444-4444-8444-444444444444";
  const standaloneId = "55555555-5555-4555-8555-555555555555";

  const ottoDir = join(agyHome, "projects", join(dir, "assistants").replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(ottoDir, { recursive: true });
  writeFileSync(join(ottoDir, `${parentId}.jsonl`), [
    JSON.stringify({ type: "agent-name", agentName: "otto", sessionId: parentId }),
    JSON.stringify({ type: "assistant", message: { id: `${parentId}:1`, role: "assistant", model: "gemini-4-neon", content: [{ type: "tool_use", id: `${childByToolId}:call_1`, name: "read_file", kind: "read", input: {} }] }, timestamp: "2026-11-02T11:00:00Z" }),
    JSON.stringify({ type: "turn-end", stopReason: "end_turn", model: "gemini-4-neon", usage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 500, cachedWriteTokens: 0 }, timestamp: "2026-11-02T11:05:00Z" }),
  ].join("\n") + "\n");

  const writeBrain = (cid: string, lines: Record<string, unknown>[]) => {
    const d = join(agyBrain, cid, ".system_generated", "logs");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "transcript.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };

  // Parent's own brain copy (MUST be deduped against projects/ so parent tokens are not doubled!),
  // and links to childByBrainId (a subagent that made 0 tool calls)
  writeBrain(parentId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:05:00Z", model: "gemini-4-neon-high", input_tokens: 1000, output_tokens: 100, cache_read_tokens: 500 },
    { step_index: 2, type: "GENERIC", created_at: "2026-11-02T11:06:00Z", content: `Created the following subagent:\n{\n  "conversationId":  "${childByBrainId}"\n}` },
  ]);
  // Child discovered via :call_ prefix, including a CHECKPOINT step that inherits its model
  writeBrain(childByToolId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:10:00Z", model: "gemini-4-hydrogen-tiered-high", input_tokens: 200, output_tokens: 25, cache_read_tokens: 50 },
    { step_index: 2, type: "CHECKPOINT", created_at: "2026-11-02T11:12:00Z", input_tokens: 30, output_tokens: 5, cache_read_tokens: 10 },
  ]);
  // Child discovered via parent brain's "Created the following subagent", which spawns a grandchild
  writeBrain(childByBrainId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:15:00Z", model: "gemini-3.5-flash-lite", input_tokens: 40, output_tokens: 10, cache_read_tokens: 0 },
    { step_index: 2, type: "GENERIC", created_at: "2026-11-02T11:16:00Z", content: `Created the following subagent:\n{\n  "conversationId": "${grandChildId}"\n}` },
  ]);
  writeBrain(grandChildId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:20:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 60, output_tokens: 15, cache_read_tokens: 20 },
  ]);
  // Standalone brain-only session (not linked to any workspace session -> counted in account(), not in otto's item)
  writeBrain(standaloneId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T12:00:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 700, output_tokens: 70, cache_read_tokens: 0 },
  ]);

  const usage = new TranscriptUsage();
  const r = report(ws, usage, NOW);
  const b = r.items.find((i) => i.ticket === "LOCAL-agy")!.states["building"]!.tokens;
  // Parent (1000/100/500) + childByTool (230/30/60) + childByBrain (40/10/0) + grandChild (60/15/20) = 1330/155/580
  // Parent brain copy (1000/100/500) is NOT double-counted; standalone (700/70) is not otto's.
  assert.deepEqual(b, { input: 1330, output: 155, cache_read: 580, cache_write: 0 });

  // account(since) includes parent + all 3 subagents + standalone, with zero double-counting of parent or subagents
  const acc = usage.account(Date.parse("2026-11-01T00:00:00Z"));
  const sumOut = acc.flatMap((x) => x.calls).reduce((s, c) => s + c.tokens.output, 0);
  assert.equal(sumOut, 155 + 70);
  const checkpointCall = acc.flatMap((x) => x.calls).find((c) => c.id === `brain:${childByToolId}:2`);
  assert.equal(checkpointCall?.model, "gemini-4-hydrogen-tiered-high", "checkpoint step inherits session model");

  // Remote host via python3 PROBE: same discovery, attribution, and dedup over ssh runner
  const farClaude = tempDir("sf-far-claude-");
  const farAgy = tempDir("sf-far-agy-");
  const farBrain = tempDir("sf-far-brain-");
  const farCwd = "/far/rae";
  const farProj = join(farAgy, "projects", farCwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(farProj, { recursive: true });
  writeFileSync(join(farProj, `${parentId}.jsonl`), [
    JSON.stringify({ type: "agent-name", agentName: "rae", sessionId: parentId }),
    JSON.stringify({ type: "assistant", message: { id: `${parentId}:1`, role: "assistant", model: "gemini-4-neon", content: [{ type: "tool_use", id: `${childByToolId}:call_9`, name: "read_file", kind: "read", input: {} }] }, timestamp: "2026-11-02T11:00:00Z" }),
    JSON.stringify({ type: "turn-end", stopReason: "end_turn", model: "gemini-4-neon", usage: { inputTokens: 500, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0 }, timestamp: "2026-11-02T11:05:00Z" }),
  ].join("\n") + "\n");
  const writeFarBrain = (cid: string, lines: Record<string, unknown>[]) => {
    const d = join(farBrain, cid, ".system_generated", "logs");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "transcript.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  writeFarBrain(parentId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:05:00Z", model: "gemini-4-neon-high", input_tokens: 500, output_tokens: 50, cache_read_tokens: 0 },
    { step_index: 2, type: "GENERIC", created_at: "2026-11-02T11:06:00Z", content: `Created the following subagent:\n{\n  "conversationId": "${childByBrainId}"\n}` },
  ]);
  writeFarBrain(childByToolId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:10:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 100, output_tokens: 12, cache_read_tokens: 0 },
  ]);
  writeFarBrain(childByBrainId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:15:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 80, output_tokens: 8, cache_read_tokens: 0 },
  ]);
  writeFarBrain(standaloneId, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T12:00:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 300, output_tokens: 30, cache_read_tokens: 0 },
  ]);

  const farRunner: Runner = (script) =>
    new Promise((resolve, reject) => {
      const p = spawn("python3", ["-"], { env: { ...process.env, CLAUDE_CONFIG_DIR: farClaude, SF_AGY_HOME: farAgy, SF_AGY_BRAIN: farBrain } });
      let out = "";
      let err = "";
      p.stdout.on("data", (ch: Buffer) => (out += ch.toString("utf8")));
      p.stderr.on("data", (ch: Buffer) => (err += ch.toString("utf8")));
      p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`python3 exited ${code}: ${err}`))));
      p.stdin.end(script);
    });
  const remoteUsage = new TranscriptUsage();
  await remoteUsage.refresh("far", [farCwd], Date.parse("2026-11-01T00:00:00Z"), farRunner, Date.parse("2026-11-01T00:00:00Z"));
  const raeReads = remoteUsage.readOn("far", farCwd);
  assert.equal(raeReads.length, 3, "parent + 2 linked brain subagents");
  assert.equal(raeReads.every((x) => x.agent === "rae"), true);
  assert.equal(raeReads.flatMap((x) => x.calls).reduce((s, c) => s + c.tokens.output, 0), 50 + 12 + 8, "parent brain copy not double-counted");
  const farAll = remoteUsage.readOn("far", "*");
  assert.equal(farAll.flatMap((x) => x.calls).reduce((s, c) => s + c.tokens.output, 0), 50 + 12 + 8 + 30, "account includes standalone remote brain transcript, deduped");
});

test("Claude transcripts never adopt Antigravity brain subagents, and warm remote polls do not re-read unchanged files", async () => {
  const claudeCfg = tempDir("sf-mixed-claude-");
  const agyHome = tempDir("sf-mixed-agy-");
  const agyBrain = tempDir("sf-mixed-brain-");
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevHome = process.env.SF_AGY_HOME;
  const prevBrain = process.env.SF_AGY_BRAIN;
  process.env.CLAUDE_CONFIG_DIR = claudeCfg;
  process.env.SF_AGY_HOME = agyHome;
  process.env.SF_AGY_BRAIN = agyBrain;
  after(() => {
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevHome === undefined) delete process.env.SF_AGY_HOME; else process.env.SF_AGY_HOME = prevHome;
    if (prevBrain === undefined) delete process.env.SF_AGY_BRAIN; else process.env.SF_AGY_BRAIN = prevBrain;
  });

  const dir = tempWorkspace(GROUPED);
  const ws = openWorkspace(dir);
  ev(ws, "2026-11-02T10:00:00Z", "LOCAL-cl", null, "building", "otto");
  ev(ws, "2026-11-02T14:00:00Z", "LOCAL-cl", "building", "done", "otto");
  rec(ws, "LOCAL-cl", "done", "otto", "2026-11-02T14:00:00+00:00");

  const claudeSid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const agyParentSid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const agySubSid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const agyLateSubSid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  const writeBrain = (root: string, cid: string, lines: Record<string, unknown>[]) => {
    const d = join(root, cid, ".system_generated", "logs");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "transcript.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };

  // Local mixed host: Claude session quotes an Antigravity subagent's "<uuid>:call_1" string
  const claudeProj = join(claudeCfg, "projects", join(dir, "assistants").replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(claudeProj, { recursive: true });
  writeFileSync(join(claudeProj, `${claudeSid}.jsonl`), [
    JSON.stringify({ type: "agent-name", agentName: "otto" }),
    JSON.stringify({ type: "assistant", timestamp: "2026-11-02T11:00:00Z", message: { id: "m1", model: "claude-opus-4-7", content: [{ type: "text", text: `{"toolCallId":"${agySubSid}:call_1"}` }], usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ].join("\n") + "\n");
  writeBrain(agyBrain, agySubSid, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:10:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 9000, output_tokens: 900 },
  ]);

  const localUsage = new TranscriptUsage();
  const r = report(ws, localUsage, NOW);
  assert.deepEqual(
    r.items.find((i) => i.ticket === "LOCAL-cl")!.states["building"]!.tokens,
    { input: 100, output: 10, cache_read: 0, cache_write: 0 },
    "Claude session must not adopt Antigravity brain subagent tokens",
  );

  // Remote mixed host: verify BOTH non-adoption by Claude AND zero file opens on unchanged warm polls
  const farCwd = "/far/mixed";
  const farKey = farCwd.replace(/[^A-Za-z0-9]/g, "-");
  const farClaudeProj = join(claudeCfg, "projects", farKey);
  const farAgyProj = join(agyHome, "projects", farKey);
  mkdirSync(farClaudeProj, { recursive: true });
  mkdirSync(farAgyProj, { recursive: true });
  const farClaudeFile = join(farClaudeProj, `${claudeSid}.jsonl`);
  const farAgyFile = join(farAgyProj, `${agyParentSid}.jsonl`);
  writeFileSync(farClaudeFile, [
    JSON.stringify({ type: "agent-name", agentName: "claudia" }),
    JSON.stringify({ type: "assistant", timestamp: "2026-11-02T11:00:00Z", message: { id: "mc1", model: "claude-opus-4-7", content: [{ type: "text", text: `{"toolCallId":"${agySubSid}:call_1"}` }], usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ].join("\n") + "\n");
  writeFileSync(farAgyFile, [
    JSON.stringify({ type: "agent-name", agentName: "rae", sessionId: agyParentSid }),
    JSON.stringify({ type: "assistant", message: { id: `${agyParentSid}:1`, role: "assistant", model: "gemini-4-neon", content: [{ type: "tool_use", id: `${agySubSid}:call_1`, name: "read_file", input: {} }] }, timestamp: "2026-11-02T11:00:00Z" }),
    JSON.stringify({ type: "turn-end", model: "gemini-4-neon", usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0 }, timestamp: "2026-11-02T11:05:00Z" }),
  ].join("\n") + "\n");
  writeBrain(agyBrain, agyParentSid, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:05:00Z", model: "gemini-4-neon-high", input_tokens: 200, output_tokens: 20 },
  ]);

  const openedPerPoll: string[][] = [];
  const countingRunner: Runner = (script) =>
    new Promise((resolve, reject) => {
      const hook = `
import builtins as _b, json as _j, sys as _s
_orig_open = _b.open
_opened = []
def _track_open(path, *a, **kw):
    _opened.append(str(path))
    return _orig_open(path, *a, **kw)
_b.open = _track_open
`;
      const epilogue = `\n_s.stderr.write("OPENED:" + _j.dumps(_opened) + "\\n")\n`;
      const p = spawn("python3", ["-"], { env: { ...process.env, CLAUDE_CONFIG_DIR: claudeCfg, SF_AGY_HOME: agyHome, SF_AGY_BRAIN: agyBrain } });
      let out = "";
      let err = "";
      p.stdout.on("data", (ch: Buffer) => (out += ch.toString("utf8")));
      p.stderr.on("data", (ch: Buffer) => (err += ch.toString("utf8")));
      p.on("close", (code) => {
        if (code !== 0) return reject(new Error(`python3 exited ${code}: ${err}`));
        const line = err.split("\n").find((l) => l.startsWith("OPENED:"));
        openedPerPoll.push(line ? (JSON.parse(line.slice("OPENED:".length)) as string[]) : []);
        resolve(out);
      });
      p.stdin.end(hook + script + epilogue);
    });

  const remoteUsage = new TranscriptUsage();
  const since = Date.parse("2026-11-01T00:00:00Z");

  // Poll 1 (cold): both cwds and all queried together -> each file opened at most once, Claude never adopts agySubSid
  await remoteUsage.refresh("far", [farCwd], since, countingRunner, since);
  const reads = remoteUsage.readOn("far", farCwd);
  assert.deepEqual(
    reads.filter((x) => x.agent === "claudia").flatMap((x) => x.calls).reduce((s, c) => s + c.tokens.output, 0),
    5,
    "remote Claude session must not adopt Antigravity brain subagent",
  );
  assert.deepEqual(
    reads.filter((x) => x.agent === "rae").flatMap((x) => x.calls).reduce((s, c) => s + c.tokens.output, 0),
    20 + 900,
    "remote Antigravity session includes its own brain subagent",
  );
  const poll1Counts = openedPerPoll[0]!.reduce<Record<string, number>>((m, p) => ((m[p] = (m[p] ?? 0) + 1), m), {});
  assert.equal(poll1Counts[farClaudeFile], 1, "Claude transcript opened once across cwds+all on cold poll");
  assert.equal(poll1Counts[farAgyFile], 1, "Antigravity parent transcript opened once across cwds+all on cold poll");

  // Poll 2 (warm, nothing changed): ZERO files opened!
  await remoteUsage.refresh("far", [farCwd], since, countingRunner, since);
  assert.deepEqual(openedPerPoll[1], [], "warm poll with unchanged files must open zero transcripts");

  // Poll 3 (parent appends a new subagent): ONLY grown parent and new subagent are opened!
  writeBrain(agyBrain, agyLateSubSid, [
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-02T11:30:00Z", model: "gemini-4-hydrogen-medium", input_tokens: 300, output_tokens: 33 },
  ]);
  const prevParent = readFileSync(farAgyFile, "utf8");
  writeFileSync(farAgyFile, prevParent + JSON.stringify({ type: "assistant", message: { id: `${agyParentSid}:2`, role: "assistant", model: "gemini-4-neon", content: [{ type: "tool_use", id: `${agyLateSubSid}:call_2`, name: "read_file", input: {} }] }, timestamp: "2026-11-02T11:29:00Z" }) + "\n");
  await remoteUsage.refresh("far", [farCwd], since, countingRunner, since);
  assert.equal(openedPerPoll[2]!.includes(farClaudeFile), false, "unchanged Claude file not opened on incremental poll");
  assert.equal(openedPerPoll[2]!.includes(farAgyFile), true, "grown parent file opened incrementally");
  assert.equal(
    remoteUsage.readOn("far", farCwd).filter((x) => x.agent === "rae").flatMap((x) => x.calls).reduce((s, c) => s + c.tokens.output, 0),
    20 + 900 + 33,
    "newly spawned subagent discovered incrementally without re-reading unchanged files",
  );
});
