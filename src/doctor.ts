// `factory doctor`: what this machine and this workspace lack to run the fleet.
//
// Every check comes from config, never from a list of tools: a repo is checked because [repos]
// names it, a prompt because a scheduled job reads it, ffmpeg because the workspace records demos.
// The last lines are each stack script's own `doctor`, under the stack's name. One line per check,
// `ok <what>` or `MISSING <what> [fix: <step>]`, the shape the stack contract uses.
//
// It reads only. Nothing here installs, starts or changes anything; a fix is text for the human.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { boardPid } from "./board/server.js";
import { agyBin, agySettingsFile } from "./backends/agy-store.js";
import { unsafeSettings } from "./backends/agy-supervisor.js";
import { isSettingsPath, ROLES } from "./config.js";
import { claudeBin, executable } from "./fleet.js";
import { findPlaywright } from "./gate/demo.js";
import { ghBin } from "./gate/github.js";
import { checks as schedulerChecks } from "./scheduler/index.js";
import { TEMPLATES_DIR, templateNames } from "./settings.js";
import { stackDoctor } from "./stacks/engine.js";
import { trackerOf } from "./tracker/read.js";
import { roleOf } from "./launch.js";
import { claudeBackend } from "./backends/claude.js";
import { ask, probe, Unreachable } from "./remote.js";
import { SCOPE } from "./scope.js";
import { allRecs, COLLEAGUE_REVIEW_OFF, stranded, usesState } from "./state.js";
import { repoTransport } from "./transport.js";
import { local } from "./transport.js";
import { promptPath } from "./watchers/job.js";
import type { Workspace } from "./workspace.js";
import { run, squash } from "./util.js";
import { type Check, okIf } from "./check.js";

export const line = (c: Check) =>
  c.status === "unchecked" ? `NOT CHECKED ${c.what}` : c.status === "ok" ? `ok ${c.what}` : `MISSING ${c.what}${c.fix ? ` [fix: ${c.fix}]` : ""}`;

// The combined output of a command that succeeded, or undefined.
function out(cmd: string, args: string[]): string | undefined {
  const r = run(cmd, args);
  return r.status === 0 ? (r.stdout + r.stderr).trim() : undefined;
}

export function versionAtLeast(text: string | undefined, want: [number, number]): boolean {
  const m = /(\d+)\.(\d+)/.exec(text ?? "");
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > want[0] || (major === want[0] && minor >= want[1]);
}

