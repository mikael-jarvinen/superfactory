import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openWorkspace } from "../src/workspace.js";
import { handleMcpRequest, deliverFleetMessage } from "../src/mcp.js";
import { listPages, publishPage, readPageFile, removePage } from "../src/pages/store.js";
import { serve } from "../src/board/server.js";
import { Receipts } from "../src/board/inbox.js";
import { TranscriptUsage } from "../src/board/analytics.js";
import { costOf } from "../src/board/weekly.js";
import { claudeCall, loadRules } from "../src/backends/agy-guard.js";
import { tripped } from "../src/backends/agy-supervisor.js";
import { roleOf } from "../src/launch.js";
import { startFakeHostDaemon, TOML, tempWorkspace } from "./helpers.js";

test("pages store and board /pages routes publish, list, serve assets, and remove", async () => {
  const dir = tempWorkspace(TOML + `\n[board]\nhost = "127.0.0.1"\nport = 8788\npublic_url = "https://board.example.ts.net"\n`);
  const ws = openWorkspace(dir, {});
  const srcHtml = join(dir, "brief.html");
  const srcPng = join(dir, "chart.png");
  writeFileSync(srcHtml, "<html><body><h1>Weekly Brief</h1><img src='chart.png'></body></html>");
  writeFileSync(srcPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const pub = publishPage(ws, { slug: "warren-2026-w48", file: srcHtml, title: "Weekly Brief W48", author: "warren", assets: [srcPng] });
  assert.equal(pub.url, "https://board.example.ts.net/pages/warren-2026-w48");
  assert.deepEqual(pub.meta.files, ["chart.png", "index.html"]);
  assert.equal(listPages(ws).length, 1);
  assert.ok(readPageFile(ws, "warren-2026-w48", "index.html")?.toString("utf8").includes("Weekly Brief"));
  assert.equal(readPageFile(ws, "warren-2026-w48", "meta.json"), null);

  const b = await serve(ws, { host: "127.0.0.1", port: 0, plan: null });
  try {
    const idx = await fetch(`${b.url}/pages`);
    assert.equal(idx.status, 200);
    assert.ok((await idx.text()).includes("Weekly Brief W48"));

    const pg = await fetch(`${b.url}/pages/warren-2026-w48`);
    assert.equal(pg.status, 200);
    assert.ok((await pg.text()).includes("<h1>Weekly Brief</h1>"));

    const asset = await fetch(`${b.url}/pages/warren-2026-w48/chart.png`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "image/png");

    const api = await (await fetch(`${b.url}/api/pages`)).json() as { pages: { slug: string; url: string }[] };
    assert.equal(api.pages[0]?.slug, "warren-2026-w48");
    assert.equal(api.pages[0]?.url, "https://board.example.ts.net/pages/warren-2026-w48");
  } finally {
    await b.close();
  }

  assert.equal(removePage(ws, "warren-2026-w48"), true);
  assert.equal(listPages(ws).length, 0);
});

test("Receipts tracks delivered and seen in Antigravity user text blocks", () => {
  const dir = tempWorkspace(TOML);
  const p = join(dir, "tx.jsonl");
  writeFileSync(p, [
    JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "[from the message page] [m:a1b2c3] hello lead" }] } }),
  ].join("\n") + "\n");
  const r = new Receipts();
  r.read(p);
  assert.equal(r.receipt("a1b2c3"), "delivered");

  writeFileSync(p, [
    JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "[from the message page] [m:a1b2c3] hello lead" }] } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } }),
  ].join("\n") + "\n");
  r.read(p);
  assert.equal(r.receipt("a1b2c3"), "seen");
});

