# superfactory

superfactory runs a fleet of Claude Code sessions against a team's repos: a lead the human talks to,
builders that each take one work item to a draft PR, and reviewers that read a PR fresh. This repo
is the program, a TypeScript package on Node with one `factory` CLI. Anything tied to a user, a
machine or a company lives in a workspace that the program reads.

## Install

You need Node 22 or later, Claude Code, the GitHub CLI `gh` (logged in), and git 2.31 or later.
macOS is the platform built in full. On Linux, `factory schedule run` is the scheduler in place of
launchd and serves the board (see "Off macOS" below), and the inbox lock uses util-linux's
`flock(1)`.

```sh
git clone <this repo> superfactory
cd superfactory
npm install
npm run build
npm install -g .
```

`npm install -g .` links the `factory` command to this clone. To upgrade, pull and run
`npm run build` again, here and on every machine a `[hosts.<name>]` names: a hosted agent starts
through the factory daemon on its host, which renders its settings there, so upgrade that host's
clone the same way and restart its daemon before you relaunch the host's agents. Then relaunch every
session: `factory restart-lead`, and every open worker or agent session. A session reads its hooks
when it starts, so one opened before the upgrade keeps the old guard matcher, and the GitHub MCP
tools go unguarded there. A session here that is off needs nothing: `factory wake`, the wake before
a message and `factory restart-lead`'s respawn render the agent's settings again before they respawn
it. A respawn on a host reruns the command line its daemon rendered, so start a stopped hosted agent
fresh once its host is upgraded: `factory restart-lead --fresh`, or `--force` on the command that
starts it.

## Make a workspace

A workspace is a directory you own, best kept in a git repo of its own. It holds your config and
every instruction your sessions read. Start from the examples in this repo:

```sh
mkdir ~/fleet && cd ~/fleet
cp <clone>/examples/factory.toml .
cp -R <clone>/examples/prompts <clone>/examples/stacks .
```

Then edit `factory.toml`. The comments explain each key. Change every name in it: the human, the
GitHub org, the repos, the agents.

A workspace contains:

| File | When it is needed |
|---|---|
| `factory.toml` | Always. |
| `CLAUDE.md` in `roles.lead.cwd` | When the lead has no `cwd` of its own. The lead reads it first. Skills in `.claude/skills/` next to it load too. |
| `CLAUDE.md` in `roles.reviewer.cwd` | When config has a reviewer without its own `cwd`. |
| `CLAUDE.md` in `roles.designer.cwd` | When config has a designer without its own `cwd`. The `designer` settings template lets it write only in `work/` there, which the launch creates; ignore that directory in git. |
| Each `[[watchers.facts]]` `file` | When config names one. Something outside the factory writes it; the round reads it as more facts. |
| `prompts/queue.md` | When `tracker.kind` is `"jira"`. |
| `CLAUDE.md` in an agent's own `cwd` | When an agent gives one. It starts there instead of in its role's `cwd`. The `designer` template's `work/` goes there too; ignore it in git. |
| `[hosts.<name>]` `token_file` and `hash_files` | When an agent names a `host`. Its sessions run on that machine, and every session operation is a request to the factory daemon there. `hash_files` names exactly two files: the daemon's config, then the workspace config it launches from. The agent's `cwd`, or its role's, is a path on that machine: absolute, with no `~` or `$`. A host that does not answer leaves its agents unknown, never stopped or dropped, wherever the fleet is shown. A builder runs where its worktrees are, so a builder with a `host` needs every one of its repos to name that `host` too, with an absolute `path` there. Such a repo is in no stack, no agent elsewhere has it as an `--add-dir`, and its builder takes no `repo:` appendix items. `git_over` is `"https"` unless set: every git that reaches GitHub there, the daemon's fetches and the sessions' pushes, goes over https through gh. Set `git_over = "ssh"` for a machine with an ssh key for GitHub and no gh login, and they use each checkout's origin as it is. The board's analytics read that machine's Claude transcripts over `ssh <ssh> python3 -`, where `ssh` is the host's name unless set (an alias in `~/.ssh/config`, or `user@host`). The board runs as a service with no ssh agent, so that destination needs a key ssh finds on its own, an `IdentityFile` with no passphrase; its agents count from the first read, and are named as not counted yet until then or while it fails. |
| Each file in an agent's `appendix` | When an agent names it. A `repo:` entry lives in the repo checkout instead. Every session is also told, ahead of these, the human's name, the paths of the workspace and the checkouts, and that those checkouts and the reserved slots are the human's and not to be changed. With `[human] agents_may_change_checkouts = true` the builders and the lead may update them, stashing what is uncommitted first. |
| Each `stacks.<name>.script` | When a stack names one. [examples/stacks/app.sh](examples/stacks/app.sh) is a minimal one to start from; the contract is in [docs/design.md](docs/design.md). |
| A settings or `mcp_config` file | When a role names one by path. |
| `demo.env` | Optional. See Demos below. |

