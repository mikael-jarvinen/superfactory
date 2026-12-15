import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { run } from "../src/util.js";
import { factory, tempWorkspace } from "./helpers.js";

const SCRIPT = fileURLToPath(new URL("../../test/fixtures/stack.sh", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

const exe = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

// claude as a current, logged-in one answers: -p replies, and a command line is refused for the first
// flag not in `flags`, as claude refuses one before it starts anything.
const FLAGS = "--settings --add-dir --remote-control --mcp-config --name --model --effort --autocompact --permission-mode --append-system-prompt-file";
function claude(dir: string, { flags = FLAGS, reply = "echo ok" } = {}): void {
  exe(join(dir, "bin", "claude"), `echo "$*" >> "${dir}/claude-calls"
case "$1" in
  agents) echo '[]' ;; auth) echo '{"loggedIn": true}' ;; --version) echo '2.1.153 (Claude Code)' ;; -p) ${reply} ;;
  *) for a in "$@"; do case "$a" in --*) case " ${flags} " in *" $a "*) ;; *) echo "error: unknown option '$a'" >&2; exit 1 ;; esac ;; esac; done; echo "started a session" >&2; exit 1 ;;
esac`);
}

// The fakes answer as a logged-in machine would. gh reads acme/web and nothing else, so a repo
// config adds is a repo doctor asks about. launchctl lists whatever is installed under $HOME.
function workspace(toml: string): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = tempWorkspace(toml);
  after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  claude(dir);
  exe(join(bin, "gh"), `case "$1" in --version|auth) echo gh ;; api) [ "$2" = repos/acme/web ] || exit 1; echo acme/web ;; *) exit 1 ;; esac`);
  exe(join(bin, "ffmpeg"), `echo " V....D libx264"`);
  exe(join(bin, "launchctl"), `[ "$1" = list ] || exit 1\nfor f in "$HOME"/Library/LaunchAgents/*.plist; do [ -f "$f" ] && printf '1\\t0\\t%s\\n' "$(basename "$f" .plist)"; done; exit 0`);
  const home = join(dir, "home");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, GH_BIN: join(bin, "gh"), LAUNCHCTL_BIN: join(bin, "launchctl") };

  mkdirSync(join(dir, "lead"));
  writeFileSync(join(dir, "lead", "CLAUDE.md"), "You lead.\n");
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "prompts", "round.md"), "Judge the facts.\n");
  const web = join(dir, "repos", "web");
  mkdirSync(web, { recursive: true });
  assert.equal(run("git", ["init", "-q", web]).status, 0);
  assert.equal(run("git", ["-C", web, "remote", "add", "origin", "https://github.com/acme/web.git"]).status, 0);
  return { dir, env };
}

const base = (port: number) => `
[human]
name = "Alex"

[paths]
repos = "repos"

[repos.web]
remote = "acme/web"

[roles.lead]
cwd = "lead"
settings = "lead"

[[agents]]
name = "ada"
role = "lead"

[board]
host = "127.0.0.1"
port = ${port}
`;

