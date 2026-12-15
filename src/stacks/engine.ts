import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { probeAll, stacksFile } from "../board/server.js";
import type { Repo, Stack } from "../config.js";
import type { Session } from "../fleet.js";
import { BUSY, loadRec, saveRec } from "../state.js";
import { local } from "../transport.js";
import type { Workspace } from "../workspace.js";
import { die, now, pyDumps, realpathLoose, run, sleep } from "../util.js";
import { git, HTTPS, registeredWorktrees, worktreePath } from "../worktree.js";
import { callScript, failed, type Placement } from "./contract.js";
import { lockHolder, writePidFile } from "./process.js";

// The program owns the slots. A slot is a number from 0 to stacks.<key>.slots; the registry in
// state/stacks/<stack>.json says which worktree holds each repo's place in it. Everything a slot
// runs, and every port, hostname and database it runs on, is the stack script's business.

type Out = (line: string) => void;

export interface SlotEntry {
  created: string;
  worktrees: Placement;
  // When its work item went to review. The slot keeps running and keeps its data, so the item can
  // still be looked at, but the next up from another item takes it.
  released?: string;
}

export interface Registry {
  slots: Record<string, SlotEntry>;
}

export const registryPath = (ws: Workspace, stack: string) => join(ws.stateDir, "stacks", `${stack}.json`);

export function loadRegistry(ws: Workspace, stack: string): Registry {
  const p = registryPath(ws, stack);
  if (!existsSync(p)) return { slots: {} };
  return { slots: (JSON.parse(readFileSync(p, "utf8")) as Partial<Registry>).slots ?? {} };
}

function saveRegistry(ws: Workspace, stack: string, reg: Registry): void {
  const p = registryPath(ws, stack);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p + ".tmp", pyDumps(reg, { indent: 2, sortKeys: true }) + "\n");
  renameSync(p + ".tmp", p);
}

// A worktree that holds no slot of its stack runs against no stack, whatever an earlier up wrote into
// it says: `destroy` frees a slot and keeps its worktrees, and the next item placed there gets the
// same project, so a builder sent back into an item whose slot went to another would run its tests
// in that item's containers. Null when it holds a slot, or the stack runs nothing.
export function slotless(ws: Workspace, stackKey: string, ticket: string, wt: string): string | null {
  if (!ws.config.stacks[stackKey]?.script) return null;
  const me = realpathLoose(wt);
  const mine = Object.values(loadRegistry(ws, stackKey).slots).find((e) => Object.values(e.worktrees).includes(me));
  if (mine?.released)
    return `${ticket}'s ${stackKey} stack slot was released when it went to review, and another item's \`factory stack up\` may take it. ` +
      "Run `factory stack up` before anything that uses the stack's containers: it takes the slot back, or gives the item another one.";
  if (mine) return null;
  return `${ticket}'s worktree holds no ${stackKey} stack slot, so no stack runs its code. Run \`factory stack up\` ` +
    "before anything that uses the stack's containers: until then, a .env an earlier slot left in the worktree names another item's stack.";
}

// Allocation reads the registry, runs scripts and writes it back, and two builders starting their
// stacks at once must not both take the same free slot. The lock covers the other slots' scripts
// (reclaim, hand-back) but not this slot's own `up`, which can take minutes.
export function withLock<T>(ws: Workspace, stack: string, out: Out, fn: () => T, holderOf = lockHolder): T {
  const p = registryPath(ws, stack).replace(/\.json$/, ".lock");
  mkdirSync(dirname(p), { recursive: true });
  let told = false;
  for (const end = Date.now() + 15 * 60_000; ;) {
    try {
      writePidFile(p, process.pid, "wx");
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const holder = holderOf(p);
    if (holder === "gone") continue;
    if (holder === "stale") {
      try {
        unlinkSync(p);
      } catch {
        // another waiter took it first
      }
      continue;
    }
    const who = holder === "busy" ? `a lock file that names no pid (${p})` : `pid ${holder}`;
    if (Date.now() > end) die(`${stack}'s slot registry is still held by ${who} after 15 minutes`);
    if (!told) out(`waiting for ${stack}'s slot registry, held by ${who}`);
    told = true;
    sleep(holder === "busy" ? 50 : 500);
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(p);
    } catch {
      // gone already
    }
  }
}

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

const repoOf = (ws: Workspace, key: string): Repo => ws.config.repos[key] as Repo;

// A stack's own worktree for one repo and slot: detached at origin/<base>, holding the place of a
// repo that no work item in the slot brings.
export const ownWorktree = (ws: Workspace, stack: string, repo: string, slot: number) =>
  realpathLoose(worktreePath(repoOf(ws, repo).path, `${stack}-s${slot}`));

function isOwn(ws: Workspace, stack: string, repo: string, wt: string): boolean {
  const rest = basename(wt).slice(stack.length + 2);
  return basename(wt).startsWith(`${stack}-s`) && /^\d+$/.test(rest) && dirname(wt) === dirname(ownWorktree(ws, stack, repo, 0));
}

// A worktree is named after its work item, and the item's record names the builder.
const ownerOf = (ws: Workspace, wt: string) => loadRec(ws, basename(wt))?.agent ?? null;

export type SlotKind = "reserved" | "free" | "vanished" | "own" | "held" | "released";

