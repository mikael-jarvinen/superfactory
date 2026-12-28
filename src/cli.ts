#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { recordAllowClose } from "./allow-close.js";
import { followInbox } from "./board/inbox.js";
import { markHandledMany, queueCards as waitingCards, queueTrouble } from "./board/queue.js";
import { boardLine, runBoard, startBoard, stopBoard } from "./board/server.js";
import { serveMcp } from "./mcp.js";
import { listPages, pageUrl, publishPage, removePage } from "./pages/store.js";
import { doctor } from "./doctor.js";
import { agentOrDie, builderLeft, byRole, findSession, fleetLines, owedNote, owesSession, lead, listing, type Session, stopSession, stopWorktree, waitForName } from "./fleet.js";
import { Unreachable } from "./remote.js";
import { agentSessions, transportFor, transports } from "./transport.js";
import { backendFor } from "./backends/index.js";
import type { Agent } from "./config.js";
import { assistantPrompt, buildAppendix, buildingPrompt, designerPrompt, findingsAt, fixingPrompt, handoffPath, launch, type LaunchOverrides, leadPrompt, reviewerPrompt, roleAppendix, roleOf } from "./launch.js";
import { bringUpLead } from "./lead-up.js";
import { startedLine, wake } from "./wake.js";
import { hook as appendixHook } from "./hooks/appendix.js";
import { hook as guardHook } from "./hooks/guard.js";
import { hook as noDialogsHook } from "./hooks/no-dialogs.js";
import { hook as markedCommentsHook } from "./hooks/marked-comments.js";
import { hook as noSideChannelsHook } from "./hooks/no-side-channels.js";
import { hook as statusHook } from "./hooks/status.js";
import { hook as wakeHook } from "./hooks/wake.js";
import { agyHook } from "./backends/agy-guard.js";
import { idleWork, idleWorkFor } from "./idle.js";
import { comment } from "./gate/comment.js";
import { deltaRange } from "./gate/delta.js";
import { demo, demoInit } from "./gate/demo.js";
import { prNumber, resolveRepo } from "./gate/github.js";
import { media } from "./gate/media.js";
import { openForReview } from "./gate/open.js";
import { waitForBotReview } from "./gate/reviewbot.js";
import { ready, report } from "./gate/ready.js";
import { send } from "./gate/send.js";
import { ACCEPT_PROSE, waitAndSend } from "./gate/wait.js";
import { KINDS, type Kind, VIAS, type Via, messages, say } from "./messages.js";
import { type HookName, type HookResult, HOOKS } from "./settings.js";
import { schedule } from "./scheduler/index.js";
import { render } from "./scheduler/launchd.js";
import { runScheduler } from "./scheduler/run.js";
import { runScheduleCrud, runScheduleDeliverWorker, SCHEDULE_CRUD_USAGE, SCHEDULE_CRUD_VERBS } from "./schedules/cli.js";
import { cmdStack, STACK_USAGE } from "./stacks/command.js";
import { cmdTicket, cmdWiki, TICKET_USAGE } from "./tickets/cli.js";
import { exportStacks, releaseForReview, slotless, startBoot } from "./stacks/engine.js";
import {
  allRecs, appendEvent, BUSY, OFF, onBoard, DESIGN_DISPATCHABLE, DISPATCHABLE, IN_REVIEW, KEY_HINT, loadRec, type Rec, REDO, removePr, removeRec, saveRec, showRec, transition, TRANSITIONS, validKey, validMove,
} from "./state.js";
import { trackerTitle } from "./tracker/title.js";
import { chars, FactoryError, firstSentence, now, pyDumps, pyRepr, run, sleep, squash, wrap } from "./util.js";
import { failure } from "./failures.js";
import { runQueue } from "./watchers/queue.js";
import { runRound } from "./watchers/round.js";
import { runReviews } from "./watchers/reviews.js";
import { runScript, scriptWatcher } from "./watchers/script.js";
import { openWorkspace, resolveWorkspace, type Workspace } from "./workspace.js";
import { git, worktreePath } from "./worktree.js";

