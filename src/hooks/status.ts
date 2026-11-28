// Every hook event in one session, as 1-3 plain words for the board, run as
// `factory --workspace W hook status --agent A [--inbox]`.
//
// Registered for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, PreCompact and
// SessionEnd. Writes logs/run/status-<agent>.json, which the board reads, with the transcript path
// the board reads receipts from.
//
// With --inbox, which only the lead gets, a Stop also checks the message page inbox. If nothing
// holds it, the stop is blocked once with the instruction to arm it: one background
// `board --inbox --once`, which holds the inbox until a message comes and wakes the session only
// then. Nothing re-arms it on a timer.
//
// A hook that fails must not cost the session anything, so every error ends in exit 0.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { backend } from "../backends/index.js";
import { inboxHeld } from "../board/inbox.js";
import { lead } from "../fleet.js";
import { idleWorkFor } from "../idle.js";
import { factoryCommand, type HookResult, shq } from "../settings.js";
import { capitalize } from "../util.js";
import { openWorkspace, resolveWorkspace, type Workspace } from "../workspace.js";

export const statusFile = (ws: Workspace, agent: string) => join(ws.runDir, `status-${agent}.json`);

// The lead's status hook writes its last word there, with the transcript path the receipts read.
export function leadStatus(ws: Workspace): { words?: string; transcript?: string } {
  try {
    return JSON.parse(readFileSync(statusFile(ws, lead(ws).name), "utf8"));
  } catch {
    return {};
  }
}

export const armText = (ws: Workspace) =>
  `The message page inbox is not armed, so ${ws.config.human.name}'s messages and the watchers' notes are waiting for it. ` +
  `Arm it now: run \`${factoryCommand()} --workspace ${shq(ws.dir)} board --inbox --once\` with Bash, run_in_background true. ` +
  `It holds the inbox and exits 0 with what came the moment a message or note arrives, which wakes you: run it again first, then act on what came. ` +
  `If it exits non-zero, it says why (another holder has the inbox, or the lock is broken): do not run it again, and tell ${ws.config.human.name} either way, since a holder you did not start may be one whose output nobody reads. ` +
  `No timeout and no re-arm on a timer. Then carry on with whatever you were doing.`;

export const idleText = (work: string[]) =>
  `There is work waiting while you go idle:\n` +
  work.map((w) => `  - ${w}`).join("\n") +
  `\nDispatch it, run the review, or record why it must wait (\`factory state <TICKET> blocked\`), then stop again.`;

export const EVENT_WORDS: Record<string, string> = {
  SessionStart: "starting", UserPromptSubmit: "reading", PostToolUse: "thinking",
  Stop: "idle", PreCompact: "compacting", SessionEnd: "offline",
};

const TOOL_WORDS: Record<string, string> = {
  Read: "reading", Grep: "reading", Glob: "reading", LS: "reading",
  Edit: "editing", Write: "editing", MultiEdit: "editing", NotebookEdit: "editing",
  Agent: "delegating", Task: "delegating", invoke_subagent: "delegating",
  WebFetch: "researching", WebSearch: "researching",
  ListAgents: "checking the team", Monitor: "listening", TaskStop: "stopping a job",
  ToolSearch: "thinking", Skill: "working", Artifact: "publishing",
};

// First match wins, so the specific factory commands come before the bare one.
const BASH_WORDS: [RegExp, string][] = [
  [/phpunit|vitest|pytest|yarn (run )?test|npm test|make test/, "running tests"],
  [/\bfactory say\b/, "writing to you"],
  [/\bfactory (pr-|delta-range)/, "checking a PR"],
  [/\bfactory stack\b/, "minding stacks"],
  [/\bboard --inbox\b/, "listening"],
  [/\bfactory\b/, "updating the board"],
  [/\bgh pr\b/, "checking a PR"],
  [/\bgh\b/, "checking GitHub"],
  [/\bgit push\b/, "pushing"],
  [/\bgit\b/, "checking git"],
  [/docker/, "minding stacks"],
  [/jira/, "checking Jira"],
];

const MCP_WORDS: [string, string][] = [
  ["atlassian", "checking Jira"], ["slack", "checking Slack"], ["playwright", "using the browser"], ["chrome", "using the browser"],
];

export function wordsForTool(ws: Workspace, messageTool: string | null, name: string, input: Record<string, unknown>): string {
  if (name === messageTool || name === "mcp__factory__SendMessage" || name === "mcp_factory_SendMessage") {
    const to = String(input.to ?? "").replace(/\s*\[.*$/, "").trim();
    return to && to !== "main" ? `messaging ${capitalize(to)}` : "messaging";
  }
  if (name === "mcp__factory__ListAgents" || name === "mcp_factory_ListAgents") return "checking the team";
  if (name === "PushNotification") return `notifying ${ws.config.human.name}`;
  if (name === "Bash") {
    const cmd = String(input.command ?? "");
    return BASH_WORDS.find(([re]) => re.test(cmd))?.[1] ?? "running a command";
  }
  if (name.startsWith("mcp__")) {
    const low = name.toLowerCase();
    return MCP_WORDS.find(([k]) => low.includes(k))?.[1] ?? "using a tool";
  }
  return TOOL_WORDS[name] ?? "working";
}

export function writeStatus(
  ws: Workspace,
  agent: string,
  data: { words: string; event: string; transcript?: string | null; session?: string | null },
): void {
  mkdirSync(ws.runDir, { recursive: true });
  const file = statusFile(ws, agent);
  const tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify({
    t: Date.now() / 1000,
    words: data.words,
    event: data.event,
    transcript: data.transcript ?? null,
    session: data.session ?? null,
  }));
  renameSync(tmp, file);
}

interface Event {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  transcript_path?: string;
  session_id?: string;
  stop_hook_active?: boolean;
}

function status(argv: string[], input: string, workspace: string | undefined): HookResult {
  const { values } = parseArgs({ args: argv, options: { agent: { type: "string" }, inbox: { type: "boolean" } }, strict: true });
  const agent = values.agent;
  if (!agent || !/^[a-z][a-z0-9-]*$/.test(agent)) return { code: 0 };
  const d = JSON.parse(input) as Event;
  const ev = d.hook_event_name ?? "";
  const ws = openWorkspace(resolveWorkspace({ flag: workspace }));
  // A name not in [[agents]] runs under claude, as an agent with no backend does.
  const messageTool = backend(ws.config.agents.find((a) => a.name === agent)?.backend ?? "claude").messageTool;
  const words = ev === "PreToolUse" ? wordsForTool(ws, messageTool, d.tool_name ?? "", d.tool_input ?? {}) : EVENT_WORDS[ev];
  if (!words) return { code: 0 };
  writeStatus(ws, agent, { words, event: ev, transcript: d.transcript_path ?? null, session: d.session_id ?? null });
  if (ev === "Stop" && values.inbox && !d.stop_hook_active) {
    const reasons: string[] = [];
    if (!inboxHeld(ws)) reasons.push(armText(ws));
    let work: string[] = [];
    try {
      work = idleWorkFor(ws);
    } catch {
      work = [];
    }
    if (work.length) reasons.push(idleText(work));
    if (reasons.length)
      return { code: 0, stdout: JSON.stringify({ decision: "block", reason: reasons.join("\n\n") }) + "\n" };
  }
  return { code: 0 };
}

export function hook(argv: string[], input: string, workspace?: string): HookResult {
  try {
    return status(argv, input, workspace);
  } catch {
    return { code: 0 };
  }
}
