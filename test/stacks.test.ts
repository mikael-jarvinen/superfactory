import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { stacksFile } from "../src/board/server.js";
import { leftWork, reviewOnly } from "../src/fleet.js";
import { allRecs, loadRec, saveRec, transition } from "../src/state.js";
import { alive, currentBoot, living, lockHolder, processStart, readPidFile, stopDetached, writePidFile } from "../src/stacks/process.js";
import { run } from "../src/util.js";
import { holdBootLock, releaseForReview, slotless, withLock } from "../src/stacks/engine.js";
import { ensureWorktree, git } from "../src/worktree.js";
import { openWorkspace, type Workspace } from "../src/workspace.js";
import { CLI, factory, mainReads, tempWorkspace } from "./helpers.js";

const SCRIPT = fileURLToPath(new URL("../../test/fixtures/stack.sh", import.meta.url));

const TOML = `
[human]
name = "Alex"

[paths]
repos = "repos"

[repos.web]
remote = "acme/web"

[repos.api]
remote = "acme/api"

[stacks.app]
repos = ["web", "api"]
slots = 2
reserve = [0]
pin = { bea = 1, dan = 2 }
script = "${SCRIPT}"

[stacks.solo]
repos = ["web"]
slots = 2
reserve = [0]
script = "${SCRIPT}"

[roles.lead]
cwd = "lead"
settings = "lead"

[roles.builder]
settings = "builder"

[[agents]]
name = "ada"
role = "lead"

[[agents]]
name = "bea"
role = "builder"
stack = "app"

[[agents]]
name = "dan"
role = "builder"
stack = "app"

[[agents]]
name = "eve"
role = "builder"
stack = "solo"

[[agents]]
name = "fay"
role = "builder"
stack = "solo"

[roles.assistant]
cwd = "assistants"
settings = "assistant"

[[agents]]
name = "val"
role = "assistant"

[tracker]
kind = "none"
key_pattern = '^[A-Z]+-\\d+$'
`;