const USAGE = `factory: start, stop, dispatch and track a fleet of Claude Code sessions.

usage: factory [--workspace <dir>] <command> [options]

  doctor                          what this machine and workspace lack to run the fleet: one
                                  \`ok\` or \`MISSING ... [fix: ...]\` line per check, derived from
                                  config, then each stack script's own doctor. Reads only.
                                  Exit 1 when anything is missing.
  up                              start the board, and the lead (always a fresh session if it is off);
                                  in the background, bring up every stack slot that does not answer,
                                  the human's own only with human.start_own_stack
  down                            stop every fleet session and the board
  restart-lead                    stop the lead, then up: a fresh session
  status [--all]                  sessions joined with the state store
  sessions [--all] [--fleet]      raw \`claude agents --json\`, or one line per fleet member
  dispatch <agent> <KEY> [--repo <repo>] [--prompt-file <f>] [--title T] [--model <m>] [--effort <e>] [--force] [--findings-checked]
                                  fresh building session for one item in a per-item worktree.
                                  Dispatch from the backlog, off the board, building, pr-open or fixing; anywhere else needs
                                  --force. Every redo and fix round is a fresh session: a live
                                  session on KEY is stopped (refused while it is mid-turn) and a
                                  new one starts in the same worktree from the handoff
                                  (<worktree>.handoff.md). Past pr-open it records fixing, and
                                  is refused until the handoff holds findings at the branch's
                                  head. A worktree on a host or another machine cannot be read:
                                  --findings-checked passes it there; a worktree here is checked
                                  whatever it says. Another builder's building or pr-open item
                                  needs --force, and so does its fixing one. Its fix round before
                                  fixing needs \`factory state KEY fixing --agent <agent>\` first.
                                  None of them while that builder's session is in the item's
                                  worktree. Past a builder's host that cannot be reached to say,
                                  --force hands the item over with a warning. An item whose session is off starts a
                                  fresh one, never its old conversation. --force stops a session
                                  mid-turn.
                                  For a designer: a design session in the designers' cwd, no
                                  worktree, from the backlog or off the board (records designing) or design-review
                                  (another round, on the live session, else a fresh one).
  wake <agent>                    start a lead, reviewer or assistant whose session is off: a fresh
                                  session with the config's model, effort, window and brief, never
                                  its old conversation. Wait until it is listed live. A builder or
                                  designer starts through dispatch. Exit 1 when it does not come up.
  stop <agent> [--force] [--remove-worktree]
                                  stop a teammate; refuses on uncommitted or unpushed work. Keeps
                                  its session listed, stopped, for wake, and the worktree unless
                                  --remove-worktree.
  model <agent> [--model <m>] [--effort <e>]
                                  update model and/or effort on a live Antigravity session without
                                  stopping it. Applied immediately when idle, or queued for right
                                  after the current turn ends when mid-turn.
  review [--name <r>] [--prompt-file <f>] [--model <m>] [--effort <e>] [--force]
                                  a fresh reviewer for one review: the first free one
  assistant [name] [--prompt-file <f>] [--force]
                                  start a lead assistant (vega or cruz; first free if unnamed) to
                                  take the lead's non-code work, then brief it by message. Always
                                  a fresh session; --force restarts one that is running
  state <KEY>                     show one record
  state <KEY> --title "<words>"   what it is about, for the board. No transition.
  state <KEY> --remove-pr owner/repo#N [--note N]
                                  take a PR off the item, e.g. after a split. No transition.
  state <KEY> <new-state> [--agent A] [--stack S] [--evidence E] [--note N] [--title T]
        [--pr owner/repo#N] [--head SHA] [--reviewed SHA] [--jira STATUS] [--force] [--unchecked]
        [--canvas URL] [--slides URL] [--approved "<the human's words>"] [--asks QUEUE-ID]
                                  transition. design-review needs the canvas and slides links;
                                  design-review -> off is the approval and needs --approved.
                                  The first state is designing or building: a ticket nobody is
                                  doing waits in the backlog, not on the board. blocked --asks names
                                  the decision posted for it without --ticket, so the human's queue
                                  shows one card; it works on an item already blocked too.
                                  --agent moving an item off its builder is refused while that
                                  builder's session is in the item's worktree, and past a host
                                  that cannot be reached only with --unchecked, which waives no
                                  other check.
  state <KEY> off [--approved "<words>"] [--note N] [--title T]
                                  take it off the board and keep the record (an approved design,
                                  the stack, the title) until a dispatch brings it back. A new
                                  item, LOCAL- work with no backlog to wait in, goes off with
                                  --title, and \`state --off\` lists it. From
                                  design-review it is the approval and the designer stays on the
                                  record, for the next round; from building it clears the
                                  builder; from a review it ends the slice, for the next slice
                                  of a multi-PR ticket
  state --list [--all]            every item on the board; --all adds done and off-board ones
  state --off                     every item off the board: key, agent and title
  drop <LOCAL-key>... [--note N] [--force]
                                  delete a LOCAL record; tracker tickets are never droppable
  say "<text>" [--ticket K] [--link URL] [--kind ${KINDS.join("|")}] [--via ${VIAS.join("|")}]
        [--answers ID[,ID...]] [--file PATH]...
                                  post to the message page and ring the machine. --via telegram
                                  marks a copy of a text the human already got on Telegram
                                  (SF_NOTIFY=0 mutes it, SF_NOTIFY_SOUND names the sound).
                                  --answers marks those queue items handled once it is posted;
                                  an id not in the queue refuses before anything is posted.
                                  --file attaches a file, up to 10: an image or video shows on
                                  the page, any other file as a download; a missing file posts nothing
  queue                         what waits on the human, one card per question, oldest first:
                                  its ids, when, ticket and kinds, then its first full sentence
  handled <id>... [--ticket K]    mark queue cards handled, as the page's button does: any one id
                                  clears its whole card; --ticket clears every open one on K. An
                                  unknown id marks nothing
  messages [-n 20]                the last n messages. Never read the log whole: it is
                                  append-only and unbounded.
  board [--stop]                  start the board in the background, or stop it
  board --serve                   run the board in this process
  board --inbox [--once]          print each new message from the message page, for the lead's
                                  session. One holds the inbox at a time. --once exits after the
                                  first message or note, for a background command that wakes it.
  pr-ready <repo> <n>
                                  may this PR be sent? Every question about its current head sha; a
                                  missing answer is a failure. <repo> is a key of [repos] or its
                                  owner/repo. Exit 0 sendable, 1 not, 2 unreadable.
  pr-send <repo> <n> <reviewed-sha>
                                  gate the draft, check the head is still the reviewed sha, print
                                  the link and the push text. It leaves the PR a draft.
  pr-open-for-review <TICKET>     open the item's draft PRs for colleague review, each only while its
                                  head is the reviewed sha, then record colleague-review. Where
                                  [gate] colleague_review = false it is refused, and a PR is undrafted
                                  by hand in your-review.
  pr-wait-coderabbit <repo> <n>   ask the review bot ([gate] review_bot) to review the PR's current
                                  head and wait until it has: rate limits waited out and asked again,
                                  a full review when the incremental one brings nothing. pr-open-for-review
                                  does this for every PR it opens; run it before opening one by hand
                                  (gh pr ready, a stacked PR). Exit 0 reviewed, 1 waiting cannot clear
                                  it, 2 unreadable, 3 still waiting at FACTORY_REVIEW_WAIT_LIMIT.
  pr-wait <repo> <n> <reviewed-sha>
                                  wait while what is left is running or pending, then pr-send. Stops
                                  at once on anything waiting cannot clear, and before sending when
                                  the gate remarks on prose volume unless ${ACCEPT_PROSE}=1.
  delta-range <repo> <n> <base-sha>
                                  may this fix range go to a reviewer? Refuses an empty range and a
                                  base the PR head has never been.
  pr-comment <repo> <n> <agent> <body-file> <bot-comment-id> [--dry-run]
                                  reply inside a bot's review thread; never a standalone comment,
                                  never to a person. The bots are github.bots.
  allow-close <repo> <n> --words "<the human's words>"
                                  record that the human named this product PR for the lead to
                                  close, in state/allow-close.jsonl; the guard lets the lead's
                                  \`gh pr close <n> -R owner/repo\` through only for a PR recorded there.
                                  Never a merge.
  pr-media <repo> <n> (--dir <media-dir> | --no-visual-change) [--dry-run]
                                  put a demo's screenshots and video into the PR body; media
                                  stamped at the PR's base (demo --before) goes under Before
  demo <KEY> --init               copy the demo template to /tmp/demo/<KEY>/demo.spec.ts
  demo <KEY> <spec.ts> [base-url] run a Playwright demo from the worktree; media in /tmp/demo/<KEY>
  demo --before <KEY> <spec.ts> [base-url]
                                  the same with main's code checked out; media in /tmp/demo/<KEY>-before
  demo --before --base-ref <branch> <KEY> <spec.ts> [base-url]
                                  a PR stacked on <branch>: the same with origin/<branch> checked out
  watch queue                     read the tracker's queue once, and tell the lead about new tickets
                                  waiting there and fresh merges. It makes no records: waiting work
                                  lives in the backlog. What the scheduler runs; prompts/queue.md.
  watch reviews                   read the review comments on the PRs in review once, and tell the
                                  lead about new ones. No model; every 5 minutes by default.
  watch round [--facts]           the round once: facts gathered here, and a note to the lead with
                                  the lines that need it, each told once a day at most.
                                  --facts prints the facts and tells nobody.
  watch <name>                    a [[watchers.scripts]] watcher once: its command, no model, and
                                  what it prints left for the lead as a note.
  schedule render|install|uninstall|status
                                  the launchd jobs from [watchers]: render them into
                                  logs/run/launchd/, load or unload them for this user, or show
                                  what is installed and loaded
  schedule run [--check-seconds N] [--memory-limit-mb N] [--unanswered-minutes N]
                                  off macOS, the scheduler: run those jobs at their times, serve
                                  the board, and post an alert when the lead has not seen the
                                  human's message for N minutes (12), in the foreground under a
                                  systemd user unit
${SCHEDULE_CRUD_USAGE}
  hook <${HOOKS.join("|")}> [...]
                                  a Claude Code hook, reading the event on stdin. The rendered
                                  settings in logs/run/ call these; nothing else needs to.
${STACK_USAGE}
${TICKET_USAGE}

The workspace is --workspace, else $FACTORY_WORKSPACE, else the nearest factory.toml above the
current directory. Only this program writes the state store.

states: designing design-review building pr-open agent-review fixing gate your-review colleague-review done blocked
colleague-review only where [gate] colleague_review is true, the default.
Waiting work lives in the backlog. off takes an item off the board and keeps its record.`;

class UsageError extends FactoryError {
  constructor(message: string) {
    super(message, 2);
  }
}

type Options = NonNullable<ParseArgsConfig["options"]>;

function args(cmd: string, argv: string[], options: Options, positionals: [min: number, max: number]) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { ...options, help: { type: "boolean", short: "h" } }, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError(`${cmd}: ${(e as Error).message}`);
  }
  if (parsed.values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const [min, max] = positionals;
  if (parsed.positionals.length < min) throw new UsageError(`${cmd}: missing arguments; see factory --help`);
  if (parsed.positionals.length > max) throw new UsageError(`${cmd}: unexpected ${parsed.positionals.slice(max).map(pyRepr).join(" ")}`);
  return { v: parsed.values as Record<string, string | boolean | undefined>, p: parsed.positionals };
}

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

function launchOverrides(v: Record<string, string | boolean | undefined>): LaunchOverrides {
  const model = str(v.model);
  const effort = str(v.effort);
  if (model !== undefined && !model.trim()) throw new UsageError("--model must be a non-empty string");
  if (effort !== undefined && !effort.trim()) throw new UsageError("--effort must be a non-empty string");
  return { ...(model ? { model: model.trim() } : {}), ...(effort ? { effort: effort.trim() } : {}) };
}

function cmdStatus(ws: Workspace, argv: string[]) {
  const { v } = args("status", argv, { all: { type: "boolean" } }, [0, 0]);
  console.log("-- sessions --");
  const { lines, live, unknown } = fleetLines(ws);
  console.log(lines.join("\n"));
  console.log(boardLine(ws));
  console.log("-- tickets (state/) --");
  const recs = v.all ? allRecs(ws) : allRecs(ws).filter(onBoard);
  if (!recs.length) console.log("  none");
  for (const r of recs) {
    for (const l of showRec(ws, r)) console.log(l);
    const note = owedNote(r, live, unknown);
    if (note) console.log(`  ${"".padEnd(12)} ${note.label.mark} ${note.says}${note.label.tail}`);
  }
  console.log("-- waiting --");
  const work = idleWork(recs, ws.config.agents, new Set(live.keys()), unknown);
  if (!work.length) console.log("  none");
  else for (const w of work) console.log(`  ${w}`);
}

function cmdIdleWork(ws: Workspace, argv: string[]) {
  args("idle-work", argv, {}, [0, 0]);
  const work = idleWorkFor(ws);
  if (!work.length) console.log("  none");
  else for (const w of work) console.log(`  ${w}`);
}

