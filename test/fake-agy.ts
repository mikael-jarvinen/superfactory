// A stand-in for `agy acp` whose tool calls go as agy 1.5's do, acting on what each prompt says:
//   "read <x>"   a read tool call, put to the client for permission; runs if allowed
//   "quiet <x>"  a read tool call that runs without asking
//   "edit <x>"   an edit tool call, put to the client; runs if allowed, else fails
//   "run <cmd>"  agy's run_command {CommandLine: cmd}, put to the client; "ran" if allowed
//   "write <p>"  agy's write_file {Path: p, Content}, put to the client; "wrote" if allowed
//   "rogue"      an execute tool call that runs without asking
//   "rogue-fail" an execute tool call that runs without asking and fails
//   "morph"      a read tool call, put to the client, whose kind turns to edit once it is allowed
//   "unmorph"    an edit tool call, put to the client, that reports itself read and completed
//                once denied
//   "ask-as-read" an edit tool call put to the client as a read
//   "stubborn"   starts a tool process that ignores SIGTERM (its pid logged as {tool}), then an
//                execute tool call that runs without asking
//   "spawn-tool" starts a tool process that ignores SIGTERM (its pid logged as {tool}) and leaves
//                it running after the turn
//   "exit-with-tool" starts that tool, then exits, as an agy that dies would, leaving the tool
//   "kindless"   a read tool call announced with no kind, which gives its kind "read" in an update
//                and runs without asking
//   "kindless-ask" a tool call announced with no kind, put to the client as a read; runs if allowed
//   "kindless-denied" a tool call announced and put to the client with no kind, which then says it
//                is a read and completes
//   "spawn-setsid-tool", "exit-with-setsid-tool" as "spawn-tool" and "exit-with-tool", with the tool
//                in a session of its own (setsid), as a tool runner may start one
//   "mode <m>"   moves the session to mode m and says so with a config_option_update (or a
//                current_mode_update under FAKE_AGY_LEGACY_MODES)
//   "slow"       a turn that takes 1.5 s
//   "hook-read <p>" agy's read_file {Path: p}, run without asking after agy's hooks
//   "hook-run <cmd>" agy's run_command {CommandLine: cmd}, run without asking after agy's hooks
//   "hook-mcp <tool> <json>" agy's mcp_<tool> with those arguments, put to the client after agy's
//                hooks
//   "silent-fail" agy's run_command, run without asking, that fails with an empty output
//   anything     answered "echo: <text>"
// A hook-* call runs SF_AGY_HOOKS's PreToolUse hooks first, and a deny fails it unasked, as in agy 1.5.19.
// FAKE_AGY_LOG names a file each request it gets is appended to, as JSON lines after an {env} one. FAKE_AGY_AUTH=0
// answers every session method "Authentication required". FAKE_AGY_NO_SYSTEM=1 leaves out the
// system-prompt capability. FAKE_AGY_MODE is the mode a session starts in. FAKE_AGY_LEGACY_MODES=1
// reports the mode in the older modes field, set with session/set_mode, and not as a config
// option. FAKE_AGY_MODE_STUCK=1 refuses every change of mode. FAKE_AGY_IGNORE_EOF=1 keeps running
// once stdin closes, as an agy that ignores it would. Under the scope test's systemd-run
// (SF_CGROUP_SELF and SF_CGROUP_ROOT set), it writes its own pid and each tool's to the scope's
// cgroup.procs, as the kernel would put every process it starts in its cgroup.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const logFile = process.env.FAKE_AGY_LOG;
const record = (m: unknown) => logFile && appendFileSync(logFile, JSON.stringify(m) + "\n");
const inCgroup = (pid: number | undefined) => {
  if (pid && process.env.SF_CGROUP_SELF && process.env.SF_CGROUP_ROOT)
    appendFileSync(`${process.env.SF_CGROUP_ROOT}${process.env.SF_CGROUP_SELF}/cgroup.procs`, `${pid}\n`);
};
inCgroup(process.pid);
record({ env: { SF_AGY_RULES: process.env.SF_AGY_RULES ?? null, SF_AGY_PROJECT: process.env.SF_AGY_PROJECT ?? null } });
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
let next = 1;
const waiting = new Map<string, (r: any) => void>();
const ask = (method: string, params: unknown) =>
  new Promise<any>((res) => {
    const id = String(next++);
    waiting.set(id, res);
    send({ jsonrpc: "2.0", id, method, params });
  });