const nonEmpty = (p: string) => {
  try {
    const st = statSync(p);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
};

const onPath = (name: string) =>
  (process.env.PATH ?? "").split(delimiter).map((d) => join(d, name)).find((p) => p.startsWith(sep) && executable(p));

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

// The workspace's own files by their path inside it, everything else as it is.
const shown = (ws: Workspace, p: string) => (p.startsWith(ws.dir + sep) ? relative(ws.dir, p) : p);

// ---------------------------------------------------------------- the machine

// `claude auth status` reads the stored login and says loggedIn for one that expired and can no
// longer be refreshed, so the login is used: one word from the smallest model, with no tools, no
// hooks and no session kept, for a small fraction of a cent.
const LOGIN_TIMEOUT_S = 60;
function claudeLogin(claude: string): Check {
  const what = "claude's login works (it answered a one-word prompt)";
  const r = run(claude, ["-p", "--model", "haiku", "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--settings", '{"disableAllHooks":true}',
    "--system-prompt", "Reply with the word ok.", "ok?"], { cwd: tmpdir(), input: "", timeout: LOGIN_TIMEOUT_S * 1000 });
  if (r.status === 0) return { status: "ok", what };
  if (r.status === 124) return { status: "unchecked", what: `whether claude's login works: it is stored, and a one-word prompt got no answer in ${LOGIN_TIMEOUT_S} s` };
  const said = squash(r.stdout.trim() || r.stderr.trim(), 200) || `exit ${r.status}`;
  return { status: "missing", what: `claude's login works; a one-word prompt failed: ${said}`, fix: /log ?in|auth|expired/i.test(said) ? "claude auth login" : "run `claude -p hi` and fix what it says" };
}

// The flags a start passes are checked against the claude that is installed. `claude --bg` with one
// it does not know still says "backgrounded", and the session dies after it. claude names the first
// flag it does not know and starts nothing, so a last flag no claude knows makes this safe: it is
// the one named when every other is known.
const PROBE = "--factory-doctor-probe";
// 2.1.221 is the first to know --autocompact, the newest of those flags.
const UPDATE = "claude update, to 2.1.221 or later";
function claudeFlags(ws: Workspace, claude: string): Check {
  const flags = new Map<string, string[]>();
  for (const a of ws.config.agents) {
    if (a.host || a.backend !== "claude") continue;
    const role = roleOf(ws, a);
    const args = claudeBackend.launchArgs({
      name: a.name, role: a.role, prompt: "", appendixPath: "x", settings: "{}", addDirs: ["."], ...(a.remoteControl ? { remoteControl: a.name } : {}),
      ...(a.mcpConfig ?? role.mcpConfig ? { mcpConfig: "{}" } : {}), model: role.model, effort: role.effort, autocompact: role.autocompact, permissionMode: role.permissionMode,
    });
    // every flag but --bg, which would start the session, takes the one value after it
    args.forEach((f, i) => { if (f.startsWith("--") && f !== "--bg") flags.set(f, [f, args[i + 1] as string]); });
  }
  const unknown: string[] = [];
  for (;;) {
    const r = run(claude, [...[...flags.values()].flat(), PROBE], { cwd: tmpdir(), input: "", timeout: 20_000 });
    const named = /unknown option '([^']+)'/.exec(r.stderr + r.stdout)?.[1];
    if (named === PROBE) break;
    if (!named || !flags.delete(named)) return { status: "unchecked", what: `whether claude knows the flags the factory starts sessions with: ${squash(r.stderr.trim() || r.stdout.trim(), 200) || `exit ${r.status}`}` };
    unknown.push(named);
  }
  const ver = out(claude, ["--version"])?.split(" ")[0];
  return { status: okIf(!unknown.length), what: `claude${ver ? ` ${ver}` : ""} knows the flags the factory starts sessions with${unknown.length ? `, but not ${unknown.join(", ")}` : ""}`, fix: UPDATE };
}