export interface SlotView {
  slot: number;
  kind: SlotKind;
  entry: SlotEntry | null;
  ticket: string | null;
  agent: string | null;
}

// Vanished: every work item's worktree in it is gone, or, with none, every worktree is. Own: only
// the stack's own worktrees, which any builder may take over. Released: its item is in review.
export function viewSlot(ws: Workspace, stack: Stack, reg: Registry, slot: number): SlotView {
  const v: SlotView = { slot, kind: "free", entry: reg.slots[String(slot)] ?? null, ticket: null, agent: null };
  if (stack.reserve.includes(slot)) return { ...v, kind: "reserved", entry: null };
  if (!v.entry) return v;
  const all = Object.entries(v.entry.worktrees);
  const items = all.filter(([r, wt]) => !isOwn(ws, stack.key, r, wt));
  const gone = ([, wt]: [string, string]) => !isDir(wt);
  if (items.length ? items.every(gone) : all.every(gone)) return { ...v, kind: "vanished" };
  if (!items.length) return { ...v, kind: "own" };
  const wt = items.find((x) => !gone(x))![1];
  return { ...v, kind: v.entry.released ? "released" : "held", ticket: basename(wt), agent: ownerOf(ws, wt) };
}

export function describe(v: SlotView, human: string): string {
  switch (v.kind) {
    case "reserved": return `reserved, ${human}'s own`;
    case "free": return "free";
    case "vanished": return "its worktree was removed; the next up reclaims it";
    case "own": return "the stack's own worktrees, idle";
    case "held": return `${v.ticket}, ${v.agent ?? "no builder"}'s`;
    case "released": return `${v.ticket} is in review and still up; the next up takes it`;
  }
}

// Who is still using a released slot, or null when nobody is. Its item is back at work (a fix round
// that has not run `factory stack up` yet), or a session is working in one of its worktrees, a test
// run in it most likely. Taking it then destroys the stack under those tests. `sessions` lists the
// local sessions; a listing that fails counts as in use.
export function slotInUse(ws: Workspace, stack: Stack, v: SlotView, sessions: () => Session[]): string | null {
  if (v.kind !== "released" || !v.entry) return null;
  const rec = v.ticket ? loadRec(ws, v.ticket) : null;
  if (rec?.state && BUSY.has(rec.state)) return `${v.ticket} is ${rec.state} again, ${rec.agent ?? "no builder"}'s`;
  const wts = Object.entries(v.entry.worktrees).filter(([r, wt]) => !isOwn(ws, stack.key, r, wt)).map(([, wt]) => realpathLoose(wt));
  let rows: Session[];
  try {
    rows = sessions();
  } catch (e) {
    return `the session listing failed (${(e as Error).message}), so nobody can say ${v.ticket}'s worktree is idle`;
  }
  for (const s of rows) {
    if ((s.state !== "working" && s.status !== "busy") || !local.alive(s) || !s.cwd) continue;
    const cwd = realpathLoose(s.cwd.replace(/\/+$/, ""));
    const wt = wts.find((w) => cwd === w || cwd.startsWith(`${w}/`));
    if (wt) return `${s.name ?? s.id ?? "a session"}'s session is working in ${basename(wt)}`;
  }
  return null;
}

const slotsOf = (stack: Stack) => Array.from({ length: stack.slots + 1 }, (_, i) => i);

function placementOf(ws: Workspace, stack: Stack, reg: Registry, slot: number): Placement {
  if (stack.reserve.includes(slot)) return Object.fromEntries(stack.repos.map((r) => [r, realpathLoose(repoOf(ws, r).path)]));
  return reg.slots[String(slot)]?.worktrees ?? {};
}

const samePlacement = (a: Placement, b: Placement) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([r, wt]) => b[r] === wt);

const showPlacement = (p: Placement) => Object.entries(p).map(([r, wt]) => `${r}=${basename(wt)}`).join(" ");

// ---------------------------------------------------------------- who is asking

export interface Caller {
  repo: string;
  wt: string;
  ticket: string;
  agent: string | null;
  checkout: boolean;
}

// The repo and worktree a directory is in, if it is one of the workspace's repos.
export function callerAt(ws: Workspace, cwd: string): Caller | null {
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common.status !== 0) return null;
  const repoDir = realpathLoose(dirname(common.stdout.trim()));
  const repo = Object.values(ws.config.repos).find((r) => realpathLoose(r.path) === repoDir);
  if (!repo) return null;
  const wt = realpathLoose(git(cwd, "rev-parse", "--show-toplevel").stdout.trim());
  const ticket = basename(wt);
  const checkout = wt === repoDir;
  return { repo: repo.key, wt, ticket, agent: checkout ? null : ownerOf(ws, wt), checkout };
}

