// Every start is a fresh session, with the role's prompt and the config's model and effort now: an
// old conversation is never resumed.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Session } from "../src/fleet.js";
import { agentOrDie, lead } from "../src/fleet.js";
import { buildingPrompt, findingsAt, fixingPrompt, handoffPath, leadPrompt } from "../src/launch.js";
import { bringUpLead } from "../src/lead-up.js";
import { clearEnded, freshCommand } from "../src/stopped.js";
import type { StartRequest, Transport } from "../src/transport.js";
import { openWorkspace } from "../src/workspace.js";
import { TOML, tempWorkspace } from "./helpers.js";

const dir = tempWorkspace();
mkdirSync(join(dir, "lead"));
after(() => rmSync(dir, { recursive: true, force: true }));
const ws = openWorkspace(dir, {});
const ld = lead(ws);

// A transport whose listing is `sessions`; whatever it starts comes up alive as new1.
function fake(sessions: Session[]) {
  const started: { cwd: string; prompt: string; args: string[] }[] = [];
  const stopped: string[] = [];
  const t: Transport = {
    where: "here",
    sessions: (all = false) => sessions.filter((s) => all || s.alive),
    sessionsAsync: () => assert.fail("not used"),
    alive: (s): s is Session => !!s && s.alive === true,
    start(req: StartRequest) {
      started.push({ cwd: req.cwd, prompt: req.prompt, args: req.args(req.appendix ? "/run/appendix.md" : null) });
      sessions.push({ id: "new1", name: req.agent.name, kind: "background", alive: true });
      return "new1";
    },
    stop(_name, id, remove) {
      assert.equal(remove, true);
      stopped.push(id);
    },
    deliver: () => assert.fail("not used"),
    setModel: () => assert.fail("not used"),
    worktree: () => assert.fail("not used"),
    worktreeLeft: () => assert.fail("not used"),
    removeWorktree: () => assert.fail("not used"),
    checkout: () => assert.fail("not used"),
  };
  return { t, started, stopped };
}

test("factory up starts a lead that is off as a fresh session, and the ended rows go once it is up", () => {
  const { t, started, stopped } = fake([{ id: "old1", name: ld.name, kind: "background", state: "stopped", sessionId: "u-1" }]);
  const out: string[] = [];
  bringUpLead(ws, ld, t, (l) => out.push(l));
  assert.equal(started.length, 1);
  assert.equal(started[0]!.cwd, join(dir, "lead"));
  assert.equal(started[0]!.prompt, leadPrompt(ws));
  const a = started[0]!.args;
  assert.equal(a[0], "--bg");
  assert.ok(!a.includes("--resume") && !a.includes("respawn"), a.join(" "));
  for (const [flag, v] of [["--model", "opus"], ["--effort", "high"], ["--autocompact", "1M"], ["--name", "ada"]] as const)
    assert.equal(a[a.indexOf(flag) + 1], v, flag);
  assert.equal(a.at(-1), leadPrompt(ws));
  assert.deepEqual(out, [`ada started (new1) in ${join(dir, "lead")} with Remote Control`]);
  assert.deepEqual(stopped, ["old1"], "the old conversation's row is removed, never resumed");
});

test("factory up leaves a running lead alone", () => {
  const { t, started, stopped } = fake([{ id: "l1", name: ld.name, kind: "background", alive: true }]);
  const out: string[] = [];
  bringUpLead(ws, ld, t, (l) => out.push(l));
  assert.deepEqual([started, stopped, out], [[], [], ["ada already running (l1)"]]);
});