test("agy-guard and tripwire allow built-in internal tools and factory MCP", () => {
  assert.equal(tripped({ kind: "other", asked: false, allowed: false, input: { name: "invoke_subagent", args: {} } }, "completed", false), null);
  assert.equal(tripped({ kind: "other", asked: false, allowed: false, input: { name: "update_steps", args: {} } }, "completed", false), null);
  assert.ok(tripped({ kind: "other", asked: false, allowed: false, input: { name: "mcp_github_merge", args: {} } }, "completed", false));
  // unasked edit passes only when hookPass is true; unasked execute still trips even with hookPass
  assert.equal(tripped({ kind: "edit", asked: false, allowed: false, input: { name: "write_file", args: { Path: "a.md", Content: "hi" } } }, "completed", false, undefined, false, true), null);
  assert.ok(tripped({ kind: "edit", asked: false, allowed: false, input: { name: "write_file", args: { Path: "a.md", Content: "hi" } } }, "completed", false, undefined, false, false));
  assert.ok(tripped({ kind: "execute", asked: false, allowed: false, input: { name: "run_command", args: { CommandLine: "ls" } } }, "completed", false, undefined, false, true));
  const call = claudeCall("mcp_factory_SendMessage", { to: "niilo", message: "hi" }, ["factory"]);
  assert.deepEqual(call, { tool_name: "mcp__factory__SendMessage", tool_input: { to: "niilo", message: "hi" } });

  const dir = tempWorkspace(TOML);
  const sf = join(dir, "s.json");
  writeFileSync(sf, JSON.stringify({ permissions: { deny: ["Edit"] } }));
  const rules = loadRules(sf, undefined, ["factory"]);
  assert.ok(rules.mcp.includes("factory"));
});

test("role.backend inherits role model only for matching backend, and agent mcp_config parses", () => {
  const toml = TOML
    .replace('name = "rae"\nrole = "reviewer"\n', 'name = "rae"\nrole = "reviewer"\nbackend = "antigravity"\n') +
    `\n[roles.assistant]\ncwd = "assistants"\nbackend = "antigravity"\nmodel = "gemini-4-neon-high"\nsettings = "readonly"\n\n[[agents]]\nname = "nora"\nrole = "assistant"\n`;
  const dir = tempWorkspace(toml);
  const ws = openWorkspace(dir, {});
  const nora = ws.config.agents.find((a) => a.name === "nora")!;
  assert.equal(nora.backend, "antigravity");
  assert.equal(roleOf(ws, nora).model, "gemini-4-neon-high");
  const rae = ws.config.agents.find((a) => a.name === "rae")!;
  assert.equal(rae.backend, "antigravity");
  assert.equal(roleOf(ws, rae).model, undefined);
});

test("TranscriptUsage reads Antigravity turn-end usage and weekly prices Gemini 4 Neon", () => {
  const dir = tempWorkspace(TOML);
  const pdir = join(dir, "proj");
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, "s1.jsonl"), [
    JSON.stringify({ type: "agent-name", agentName: "winston" }),
    JSON.stringify({ type: "turn-end", timestamp: "2026-11-28T15:00:00Z", model: "gemini-4-neon-high", usage: { inputTokens: 1_000_000, outputTokens: 200_000, cachedReadTokens: 500_000 } }),
  ].join("\n") + "\n");
  const u = new TranscriptUsage();
  const reads = u.read(pdir);
  assert.equal(reads.length, 1);
  assert.equal(reads[0]!.agent, "winston");
  assert.equal(reads[0]!.calls.length, 1);
  const c = reads[0]!.calls[0]!;
  assert.equal(c.tokens.input, 1_000_000);
  assert.equal(c.tokens.output, 200_000);
  assert.equal(c.tokens.cache_read, 500_000);
  assert.ok(Math.abs(costOf(c) - 2.05) < 1e-6);
});