function stackFor(ws: Workspace, want: string | undefined, caller: Caller | null): Stack {
  const all = Object.values(ws.config.stacks);
  if (want) {
    const s = ws.config.stacks[want] ?? die(`no stack ${want}; stacks: ${all.map((x) => x.key).join(", ") || "none"}`);
    if (caller && !s.repos.includes(caller.repo)) die(`${want} does not serve ${caller.repo}, which ${caller.wt} is a worktree of`);
    return s;
  }
  if (caller) {
    const fits = all.filter((s) => s.repos.includes(caller.repo));
    const rec = loadRec(ws, caller.ticket);
    const agentStack = ws.config.agents.find((a) => a.name === caller.agent)?.stack;
    const named = [rec?.stack, agentStack].find((k) => fits.some((s) => s.key === k));
    if (named) return ws.config.stacks[named] as Stack;
    if (fits.length === 1) return fits[0] as Stack;
    if (!fits.length) die(`no stack serves ${caller.repo}`);
    die(`${caller.repo} is in stacks ${fits.map((s) => s.key).join(", ")}; say which with --stack`);
  }
  if (all.length === 1) return all[0] as Stack;
  return die(all.length ? `say which stack with --stack: ${all.map((s) => s.key).join(", ")}` : "factory.toml has no stacks");
}

function checkSlot(stack: Stack, slot: number): void {
  if (!Number.isInteger(slot) || slot < 0 || slot > stack.slots) die(`${stack.key} has slots 0 to ${stack.slots}, not ${slot}`);
}

function refuseReserved(ws: Workspace, stack: Stack, slot: number): void {
  if (stack.reserve.includes(slot))
    die(`${stack.key} slot ${slot} is reserved: it is ${ws.config.human.name}'s own, and the factory never stops or destroys it, and brings it up only at boot, with human.start_own_stack`);
}

// ---------------------------------------------------------------- allocation and placement

// The work item's worktree in every repo of the stack: the one the command ran from, and any
// sibling under the same name in the stack's other repos.
function itemWorktrees(ws: Workspace, stack: Stack, caller: Caller): Placement {
  const p: Placement = { [caller.repo]: caller.wt };
  for (const r of stack.repos) {
    if (r === caller.repo) continue;
    const wt = realpathLoose(worktreePath(repoOf(ws, r).path, caller.ticket));
    if (isDir(wt) && registeredWorktrees(repoOf(ws, r).path).has(wt)) p[r] = wt;
  }
  return p;
}

interface Choice {
  slot: number;
  how: string;
}

// In order: the item's existing slot, the builder's pinned slot, a free slot, a slot whose worktree
// vanished, one whose item is in review and nobody still uses (slotInUse), then one held only by
// the stack's own idle worktrees. A slot pinned to another builder is never offered, and a reserved
// one never at all.
export function allocate(ws: Workspace, stack: Stack, reg: Registry, item: Placement, from: string | null, agent: string | null, want?: number): Choice {
  const pinnedTo = (n: number) => Object.keys(stack.pin).find((a) => stack.pin[a] === n) ?? null;
  const view = (n: number) => viewSlot(ws, stack, reg, n);
  const heldBy = (v: SlotView) => `${stack.key} slot ${v.slot} holds ${v.ticket}, ${v.agent ?? "which no builder's record names"}${v.agent ? "'s" : ""}`;
  // The session listing is read once, and only when a released slot is in question.
  let listed: { rows?: Session[]; err?: unknown } | undefined;
  const sessions = () => {
    listed ??= (() => {
      try {
        return { rows: local.sessions() };
      } catch (err) {
        return { err };
      }
    })();
    if (listed.err) throw listed.err;
    return listed.rows as Session[];
  };
  const mine = (v: SlotView) => Object.values(item).some((wt) => basename(wt) === v.ticket);
  const inUse = (v: SlotView) => (mine(v) ? null : slotInUse(ws, stack, v, sessions));
  const refuseInUse = (v: SlotView) => {
    const who = inUse(v);
    if (who) die(`${stack.key} slot ${v.slot} is released for ${v.ticket}'s review, but still in use: ${who}. Wait for it, or give the item another slot.`);
  };
  if (want !== undefined) {
    checkSlot(stack, want);
    refuseReserved(ws, stack, want);
    const v = view(want);
    const pin = pinnedTo(want);
    if (agent && pin && pin !== agent) die(`${stack.key} slot ${want} is pinned to ${pin}`);
    if (v.kind === "held" && (agent === null || v.agent !== agent)) die(`${heldBy(v)}. Destroy it first if it is done with.`);
    refuseInUse(v);
    return { slot: want, how: "asked for" };
  }
  if (agent === null) die("give --slot N for a slot of the base branches");
  const open = (n: number) => !stack.reserve.includes(n) && (pinnedTo(n) ?? agent) === agent;
  const holds = (n: number) => Object.entries(reg.slots[String(n)]?.worktrees ?? {}).filter(([r, wt]) => item[r] === wt).map(([r]) => r);
  const existing = slotsOf(stack).filter((n) => open(n) && holds(n).length)
    .sort((a, b) => Number(from !== null && holds(b).includes(from)) - Number(from !== null && holds(a).includes(from)) || a - b);
  if (existing.length) return { slot: existing[0] as number, how: "its slot" };
  const pin = stack.pin[agent];
  if (pin !== undefined) {
    const v = view(pin);
    if (v.kind === "held" && v.agent !== agent) die(`${agent}'s pinned slot: ${heldBy(v)}. Move that item to its own builder's slot first.`);
    refuseInUse(v);
    return { slot: pin, how: "pinned" };
  }
  for (const [kind, how] of [
    ["free", "free"], ["vanished", "reclaimed"], ["released", "taken from an item in review"], ["own", "taken over from the stack's own worktrees"],
  ] as const) {
    const n = slotsOf(stack).find((x) => open(x) && view(x).kind === kind && (kind !== "released" || !inUse(view(x))));
    if (n !== undefined) return { slot: n, how };
  }
  const taken = slotsOf(stack).filter((n) => !stack.reserve.includes(n)).map((n) => {
    const v = view(n);
    const who = v.kind === "released" ? inUse(v) : null;
    return `  slot ${n}: ${describe(v, ws.config.human.name)}${who ? `, but still in use: ${who}` : ""}`;
  });
  return die(`every slot of ${stack.key} open to ${agent} is taken. Free one with \`factory stack destroy --stack ${stack.key} --slot N\`.\n${taken.join("\n")}`);
}