const must = (dir: string, ...args: string[]) => {
  const r = git(dir, ...args);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// A workspace whose repos are real clones of local origins, so worktrees and fetches are real.
function setup(): { dir: string; ws: Workspace; wt: (repo: string, ticket: string, agent: string) => string } {
  const dir = tempWorkspace(TOML);
  after(() => rmSync(dir, { recursive: true, force: true }));
  for (const r of ["web", "api"]) {
    const origin = join(dir, "origins", `${r}.git`);
    const clone = join(dir, "repos", r);
    mkdirSync(join(dir, "origins"), { recursive: true });
    must(dir, "init", "-q", "--bare", "-b", "main", origin);
    must(dir, "clone", "-q", origin, clone);
    must(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start");
    must(clone, "push", "-q", "origin", "HEAD:main");
  }
  const ws = openWorkspace(dir);
  const wt = (repo: string, ticket: string, agent: string) => {
    if (!loadRec(ws, ticket)) transition(ws, ticket, "building", { agent }, () => {});
    return ensureWorktree(join(dir, "repos", repo), ticket, "main").wt;
  };
  return { dir, ws, wt };
}

// The verbs that change a slot, in the order the script saw them; url, status and doctor are reads.
function calls(dir: string): string[] {
  const f = join(dir, "calls.log");
  const lines = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => /^(up|down|destroy) /.test(l)) : [];
  rmSync(f, { force: true });
  return lines;
}

function ok(r: { status: number; stdout: string; stderr: string }, what: string): string {
  assert.equal(r.status, 0, `${what}: ${r.stderr}${r.stdout}`);
  return r.stdout;
}

test("stack placement across repos, and the hand-back when an item changes slot", () => {
  const { dir, ws, wt } = setup();
  const up = (cwd: string, ...args: string[]) => factory(dir, ["stack", "up", ...args], { cwd });

  // dan's item in one repo: its pinned slot, with the stack's own worktree in the other repo's place
  const web2 = wt("web", "APP-2", "dan");
  assert.match(ok(up(web2), "first up"), /app slot 2 \(pinned\): web=APP-2 api=app-s2\n[\s\S]*app slot 2 up: http:\/\/app-2\.test/);
  assert.deepEqual(calls(dir), ["up app 2 web=APP-2 api=app-s2"]);
  const own = join(dir, "repos", "api", ".claude", "worktrees", "app-s2");
  assert.equal(must(own, "rev-parse", "HEAD"), must(join(dir, "repos", "api"), "rev-parse", "origin/main"));
  assert.equal(git(own, "symbolic-ref", "-q", "HEAD").status, 1, "the stack's own worktree is detached");
  const env = readFileSync(join(ws.stateDir, "stacks", "app", "2", "env.up"), "utf8");
  assert.match(env, new RegExp(`^FACTORY_CHECKOUT_API=${join(dir, "repos", "api")}$`, "m"));
  assert.match(env, new RegExp(`^FACTORY_LOG_DIR=${join(dir, "logs", "stacks", "app", "2")}$`, "m"));
  assert.match(env, /^FACTORY_STACK=app$/m);

  // the same item's worktree in the other repo, found by its name, takes the place over
  const api2 = wt("api", "APP-2", "dan");
  assert.match(ok(up(api2), "second repo"), /app slot 2 \(its slot\): web=APP-2 api=APP-2/);
  assert.deepEqual(calls(dir), ["down app 2 web=APP-2 api=app-s2", "up app 2 web=APP-2 api=APP-2"]);

  // Handed to bea: dan's pinned slot is no longer the item's, so it moves to bea's, and slot 2 gets
  // its own worktrees back and comes up on them before the item comes up in slot 1.
  saveRec(ws, { ...loadRec(ws, "APP-2")!, agent: "bea" });
  assert.match(ok(up(web2), "reassigned"), /app slot 1 \(pinned\): web=APP-2 api=APP-2/);
  assert.deepEqual(calls(dir), [
    "down app 2 web=APP-2 api=APP-2",
    "up app 2 web=app-s2 api=app-s2",
    "up app 1 web=APP-2 api=APP-2",
  ]);
  const reg = JSON.parse(readFileSync(join(ws.stateDir, "stacks", "app.json"), "utf8"));
  assert.deepEqual(Object.keys(reg.slots).sort(), ["1", "2"]);
  assert.equal(reg.slots["1"].worktrees.api, api2);

  // the guards: another builder's pinned slot, a worktree no record names, the reserved slot, the
  // human's checkout, and another builder's slot for destroy
  const web3 = wt("web", "APP-3", "dan");
  assert.match(up(web3, "--slot", "1").stderr, /slot 1 is pinned to bea/);
  const stray = ensureWorktree(join(dir, "repos", "web"), "APP-9", "main").wt;
  assert.match(up(stray).stderr, /is no builder's: state\/APP-9\.json is missing/);
  assert.match(up(dir, "--stack", "app", "--slot", "0").stderr, /slot 0 is reserved: it is Alex's own/);
  assert.match(up(join(dir, "repos", "web")).stderr, /is Alex's checkout/);
  assert.match(factory(dir, ["stack", "destroy", "--slot", "1"], { cwd: web3 }).stderr, /slot 1 holds APP-2, bea's, not dan's/);
  assert.deepEqual(calls(dir), []);

  // the board's export: every slot, a site per row, a site named after a repo showing its worktree
  const rows = readFileSync(stacksFile(ws), "utf8").trimEnd().split("\n").map((l) => l.split("\t"));
  assert.ok(rows.every((r) => r.length === 6));
  const row = (stack: string, slot: string, name: string) => rows.find((r) => r[0] === stack && r[1] === slot && r[2] === name);
  assert.deepEqual(row("app", "1", "api"), ["app", "1", "api", api2, "http://api.app-1.test", "http://api.app-1.test"]);
  assert.deepEqual(row("app", "1", "web"), ["app", "1", "web", web2, "http://web.app-1.test", "http://web.app-1.test/up"]);
  assert.equal(row("app", "0", "web")?.[3], join(dir, "repos", "web"), "the reserved slot shows the human's checkout");
  assert.equal(row("solo", "1", "web")?.[3], "-", "a free slot has no worktree");

  const doc = factory(dir, ["stack", "doctor", "--stack", "app"]);
  assert.equal(doc.status, 1);
  assert.equal(doc.stdout, "app: ok container runtime\napp: MISSING web.app-2.test resolving [fix: add it to /etc/hosts]\n",
    "a check that reads the same for every slot is printed once");
});

// A destroyed slot keeps its worktrees, and what the last up wrote into them still names the slot's
// project, which the next item placed there reuses. Dispatch says so for a worktree that holds no slot.
test("a worktree whose slot was destroyed is named as holding none", () => {
  const { dir, ws, wt } = setup();
  const web1 = wt("web", "APP-1", "eve");
  assert.equal(slotless(ws, "solo", "APP-1", web1)?.startsWith("APP-1's worktree holds no solo stack slot"), true, "never placed");
  ok(factory(dir, ["stack", "up"], { cwd: web1 }), "up");
  assert.equal(slotless(ws, "solo", "APP-1", web1), null, "it holds slot 1");
  ok(factory(dir, ["stack", "destroy"], { cwd: web1 }), "destroy");
  const web2 = wt("web", "APP-2", "fay");
  assert.match(ok(factory(dir, ["stack", "up"], { cwd: web2 }), "the next item"), /solo slot 1 \(free\)/);
  assert.match(slotless(ws, "solo", "APP-1", web1) ?? "", /Run `factory stack up` before anything that uses the stack's containers/,
    "slot 1 now runs APP-2, so APP-1's worktree holds none");
  assert.equal(slotless(ws, "solo", "APP-2", web2), null);
  assert.equal(slotless(ws, "none-such", "APP-1", web1), null, "a stack the config does not run");
});

// A ticket already in review reserves no stack or agent. The slot stays up for the review until
// another item needs it; a fix round takes it back if it is still there.
test("an item in review releases its slot: still up, taken back by its fix round, else taken by the next item", () => {
  const { dir, ws, wt } = setup();
  const up = (cwd: string) => factory(dir, ["stack", "up"], { cwd });
  const state = (...a: string[]) => ok(factory(dir, ["state", ...a]), `state ${a.join(" ")}`);
  const toReview = (k: string) => {
    if (!loadRec(ws, k)?.pr) state(k, "pr-open", "--pr", "acme/web#1", "--head", "abc1234");
    state(k, "agent-review", "--evidence", "x");
    state(k, "gate", "--evidence", "x");
    return state(k, "your-review", "--reviewed", "abc1234");
  };
  const reg = () => JSON.parse(readFileSync(join(ws.stateDir, "stacks", "solo.json"), "utf8")).slots;
  const web1 = wt("web", "A-1", "eve");
  ok(up(web1), "A-1");
  calls(dir);

  assert.match(toReview("A-1"), /solo slot 1 released: A-1 is in review\. It stays up/);
  assert.deepEqual(calls(dir), [], "nothing is stopped or destroyed: the slot stays up for the review");
  assert.ok(reg()["1"].released);
  assert.match(slotless(ws, "solo", "A-1", web1) ?? "", /was released when it went to review[\s\S]*Run `factory stack up`/);
  assert.match(ok(factory(dir, ["stack", "status", "--stack", "solo"]), "status"), /slot 1 {2}A-1 is in review and still up; the next up takes it/);
  assert.doesNotMatch(state("A-1", "colleague-review", "--evidence", "x"), /released/, "an item already released is not released again");

  // the fix round's up takes its slot back, as it left it
  state("A-1", "fixing");
  assert.match(ok(up(web1), "fix round"), /solo slot 1 \(its slot\): web=A-1\n {2}A-1 takes back the slot it released for review/);
  assert.deepEqual(calls(dir), ["up solo 1 web=A-1 api=-"]);
  assert.equal(reg()["1"].released, undefined);
  assert.equal(slotless(ws, "solo", "A-1", web1), null);

  // in review again: a free slot goes first, and only then the released one, destroyed for the next item
  toReview("A-1");
  assert.match(ok(up(wt("web", "A-2", "fay")), "A-2"), /solo slot 2 \(free\)/);
  assert.match(ok(up(wt("web", "A-3", "fay")), "A-3"),
    /solo slot 1 \(taken from an item in review\): web=A-3\n {2}taking slot 1 from A-1, which is in review: destroy drops its data/);
  assert.deepEqual(calls(dir), ["up solo 2 web=A-2 api=-", "destroy solo 1 web=A-1 api=-", "up solo 1 web=A-3 api=-"]);
  assert.ok(existsSync(web1), "A-1's worktree is kept");
  assert.match(slotless(ws, "solo", "A-1", web1) ?? "", /holds no solo stack slot[\s\S]*Run `factory stack up`/);

  // a fix round with every slot held by work in progress gets none, and takes nobody's
  state("A-1", "fixing");
  assert.match(up(web1).stderr, /every slot of solo open to eve is taken/);
  assert.deepEqual(calls(dir), []);
});

// Another item's up must not take a released slot while its builder is still testing on it. A
// released slot is refused while its item is back at work or a session is working in its worktree,
// and the refusal names who.
test("a released slot still in use is not taken, and the refusal says who uses it", () => {
  const { dir, ws, wt } = setup();
  const up = (cwd: string, ...a: string[]) => factory(dir, ["stack", "up", ...a], { cwd });
  const state = (...a: string[]) => ok(factory(dir, ["state", ...a]), `state ${a.join(" ")}`);
  const web1 = wt("web", "A-1", "eve");
  ok(up(web1), "A-1");
  ok(up(wt("web", "A-2", "fay")), "A-2");
  state("A-1", "pr-open", "--pr", "acme/web#1", "--head", "abc1234");
  for (const s of ["agent-review", "gate"]) state("A-1", s, "--evidence", "x");
  state("A-1", "your-review", "--reviewed", "abc1234");
  const a3 = wt("web", "A-3", "fay");
  calls(dir);

  // its item is back in a fix round that has not run up yet
  state("A-1", "fixing");
  let r = up(a3);
  assert.match(r.stderr, /slot 1: A-1 is in review and still up; the next up takes it, but still in use: A-1 is fixing again, eve's/);
  assert.match(up(a3, "--slot", "1").stderr, /solo slot 1 is released for A-1's review, but still in use: A-1 is fixing again, eve's/);

  // in review, with eve's session working in its worktree
  state("A-1", "gate", "--evidence", "x");
  state("A-1", "your-review", "--reviewed", "abc1234");
  const listing = (st: string) => writeFileSync(join(dir, "live.json"),
    JSON.stringify([{ id: "s1", name: "eve", kind: "background", state: st, pid: process.pid, cwd: `${web1}/` }]));
  writeFileSync(join(dir, "bin", "claude"), `#!/bin/sh\n[ "$1" = agents ] && cat ${join(dir, "live.json")} && exit 0\nexit 1\n`);
  listing("working");
  r = up(a3);
  assert.match(r.stderr, /but still in use: eve's session is working in A-1/);
  assert.deepEqual(calls(dir), [], "nothing is destroyed while it is in use");

  // once that session is done, the next up takes the slot
  listing("done");
  assert.match(ok(up(a3), "A-3"), /solo slot 1 \(taken from an item in review\): web=A-3/);
  assert.deepEqual(calls(dir), ["destroy solo 1 web=A-1 api=-", "up solo 1 web=A-3 api=-"]);
});

// Dispatching a new item stops a session whose item is in review, with the checks `factory stop` makes.
test("a builder whose only items are in review is free, and stopping it loses nothing", () => {
  const { dir, ws, wt } = setup();
  const web1 = wt("web", "A-1", "eve");
  const state = (...a: string[]) => ok(factory(dir, ["state", ...a]), `state ${a.join(" ")}`);
  state("A-1", "pr-open", "--pr", "acme/web#1", "--head", "abc1234");
  state("A-1", "agent-review", "--evidence", "x");
  state("A-1", "gate", "--evidence", "x");
  state("A-1", "your-review", "--reviewed", "abc1234");
  wt("web", "A-2", "fay");
  assert.deepEqual(reviewOnly(allRecs(ws), "eve").map((r) => r.ticket), ["A-1"]);
  assert.deepEqual(reviewOnly(allRecs(ws), "fay"), [], "fay is building A-2");
  const st = ok(factory(dir, ["status"]), "status");
  assert.match(st, /^ {2}eve +builder +not running {2}-- free: A-1 is your-review$/m);
  assert.match(st, /^ {2}fay +builder +not running$/m);

  assert.equal(leftWork(ws, "eve", web1), null, "no commits of its own yet");
  const gone = leftWork(ws, "eve", join(web1, "gone")) ?? "";
  assert.match(gone, /eve's worktree .*gone could not be read \(git status exited 128: .*\), so what stopping it would lose is unknown/);
  assert.doesNotMatch(gone, /uncommitted/);
  writeFileSync(join(web1, "change.txt"), "x\n");
  assert.match(leftWork(ws, "eve", web1) ?? "", /eve's worktree .* has uncommitted changes: change\.txt/);
  must(web1, "add", "change.txt");
  must(web1, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change");
  assert.match(leftWork(ws, "eve", web1) ?? "", /eve's branch in .* is not fully pushed/);
  must(web1, "push", "-q", "origin", "A-1");
  assert.equal(leftWork(ws, "eve", web1), null);
});

// The order: its own slot, then free, then vanished (reclaimed by destroy), then the stack's own.
test("allocation order, reclaiming a removed worktree, and taking over the stack's own slot", () => {
  const { dir, wt } = setup();
  const up = (cwd: string, ...args: string[]) => factory(dir, ["stack", "up", ...args], { cwd });
  const removed = wt("web", "A-1", "eve");
  ok(up(removed), "A-1");
  assert.match(ok(up(removed), "A-1 again"), /solo slot 1 \(its slot\)/);
  assert.deepEqual(calls(dir), ["up solo 1 web=A-1 api=-", "up solo 1 web=A-1 api=-"], "an unchanged slot is not taken down first");

  must(join(dir, "repos", "web"), "worktree", "remove", "--force", removed);
  assert.match(ok(up(wt("web", "A-2", "fay")), "A-2"), /solo slot 2 \(free\)/, "a free slot before a vanished one");
  const a3 = wt("web", "A-3", "eve");
  // what follows -- goes to the up asked for, word by word, and not to the reclaim the engine runs first
  assert.match(ok(up(a3, "--", "--rebuild", "two words"), "A-3"), /solo slot 1 \(reclaimed\)/);
  assert.match(up(wt("web", "A-4", "fay")).stderr, /every slot of solo open to fay is taken/);
  assert.deepEqual(calls(dir), ["up solo 2 web=A-2 api=-", "destroy solo 1 web=A-1 api=-", "up solo 1 web=A-3 api=- args=--rebuild|two words"]);

  ok(factory(dir, ["stack", "destroy", "--stack", "solo", "--slot", "2"]), "destroy");
  assert.match(ok(up(dir, "--stack", "solo", "--slot", "2"), "the base branch"), /solo slot 2 \(asked for\): web=solo-s2/);
  assert.match(ok(up(join(dir, "repos", "web", ".claude", "worktrees", "A-4")), "A-4"), /solo slot 2 \(taken over from the stack's own worktrees\)/);
  assert.deepEqual(calls(dir), [
    "destroy solo 2 web=A-2 api=-",
    "up solo 2 web=solo-s2 api=-",
    "down solo 2 web=solo-s2 api=-",
    "up solo 2 web=A-4 api=-",
  ]);
  assert.match(ok(factory(dir, ["stack", "status", "--stack", "solo"]), "status"), /slot 1 {2}A-3, eve's {2}web=A-3\n {4}web\s+http:\/\/web\.solo-1\.test/);
});

// Boot runs async, so the factory is run without blocking the server the slots are probed on.
test("boot: up only for the slots that do not answer, once Docker answers, and the reserved one only with start_own_stack", async () => {
  const { dir, ws, wt } = setup();
  ok(factory(dir, ["stack", "up"], { cwd: wt("web", "APP-2", "dan") }), "place app slot 2");
  calls(dir);
  const server = createHttpServer((_, res) => res.end("ok")).listen(0, "127.0.0.1");
  after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const live = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const dead = `http://127.0.0.1:${await freePort()}/`;
  const health = (stack: string, slot: number, url: string) => {
    mkdirSync(join(ws.stateDir, "stacks", stack, String(slot)), { recursive: true });
    writeFileSync(join(ws.stateDir, "stacks", stack, String(slot), "health"), url);
  };
  health("app", 0, dead);
  health("app", 2, live);
  health("solo", 0, live);
  const docker = join(dir, "bin", "docker");
  writeFileSync(docker, `#!/bin/sh\n[ -f "${dir}/docker-up" ]\n`);
  chmodSync(docker, 0o755);
  const boot = (...args: string[]) => new Promise<{ status: number; stdout: string }>((resolve) =>
    execFile(process.execPath, [CLI, "--workspace", dir, "stack", "boot", ...args], { env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } },
      (e, stdout) => resolve({ status: e ? Number(e.code ?? 1) : 0, stdout })));

  const early = await boot("--wait", "0");
  assert.equal(early.status, 1);
  assert.match(early.stdout, /Docker did not answer within 0 s; no stack was checked/);
  assert.deepEqual(calls(dir), []);

  writeFileSync(join(dir, "docker-up"), "");
  const off = await boot();
  assert.equal(off.status, 0, off.stdout);
  assert.match(off.stdout, /app slot 0: reserved, Alex's own; left alone, as human\.start_own_stack is off/);
  assert.match(off.stdout, /app slot 2: answers \(web, api\)/, "the builders' slots are checked all the same");
  assert.deepEqual(calls(dir), [], "nothing runs on the human's checkouts");

  const toml = join(dir, "factory.toml");
  writeFileSync(toml, readFileSync(toml, "utf8").replace('name = "Alex"', 'name = "Alex"\nstart_own_stack = true'));
  const r = await boot();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /app slot 0: web, api not answering; bringing it up on web=web api=api/);
  assert.match(r.stdout, /app slot 1: free; nothing to bring up/);
  assert.match(r.stdout, /app slot 2: answers \(web, api\)/);
  assert.deepEqual(calls(dir), ["up app 0 web=web api=api"], "only the slot that did not answer, on the human's checkouts");

  writeFileSync(join(ws.logsDir, "stacks", "boot.lock"), `${process.pid}\n${JSON.stringify(processStart(process.pid))}\n`);
  assert.match((await boot()).stdout, new RegExp(`another boot is running, pid ${process.pid}`));
  assert.deepEqual(calls(dir), []);
  // a lock from before stamps is held while its pid started before the lock was written
  const lockFile = join(ws.logsDir, "stacks", "boot.lock");
  writeFileSync(lockFile, `${process.pid}\n`);
  assert.match((await boot()).stdout, new RegExp(`another boot is running, pid ${process.pid}`));
  // and is no one's once its pid is a later process; so is another process's stamp
  writeFileSync(lockFile, `${process.pid}\n`);
  utimesSync(lockFile, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  assert.doesNotMatch((await boot()).stdout, /another boot is running/);
  writeFileSync(lockFile, `${process.pid}\n${JSON.stringify({ boot: currentBoot(), start: "1" })}\n`);
  assert.doesNotMatch((await boot()).stdout, /another boot is running/);
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function eventually(what: string, ok: () => boolean, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !ok();) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A server whose child would outlive it if only the pid were killed, run the way a stack script
// runs its dev servers.
test("run-detached: its own session, the whole tree stopped, the port released", async () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const server = join(dir, "server.mjs");
  writeFileSync(server, `
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.argv[3], String(child.pid));
createServer((_, res) => res.end("ok")).listen(Number(process.argv[2]), "127.0.0.1");
`);
  const pidFile = join(dir, "logs", "web.pid");
  const start = (childFile: string) => ok(factory(dir, ["stack", "run-detached", "--pid-file", pidFile, "--log", join(dir, "logs", "web.log"),
    "--port", String(port), "--", process.execPath, server, String(port), childFile]), "run-detached");
  const pids = () => [Number.parseInt(readFileSync(pidFile, "utf8"), 10), Number(readFileSync(join(dir, "child"), "utf8"))] as const;

  start(join(dir, "child"));
  ok(factory(dir, ["stack", "wait-http", `http://127.0.0.1:${port}/`, "--timeout", "20"]), "wait-http");
  const [first, firstChild] = pids();
  assert.equal(run("ps", ["-o", "pgid=", "-p", String(first)]).stdout.trim(), String(first), "the server leads its own group");

  // starting again replaces the old tree, and waits for the port before the new server binds it
  start(join(dir, "child"));
  ok(factory(dir, ["stack", "wait-http", `http://127.0.0.1:${port}/`, "--timeout", "20"]), "wait-http after a restart");
  assert.ok(!alive(first) && !alive(firstChild), "the old server and its child are gone");
  await eventually("the new child's pid", () => pids()[1] !== firstChild);
  const [second, secondChild] = pids();

  assert.match(ok(factory(dir, ["stack", "run-detached", "--stop", "--pid-file", pidFile, "--port", String(port)]), "stop"), /stopped \d+ and its children/);
  assert.ok(!alive(second) && !alive(secondChild));
  assert.ok(!existsSync(pidFile));
  const late = factory(dir, ["stack", "wait-http", `http://127.0.0.1:${port}/`, "--timeout", "1"]);
  assert.equal(late.status, 1);
  assert.match(late.stderr, /did not answer below 400 within 1 s/);
});

// An item recorded to an assistant can take a stack: release messaging needs one for its
// screenshots.
test("an assistant's item gets the slot it names: never the reserved one, a pinned one, or one with work in progress", () => {
  const { dir, ws, wt } = setup();
  const up = (cwd: string, ...args: string[]) => factory(dir, ["stack", "up", ...args], { cwd });
  const mine = wt("web", "LOCAL-launch", "val");
  assert.match(up(mine).stderr, /LOCAL-launch is recorded to val, an assistant: name the slot with --slot N/);
  assert.match(up(mine, "--stack", "solo", "--slot", "0").stderr, /solo slot 0 is reserved/);
  ok(up(wt("web", "A-1", "eve")), "eve's item");
  assert.match(up(mine, "--stack", "solo", "--slot", "1").stderr, /solo slot 1 holds A-1, eve's/, "work in progress is never taken");
  assert.match(up(wt("api", "LOCAL-launch", "val"), "--stack", "app", "--slot", "1").stderr, /app slot 1 is pinned to bea/);
  assert.deepEqual(calls(dir), ["up solo 1 web=A-1 api=-"]);

  const out = ok(up(mine, "--stack", "solo", "--slot", "2"), "a free slot, named");
  assert.match(out, /solo slot 2 \(asked for\): web=LOCAL-launch/);
  assert.match(out, /LOCAL-launch records that val, an assistant, holds solo slot 2/);
  assert.deepEqual(loadRec(ws, "LOCAL-launch")?.assistant_slot && { ...loadRec(ws, "LOCAL-launch")!.assistant_slot, at: "-" },
    { agent: "val", stack: "solo", slot: 2, at: "-" });
  assert.deepEqual(calls(dir), ["up solo 2 web=LOCAL-launch api=-"]);
  // the builder's own allocation is unchanged: no free slot is left for fay
  assert.match(up(wt("web", "A-2", "fay")).stderr, /every slot of solo open to fay is taken/);

  // a slot of an item in review is taken, as a builder would take it
  saveRec(ws, { ...loadRec(ws, "A-1")!, state: "your-review" });
  releaseForReview(ws, "A-1", () => {});
  const before = wt("web", "LOCAL-before", "val");
  assert.match(ok(up(before, "--stack", "solo", "--slot", "1"), "a released slot"), /solo slot 1 \(asked for\)[\s\S]*taking slot 1 from A-1, which is in review/);

  // destroying the slot ends the assistant's hold on it
  ok(factory(dir, ["stack", "destroy", "--stack", "solo", "--slot", "2"]), "destroy");
  assert.equal(loadRec(ws, "LOCAL-launch")?.assistant_slot, null);
  assert.equal(loadRec(ws, "LOCAL-before")?.assistant_slot?.slot, 1, "the other hold stays");
});

test("a pid file names its pid by the start stamp it records, whatever the wall clock or the file's mtime says", () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "x.pid");
  writePidFile(f, process.pid);
  assert.deepEqual(readPidFile(f), { pid: process.pid, ours: true });
  assert.equal(mainReads.pid(f), process.pid, "superfactory before stamps reads the pid");
  // a forward clock step since the write looks like an mtime long before the process started
  utimesSync(f, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  assert.equal(lockHolder(f), process.pid);
  utimesSync(f, new Date(Date.now() + 86_400_000), new Date(Date.now() + 86_400_000));
  assert.equal(lockHolder(f), process.pid);
  // the pid reused by another process, a stamp from another boot, a dead pid
  const start = processStart(process.pid)!;
  for (const text of [`${process.pid}\n${JSON.stringify({ ...start, start: "1" })}\n`, `${process.pid}\n${JSON.stringify({ ...start, boot: "other" })}\n`, "999999999\n{}\n", "999999999\n"]) {
    writeFileSync(f, text);
    assert.equal(readPidFile(f)?.ours, false, text);
    assert.equal(lockHolder(f), "stale", text);
  }
  // a stamp that cannot be read leaves a live pid undecided, which a lock counts as its holder
  for (const text of [`${process.pid}\nnot json\n`, `${process.pid}\n{}\n`]) {
    writeFileSync(f, text);
    assert.deepEqual(readPidFile(f), { pid: process.pid, ours: null }, text);
    assert.equal(lockHolder(f), process.pid, text);
  }
  assert.equal(start.boot, currentBoot());
  assert.throws(() => writePidFile(f, process.pid, "wx"), /EEXIST/);
});

test("a lock file that is gone or names no pid yet is never removed: it may be the next holder's", () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = openWorkspace(dir);
  const lock = join(ws.stateDir, "stacks", "solo.lock");
  const boot = join(ws.logsDir, "stacks", "boot.lock");
  mkdirSync(join(ws.stateDir, "stacks"), { recursive: true });
  mkdirSync(join(ws.logsDir, "stacks"), { recursive: true });
  // the holder (here a live process other than this one) as C's lock names it
  const c = `${process.ppid}\n${JSON.stringify(processStart(process.ppid))}\n`;
  assert.equal(lockHolder(join(dir, "none")), "gone");
  writeFileSync(join(dir, "empty"), "");
  assert.equal(lockHolder(join(dir, "empty")), "busy");
  writeFileSync(join(dir, "half"), "\n");
  assert.equal(lockHolder(join(dir, "half")), "busy");
  // superfactory before stamps, after a back-out, reads either lock's holder
  withLock(ws, "solo", () => {}, () => assert.equal(mainReads.pid(lock), process.pid));
  assert.equal(holdBootLock(ws), null);
  assert.equal(mainReads.pid(boot), process.pid);
  rmSync(boot);

  for (const [file, take] of [[lock, (h: typeof lockHolder) => withLock(ws, "solo", () => {}, () => true, h)],
    [boot, (h: typeof lockHolder) => holdBootLock(ws, h) === null]] as const) {
    for (const start of ["release", "mid-write"]) {
      // B holds the lock, or A finds it empty, between C's create and C's write
      writeFileSync(file, start === "release" ? `${process.pid}\n${JSON.stringify(processStart(process.pid))}\n` : "");
      const seen: string[] = [];
      let calls = 0;
      const holder = (f: string) => {
        calls++;
        if (calls === 1) {
          if (start === "release") {
            rmSync(f); // B releases; A reads nothing
            const h = lockHolder(f);
            writeFileSync(f, c, { flag: "wx" }); // C takes it before A acts on that read
            return h;
          }
          const h = lockHolder(f);
          writeFileSync(f, c); // C's write lands
          return h;
        }
        seen.push(readFileSync(f, "utf8"));
        rmSync(f); // C releases
        return lockHolder(f);
      };
      assert.equal(take(holder), true, `${file} ${start}`);
      assert.deepEqual(seen, [c], `${file} ${start}: C's lock survived A's failed read`);
      rmSync(file, { force: true });
    }
  }
});

test("a one-line pid file, from before stamps, is its pid's while that started before the file was written", () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "x.pid");
  writeFileSync(f, `${process.pid}\n`);
  assert.deepEqual(readPidFile(f), { pid: process.pid, ours: true });
  utimesSync(f, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  assert.deepEqual(readPidFile(f), { pid: process.pid, ours: false }, "a later process at the pid");
});

test("a stop kills the server a one-line pid file names, and never removes a file whose live pid is undecided", () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "x.pid");
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  after(() => {
    try {
      process.kill(child.pid!, "SIGKILL");
    } catch {
      // gone
    }
  });
  writeFileSync(f, `${child.pid}\n{}\n`);
  assert.throws(() => stopDetached(f, 1000), /names pid \d+, which is alive and cannot be told from a later process/);
  assert.ok(existsSync(f) && alive(child.pid!), "the file and its server are left");
  writeFileSync(f, `${child.pid}\n`);
  utimesSync(f, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  assert.equal(stopDetached(f, 1000), "nothing was running");
  assert.ok(!existsSync(f) && alive(child.pid!), "a later process at the pid is not killed");
  writeFileSync(f, `${child.pid}\n`);
  assert.equal(stopDetached(f, 1000), `stopped ${child.pid} and its children`);
  assert.ok(!existsSync(f));
  assert.ok(!living(child.pid!), "gone, or a zombie for this process to reap");
});
