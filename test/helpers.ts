import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownCgroupProcs } from "../src/scheduler/leftovers.js";
import { procStat } from "../src/stacks/process.js";

// On Linux every claude call goes through systemd-run --user --scope. No test may open a real scope
// or depend on this box's user bus, so every test file that imports this one runs with a
// systemd-run first on PATH that runs what follows "--" in place. A test that wants systemd-run to
// fail puts its own fake in front of this one. What no fake can show: that a call really lands in a
// cgroup under agents.slice, that a timeout's kill reaches claude through systemd-run's exec, or
// that --collect removes the scope. A detached child that outlives its test file finds this fake
// removed, and reaches the next systemd-run on PATH.
export const PASS_THROUGH_SYSTEMD_RUN = '#!/bin/sh\nwhile [ "$1" != "--" ]; do [ $# -gt 0 ] || exit 2; shift; done\nshift\nexec "$@"\n';
const fakeBin = realpathSync(mkdtempSync(join(tmpdir(), "sf-systemd-run-")));
writeFileSync(join(fakeBin, "systemd-run"), PASS_THROUGH_SYSTEMD_RUN);
chmodSync(join(fakeBin, "systemd-run"), 0o755);
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ""}`;
process.on("exit", () => rmSync(fakeBin, { recursive: true, force: true }));

// Nor may a watcher test depend on this box's power state: a suite run in a dark wake would skip
// every watcher run. The fakes say a full wake and a Mac that has not slept; a test that wants a
// dark wake or a sleep sets PMSET_BIN or SYSCTL_BIN to its own.
export const fakeTool = (name: string, body: string) => {
  writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(fakeBin, name), 0o755);
  return join(fakeBin, name);
};
process.env.PMSET_BIN = fakeTool("pmset", "echo 'Current System Capabilities are: CPU Graphics Audio Network'\necho 'Current Power State: 4'");
process.env.SYSCTL_BIN = fakeTool("sysctl", "echo '{ sec = 1795347493, usec = 0 } Sun Nov 22 13:38:13 2026'");

// Nor may a test read this box's claude: its config dir (transcripts, the daemon's roster) or the
// daemon's sockets. Every test file gets a claude daemon of its own that is up: a roster naming the
// test process, which outlives every factory it runs, and one control socket. A test that sets its
// own CLAUDE_CONFIG_DIR gives it the roster with fakeDaemon.
export function fakeDaemon(configDir: string, pid = process.pid): void {
  mkdirSync(join(configDir, "daemon"), { recursive: true });
  writeFileSync(join(configDir, "daemon", "roster.json"), JSON.stringify({ supervisorPid: pid }));
}
const fakeClaude = realpathSync(mkdtempSync(join(tmpdir(), "sf-claude-")));
fakeDaemon(join(fakeClaude, "config"));
mkdirSync(join(fakeClaude, "sockets", "d1"), { recursive: true });
writeFileSync(join(fakeClaude, "sockets", "d1", "control.sock"), "");
process.env.CLAUDE_CONFIG_DIR = join(fakeClaude, "config");
process.env.SF_CC_DAEMON_DIR = join(fakeClaude, "sockets");
// agy's global hooks file, which an antigravity launch writes (backends/agy-guard.ts)
process.env.SF_AGY_HOOKS = join(fakeClaude, "agy-hooks.json");
process.on("exit", () => rmSync(fakeClaude, { recursive: true, force: true }));

// What superfactory before StartStamp (b4444996) reads in the files a rollback leaves to it, so a
// test can check them against it, Linux only. A state file's stamp it compares to startStamp(pid),
// `${boot}:${start tick}`; a pid file and a lock it reads with parseInt, then by ps's etime.
export const mainReads = {
  stamp(pid: number): string {
    const boot = process.env.SF_BOOT_ID ?? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return `${boot}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
  },
  pid: (file: string): number => Number.parseInt(readFileSync(file, "utf8").trim(), 10),
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(what: string, fn: () => unknown, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (fn()) return;
  assert.fail(`timed out waiting for ${what}`);
}

export const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

