import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AcpError, AcpPeer, PROTOCOL_VERSION } from "./acp.js";
import type { ModelUpdateResult } from "./backend.js";
import { agyBin, agySettingsFile, type AgyState, controlDir, type ControlRequest, controlRequests, enqueue, FIRST_PROMPT, inbox, inboxDir, scopeUnit, sessionCgroup, sessionDir, transcriptFile, validId, writeControlResult, writeJson } from "./agy-store.js";
import { agyHookMissing, BUILTIN_MCP_ENV, claudeCall, HOOK_LOG_ENV, hookDecisions, INTERNAL_TOOLS, loadRules, MCP_ENV, PROJECT_ENV, type Rules, ruling, RULES_ENV } from "./agy-guard.js";
import { permissionOutcome, readOnly } from "./read-only.js";
import { parseAutocompact } from "../config.js";
import { EVENT_WORDS, idleText, wordsForTool, writeStatus } from "../hooks/status.js";
import { idleWorkFor } from "../idle.js";
import { cgroupProcs, killAllAsync, killTreeAsync, ownCgroup, processStart, stampString } from "../stacks/process.js";
import { openWorkspace, type Workspace } from "../workspace.js";

export { parseAutocompact };

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

export interface SupervisorSpec {
  id: string;
  name: string;
  role?: string;
  workspace?: string;
  fromHost?: string;
  cwd: string;
  prompt: string;
  addDirs: string[];
  model?: string;
  effort?: string;
  autocompact?: string;
  appendix?: string;
  mcpConfig?: string;
  load?: string;
  // the agent's rendered settings, whose rules agy's calls are held to; without it only read-only calls pass
  settings?: string;
}

// Fallback context token estimate from ACP's session/prompt usage object when no usage_update arrived.
export function usageTokensFromTurn(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const parts =
    num(u.inputTokens ?? u.input_tokens) +
    num(u.cachedReadTokens ?? u.cache_read_input_tokens) +
    num(u.cachedWriteTokens ?? u.cache_creation_input_tokens) +
    num(u.outputTokens ?? u.output_tokens);
  if (parts > 0) return parts;
  const total = num(u.totalTokens ?? u.total_tokens);
  return total > 0 ? total : null;
}

export interface AutoCompactorOptions {
  minTurns?: number;
  cooldownMs?: number;
  growthFactor?: number;
  minGrowthTokens?: number;
  maxConsecutiveFailures?: number;
}

// Decides at turn-end whether to trigger `/compact` when context usage crosses `threshold`.
// Guards against infinite compaction loops: never compacts a compaction turn itself, tracks the
// first post-compaction turn's actual context size (raising the effective floor if compaction did
// not bring context below threshold), enforces a turn + time cooldown, and backs off on failures.
export class AutoCompactor {
  private readonly minTurns: number;
  private readonly cooldownMs: number;
  private readonly growthFactor: number;
  private readonly minGrowthTokens: number;
  private readonly maxConsecutiveFailures: number;
  private effectiveThreshold: number;
  private lastUsed: number | null = null;
  private sawUsageUpdate = false;
  private lastCompactAt: number | null = null;
  private turnsSinceCompact = 0;
  private awaitingPostCompact = false;
  private consecutiveFailures = 0;

  constructor(readonly threshold: number, opts: AutoCompactorOptions = {}) {
    this.minTurns = opts.minTurns ?? 2;
    this.cooldownMs = opts.cooldownMs ?? 60_000;
    this.growthFactor = opts.growthFactor ?? 1.25;
    this.minGrowthTokens = opts.minGrowthTokens ?? 20_000;
    this.maxConsecutiveFailures = opts.maxConsecutiveFailures ?? 3;
    this.effectiveThreshold = threshold;
  }

  get currentThreshold(): number {
    return this.effectiveThreshold;
  }

  onUsageUpdate(used: unknown): void {
    if (typeof used === "number" && Number.isFinite(used) && used >= 0) {
      this.lastUsed = used;
      this.sawUsageUpdate = true;
    }
  }

  onTurnEnd(opts: { isCompact: boolean; ok: boolean; usage?: unknown; now?: number }): { trigger: boolean; reason: string; used: number | null } {
    const now = opts.now ?? Date.now();
    const used = this.sawUsageUpdate ? this.lastUsed : usageTokensFromTurn(opts.usage);
    this.sawUsageUpdate = false;

    if (opts.isCompact) {
      this.lastCompactAt = now;
      this.turnsSinceCompact = 0;
      if (opts.ok) {
        this.consecutiveFailures = 0;
        this.awaitingPostCompact = true;
        return { trigger: false, reason: "compact-turn", used };
      }
      this.consecutiveFailures++;
      this.awaitingPostCompact = false;
      return { trigger: false, reason: "compact-failed", used };
    }

    if (this.lastCompactAt !== null) this.turnsSinceCompact++;
    if (used === null) return { trigger: false, reason: "no-usage", used: null };

    if (this.awaitingPostCompact) {
      this.awaitingPostCompact = false;
      if (used < this.threshold) {
        this.effectiveThreshold = this.threshold;
        this.consecutiveFailures = 0;
        return { trigger: false, reason: "below-threshold", used };
      }
      // Compaction did not bring context below threshold: raise the floor until meaningful growth
      // occurs so the session does not thrash-compact on every turn.
      this.effectiveThreshold = Math.max(
        this.threshold,
        Math.ceil(used * this.growthFactor),
        used + this.minGrowthTokens,
      );
      return { trigger: false, reason: "post-compact-still-over", used };
    }

    if (used < this.threshold) {
      this.effectiveThreshold = this.threshold;
      this.consecutiveFailures = 0;
      return { trigger: false, reason: "below-threshold", used };
    }
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      return { trigger: false, reason: "max-failures", used };
    }
    if (used < this.effectiveThreshold) {
      return { trigger: false, reason: "below-effective-threshold", used };
    }
    if (this.lastCompactAt !== null) {
      if (now - this.lastCompactAt < this.cooldownMs) return { trigger: false, reason: "cooldown", used };
      if (this.turnsSinceCompact < this.minTurns) return { trigger: false, reason: "min-turns", used };
    }
    return { trigger: true, reason: "threshold-crossed", used };
  }
}