function tools(ws: Workspace): Check[] {
  const checks: Check[] = [];
  const node = process.versions.node;
  checks.push({ status: okIf(versionAtLeast(node, [22, 0])), what: `Node 22 or later (running ${node})`, fix: "install Node 22 or later, then install this package again" });

  const localAgents = ws.config.agents.filter((a) => !a.host);
  const usesClaude = localAgents.some((a) => a.backend === "claude");
  const usesAgy = localAgents.some((a) => a.backend === "antigravity");

  let scoped = true;
  if (process.platform === "linux" && (usesClaude || usesAgy)) {
    const r = run("systemd-run", [...SCOPE, "true"]);
    scoped = r.status === 0;
    const said = r.stderr.trim().split("\n")[0];
    checks.push({
      status: okIf(scoped),
      what: `systemd-run --user --scope under agents.slice, which every ${usesClaude && !usesAgy ? "claude call" : "session"} runs in${scoped ? "" : ` (${said || `exit ${r.status}`})`}`,
      fix: `a user systemd with its bus: loginctl enable-linger ${process.env.USER ?? "$USER"}, and run from a login session (not sudo, su or a container) so XDG_RUNTIME_DIR points at it`,
    });
  }

  if (usesClaude) {
    const claude = claudeBin();
    const haveClaude = executable(claude);
    checks.push({ status: okIf(haveClaude), what: `claude at ${claude}`, fix: "install Claude Code (curl -fsSL https://claude.ai/install.sh | bash), or set CLAUDE_BIN" });
    if (haveClaude) {
      let loggedIn = false;
      try {
        loggedIn = (JSON.parse(out(claude, ["auth", "status", "--json"]) ?? "{}") as { loggedIn?: unknown }).loggedIn === true;
      } catch {
        loggedIn = false;
      }
      checks.push(loggedIn ? claudeLogin(claude) : { status: "missing", what: "claude logged in", fix: "claude auth login" });
      checks.push(claudeFlags(ws, claude));
      let lists = false;
      try {
        // with the ended ones, as a start asks for them
        lists = Array.isArray(local.sessions(true));
      } catch {
        lists = false;
      }
      checks.push({ status: okIf(lists), what: "claude agents --json, which lists background sessions", fix: scoped ? UPDATE : "fix the systemd-run scope above first" });
    }
  }

  if (usesAgy) {
    const agy = agyBin();
    const ver = out(agy, ["--version"]);
    checks.push({ status: okIf(ver !== undefined), what: `agy at ${agy}${ver ? ` (${ver.split("\n")[0]})` : ""}`, fix: "install Antigravity CLI (~/.local/bin/agy), or set SF_AGY_BIN" });
    const sf = agySettingsFile();
    const raw = existsSync(sf) ? readFileSync(sf, "utf8") : null;
    const why = unsafeSettings(raw);
    checks.push({ status: okIf(why === null), what: `${sf} holds permissions to the supervisor${why ? ` (${why})` : ""}`, fix: `remove toolPermission, agentMode and permissions.allow from ${sf}` });
  }

  const gh = ghBin();
  const haveGh = out(gh, ["--version"]) !== undefined;
  checks.push({ status: okIf(haveGh), what: `gh at ${gh.includes(sep) ? gh : (onPath(gh) ?? `${gh} on PATH`)}`, fix: "brew install gh, or set GH_BIN" });
  const ghIn = haveGh && out(gh, ["auth", "status"]) !== undefined;
  if (haveGh) checks.push({ status: okIf(ghIn), what: "gh logged in", fix: "gh auth login" });
  if (ghIn)
    for (const r of Object.values(ws.config.repos))
      checks.push({
        status: okIf(out(gh, ["api", `repos/${r.remote}`, "--jq", ".full_name"]) !== undefined),
        what: `gh can read ${r.remote} (repos.${r.key})`,
        fix: `ask for access to ${r.remote}, or gh auth refresh -s repo`,
      });

  const git = out("git", ["version"]);
  checks.push({
    status: okIf(versionAtLeast(git, [2, 31])),
    what: `git 2.31 or later, for rev-parse --path-format${git ? ` (${git.replace(/^git version /, "")})` : ""}`,
    fix: "install a newer git",
  });
  return checks;
}

// A repo is checked out where config resolves it, as its own top level, with its remote as origin.
export function checkouts(ws: Workspace): Check[] {
  return Object.values(ws.config.repos).map((r) => {
    let ok = false;
    const what = `${r.path} is a checkout of ${r.remote} (repos.${r.key})`;
    // A repo on another host is looked at there; its path is that host's, given absolute.
    if (r.host) {
      const got = ask(() => repoTransport(ws, r).checkout(r));
      if (got instanceof Unreachable) return { status: "unchecked" as const, what: `${what} on ${r.host}`, fix: got.brief };
      ok = got.top === r.path && got.origin.toLowerCase().includes(r.remote.toLowerCase());
      return { status: okIf(ok), what: `${what} on ${r.host}`, fix: `on ${r.host}: git clone https://github.com/${r.remote}.git ${r.path}, or set repos.${r.key}.path` };
    }
    if (isDir(r.path)) {
      const top = out("git", ["-C", r.path, "rev-parse", "--show-toplevel"]);
      const origin = top ? (out("git", ["-C", r.path, "remote", "get-url", "origin"]) ?? "") : "";
      ok = !!top && real(top) === real(r.path) && origin.toLowerCase().includes(r.remote.toLowerCase());
    }
    return {
      status: okIf(ok),
      what: `${r.path} is a checkout of ${r.remote} (repos.${r.key})`,
      fix: `git clone https://github.com/${r.remote}.git ${r.path}, or set repos.${r.key}.path`,
    };
  });
}