export const TOML = `
[human]
name = "Alex"
legacy_message_kind = "alex"

[paths]
repos = "repos"

[repos.web]
remote = "acme/web"
gate_checks = ["test"]

[repos.api]
remote = "acme/api"

[stacks.app]
repos = ["web", "api"]
slots = 2
reserve = [0]
pin = { bea = 1 }

[roles.lead]
cwd = "lead"
model = "opus"
effort = "high"
autocompact = "1M"
permission_mode = "bypassPermissions"
settings = "lead"
extra_hooks = ["status"]

[roles.builder]
model = "opus"
effort = "high"
autocompact = "1M"
permission_mode = "bypassPermissions"
settings = "builder"
mcp_config = "settings/mcp.json"

[roles.reviewer]
cwd = "reviewers"
model = "opus"
effort = "high"
autocompact = "1M"
permission_mode = "auto"
settings = "readonly"
add_dirs = ["web", "api"]

[[agents]]
name = "ada"
role = "lead"
remote_control = true

[[agents]]
name = "bea"
role = "builder"
stack = "app"
appendix = ["briefs/app.md", "repo:AGENTS.md"]
add_dirs = ["web", "api"]
remote_control = true

[[agents]]
name = "cal"
role = "builder"
repos = ["api"]
appendix = ["briefs/app.md"]
remote_control = true

[[agents]]
name = "rae"
role = "reviewer"
remote_control = true

[tracker]
kind = "jira"
key_pattern = '^[A-Z][A-Z0-9]+-\\d+$'

[tracker.status]
queued = "To Do"
building = "In Progress"
colleague-review = "In Review"
done = "Done"
`;

// Every temp dir a test file makes is removed when its process exits, whether or not the test
// removed it: node --test runs each file in its own process, and a dir a test forgot stayed in /tmp.
const made: string[] = [];
process.on("exit", () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
export function tempDir(prefix = "sf-test-"): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}

// A workspace with its config, and a claude that lists no sessions.
export function tempWorkspace(toml = TOML): string {
  const dir = tempDir();
  writeFileSync(join(dir, "factory.toml"), toml);
  mkdirSync(join(dir, "bin"));
  const claude = join(dir, "bin", "claude");
  writeFileSync(claude, "#!/bin/sh\n[ \"$1\" = agents ] && echo '[]' && exit 0\nexit 1\n");
  chmodSync(claude, 0o755);
  return dir;
}

export interface Ran {
  status: number;
  stdout: string;
  stderr: string;
}