// An expired login leaves the session listed and alive, so it once read as running.
test("factory up says a lead that waits for a login does, and what to do", () => {
  const says = (state: object) => {
    const job = join(process.env.CLAUDE_CONFIG_DIR as string, "jobs", "l2");
    mkdirSync(job, { recursive: true });
    writeFileSync(join(job, "state.json"), JSON.stringify(state));
    const { t, started } = fake([{ id: "l2", name: ld.name, kind: "background", state: "blocked", alive: true }]);
    const out: string[] = [];
    bringUpLead(ws, ld, t, (l) => out.push(l));
    assert.deepEqual(started, []);
    return out;
  };
  assert.deepEqual(says({ state: "blocked", detail: "Login expired", needs: "login required — run /login · Login expired" }),
    ["ada is listed (l2) but does nothing until you log in. Claude Code says: login required — run /login · Login expired. Run `claude auth login`, then `factory restart-lead`."]);
  assert.deepEqual(says({ state: "blocked", detail: "asked a question", needs: "which login page should change?" }), ["ada already running (l2)"], "a lead that waits for an answer is running");
  assert.deepEqual(says({ state: "working", detail: "Login expired" }), ["ada already running (l2)"]);
});

test("the ended rows a start clears are the agent's own, never the live one or another's", () => {
  const { t, stopped } = fake([
    { id: "a0", name: "ada", kind: "background", state: "stopped" },
    { id: "a1", name: "ada", kind: "background", alive: true },
    { id: "b0", name: "bea", kind: "background", state: "stopped" },
    { id: "i0", name: "ada", kind: "interactive", state: "stopped" },
  ]);
  clearEnded("ada", t, "a1");
  assert.deepEqual(stopped, ["a0"]);
});

test("each role's way to start fresh is the command that starts it", () => {
  const cmd = (name: string, role: string) => freshCommand({ name, role } as Parameters<typeof freshCommand>[0]);
  assert.equal(cmd("ada", "lead"), "factory up");
  assert.equal(cmd("rae", "reviewer"), "factory review --name rae");
  assert.equal(cmd("winston", "assistant"), "factory assistant winston");
  assert.equal(cmd("bea", "builder"), "factory dispatch bea <KEY>");
  assert.equal(cmd("dora", "designer"), "factory dispatch dora <KEY>");
});

test("the build session is told where to write the handoff, and the fix round where to read it", () => {
  const w = openWorkspace(tempWorkspace(TOML), {});
  const bea = agentOrDie(w, "bea");
  const wt = "/w/repos/web/.claude/worktrees/TEST-1/";
  assert.equal(handoffPath(wt), "/w/repos/web/.claude/worktrees/TEST-1.handoff.md", "beside the worktree, never in it");
  const b = buildingPrompt(w, bea, "TEST-1", handoffPath(wt));
  assert.match(b, /read the handoff at \/w\/repos\/web\/\.claude\/worktrees\/TEST-1\.handoff\.md first\. When you open the PR, and after each push, write the handoff there: the branch, the head sha/);
  assert.doesNotMatch(buildingPrompt(w, bea, "TEST-1"), /handoff/);
  const f = fixingPrompt(w, bea, "TEST-1", handoffPath(wt));
  assert.match(f, /FIX ROUND, in a fresh session/);
  assert.match(f, /the handoff at \/w\/repos\/web\/\.claude\/worktrees\/TEST-1\.handoff\.md/);
  assert.match(f, /this round's only when the sha in their Reviewed line is the branch's head.*With none, reply exactly READY and wait for them by message/);
  assert.match(f, /rewrite the handoff with the new head sha and without the findings, and send the reviewer the new sha with the findings' Reviewed line quoted/);
  // findings reaching a session go into the handoff, never into a fix in that session
  for (const p of [b, f]) {
    assert.match(p, /do not fix them in this session\. Append them to the handoff verbatim under "## Findings", first the last line of the reviewer's report, "Reviewed <owner\/repo>#<N> at <sha>"/);
    assert.match(p, /send Ada exactly "findings in handoff, ready for the fix round".*the fix round is a fresh session\./);
  }
  assert.match(f, /When the next round's findings reach you/);
  const head = "0123456789abcdef0123456789abcdef01234567";
  assert.ok(findingsAt(`x\n## Findings\nReviewed acme/web#5 at 0123456789ab\n- m\n`, head));
  assert.ok(!findingsAt(`## Findings\nReviewed acme/web#5 at fedcba987654\n`, head), "a round already fixed");
  assert.ok(!findingsAt(`the head is ${head}`, head), "a head with no findings");
  assert.doesNotMatch(f, /Later rounds come to this session/);
});