// Each repo's place in the slot: the item's worktree where it has one, else the stack's own. A
// place held by another builder's work is never taken over, unless that work is in review.
export function place(ws: Workspace, stack: Stack, reg: Registry, slot: number, item: Placement, ticket: string | null, agent: string | null): Placement {
  const v = viewSlot(ws, stack, reg, slot);
  const cur = v.kind === "vanished" || (v.kind === "released" && v.ticket !== ticket) ? {} : (v.entry?.worktrees ?? {});
  const own = (r: string) => ownWorktree(ws, stack.key, r, slot);
  const p: Placement = {};
  for (const r of stack.repos) {
    const c = cur[r];
    if (c && c !== item[r] && isDir(c) && !isOwn(ws, stack.key, r, c)) {
      const a = ownerOf(ws, c);
      if (a && a !== agent) die(`${stack.key} slot ${slot}'s ${r} place holds ${c}, which is ${a}'s. Move it into ${a}'s slot first.`);
    }
    p[r] = item[r] ?? (c && isDir(c) && ticket !== null && basename(c) === ticket ? c : own(r));
  }
  return p;
}

// Slots other than the target that hold one of the item's worktrees, each with that repo's place
// handed back to the slot's own worktree. Otherwise the old slot would go on serving the worktree
// against the data of the slot it left.
export function handBacks(ws: Workspace, stack: Stack, reg: Registry, slot: number, item: Placement): Map<number, Placement> {
  const moves = new Map<number, Placement>();
  for (const [k, e] of Object.entries(reg.slots)) {
    const s = Number(k);
    if (s === slot) continue;
    for (const [r, wt] of Object.entries(e.worktrees))
      if (item[r] === wt) moves.set(s, { ...(moves.get(s) ?? e.worktrees), [r]: ownWorktree(ws, stack.key, r, s) });
  }
  return moves;
}

// Create the stack's own worktree, or move it to origin/<base> when that loses nothing.
// Files a tool rewrites just by running, such as a dev server, do not stop an own worktree following
// its base: they are put back before the move rather than counted as someone's changes.
function toolWrittenDirt(wt: string, toolWritten: string[]): { mine: string[]; other: boolean } {
  const paths = git(wt, "status", "--porcelain", "--untracked-files=no").stdout.split("\n").filter(Boolean).map((l) => l.slice(3));
  const isTool = (f: string) => toolWritten.some((t) => (t.endsWith("/") ? f.startsWith(t) : f === t || f.endsWith(`/${t}`)));
  return { mine: paths.filter(isTool), other: paths.some((f) => !isTool(f)) };
}

function ensureOwn(repo: Repo, wt: string, out: Out, toolWritten: string[] = []): void {
  const fetch = () => git(repo.path, ...HTTPS, "fetch", "-q", "origin", repo.base).status === 0;
  const base = `origin/${repo.base}`;
  if (!isDir(wt)) {
    if (!fetch()) out(`  could not fetch ${repo.key}; ${basename(wt)} starts from the ${base} it already has`);
    git(repo.path, "worktree", "prune");
    mkdirSync(dirname(wt), { recursive: true });
    const r = git(repo.path, "worktree", "add", "-q", "--detach", wt, base);
    if (r.status !== 0) die(`could not create ${wt}: ${r.stderr.trim()}`);
    out(`  created ${wt} at ${base}`);
    return;
  }
  if (!registeredWorktrees(repo.path).has(wt)) die(`${wt} exists but is not a git worktree. Remove or rename it, then run up again.`);
  const old = git(wt, "rev-parse", "HEAD").stdout.trim();
  const branch = git(wt, "branch", "--show-current").stdout.trim();
  const dirt = toolWrittenDirt(wt, toolWritten);
  const why = branch ? `it is on branch ${branch}`
    : dirt.other ? "it has uncommitted changes"
    : git(wt, "rev-list", "-1", "HEAD", "--not", "--remotes=origin").stdout.trim() ? "it has commits no origin branch has"
    : "";
  if (why) {
    out(`  ${wt} stays at ${old.slice(0, 8)}, not ${base}: ${why}`);
    return;
  }
  if (!fetch()) out(`  could not fetch ${repo.key}; ${basename(wt)} goes to the ${base} it already has`);
  const target = git(repo.path, "rev-parse", "--verify", "-q", base).stdout.trim();
  if (!target || target === old) return;
  if (dirt.mine.length) git(wt, "checkout", "-q", "--", ...dirt.mine);
  const co = git(wt, "checkout", "-q", "--detach", base);
  if (co.status !== 0) out(`  ${wt} stays at ${old.slice(0, 8)}: checkout of ${base} failed: ${co.stderr.trim()}`);
  else out(`  ${wt} moved from ${old.slice(0, 8)} to ${target.slice(0, 8)}, ${base}`);
}

