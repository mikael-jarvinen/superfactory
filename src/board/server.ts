import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { get as httpsGet } from "node:https";
import type { AddressInfo } from "node:net";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lead, owesSession, reviewOnly, type Session } from "../fleet.js";
import { leadStatus } from "../hooks/status.js";
import { Unreachable } from "../remote.js";
import { agentSessions, pick, transportFor, transports } from "../transport.js";
import { isHuman, readRecent, readTail } from "../messages.js";
import { allRecs, IN_REVIEW, isLocal, onBoard, type Rec, recPrs, STATES, stranded, undrafting, usesState, WAITING_ON_YOU } from "../state.js";
import type { Workspace } from "../workspace.js";
import { roster } from "../config.js";
import { capitalize, firstSentence, run, sleep } from "../util.js";
import { refreshHosts, report, type Report, TranscriptUsage } from "./analytics.js";
import type { Runner } from "./remote-transcripts.js";
import { backendFor } from "../backends/index.js";
import { type PlanFetch, PlanUsage, POLL_EVERY } from "./plan-usage.js";
import { weekly, type Weekly, WEEKLY_SINCE } from "./weekly.js";
import { attachmentsDir, MAX_IMAGES, postMessage, Receipts, saveAttachment } from "./inbox.js";
import { markSeen, readSeen } from "./seen.js";
import { markHandled, messageId, queueCards, queueTrouble, WAITING_KINDS } from "./queue.js";
import { tryFailure } from "../failures.js";
import { type Fetch, ReviewCache } from "./reviews.js";
import { githubView, GithubTraffic, type Graphql } from "./github.js";
import { isScheduler } from "../scheduler/state.js";
import { isSchedulesApi, schedulesApi } from "../schedules/api.js";
import type { RunnerOptions } from "../schedules/runner.js";
import { isTrackerApi, servesTrackerApi, trackerApi, trackerSummary } from "../tickets/api.js";
import { enabled as trackerEnabled } from "../tickets/store.js";
import { enabled as wikiEnabled } from "../wiki/store.js";
import { listPages, pageUrl, readPageFile, renderPagesIndex } from "../pages/store.js";

// The board: a read-only picture of the fleet at `/`, the thread between the human and the lead
// at `/messages`, and how long items spend in each state at `/analytics` (analytics.ts). `/api` and
// `/api/messages` are the JSON behind the first two, and both pages re-fetch every two seconds.
// Posting to `/api/messages` is the one message write, and it only appends to the message
// log: the text lands in the thread at once, so the page never looks like it swallowed it. Getting it
// to the lead is the inbox's job. `/api/messages/seen` only records how far the human has read, and
// `/api/messages/handled` which waiting questions the human has dealt with, both in logs/ (seen.ts,
// queue.ts). state/ is written by the factory alone, so a board that is wrong is
// a board with a bug rather than a store that has been corrupted.

const STATIC = fileURLToPath(new URL("./static/", import.meta.url));
const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

// What the stack engine exports for the board, one row per site of a slot:
// stack, slot, name, worktree ("-" for a free slot), url, health url.
export const stacksFile = (ws: Workspace) => join(ws.stateDir, "stacks.tsv");

export const pidFile = (ws: Workspace) => join(ws.logsDir, "board.pid");
const logFile = (ws: Workspace) => join(ws.logsDir, "board.log");
const url = (ws: Workspace) => `http://${ws.config.board.host}:${ws.config.board.port}`;

// One short paragraph per column, sent with the data so the page never carries its own copy. They
// describe what is true of a work item sitting there, not what somebody should do about it.
const DESCRIPTIONS: Record<string, string> = {
  "designing": "The ticket changes the UI and had no design, so a designer is drawing one: a canvas of " +
    "the screens it changes, then a slideset that walks {human} through them. It came onto the board " +
    "when the designer was dispatched: work nobody is doing yet waits in the backlog.",
  "design-review": "{human}'s. The slideset and its canvas are sent and frozen. Nothing is built until " +
    "{human} approves the design, and a change {human} asks for goes back to the designer.",
  "building": "A teammate is writing the code in a worktree of its own. There is no plan to approve " +
    "first, so {lead}'s brief is the whole specification and the first thing {human} sees is the PR. It came " +
    "onto the board when the builder was dispatched: work nobody is doing yet waits in the backlog.",
  "agent-review": "A draft PR exists against the base branch, and a reviewer reads the diff in a fresh " +
    "session that has seen nothing before it.",
  "fixing": "The builder is back on the same item, closing every finding the review reported.",
  "gate": "The gate is asking every question about the current head and treating any absence as a " +
    "failure. {draft until}",
  "your-review": "{human}'s. The PR is frozen at the sha that was reviewed, and nobody pushes over it " +
    "without saying so first. {your-review draft}",
  "colleague-review": "{human} has asked the team, and the PR is open. {lead} watches GitHub and does nothing " +
    "until the merge lands.",
  "blocked": "{lead} asked {human} something and has no answer yet. The state underneath is kept, so " +
    "the work resumes where it stopped rather than starting again.",
};