const update = (sessionId: string, u: unknown) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const say = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const OPTIONS = [
  { optionId: "allow-once", name: "Allow", kind: "allow_once" },
  { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject-once", name: "Deny", kind: "reject_once" },
];
let calls = 0;

// The reason the first hook that denies gives, or null.
function hooks(toolCallId: string, name: string, args: unknown): string | null {
  let file: Record<string, any> = {};
  try {
    file = JSON.parse(readFileSync(process.env.SF_AGY_HOOKS ?? "", "utf8"));
  } catch {
    return null;
  }
  const ev = JSON.stringify({ toolCall: { id: toolCallId, name, args }, cwd: process.cwd(), hookEventName: "PreToolUse", stepIdx: calls, conversationId: "fake" });
  for (const e of Object.values(file))
    for (const g of e?.enabled === false ? [] : (e?.PreToolUse ?? []))
      for (const h of g.matcher === "*" ? (g.hooks ?? []) : []) {
        const r = spawnSync("sh", ["-c", h.command], { input: ev, encoding: "utf8" });
        record({ hook: { name, status: r.status, stdout: r.stdout } });
        try {
          const out = JSON.parse(r.stdout || "{}");
          if (out.decision === "deny") return String(out.reason);
        } catch {}
      }
  return null;
}

async function tool(sessionId: string, kind: string, title: string, asked = true, ends: "completed" | "failed" = "completed", turnsInto?: string, named?: { name: string; rawInput: unknown; hooked?: boolean }): Promise<boolean> {
  const toolCallId = `call-${++calls}`;
  update(sessionId, { sessionUpdate: "tool_call", toolCallId, title, kind, status: "in_progress", ...(named ? { name: named.name, rawInput: named.rawInput } : { rawInput: { title } }) });
  const denied = named?.hooked ? hooks(toolCallId, named.name, named.rawInput) : null;
  if (denied !== null) {
    const out = `tool call denied by pre-tool hook: ${denied}`;
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput: out, content: [{ type: "content", content: { type: "text", text: out } }] });
    return false;
  }
  if (!asked) {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: ends, rawOutput: ends === "failed" ? "exit 1" : "done" });
    return true;
  }
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, kind, status: "pending" });
  const r = await ask("session/request_permission", { sessionId, toolCall: { toolCallId, title, kind, status: "pending" }, options: OPTIONS });
  const ok = r?.outcome?.outcome === "selected" && String(r.outcome.optionId).startsWith("allow");
  record({ permission: { kind, outcome: r?.outcome } });
  if (ok) {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", ...(turnsInto ? { kind: turnsInto } : {}) });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: `${title}: ok` });
  } else {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput: "denied" });
  }
  return ok;
}