The program writes `state/` and `logs/` in the workspace as it runs, unless `[paths]` puts them
elsewhere. Keep both out of git.

The program finds the workspace in this order: `--workspace <dir>`, then `$FACTORY_WORKSPACE`, then
the nearest `factory.toml` above the current directory.

### Demos

A builder can record a demo of its change with `factory demo`. This is optional. It needs
`@playwright/test` and its Chromium, and ffmpeg with libx264:

```sh
npm install -D @playwright/test      # in the workspace
npx playwright install chromium
brew install ffmpeg
```

`demo.env` holds `KEY=value` lines, such as the app's sign-in and base URL, which `factory demo`
passes to the spec. The doctor checks ffmpeg and Playwright only when the workspace has `demo.env`,
or when `@playwright/test` can be found from it.

## Check the machine

```sh
factory doctor
```

The doctor prints one line per check, `ok <what>` or `MISSING <what> [fix: <step>]`. The checks
come from your config: each repo's checkout and GitHub access, the files in the table above, the
board's port, the scheduled jobs, and the demo tools when you use demos. Each stack script's own
`doctor` lines follow, under the stack's name. The doctor only reads. It never installs or starts
anything. Fix each MISSING line as it says, and run it again until it exits 0.

Where agents run under Claude Code, the doctor uses its login for one word from the smallest model, a
small fraction of a cent, because a stored login can have expired. It also asks `claude` whether it
knows every flag the factory starts sessions with.

The scheduled jobs are among the checks. Their fix is `factory schedule install`, which refuses
while a prompt they need is missing. If you don't want any, set `scheduled = false` under
`[watchers]`.

## Start

```sh
factory up
```

This starts the board and the lead. The board is at `http://<board.host>:<board.port>/`, and the
message page, where you talk to the lead, is at `/messages` under it. With `remote_control = true`
you can also reach the lead from Remote Control under its name.

## Commands, by who runs them

`factory --help` lists every command and option.

The human:

| Command | What it does |
|---|---|
| `factory doctor` | What this machine and workspace lack. |
| `factory up [--fresh]` | Start the board and the lead, and in the background any stack slot that does not answer, the human's own reserved slots only with `[human] start_own_stack = true`. `--fresh` starts a new thread. |
| `factory down` | Stop every fleet session and the board. |
| `factory restart-lead [--fresh]` | Stop the lead, then `up`. |
| `factory status` | Sessions, and every open work item. |
| `factory messages [-n 20]` | The last messages on the message page. |
| `factory board [--stop]` | Start or stop the board alone. |
| `factory schedule install\|uninstall\|status` | The launchd jobs for the watchers. Off macOS, `status` reads the scheduler and the other two point at it. |
| `factory schedule run` | Off macOS: the scheduler, in the foreground. |

The lead:

| Command | What it does |
|---|---|
| `factory dispatch <agent> <KEY>` | Start a builder on a work item, in a worktree of its own. A builder whose item is in review is free: its session is stopped here, with the checks `stop` makes. |
| `factory stop <agent>` | Stop a teammate. Refuses when work is uncommitted or unpushed. |
| `factory review` | Start the first free reviewer. |
| `factory state <KEY> <new-state>` | Move a work item. `factory state --list` shows every open one. Work nobody is doing yet waits in the tracker's backlog, not on the board, and a dispatch brings it on. LOCAL- work, with no backlog to wait in, is recorded off the board with `factory state <KEY> off --title "<what it is>"`, and `factory state --off` lists it. |
| `factory drop <LOCAL-key>` | Delete a local work item's record. |
| `factory say "<text>"` | Post to the message page. |
| `factory board --inbox [--once]` | Follow the message page for the lead's session. `--once` exits after the first message or note, so a background command wakes the lead only then, and exits 3 if another `board --inbox` holds it. |
| `factory pr-wait <repo> <n> <sha>` | Wait for the gate, then send the PR. |
| `factory pr-ready`, `pr-send`, `delta-range` | The gate's parts, one at a time. |
| `factory pr-comment ...` | Reply inside a review bot's thread. |