// The board's columns are the states less two: done, which leaves the board, and pr-open, the moment
// between a builder opening its PR and the review starting, which shows in agent-review. The state
// machine keeps pr-open; only the picture folds it in.
const FOLDED: Record<string, string> = { "pr-open": "agent-review" };
const columnsOf = (states: readonly string[]): readonly string[] => states.filter((s) => s !== "done" && !(s in FOLDED));
const columnOf = (s: string | null): string | null => (s !== null && FOLDED[s]) || s;

const ageMinutes = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : Math.floor((Date.now() - t) / 60000);
};

const clock = () => new Date().toTimeString().slice(0, 8);

// ---------------------------------------------------------------- sessions
//
// `claude agents --json` spawns a process and the page asks every two seconds, so one answer is
// refreshed in the background and every request is served it. Asynchronously, because a board that
// stops answering while the listing runs is a board that looks down.
const SESSION_EVERY = 3000;

// The listing of each transport the fleet uses, refreshed in the background, and each agent's
// background session in it.
class SessionCache {
  private rows = new Map<string, Session[] | Unreachable>();
  private busy = new Set<string>();

  constructor(private ws: Workspace) {}

  refresh(): void {
    for (const t of transports(this.ws)) {
      if (this.busy.has(t.where)) continue;
      this.busy.add(t.where);
      void t.sessionsAsync().then((rows) => {
        this.busy.delete(t.where);
        this.rows.set(t.where, rows);
      });
    }
  }

  background(): Map<string, Session> {
    const m = new Map<string, Session>();
    for (const { agent, t, hits } of agentSessions(this.ws, (where) => this.rows.get(where))) {
      const s = pick(t, hits);
      if (s) m.set(agent.name, s);
    }
    return m;
  }

  // Why the agent's host could not be asked, or null.
  unknown(name: string): string | null {
    const a = this.ws.config.agents.find((x) => x.name === name);
    const t = a ? transportFor(this.ws, a) : undefined;
    const rows = t ? this.rows.get(t.where) : undefined;
    return t && rows instanceof Unreachable ? rows.brief : null;
  }

  alive(name: string, s: Session | undefined): boolean {
    const a = this.ws.config.agents.find((x) => x.name === name);
    return !!a && transportFor(this.ws, a).alive(s);
  }
}

// ---------------------------------------------------------------- stacks
//
// The rows come from the engine's export, so a slot, port or hostname has one home. The HTTP
// checks run here on a timer, and every request is served the last result: probing each stack on
// every two-second poll would make the page as slow as the slowest stack.
const STACK_EVERY = 30_000;
const PROBE_TIMEOUT = 4000;

interface StackRow {
  stack: string;
  slot: number;
  name: string;
  worktree: string;
  url: string;
  health: string;
  // A non-web site (the events stack: a Firebase emulator and an Android AVD, no HTTP URL) carries
  // "-" as its health. It is never probed and shows no up/down; its state comes from the worktree.
  web: boolean;
  up: boolean;
  code: number | null;
}

export type Probe = { up: boolean; code: number | null };

function probe(target: string): Promise<Probe> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(target);
    } catch {
      return resolve({ up: false, code: null });
    }
    const done = (r: IncomingMessage) => {
      r.resume();
      const code = r.statusCode ?? null;
      resolve({ up: code !== null && code >= 200 && code < 400, code });
    };
    // the stacks serve local self-signed certificates
    const req = u.protocol === "https:" ? httpsGet(u, { rejectUnauthorized: false, timeout: PROBE_TIMEOUT }, done) : httpGet(u, { timeout: PROBE_TIMEOUT }, done);
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ up: false, code: null }));
  });
}

// Up is an answer from 200 to 399. A cold stack can miss one timeout, and one shown down for half a
// minute because of it is a false alarm. Down means it failed twice.
export async function probeAll(urls: string[]): Promise<Probe[]> {
  const first = await Promise.all(urls.map(probe));
  return Promise.all(urls.map((u, i) => (first[i]!.up ? first[i]! : probe(u))));
}

class StackChecks {
  rows: StackRow[] = [];
  present = false;
  at: number | null = null;