// ---------------------------------------------------------------- the workspace

export function workspaceFiles(ws: Workspace): Check[] {
  const checks: Check[] = [];
  const cfg = ws.config;
  for (const name of ROLES) {
    const role = cfg.roles[name];
    if (!role || !cfg.agents.some((a) => a.role === name)) continue;
    if (isSettingsPath(role.settings))
      checks.push({ status: okIf(nonEmpty(role.settings)), what: `${shown(ws, role.settings)} (roles.${name}.settings)`, fix: `write it, or name a template: ${templateNames().join(", ")}` });
    else
      checks.push({
        status: okIf(existsSync(join(TEMPLATES_DIR, `${role.settings}.json`))),
        what: `settings template ${JSON.stringify(role.settings)} (roles.${name}.settings)`,
        fix: `name one of ${templateNames().join(", ")}, or the path of a settings file`,
      });
    if (role.mcpConfig) checks.push({ status: okIf(nonEmpty(role.mcpConfig)), what: `${shown(ws, role.mcpConfig)} (roles.${name}.mcp_config)`, fix: "write it, or remove the key" });
  }
  // Every agent but a builder starts by reading CLAUDE.md in its cwd. One line per cwd. An agent on
  // a host has its cwd there, which this machine cannot look at.
  const cwds = new Map<string, { names: string[]; keys: Set<string> }>();
  for (const a of cfg.agents) {
    const dir = a.cwd ?? cfg.roles[a.role]?.cwd;
    if (!dir) continue;
    if (a.host) {
      checks.push({ status: "unchecked", what: `${dir}/CLAUDE.md, instructions for ${a.name}: it is on host ${a.host}, and the daemon there does not say` });
      continue;
    }
    const c = cwds.get(dir) ?? { names: [], keys: new Set<string>() };
    c.names.push(a.name);
    c.keys.add(a.cwd ? `${a.name}'s cwd` : `roles.${a.role}.cwd`);
    cwds.set(dir, c);
  }
  for (const [dir, { names, keys }] of cwds) {
    const ag = join(dir, "AGENTS.md");
    const cl = join(dir, "CLAUDE.md");
    const ok = nonEmpty(ag) || nonEmpty(cl);
    const md = nonEmpty(ag) ? ag : cl;
    const mdName = nonEmpty(ag) ? "AGENTS.md" : "CLAUDE.md";
    checks.push({
      status: okIf(ok),
      what: `${shown(ws, md)}, instructions for ${names.join(", ")} (${[...keys].join(", ")})`,
      fix: isDir(dir) ? `write ${shown(ws, md)}` : `create ${shown(ws, dir)} and write ${mdName} in it, or set ${[...keys].join(" or ")}`,
    });
  }
  for (const a of cfg.agents)
    if (a.mcpConfig && !a.host)
      checks.push({ status: okIf(nonEmpty(a.mcpConfig)), what: `${shown(ws, a.mcpConfig)} (${a.name}'s mcp_config)`, fix: "write it, or remove the key" });

  // One line per file however many agents append it. A repo: file is looked for in each checkout
  // the agent can be dispatched into, since dispatch refuses when it is missing there; a checkout
  // that is not there has its own line above.
  const appendix = new Map<string, string[]>();
  for (const a of cfg.agents)
    for (const item of a.appendix) {
      const files = item.startsWith("repo:")
        ? a.repos.map((k) => cfg.repos[k]!.path).filter(isDir).map((d) => join(d, item.slice("repo:".length)))
        : [item];
      for (const f of files) appendix.set(f, [...(appendix.get(f) ?? []), a.name]);
    }
  for (const [f, names] of appendix)
    checks.push({ status: okIf(nonEmpty(f)), what: `${shown(ws, f)}, appended for ${names.join(", ")}`, fix: "write it, or take it out of the agent's appendix" });

  // The queue watcher runs only when there is a tracker to read. The round has no prompt.
  const example = (job: string) => `copy examples/prompts/${job}.md from the program and edit it`;
  const prompt = (job: "queue", why: string, extra?: (text: string) => boolean) => {
    const p = promptPath(ws, job);
    const ok = nonEmpty(p) && (!extra || extra(readFileSync(p, "utf8")));
    checks.push({ status: okIf(ok), what: `${shown(ws, p)}, ${why}`, fix: example(job) });
  };
  if (trackerOf(ws).reads) prompt("queue", "the queue watcher's prompt");
  for (const ff of cfg.watchers.facts)
    checks.push({ status: okIf(existsSync(ff.file)), what: `${shown(ws, ff.file)}, facts the round reads`, fix: "run whatever writes it, or take it out of [[watchers.facts]]" });

  for (const s of Object.values(cfg.stacks))
    if (s.script)
      checks.push({
        status: okIf(existsSync(s.script) && executable(s.script)),
        what: `${shown(ws, s.script)} executable (stacks.${s.key}.script)`,
        fix: existsSync(s.script) ? `chmod +x ${shown(ws, s.script)}` : "write it to the stack contract in the program's docs/design.md",
      });
  return checks;
}