function cmdState(ws: Workspace, argv: string[]) {
  const s = { type: "string" } as const;
  const { v, p } = args("state", argv, {
    list: { type: "boolean" }, all: { type: "boolean" }, off: { type: "boolean" }, force: { type: "boolean" }, unchecked: { type: "boolean" },
    agent: s, stack: s, evidence: s, note: s, title: s, pr: s, head: s, reviewed: s, jira: s, canvas: s, slides: s, approved: s,
    "remove-pr": s, asks: s,
  }, [0, 2]);
  const [ticket, next] = p;
  if (v.off) {
    // Items taken off the board: waiting work with no ticket to wait in, LOCAL- above all, is found here.
    const recs = allRecs(ws).filter((r) => r.state === null);
    for (const r of recs) console.log(`  ${r.ticket.padEnd(12)} agent=${(r.agent || "-").padEnd(8)} ${r.title ?? "(no title)"}`);
    if (!recs.length) console.log("  nothing off the board");
    return;
  }
  if (v.list) {
    const all = allRecs(ws);
    const recs = v.all ? all : all.filter(onBoard);
    for (const r of recs) for (const l of showRec(ws, r)) console.log(l);
    if (!recs.length) console.log("  no open tickets");
    const off = all.filter((r) => r.state === null).length;
    if (off && !v.all) console.log(`  and ${off} off the board: factory state --off`);
    return;
  }
  if (!ticket) throw new FactoryError("state needs a ticket, or --list");
  const removing = str(v["remove-pr"]);
  if (removing) {
    if (next) throw new FactoryError("--remove-pr is not a transition; run it without a new state");
    removePr(ws, ticket, removing, str(v.note));
    return;
  }
  if (!next) {
    const rec = loadRec(ws, ticket);
    if (!rec) throw new FactoryError(`no record for ${ticket}`);
    const title = str(v.title);
    if (title) {
      rec.title = squash(title, 90);
      saveRec(ws, rec);
    }
    for (const l of showRec(ws, rec)) console.log(l);
    console.log(pyDumps(rec, { indent: 2, sortKeys: true }));
    return;
  }
  // --asks names the posted question a block waits on, for one posted without the ticket, so the
  // queue shows one card for both (board/queue.ts). It must be a question the queue holds now.
  const asks = str(v.asks);
  if (asks !== undefined) {
    if (next !== "blocked") throw new UsageError("--asks belongs on blocked: it names the posted question the block waits on");
    if (!waitingCards(ws).some((c) => c.questions.some((q) => q.id === asks)))
      throw new FactoryError(`state: --asks ${asks} is not a posted question waiting in the queue; see factory queue`);
  }
  // --agent moving an item off its builder: never while the builder's session is in the worktree,
  // and past a host that cannot say only on --unchecked, which waives nothing else. A move
  // transition() will refuse is left to it, so it probes no host.
  const to = str(v.agent);
  const was = to ? loadRec(ws, ticket) : null;
  const handover = !!to && !!was?.agent && was.agent !== to;
  if (handover && (v.force || validMove(ws, was!.state, next, asks)))
    guardHandover(ws, was!, to!, !!v.unchecked, (u) =>
      new FactoryError(`${unreachable(u, was!)}. To hand ${ticket} to ${to} anyway, run again with --unchecked.`));
  else if (v.unchecked) console.log(`--unchecked ignored: ${ticket} goes to no other builder here, so no host to check`);
  transition(ws, ticket, next, {
    agent: str(v.agent), evidence: str(v.evidence), pr: str(v.pr), head: str(v.head), reviewed: str(v.reviewed),
    jira: str(v.jira), stack: str(v.stack), note: str(v.note), force: !!v.force, title: str(v.title),
    canvas: str(v.canvas), slides: str(v.slides), approved: str(v.approved), asks,
  });
  if (next === "blocked") for (const l of blockedCardLines(ws, ticket)) console.log(l);
  if (IN_REVIEW.has(next)) releaseForReview(ws, ticket);
}

// What a block looks like on the human's queue: folded into the question already posted, or only
// its note, which is no question to decide on, so a block's card never shows the lead's recap
// ("asked ... which ...") in place of the question.
function blockedCardLines(ws: Workspace, ticket: string): string[] {
  const cards = waitingCards(ws);
  const card = cards.find((c) => c.ticket === ticket);
  if (card && !card.unposted) return [`  queue: one card with the posted question ${card.id} (covers ${card.ids.join(", ")})`];
  const lines = [`  queue: ${ticket}'s card shows only this block's note, which is not a question ${ws.config.human.name} can decide on.`];
  const loose = cards.filter((c) => !c.ticket && c.questions.length);
  if (loose.length) {
    lines.push("  If the question is one of these, posted without --ticket, fold the block into it:");
    for (const c of loose.slice(-5)) lines.push(`    factory state ${ticket} blocked --asks ${c.questions[0]!.id} --note "..."   (${askedAt(c.questions[0]!.t)}: ${firstSentence(c.questions[0]!.text, 90)})`);
  }
  lines.push(`  Otherwise post it: factory say --kind decision --ticket ${ticket} "<the question>"`);
  return lines;
}

// A redo or a fix round stays with the item's builder: another agent takes a redo over on --force,
// and a fix round once `factory state` gives it the item (a forced run on a sent PR is no round).
// Neither goes to it while the builder's session is in the item's worktree, --force or not. This
// is checked before any session is stopped, so a refusal stops nothing.
const HANDOVER: { kind: string; applies: (s: Rec["state"]) => boolean; howTo: (ticket: string, to: string) => string }[] = [
  { kind: "redo", applies: (s) => REDO.has(s), howTo: () => "dispatch with --force" },
  // a fixing item is already in its round, so --force hands the round over
  { kind: "fix round", applies: (s) => s === "fixing", howTo: () => "dispatch with --force" },
  {
    kind: "fix round",
    applies: (s) => s !== null && TRANSITIONS[s].has("fixing"),
    howTo: (ticket, to) => `\`factory state ${ticket} fixing --agent ${to}\` first`,
  },
];
function handedOver(ws: Workspace, ticket: string, name: string, force: boolean): void {
  const rec = loadRec(ws, ticket);
  const by = rec?.agent;
  if (!rec || !by || by === name) return;
  const h = HANDOVER.find((x) => x.applies(rec.state));
  if (!h) return;
  const refusal = () => new FactoryError(`${ticket} is ${rec.state}, built by ${by}; its ${h.kind} is ${by}'s. To hand it to ${name}, ${h.howTo(ticket, name)}.`);
  guardHandover(ws, rec, name, force, refusal, `Its ${h.kind} is ${by}'s; to`);
  if (!force) throw refusal();
}

// A handover off the record's builder: refused while the builder's session is in the item's
// worktree. Past a host that cannot be reached to say, `refusal` refuses unless `override`, and
// with it a warning prints.
function guardHandover(ws: Workspace, rec: Rec, to: string, override: boolean, refusal: (u: Unreachable) => FactoryError, lead = "To"): void {
  const b = builderIn(ws, rec.agent!, rec.ticket);
  if (!b) return;
  if (!(b instanceof Unreachable)) throw builderThere(rec, b, to, lead);
  if (!override) throw refusal(b);
  console.log(`warning: ${unreachable(b, rec)}, so ${rec.ticket} goes to ${to} unchecked.`);
}

// The builder's session in an item's worktree; null when it has none there, or the Unreachable
// that kept its host from saying.
function builderIn(ws: Workspace, by: string, ticket: string): Session | null | Unreachable {
  const builder = ws.config.agents.find((a) => a.name === by);
  if (!builder) return null;
  try {
    const t = transportFor(ws, builder);
    const s = findSession(t, by);
    return t.alive(s) && basename((s.cwd ?? "").replace(/\/+$/, "")) === ticket ? s : null;
  } catch (e) {
    if (e instanceof Unreachable) return e;
    throw e;
  }
}
const builderThere = (rec: Rec, s: Session, to: string, lead = "To") =>
  new FactoryError(`${rec.ticket} is ${rec.state}, built by ${rec.agent}, whose session (${s.id}) is in its worktree. ` +
    `${lead} hand it to ${to}, \`factory stop ${rec.agent}\` first.`);
const unreachable = (u: Unreachable, rec: Rec) =>
  `${rec.agent}'s host ${u.host} cannot be reached (${u.why}) to see whether its session is in ${rec.ticket}'s worktree`;