Builders, from their worktree:

| Command | What it does |
|---|---|
| `factory stack up` | Bring up the work item's local stack. |
| `factory stack url\|status\|down\|destroy` | Read it, stop it, or with `destroy` delete its data and free the slot. |
| `factory demo <KEY> --init` | Copy the demo template. |
| `factory demo <KEY> <spec.ts> [base-url]` | Record the demo. |
| `factory demo --before <KEY> <spec.ts> [base-url]` | Record the same demo on main's code, the "before". |
| `factory demo --before --base-ref <branch> <KEY> <spec.ts> [base-url]` | For a PR stacked on `<branch>`: record the "before" on `origin/<branch>`'s head. |
| `factory pr-media <repo> <n> --dir <media-dir>` | Put the demo into the PR body; a before recording goes under Before. |

Scripts and hooks. Nobody types these; they are listed so you can recognise them:

| Command | Who runs it |
|---|---|
| `factory watch queue`, `factory watch round` | The scheduled jobs. |
| `factory up` | The scheduled job, at login and twice an hour. |
| `factory hook <name>` | Claude Code, from the settings rendered into `logs/run/`. |
| `factory stack boot` | `factory up`, which starts it detached and logs to `logs/stacks/boot.log`. |
| `factory stack run-detached`, `factory stack wait-http` | Stack scripts. |
| `factory board --serve` | `factory board` and `factory up`, which start it detached. |

## How it works

[docs/design.md](docs/design.md) covers the program and workspace split, `factory.toml`, the stack
contract and the Claude Code integration.

## Off macOS

launchd runs the watchers' jobs on macOS. Elsewhere `factory schedule run` does: one long-running
process per workspace that runs the same jobs at the same calendar times, serves the board, and
keeps its state in `logs/run/scheduler.json`, which `schedule status`, the doctor and the round
read. It reads `[watchers]` when it starts, so a config change takes a restart. A run in flight is
detached and outlives a restart of the scheduler, which finds it again by pid and start time. Over
`--memory-limit-mb` (512) it exits 75. On each check it also looks for a message from the human that
the lead has not seen for `--unanswered-minutes` (12), and posts one alert to the message log for
it, which the page shows. The lead seeing that message, or a later one, ends the episode. When a run
ends, including one that ended while the scheduler was down, it kills what the run left in its
process group, as launchd does: on Linux, only within the scheduler's own cgroup, and never a claude
process or a process still running under one. While no claude is found at `CLAUDE_BIN` (or on
PATH), the group is kept and nothing is killed until one is found. Run it as a systemd user unit:

```ini
# ~/.config/systemd/user/factory-scheduler.service
[Unit]
Description=superfactory scheduler

[Service]
# the jobs need claude and gh on PATH, which a user unit's own PATH may not have
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env factory --workspace %h/my-workspace schedule run
Restart=on-failure
# a run in flight outlives a restart of the scheduler; the scheduler clears what an ended run leaves
KillMode=process

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now factory-scheduler`, and `loginctl enable-linger` so it runs while
you are logged out.

On Linux the inbox lock is a `flock(1)` on `logs/run/inbox.lock`, held by the board's sweep or by
`factory board --inbox`, and gone when its holder exits. It needs util-linux's `flock`: one without
`-E`, such as busybox's, is refused rather than trusted. `FLOCK_BIN` names another binary. A broken
lock does not show in the lead's session: its Stop hook reads a lock it cannot take as held.
`factory board --inbox` exits with the flock error in its own output. The board's sweep, in
`schedule run` or a standalone `board --serve`, logs it to stderr and to
`logs/watcher-failures.log`, but it takes the lock only when a message is pending, so a broken lock
stays silent until a message arrives, and that message is not delivered while the lock stays
broken. A `flock(1)` killed at its 2 s timeout fails the same way.