// ---------------------------------------------------------------- the state store

// Turning colleague review off strands an item already in it: nothing moves anything into it, and
// pr-open-for-review refuses. A real inconsistency, so MISSING, and doctor exits 1. One line, only
// where the switch is off.
export function stateChecks(ws: Workspace): Check[] {
  if (usesState(ws, "colleague-review")) return [];
  const left = stranded(ws, allRecs(ws)).map((r) => r.ticket);
  return [{
    status: okIf(!left.length),
    what: `no item in colleague-review: ${COLLEAGUE_REVIEW_OFF}${left.length ? `; in it: ${left.join(", ")}` : ""}`,
    fix: "once merged, factory state <TICKET> done --evidence <merge sha>; else factory state <TICKET> fixing",
  }];
}

// ---------------------------------------------------------------- demos

// A workspace records demos when it holds demo.env, the file `factory demo` reads its sign-in and
// base URLs from, or when @playwright/test can be found, which `factory demo` runs. Otherwise no
// builder can run a demo there, and ffmpeg and Playwright are not asked about.
export function demoReason(ws: Workspace): string | undefined {
  if (existsSync(join(ws.dir, "demo.env"))) return "the workspace has demo.env";
  if (findPlaywright(ws, ws.dir)) return "@playwright/test is installed";
  return undefined;
}

// The headless Chromium Playwright launches for headless: true, by the revision its own
// browsers.json pins, in the cache `npx playwright install` fills.
function headlessChromium(pw: string): { dir?: string; name: string } {
  const name = "chromium_headless_shell";
  let core: string | undefined;
  for (const from of [pw, join(pw, "..", "..", "playwright")]) {
    try {
      core = dirname(createRequire(join(from, "package.json")).resolve("playwright-core/package.json"));
      break;
    } catch {
      // not resolvable from here
    }
  }
  if (!core) return { name };
  let rev: string | undefined;
  try {
    const doc = JSON.parse(readFileSync(join(core, "browsers.json"), "utf8")) as { browsers?: { name?: string; revision?: string }[] };
    rev = doc.browsers?.find((b) => b.name === "chromium-headless-shell")?.revision;
  } catch {
    return { name };
  }
  if (!rev) return { name };
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "darwin" ? join(homedir(), "Library", "Caches", "ms-playwright") : join(homedir(), ".cache", "ms-playwright"));
  return { dir: join(cache, `${name}-${rev}`), name: `${name}-${rev}` };
}