function cmdDispatch(ws: Workspace, argv: string[]) {
  const { v, p } = args("dispatch", argv, { repo: { type: "string" }, "prompt-file": { type: "string" }, title: { type: "string" }, model: { type: "string" }, effort: { type: "string" }, force: { type: "boolean" }, "findings-checked": { type: "boolean" } }, [2, 2]);
  const [name, ticket] = p as [string, string];
  const force = !!v.force;
  const checked = !!v["findings-checked"];
  const overrides = launchOverrides(v);
  // only a live session's fix round has findings to lose
  const ignored = () => checked && console.log(`--findings-checked ignored: no live session's fix round on ${ticket}, so nothing to check`);
  const ag = agentOrDie(ws, name);
  if (!validKey(ws, ticket)) throw new FactoryError(`${pyRepr(ticket)} is ${KEY_HINT}`);
  if (ag.role === "designer") {
    if (str(v.repo)) throw new FactoryError(`a designer reads every repo and works in none, so it takes no --repo`);
    dispatchDesigner(ws, ag, ticket, force, str(v["prompt-file"]), overrides);
    ignored();
    titled(ws, ticket, str(v.title));
    return;
  }
  if (ag.role !== "builder") throw new FactoryError(`${name} is a ${ag.role}, not a builder or a designer. Reviewers are started per review with \`factory review\`.`);
  const allowed = ag.repos;
  const repoKey = str(v.repo) ?? (allowed[0] as string);
  if (!allowed.includes(repoKey)) throw new FactoryError(`${name} works in [${allowed.map(pyRepr).join(", ")}]; --repo ${repoKey} is another stack`);
  let repo = ws.config.repos[repoKey]!;
  let stack = ag.stack ?? repoKey;
  // The brief and the prompt file, read before any session is stopped or started: a missing one
  // refuses with the live session kept. The read is lazy, done once at the first stop or the start,
  // so a refusal before either never needs them.
  const promptFile = str(v["prompt-file"]);
  let read: { appendix: ReturnType<typeof buildAppendix>; given: string | null } | undefined;
  const inputs = () => (read ??= { appendix: buildAppendix(ws, ag, repo.path), given: promptFile ? readFileSync(promptFile, "utf8") : null });
  // Every brief, redo and fix round on an item is a fresh session in its worktree: a dispatch on the
  // item's live session stops it and starts another, which reads the handoff (handoffPath) rather
  // than carrying the stopped session's context. A fix session is recorded (fix_session). A session
  // mid-turn is never stopped for this. A session whose item is in review holds the builder no
  // longer: a new item stops it here, with the checks `factory stop` makes. A fix round stops the
  // live session only once the round's findings are in the handoff, as they reach that session and
  // would go with it.
  const t = transportFor(ws, ag);
  const s = findSession(t, name);
  handedOver(ws, ticket, name, force);
  let fixRound = false;
  let redo = false;
  if (t.alive(s)) {
    const on = basename((s.cwd ?? "").replace(/\/+$/, ""));
    const kept = on === ticket ? loadRec(ws, ticket) : null;
    const cur = kept?.state ?? null;
    // On its own item, the session's worktree stays the item's, whatever --repo says. The stack is
    // the worktree's: the repo it is in, else what the record has. The repo this dispatch defaults
    // to can be another. A --repo naming another repo is said, never dropped silently. --repo is a
    // repo key, so it is checked against the worktree's repo, or, for a builder whose stack is a
    // repo, the record's.
    const at = (s.cwd ?? "").replace(/\/+$/, "");
    const keptRepo = allowed.find((k) => worktreePath(ws.config.repos[k]!.path, ticket) === at);
    const keptStack = ag.stack ?? keptRepo ?? kept?.stack ?? stack;
    const keep = () => {
      const asked = str(v.repo);
      if (asked) {
        if (keptRepo) {
          if (asked !== keptRepo) console.log(`--repo ${asked} ignored: ${name} is kept in ${keptRepo}'s worktree`);
        } else if (ag.stack) console.log(`--repo ${asked} not checked: ${name}'s session is in no local worktree`);
        else if (kept?.stack && asked !== kept.stack) console.log(`--repo ${asked} ignored: ${name} is kept on ${kept.stack}, the stack ${ticket}'s record has`);
      }
    };
    // the item's own session, before the review (a redo) or on an item that can go to fixing (a fix
    // round): either goes to a fresh session in the same worktree. The inputs are read first, so a
    // refusal stops nothing; the worktree, and anything left in it, stays. The state moves to fixing
    // only once the fresh session is up, so a start that fails leaves the item where it was, and the
    // same dispatch, run again, starts it.
    const isRedo = REDO.has(cur);
    if (on === ticket && !force && cur && (isRedo || cur === "fixing" || TRANSITIONS[cur].has("fixing"))) {
      keep();
      if (backendFor(ag).midTurn(s))
        throw new FactoryError(`${name} is mid-turn on ${ticket} (${s.id}). Its next brief or round starts a fresh session, ` +
          `which would cut this turn short: dispatch again once it is idle.`);
      const wasAt = (kept?.worktree ?? "").replace(/\/+$/, "");
      const k = keptRepo ?? allowed.find((r) => worktreePath(ws.config.repos[r]!.path, ticket) === wasAt) ?? (ag.stack ? undefined : kept?.stack ?? undefined);
      if (k && allowed.includes(k)) {
        repo = ws.config.repos[k]!;
        stack = ag.stack ?? k;
      }
      const unreadable = ag.host || !existsSync(at);
      if (!isRedo && unreadable && !checked)
        throw new FactoryError(`${name}'s worktree ${at} is ${ag.host ? `on ${ag.host}` : "not here"}, so the handoff's ` +
          `findings cannot be checked, and the round would stop ${name}'s session (${s.id}), which may hold the only copy. ` +
          `Once ${name} has said "findings in handoff", dispatch again with --findings-checked.`);
      else if (!isRedo && !unreadable) {
        if (checked) console.log(`--findings-checked not needed: ${name}'s worktree is here, so the handoff is checked`);
        const ho = handoffPath(at);
        let text = "", head = "";
        try {
          text = readFileSync(ho, "utf8");
        } catch {
          // no handoff yet
        }
        const r = git(at, "rev-parse", "HEAD");
        if (r.status === 0) head = r.stdout.trim();
        if (!head || !findingsAt(text, head))
          throw new FactoryError(`${ho} holds no findings at ${name}'s head ${head ? head.slice(0, 12) : "(unread)"}, so this ` +
            `round's are only in ${name}'s session (${s.id}), which the round would stop. Wait for its "findings in ` +
            `handoff" line, or have the reviewer resend them to ${name}, then dispatch again.`);
      }
      inputs();
      stopSession(t, s);
      const which = isRedo ? "build" : kept?.fix_session === s.id ? "fix" : "build";
      console.log(`${name}'s ${which} session on ${ticket} stopped (${s.id}); the ${isRedo ? "redo" : "fix round"} starts fresh in the same worktree`);
      redo = isRedo;
      fixRound = !isRedo;
    } else if (on === ticket && !force && cur !== null) {
      throw notDispatchable(ticket, cur);
    } else if (on === ticket && !force) {
      // An item taken off the board while its session ran goes back on as building, as a fresh
      // dispatch would put it; off the board it can go nowhere else.
      keep();
      transition(ws, ticket, "building", { agent: name, stack: keptStack, worktree: s.cwd, evidence: `back on the board on the live session ${s.id}, context kept` });
      console.log(`${name} is still on ${ticket} (${s.id}), so it keeps its context.`);
      if (overrides.model || overrides.effort) console.log(`  --model/--effort ignored: ${name} keeps its live session`);
      ignored();
      const noSlot = ag.host ? null : slotless(ws, keptStack, ticket, s.cwd ?? "");
      if (noSlot) console.log(`  warning: ${noSlot}\n  Put that in the brief.`);
      console.log(`  next: SendMessage the brief to ${name}; no new session was started`);
      // the session kept is no reason to drop a --title
      titled(ws, ticket, str(v.title));
      return;
    }
    const onState = on ? loadRec(ws, on)?.state : null;
    if (fixRound || redo) {
      // stopped above, for the fresh session started below
    } else if (force) {
      inputs();
      console.log(`${name} is running (${s.id}); --force given, stopping it`);
      stopSession(t, s);
    } else if (onState && IN_REVIEW.has(onState)) {
      const left = builderLeft(ws, ag, t, s.cwd);
      if (left) throw new FactoryError(`${on} is ${onState}, so ${name} is free for ${ticket}, but ${left}`);
      inputs();
      stopSession(t, s);
      console.log(`${name}'s item ${on} is ${onState}, so ${name} is free: stopped ${s.id}, worktree kept: ${s.cwd}`);
    } else {
      throw new FactoryError(`${name} is still on ${on || s.cwd} (${s.id}). Starting ${ticket} is a new work item, which clears ` +
        `the session: \`factory stop ${name}\` first. It checks for uncommitted work.`);
    }
  }
  // One active item per agent, and the store agrees.
  for (const r of allRecs(ws))
    if (owesSession(r) && r.agent === name && r.ticket !== ticket)
      throw new FactoryError(`${name} is recorded as ${r.state} on ${r.ticket}. Finish or re-state that first.`);
  const rec = loadRec(ws, ticket);
  const cur = rec?.state ?? null;
  // An item in review whose session is off (after a reboot or an idle stop) takes a fix round the
  // same way as one whose build session is live. With --force it does not: a forced run on a sent
  // PR is a verification or a re-brief, never told to fix.
  const fixOff = !force && cur !== null && cur !== "building" && cur !== "fixing" && TRANSITIONS[cur].has("fixing");
  const toFixing = fixRound ? cur !== "fixing" : fixOff;
  if (!DISPATCHABLE.has(cur) && !force && !fixRound && !redo && !fixOff) throw notDispatchable(ticket, cur);
  if (!fixRound) ignored();
  const { appendix, given } = inputs();
  const { wt, how } = t.worktree({ agent: ag, repo, ticket, toolWritten: ws.config.worktree.toolWritten });
  // A hosted builder has no stack, so there is no slot to check.
  const noSlot = ag.host ? null : slotless(ws, stack, ticket, wt);
  if (noSlot) console.log(`  warning: ${noSlot}`);
  // A fix round, or a fixing item whose fix session went off, reads the handoff; any other session
  // is a building one, told to write it.
  const fixing = fixRound || fixOff || cur === "fixing";
  const firstPrompt = fixing ? fixingPrompt(ws, ag, ticket, handoffPath(wt)) : buildingPrompt(ws, ag, ticket, handoffPath(wt));
  const prompt = (given ?? firstPrompt) + (noSlot ? `\n\n${noSlot}` : "");
  const started = launch(ws, ag, wt, prompt, appendix.text, "build", t, { overrides });
  if (rec === null || cur === null) {
    transition(ws, ticket, "building", { agent: name, stack, worktree: wt, evidence: `building session ${started.id}` });
  } else {
    if (toFixing) transition(ws, ticket, "fixing", { agent: name, evidence: `fix round: fresh session ${started.id}${fixRound ? ` for the stopped session ${s?.id}` : ""}` });
    const r = loadRec(ws, ticket)!;
    r.agent = name;
    r.worktree = wt;
    if (fixing) r.fix_session = started.id;
    saveRec(ws, r);
    if (!toFixing) appendEvent(ws, { t: now(), ticket, from: cur, to: cur, agent: name, evidence: `re-dispatched (${fixing ? "fix" : "building"} session ${started.id})`, note: how, pr: r.pr ?? null });
  }
  titled(ws, ticket, str(v.title));
  console.log(`${name} started (${started.id}) for ${ticket} as a ${fixing ? "FIX ROUND" : "BUILDING"} session`);
  console.log(`  worktree ${wt} (${how})`);
  console.log(`  appendix ${appendix.labels.join(", ") || "-"}`);
  const d = rec?.design;
  if (d?.approved) console.log(`  design approved by ${ws.config.human.name} (${d.approved_at}): slides ${d.slides} canvas ${d.canvas}. The brief carries it.`);
  else if (d) console.log(`  warning: ${ticket} has a design ${ws.config.human.name} has not approved (${d.slides ?? d.canvas ?? "no link"})`);
  if (fixing) console.log(`  fix round: it reads the handoff, ${handoffPath(wt)}, and fixes the findings there at the branch's head; with none, have the reviewer resend them to ${name}`);
  else console.log(`  next: SendMessage to ${name}: ${REDO.has(cur) ? "the redo: what to change, the branch and its head sha" : "what to build, the scope"}, and notify_when_idle`);
}

