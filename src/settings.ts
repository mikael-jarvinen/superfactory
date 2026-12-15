import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowClosePath } from "./allow-close.js";
import { isSettingsPath } from "./config.js";
import { lead } from "./fleet.js";
import { POLICIES, type Policy, TMP_ROOTS } from "./hooks/guard.js";
import { WAKE_HOOK_TIMEOUT_S } from "./hooks/wake.js";
import type { Workspace } from "./workspace.js";
import { die, realpathLoose } from "./util.js";

// wake is in every session's settings whatever the template says, so it is never listed in one.
export const HOOKS = ["guard", "status", "no-dialogs", "no-side-channels", "marked-comments", "wake", "appendix"] as const;
export type HookName = (typeof HOOKS)[number];

export interface HookResult {
  code: number;
  stdout?: string;
  stderr?: string;
}

export const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

export const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// This node running this cli.js, so a hook never depends on the PATH its session happens to have.
export const factoryCommand = () => `${shq(process.execPath)} ${shq(CLI)}`;

// A template is templates/<name>.json, or a file of the same shape named by path:
//   hooks           the hooks this role runs; config's extra_hooks are added
//   guard           the guard's policy, when hooks has guard
//   tracker_writes  true for the lead, the one role that moves tickets. Another role that uses the
//                   same template is refused them all the same, and may read
//   write_dirs      "logs" or "state": where a readonly guard also lets a redirect write
//   work_dir        a readonly role's own scratch directory under its cwd, where Edit and Write
//                   and the guard's redirects are allowed: what a designer publishes is written there
//   settings        Claude Code settings, passed through, with the computed parts below added
interface Template {
  hooks: HookName[];
  guard?: Policy;
  trackerWrites: boolean;
  writeDirs: (keyof typeof WRITE_DIRS)[];
  workDir?: string;
  settings: Record<string, unknown>;
}

const WRITE_DIRS = { logs: (ws: Workspace) => ws.logsDir, state: (ws: Workspace) => ws.stateDir };

export function templateNames(): string[] {
  return readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)).sort();
}

function loadTemplate(file: string): Template {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (e) {
    return die(`settings template ${file}: ${(e as Error).message}`);
  }
  const problems: string[] = [];
  const known = ["hooks", "guard", "tracker_writes", "write_dirs", "work_dir", "settings"];
  for (const k of Object.keys(doc)) if (!known.includes(k)) problems.push(`${k}: unknown key; keys are ${known.join(", ")}`);
  const hooks = doc.hooks ?? [];
  if (!Array.isArray(hooks) || hooks.some((h) => !(HOOKS as readonly unknown[]).includes(h))) problems.push(`hooks: must be an array of ${HOOKS.join(", ")}`);
  const guard = doc.guard;
  if (guard !== undefined && !(POLICIES as readonly unknown[]).includes(guard)) problems.push(`guard: must be one of ${POLICIES.join(", ")}`);
  if (Array.isArray(hooks) && hooks.includes("guard") && guard === undefined) problems.push("guard: missing, and hooks has guard");
  const writeDirs = doc.write_dirs ?? [];
  if (!Array.isArray(writeDirs) || writeDirs.some((d) => !Object.hasOwn(WRITE_DIRS, d as string))) problems.push(`write_dirs: must be an array of ${Object.keys(WRITE_DIRS).join(", ")}`);
  const workDir = doc.work_dir;
  if (workDir !== undefined && (typeof workDir !== "string" || !/^[\w.-]+$/.test(workDir) || workDir === "." || workDir === ".."))
    problems.push("work_dir: must be one directory name under the role's cwd");
  if (workDir !== undefined && guard !== "readonly") problems.push("work_dir: only a readonly guard needs one");
  const settings = doc.settings ?? {};
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) problems.push("settings: must be an object");
  if (problems.length) die(`settings template ${file} has ${problems.length} problem${problems.length === 1 ? "" : "s"}:\n` + problems.map((p) => `  ${p}`).join("\n"));
  return {
    hooks: hooks as HookName[], guard: guard as Policy | undefined, trackerWrites: doc.tracker_writes === true,
    writeDirs: writeDirs as Template["writeDirs"], workDir: workDir as string | undefined, settings: settings as Record<string, unknown>,
  };
}

// Set for every session whatever the template says: memory off, and the peer settings the design
// lists under Claude Code integration. isolatePeerMachines comes from [peers].
const BASE = { autoMemoryEnabled: false, crossSessionInbound: "accept", isolatePeerMachines: true };