  async check(ws: Workspace): Promise<void> {
    let text: string;
    try {
      text = readFileSync(stacksFile(ws), "utf8");
      this.present = true;
    } catch {
      this.present = false;
      this.rows = [];
      this.at = Date.now();
      return;
    }
    const rows: StackRow[] = [];
    for (const line of text.split("\n")) {
      const f = line.split("\t");
      if (f.length !== 6 || !/^\d+$/.test(f[1] as string)) continue;
      const [stack, slot, name, worktree, u, health] = f as [string, string, string, string, string, string];
      const h = health || u;
      rows.push({ stack, slot: Number(slot), name, worktree, url: u, health: h, web: /^https?:\/\//i.test(h), up: false, code: null });
    }
    const web = rows.filter((r) => r.web);
    const again = await probeAll(web.map((r) => r.health));
    web.forEach((r, i) => Object.assign(r, again[i]));
    this.rows = rows;
    this.at = Date.now();
  }

  view(ws: Workspace, recs: Rec[]) {
    const byTicket = new Map(recs.map((r) => [r.ticket, r]));
    const owner = (worktree: string) => {
      if (worktree === "-" || worktree === "") return { who: null, ticket: null, idle: true, free: true };
      const rec = byTicket.get(basename(worktree));
      // a worktree that is no work item's is the stack's own, idle on its base branch
      if (!rec) return { who: null, ticket: null, idle: true, free: false };
      // an item in review has released its slot to the next up, though the slot still runs it
      return { who: rec.agent, ticket: rec.ticket, idle: false, free: false, released: rec.state !== null && IN_REVIEW.has(rec.state) };
    };
    const order = Object.keys(ws.config.stacks);
    const keys = [...new Set(this.rows.map((r) => r.stack))].sort((a, b) => {
      const [x, y] = [order.indexOf(a), order.indexOf(b)];
      return x === y ? (a < b ? -1 : 1) : x < 0 ? 1 : y < 0 ? -1 : x - y;
    });
    const out = [];
    for (const stack of keys) {
      const reserve = ws.config.stacks[stack]?.reserve ?? [];
      const here = this.rows.filter((r) => r.stack === stack);
      // the human's own slots last in each stack
      const slots = [...new Set(here.map((r) => r.slot))].sort((a, b) => Number(reserve.includes(a)) - Number(reserve.includes(b)) || a - b);
      for (const slot of slots) {
        const rows = here.filter((r) => r.slot === slot);
        const mine = reserve.includes(slot);
        // A non-web slot (events) has no host to show; its sites carry a status note as their link.
        const web = rows.some((r) => r.web);
        let host = "";
        if (web) {
          try {
            host = new URL(rows.find((r) => r.web)!.url).host;
          } catch {
            host = rows[0]!.url;
          }
        }
        const sites = rows.map((r) => ({ name: r.name, link: r.url, web: r.web, up: r.up, code: r.code, owner: mine ? null : owner(r.worktree) }));
        // Up/of count only web sites, so a slot with none never reads as "down".
        const webSites = sites.filter((s) => s.web);
        out.push({ stack, label: ws.config.stacks[stack]?.label ?? capitalize(stack), slot, mine, web, host, up: webSites.filter((s) => s.up).length, of: webSites.length, sites });
      }
    }
    return { present: this.present, checked_s: this.at === null ? null : Math.floor((Date.now() - this.at) / 1000), stacks: out };
  }
}

// ---------------------------------------------------------------- reviews
//
// A PR in review carries where it stands with its human reviewers. GitHub is read on a timer, every PR
// in one call, and a request is served the last answer and never waits on GitHub.
const REVIEW_EVERY = 5 * 60_000;

const prKey = (p: { repo?: string; number?: number }) => `${p.repo}#${p.number}`;

function reviewKeys(ws: Workspace): string[] {
  // Every PR on a card: its assignees show at any state, its review standing only in review.
  const keys = allRecs(ws).filter(onBoard).flatMap((r) => recPrs(r).map(prKey));
  return [...new Set(keys)];
}

// ---------------------------------------------------------------- the snapshot

// Builders group by their stack, or by their repos when they have none, so an agent added to the
// config lands in the right group without the board changing.
function teams(ws: Workspace, recs: Rec[], listed: Map<string, Session>, alive: (name: string, s: Session | undefined) => boolean, unknown: (name: string) => string | null = () => null) {
  // staff: the ungrouped assistants' roster, drawn beside the lead. A named group is never staff and
  // sits in the row of teams, whatever its role.
  const groups = new Map<string, { key: string; title: string; scope: string[]; staff: boolean; members: unknown[] }>();
  const ranks = new Map<string, number>();
  const reviewerRepos = ws.config.roles.reviewer?.addDirs ?? [];
  const rank = (k: string) => (k === "lead" ? 0 : k === "assistants" ? 1 : k === "designers" ? 1.5 : k === "reviewers" ? 3 : 2);
  for (const a of ws.config.agents) {
    const own = roster(a, ws.config.stacks);
    const scope = a.role === "lead" || a.role === "assistant" ? []
      : a.role === "reviewer" ? reviewerRepos
      : a.role === "designer" ? (ws.config.roles.designer?.addDirs ?? [])
      : a.repos;
    // A group takes its rank from its first member's role (see config.ts), except that a group of
    // assistants ranks with the builders' teams, since only the assistants' roster sits beside the
    // lead; its scope is every member's.
    const key = a.group ? `group:${a.group}` : own.key;
    const title = a.group ?? own.title;
    let g = groups.get(key);
    if (!g) {
      groups.set(key, (g = { key, title, scope: [], staff: !a.group && a.role === "assistant", members: [] }));
      ranks.set(key, a.group && a.role === "assistant" ? 2 : rank(own.key));
    }
    for (const x of scope) if (!g.scope.includes(x)) g.scope.push(x);
    const s = listed.get(a.name);
    const live = alive(a.name, s);
    const rec = recs.find((r) => r.agent === a.name && owesSession(r));
    g.members.push({
      name: a.name,
      alive: live,
      status: live ? (s?.status ?? null) : null,
      unknown: unknown(a.name),
      ticket: rec?.ticket ?? null,
      state: rec?.state ?? null,
      since_min: rec ? ageMinutes(rec.since) : null,
      // free for new work while these are in review
      in_review: a.role === "builder" ? reviewOnly(recs, a.name).map((r) => r.ticket) : [],
    });
  }
  return [...groups.values()].sort((a, b) => ranks.get(a.key)! - ranks.get(b.key)!).map((g) => ({ ...g, scope: g.scope.join(", ") }));
}

// Each item's most recent note or evidence, so a card says why it sits where it does.
function latestLines(ws: Workspace): Map<string, string> {
  const out = new Map<string, string>();
  for (const ev of readTail(ws.events) as Record<string, unknown>[]) {
    const line = ev.note || ev.evidence;
    if (typeof ev.ticket === "string" && typeof line === "string" && line) out.set(ev.ticket, line);
  }
  return out;
}

// Every heartbeat a job has left in logs/, whoever wrote it.
function heartbeats(ws: Workspace) {
  let names: string[] = [];
  try {
    names = readdirSync(ws.logsDir).filter((f) => f.endsWith(".heartbeat")).sort();
  } catch {
    // no logs yet
  }
  return names.map((name) => {
    try {
      return { name, age_s: Math.floor((Date.now() - statSync(join(ws.logsDir, name)).mtimeMs) / 1000) };
    } catch {
      return { name, age_s: null };
    }
  });
}

// The workspace's agent avatars, portraits/avatars/<agent>.webp (or .png), as agent -> URL. An agent
// with no file is absent, and the page keeps its plain look for them.
const avatarsDir = (ws: Workspace) => join(ws.dir, "portraits", "avatars");
const AVATAR_FILE = /^[a-z0-9_-]+\.(webp|png)$/;

function avatars(ws: Workspace): Record<string, string> {
  try {
    return Object.fromEntries(readdirSync(avatarsDir(ws)).filter((f) => AVATAR_FILE.test(f)).map((f) => [f.replace(/\.\w+$/, ""), `/avatars/${f}`]));
  } catch {
    return {};
  }
}

function snapshot(ws: Workspace, sessions: SessionCache, stacks: StackChecks, reviews: ReviewCache) {
  const recs = allRecs(ws);
  const lines = latestLines(ws);
  const human = ws.config.human.name;
  const leadName = capitalize(lead(ws).name);
  // Only work someone is doing: waiting work lives in the backlog, and an item off the board keeps
  // its record until a dispatch brings it back.
  // A blocked item's card names the question posted for it, not the lead's note on the block.
  const asked = new Map<string, string>();
  for (const c of queueCards(ws)) if (c.ticket && c.blocked && c.questions[0]) asked.set(c.ticket, firstSentence(c.questions[0].text, 240));
  const tickets = recs.filter(onBoard).map((r) => ({
    ticket: r.ticket,
    title: r.title ?? null,
    state: r.state,
    column: columnOf(r.state),
    agent: r.agent,
    stack: r.stack,
    jira: r.jira,
    local: isLocal(r.ticket),
    age_min: ageMinutes(r.since),
    question: asked.get(r.ticket) ?? r.asked_you?.question ?? null,
    line: lines.get(r.ticket) ?? null,
    prs: recPrs(r).map((p) => ({
      repo: (p.repo ?? "").split("/").pop(),
      number: p.number ?? null,
      url: `https://github.com/${p.repo}/pull/${p.number}`,
      review: r.state !== null && IN_REVIEW.has(r.state) ? reviews.get(prKey(p)) : null,
      assignees: reviews.get(prKey(p))?.assignees ?? [],
    })),
    // The card carries the design's slideset, from design-review through the build. An item has one
    // once a designer has sent it for review. No "approved" mark: on a card in building or fixing
    // it read as if the PR were approved.
    design: r.design?.slides ? { slides: r.design.slides, canvas: r.design.canvas } : null,
  }));
  // A state the workspace has turned off (colleague-review, with colleague_review false) has no
  // column, unless an item is stranded in it: then the column stays so the item is seen, and doctor
  // and the round say how to move it.
  const left = stranded(ws, recs);
  const columns = columnsOf(STATES.filter((s) => usesState(ws, s) || left.some((r) => r.state === s)));
  const idx = (s: string | null) => (s !== null && columns.includes(s) ? columns.indexOf(s) : 99);
  tickets.sort((a, b) => idx(a.column) - idx(b.column) || (b.age_min ?? 0) - (a.age_min ?? 0));
  // Where the PR leaves draft is undrafting(ws), and one sentence says so. Your-review uses it only while
  // the PR leaves draft later; where it leaves draft in your-review, that column says the human does it.
  const draftUntil = "It stays a draft until {undrafting}.";
  const descriptions = Object.fromEntries(Object.entries(DESCRIPTIONS).map(([k, v]) => [k, v
    .replaceAll("{your-review draft}", undrafting(ws) === "your-review" ? "{human} undrafts it here to merge it." : draftUntil)
    .replaceAll("{draft until}", draftUntil).replaceAll("{undrafting}", undrafting(ws))
    .replaceAll("{human}", human).replaceAll("{lead}", leadName)]));
  return {
    at: clock(),
    human,
    lead: lead(ws).name,
    columns,
    descriptions,
    waiting_on_you: [...WAITING_ON_YOU].sort(),
    teams: teams(ws, recs, sessions.background(), (n, s) => sessions.alive(n, s), (n) => sessions.unknown(n)),
    stacks: stacks.view(ws, recs),
    tickets,
    plumbing: heartbeats(ws),
    avatars: avatars(ws),
    tracker: trackerSummary(ws),
  };
}

function messagesView(ws: Workspace, sessions: SessionCache, receipts: Receipts) {
  const st = leadStatus(ws);
  receipts.read(st.transcript);
  const leadName = lead(ws).name;
  const status = sessions.alive(leadName, sessions.background().get(leadName)) ? (st.words ?? null) : sessions.unknown(leadName) ? "unknown" : "offline";
  const rows = readRecent(ws.messages, 60).reverse().map((r) => {
    const human = isHuman(ws, r.kind);
    // qid names a decision or blocked row the way the queue does, so the panel can find it in the thread.
    const qid = !human && WAITING_KINDS.has(r.kind ?? "") ? { qid: messageId(r) } : {};
    return { ...r, ...qid, from: human ? "human" : "lead", age_min: ageMinutes(r.t), receipt: human && r.id ? receipts.receipt(r.id) : null };
  });
  const shown = new Set(rows.map((r) => r.qid).filter(Boolean));
  const waiting = queueCards(ws).map((c) => ({
    ...c, age_min: ageMinutes(c.last), questions: c.questions.map((q) => ({ ...q, in_thread: shown.has(q.id) })),
  }));
  return { at: clock(), human: ws.config.human.name, lead: leadName, lead_avatar: avatars(ws)[leadName] ?? null, status, seen: readSeen(ws), messages: rows, queue: waiting, queue_note: queueTrouble(ws) };
}

// ---------------------------------------------------------------- HTTP

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".json": "application/json; charset=utf-8",
};
const PAGES: Record<string, string> = { "/": "board.html", "/messages": "messages.html", "/analytics": "analytics.html", "/github": "github.html", "/schedules": "schedules.html" };
// The analytics read every transcript the fleet wrote, so one report serves every request for this long.
const ANALYTICS_EVERY = 30_000;
// The local tracker's tickets page, served only with one; the wiki page, only with a wiki.
const trackerPage = (ws: Workspace, path: string): string | undefined =>
  path === "/tickets" && trackerEnabled(ws) ? "tickets.html" : path === "/wiki" && wikiEnabled(ws) ? "wiki.html" : undefined;
// Large enough for several pasted screenshots; the POST is same-site only, so this is not a public surface.
const MAX_BODY = 40 * 1024 * 1024;

function send(res: ServerResponse, code: number, body: string | Buffer, type: string, cache = "no-store"): void {
  const raw = typeof body === "string" ? Buffer.from(body) : body;
  res.writeHead(code, { "Content-Type": type, "Content-Length": raw.length, "Cache-Control": cache });
  res.end(raw);
}

const json = (res: ServerResponse, code: number, v: unknown) => send(res, code, JSON.stringify(v), "application/json; charset=utf-8");

// What an attachment may be shown as on the board's own origin. Anything else, an .html or .svg a
// session sent among them, is served as a download, so it can never run as a page of the board.
const INLINE: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".pdf": "application/pdf",
};