// What config does not ask for is not checked, and what it adds is: a tracker adds the queue
// watcher's prompt and job, a stack its script and the script's own doctor, a repo its checkout and
// GitHub access, an appendix its file, demo.env the demo tools.
test("doctor checks exactly what config needs", async () => {
  const bare = workspace(base(await freePort()));
  // Installed as config renders them, so the scheduler reads as done.
  assert.equal(factory(bare.dir, ["schedule", "render"], { env: bare.env }).status, 0);
  const rendered = join(bare.dir, "logs", "run", "launchd");
  for (const f of readdirSync(rendered)) copyFileSync(join(rendered, f), join(bare.env.HOME as string, "Library", "LaunchAgents", f));
  // Off macOS `factory schedule run` is the scheduler: a fresh state file, from a live pid, with config's jobs.
  const jobs = { "superfactory.ada.reviews": { due: "2026-01-01T00:05:00Z" }, "superfactory.ada.round": { due: "2026-01-01T00:07:00Z" }, "superfactory.ada.up": { due: "2026-01-01T00:03:00Z" } };
  writeFileSync(join(bare.dir, "logs", "run", "scheduler.json"), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), checkSeconds: 30, jobs }));

  const a = factory(bare.dir, ["doctor"], { env: bare.env });
  const lines = a.stdout.trimEnd().split("\n");
  assert.deepEqual(lines.filter((l) => !l.startsWith("ok ")), [], a.stdout + a.stderr);
  assert.equal(a.status, 0);
  assert.ok(lines.includes("ok gh can read acme/web (repos.web)"));
  assert.ok(lines.some((l) => /^ok .*repos\/web is a checkout of acme\/web \(repos\.web\)$/.test(l)));
  assert.ok(lines.includes("ok lead/CLAUDE.md, instructions for ada (roles.lead.cwd)"));
  assert.ok(lines.some((l) => l.startsWith("ok board port 127.0.0.1:")));
  for (const absent of ["queue", "ffmpeg", "playwright", "stacks/", "appended", "reviewers"])
    assert.ok(!lines.some((l) => l.toLowerCase().includes(absent)), `${absent} is not asked about: ${a.stdout}`);

  const full = workspace(base(await freePort()).replace("[roles.lead]", () => `[repos.api]
remote = "acme/api"

[stacks.app]
repos = ["web", "api"]
slots = 2
reserve = [0]
script = "${SCRIPT}"

[roles.builder]
settings = "builder"

[roles.reviewer]
cwd = "reviewers"
settings = "readonly"

[[agents]]
name = "bea"
role = "builder"
stack = "app"
appendix = ["briefs/app.md", "repo:AGENTS.md"]

[[agents]]
name = "rae"
role = "reviewer"
cwd = "rae"

[[agents]]
name = "rob"
role = "reviewer"
cwd = "rob"

[tracker]
kind = "jira"
key_pattern = '^[A-Z]+-\\d+$'

[tracker.status]
queued = "To Do"
building = "In Progress"
colleague-review = "In Review"
done = "Done"

[roles.lead]`));
  writeFileSync(join(full.dir, "demo.env"), "DEMO_BASE_URL=http://localhost\n");
  const b = factory(full.dir, ["doctor"], { env: full.env });
  const got = b.stdout.trimEnd().split("\n");
  assert.equal(b.status, 1, b.stderr);
  const has = (re: RegExp) => assert.ok(got.some((l) => re.test(l)), `${re} in:\n${b.stdout}${b.stderr}`);
  has(/^MISSING gh can read acme\/api \(repos\.api\) \[fix: /);
  has(/^MISSING .*repos\/api is a checkout of acme\/api/);
  // every reviewer starts in its own cwd, so the role's is not asked about
  assert.ok(!got.some((l) => l.includes("reviewers/CLAUDE.md")), b.stdout);
  has(/^MISSING rae\/CLAUDE\.md, instructions for rae \(rae's cwd\)/);
  has(/^MISSING rob\/CLAUDE\.md, instructions for rob \(rob's cwd\) \[fix: create rob and write CLAUDE\.md in it, or set rob's cwd\]/);
  has(/^MISSING briefs\/app\.md, appended for bea \[fix: /);
  has(/^MISSING .*repos\/web\/AGENTS\.md, appended for bea/);
  assert.ok(!got.some((l) => l.includes("repos/api/AGENTS.md")), "a checkout that is not there has one line, its own");
  has(/^MISSING prompts\/queue\.md, the queue watcher's prompt/);
  has(/^ok ffmpeg with libx264, which factory demo encodes with \(the workspace has demo\.env\)$/);
  has(/playwright\/test/);
  has(/executable \(stacks\.app\.script\)$/);
  has(/^app: ok container runtime$/);
  has(/^app: MISSING web\.app-2\.test resolving/);
  if (process.platform === "darwin") has(/^MISSING launchd job superfactory\.ada\.queue installed \[fix: factory schedule install\]$/);
  else has(/^MISSING the scheduler, which runs the watchers' jobs .*\[fix: systemctl --user start factory-scheduler\]$/);
});

test("doctor names a CLAUDE.md once, with every agent that starts there", async () => {
  const w = workspace(base(await freePort()).replace("[board]", () => `[roles.reviewer]
cwd = "reviewers"
settings = "readonly"

[[agents]]
name = "rae"
role = "reviewer"
cwd = "reviewers"

[[agents]]
name = "rob"
role = "reviewer"

[[agents]]
name = "sam"
role = "reviewer"
cwd = "panel"

[[agents]]
name = "tia"
role = "reviewer"
cwd = "panel"

[board]`));
  const got = factory(w.dir, ["doctor"], { env: w.env }).stdout.trimEnd().split("\n");
  const lines = (md: string) => got.filter((l) => l.includes(` ${md}, `));
  assert.deepEqual(lines("reviewers/CLAUDE.md"), [
    "MISSING reviewers/CLAUDE.md, instructions for rae, rob (rae's cwd, roles.reviewer.cwd) [fix: create reviewers and write CLAUDE.md in it, or set rae's cwd or roles.reviewer.cwd]",
  ]);
  assert.deepEqual(lines("panel/CLAUDE.md"), [
    "MISSING panel/CLAUDE.md, instructions for sam, tia (sam's cwd, tia's cwd) [fix: create panel and write CLAUDE.md in it, or set sam's cwd or tia's cwd]",
  ]);
});

// Both passed doctor once, and then the lead did not start: an expired login `claude auth status`
// calls logged in, and a claude too old for a flag, whose --bg still says "backgrounded".
test("doctor uses claude's login, and asks claude whether it knows the flags a start passes", async () => {
  const w = workspace(base(await freePort()).replace('settings = "lead"', 'settings = "lead"\nmodel = "opus"\nautocompact = "1M"\npermission_mode = "auto"'));
  const about = (re: RegExp) => factory(w.dir, ["doctor"], { env: w.env }).stdout.split("\n").filter((l) => re.test(l));
  const login = /claude.*(login|logged)/;
  const flags = /knows the flags/;

  assert.deepEqual(about(login), ["ok claude's login works (it answered a one-word prompt)"]);
  assert.deepEqual(about(flags), ["ok claude 2.1.153 knows the flags the factory starts sessions with"]);
  const calls = readFileSync(join(w.dir, "claude-calls"), "utf8");
  assert.doesNotMatch(calls, /--bg/, "a check never starts a session");
  assert.match(calls, /--autocompact 1M .*--factory-doctor-probe$/m);

  claude(w.dir, { reply: "echo 'Failed to authenticate: OAuth session expired and could not be refreshed'; exit 1" });
  assert.deepEqual(about(login), ["MISSING claude's login works; a one-word prompt failed: Failed to authenticate: OAuth session expired and could not be refreshed [fix: claude auth login]"]);
  claude(w.dir, { reply: "echo 'API Error: 529 Overloaded'; exit 1" });
  assert.deepEqual(about(login), ["MISSING claude's login works; a one-word prompt failed: API Error: 529 Overloaded [fix: run `claude -p hi` and fix what it says]"]);

  claude(w.dir, { flags: FLAGS.replace("--autocompact ", "").replace("--name ", "") });
  assert.deepEqual(about(flags), ["MISSING claude 2.1.153 knows the flags the factory starts sessions with, but not --name, --autocompact [fix: claude update, to 2.1.221 or later]"]);
  claude(w.dir, { flags: `${FLAGS} --factory-doctor-probe` });
  assert.match(about(/whether claude knows/)[0] ?? "", /^NOT CHECKED whether claude knows the flags the factory starts sessions with: started a session$/, "a claude that names no flag is not called good");
});

// Someone may start sessions by hand and want no jobs at all.
test("doctor asks for no scheduled jobs when [watchers] scheduled is false, and names one left installed", async () => {
  const toml = base(await freePort());
  const w = workspace(toml);
  writeFileSync(join(w.dir, "factory.toml"), toml + "\n[watchers]\nscheduled = false\n");
  const jobLines = (r: { stdout: string }) => r.stdout.split("\n").filter((l) => /launchd|schedule/.test(l));
  const r = factory(w.dir, ["doctor"], { env: w.env });
  assert.equal(r.status, 0, `doctor passes: ${r.stdout}`);
  assert.deepEqual(jobLines(r), ["ok no scheduled jobs: [watchers] scheduled is false"]);
  if (process.platform !== "darwin") return;
  writeFileSync(join(w.env.HOME as string, "Library", "LaunchAgents", "superfactory.ada.round.plist"), "x");
  assert.deepEqual(jobLines(factory(w.dir, ["doctor"], { env: w.env })), ["MISSING launchd job superfactory.ada.round removed, since config no longer runs it [fix: factory schedule install]"]);
});

// An installed job holds the PATH of the shell that installed it, and a session's PATH differs.
test("a job installed from another shell is the same job, and one config has changed since is a remark", { skip: process.platform !== "darwin" }, async () => {
  const toml = base(await freePort());
  const w = workspace(toml);
  assert.equal(factory(w.dir, ["schedule", "render"], { env: { ...w.env, PATH: `/elsewhere/bin:${w.env.PATH}`, CLAUDE_BIN: "/elsewhere/claude" } }).status, 0);
  const rendered = join(w.dir, "logs", "run", "launchd");
  for (const f of readdirSync(rendered)) copyFileSync(join(rendered, f), join(w.env.HOME as string, "Library", "LaunchAgents", f));
  const round = () => factory(w.dir, ["doctor"], { env: w.env }).stdout.split("\n").filter((l) => l.includes("ada.round"));
  assert.deepEqual(round(), ["ok launchd job superfactory.ada.round loaded"]);
  writeFileSync(join(w.dir, "factory.toml"), toml + "\n[watchers]\nround_minute = 20\n");
  assert.deepEqual(round(), ["ok launchd job superfactory.ada.round loaded, though not as config renders it now; factory schedule install updates it"]);
});

// On Linux every claude call runs in a scope, so a box whose user bus systemd-run cannot reach
// lists no sessions either. doctor names the scope as the cause, not claude.
test("on Linux doctor reports a scope systemd-run cannot make as that, not as a claude to update", { skip: process.platform !== "linux" }, async () => {
  const w = workspace(base(await freePort()));
  exe(join(w.dir, "bin", "systemd-run"), `echo "Failed to connect to bus: No such file or directory" >&2\nexit 1`);
  const r = factory(w.dir, ["doctor"], { env: w.env });
  const got = r.stdout.trimEnd().split("\n");
  assert.equal(r.status, 1, r.stderr);
  assert.ok(got.some((l) => /^MISSING systemd-run --user --scope under agents\.slice, which every claude call runs in \(Failed to connect to bus: No such file or directory\) \[fix: a user systemd with its bus: loginctl enable-linger /.test(l)), r.stdout);
  assert.ok(got.includes("MISSING claude agents --json, which lists background sessions [fix: fix the systemd-run scope above first]"), r.stdout);
  assert.ok(!got.some((l) => l.includes("claude update")), r.stdout);
});