const DIALOGS = "EnterPlanMode|ExitPlanMode|AskUserQuestion";
const CHAT = "mcp__claude_ai_Slack__.*";
// Every MCP tool: the hook picks the GitHub comment tools itself (MCP_COMMENT_TOOLS, any case).
const COMMENT_TOOLS = "Bash|mcp__.*";
// The tracker's write tools, Jira's and Confluence's, refused for every role but the lead. Whatever
// [tracker] kind is: a session has the connectors of the human's own account, so a workspace with no
// tracker, or a local one, can still reach their Jira. Reads stay open to everyone. Jira comes through the
// "claude.ai Atlassian MCP" connector (mcp__claude_ai_Atlassian_MCP__*), whose execute-family tools
// run any discovered operation; the older "claude.ai Atlassian" connector's names stay covered in
// case it comes back.
const TRACKER_WRITES =
  "mcp__claude_ai_Atlassian(_MCP)?__(" +
    "transitionJiraIssue|editJiraIssue|createJiraIssue|addOrEditJiraIssueComment|createConfluenceContent|updateConfluenceContent|" +
    "executeWrite|executeDestructive|addGraphContext|" +
    "addCommentToJiraIssue|addWorklogToJiraIssue|createIssueLink|createConfluencePage|updateConfluencePage|" +
    "createConfluenceFooterComment|createConfluenceInlineComment)";
const STATUS_EVENTS = ["UserPromptSubmit", "Stop", "SessionStart", "PreCompact", "SessionEnd"];

// macOS roots nobody's work lives under. Home and the workspace's own trees are added per render.
const SYSTEM_ROOTS = ["/Library", "/System", "/Volumes", "/etc", "/opt", "/usr"];

// Where a readonly session may not Edit: every home directory, the workspace, the checkouts, and
// the system. Deny beats allow, so a root that held /tmp would take /tmp with it; none does.
function editDenyRoots(ws: Workspace): string[] {
  const home = homedir();
  const homes = dirname(home) === "/" ? home : dirname(home);
  const all = [...new Set([homes, ws.dir, ws.config.paths.repos, ...Object.values(ws.config.repos).map((r) => r.path), ...SYSTEM_ROOTS])];
  return all.filter((p) => !all.some((q) => q !== p && p.startsWith(q + "/")));
}

// The deny rules with `keep` left editable. Deny beats allow, so a root above `keep` cannot be
// denied whole: it is replaced by what is in it, level by level down to `keep`. Each checkout stays
// denied whole, and so does everything beside the path to `keep`. Something created beside that
// path after the render is not covered until the next launch; the readonly guard still refuses
// every write to it through Bash.
export function editDenyRules(roots: string[], keep?: string): string[] {
  const rule = (p: string) => {
    let dir = true;
    try {
      dir = statSync(p).isDirectory();
    } catch {
      dir = true;
    }
    return dir ? `Edit(/${p}/**)` : `Edit(/${p})`;
  };
  const out: string[] = [];
  const carve = (dir: string) => {
    for (const e of readdirSync(dir).sort()) {
      const p = join(dir, e);
      if (p === keep) continue;
      if (keep!.startsWith(p + "/")) carve(p);
      else out.push(rule(p));
    }
  };
  for (const r of roots) {
    if (!keep || (keep !== r && !keep.startsWith(r + "/"))) out.push(rule(r));
    else if (keep !== r) carve(r);
  }
  return out;
}

interface HookEntry {
  matcher?: string;
  hooks: { type: "command"; command: string; timeout: number }[];
}

export interface SessionSettings {
  name: string;
  role: string;
  template: string;
  cwd?: string;
  extraHooks?: string[];
  permissionMode?: string;
  env?: Record<string, string>;
  host?: string;
}