// An attachment, whole or the byte range asked for: Safari plays a video only from range requests.
function sendAttachment(req: IncomingMessage, res: ServerResponse, data: Buffer, ext: string): void {
  const type = INLINE[ext];
  const head: Record<string, string | number> = {
    "Content-Type": type ?? "application/octet-stream", "Cache-Control": "no-store", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff",
    ...(type ? {} : { "Content-Disposition": "attachment" }),
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (m && (m[1] || m[2])) {
    const size = data.length;
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...head, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    res.end(data.subarray(start, end + 1));
    return;
  }
  res.writeHead(200, { ...head, "Content-Length": data.length });
  res.end(data);
}

// A posted message reaches the lead as the human's own instruction, so a page on another site open
// in the same browser must not be able to post one. Requiring application/json makes the request
// non-simple, which forces a preflight the board never answers with CORS headers, so the browser
// refuses to send it. An Origin naming another host is refused as well.
function sameSite(req: IncomingMessage): boolean {
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function readJson(req: IncomingMessage, res: ServerResponse, then: (body: Record<string, unknown>) => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size > MAX_BODY) req.destroy();
    else chunks.push(c);
  });
  req.on("end", () => {
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      return json(res, 400, { ok: false, error: "bad json" });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return json(res, 400, { ok: false, error: "bad json" });
    try {
      then(body as Record<string, unknown>);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { ok: false, error: (e as Error).message });
    }
  });
}