function ensureOwnAll(ws: Workspace, stack: Stack, slot: number, p: Placement, out: Out): void {
  for (const [r, wt] of Object.entries(p)) if (wt === ownWorktree(ws, stack.key, r, slot)) ensureOwn(repoOf(ws, r), wt, out, ws.config.worktree.toolWritten);
}

function mustRun(ws: Workspace, stack: Stack, slot: number, p: Placement, verb: "up" | "down" | "destroy", after = "", args: string[] = []): void {
  const r = callScript(ws, stack, slot, p, verb, true, args);
  if (r.status !== 0) die(failed(stack, slot, verb, r) + after);
}

// ---------------------------------------------------------------- the verbs

export interface Where {
  cwd: string;
  stack?: string;
  slot?: number;
  // After `--`: passed to the verb on the slot asked for, never to the calls the engine makes on
  // other slots' behalf, such as a reclaim or a hand-back.
  args?: string[];
}

// Bring up the slot of the work item whose worktree `cwd` is, or with --slot and no worktree, a
// slot of the stack's own worktrees on the base branches.
export function stackUp(ws: Workspace, w: Where, out: Out = console.log): void {
  const at = callerAt(ws, w.cwd);
  if (at?.checkout && w.slot === undefined)
    die(`${at.wt} is ${ws.config.human.name}'s checkout, not a work item's worktree. Give --slot N for a slot of the base branches.`);
  const caller = at && !at.checkout ? at : null;
  // An assistant's item (release messaging's screenshots, an old-code "before" stack) gets a slot only
  // when it names one. The named slot goes through the same refusals as any: never the reserved slot,
  // never one pinned to a builder, never one holding another item's work in progress; a slot of an
  // item in review is taken as a builder would take it.
  let assistant = false;
  if (caller) {
    const ag = ws.config.agents.find((a) => a.name === caller.agent);
    if (!caller.agent) die(`${caller.wt} is no builder's: state/${caller.ticket}.json is missing or names no agent. A slot goes only to a builder's work item.`);
    assistant = ag?.role === "assistant";
    if (!ag || (ag.role !== "builder" && !assistant)) die(`${caller.ticket} is recorded to ${caller.agent}, who is not a builder`);
    if (assistant && w.slot === undefined)
      die(`${caller.ticket} is recorded to ${caller.agent}, an assistant: name the slot with --slot N, one no builder's work in progress holds (\`factory stack status\`)`);
  } else if (w.slot === undefined) die("run `factory stack up` from a work item's worktree, or give --slot N for a slot of the base branches");
  const stack = stackFor(ws, w.stack, caller);
  const item = caller ? itemWorktrees(ws, stack, caller) : {};
  const { slot, placement } = withLock(ws, stack.key, out, () => {
    const reg = loadRegistry(ws, stack.key);
    const choice = allocate(ws, stack, reg, item, caller?.repo ?? null, caller?.agent ?? null, w.slot);
    const n = choice.slot;
    const v = viewSlot(ws, stack, reg, n);
    const plan = place(ws, stack, reg, n, item, caller?.ticket ?? null, caller?.agent ?? null);
    out(`${stack.key} slot ${n} (${choice.how}): ${showPlacement(plan)}`);
    if (v.kind === "vanished") {
      out(`  reclaiming slot ${n}: its worktree was removed, so destroy drops what it left`);
      mustRun(ws, stack, n, v.entry!.worktrees, "destroy");
      delete reg.slots[String(n)];
      saveRegistry(ws, stack.key, reg);
    }
    if (v.kind === "released" && v.ticket === caller?.ticket) out(`  ${v.ticket} takes back the slot it released for review`);
    else if (v.kind === "released") {
      out(`  taking slot ${n} from ${v.ticket}, which is in review: destroy drops its data, and its worktree is kept`);
      mustRun(ws, stack, n, v.entry!.worktrees, "destroy");
      delete reg.slots[String(n)];
      saveRegistry(ws, stack.key, reg);
    }
    for (const [s, back] of handBacks(ws, stack, reg, n, item)) {
      const e = reg.slots[String(s)] as SlotEntry;
      out(`  slot ${s} takes back its own worktree: ${showPlacement(back)}`);
      mustRun(ws, stack, s, e.worktrees, "down");
      ensureOwnAll(ws, stack, s, back, out);
      reg.slots[String(s)] = { created: e.created, worktrees: back };
      saveRegistry(ws, stack.key, reg);
      mustRun(ws, stack, s, back, "up", `\nslot ${s} did not come back up on its own worktrees`);
    }
    const prev = reg.slots[String(n)];
    if (prev && !samePlacement(prev.worktrees, plan)) mustRun(ws, stack, n, prev.worktrees, "down");
    ensureOwnAll(ws, stack, n, plan, out);
    reg.slots[String(n)] = { created: prev?.created ?? now(), worktrees: plan };
    saveRegistry(ws, stack.key, reg);
    exportStacks(ws);
    if (assistant && caller) {
      const rec = loadRec(ws, caller.ticket);
      if (rec) {
        rec.assistant_slot = { agent: caller.agent as string, stack: stack.key, slot: n, at: now() };
        saveRec(ws, rec);
        out(`  ${caller.ticket} records that ${caller.agent}, an assistant, holds ${stack.key} slot ${n}`);
      }
    }
    return { slot: n, placement: plan };
  });
  mustRun(ws, stack, slot, placement, "up", `\nThe slot stays placed. Fix it and run up again, or free it with \`factory stack destroy\`.`, w.args);
  const u = callScript(ws, stack, slot, placement, "url");
  out(`${stack.key} slot ${slot} up${u.status === 0 && u.stdout.trim() ? `: ${u.stdout.trim()}` : ""}`);
}