function demoTools(ws: Workspace): Check[] {
  const why = demoReason(ws);
  if (!why) return [];
  const checks: Check[] = [];
  checks.push({
    status: okIf((out("ffmpeg", ["-hide_banner", "-encoders"]) ?? "").includes("libx264")),
    what: `ffmpeg with libx264, which factory demo encodes with (${why})`,
    fix: "brew install ffmpeg",
  });
  const pw = findPlaywright(ws, ws.dir);
  checks.push({
    status: okIf(!!pw),
    what: pw ? `@playwright/test at ${pw}` : `@playwright/test, which factory demo runs (${why})`,
    fix: "npm install -D @playwright/test in the workspace",
  });
  if (pw) {
    const b = headlessChromium(pw);
    checks.push({ status: okIf(!!b.dir && isDir(b.dir)), what: `Playwright's headless Chromium ${b.name}`, fix: "npx playwright install chromium, in the workspace" });
  }
  return checks;
}

// ---------------------------------------------------------------- the board and the scheduler

// A bind rather than a connect, because the question is whether the board could listen there,
// whatever interface the other holder chose. The socket closes before this returns.
function tryListen(host: string, port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e));
    s.listen(port, host, () => s.close(() => resolve(null)));
  });
}

async function boardPort(ws: Workspace): Promise<Check> {
  const { host, port } = ws.config.board;
  const at = `${host}:${port}`;
  const pid = boardPid(ws);
  if (pid) return { status: "ok", what: `board port ${at}, held by this workspace's board (pid ${pid})` };
  const e = await tryListen(host, port);
  if (!e) return { status: "ok", what: `board port ${at} free` };
  if (e.code === "EADDRINUSE") return { status: "missing", what: `board port ${at} free, but another process holds it`, fix: "stop that process, or set board.port" };
  return { status: "missing", what: `board host ${host} to listen on (${e.code ?? e.message})`, fix: "set board.host to a name this machine answers on, such as localhost" };
}

// Each host an agent runs on, asked once. One that cannot be asked leaves its agents unknown.
export function hostChecks(ws: Workspace): Check[] {
  const used = [...new Set(ws.config.agents.map((a) => a.host).filter((h): h is string => !!h))];
  return used.map((name) => {
    const h = ws.config.hosts[name];
    if (!h) return { status: "missing", what: `host ${name}`, fix: `add [hosts.${name}]` };
    const names = ws.config.agents.filter((a) => a.host === name).map((a) => a.name).join(", ");
    const why = probe(h);
    return why
      ? { status: "missing", what: `host ${name} at ${h.url}, for ${names}: unknown (${why})`, fix: `start the factory daemon on ${name}, or check its token_file and hash_files` }
      : { status: "ok", what: `host ${name} at ${h.url} answers, for ${names}` };
  });
}

// ---------------------------------------------------------------- all of it

// Prints as it goes, since the GitHub reads take a moment each. Resolves to the exit code: 1 when
// anything is missing.
export async function doctor(ws: Workspace, print: (l: string) => void = console.log): Promise<number> {
  let missing = 0;
  const emit = (checks: Check[]) => {
    for (const c of checks) {
      if (c.status === "missing") missing++;
      print(line(c));
    }
  };
  emit(tools(ws));
  emit(checkouts(ws));
  emit(workspaceFiles(ws));
  emit(stateChecks(ws));
  emit(demoTools(ws));
  emit([await boardPort(ws)]);
  emit(hostChecks(ws));
  // Reported, never fixed: installing jobs is `factory schedule install`, which the human runs.
  emit(schedulerChecks(ws));
  // A stack whose script cannot run has its line above; its doctor would only repeat it.
  for (const s of Object.values(ws.config.stacks)) {
    if (!s.script || !existsSync(s.script) || !executable(s.script)) continue;
    const r = stackDoctor(ws, { cwd: ws.dir, stack: s.key });
    for (const l of r.lines) {
      if (l.startsWith(`${s.key}: MISSING`)) missing++;
      print(l);
    }
  }
  return missing ? 1 : 0;
}