const notDispatchable = (ticket: string, cur: string | null) =>
  new FactoryError(`${ticket} is ${cur}; a dispatch makes no sense there. Use \`factory state\` first, ` +
    `or --force if you mean it (a verification run on a sent PR, say).`);

// A dispatch titles its record: --title, else the tracker's title when the record has none, so no
// card shows a bare key. LOCAL- work with no title says how to give it one.
function titled(ws: Workspace, ticket: string, given: string | undefined) {
  const rec = loadRec(ws, ticket);
  if (!rec) return;
  const title = given ?? (rec.title ? undefined : trackerTitle(ws, ticket));
  if (title) {
    rec.title = squash(title, 90);
    saveRec(ws, rec);
  }
  if (!rec.title) console.log(`  warning: ${ticket} has no title; the card shows its bare key. Give it one: factory state ${ticket} --title "<what it is>"`);
}

// Reads the prompt and the appendix, and refuses on either, before anything is stopped; the launch
// it returns starts the session in the role's cwd with both.
function onDemand(ws: Workspace, ag: Agent, prompt: () => string, overrides?: LaunchOverrides): () => Session {
  const text = prompt();
  const appendix = roleAppendix(ws, ag);
  return () => launch(ws, ag, roleOf(ws, ag).cwd as string, text, appendix, undefined, transportFor(ws, ag), { overrides });
}

// A designer reads every repo and writes none, so it has no worktree or stack: one session in the
// designers' shared cwd per item. Another round on the same item, after the human sent the design
// back, goes to the live session if it is still the one that drew it, so it keeps its context.
function dispatchDesigner(ws: Workspace, ag: Agent, ticket: string, force: boolean, promptFile: string | undefined, overrides?: LaunchOverrides) {
  const name = ag.name;
  const rec = loadRec(ws, ticket);
  const cur = rec?.state ?? null;
  if (!DESIGN_DISPATCHABLE.has(cur) && !force)
    throw new FactoryError(`${ticket} is ${cur}; a design starts from the backlog or off the board, or goes another round from design-review. ` +
      `Use \`factory state\` first, or --force if you mean it.`);
  for (const r of allRecs(ws))
    if (r.agent === name && r.state === "designing" && r.ticket !== ticket)
      throw new FactoryError(`${name} is recorded as designing ${r.ticket}. Finish or re-state that first.`);
  const human = ws.config.human.name;
  const d = rec?.design;
  const links = d && (d.canvas || d.slides) ? `  the last round: canvas ${d.canvas ?? "-"} slides ${d.slides ?? "-"}` : "";
  const ready = () => onDemand(ws, ag, () => (promptFile ? readFileSync(promptFile, "utf8") : designerPrompt(ws, ag, ticket)), overrides);
  let go: (() => Session) | undefined;
  const t = transportFor(ws, ag);
  const s = findSession(t, name);
  if (t.alive(s)) {
    const on = allRecs(ws).find((r) => r.agent === name && r.session === s.id);
    if (on?.ticket === ticket && !force) {
      if (cur !== "designing") transition(ws, ticket, "designing", { agent: name, evidence: `another round sent to the live session ${s.id}, context kept` });
      console.log(`${name} is still on ${ticket} (${s.id}), so it keeps its context.`);
      if (overrides?.model || overrides?.effort) console.log(`  --model/--effort ignored: ${name} keeps its live session`);
      if (links) console.log(links);
      console.log(`  next: SendMessage to ${name}: what ${human} asked to change, word for word`);
      return;
    }
    if (on?.state === "designing" && !force)
      throw new FactoryError(`${name} is still designing ${on.ticket} (${s.id}). Use another designer, or --force.`);
    go = ready();
    stopSession(t, s);
    console.log(`${name} stopped (${s.id})${on ? `: ${on.ticket} is ${on.state}, so ${name} is free` : ""}`);
  }
  const started = (go ?? ready())();
  if (cur === "designing") {
    const r = rec as Rec;
    r.agent = name;
    saveRec(ws, r);
    appendEvent(ws, { t: now(), ticket, from: cur, to: cur, agent: name, evidence: `re-dispatched (design session ${started.id})`, note: null, pr: null });
  } else transition(ws, ticket, "designing", { agent: name, evidence: `design session ${started.id}`, force });
  const after = loadRec(ws, ticket) as Rec;
  after.session = started.id;
  saveRec(ws, after);
  console.log(`${name} started (${started.id}) for ${ticket} as a DESIGN session`);
  if (links) console.log(links);
  console.log(`  next: SendMessage to ${name}: the design brief (the delegate-design skill), and notify_when_idle`);
}

const via = (ws: Workspace, name: string) => transportFor(ws, agentOrDie(ws, name));

function cmdWake(ws: Workspace, argv: string[]): number {
  const { p } = args("wake", argv, {}, [1, 1]);
  const name = p[0] as string;
  const w = wake(ws, agentOrDie(ws, name));
  switch (w.is) {
    case "live":
      console.log(`${name} is already live (${w.s.id})`);
      return 0;
    case "started":
      console.log(startedLine(name, w.s.id));
      return 0;
    case "failed":
    case "unknown":
      console.error(`${name} did not wake: ${w.why}`);
      return 1;
  }
}

function cmdStop(ws: Workspace, argv: string[]) {
  const { v, p } = args("stop", argv, { force: { type: "boolean" }, "remove-worktree": { type: "boolean" }, "keep-worktree": { type: "boolean" } }, [1, 1]);
  const name = p[0] as string;
  const ag = agentOrDie(ws, name);
  const t = transportFor(ws, ag);
  const s = findSession(t, name);
  if (!t.alive(s)) {
    console.log(`${name} is not running`);
    return;
  }
  const cwd = s.cwd;
  const builder = ag.role === "builder";
  if (builder && !v.force) {
    const left = builderLeft(ws, ag, t, cwd);
    if (left) throw new FactoryError(left);
  }
  // The row stays listed for `claude logs`; the agent's next start removes it (stopped.ts).
  stopSession(t, s, false);
  console.log(`stopped ${name} (${s.id})`);
  const remove = !!v["remove-worktree"] && !v["keep-worktree"];
  // The worktree stays unless asked for: a worktree can hold a running stack and its database.
  const said = builder ? stopWorktree(ws, ag, t, cwd, remove) : null;
  if (said) console.log(`  ${said}`);
}

function cmdModel(ws: Workspace, argv: string[]) {
  const { v, p } = args("model", argv, { model: { type: "string" }, effort: { type: "string" } }, [1, 1]);
  const name = p[0] as string;
  const update = launchOverrides(v);
  if (!update.model && !update.effort) throw new UsageError("model: give at least one of --model or --effort");
  const ag = agentOrDie(ws, name);
  const be = backendFor(ag);
  if (!be.setModel) throw new FactoryError(`${name} runs under ${be.name}, which does not support live model updates`);
  const t = transportFor(ws, ag);
  const s = findSession(t, name);
  if (!t.alive(s)) throw new FactoryError(`${name} is not running, so its model cannot be updated`);
  const r = t.setModel(name, update, s);
  const parts: string[] = [];
  if (r.queued) {
    if (r.pendingModel) parts.push(`model=${r.pendingModel}`);
    if (r.pendingEffort) parts.push(`effort=${r.pendingEffort}`);
    console.log(`${name} (${s.id}): queued ${parts.join(" ") || "update"} (applied after the current turn)`);
  } else {
    if (update.model && r.model) parts.push(`model=${r.model}`);
    if (update.effort && r.effort) parts.push(`effort=${r.effort}`);
    console.log(`${name} (${s.id}): ${parts.join(" ") || "updated"}`);
  }
}