test("factory MCP handles initialize, tools/list, and primary relay for worker host", async () => {
  const dir = tempWorkspace(TOML);
  const logFile = join(dir, "seen.json");
  const srvScript = `
    import { createServer } from "node:http";
    import { writeFileSync } from "node:fs";
    const seen = [];
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/message") {
          seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(seen));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, text: "Delivered to lead via primary." }));
          return;
        }
        if (req.url === "/fleet") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ lines: ["  ada   lead   idle/done"] }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    srv.listen(0, "127.0.0.1", () => console.log(srv.address().port));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", srvScript], { stdio: ["ignore", "pipe", "pipe"] });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (d) => resolve(Number(d.toString().trim())));
    child.once("error", reject);
  });
  try {
    const wsDir = tempWorkspace(TOML + `\n[primary]\nurl = "http://127.0.0.1:${port}"\ntoken_file = "tok"\nhash_files = ["h1", "h2"]\n`);
    writeFileSync(join(wsDir, "tok"), "secret-tok\n");
    writeFileSync(join(wsDir, "h1"), "a");
    writeFileSync(join(wsDir, "h2"), "b");
    const ws = openWorkspace(wsDir, {});

    const init = handleMcpRequest(ws, "rae", "niilo", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    assert.equal((init as any).result.protocolVersion, "2025-11-25");

    const list = handleMcpRequest(ws, "rae", "niilo", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual((list as any).result.tools.map((t: any) => t.name), ["SendMessage", "ListAgents"]);

    const r = deliverFleetMessage(ws, "rae", "ada", "Review is clean", { fromHost: "niilo" });
    assert.deepEqual(r, { ok: true, text: "Delivered to lead via primary." });
    assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), [{ from: "rae", to: "ada", text: "Review is clean" }]);

    const fleet = handleMcpRequest(ws, "rae", "niilo", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ListAgents", arguments: {} } });
    assert.ok((fleet as any).result.content[0].text.includes("idle/done"));
  } finally {
    child.kill();
  }
});

test("deliverFleetMessage routes same-host worker starts through the host daemon, keeps listing/deliver local, handles daemon errors, and uses localFor for primary agents", async () => {
  const dir = tempWorkspace(TOML);
  const agyHome = join(dir, "agy-home");
  const prevAgyHome = process.env.SF_AGY_HOME;
  process.env.SF_AGY_HOME = agyHome;
  const v1Id = "agy-000000000001";
  const p1Id = "agy-000000000002";
  const statePath = join(agyHome, "sessions", v1Id, "state.json");
  const inboxDir = join(agyHome, "sessions", v1Id, "inbox");
  const daemon = await startFakeHostDaemon(dir, {
    tokenFile: "tok",
    startId: v1Id,
    onStartWrite: [{
      path: statePath,
      content: JSON.stringify({ id: v1Id, name: "vesta", kind: "background", backend: "antigravity", state: "done", status: "idle", pid: 0, stamp: null, cwd: "{{CWD}}" }).replace('"pid":0', '"pid":{{PID}}'),
    }],
  });
  const baseToml = TOML.replace("[tracker]", `[roles.assistant]
cwd = "assistants"
permission_mode = "auto"
settings = "readonly"

[[agents]]
name = "vesta"
role = "assistant"
backend = "antigravity"
host = "far"
cwd = "/far/vesta"

[tracker]`);
  try {
    writeFileSync(join(dir, "factory.toml"), baseToml + `\n[hosts.far]\nssh = "far"\nurl = "${daemon.url}"\ntoken_file = "tok"\nhash_files = ["daemon.toml", "workspace.toml"]\n`);
    const ws = openWorkspace(dir, {});

    // 1) Off peer on same host: starts through far's daemon, lists & delivers locally.
    const r1 = deliverFleetMessage(ws, "rae", "vesta", "check the build", { fromHost: "far", waitS: 10 });
    assert.deepEqual(r1, { ok: true, text: `Delivered to vesta (${v1Id}) after a fresh start.` });

    // 2) Live peer on same host: delivers locally without hitting the daemon again.
    const r2 = deliverFleetMessage(ws, "rae", "vesta", "follow up", { fromHost: "far", waitS: 10 });
    assert.deepEqual(r2, { ok: true, text: `Delivered to vesta (${v1Id}).` });

    const reqs = daemon.requests();
    assert.equal(reqs.filter((q) => q.method === "GET" && q.url.startsWith("/agents")).length, 0, "same-host listing stays local");
    assert.equal(reqs.filter((q) => q.method === "POST" && q.url === "/agents/vesta/deliver").length, 0, "same-host deliver stays local");
    const starts = reqs.filter((q) => q.method === "POST" && q.url === "/agents/vesta/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0]!.body?.cwd, "/far/vesta");

    const inboxFiles = readdirSync(inboxDir).sort();
    assert.equal(inboxFiles.length, 2);
    const msgs = inboxFiles.map((f) => JSON.parse(readFileSync(join(inboxDir, f), "utf8")) as { text: string; from?: string });
    assert.deepEqual(msgs.map((m) => ({ text: m.text, from: m.from })), [
      { text: "Message from rae:\n\ncheck the build", from: "rae" },
      { text: "Message from rae:\n\nfollow up", from: "rae" },
    ]);

    // 3) Already-live same-host peer still receives local delivery even if [hosts.far] has
    //    unreadable token_file / primary-only URL.
    writeFileSync(join(dir, "factory.toml"), baseToml + `\n[hosts.far]\nssh = "far"\nurl = "http://127.0.0.1:9"\ntoken_file = "missing-tok"\nhash_files = ["daemon.toml", "workspace.toml"]\n`);
    const wsBrokenHost = openWorkspace(dir, {});
    const r3 = deliverFleetMessage(wsBrokenHost, "rae", "vesta", "still live", { fromHost: "far", waitS: 10 });
    assert.deepEqual(r3, { ok: true, text: `Delivered to vesta (${v1Id}).` });

    // 4) Daemon HTTP 500 on same-host start returns a clear error (not silent/unknown).
    rmSync(join(agyHome, "sessions", v1Id), { recursive: true, force: true });
    const badDaemon = await startFakeHostDaemon(dir, { tokenFile: "tok", startStatus: 500, startError: "daemon boom" });
    try {
      writeFileSync(join(dir, "factory.toml"), baseToml + `\n[hosts.far]\nssh = "far"\nurl = "${badDaemon.url}"\ntoken_file = "tok"\nhash_files = ["daemon.toml", "workspace.toml"]\n`);
      const wsBad = openWorkspace(dir, {});
      const r4 = deliverFleetMessage(wsBad, "rae", "vesta", "wake fail", { fromHost: "far", waitS: 10 });
      assert.equal(r4.ok, false);
      if (!r4.ok) assert.match(r4.error, /vesta is off and did not start: host far daemon failed to start vesta: HTTP 500 daemon boom/);
    } finally {
      badDaemon.close();
    }

    // 5) Local-only / primary agent (no agent.host) continues using localFor(agent.backend).
    mkdirSync(join(agyHome, "sessions", p1Id), { recursive: true });
    writeFileSync(join(agyHome, "sessions", p1Id, "state.json"), JSON.stringify({ id: p1Id, name: "vesta", kind: "background", backend: "antigravity", state: "done", status: "idle", pid: process.pid, stamp: null, cwd: join(dir, "assistants") }));
    writeFileSync(join(dir, "factory.toml"), baseToml.replace('host = "far"\ncwd = "/far/vesta"', `cwd = "${join(dir, "assistants")}"`));
    const wsLocal = openWorkspace(dir, {});
    const r5 = deliverFleetMessage(wsLocal, "ada", "vesta", "primary local msg", { waitS: 10 });
    assert.deepEqual(r5, { ok: true, text: `Delivered to vesta (${p1Id}).` });
    const p1Inbox = readdirSync(join(agyHome, "sessions", p1Id, "inbox"));
    assert.equal(p1Inbox.length, 1);
  } finally {
    if (prevAgyHome === undefined) delete process.env.SF_AGY_HOME;
    else process.env.SF_AGY_HOME = prevAgyHome;
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