export function parseSpec(argv: string[], cwd: string): SupervisorSpec {
  const v = parseArgs({
    args: argv,
    options: {
      id: { type: "string" }, name: { type: "string" }, role: { type: "string" }, workspace: { type: "string" }, "from-host": { type: "string" },
      prompt: { type: "string" }, "add-dir": { type: "string", multiple: true },
      model: { type: "string" }, effort: { type: "string" }, autocompact: { type: "string" },
      appendix: { type: "string" }, "mcp-config": { type: "string" }, load: { type: "string" },
      settings: { type: "string" },
    },
    strict: true,
  }).values;
  if (!validId(v.id)) throw new Error(`--id must be agy- and 12 hex digits, got ${String(v.id)}`);
  if (!v.name) throw new Error("--name is required");
  if (v.prompt === undefined) throw new Error("--prompt is required");
  if (v.autocompact !== undefined && parseAutocompact(v.autocompact) === null)
    throw new Error(`--autocompact must be a positive token count like 200k or 1M, got ${JSON.stringify(v.autocompact)}`);
  return {
    id: v.id, name: v.name, cwd, prompt: v.prompt, addDirs: v["add-dir"] ?? [],
    ...(v.role ? { role: v.role } : {}), ...(v.workspace ? { workspace: v.workspace } : {}),
    ...(v["from-host"] ? { fromHost: v["from-host"] } : {}),
    ...(v.model ? { model: v.model } : {}), ...(v.effort ? { effort: v.effort } : {}),
    ...(v.autocompact ? { autocompact: v.autocompact } : {}),
    ...(v.appendix ? { appendix: v.appendix } : {}), ...(v["mcp-config"] ? { mcpConfig: v["mcp-config"] } : {}),
    ...(v.load ? { load: v.load } : {}), ...(v.settings ? { settings: v.settings } : {}),
  };
}

function readSettings(): string | null {
  try {
    return readFileSync(agySettingsFile(), "utf8");
  } catch {
    return null;
  }
}

const unsafeNow = (): string | null => {
  const u = unsafeSettings(readSettings());
  return u && `${agySettingsFile()} lets tools run without asking: ${u}. An Antigravity session runs only with every tool call put to its supervisor.`;
};

// What in agy's own settings would let a tool run without a permission request reaching the
// supervisor, or null for none. A request that never comes is one the handler cannot deny.
export function unsafeSettings(text: string | null): string | null {
  if (text === null || !text.trim()) return null;
  let s: any;
  try {
    s = JSON.parse(text);
  } catch {
    return "it is not JSON, so what it allows cannot be told";
  }
  if (!s || typeof s !== "object") return null;
  if (["always-proceed", "proceed-in-sandbox"].includes(s.toolPermission)) return `toolPermission is ${JSON.stringify(s.toolPermission)}`;
  if (["auto", "accept-edits"].includes(s.agentMode)) return `agentMode is ${JSON.stringify(s.agentMode)}`;
  const allow = s.permissions?.allow;
  if (Array.isArray(allow) && allow.length) return `permissions.allow has rules (${allow.map(String).join(", ")})`;
  return null;
}

// Claude's --mcp-config file ({mcpServers: {name: {command, args, env}}}) as ACP's stdio servers.
export function mcpServers(text: string | null): unknown[] {
  if (!text) return [];
  const servers = (JSON.parse(text) as { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> }).mcpServers ?? {};
  return Object.entries(servers)
    .filter(([, s]) => typeof s.command === "string")
    .map(([name, s]) => ({ name, command: s.command, args: s.args ?? [], env: Object.entries(s.env ?? {}).map(([n, value]) => ({ name: n, value })) }));
}

// ACP's session config options, and the older models and modes fields some agents send instead.
export interface ConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: ({ value: string; name?: string } | { group?: string; options: { value: string; name?: string }[] })[];
}

const flat = (o: ConfigOption) =>
  (o.options ?? []).flatMap((x) => ("value" in x ? [x] : (x.options ?? [])));

const EFFORT_WORDS: Record<string, string[]> = { xhigh: ["xhigh", "extra"], max: ["max"], high: ["high"], medium: ["medium"], low: ["low"] };

// The value of an option that names `want`: its value or its name, case aside; an effort also by
// another word for it ("Extra" is Antigravity's name for xhigh).
export function pickValue(o: ConfigOption, want: string): string | null {
  const words = (EFFORT_WORDS[want.toLowerCase()] ?? [want.toLowerCase()]);
  const hit = flat(o).find((x) => words.includes(x.value.toLowerCase()) || words.includes((x.name ?? "").toLowerCase()));
  return hit?.value ?? null;
}

export const optionFor = (opts: ConfigOption[], category: string, ids: RegExp) =>
  opts.find((o) => o.category === category) ?? opts.find((o) => ids.test(o.id));

export type ResolvedConfigSetting =
  | { via: "config"; configId: string; value: string }
  | { via: "model"; value: string };