// A review is always a fresh session, because a reviewer carrying a previous diff is the one thing
// that makes two passes agree for the wrong reason. Reviewers are interchangeable, so this takes
// the first free one in config order and refuses only when every one is occupied.
function cmdReview(ws: Workspace, argv: string[]) {
  const { v } = args("review", argv, { "prompt-file": { type: "string" }, name: { type: "string" }, model: { type: "string" }, effort: { type: "string" }, force: { type: "boolean" } }, [0, 0]);
  let names = byRole(ws, "reviewer").map((a) => a.name);
  const want = str(v.name);
  if (want) {
    if (!names.includes(want)) throw new FactoryError(`${pyRepr(want)} is not a reviewer. Reviewers: ${names.join(", ")}`);
    names = [want];
  }
  const overrides = launchOverrides(v);
  const promptFile = str(v["prompt-file"]);
  const ready = (name: string) => onDemand(ws, agentOrDie(ws, name), () => (promptFile ? readFileSync(promptFile, "utf8") : reviewerPrompt(ws)), overrides);
  const busy: string[] = [];
  for (const name of names) {
    const t = via(ws, name);
    const s = findSession(t, name);
    if (t.alive(s)) {
      busy.push(`${name} (${s.id})`);
      continue;
    }
    console.log(`${name} started (${ready(name)().id})`);
    return;
  }
  if (v.force && busy.length) {
    const name = names[0] as string;
    const go = ready(name);
    const t = via(ws, name);
    stopSession(t, findSession(t, name));
    console.log(`${name} restarted (${go().id})`);
    return;
  }
  throw new FactoryError(`every reviewer is busy: ${busy.join(", ")}. Stop one, or pass --force to restart the first.`);
}

// An assistant is started on demand to take a piece of the lead's non-code work -- managing PRs,
// fixing factory state or config, a computer task, research. Like a reviewer it is a fresh session,
// started with the role's settings/model/effort/permission-mode and the shared assistants/ cwd, no
// stack. Named vega or cruz; with no name it takes the first free one. The lead then sends the task
// by message and stops the session with `factory stop <name>` when it is done.
function cmdAssistant(ws: Workspace, argv: string[]) {
  const { v, p } = args("assistant", argv, { "prompt-file": { type: "string" }, name: { type: "string" }, force: { type: "boolean" } }, [0, 1]);
  let names = byRole(ws, "assistant").map((a) => a.name);
  if (!names.length) throw new FactoryError(`no assistants are configured.`);
  const want = (p[0] as string | undefined) ?? str(v.name);
  if (want) {
    if (!names.includes(want)) throw new FactoryError(`${pyRepr(want)} is not an assistant. Assistants: ${names.join(", ")}`);
    names = [want];
  }
  const promptFile = str(v["prompt-file"]);
  const ready = (name: string) => onDemand(ws, agentOrDie(ws, name), () => (promptFile ? readFileSync(promptFile, "utf8") : assistantPrompt(ws)));
  const busy: string[] = [];
  for (const name of names) {
    const t = via(ws, name);
    const s = findSession(t, name);
    if (t.alive(s)) {
      busy.push(`${name} (${s.id})`);
      continue;
    }
    console.log(`${name} started (${ready(name)().id})`);
    return;
  }
  if (v.force && busy.length) {
    const name = names[0] as string;
    const go = ready(name);
    const t = via(ws, name);
    stopSession(t, findSession(t, name));
    console.log(`${name} restarted (${go().id})`);
    return;
  }
  // A named assistant already running is not an error: the lead just messages the live session.
  if (want) {
    const t = via(ws, want);
    const s = findSession(t, want);
    console.log(`${want} is already running${t.alive(s) ? ` (${s.id})` : ""}; send it the task by message, or pass --force to restart it.`);
    return;
  }
  throw new FactoryError(`every assistant is busy: ${busy.join(", ")}. Message one, or pass --force to restart the first.`);
}

function up(ws: Workspace) {
  const ld = lead(ws);
  // the board's stacks panel reads this export, so write it before the board's first check
  exportStacks(ws);
  startBoard(ws, true);
  const boot = startBoot(ws);
  if (boot) console.log(`stacks: any slot that does not answer comes up in the background; see ${boot}`);
  bringUpLead(ws, ld, transportFor(ws, ld));
}

function cmdUp(ws: Workspace, argv: string[]) {
  // --fresh is taken and changes nothing: every start of the lead is fresh
  args("up", argv, { fresh: { type: "boolean" } }, [0, 0]);
  up(ws);
}

// Prints each host that could not be asked, and returns 1 if there was any.
function sayUnknown(rows: Iterable<Session[] | Unreachable>, so: string): number {
  let code = 0;
  for (const r of rows)
    if (r instanceof Unreachable) {
      console.error(`${r.message}; ${so}`);
      code = 1;
    }
  return code;
}

function cmdDown(ws: Workspace, argv: string[]) {
  args("down", argv, {}, [0, 0]);
  const rows = new Map(transports(ws).map((t) => [t.where, listing(t)]));
  const code = sayUnknown(rows.values(), "its sessions are left as they are");
  for (const { t, hits } of agentSessions(ws, (where) => rows.get(where)))
    for (const s of hits) {
      console.log(`stopping ${s.name} (${s.id})`);
      stopSession(t, s, false);
    }
  stopBoard(ws, true);
  return code;
}

function cmdRestartLead(ws: Workspace, argv: string[]) {
  args("restart-lead", argv, { fresh: { type: "boolean" } }, [0, 0]);
  const name = lead(ws).name;
  const t = via(ws, name);
  const s = findSession(t, name);
  if (t.alive(s)) {
    stopSession(t, s, false);
    // wait for the supervisor to report it stopped, or up sees it as running
    for (let i = 0; i < 20 && t.alive(findSession(t, name)); i++) sleep(1000);
    console.log(`stopped ${name}`);
  }
  up(ws);
}

function cmdSessions(ws: Workspace, argv: string[]) {
  const { v } = args("sessions", argv, { all: { type: "boolean" }, fleet: { type: "boolean" } }, [0, 0]);
  if (v.fleet) console.log(fleetLines(ws).lines.join("\n"));
  else {
    const rows = transports(ws).map((t) => listing(t, !!v.all));
    const code = sayUnknown(rows, "its sessions are not listed");
    console.log(pyDumps(rows.flatMap((r) => (Array.isArray(r) ? r : [])), { indent: 2 }));
    return code;
  }
  return 0;
}

// A tracker ticket is never droppable: its record is the factory's half of something that exists
// outside the factory.
function cmdDrop(ws: Workspace, argv: string[]) {
  const { v, p } = args("drop", argv, { note: { type: "string" }, force: { type: "boolean" } }, [1, Infinity]);
  for (const ticket of p) {
    if (!ticket.startsWith("LOCAL-"))
      throw new FactoryError(`${ticket} is not a LOCAL key. Only ad-hoc local items can be dropped; a tracker ticket's record follows the ticket.`);
    const rec = loadRec(ws, ticket);
    if (!rec) {
      console.log(`  ${ticket}: no record`);
      continue;
    }
    if (rec.state && BUSY.has(rec.state) && !v.force)
      throw new FactoryError(`${ticket} is ${rec.state} with agent=${rec.agent ?? "None"}. Stop the teammate first, or pass --force.`);
    appendEvent(ws, { ticket, at: now(), event: "dropped", from_state: rec.state ?? OFF, note: str(v.note) ?? null });
    removeRec(ws, ticket);
    console.log(`  dropped ${ticket} (was ${rec.state ?? OFF})`);
  }
}

function cmdSay(ws: Workspace, argv: string[]) {
  const s = { type: "string" } as const;
  const { v, p } = args("say", argv, { ticket: s, link: s, kind: s, via: s, answers: { type: "string", multiple: true }, file: { type: "string", multiple: true } }, [1, Infinity]);
  const kind = str(v.kind) ?? "note";
  if (!(KINDS as readonly string[]).includes(kind))
    throw new UsageError(`say: --kind: invalid choice: ${pyRepr(kind)} (choose from ${KINDS.map(pyRepr).join(", ")})`);
  const via = str(v.via);
  if (via !== undefined && !(VIAS as readonly string[]).includes(via))
    throw new UsageError(`say: --via: invalid choice: ${pyRepr(via)} (choose from ${VIAS.map(pyRepr).join(", ")})`);
  // --answers names the queue items this message settles. They are checked before anything is
  // posted, so a wrong id posts nothing, and marked handled once the message is in the log.
  // Each id clears its whole card, worked out before posting, so this message never clears itself.
  let answers = queueIds((v.answers as unknown as string[] | undefined) ?? []);
  if (answers.length) {
    const pre = markHandledMany(ws, answers, true);
    if (!pre.ok) throw new FactoryError(`say: --answers: ${pre.error}; nothing posted`);
    answers = [...new Set([...pre.marked, ...pre.already])];
  }
  // A decision with no ticket is a card of its own: a later block on the item cannot fold into it.
  if (kind === "decision" && !str(v.ticket))
    console.error(`say: a decision with no --ticket: if the item is blocked on it later, fold the block in with factory state <T> blocked --asks <its id>`);
  say(ws, p, { ticket: str(v.ticket), link: str(v.link), kind: kind as Kind, via: via as Via | undefined, files: (v.file as unknown as string[] | undefined) ?? [] });
  if (answers.length) {
    const r = markHandledMany(ws, answers, false, false);
    if (!r.ok) throw new FactoryError(`say: posted, but could not mark ${answers.join(", ")} handled: ${r.error}`);
    handledLines(r);
  }
}

// Ids given as separate words or comma-separated, in order, each once.
const queueIds = (words: string[]) => [...new Set(words.flatMap((w) => w.split(",")).map((w) => w.trim()).filter(Boolean))];

