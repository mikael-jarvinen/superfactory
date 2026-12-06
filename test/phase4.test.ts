import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { TOML, tempWorkspace } from "./helpers.js";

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

test("deliverFleetMessage routes same-host worker peer wakes through the host daemon", async () => {
  const token = "t".repeat(40);
  const dir = tempWorkspace(TOML);
  const logFile = join(dir, "daemon-reqs.jsonl");
  writeFileSync(logFile, "");
  writeFileSync(join(dir, "tok"), token + "\n");
  writeFileSync(join(dir, "daemon.toml"), "[daemon]\nport = 8787\n");
  writeFileSync(join(dir, "workspace.toml"), "[human]\nname = \"Alex\"\n");
  const hash = [join(dir, "daemon.toml"), join(dir, "workspace.toml")]
    .reduce((h, p) => h.update(readFileSync(p)), createHash("sha256"))
    .digest("hex");
  const srvScript = `
    import { createServer } from "node:http";
    import { appendFileSync } from "node:fs";
    const { TOKEN, HASH, LOG } = process.env;
    const sessions = [];
    createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : null;
        appendFileSync(LOG, JSON.stringify({ method: req.method, url: req.url, body: parsed }) + "\\n");
        const send = (code, v) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
        if (req.headers.authorization !== "Bearer " + TOKEN) return send(401, { error: "bad token" });
        if (req.headers["x-factory-hash"] !== HASH) return send(409, { error: "config drift", hash: HASH });
        if (req.method === "GET" && req.url.startsWith("/agents")) return send(200, { sessions });
        if (req.method === "POST" && req.url === "/agents/vesta/start") {
          sessions.push({ id: "v1", name: "vesta", kind: "background", state: "idle", alive: true, cwd: parsed?.cwd });
          return send(200, { id: "v1" });
        }
        if (req.method === "POST" && req.url === "/agents/vesta/deliver") return send(200, {});
        send(404, { error: "no such route" });
      });
    }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", srvScript], {
    env: { ...process.env, TOKEN: token, HASH: hash, LOG: logFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (d) => resolve(Number(String(d).trim())));
    child.once("error", reject);
    child.once("exit", (c) => reject(new Error(`fake daemon exited ${c}`)));
  });
  try {
    writeFileSync(join(dir, "factory.toml"), TOML.replace("[tracker]", `[roles.assistant]
cwd = "assistants"
permission_mode = "auto"
settings = "readonly"

[[agents]]
name = "vesta"
role = "assistant"
backend = "antigravity"
host = "far"
cwd = "/far/vesta"

[tracker]`) + `\n[hosts.far]\nssh = "far"\nurl = "http://127.0.0.1:${port}"\ntoken_file = "tok"\nhash_files = ["daemon.toml", "workspace.toml"]\n`);
    const ws = openWorkspace(dir, {});

    // Off peer on same host: wakes through far's daemon, then delivers through far's daemon.
    const r1 = deliverFleetMessage(ws, "rae", "vesta", "check the build", { fromHost: "far", waitS: 10 });
    assert.deepEqual(r1, { ok: true, text: "Delivered to vesta (v1) after a fresh start." });

    // Live peer on same host: delivers through far's daemon without starting again.
    const r2 = deliverFleetMessage(ws, "rae", "vesta", "follow up", { fromHost: "far", waitS: 10 });
    assert.deepEqual(r2, { ok: true, text: "Delivered to vesta (v1)." });

    const reqs = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; url: string; body: Record<string, unknown> | null });
    const starts = reqs.filter((q) => q.method === "POST" && q.url === "/agents/vesta/start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0]!.body?.cwd, "/far/vesta");
    const delivers = reqs.filter((q) => q.method === "POST" && q.url === "/agents/vesta/deliver");
    assert.equal(delivers.length, 2);
    assert.deepEqual(delivers[0]!.body, { id: "v1", text: "Message from rae:\n\ncheck the build", from: "rae" });
    assert.deepEqual(delivers[1]!.body, { id: "v1", text: "Message from rae:\n\nfollow up", from: "rae" });
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
