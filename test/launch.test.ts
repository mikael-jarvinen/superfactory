import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { agentOrDie } from "../src/fleet.js";
import { buildAppendix, buildingPrompt, launchArgs, roleOf } from "../src/launch.js";
import { openWorkspace } from "../src/workspace.js";
import { factory, TOML, tempDir, tempWorkspace } from "./helpers.js";

const TOML_WITH_ROB = TOML.replace("[tracker]", `[[agents]]
name = "rob"
role = "reviewer"
cwd = "rob"
model = "sonnet"
effort = "low"
permission_mode = "default"
autocompact = "400k"

[tracker]`);

// The order is part of the contract: --add-dir is variadic, a builder's --settings follows its
// --remote-control while every other role's leads, and the prompt always comes last.
test("the claude --bg command line, flag by flag, for each role", () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = openWorkspace(dir, {});
  const s = (f: string) => join(dir, "settings", f);
  const rendered = (name: string) => join(dir, "logs", "run", `settings-${name}.json`);
  const repo = (r: string) => join(dir, "repos", r);
  const fixed = (name: string, mode: string) =>
    ["--name", name, "--model", "opus", "--effort", "high", "--autocompact", "1M", "--permission-mode", mode];

  assert.deepEqual(launchArgs(ws, agentOrDie(ws, "ada"), "P", null, undefined), [
    "--bg", "--settings", rendered("ada"), "--remote-control", "ada", ...fixed("ada", "bypassPermissions"), "P",
  ]);
  assert.deepEqual(launchArgs(ws, agentOrDie(ws, "bea"), "P", "/tmp/a.md", "build"), [
    "--bg", "--add-dir", repo("web"), "--add-dir", repo("api"), "--remote-control", "bea",
    "--settings", rendered("bea"), "--mcp-config", s("mcp.json"), ...fixed("bea", "bypassPermissions"),
    "--append-system-prompt-file", "/tmp/a.md", "P",
  ]);
  assert.deepEqual(launchArgs(ws, agentOrDie(ws, "rae"), "P", null, undefined), [
    "--bg", "--settings", rendered("rae"), "--add-dir", repo("web"), "--add-dir", repo("api"),
    "--remote-control", "rae", ...fixed("rae", "auto"), "P",
  ]);
});

test("appendix: workspace files labelled relative, repo: files inside the checkout, missing refused", () => {
  const dir = tempWorkspace();
  const checkout = tempDir();
  after(() => [dir, checkout].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const ws = openWorkspace(dir, {});
  mkdirSync(join(dir, "briefs"));
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(dir, "briefs", "app.md"), "the brief\n\n");
  const bea = agentOrDie(ws, "bea");
  assert.throws(() => buildAppendix(ws, bea, checkout), /appendix file .*AGENTS.md is missing or empty/);
  writeFileSync(join(checkout, "AGENTS.md"), "<!-- prettier-ignore -->\nrepo rules");
  assert.deepEqual(buildAppendix(ws, bea, checkout), {
    text: `<!-- briefs/app.md -->\nthe brief\n\n\n<!-- ${join(checkout, "AGENTS.md")} -->\n<!-- prettier-ignore -->\nrepo rules\n`,
    labels: ["briefs/app.md", join(checkout, "AGENTS.md")],
  });
});

test("the READY prompt names the lead from config and keeps a LOCAL key off GitHub", () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = openWorkspace(dir, {});
  const p = buildingPrompt(ws, agentOrDie(ws, "bea"), "LOCAL-fix-db");
  assert.match(p, /^You are Bea\. Your work item is LOCAL-fix-db\. .* on branch fix-db\. .*wait for Ada's brief\./);
  assert.match(p, /leave it out of the PR title and the commit message/);
  assert.doesNotMatch(buildingPrompt(ws, agentOrDie(ws, "bea"), "WEB-12"), /leave it out/);
});