function handledLines(r: { marked: string[]; already: string[] }) {
  for (const id of r.marked) console.log(`  handled ${id}`);
  for (const id of r.already) console.log(`  ${id} was already handled`);
}

// When an item was asked, in this machine's time, to the minute.
function askedAt(at: string | null): string {
  const d = at ? new Date(at) : null;
  if (!d || !Number.isFinite(d.getTime())) return "-";
  const n = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${n(d.getMonth() + 1)}-${n(d.getDate())} ${n(d.getHours())}:${n(d.getMinutes())}`;
}

// What waits on the human, oldest first: one line per card, the card's id with every id it covers,
// then the question's first full sentence, wrapped, never cut mid-sentence. The whole text is on the
// message page. A card that is only a blocked note says so: that note is the lead's, not a question.
function cmdQueue(ws: Workspace, argv: string[]) {
  args("queue", argv, {}, [0, 0]);
  const trouble = queueTrouble(ws);
  if (trouble) console.error(`factory: ${trouble}`);
  const cards = waitingCards(ws);
  if (!cards.length) {
    console.log("nothing waiting on the human");
    return;
  }
  for (const c of cards) {
    const also = c.ids.filter((id) => id !== c.id);
    console.log(`${c.id}${also.length ? ` (+ ${also.join(", ")})` : ""}  ${askedAt(c.at)}  ${c.ticket ?? "-"}  ${c.kinds.join("+")}`);
    const q = c.questions[0];
    const text = q ? firstSentence(q.text) : `${firstSentence(c.blocked?.note ?? "")}  [only the blocked note: no question posted]`;
    for (const l of wrap(text, 100, "    ")) console.log(l);
    if (c.questions.length > 1) console.log(`    and ${c.questions.length - 1} earlier message${c.questions.length > 2 ? "s" : ""} on it`);
  }
}

// Mark queue items handled, by id or every open one on a ticket. An unknown id refuses the whole call.
function cmdHandled(ws: Workspace, argv: string[]) {
  const { v, p } = args("handled", argv, { ticket: { type: "string" } }, [0, Infinity]);
  const ticket = str(v.ticket);
  if (!p.length && !ticket) throw new UsageError("handled: give the queue ids, or --ticket K");
  const ids = queueIds(p);
  if (ticket) {
    const on = waitingCards(ws).filter((c) => c.ticket === ticket).flatMap((c) => c.ids);
    if (!on.length) console.log(`  nothing open on ${ticket}`);
    for (const id of on) if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length) return;
  const r = markHandledMany(ws, ids);
  if (!r.ok) throw new FactoryError(`handled: ${r.error}; nothing marked`, r.retry ? 2 : 1);
  handledLines(r);
}

function cmdBoard(ws: Workspace, argv: string[]) {
  const { v } = args("board", argv, { stop: { type: "boolean" }, serve: { type: "boolean" }, inbox: { type: "boolean" }, once: { type: "boolean" }, jsonl: { type: "boolean" } }, [0, 0]);
  if ([v.stop, v.serve, v.inbox].filter(Boolean).length > 1) throw new UsageError("board: give one of --stop, --serve or --inbox");
  if (v.once && !v.inbox) throw new UsageError("board: --once goes with --inbox");
  if (v.jsonl && !v.inbox) throw new UsageError("board: --jsonl goes with --inbox");
  if (v.inbox) followInbox(ws, undefined, !!v.once, !!v.jsonl);
  else if (v.serve) runBoard(ws);
  else if (v.stop) stopBoard(ws);
  else startBoard(ws);
}

async function cmdMcp(ws: Workspace, argv: string[]): Promise<number> {
  const { v } = args("mcp", argv, { agent: { type: "string" }, "from-host": { type: "string" } }, [0, 0]);
  const agent = str(v.agent);
  if (!agent) throw new UsageError("mcp: --agent <name> is required");
  await serveMcp(ws, agent, str(v["from-host"]));
  return 0;
}

function cmdPage(ws: Workspace, argv: string[]): number {
  const [sub, ...rest] = argv;
  if (sub === "publish") {
    const { v, p } = args("page publish", rest, {
      title: { type: "string" },
      author: { type: "string" },
      asset: { type: "string", multiple: true },
    }, [2, 2]);
    const assets = (v.asset as unknown as string[] | undefined) ?? [];
    const { url } = publishPage(ws, { slug: p[0] as string, file: p[1] as string, title: str(v.title), author: str(v.author), assets });
    console.log(url);
    return 0;
  }
  if (sub === "list") {
    args("page list", rest, {}, [0, 0]);
    const pages = listPages(ws);
    if (!pages.length) {
      console.log("no pages published");
      return 0;
    }
    for (const pg of pages)
      console.log(`${pg.slug.padEnd(28)} ${pg.updatedAt.slice(0, 16)}  ${(pg.author ?? "-").padEnd(10)} ${pg.title}  ${pageUrl(ws, pg.slug)}`);
    return 0;
  }
  if (sub === "remove") {
    const { p } = args("page remove", rest, {}, [1, 1]);
    const removed = removePage(ws, p[0] as string);
    console.log(removed ? `removed ${p[0]}` : `no page named ${p[0]}`);
    return removed ? 0 : 1;
  }
  throw new UsageError("page: usage: factory page publish <slug> <html-file> [--title T] [--author A] [--asset F...] | list | remove <slug>");
}

function cmdMessages(ws: Workspace, argv: string[]) {
  const { v } = args("messages", argv, { n: { type: "string", short: "n" } }, [0, 0]);
  const n = v.n === undefined ? 20 : Number(v.n);
  if (!Number.isInteger(n)) throw new UsageError(`messages: -n: invalid int value: ${pyRepr(String(v.n))}`);
  messages(ws, n);
}

function cmdPrReady(ws: Workspace, argv: string[]): number {
  const { p } = args("pr-ready", argv, {}, [2, 2]);
  const verdict = ready(ws, resolveRepo(ws, p[0] as string), prNumber(p[1] as string));
  for (const l of report(verdict)) console.log(l);
  return verdict.sendable ? 0 : 1;
}

function cmdPrSend(ws: Workspace, argv: string[]) {
  const { p } = args("pr-send", argv, {}, [3, 3]);
  send(ws, resolveRepo(ws, p[0] as string), prNumber(p[1] as string), p[2] as string);
}

function cmdPrOpenForReview(ws: Workspace, argv: string[]) {
  const { p } = args("pr-open-for-review", argv, {}, [1, 1]);
  openForReview(ws, p[0] as string);
}

function cmdPrWaitCoderabbit(ws: Workspace, argv: string[]) {
  const { p } = args("pr-wait-coderabbit", argv, {}, [2, 2]);
  const repo = resolveRepo(ws, p[0] as string);
  const n = prNumber(p[1] as string);
  const b = waitForBotReview(ws, repo, n);
  if (b.declined) console.log(`DECLINED -- ${b.text}`);
  else console.log(`REVIEWED -- ${ws.config.gate.reviewBot || "no review bot is configured"}${ws.config.gate.reviewBot ? ` reviewed ${repo.remote}#${n} at ${b.head}` : ""}`);
}

function cmdPrWait(ws: Workspace, argv: string[]) {
  const { p } = args("pr-wait", argv, {}, [3, 3]);
  waitAndSend(ws, resolveRepo(ws, p[0] as string), prNumber(p[1] as string), p[2] as string);
}

function cmdDeltaRange(ws: Workspace, argv: string[]): number {
  const { p } = args("delta-range", argv, {}, [3, 3]);
  return deltaRange(resolveRepo(ws, p[0] as string), prNumber(p[1] as string), p[2] as string);
}

function cmdPrComment(ws: Workspace, argv: string[]) {
  const { v, p } = args("pr-comment", argv, { "dry-run": { type: "boolean" } }, [5, 5]);
  const [repo, n, agent, bodyFile, replyTo] = p as [string, string, string, string, string];
  comment(ws, resolveRepo(ws, repo), prNumber(n), { agent, bodyFile, replyTo, dryRun: !!v["dry-run"] });
}

function cmdAllowClose(ws: Workspace, argv: string[]) {
  const { v, p } = args("allow-close", argv, { words: { type: "string" } }, [2, 2]);
  const words = str(v.words)?.trim();
  if (!words) throw new UsageError(`allow-close: --words "<${ws.config.human.name}'s words>" is the permission; give them`);
  const repo = resolveRepo(ws, p[0] as string);
  if (!repo.remote) throw new FactoryError(`repo ${pyRepr(repo.key)} has no remote in factory.toml`, 2);
  const rec = recordAllowClose(ws, repo.remote, prNumber(p[1] as string), words);
  console.log(`${rec.repo}#${rec.number} may be closed by the lead (gh pr close ${rec.number} -R ${rec.repo}); ${ws.config.human.name}: ${pyRepr(rec.words)}`);
}

// The upload is a fetch, so this one finishes after main returns; its failure is reported the way
// main's own would be.
function cmdPrMedia(ws: Workspace, argv: string[]) {
  const { v, p } = args("pr-media", argv, { dir: { type: "string" }, "no-visual-change": { type: "boolean" }, "dry-run": { type: "boolean" } }, [2, 2]);
  if (!!v.dir === !!v["no-visual-change"]) throw new UsageError("pr-media: give --dir <media-dir> or --no-visual-change");
  const repo = resolveRepo(ws, p[0] as string);
  media(repo, prNumber(p[1] as string), { dir: str(v.dir), noVisualChange: !!v["no-visual-change"], dryRun: !!v["dry-run"] }).catch((e: unknown) => {
    if (!(e instanceof FactoryError)) throw e;
    console.error(`factory: ${e.message}`);
    process.exitCode = e.code;
  });
}