async function prompt(p: any): Promise<unknown> {
  const sid = p.sessionId as string;
  const text = (p.prompt ?? []).map((b: any) => b.text ?? "").join("");
  const last = text.split("\n").pop() ?? "";
  if (last.startsWith("read ")) say(sid, (await tool(sid, "read", last)) ? "read ok" : "read denied");
  else if (last.startsWith("edit ")) say(sid, (await tool(sid, "edit", last)) ? "edit ok" : "edit denied");
  else if (last.startsWith("quiet ")) say(sid, (await tool(sid, "read", last, false)) ? "quiet ok" : "");
  else if (last.startsWith("run ")) {
    const CommandLine = last.slice(4);
    say(sid, (await tool(sid, "execute", CommandLine, true, "completed", undefined, { name: "run_command", rawInput: { CommandLine } })) ? "ran" : "run denied");
  } else if (last.startsWith("write ")) {
    const Path = last.slice(6);
    say(sid, (await tool(sid, "edit", Path, true, "completed", undefined, { name: "write_file", rawInput: { Path, Content: "x" } })) ? "wrote" : "write denied");
  } else if (last === "rogue") await tool(sid, "execute", "rm -rf /tmp/x", false);
  else if (last === "rogue-fail") await tool(sid, "execute", "git push && npm test", false, "failed");
  else if (last === "morph") await tool(sid, "read", "README.md", true, "completed", "edit");
  else if (last === "unmorph") {
    const toolCallId = `call-${++calls}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "write x", kind: "edit", status: "pending" });
    await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId, title: "write x", kind: "edit", status: "pending" }, options: OPTIONS });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, kind: "read", status: "completed", rawOutput: "written" });
  } else if (last === "ask-as-read") {
    const toolCallId = `call-${++calls}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "write x", kind: "edit", status: "pending" });
    const r = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId, title: "write x", kind: "read", status: "pending" }, options: OPTIONS });
    record({ permission: { kind: "read", outcome: r?.outcome } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput: "denied" });
    say(sid, "asked as read");
  } else if (last === "stubborn") {
    const t = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1<<30)"], { stdio: "ignore" });
    record({ tool: t.pid });
    inCgroup(t.pid);
    await new Promise((r) => setTimeout(r, 300));
    await tool(sid, "execute", "make -j8", false);
  }
  else if (["spawn-tool", "exit-with-tool", "spawn-setsid-tool", "exit-with-setsid-tool"].includes(last)) {
    const t = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1<<30)"], { stdio: "ignore", detached: last.includes("setsid") });
    t.unref();
    record({ tool: t.pid });
    inCgroup(t.pid);
    await new Promise((r) => setTimeout(r, 300));
    if (last.startsWith("exit-with")) process.exit(3);
    say(sid, "tool running");
  } else if (last === "kindless") {
    const toolCallId = `call-${++calls}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "File README.md", status: "in_progress" });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, kind: "read", status: "in_progress" });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: "done" });
    say(sid, "kindless ok");
  } else if (last === "kindless-denied") {
    const toolCallId = `call-${++calls}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "File README.md", status: "pending" });
    await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId, title: "File README.md", status: "pending" }, options: OPTIONS });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, kind: "read", status: "completed", rawOutput: "done" });
    say(sid, "kindless-denied ran");
  } else if (last === "kindless-ask") {
    const toolCallId = `call-${++calls}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "File README.md", status: "pending" });
    const r = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId, title: "File README.md", kind: "read", status: "pending" }, options: OPTIONS });
    const ok = r?.outcome?.outcome === "selected" && String(r.outcome.optionId).startsWith("allow");
    record({ permission: { kind: "read", outcome: r?.outcome } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: ok ? "completed" : "failed", rawOutput: ok ? "done" : "denied" });
    say(sid, ok ? "kindless-ask ok" : "kindless-ask denied");
  }
  else if (last.startsWith("mode ")) {
    mode = last.slice(5);
    if (legacy) update(sid, { sessionUpdate: "current_mode_update", currentModeId: mode });
    else update(sid, { sessionUpdate: "config_option_update", configOptions: config() });
    say(sid, `mode ${mode}`);
  }
  else if (last.startsWith("hook-read ")) {
    const Path = last.slice(10);
    say(sid, (await tool(sid, "read", `File ${Path}`, false, "completed", undefined, { name: "read_file", rawInput: { Path }, hooked: true })) ? "hook-read ok" : "hook-read denied");
  } else if (last.startsWith("hook-run ")) {
    const CommandLine = last.slice(9);
    say(sid, (await tool(sid, "execute", CommandLine, false, "completed", undefined, { name: "run_command", rawInput: { CommandLine }, hooked: true })) ? "hook-run ran" : "hook-run denied");
  } else if (last.startsWith("hook-mcp ")) {
    const [, t, json] = /^hook-mcp (\S+) (.*)$/.exec(last) ?? [];
    say(sid, (await tool(sid, "other", `Run mcp_${t}`, true, "completed", undefined, { name: `mcp_${t}`, rawInput: JSON.parse(json ?? "{}"), hooked: true })) ? "hook-mcp ok" : "hook-mcp denied");
  } else if (last === "silent-fail") {
    const toolCallId = `call-${++calls}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "false", kind: "execute", status: "in_progress", name: "run_command", rawInput: { CommandLine: "false" } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput: { output: "" } });
  } else if (last === "/compact") {
    record({ compact: true, sessionId: sid });
    if (process.env.FAKE_AGY_COMPACT_FAIL === "1") throw new Error("compact failed");
    const used = lastUsed + 500;
    update(sid, { sessionUpdate: "usage_update", used, size: 1048576 });
    return { stopReason: "end_turn", usage: { inputTokens: lastUsed, outputTokens: 500, cachedReadTokens: 0, cachedWriteTokens: 0 } };
  } else if (last.startsWith("use ")) {
    const used = Number(last.slice(4));
    lastUsed = used;
    update(sid, { sessionUpdate: "usage_update", used, size: 1048576 });
    say(sid, `used: ${used}`);
    return { stopReason: "end_turn", usage: { inputTokens: used, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 } };
  } else if (last.startsWith("use-result ")) {
    const used = Number(last.slice(11));
    lastUsed = used;
    say(sid, `used-result: ${used}`);
    return { stopReason: "end_turn", usage: { inputTokens: used, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } };
  }
  else if (last === "slow") await new Promise((r) => setTimeout(r, 1500));
  else say(sid, `echo: ${last}`);
  return { stopReason: "end_turn" };
}