test("an agent's own cwd, model, effort, permission mode and autocompact override its role's", () => {
  const dir = tempWorkspace(TOML_WITH_ROB);
  after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = openWorkspace(dir, {});
  const rob = agentOrDie(ws, "rob");
  const rae = agentOrDie(ws, "rae");
  assert.equal(roleOf(ws, rob).cwd, join(dir, "rob"));
  assert.equal(roleOf(ws, rae).cwd, join(dir, "reviewers"));
  const tail = (args: string[]) => args.slice(args.indexOf("--name"));
  assert.deepEqual(tail(launchArgs(ws, rob, "P", null, undefined)),
    ["--name", "rob", "--model", "sonnet", "--effort", "low", "--autocompact", "400k", "--permission-mode", "default", "P"]);
  assert.deepEqual(tail(launchArgs(ws, rae, "P", null, undefined)),
    ["--name", "rae", "--model", "opus", "--effort", "high", "--autocompact", "1M", "--permission-mode", "auto", "P"]);
  const mode = (name: string) => JSON.parse(readFileSync(join(dir, "logs", "run", `settings-${name}.json`), "utf8")).permissions.defaultMode;
  assert.equal(mode("rob"), "default");
  assert.equal(mode("rae"), "auto");
});

test("per-launch model and effort overrides win over role and agent defaults on both backends", () => {
  const toml = TOML.replace('name = "rae"\nrole = "reviewer"\n', 'name = "rae"\nrole = "reviewer"\nbackend = "antigravity"\nmodel = "gemini-4-neon"\neffort = "high"\n');
  const dir = tempWorkspace(toml);
  after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = openWorkspace(dir, {});
  const tail = (args: string[]) => args.slice(args.indexOf("--name"));

  // Claude builder with both overridden and with only effort overridden
  const bea = agentOrDie(ws, "bea");
  assert.deepEqual(tail(launchArgs(ws, bea, "P", null, "build", { model: "sonnet", effort: "medium" })),
    ["--name", "bea", "--model", "sonnet", "--effort", "medium", "--autocompact", "1M", "--permission-mode", "bypassPermissions", "P"]);
  assert.deepEqual(tail(launchArgs(ws, bea, "P", null, "build", { effort: "low" })),
    ["--name", "bea", "--model", "opus", "--effort", "low", "--autocompact", "1M", "--permission-mode", "bypassPermissions", "P"]);

  // Antigravity reviewer with model+effort overrides and autocompact preserved
  const rae = agentOrDie(ws, "rae");
  const raeArgs = launchArgs(ws, rae, "P", null, undefined, { model: "gemini-4-hydrogen", effort: "medium" });
  assert.equal(raeArgs[raeArgs.indexOf("--model") + 1], "gemini-4-hydrogen");
  assert.equal(raeArgs[raeArgs.indexOf("--effort") + 1], "medium");
  assert.equal(raeArgs[raeArgs.indexOf("--autocompact") + 1], "1M");
});

test("local factory review and dispatch CLI forward --model and --effort to the launched session", () => {
  const toml = TOML.replace("[tracker]", `[roles.designer]
cwd = "designers"
model = "opus"
effort = "high"
permission_mode = "auto"
settings = "designer"

[[agents]]
name = "dee"
role = "designer"

[tracker]`);
  const dir = tempWorkspace(toml);
  after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "reviewers"), { recursive: true });
  mkdirSync(join(dir, "designers"), { recursive: true });
  const log = join(dir, "claude-calls.jsonl");
  const sessions = join(dir, "claude-sessions.json");
  writeFileSync(sessions, "[]");
  const script = join(dir, "bin", "claude.mjs");
  writeFileSync(script, `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "agents") { console.log(readFileSync(${JSON.stringify(sessions)}, "utf8")); process.exit(0); }
if (args[0] === "--bg") {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
  const name = args[args.indexOf("--name") + 1];
  const rows = JSON.parse(readFileSync(${JSON.stringify(sessions)}, "utf8"));
  const id = "s-" + name + "-" + (rows.length + 1);
  rows.push({ id, name, kind: "background", state: "done", status: "idle", pid: ${process.pid}, cwd: process.cwd(), startedAt: Date.now() });
  writeFileSync(${JSON.stringify(sessions)}, JSON.stringify(rows));
  console.log("backgrounded · " + id + " · ok");
  process.exit(0);
}
process.exit(0);
`);
  const stub = join(dir, "bin", "claude");
  writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(stub, 0o755);

  const r1 = factory(dir, ["review", "--model", "sonnet", "--effort", "medium"]);
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = factory(dir, ["dispatch", "dee", "WEB-99", "--model", "haiku", "--effort", "low"]);
  assert.equal(r2.status, 0, r2.stderr);

  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]![calls[0]!.indexOf("--model") + 1], "sonnet");
  assert.equal(calls[0]![calls[0]!.indexOf("--effort") + 1], "medium");
  assert.equal(calls[1]![calls[1]!.indexOf("--model") + 1], "haiku");
  assert.equal(calls[1]![calls[1]!.indexOf("--effort") + 1], "low");
});