interface Resolved {
  stack: Stack;
  slot: number;
  caller: Caller | null;
}

// --slot N, or the slot holding the worktree `cwd` is in.
function resolveSlot(ws: Workspace, w: Where): Resolved {
  const at = callerAt(ws, w.cwd);
  const caller = at && !at.checkout ? at : null;
  const stack = stackFor(ws, w.stack, caller);
  if (w.slot !== undefined) {
    checkSlot(stack, w.slot);
    return { stack, slot: w.slot, caller };
  }
  if (!caller) die("give --slot N, or run it from a worktree that holds a slot");
  const reg = loadRegistry(ws, stack.key);
  const hit = Object.entries(reg.slots).find(([, e]) => Object.values(e.worktrees).includes(caller.wt));
  if (!hit) die(`${caller.wt} holds no slot of ${stack.key}; \`factory stack up\` gives it one`);
  return { stack, slot: Number(hit[0]), caller };
}

// A builder acts on its own slot, or on one no builder holds.
function refuseOthers(ws: Workspace, r: Resolved, reg: Registry): void {
  refuseReserved(ws, r.stack, r.slot);
  const v = viewSlot(ws, r.stack, reg, r.slot);
  if (r.caller?.agent && v.kind === "held" && v.agent !== r.caller.agent)
    die(`${r.stack.key} slot ${r.slot} holds ${v.ticket}, ${v.agent ?? "no builder"}'s, not ${r.caller.agent}'s`);
}

export function stackDown(ws: Workspace, w: Where, out: Out = console.log): void {
  const r = resolveSlot(ws, w);
  const reg = loadRegistry(ws, r.stack.key);
  refuseOthers(ws, r, reg);
  const e = reg.slots[String(r.slot)];
  if (!e) die(`${r.stack.key} slot ${r.slot} is free; nothing runs there`);
  mustRun(ws, r.stack, r.slot, e.worktrees, "down", "", w.args);
  out(`${r.stack.key} slot ${r.slot} down. Its data is kept; \`factory stack up\` brings it back.`);
}

export function stackDestroy(ws: Workspace, w: Where, out: Out = console.log): void {
  const r = resolveSlot(ws, w);
  withLock(ws, r.stack.key, out, () => {
    const reg = loadRegistry(ws, r.stack.key);
    refuseOthers(ws, r, reg);
    const held = reg.slots[String(r.slot)]?.worktrees ?? {};
    mustRun(ws, r.stack, r.slot, held, "destroy", "", w.args);
    delete reg.slots[String(r.slot)];
    saveRegistry(ws, r.stack.key, reg);
    exportStacks(ws);
    // An assistant's hold on the slot ends with it.
    for (const ticket of new Set(Object.values(held).map((wt) => basename(wt)))) {
      const rec = loadRec(ws, ticket);
      if (rec?.assistant_slot && rec.assistant_slot.stack === r.stack.key && rec.assistant_slot.slot === r.slot) {
        rec.assistant_slot = null;
        saveRec(ws, rec);
      }
    }
  });
  out(`${r.stack.key} slot ${r.slot} destroyed and free. Its worktrees are kept.`);
}

// An item gone to review gives up its slots without stopping them: each stays up on its worktrees,
// with its data, until another item's up takes it (a destroy, then that item's up). A fix round's
// up from the item's worktree takes it back if nobody has.
export function releaseForReview(ws: Workspace, ticket: string, out: Out = console.log): void {
  let changed = false;
  for (const stack of Object.values(ws.config.stacks)) {
    if (!stack.script) continue;
    const ours = (reg: Registry) => Object.keys(reg.slots).filter((k) => {
      const e = reg.slots[k] as SlotEntry;
      return !e.released && !stack.reserve.includes(Number(k)) &&
        Object.entries(e.worktrees).some(([r, wt]) => basename(wt) === ticket && !isOwn(ws, stack.key, r, wt));
    });
    if (!ours(loadRegistry(ws, stack.key)).length) continue;
    withLock(ws, stack.key, out, () => {
      const reg = loadRegistry(ws, stack.key);
      for (const k of ours(reg)) {
        (reg.slots[k] as SlotEntry).released = now();
        out(`${stack.key} slot ${k} released: ${ticket} is in review. It stays up until another item's \`factory stack up\` takes it; ` +
          `a fix round's \`factory stack up\` takes it back.`);
      }
      saveRegistry(ws, stack.key, reg);
    });
    changed = true;
  }
  if (changed) exportStacks(ws);
}