export interface ServeOptions {
  host?: string;
  port?: number;
  // How the review badges read GitHub; gh by default.
  reviews?: Fetch;
  // How the GitHub page reads PR and review traffic; gh by default.
  github?: Graphql;
  // The lead's receipts, shared with the scheduler's watchdog in the same process.
  receipts?: Receipts;
  // How the analytics read another host's transcripts; ssh to its hosts.<name>.ssh by default.
  transcripts?: (host: string) => Runner;
  // How the weekly chart reads the plan's own weekly utilization; the endpoint /usage reads, with
  // Claude Code's login, by default, and null for none.
  plan?: PlanFetch | null;
  // Optional runner hooks for /api/schedules/:id/run (used by tests).
  scheduleRunner?: RunnerOptions;
}

export interface Board {
  server: Server;
  url: string;
  close(): Promise<void>;
}

export function serve(ws: Workspace, opts: ServeOptions = {}): Promise<Board> {
  // Read once: the set of files served is fixed, and nothing outside it can be asked for.
  const files = new Map<string, Buffer>();
  for (const f of readdirSync(STATIC)) files.set(f, readFileSync(join(STATIC, f)));

  const sessions = new SessionCache(ws);
  const stacks = new StackChecks();
  const receipts = opts.receipts ?? new Receipts();
  const reviews = new ReviewCache(opts.reviews);
  const traffic = new GithubTraffic(ws, opts.github);
  const usage = new TranscriptUsage();
  let analytics: { at: number; body: Report & { at: string } } | null = null;
  let weeklyView: { at: number; body: Weekly } | null = null;
  const plan = PlanUsage.of(ws);
  // The plan the board meters is the one the lead's backend logs in with.
  const planFetch = opts.plan === undefined ? backendFor(lead(ws)).planUsage() : opts.plan;
  // Other hosts' transcripts are read in the background, once per ANALYTICS_EVERY at most, and a
  // report made while a read runs counts what was read before it; when the read ends, the next
  // request makes a new report.
  let reading: Promise<void> | null = null;
  let readAt = -Infinity;
  const readHosts = () => {
    if (reading || Date.now() - readAt < ANALYTICS_EVERY || !Object.keys(ws.config.hosts).length) return;
    readAt = Date.now();
    reading = refreshHosts(ws, usage, opts.transcripts, Date.now() - WEEKLY_SINCE)
      .catch((e: unknown) => {
        // refreshHosts records each host's failure itself; anything here is a bug, so it is logged
        console.error(`analytics: reading other hosts failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      })
      .finally(() => {
        reading = null;
        analytics = null;
        weeklyView = null;
      });
  };
  const readAnalytics = () => {
    if (!analytics || Date.now() - analytics.at >= ANALYTICS_EVERY) {
      readHosts();
      analytics = { at: Date.now(), body: { at: clock(), ...report(ws, usage) } };
    }
    return analytics.body;
  };
  const readWeekly = () => {
    if (!weeklyView || Date.now() - weeklyView.at >= ANALYTICS_EVERY) {
      readHosts();
      const now = Date.now();
      weeklyView = { at: now, body: weekly(usage.account(now - WEEKLY_SINCE), plan.samples(now - WEEKLY_SINCE), now, planFetch ? plan.error : null) };
    }
    return weeklyView.body;
  };
  const readReviews = () => {
    try {
      reviews.refresh(reviewKeys(ws)).catch(() => {});
    } catch {
      // a torn record is read again on the next turn
    }
  };
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => void) => {
    fn();
    timers.push(setInterval(fn, ms));
  };
  every(SESSION_EVERY, () => sessions.refresh());
  let checking = false;
  every(STACK_EVERY, () => {
    if (checking) return;
    checking = true;
    stacks.check(ws).catch(() => {}).finally(() => (checking = false));
  });
  every(REVIEW_EVERY, readReviews);
  if (planFetch) every(POLL_EVERY, () => void plan.poll(planFetch).then(() => (weeklyView = null)));

  // The tracker's answer, its 404 when the path is not one, or a 500 that says what threw.
  const replyTracker = (res: ServerResponse, p: ReturnType<typeof trackerApi>) =>
    p.then(
      (r) => (r ? json(res, r.code, r.body) : send(res, 404, "not found", "text/plain; charset=utf-8")),
      (e: unknown) => json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }),
    );

  const scheduleRunner: RunnerOptions = {
    ...opts.scheduleRunner,
    inFlight: opts.scheduleRunner?.inFlight ?? new Set<string>(),
  };

  const replySchedules = (res: ServerResponse, p: ReturnType<typeof schedulesApi>) =>
    p.then(
      (r) => (r ? json(res, r.code, r.body) : send(res, 404, "not found", "text/plain; charset=utf-8")),
      (e: unknown) => json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) }),
    );

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0] as string;
    if (isSchedulesApi(path)) {
      if (req.method === "GET" || req.method === "HEAD") {
        replySchedules(res, schedulesApi(ws, "GET", req.url ?? "/", undefined, scheduleRunner));
        return;
      }
      if (req.method === "POST" || req.method === "PATCH" || req.method === "DELETE") {
        if (!sameSite(req)) return json(res, 403, { ok: false, error: "refused: not from the board" });
        if (req.method === "DELETE") {
          replySchedules(res, schedulesApi(ws, "DELETE", req.url ?? "/", undefined, scheduleRunner));
          return;
        }
        readJson(req, res, (body) => {
          replySchedules(res, schedulesApi(ws, req.method as string, req.url ?? "/", body, scheduleRunner));
        });
        return;
      }
      return send(res, 405, "method not allowed", "text/plain; charset=utf-8");
    }
    if (req.method === "POST" && servesTrackerApi(ws, path)) {
      if (!sameSite(req)) return json(res, 403, { ok: false, error: "refused: not from the board" });
      readJson(req, res, (body) => {
        replyTracker(res, trackerApi(ws, "POST", req.url ?? "/", body));
      });
      return;
    }
    // The page saying how far the human has read the lead's messages; see seen.ts.
    if (req.method === "POST" && path === "/api/messages/seen") {
      if (!sameSite(req)) return json(res, 403, { ok: false, error: "refused: not from the message page" });
      readJson(req, res, (body) => {
        const r = markSeen(ws, body.t);
        json(res, r.ok ? 200 : r.retry ? 503 : 400, r);
      });
      return;
    }
    // The human marking a question on the panel handled; see queue.ts.
    if (req.method === "POST" && path === "/api/messages/handled") {
      if (!sameSite(req)) return json(res, 403, { ok: false, error: "refused: not from the message page" });
      readJson(req, res, (body) => {
        const r = markHandled(ws, body.id);
        json(res, r.ok ? 200 : r.retry ? 503 : 400, r);
      });
      return;
    }
    if (req.method === "POST") {
      if (path !== "/api/messages") return send(res, 404, "not found", "text/plain; charset=utf-8");
      if (!sameSite(req)) return json(res, 403, { ok: false, error: "refused: not from the message page" });
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy();
        else chunks.push(c);
      });
      req.on("end", () => {
        let body: { text?: unknown; image?: unknown; images?: unknown };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return json(res, 400, { ok: false, error: "bad json" });
        }
        // `images` in the order pasted; a page loaded before the board learned it still posts one `image`.
        const posted = Array.isArray(body?.images) ? body.images : typeof body?.image === "string" && body.image !== "" ? [body.image] : [];
        if (posted.length > MAX_IMAGES) return json(res, 400, { ok: false, error: `${posted.length} images, over the ${MAX_IMAGES} a message takes` });
        const images: string[] = [];
        for (const p of posted) {
          const name = saveAttachment(ws, p);
          if (name === null) {
            for (const f of images) unlinkSync(join(attachmentsDir(ws), f));
            return json(res, 400, { ok: false, error: "that image could not be read (png, jpeg, gif or webp, up to 10MB)" });
          }
          images.push(name);
        }
        const r = postMessage(ws, body?.text, images);
        json(res, r.ok ? 200 : 400, r);
      });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed", "text/plain; charset=utf-8");
    if (path === "/api") {
      if (reviews.wantsEarly(reviewKeys(ws))) readReviews();
      return json(res, 200, snapshot(ws, sessions, stacks, reviews));
    }
    if (path === "/api/messages") return json(res, 200, messagesView(ws, sessions, receipts));
    if (path === "/api/analytics") return json(res, 200, readAnalytics());
    if (path === "/api/weekly") return json(res, 200, readWeekly());
    if (path === "/api/github") {
      traffic.refresh()?.catch(() => {});
      return json(res, 200, { at: clock(), ...githubView(ws, traffic, new URL(req.url ?? "/", "http://board").searchParams) });
    }
    if (path === "/api/pages") {
      return json(res, 200, { pages: listPages(ws).map((p) => ({ ...p, url: pageUrl(ws, p.slug) })) });
    }
    if (path === "/pages" || path === "/pages/") {
      return send(res, 200, renderPagesIndex(ws), "text/html; charset=utf-8");
    }
    if (path.startsWith("/pages/")) {
      const rest = path.slice("/pages/".length).replace(/\/+$/, "");
      const parts = rest.split("/");
      if (parts.length === 1 || parts.length === 2) {
        const slug = parts[0] as string;
        const file = parts[1] || "index.html";
        const data = readPageFile(ws, slug, file);
        if (data) return send(res, 200, data, TYPES[extname(file)] ?? "application/octet-stream");
      }
      return send(res, 404, "not found", "text/plain; charset=utf-8");
    }
    if (isTrackerApi(path)) {
      replyTracker(res, trackerApi(ws, "GET", req.url ?? "/"));
      return;
    }
    if (path.startsWith("/attachments/")) {
      // A pasted screenshot or a file the lead sent, stored beside the message log. The name was
      // minted server-side, so a request for anything but a plain file name in that one directory is
      // refused.
      const file = path.slice("/attachments/".length);
      if (!/^[A-Za-z0-9._-]+$/.test(file) || file.includes("..")) return send(res, 404, "not found", "text/plain; charset=utf-8");
      let data: Buffer;
      try {
        data = readFileSync(join(attachmentsDir(ws), file));
      } catch {
        return send(res, 404, "not found", "text/plain; charset=utf-8");
      }
      return sendAttachment(req, res, data, extname(file).toLowerCase());
    }
    if (path.startsWith("/avatars/")) {
      // Only a plain avatar file name in that one directory. Cached for an hour, because the board
      // redraws every two seconds and an uncached image would be fetched again each time.
      const file = path.slice("/avatars/".length);
      if (!AVATAR_FILE.test(file)) return send(res, 404, "not found", "text/plain; charset=utf-8");
      try {
        return send(res, 200, readFileSync(join(avatarsDir(ws), file)), TYPES[extname(file)] as string, "max-age=3600");
      } catch {
        return send(res, 404, "not found", "text/plain; charset=utf-8");
      }
    }
    const name = PAGES[path] ?? trackerPage(ws, path) ?? (path.startsWith("/static/") ? path.slice("/static/".length) : undefined);
    const body = name !== undefined ? files.get(name) : undefined;
    if (body) return send(res, 200, body, TYPES[extname(name as string)] ?? "application/octet-stream");
    send(res, 404, "not found", "text/plain; charset=utf-8");
  };

  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      // a torn record or an unreadable file costs this request, not the board
      if (!res.headersSent) json(res, 500, { error: (e as Error).message });
    }
  });
  const host = opts.host ?? ws.config.board.host;
  return new Promise((resolve, reject) => {
    const fail = (e: Error) => {
      timers.forEach(clearInterval);
      reject(e);
    };
    server.once("error", fail);
    server.listen(opts.port ?? ws.config.board.port, host, () => {
      server.off("error", fail);
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        url: `http://${host}:${port}`,
        close: () => {
          timers.forEach(clearInterval);
          return new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
        },
      });
    });
  });
}