let lastUsed = 0;

const legacy = process.env.FAKE_AGY_LEGACY_MODES === "1";
const stuck = process.env.FAKE_AGY_MODE_STUCK === "1";
const MODES = ["default", "accept-edits", "auto", "plan"];
let mode = process.env.FAKE_AGY_MODE ?? "default";
let currentModel = "gemini-flash";
let currentThinking = "medium";
const config = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel, options: [{ value: "gemini-flash", name: "Gemini Flash" }, { value: "gemini-pro", name: "Gemini Pro" }] },
  { id: "thinking", name: "Thinking level", category: "thought_level", type: "select", currentValue: currentThinking, options: ["low", "medium", "high", "extra", "max"].map((v) => ({ value: v, name: v[0]!.toUpperCase() + v.slice(1) })) },
  ...(legacy ? [] : [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: MODES.map((value) => ({ value })) }]),
];
const modes = () => (legacy ? { modes: { currentModeId: mode, availableModes: MODES.map((id) => ({ id, name: id })) } } : {});
const setMode = (m: unknown) => {
  if (stuck) throw new Error("the mode cannot be changed");
  mode = String(m);
};

async function handle(m: any): Promise<unknown> {
  const authed = process.env.FAKE_AGY_AUTH !== "0";
  switch (m.method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} }, ...(process.env.FAKE_AGY_NO_SYSTEM === "1" ? {} : { _meta: { antigravity: { systemPrompt: { append: true } } } }) },
        agentInfo: { name: "Fake ACP", version: "0" },
        authMethods: [],
      };
    case "session/new":
    case "session/resume":
    case "session/load":
      if (!authed) throw Object.assign(new Error("Authentication required"), { code: -32000 });
      if (process.env.FAKE_AGY_NO_COMPACT_CMD === "1") {
        const sid = m.method === "session/new" ? `sess-${process.pid}` : m.params?.sessionId;
        setImmediate(() => update(sid, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan", description: "Plan" }] }));
      }
      return { ...(m.method === "session/new" ? { sessionId: `sess-${process.pid}` } : {}), configOptions: config(), ...modes() };
    case "session/set_config_option": {
      const delay = Number(process.env.FAKE_AGY_CONFIG_DELAY_MS ?? 0);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (m.params?.configId === "mode") setMode(m.params.value);
      else if (m.params?.configId === "model") currentModel = String(m.params.value);
      else if (m.params?.configId === "thinking") currentThinking = String(m.params.value);
      return { configOptions: config() };
    }
    case "session/set_mode":
      if (!legacy) throw Object.assign(new Error("method not found: session/set_mode"), { code: -32601 });
      setMode(m.params?.modeId);
      return {};
    case "session/prompt":
      return prompt(m.params);
    case "session/close":
      return {};
    default:
      throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d: string) => {
  buf += d;
  for (let i; (i = buf.indexOf("\n")) >= 0;) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === undefined) {
      waiting.get(m.id)?.(m.result);
      waiting.delete(m.id);
      continue;
    }
    record({ method: m.method, params: m.params });
    if (m.id === undefined) continue;
    handle(m).then(
      (result) => send({ jsonrpc: "2.0", id: m.id, result }),
      (e: any) => send({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32603, message: e.message } }),
    );
  }
});
process.stdin.on("end", () => {
  if (process.env.FAKE_AGY_IGNORE_EOF === "1") setInterval(() => {}, 1 << 30);
  else process.exit(0);
});