// Renders one session's settings into logs/run/settings-<name>.json and returns the path. Every
// hook command carries what the hook needs to know about the session, the guard's role above all,
// so no hook reads it from anywhere else. messageTool is the tool the session's backend sends
// messages with, which the wake hook runs before; a backend's installSettings passes its own, null
// for one with no message tool.
export function renderSettings(ws: Workspace, s: SessionSettings, messageTool: string | null): string {
  const file = isSettingsPath(s.template) ? s.template : join(TEMPLATES_DIR, `${s.template}.json`);
  if (!existsSync(file))
    die(isSettingsPath(s.template) ? `settings for ${s.name}: ${file} does not exist`
      : `settings for ${s.name}: no template ${JSON.stringify(s.template)}; templates are ${templateNames().join(", ")}`);
  const t = loadTemplate(file);
  for (const h of s.extraHooks ?? [])
    if (!(HOOKS as readonly string[]).includes(h)) die(`settings for ${s.name}: extra hook ${JSON.stringify(h)} is not a hook; hooks are ${HOOKS.join(", ")}`);
  const names = [...new Set([...t.hooks, ...((s.extraHooks ?? []) as HookName[])])];

  const out: Record<string, unknown> = { ...BASE, isolatePeerMachines: ws.config.peers.isolateMachines };
  for (const [k, v] of Object.entries(structuredClone(t.settings))) if (!(k in BASE)) out[k] = v;

  const perms = (out.permissions ?? {}) as { deny?: string[]; allow?: string[]; defaultMode?: string };
  const org = ws.config.github.org;
  const fill = (rules: string[] = []) => rules.flatMap((r) => (!r.includes("{org}") ? [r] : org ? [r.replaceAll("{org}", org)] : []));
  const deny = fill(perms.deny);
  const allow = fill(perms.allow);
  let work: string | undefined;
  if (t.workDir) {
    if (!s.cwd) die(`settings for ${s.name}: the template has a work_dir, and the role has no cwd`);
    work = join(s.cwd, t.workDir);
    mkdirSync(work, { recursive: true });
  }
  if (t.guard === "readonly") {
    deny.push(...editDenyRules(editDenyRoots(ws), work));
    allow.unshift(...TMP_ROOTS.map((p) => `Edit(/${p}/**)`), ...(work ? [`Edit(/${work}/**)`] : []));
  }
  // The lead moves records with `factory state`, which checks each move, never by editing the files. By
  // role, as other roles may use the lead's template. A link to the directory is covered too: Claude
  // Code checks a rule against the path a link leads to.
  if (s.role === "lead") deny.push(...new Set([ws.stateDir, realpathLoose(ws.stateDir)].map((p) => `Edit(/${p}/**)`)));
  if (deny.length) perms.deny = deny;
  else delete perms.deny;
  if (allow.length) perms.allow = allow;
  else delete perms.allow;
  // --permission-mode does not survive every restart path; the settings file does
  if (s.permissionMode) perms.defaultMode = s.permissionMode;
  if (Object.keys(perms).length) out.permissions = perms;
  if (s.env && Object.keys(s.env).length) out.env = { ...(out.env as Record<string, string> | undefined), ...s.env };

  const hooks = (out.hooks ?? {}) as Record<string, HookEntry[]>;
  const add = (event: string, matcher: string | undefined, args: string[], timeout: number) =>
    (hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: `${factoryCommand()} ${args.map(shq).join(" ")}`, timeout }] });
  const leadName = lead(ws).name;
  // Every role sends messages, and a message to a session that is off is lost, so every role wakes
  // its recipient first.
  const wakeArgs = ["--workspace", ws.dir, "hook", "wake", ...(s.host ? ["--from-host", s.host] : [])];
  if (messageTool) add("PreToolUse", messageTool, wakeArgs, WAKE_HOOK_TIMEOUT_S);
  // a failed send from a host, to an agent it cannot wake, is explained
  if (s.host && messageTool) for (const ev of ["PostToolUse", "PostToolUseFailure"]) add(ev, messageTool, wakeArgs, 10);
  for (const h of names) {
    if (h === "wake" || h === "appendix") continue;
    if (h === "guard") {
      const dirs = [...t.writeDirs.map((d) => WRITE_DIRS[d](ws)), ...(work ? [work] : [])].flatMap((d) => ["--write-dir", d]);
      const repos = t.guard === "protect" ? [...(org ? ["--org", org] : []), ...ws.config.github.ownRepos.flatMap((r) => ["--own-repo", r])] : [];
      // only the lead closes a product PR, and only one the human named
      const close = t.guard === "protect" && s.role === "lead" ? ["--allow-close", allowClosePath(ws.stateDir)] : [];
      // only the lead merges on a lead_merges repo; nobody else's settings name them
      const merges = t.guard === "protect" && s.role === "lead" ? ws.config.github.leadMerges.flatMap((r) => ["--lead-merge", r]) : [];
      // the GitHub MCP tools merge, close and comment as gh does, so the guard sees them too, under
      // whatever name their server has; it passes every other server's tools
      add("PreToolUse", "Bash|Read|Grep|mcp__.*", ["hook", "guard", "--role", s.role, "--policy", t.guard as Policy, ...dirs, ...repos, ...close, ...merges], 10);
    } else if (h === "no-dialogs") {
      add("PreToolUse", DIALOGS, ["hook", "no-dialogs", "--lead", leadName], 5);
    } else if (h === "marked-comments") {
      add("PreToolUse", COMMENT_TOOLS, ["hook", "marked-comments"], 5);
    } else if (h === "no-side-channels") {
      // the role decides whether a Slack read passes (hooks/no-side-channels.ts)
      add("PreToolUse", CHAT, ["hook", "no-side-channels", "--lead", leadName, "--role", s.role], 5);
      if (!t.trackerWrites || s.role !== "lead") add("PreToolUse", TRACKER_WRITES, ["hook", "no-side-channels", "--lead", leadName], 5);
    } else {
      // The inbox is the lead's, so only the lead's stop is held for it.
      const args = ["--workspace", ws.dir, "hook", "status", "--agent", s.name, ...(s.role === "lead" ? ["--inbox"] : [])];
      add("PreToolUse", "*", args, 5);
      add("PostToolUse", "*", args, 5);
      for (const ev of STATUS_EVENTS) add(ev, undefined, args, 5);
    }
  }
  if (Object.keys(hooks).length) out.hooks = hooks;

  mkdirSync(ws.runDir, { recursive: true });
  const path = join(ws.runDir, `settings-${s.name}.json`);
  // Through a temp file and a rename: two watchers can render the same file at
  // once, and a session must never read one half written.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n");
  renameSync(tmp, path);
  return path;
}