export function stackUrl(ws: Workspace, w: Where, out: Out = console.log): void {
  const r = resolveSlot(ws, w);
  const res = callScript(ws, r.stack, r.slot, placementOf(ws, r.stack, loadRegistry(ws, r.stack.key), r.slot), "url");
  if (res.status !== 0) die(failed(r.stack, r.slot, "url", res));
  out(res.stdout.trim());
}

// ---------------------------------------------------------------- status and the board's export

export interface Site {
  stack: string;
  slot: number;
  name: string;
  worktree: string;
  url: string;
  health: string;
}

function parseStatusSites(stdout: string, stack: Stack, slot: number, p: Placement): Site[] {
  const sites: Site[] = [];
  for (const line of stdout.split("\n")) {
    const [name, url, health] = line.split("\t").map((f) => f.trim());
    if (!name || !url || name.startsWith("#")) continue;
    // a site named after a repo is that repo's worktree; any other is the stack's first repo's
    const worktree = p[name] ?? p[stack.repos[0] as string] ?? "-";
    sites.push({ stack: stack.key, slot, name, worktree, url, health: health || url });
  }
  return sites;
}

function sitesOf(ws: Workspace, stack: Stack, reg: Registry, slot: number, warn: Out): Site[] {
  const p = placementOf(ws, stack, reg, slot);
  const r = callScript(ws, stack, slot, p, "status");
  if (r.status !== 0) {
    warn(failed(stack, slot, "status", r));
    return [];
  }
  return parseStatusSites(r.stdout, stack, slot, p);
}

// Like sitesOf, but a slot whose script lists no web site still gets one row, so the slot shows on
// the board. The events stack is a Firebase emulator plus an Android AVD with no HTTP URL to open,
// so its status prints prose rather than `name<TAB>url<TAB>health` lines and sitesOf returns none.
// The "-" health marks the row non-web: the board never probes it and shows no up/down, only the
// slot's state. The note is the script's own status line, the same text `factory stack status`
// prints, or the slot's state when the script says nothing.
function slotSites(ws: Workspace, stack: Stack, reg: Registry, slot: number, warn: Out): Site[] {
  const p = placementOf(ws, stack, reg, slot);
  const r = callScript(ws, stack, slot, p, "status");
  if (r.status !== 0) warn(failed(stack, slot, "status", r));
  const web = r.status === 0 ? parseStatusSites(r.stdout, stack, slot, p) : [];
  if (web.length) return web;
  const note =
    (r.status === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).join("; ") : "") ||
    describe(viewSlot(ws, stack, reg, slot), ws.config.human.name);
  const worktree = p[stack.repos[0] as string] ?? "-";
  return [{ stack: stack.key, slot, name: stack.key, worktree, url: note, health: "-" }];
}

// Every slot of every stack with a script, one row per site, for the board: stack, slot, name,
// worktree ("-" for a free slot), url, health url.
// With no script there is no file, since the board shows a panel whenever the file exists.
export function exportStacks(ws: Workspace, warn: Out = console.error): Site[] {
  const sites: Site[] = [];
  if (!Object.values(ws.config.stacks).some((s) => s.script)) {
    rmSync(stacksFile(ws), { force: true });
    return sites;
  }
  for (const stack of Object.values(ws.config.stacks)) {
    if (!stack.script) continue;
    const reg = loadRegistry(ws, stack.key);
    for (const n of slotsOf(stack)) sites.push(...slotSites(ws, stack, reg, n, warn));
  }
  const clean = (s: string | number) => String(s).replace(/[\t\r\n]/g, " ");
  const text = sites.map((s) => [s.stack, s.slot, s.name, s.worktree, s.url, s.health].map(clean).join("\t") + "\n").join("");
  const f = stacksFile(ws);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f + ".tmp", text);
  renameSync(f + ".tmp", f);
  return sites;
}

export function stackStatus(ws: Workspace, w: Where, out: Out = console.log): void {
  if (w.slot !== undefined) {
    const r = resolveSlot(ws, w);
    for (const s of sitesOf(ws, r.stack, loadRegistry(ws, r.stack.key), r.slot, console.error)) out(`${s.name}\t${s.url}\t${s.health}`);
    return;
  }
  const keys = w.stack ? [stackFor(ws, w.stack, null).key] : Object.keys(ws.config.stacks);
  const sites = exportStacks(ws);
  if (!keys.length) out("no stacks in factory.toml");
  for (const key of keys) {
    const stack = ws.config.stacks[key] as Stack;
    const reg = loadRegistry(ws, key);
    out(`${key}${stack.script ? "" : " (no script)"}`);
    for (const n of slotsOf(stack)) {
      const v = viewSlot(ws, stack, reg, n);
      const p = v.entry ? `  ${showPlacement(v.entry.worktrees)}` : "";
      out(`  slot ${n}  ${describe(v, ws.config.human.name)}${p}`);
      for (const s of sites.filter((x) => x.stack === key && x.slot === n)) out(`    ${s.name.padEnd(10)} ${s.url}`);
    }
  }
}