// Match and validate a model or effort request against the running agy's advertised configOptions
// (or legacy availableModels). Shared between session start and live config updates.
export function resolveConfigSetting(
  opts: ConfigOption[],
  availableModels: unknown,
  agentName: string,
  what: "model" | "effort",
  want: string,
  hints?: { notOffered?: string; noSetting?: string },
): ResolvedConfigSetting {
  const category = what === "model" ? "model" : "thought_level";
  const ids = what === "model" ? /model/i : /think|effort|reason/i;
  const offered = (on: string[]) =>
    `${agentName}'s ${what} ${JSON.stringify(want)} is not one this agy offers; it offers ${on.join(", ")}${hints?.notOffered ? `. ${hints.notOffered}` : ""}`;
  const o = optionFor(opts, category, ids);
  if (o) {
    const value = pickValue(o, want);
    if (!value) throw new Error(offered(flat(o).map((x) => (x.name && x.name !== x.value ? `${x.value} (${x.name})` : x.value))));
    return { via: "config", configId: o.id, value };
  }
  if (what === "model" && Array.isArray(availableModels)) {
    const hit = availableModels.find((m: any) => [m.modelId, m.name].some((x) => typeof x === "string" && x.toLowerCase() === want.toLowerCase()));
    if (!hit) throw new Error(offered(availableModels.map((m: any) => String(m.modelId))));
    return { via: "model", value: hit.modelId as string };
  }
  throw new Error(`${agentName}'s ${what} ${JSON.stringify(want)} cannot be set: this agy offers no ${what} setting${hints?.noSetting ? `. ${hints.noSetting}` : ""}`);
}

const iso = () => new Date().toISOString();

export interface CallSeen {
  kind: unknown;
  asked: boolean;
  allowed: boolean;
  input?: { name: string; args: Record<string, unknown> };
}

// A call once seen as not read-only, or asked with no kind, cannot pass off a later "read".
export function stricterKind(prev: CallSeen | undefined, now: unknown): unknown {
  if (!prev || (prev.kind === undefined && !prev.asked)) return now;
  if (now === undefined || !readOnly(prev.kind)) return prev.kind;
  return now;
}

export const HOOK_DENIED = "tool call denied by pre-tool hook: superfactory: ";

// A call agy's hook denied: failed, with agy's text for it, and a logged deny for its id.
export const neverRan = (status: unknown, output: unknown, hookDeny: boolean): boolean =>
  status === "failed" && hookDeny && typeof output === "string" && output.startsWith(HOOK_DENIED);

// Why the session ends over a call, or null. A call with no kind is not read-only.
export function tripped(c: CallSeen, status: unknown, kindChanged: boolean, output?: unknown, hookDeny = false, hookPass = false): string | null {
  if (readOnly(c.kind)) return null;
  if (c.kind === "other" && c.input?.name && INTERNAL_TOOLS.has(c.input.name)) return null;
  if (c.allowed && kindChanged) return `changed its kind to ${String(c.kind)} after it was allowed as read-only`;
  if (status !== "completed" && status !== "failed") return null;
  if (!c.asked && neverRan(status, output, hookDeny)) return null;
  // agy 1.5.19 executes write_file/edit_file (kind "edit") without sending session/request_permission,
  // relying on PreToolUse (factory hook agy). Allow an unasked edit only when the hook explicitly
  // logged "pass" AND the supervisor's own ruling() independently confirms the session's rules allow it.
  if (!c.asked && c.kind === "edit" && hookPass) return null;
  if (!c.asked) return `${status === "completed" ? "ran" : "ran and failed"} without asking`;
  if (!c.allowed && status === "completed") return "ran after it was denied";
  return null;
}

// The only mode the session may be in: agy's others approve without asking.
export const HELD_MODE = "default";

export function modeOf(opts: unknown, modes: unknown): { current: unknown; offersDefault: boolean; via: "config"; id: string } | { current: unknown; offersDefault: boolean; via: "modes" } | undefined {
  const o = Array.isArray(opts) ? optionFor(opts as ConfigOption[], "mode", /^mode$/) : undefined;
  if (o) return { current: o.currentValue, offersDefault: flat(o).some((x) => x.value === HELD_MODE), via: "config", id: o.id };
  const m = modes as { currentModeId?: unknown; availableModes?: { id?: unknown }[] } | null | undefined;
  if (m && typeof m === "object" && "currentModeId" in m)
    return { current: m.currentModeId, offersDefault: Array.isArray(m.availableModes) && m.availableModes.some((x) => x?.id === HELD_MODE), via: "modes" };
  return undefined;
}