export function factory(ws: string | undefined, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; cli?: string; input?: string } = {}): Ran {
  const env: NodeJS.ProcessEnv = { ...process.env, SF_NOTIFY: "0", ...opts.env };
  delete env.FACTORY_WORKSPACE;
  if (opts.env?.FACTORY_WORKSPACE) env.FACTORY_WORKSPACE = opts.env.FACTORY_WORKSPACE;
  if (ws) env.CLAUDE_BIN = join(ws, "bin", "claude");
  const r = spawnSync(process.execPath, [opts.cli ?? CLI, ...(ws ? ["--workspace", ws] : []), ...args], {
    encoding: "utf8", cwd: opts.cwd ?? tmpdir(), env, ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

export const runningNotZombie = (pid: number): boolean => {
  const st = procStat(pid);
  return !!st && st.state !== "Z";
};

// Why a test that reads /proc cannot run here, or false.
export const linuxOnly: string | false = process.platform !== "linux" && "Linux only: reads /proc";

// Why a test of leftover cleanup cannot run here, or false: it needs Linux and a cgroup v2 this
// process can list its cgroup from, as the scheduler does.
export function noCleanup(): string | false {
  if (linuxOnly) return linuxOnly;
  const own = ownCgroupProcs();
  return "none" in own && `needs cgroup v2 for the scheduler's own cgroup (${own.none})`;
}

// Two assistants and the two builders, grouped; rae stays in the role's own roster.
export const GROUPED = TOML.replace("[tracker]", `[[agents]]
name = "otto"
role = "assistant"
group = " Servers "

[[agents]]
name = "nap"
role = "assistant"

[roles.assistant]
cwd = "assistants"
model = "opus"
permission_mode = "auto"
settings = "readonly"

[tracker]`).replace(`name = "bea"
role = "builder"`, `name = "bea"
role = "builder"
group = "Product"`).replace(`name = "cal"
role = "builder"`, `name = "cal"
role = "builder"
group = "Product"`);

export interface FakeHostDaemonOptions {
  tokenFile?: string;
  token?: string;
  // Override the hash the daemon expects (e.g. to simulate 409 config drift).
  expectHash?: string;
  // HTTP status for POST /agents/<name>/start (default 200).
  startStatus?: number;
  startError?: string;
  // Launch id returned by POST /agents/<name>/start (default "started1").
  startId?: string;
  // Optional files written on POST /agents/<name>/start (creating parent dirs). Any "{{PID}}"
  // token in content is replaced with the daemon process's pid; "{{CWD}}" with parsed.cwd.
  onStartWrite?: { path: string; content: string }[];
}

export interface FakeHostDaemon {
  port: number;
  url: string;
  token: string;
  hash: string;
  requests: () => { method: string; url: string; body: Record<string, unknown> | null }[];
  close: () => void;
}

// Spawns a minimal fake host daemon on 127.0.0.1:0 with daemon.toml, workspace.toml, token file,
// and sha256 config-hash verification. Kills the child if startup fails before returning.
export async function startFakeHostDaemon(dir: string, opts: FakeHostDaemonOptions = {}): Promise<FakeHostDaemon> {
  const token = opts.token ?? "t".repeat(40);
  const tokenFile = opts.tokenFile ?? "tok";
  writeFileSync(join(dir, tokenFile), token + "\n");
  writeFileSync(join(dir, "daemon.toml"), "[daemon]\nport = 8787\n");
  writeFileSync(join(dir, "workspace.toml"), '[human]\nname = "Alex"\n');
  const hash = [join(dir, "daemon.toml"), join(dir, "workspace.toml")]
    .reduce((h, p) => h.update(readFileSync(p)), createHash("sha256"))
    .digest("hex");
  const logFile = join(dir, `daemon-reqs-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(logFile, "");
  const srvScript = `
    import { createServer } from "node:http";
    import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
    import { dirname } from "node:path";
    const { TOKEN, HASH, LOG, START_STATUS, START_ERROR, START_ID, ON_START_WRITE } = process.env;
    const writes = ON_START_WRITE ? JSON.parse(ON_START_WRITE) : [];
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
        const m = req.method === "POST" && req.url.match(/^\\/agents\\/([^/]+)\\/(start|deliver)$/);
        if (m && m[2] === "start") {
          const code = Number(START_STATUS || 200);
          if (code !== 200) return send(code, { error: START_ERROR || "start failed" });
          const id = START_ID || "started1";
          sessions.push({ id, name: m[1], kind: "background", state: "idle", alive: true, cwd: parsed?.cwd });
          for (const w of writes) {
            mkdirSync(dirname(w.path), { recursive: true });
            const text = w.content
              .replaceAll("{{PID}}", String(process.pid))
              .replaceAll("{{CWD}}", String(parsed?.cwd ?? ""));
            writeFileSync(w.path, text);
          }
          return send(200, { id });
        }
        if (m && m[2] === "deliver") return send(200, {});
        send(404, { error: "no such route" });
      });
    }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", srvScript], {
    env: {
      ...process.env,
      TOKEN: token,
      HASH: opts.expectHash ?? hash,
      LOG: logFile,
      START_STATUS: String(opts.startStatus ?? 200),
      START_ERROR: opts.startError ?? "",
      START_ID: opts.startId ?? "started1",
      ON_START_WRITE: JSON.stringify(opts.onStartWrite ?? []),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake daemon startup timed out")), 10_000);
      const done = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      proc.stdout.once("data", (d) => done(() => resolve(Number(String(d).trim()))));
      proc.once("error", (e) => done(() => reject(e)));
      proc.once("exit", (c) => done(() => reject(new Error(`fake daemon exited ${c}`))));
    });
  } catch (e) {
    proc.kill();
    throw e;
  }
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    token,
    hash,
    requests: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method: string; url: string; body: Record<string, unknown> | null }),
    close: () => {
      proc.kill();
    },
  };
}