// The stack's own needs on the machine, asked of every slot, since hostnames and ports differ per
// slot. A check that reads the same for every slot is printed once.
export function stackDoctor(ws: Workspace, w: Where): { lines: string[]; ok: boolean } {
  const lines: string[] = [];
  let ok = true;
  const keys = w.stack ? [stackFor(ws, w.stack, null).key] : Object.keys(ws.config.stacks);
  for (const key of keys) {
    const stack = ws.config.stacks[key] as Stack;
    if (!stack.script) continue;
    const reg = loadRegistry(ws, key);
    const seen = new Set<string>();
    for (const n of w.slot !== undefined ? [w.slot] : slotsOf(stack)) {
      checkSlot(stack, n);
      const r = callScript(ws, stack, n, placementOf(ws, stack, reg, n), "doctor");
      const said = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
      if (r.status !== 0 && !said.some((l) => l.startsWith("MISSING"))) said.push(`MISSING ${failed(stack, n, "doctor", r).replace(/\n/g, " ")}`);
      for (const l of said) {
        if (l.startsWith("MISSING")) ok = false;
        if (!seen.has(l)) lines.push(`${key}: ${l}`);
        seen.add(l);
      }
    }
  }
  return { lines, ok };
}

// ---------------------------------------------------------------- boot

// `factory up` brings back every slot whose sites do not answer, so a reboot needs nobody to start
// each stack by hand. A reserved slot is the human's own checkouts, so it is left alone unless
// human.start_own_stack says otherwise. It runs detached, since one up can take minutes.
// A slot that answers costs one probe, and boot never runs anything but `up`.
export const bootLog = (ws: Workspace) => join(ws.logsDir, "stacks", "boot.log");
const bootLock = (ws: Workspace) => join(ws.logsDir, "stacks", "boot.lock");
const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

export function startBoot(ws: Workspace): string | null {
  if (!Object.values(ws.config.stacks).some((s) => s.script)) return null;
  mkdirSync(dirname(bootLog(ws)), { recursive: true });
  const log = openSync(bootLog(ws), "a");
  try {
    spawn(process.execPath, [CLI, "--workspace", ws.dir, "stack", "boot"], { cwd: ws.dir, detached: true, stdio: ["ignore", log, log] }).unref();
  } finally {
    closeSync(log);
  }
  return bootLog(ws);
}

// The pid of another boot holding the lock, or null once this one holds it. A lock that names a
// pid the machine has given to a newer process since, as it will after a reboot, is removed.
export function holdBootLock(ws: Workspace, holderOf = lockHolder): number | null {
  const p = bootLock(ws);
  mkdirSync(dirname(p), { recursive: true });
  for (const end = Date.now() + 60_000; ;) {
    try {
      writePidFile(p, process.pid, "wx");
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const holder = holderOf(p);
    if (holder === "gone") continue;
    if (holder === "busy") {
      if (Date.now() > end) die(`${p} has named no pid for a minute: remove it if no boot is running`);
      sleep(50);
      continue;
    }
    if (holder !== "stale" && holder !== process.pid) return holder;
    rmSync(p, { force: true });
  }
}

export async function stackBoot(ws: Workspace, o: { waitS: number }, out: Out = console.log): Promise<number> {
  const say: Out = (l) => out(`${now()} ${l}`);
  const holder = holdBootLock(ws);
  if (holder !== null) {
    say(`another boot is running, pid ${holder}`);
    return 0;
  }
  try {
    // A stack script that runs containers fails on every slot until the runtime answers, which
    // after a login can take a while. A machine without docker has nothing to wait for.
    let told = false;
    for (const end = Date.now() + o.waitS * 1000; ;) {
      const r = run("docker", ["info"], { timeout: 30_000 });
      if (r.status === 0 || r.status === 127) break;
      if (Date.now() >= end) {
        say(`Docker did not answer within ${o.waitS} s; no stack was checked`);
        return 1;
      }
      if (!told) say("waiting for Docker");
      told = true;
      await delay(Math.min(5000, Math.max(0, end - Date.now())));
    }
    for (const stack of Object.values(ws.config.stacks)) {
      if (!stack.script) continue;
      for (const n of slotsOf(stack)) {
        const name = `${stack.key} slot ${n}`;
        const reg = loadRegistry(ws, stack.key);
        const v = viewSlot(ws, stack, reg, n);
        if (v.kind === "free" || v.kind === "vanished") {
          say(`${name}: ${describe(v, ws.config.human.name)}; nothing to bring up`);
          continue;
        }
        if (v.kind === "reserved" && !ws.config.human.startOwnStack) {
          say(`${name}: ${describe(v, ws.config.human.name)}; left alone, as human.start_own_stack is off`);
          continue;
        }
        const sites = sitesOf(ws, stack, reg, n, say);
        const answers = await probeAll(sites.map((s) => s.health));
        const down = sites.filter((_, i) => !answers[i]!.up).map((s) => s.name);
        if (!down.length) {
          say(`${name}: answers${sites.length ? ` (${sites.map((s) => s.name).join(", ")})` : ""}`);
          continue;
        }
        const p = placementOf(ws, stack, reg, n);
        say(`${name}: ${down.join(", ")} not answering; bringing it up on ${showPlacement(p)}`);
        const r = callScript(ws, stack, n, p, "up", true);
        say(r.status === 0 ? `${name} up` : failed(stack, n, "up", r));
      }
    }
    say("every slot checked");
    return 0;
  } finally {
    rmSync(bootLock(ws), { force: true });
  }
}