function cmdDemo(ws: Workspace, argv: string[]): number | void {
  const { v, p } = args("demo", argv, { init: { type: "boolean" }, before: { type: "boolean" }, "base-ref": { type: "string" } }, [1, 3]);
  const [key, spec, base] = p as [string, string | undefined, string | undefined];
  const baseRef = v["base-ref"] as string | undefined;
  if (v.init) {
    if (spec || v.before || baseRef !== undefined) throw new UsageError("demo: --init takes only the key");
    return demoInit(ws, key);
  }
  if (baseRef !== undefined && !v.before) throw new UsageError("demo: --base-ref goes with --before");
  if (!spec) throw new UsageError("demo: which spec? factory demo [--before [--base-ref <branch>]] <KEY> <spec.ts> [base-url], or --init for the template");
  return demo(ws, key, spec, base, undefined, !!v.before, baseRef);
}

// A scheduled run that dies before it starts leaves a line where the round looks, not only in the
// launchd log nobody reads.
function cmdWatch(ws: Workspace, argv: string[]): number {
  const { v, p } = args("watch", argv, { facts: { type: "boolean" } }, [1, 1]);
  const job = p[0] as string;
  const script = scriptWatcher(ws, job);
  if (job !== "queue" && job !== "round" && job !== "reviews" && !script) {
    const own = ws.config.watchers.scripts.map((s) => s.name);
    throw new UsageError(`watch: ${pyRepr(job)} is not a watcher; watchers are queue, reviews, round${own.length ? `, and from [[watchers.scripts]] ${own.join(", ")}` : ""}`);
  }
  if (v.facts && job !== "round") throw new UsageError("watch: --facts is for the round");
  try {
    return script ? runScript(ws, script) : job === "queue" ? runQueue(ws) : job === "reviews" ? runReviews(ws) : runRound(ws, { factsOnly: !!v.facts });
  } catch (e) {
    if (e instanceof FactoryError && !v.facts) failure(ws, `${job} FAILED: ${e.message.split("\n")[0]}`);
    throw e;
  }
}

function cmdSchedule(ws: Workspace, argv: string[]): number | Promise<number> {
  const first = argv[0];
  if (first === "_deliver") {
    return runScheduleDeliverWorker(ws);
  }
  if (first && SCHEDULE_CRUD_VERBS.has(first)) {
    return runScheduleCrud(ws, first, argv.slice(1));
  }
  const { v, p } = args("schedule", argv, { "check-seconds": { type: "string" }, "memory-limit-mb": { type: "string" }, "unanswered-minutes": { type: "string" } }, [1, 1]);
  const verb = p[0] as string;
  if (verb !== "run" && (v["check-seconds"] !== undefined || v["memory-limit-mb"] !== undefined || v["unanswered-minutes"] !== undefined))
    throw new UsageError("schedule: --check-seconds, --memory-limit-mb and --unanswered-minutes are for run");
  if (verb === "run") {
    const num = (k: string, d: number) => {
      const n = v[k] === undefined ? d : Number(v[k]);
      if (!(Number.isInteger(n) && n > 0)) throw new UsageError(`schedule run: --${k}: want a whole number above 0, not ${pyRepr(String(v[k]))}`);
      return n;
    };
    const opts = { checkSeconds: num("check-seconds", 30), memoryLimitMb: num("memory-limit-mb", 512), unansweredMinutes: num("unanswered-minutes", 12) };
    runScheduler(ws, opts).catch((e: unknown) => {
      console.error(`factory: schedule run: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(e instanceof FactoryError ? e.code : 1);
    });
    return 0;
  }
  if (verb === "render") {
    for (const r of render(ws)) console.log(`rendered ${r.path}`);
    return 0;
  }
  if (verb === "install" || verb === "uninstall" || verb === "status") return schedule(ws, verb);
  throw new UsageError(`schedule: ${pyRepr(verb)}; give render, install, uninstall, status, run, list, show, create, edit, enable, disable, delete or run-now`);
}

// The board port check binds, which is asynchronous, so this one finishes after main returns.
function cmdDoctor(ws: Workspace, argv: string[]) {
  args("doctor", argv, {}, [0, 0]);
  doctor(ws, console.log).then((code) => {
    if (code) console.error("factory: something is missing; each MISSING line says how to fix it");
    process.exitCode = code;
  }, (e: unknown) => {
    if (!(e instanceof FactoryError)) throw e;
    console.error(`factory: ${e.message}`);
    process.exitCode = e.code;
  });
}

const COMMANDS: Record<string, (ws: Workspace, argv: string[]) => number | void | Promise<number>> = {
  "up": cmdUp,
  "down": cmdDown,
  "restart-lead": cmdRestartLead,
  "status": cmdStatus,
  "idle-work": cmdIdleWork,
  "sessions": cmdSessions,
  "dispatch": cmdDispatch,
  "stop": cmdStop,
  "model": cmdModel,
  "wake": cmdWake,
  "review": cmdReview,
  "assistant": cmdAssistant,
  "state": cmdState,
  "drop": cmdDrop,
  "say": cmdSay,
  "queue": cmdQueue,
  "handled": cmdHandled,
  "messages": cmdMessages,
  "board": cmdBoard,
  "mcp": cmdMcp,
  "page": cmdPage,
  "pr-ready": cmdPrReady,
  "pr-send": cmdPrSend,
  "pr-wait": cmdPrWait,
  "pr-wait-coderabbit": cmdPrWaitCoderabbit,
  "pr-open-for-review": cmdPrOpenForReview,
  "delta-range": cmdDeltaRange,
  "pr-comment": cmdPrComment,
  "allow-close": cmdAllowClose,
  "pr-media": cmdPrMedia,
  "demo": cmdDemo,
  "stack": cmdStack,
  "ticket": cmdTicket,
  "wiki": cmdWiki,
  "watch": cmdWatch,
  "schedule": cmdSchedule,
  "doctor": cmdDoctor,
};

const HOOK_FNS: Record<HookName, (argv: string[], input: string, workspace?: string) => HookResult> = {
  "guard": guardHook,
  "status": statusHook,
  "no-dialogs": noDialogsHook,
  "no-side-channels": noSideChannelsHook,
  "marked-comments": markedCommentsHook,
  "wake": wakeHook,
  "appendix": appendixHook,
};

// Runs before the workspace is opened: everything a hook needs is on its command line, and a
// guard must answer even when factory.toml does not load. Exit 2 blocks the tool call.
function cmdHook(argv: string[], workspace: string | undefined): number {
  const [name, ...rest] = argv;
  // agy's PreToolUse hook (agy-guard.ts), which agy runs, not a Claude session's settings
  const fn = name === "agy" ? agyHook : HOOK_FNS[name as HookName];
  if (!fn) throw new UsageError(`hook: ${name ? `no hook ${pyRepr(name)}` : "which hook?"}; hooks are ${[...HOOKS, "agy"].join(", ")}`);
  let input = "";
  try {
    input = readFileSync(0, "utf8");
  } catch {
    input = "";
  }
  const r = fn(rest, input, workspace);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.code;
}

export function main(argv: string[]): number | Promise<number> {
  let workspace: string | undefined;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "-h" || a === "--help") {
      console.log(USAGE);
      return 0;
    }
    if (a === "--workspace") {
      workspace = argv[++i];
      if (workspace === undefined) throw new UsageError("--workspace needs a directory");
    } else if (a.startsWith("--workspace=")) workspace = a.slice("--workspace=".length);
    else if (a.startsWith("-")) throw new UsageError(`unknown option ${a}; see factory --help`);
    else break;
  }
  const cmd = argv[i];
  const rest = argv.slice(i + 1);
  if (!cmd) {
    console.error(USAGE);
    return 2;
  }
  if (cmd === "hook") return cmdHook(rest, workspace);
  const fn = COMMANDS[cmd];
  if (!fn) throw new UsageError(`unknown command ${pyRepr(cmd)}; see factory --help`);
  const ws = openWorkspace(resolveWorkspace({ flag: workspace }));
  // Every session and job started from here resolves to the same workspace, and memory is off
  // fleet-wide: the env var beats any settings file.
  process.env.FACTORY_WORKSPACE = ws.dir;
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  return fn(ws, rest) ?? 0;
}

// A reader that stops early, such as `factory messages | head`, closes the pipe under a write. That
// is the reader being done, so it ends the command quietly instead of as an unhandled error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code !== "EPIPE") throw e;
  process.exit(0);
});

const failed = (e: unknown): number => {
  if (!(e instanceof FactoryError)) throw e;
  console.error(`factory: ${e.message}`);
  return e.code;
};
try {
  const r = main(process.argv.slice(2));
  if (typeof r === "number") process.exitCode = r;
  else
    r.then((code) => (process.exitCode = code), (e: unknown) => (process.exitCode = failed(e))).catch((e: unknown) => {
      console.error(e);
      process.exitCode = 1;
    });
} catch (e) {
  process.exitCode = failed(e);
}