// ---------------------------------------------------------------- running it

// The running board's pid, or null. A pid file outlives the process it names, so the pid is
// checked rather than trusted: after a reboot the number in the file is somebody else's, and a
// recycled pid belonging to something else would be worse than no board at all.
export function boardPid(ws: Workspace): number | null {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile(ws), "utf8").trim(), 10);
    process.kill(pid, 0);
  } catch {
    return null;
  }
  const cmd = run("ps", ["-o", "command=", "-p", String(pid)]).stdout;
  if (cmd.includes("board --serve") && cmd.includes(ws.dir)) return pid;
  // Off macOS the scheduler serves the board in its own process; its pid file names it.
  return isScheduler(ws, pid) ? pid : null;
}


export const boardLine = (ws: Workspace) => {
  const pid = boardPid(ws);
  return pid ? `  board      ${url(ws)} (pid ${pid})` : "  board      not running";
};

// `factory board --serve`: the board in this process, which is what `factory board` starts
// detached. The pid file is written once the port is bound, so its presence means the board answers.
export function runBoard(ws: Workspace, opts: ServeOptions = {}): void {
  serve(ws, opts).then(
    (b) => {
      mkdirSync(ws.logsDir, { recursive: true });
      writeFileSync(pidFile(ws), String(process.pid));
      console.log(`board on ${b.url}  (read-only; ctrl-c to stop)`);
      const stop = () => {
        try {
          if (readFileSync(pidFile(ws), "utf8").trim() === String(process.pid)) unlinkSync(pidFile(ws));
        } catch {
          // already gone
        }
        b.close().finally(() => process.exit(0));
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    },
    (e: Error) => {
      console.error(`factory: board: cannot listen on ${opts.host ?? ws.config.board.host}:${opts.port ?? ws.config.board.port}: ${e.message}`);
      process.exit(1);
    },
  );
}

export function startBoard(ws: Workspace, quiet = false, out = console.log): void {
  if (boardPid(ws)) {
    if (!quiet) out(`board already on ${url(ws)}`);
    return;
  }
  mkdirSync(ws.logsDir, { recursive: true });
  if (existsSync(pidFile(ws))) unlinkSync(pidFile(ws));
  const log = openSync(logFile(ws), "a");
  // detached: it survives the shell that ran `factory up`
  const child = spawn(process.execPath, [CLI, "--workspace", ws.dir, "board", "--serve"], { cwd: ws.dir, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  closeSync(log);
  for (let i = 0; i < 50; i++) {
    sleep(100);
    if (boardPid(ws) === child.pid) {
      out(`board on ${url(ws)}`);
      return;
    }
  }
  let tail = "";
  try {
    tail = readFileSync(logFile(ws), "utf8").trimEnd().split("\n").slice(-3).join("\n");
  } catch {
    // no log
  }
  out(`board did not come up; see ${logFile(ws)}${tail ? `\n${tail}` : ""}`);
}

export function stopBoard(ws: Workspace, quiet = false, out = console.log): void {
  const pid = boardPid(ws);
  if (!pid) {
    if (!quiet) out("board is not running");
    return;
  }
  // The scheduler's board is up as long as it is: stopping it would stop the scheduler too.
  if (isScheduler(ws, pid)) {
    if (!quiet) out(`board is the scheduler's (pid ${pid}) and stays up with it`);
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // gone already
  }
  for (let i = 0; i < 20 && boardPid(ws); i++) sleep(100);
  try {
    unlinkSync(pidFile(ws));
  } catch {
    // the board removed it
  }
  out("board stopped");
}