export async function supervise(spec: SupervisorSpec): Promise<number> {
  const dir = sessionDir(spec.id);
  mkdirSync(inboxDir(spec.id), { recursive: true });
  mkdirSync(controlDir(spec.id), { recursive: true });
  writeJson(join(dir, "spec.json"), spec);
  // Known limit: agy runs the hook as the agent's own user, with the agent's environment, so there
  // is nowhere the hook can log that the agent cannot write. A deny forged here for a call id it
  // predicts, with agy's failure text, gets that unasked call past the tripwire.
  const hookLog = join(dir, "hook.jsonl");
  const decisions = hookDecisions(hookLog);
  // Every process agy starts stays in the scope's cgroup whatever its parent, group or session, so
  // that is what an end kills; without a scope, the supervisor's process group.
  const cg = ownCgroup();
  const cgroup = sessionCgroup(spec.id, cg) ? cg : null;
  const st: AgyState = {
    id: spec.id, name: spec.name, kind: "background", backend: "antigravity", state: "starting", status: "busy", cwd: spec.cwd,
    pid: process.pid, stamp: stampString(processStart(process.pid)), cgroup, agentPid: null, sessionId: null, model: spec.model ?? null, effort: spec.effort ?? null, transcript: null,
    startedAt: Date.now(), updatedAt: iso(),
  };
  const save = (patch: Partial<AgyState> = {}) => {
    Object.assign(st, patch, { updatedAt: iso() });
    if (st.pendingModel === undefined) delete st.pendingModel;
    if (st.pendingEffort === undefined) delete st.pendingEffort;
    writeJson(join(dir, "state.json"), st);
  };
  const log = (s: string) => console.log(`${iso()} ${s}`);
  save();
  if (!cgroup) log(`not in the scope ${scopeUnit(spec.id)}.scope (cgroup ${cg ?? "none"}): an end kills the supervisor's process group, and a tool that leaves it is out of reach`);

  let ws: Workspace | null = null;
  if (spec.workspace) {
    try {
      ws = openWorkspace(spec.workspace);
    } catch {
      ws = null;
    }
  }
  const setStatus = (event: string, words?: string) => {
    if (!ws) return;
    const w = words ?? EVENT_WORDS[event];
    if (!w) return;
    try {
      writeStatus(ws, spec.name, { words: w, event, transcript: st.transcript, session: st.sessionId });
    } catch {}
  };
  let inboxChild: ChildProcess | null = null;

  let child: ChildProcess | null = null;
  // Resolved once agy has exited and Node has reaped it, or at once when it never started.
  let agyExited: Promise<void> = Promise.resolve();
  // everything in the session but the supervisor; the pids left after the KILL
  const killSession = async (graceMs: number): Promise<number[]> => {
    try { inboxChild?.kill("SIGTERM"); } catch {}
    const left = cgroup ? await killAllAsync(() => cgroupProcs(cgroup), graceMs) : await killTreeAsync(process.pid, graceMs);
    await Promise.race([agyExited, new Promise((r) => setTimeout(r, 1000))]);
    return left;
  };
  let stopping = false;
  let ended = false;
  let resolveEnd: (code: number) => void = () => {};
  const end = new Promise<number>((r) => (resolveEnd = r));
  const finish = (patch: Partial<AgyState>, code: number) => {
    if (ended) return;
    ended = true;
    save({ status: "off", ...patch, ...undelivered() });
    setStatus("SessionEnd");
    log(`ended: ${patch.state}${patch.error ? `: ${patch.error}` : ""}`);
    void killSession(5000).then(
      (left) => {
        if (left.length) log(`still running after SIGKILL: ${left.join(", ")}`);
        resolveEnd(code);
      },
      (e) => {
        log(`the session's processes could not all be killed: ${(e as Error).message}`);
        resolveEnd(code);
      },
    );
  };
  const fail = (why: string) => finish({ state: "failed", error: why }, 1);

  // prompts not yet in the inbox, which an end puts there in its own save
  const queue: { text: string; from: string }[] = [];
  function undelivered(): { undelivered?: string[] } {
    try {
      for (const m of queue.splice(0)) if (m.from !== "autocompact") enqueue(spec.id, m.text, m.from);
      const left = inbox(spec.id).map((m) => m.file);
      if (!left.length) return {};
      log(`${left.length} message(s) not delivered, left in the inbox: ${left.join(", ")}`);
      return { undelivered: left };
    } catch (e) {
      log(`the undelivered messages could not be recorded: ${(e as Error).message}`);
      return {};
    }
  }

  let crashing = false;
  // A crash kills agy and its tools and says so, so no agy outlives a supervisor with no record.
  process.on("uncaughtException", (e) => {
    console.error(`agy-supervisor: ${e.stack ?? e.message}`);
    try {
      if (!ended) {
        ended = true;
        save({ state: "failed", status: "off", error: `the supervisor crashed: ${e.message}`, ...undelivered() });
      }
    } catch (ce) {
      console.error(`agy-supervisor: and the crash could not be recorded: ${(ce as Error).message}`);
    }
    // a second crash while this runs exits at once; stopSession then kills what is left by the scope
    if (crashing) process.exit(1);
    crashing = true;
    void killSession(1000).catch(() => []).then((left) => {
      if (left.length) console.error(`agy-supervisor: still running after SIGKILL: ${left.join(", ")}`);
      process.exit(1);
    });
  });

  const unsafe = unsafeNow();
  if (unsafe) {
    fail(unsafe);
    return end;
  }
  const builtinMcp = spec.workspace ? ["factory"] : [];
  let rules: Rules | null = null;
  let settingsEnv: Record<string, string> = {};
  if (spec.settings) {
    try {
      rules = loadRules(spec.settings, spec.mcpConfig, builtinMcp);
      const raw = JSON.parse(readFileSync(spec.settings, "utf8")) as { env?: Record<string, unknown> };
      if (raw.env && typeof raw.env === "object")
        for (const [k, v] of Object.entries(raw.env)) if (typeof v === "string") settingsEnv[k] = v;
    } catch (e) {
      fail(`the session's settings ${spec.settings} cannot be read: ${(e as Error).message}`);
      return end;
    }
    // reads inside the workspace never ask, so only agy's hook holds them to the rules
    const missing = agyHookMissing();
    if (missing) {
      fail(`${missing}, so agy's reads would go unchecked; a launch writes it (agy-guard.ts ensureAgyHook)`);
      return end;
    }
  }

  const args = ["acp", "--log-file", join(dir, "agy.log"), ...spec.addDirs.flatMap((d) => ["--add-dir", d])];
  log(`starting ${agyBin()} ${args.join(" ")} in ${spec.cwd}`);
  const baseEnv = { ...process.env, ...settingsEnv, ...(spec.workspace ? { FACTORY_WORKSPACE: spec.workspace } : {}) };
  const env = rules
    ? { ...baseEnv, [RULES_ENV]: rules.file, [PROJECT_ENV]: spec.cwd, [HOOK_LOG_ENV]: hookLog, [MCP_ENV]: spec.mcpConfig ?? "", [BUILTIN_MCP_ENV]: builtinMcp.join(",") }
    : baseEnv;
  child = spawn(agyBin(), args, { cwd: spec.cwd, stdio: ["pipe", "pipe", "pipe"], env });
  child.on("error", (e) => fail(`agy could not start: ${e.message}`));
  child.stderr?.on("data", (d) => process.stdout.write(`agy: ${d}`));
  agyExited = new Promise((r) => child!.once("exit", () => r()));
  child.on("exit", (code, sig) => {
    if (stopping) finish({ state: "stopped" }, 0);
    else fail(`agy exited on its own (${sig ?? `code ${code}`})`);
  });
  save({ agentPid: child.pid ?? null, agentStamp: child.pid === undefined ? null : stampString(processStart(child.pid)) });

  const acpLog = join(dir, "acp.jsonl");
  const peer = new AcpPeer(child.stdin!, child.stdout!, (d, line) => appendFileSync(acpLog, `{"at":"${iso()}","dir":"${d}","m":${line}}\n`));

  let transcript: string | null = null;
  // the assistant text of the turn so far
  let said = "";
  let msgN = 0;
  const line = (row: Record<string, unknown>) => {
    if (transcript) appendFileSync(transcript, JSON.stringify({ ...row, timestamp: iso(), sessionId: st.sessionId, cwd: spec.cwd }) + "\n");
  };
  const flushSaid = () => {
    if (!said) return;
    line({ type: "assistant", message: { id: `${st.sessionId}:${++msgN}`, role: "assistant", model: st.model, content: [{ type: "text", text: said }] } });
    said = "";
  };

  const calls = new Map<string, CallSeen>();
  peer.handle("session/request_permission", (p: any) => {
    const tc = p?.toolCall ?? {};
    const id = String(tc.toolCallId ?? "");
    const prev = calls.get(id);
    const kind = stricterKind(prev, tc.kind);
    const input = tc.rawInput && typeof tc.rawInput === "object" ? { name: String(tc.name ?? prev?.input?.name ?? tc.title ?? ""), args: tc.rawInput } : prev?.input;
    const refusal = rules ? ruling(rules, kind, input, spec.cwd) : readOnly(kind) ? null : "it is not read-only, and the session has no rules to hold it to";
    const outcome = permissionOutcome(refusal === null, p?.options);
    const allowed = outcome.outcome === "selected" && refusal === null;
    calls.set(id, { kind, asked: true, allowed, ...(input ? { input } : {}) });
    log(`permission ${allowed ? "allowed" : "denied"}: ${String(kind)} ${JSON.stringify(tc.title ?? "")}${refusal ? `: ${refusal}` : ""}`);
    line({ type: "permission", toolCallId: id, kind, title: tc.title ?? null, allowed, ...(refusal ? { reason: refusal } : {}) });
    return { outcome };
  });
  // No client capability is offered for these, so they should not come; each is refused.
  for (const m of ["fs/read_text_file", "fs/write_text_file", "terminal/create"])
    peer.handle(m, () => {
      throw new Error(`${m} is not offered by this client`);
    });

  // only an end counts as run: agy reports in_progress before it asks and after a denial
  const seen = (id: string, kind: unknown, status: unknown, output?: unknown) => {
    const prev = calls.get(id);
    const c: CallSeen = { kind: stricterKind(prev, kind), asked: prev?.asked ?? false, allowed: prev?.allowed ?? false, ...(prev?.input ? { input: prev.input } : {}) };
    calls.set(id, c);
    const hookDecision = decisions().get(id)?.decision;
    const hookDeny = status === "failed" && hookDecision === "deny";
    const hookPass = Boolean(
      rules && c.kind === "edit" && !c.asked && (status === "completed" || status === "failed") &&
      hookDecision === "pass" && c.input && ruling(rules, c.kind, c.input, spec.cwd) === null,
    );
    const why = tripped(c, status, prev !== undefined && c.kind !== prev.kind, output, hookDeny, hookPass);
    if (why) fail(`agy's tool call ${id} (${String(c.kind ?? "no kind")}) is not read-only and ${why}; the session cannot be kept read-only`);
  };

  // A prompt waits for the mode to be put back before it goes.
  let modeVia: { via: "config"; id: string } | { via: "modes" } | null = null;
  let holding: Promise<void> = Promise.resolve();
  const setDefault = async (): Promise<void> => {
    if (!modeVia) throw new Error("agy reports no way to set the mode");
    if (modeVia.via === "config") await peer.request("session/set_config_option", { sessionId: st.sessionId, configId: modeVia.id, value: HELD_MODE });
    else await peer.request("session/set_mode", { sessionId: st.sessionId, modeId: HELD_MODE });
  };
  const hold = (m: ReturnType<typeof modeOf>) => {
    if (!m || m.current === HELD_MODE || ended) return;
    if (m.via === "config") modeVia = { via: "config", id: m.id };
    else modeVia ??= { via: "modes" };
    log(`agy moved the session to mode ${String(m.current)}; setting it back to ${HELD_MODE}`);
    holding = holding.then(setDefault).catch((e) => fail(`agy moved the session to mode ${String(m.current)}, and it could not be set back to ${HELD_MODE}: ${(e as Error).message}`));
  };

  let currentOpts: ConfigOption[] = [];
  let availableModels: unknown = undefined;
  const applyResolved = async (resolved: ResolvedConfigSetting): Promise<string> => {
    if (resolved.via === "config") {
      const r = await peer.request<{ configOptions?: unknown }>("session/set_config_option", { sessionId: st.sessionId, configId: resolved.configId, value: resolved.value });
      if (Array.isArray(r?.configOptions)) currentOpts = r.configOptions as ConfigOption[];
      return resolved.value;
    }
    await peer.request("session/set_model", { sessionId: st.sessionId, modelId: resolved.value });
    return resolved.value;
  };
  const applySetting = async (what: "model" | "effort", want: string, hints?: { notOffered?: string; noSetting?: string }): Promise<string> =>
    applyResolved(resolveConfigSetting(currentOpts, availableModels, spec.name, what, want, hints));

  const compactThreshold = parseAutocompact(spec.autocompact);
  const cooldownEnv = process.env.SF_AGY_COMPACT_COOLDOWN_MS !== undefined ? Number(process.env.SF_AGY_COMPACT_COOLDOWN_MS) : NaN;
  const compactor = compactThreshold !== null
    ? new AutoCompactor(compactThreshold, Number.isFinite(cooldownEnv) && cooldownEnv >= 0 ? { cooldownMs: cooldownEnv } : {})
    : null;
  let compactAvailable: boolean | null = null;
  let compactUnavailableLogged = false;

  peer.on("session/update", (p: any) => {
    const u = p?.update ?? {};
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text") said += u.content.text;
        break;
      case "usage_update":
        compactor?.onUsageUpdate(u.used);
        break;
      case "available_commands_update":
        if (Array.isArray(u.availableCommands)) {
          compactAvailable = u.availableCommands.some((c: any) => c?.name === "compact");
        }
        break;
      case "tool_call": {
        flushSaid();
        const id = String(u.toolCallId ?? "");
        const toolName = String(u.name ?? u.title ?? "");
        const rawArgs = (u.rawInput && typeof u.rawInput === "object" ? u.rawInput : {}) as Record<string, unknown>;
        line({ type: "assistant", message: { id: `${st.sessionId}:${++msgN}`, role: "assistant", model: st.model, content: [{ type: "tool_use", id, name: u.title ?? u.kind ?? "tool", kind: u.kind ?? null, input: u.rawInput ?? null }] } });
        const prev = calls.get(id);
        if (toolName) calls.set(id, { kind: prev?.kind, asked: prev?.asked ?? false, allowed: prev?.allowed ?? false, input: { name: toolName, args: rawArgs } });
        seen(id, u.kind, u.status, u.rawOutput);
        if (ws && toolName) {
          const mapped = claudeCall(toolName, rawArgs, rules?.mcp ?? []);
          if (mapped && !("refused" in mapped)) setStatus("PreToolUse", wordsForTool(ws, null, mapped.tool_name, mapped.tool_input));
          else setStatus("PreToolUse", wordsForTool(ws, null, toolName, rawArgs));
        }
        break;
      }
      case "tool_call_update": {
        const id = String(u.toolCallId ?? "");
        if (u.name && !calls.get(id)?.input) {
          const prev = calls.get(id);
          const rawArgs = (u.rawInput && typeof u.rawInput === "object" ? u.rawInput : {}) as Record<string, unknown>;
          calls.set(id, { kind: prev?.kind, asked: prev?.asked ?? false, allowed: prev?.allowed ?? false, input: { name: String(u.name), args: rawArgs } });
        }
        seen(id, u.kind, u.status, u.rawOutput);
        if (u.status === "completed" || u.status === "failed") {
          setStatus("PostToolUse");
          line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: u.status === "failed", content: u.rawOutput ?? u.content ?? null }] } });
        }
        break;
      }
      case "current_mode_update":
        hold({ current: u.currentModeId, offersDefault: true, via: "modes" });
        break;
      case "config_option_update":
        if (Array.isArray(u.configOptions)) currentOpts = u.configOptions as ConfigOption[];
        hold(modeOf(u.configOptions, undefined));
        break;
    }
  });

  process.on("SIGTERM", () => {
    if (ended || stopping) return;
    stopping = true;
    log("SIGTERM: ending the session");
    if (st.sessionId && busy) peer.notify("session/cancel", { sessionId: st.sessionId });
    setTimeout(() => finish({ state: "stopped" }, 0), busy ? 2000 : 0).unref();
  });

  let busy = false;
  let applyingConfig = false;
  let drainingControl = false;
  let controlAgain = false;
  let pendingConfig: { model?: string; effort?: string } | null = null;
  const curPending = (): { model?: string; effort?: string } | null => pendingConfig;
  let idleNudged = false;

  const applyPendingConfig = async (): Promise<void> => {
    while (pendingConfig && !ended && !stopping) {
      const req = pendingConfig;
      pendingConfig = null;
      const appliedParts: string[] = [];
      try {
        if (req.model) {
          st.model = await applySetting("model", req.model);
          appliedParts.push(`model=${st.model}`);
        }
        if (req.effort) {
          st.effort = await applySetting("effort", req.effort);
          appliedParts.push(`effort=${st.effort}`);
        }
        log(`applied queued config update: ${appliedParts.join(" ")}`);
      } catch (e) {
        log(`queued config update failed${appliedParts.length ? ` (applied ${appliedParts.join(" ")})` : ""}: ${(e as Error).message}`);
      }
      const next = curPending();
      save({
        model: st.model,
        effort: st.effort ?? null,
        pendingModel: next?.model,
        pendingEffort: next?.effort,
      });
    }
  };

  const handleControlReq = async (req: ControlRequest): Promise<void> => {
    rmSync(join(controlDir(spec.id), req.file), { force: true });
    if (ended || stopping) {
      writeControlResult(spec.id, req.file, { ok: false, error: `${spec.name} is stopping` });
      return;
    }
    if (!req.model && !req.effort) {
      writeControlResult(spec.id, req.file, { ok: false, error: "at least one of model or effort is required" });
      return;
    }
    // Validate both model and effort before applying or queuing either.
    let resolvedModel: ResolvedConfigSetting | undefined;
    let resolvedEffort: ResolvedConfigSetting | undefined;
    try {
      if (req.model) resolvedModel = resolveConfigSetting(currentOpts, availableModels, spec.name, "model", req.model);
      if (req.effort) resolvedEffort = resolveConfigSetting(currentOpts, availableModels, spec.name, "effort", req.effort);
    } catch (e) {
      writeControlResult(spec.id, req.file, { ok: false, error: (e as Error).message });
      return;
    }
    if (busy) {
      pendingConfig = {
        ...(pendingConfig ?? {}),
        ...(resolvedModel ? { model: resolvedModel.value } : {}),
        ...(resolvedEffort ? { effort: resolvedEffort.value } : {}),
      };
      save({ pendingModel: pendingConfig.model, pendingEffort: pendingConfig.effort });
      const parts = [
        ...(pendingConfig.model ? [`model=${pendingConfig.model}`] : []),
        ...(pendingConfig.effort ? [`effort=${pendingConfig.effort}`] : []),
      ];
      log(`queued live config update (turn in flight): ${parts.join(" ")}`);
      const result: ModelUpdateResult = {
        applied: false,
        queued: true,
        model: st.model,
        effort: st.effort ?? null,
        ...(pendingConfig.model ? { pendingModel: pendingConfig.model } : {}),
        ...(pendingConfig.effort ? { pendingEffort: pendingConfig.effort } : {}),
      };
      writeControlResult(spec.id, req.file, { ok: true, result });
      return;
    }
    applyingConfig = true;
    try {
      const parts: string[] = [];
      if (resolvedModel) {
        st.model = await applyResolved(resolvedModel);
        parts.push(`model=${st.model}`);
      }
      if (resolvedEffort) {
        // Re-resolve against currentOpts in case changing model updated the available options.
        const eff = resolveConfigSetting(currentOpts, availableModels, spec.name, "effort", req.effort!);
        st.effort = await applyResolved(eff);
        parts.push(`effort=${st.effort}`);
      }
      save({
        model: st.model,
        effort: st.effort ?? null,
        pendingModel: pendingConfig?.model,
        pendingEffort: pendingConfig?.effort,
      });
      log(`live config updated: ${parts.join(" ")}`);
      writeControlResult(spec.id, req.file, {
        ok: true,
        result: { applied: true, queued: false, model: st.model, effort: st.effort ?? null },
      });
    } catch (e) {
      save({ model: st.model, effort: st.effort ?? null });
      writeControlResult(spec.id, req.file, { ok: false, error: (e as Error).message });
    } finally {
      applyingConfig = false;
    }
    void pump();
  };

  const drainControl = async (): Promise<void> => {
    if (drainingControl) {
      controlAgain = true;
      return;
    }
    drainingControl = true;
    try {
      do {
        controlAgain = false;
        for (const req of controlRequests(spec.id)) {
          await handleControlReq(req);
        }
      } while (controlAgain);
    } finally {
      drainingControl = false;
    }
  };

  // The next message and its inbox file, which is removed only once its user line is written, so
  // a crash before then leaves it in the inbox.
  const takeInbox = (): { text: string; from?: string | null; file?: string } | null => {
    if (queue.length) {
      const m = queue.shift()!;
      return { text: m.text, from: m.from };
    }
    const m = inbox(spec.id)[0];
    return m ? { text: m.text, from: m.from, file: join(inboxDir(spec.id), m.file) } : null;
  };
  const pump = async (): Promise<void> => {
    if (busy || ended || stopping || applyingConfig) return;
    if (!queue.length && !inbox(spec.id).length) return;
    // Both checks come before a message leaves the inbox, so a session they end keeps it there.
    busy = true;
    await holding;
    if (ended || stopping) {
      busy = false;
      return;
    }
    if (pendingConfig) await applyPendingConfig();
    if (ended || stopping) {
      busy = false;
      return;
    }
    const unsafe = unsafeNow();
    if (unsafe) return fail(unsafe);
    const next = takeInbox();
    if (next === null) {
      busy = false;
      return;
    }
    const { text } = next;
    const isCompact = next.from === "autocompact";
    if (next.from !== "idle-work" && !isCompact) idleNudged = false;
    save({ state: "working", status: "busy" });
    setStatus("UserPromptSubmit");
    line({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
    if (next.file) rmSync(next.file, { force: true });
    let turnOk = false;
    let turnUsage: unknown;
    try {
      const r = await peer.request<{ stopReason?: string; usage?: unknown }>("session/prompt", { sessionId: st.sessionId, prompt: [{ type: "text", text }] });
      flushSaid();
      turnOk = r?.stopReason !== "error";
      turnUsage = r?.usage;
      line({ type: "turn-end", stopReason: r?.stopReason ?? null, model: st.model, ...(r?.usage ? { usage: r.usage } : {}) });
    } catch (e) {
      flushSaid();
      if (ended) return;
      log(`prompt failed: ${(e as Error).message}`);
      line({ type: "turn-end", stopReason: "error", model: st.model, error: (e as Error).message });
    }
    if (!ended && !stopping && pendingConfig) await applyPendingConfig();
    busy = false;
    if (ended) return;
    let compactQueued = false;
    if (!stopping && compactor) {
      const decision = compactor.onTurnEnd({ isCompact, ok: turnOk, usage: turnUsage });
      if (decision.trigger) {
        if (compactAvailable === false) {
          if (!compactUnavailableLogged) {
            compactUnavailableLogged = true;
            log(`autocompact: context ${decision.used} >= ${compactor.currentThreshold}, but agy does not advertise /compact; skipping`);
          }
        } else {
          log(`autocompact: context ${decision.used} >= ${compactor.currentThreshold}, queuing /compact`);
          queue.unshift({ text: "/compact", from: "autocompact" });
          compactQueued = true;
        }
      } else if (decision.reason === "post-compact-still-over") {
        log(`autocompact: post-compaction context ${decision.used} still >= ${compactor.threshold}; raising next floor to ${compactor.currentThreshold}`);
      } else if (decision.reason === "compact-failed") {
        log("autocompact: /compact turn failed; backing off");
      }
    }
    if (!compactQueued) {
      save({ state: "done", status: "idle" });
      setStatus("Stop");
    }
    if (spec.role === "lead" && ws && !idleNudged && !queue.length && !inbox(spec.id).length) {
      let work: string[] = [];
      try { work = idleWorkFor(ws); } catch {}
      if (work.length) {
        idleNudged = true;
        queue.push({ text: idleText(work), from: "idle-work" });
      }
    }
    void drainControl();
    void pump();
  };

  try {
    const init = await peer.request<any>("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "superfactory", version: "0" },
    });
    if (init?.protocolVersion !== PROTOCOL_VERSION) throw new Error(`agy speaks ACP ${String(init?.protocolVersion)}, not ${PROTOCOL_VERSION}`);
    const caps = init.agentCapabilities ?? {};
    let mcp: unknown[] = [];
    if (spec.mcpConfig) mcp = mcpServers(readFileSync(spec.mcpConfig, "utf8"));
    if (spec.workspace) {
      mcp.push({
        name: "factory",
        command: process.execPath,
        args: [CLI, "--workspace", spec.workspace, "mcp", "--agent", spec.name, ...(spec.fromHost ? ["--from-host", spec.fromHost] : [])],
        env: [],
      });
    }
    const brief = spec.appendix ? readFileSync(spec.appendix, "utf8") : null;
    // A brief goes in as an addition to the system prompt where agy offers one, else ahead of the first prompt.
    const viaSystem = !!brief && caps._meta?.antigravity?.systemPrompt?.append === true;
    const meta = viaSystem ? { _meta: { antigravity: { systemPrompt: { append: brief } } } } : {};
    let setup: any;
    if (spec.load) {
      const resume = !!caps.sessionCapabilities?.resume;
      if (!resume && !caps.loadSession) throw new Error("agy offers neither session/resume nor session/load");
      setup = await peer.request(resume ? "session/resume" : "session/load", { sessionId: spec.load, cwd: spec.cwd, mcpServers: mcp, ...meta });
      st.sessionId = spec.load;
    } else {
      setup = await peer.request("session/new", { cwd: spec.cwd, mcpServers: mcp, ...meta });
      if (typeof setup?.sessionId !== "string") throw new Error("session/new gave no sessionId");
      st.sessionId = setup.sessionId;
    }
    currentOpts = Array.isArray(setup?.configOptions) ? setup.configOptions : [];
    availableModels = setup?.models?.availableModels;
    // The agy that runs is the only list of its models: factory.toml's model is checked here.
    const startSet = (what: "model" | "effort", want: string) =>
      applySetting(what, want, {
        notOffered: `Set ${what} in factory.toml to one of them`,
        noSetting: `Take ${what} out of ${spec.name}'s entry in factory.toml`,
      });
    // A session that reports no mode is held through its updates.
    const mode = modeOf(setup?.configOptions, setup?.modes);
    if (mode) modeVia = mode.via === "config" ? { via: "config", id: mode.id } : { via: "modes" };
    if (mode && mode.current !== HELD_MODE) {
      if (!mode.offersDefault) throw new Error(`agy is in mode ${String(mode.current)} and offers no "${HELD_MODE}" mode`);
      await setDefault();
    }
    if (spec.model) st.model = await startSet("model", spec.model);
    if (spec.effort) st.effort = await startSet("effort", spec.effort);
    transcript = transcriptFile(spec.cwd, st.sessionId!);
    mkdirSync(dirname(transcript), { recursive: true });
    appendFileSync(transcript, JSON.stringify({ type: "agent-name", agentName: spec.name, sessionId: st.sessionId }) + "\n");
    save({ transcript, model: st.model, effort: st.effort ?? null });
    setStatus("SessionStart");
    log(`session ${st.sessionId}${spec.load ? " (loaded)" : ""}, transcript ${transcript}`);
    if (spec.role === "lead" && spec.workspace) {
      // Hold the board's message inbox for the lead and enqueue every human message and watcher note.
      inboxChild = spawn(process.execPath, [CLI, "--workspace", spec.workspace, "board", "--inbox", "--jsonl"], {
        cwd: spec.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      inboxChild.stderr?.on("data", (d) => log(`inbox: ${String(d).trimEnd()}`));
      createInterface({ input: inboxChild.stdout! }).on("line", (raw) => {
        if (!raw.trim()) return;
        try {
          const m = JSON.parse(raw) as { text?: string; error?: string };
          if (m.error) log(`inbox: ${m.error}`);
          else if (typeof m.text === "string" && m.text) {
            enqueue(spec.id, m.text, "inbox");
            void pump();
          }
        } catch {}
      });
    }
    queue.push({ text: brief && !viaSystem ? `${brief.trimEnd()}\n\n---\n\n${spec.prompt}` : spec.prompt, from: FIRST_PROMPT });
  } catch (e) {
    const m = e instanceof AcpError && e.code === -32000 ? `${e.message}: agy is not logged in (agy acp --login)` : (e as Error).message;
    fail(`setup failed: ${m}`);
    return end;
  }

  watch(controlDir(spec.id), () => void drainControl()).on("error", () => {});
  setInterval(() => void drainControl(), 500).unref();
  await drainControl();
  watch(inboxDir(spec.id), () => void pump()).on("error", () => {});
  setInterval(() => void pump(), 2000).unref();
  void pump();
  const keep = setInterval(() => {}, 1 << 30);
  const code = await end;
  clearInterval(keep);
  return code;
}

if (process.argv[1] && /agy-supervisor\.js$/.test(process.argv[1])) {
  let spec: SupervisorSpec;
  try {
    spec = parseSpec(process.argv.slice(2), process.cwd());
  } catch (e) {
    console.error(`agy-supervisor: ${(e as Error).message}`);
    process.exit(2);
  }
  void supervise(spec).then((code) => setTimeout(() => process.exit(code), 200));
}
