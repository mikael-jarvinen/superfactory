// `factory pr-ready <repo> <n>`: may this PR be sent to the human?
//
// Every question is asked about the PR's CURRENT HEAD SHA, and an absence is a failure, never a
// pass. A field that says nothing looks exactly like a field that says all is well, and this refuses
// to read it that way. The gate check is "at least one of the repo's gate_checks ran, and every
// check-run present is green", because workflows are commonly path-filtered.
//
// Each failure carries a kind, which is what `pr-wait` decides on: `waits` clears with time (a
// check running, a status pending, mergeability not computed), `unreadable` is a read that failed
// and may succeed on a retry, and `fatal` will not change by waiting.
import { existsSync } from "node:fs";
import type { Repo } from "../config.js";
import { allRecs, recPrs } from "../state.js";
import type { Workspace } from "../workspace.js";
import { splitlines } from "../util.js";
import { api, type CheckRun, checkRuns, commitPulls, type CommitStatus, gh, issueComments, json, prCommits, prDiff, prView, type Review, reviewComments, reviews, statuses, Unreadable } from "./github.js";
import { MEDIA_BEGIN } from "./media.js";
import { seconds } from "./send.js";
import { translationsAt } from "./translations.js";

export type FailureKind = "fatal" | "waits" | "unreadable";

export interface Failure {
  text: string;
  kind: FailureKind;
  // The comment that asks a review bot which skipped this head to review it. `pr-wait` posts it once
  // and waits; everything else reads the failure as it is.
  trigger?: string;
  // The trigger that, once asked at this head, makes this failure a wait: the bot was asked and has
  // not answered yet. `pr-wait` times it from the ask.
  asked?: string;
}

export interface Verdict {
  remote: string;
  n: number;
  head: string;
  base: string;
  draft: boolean;
  failures: Failure[];
  remarks: string[];
  // The remark on comment volume, when there is one. Not blocking here; `pr-wait` stops on it.
  prose?: string;
  sendable: boolean;
}

// A ticket in one of these with this PR on its record has not finished with it.
const WORKING = new Set(["building", "fixing", "agent-review", "pr-open"]);

export const DEFAULT_PROSE_REMARK = 30;

// What a missing answer gets right after a push: GitHub starts the jobs and the review bot posts its
// status a little after the head lands, so for this long their absence is waited out, not refused.
export const graceS = () => seconds("FACTORY_GATE_GRACE", 600);

// Seconds since the first check-run or status at the head, the nearest thing to when it was pushed.
function sinceHead(times: (string | null | undefined)[]): number {
  const t = times.filter((x): x is string => !!x).map(Date.parse).filter(Number.isFinite);
  return t.length ? (Date.now() - Math.min(...t)) / 1000 : 0;
}

// The review bots the gate knows by name: the commit status each posts, and how to ask it to
// review. `full` asks for a review from scratch, for a bot whose `trigger` reviews only the commits
// since its last review ("@coderabbitai full review" "Reviews every file in the pull request again
// from scratch", docs.coderabbit.ai/reference/review-commands). pr-wait-coderabbit uses it.
const KNOWN_BOTS: Record<string, { status: string; ask: string; trigger?: string; full?: string }> = {
  coderabbitai: { status: "CodeRabbit", ask: 'run `factory pr-wait`, which asks it once; never post the trigger by hand', trigger: "@coderabbitai review", full: "@coderabbitai full review" },
};
export const reviewBotOf = (login: string): { status: string; ask: string; trigger?: string; full?: string } => KNOWN_BOTS[login] ?? { status: login, ask: `ask ${login} for a review of this head` };

// A green status that reviewed nothing: a skipped draft, a rate limit.
export const NOT_A_REVIEW = /rate limit|skipped|no review|not run/i;
export const RATE_LIMITED = /rate limit/i;
// A draft it did not review: "Review skipped" or "Review paused", as its status or its check-run.
const SKIPPED = /skipped|paused/i;
// Its check-run's title when it reviewed, or found the diff already reviewed.
export const REVIEWED_RUN = /^(finished|review completed)$/i;
// Heads it declines for good. Too many files is never reviewed. An incremental review is skipped
// when a rebase dropped the commits it reviewed, and it "does not re-review already reviewed
// commits", so that one lets the PR go only if it reviewed the PR at some point.
export const TOO_MANY_FILES = /files exceed the limit/i;
export const INCREMENTAL_SKIPPED = /incremental review skipped/i;
export const declinedRemark = (bot: string, short: string, said: string) =>
  `${bot} declined ${short}: "${said}"; ${TOO_MANY_FILES.test(said) ? "it will never review this PR" : "it reviewed this PR before and does not re-review"}, sent without its review`;

export function ready(ws: Workspace, repo: Repo, n: number): Verdict {
  const pr = prView(repo, n);
  if (!pr) throw new Unreadable(`pr-ready: cannot read PR #${n} from ${repo.remote}, or it returned no head sha`);
  const sha = pr.headRefOid;
  const base = pr.baseRefName;
  const failures: Failure[] = [];
  const remarks: string[] = [];
  const fail = (text: string, kind: FailureKind = "fatal") => failures.push({ text, kind });

  if (pr.state !== "OPEN") fail(`state is ${pr.state}, not OPEN`);
  // A draft is no failure: every PR stays one until its item reaches undrafting(ws).
  if (base !== repo.base) fail(`base branch is ${base}, expected ${repo.base}`);

  let unstable = false;
  const ms = `${pr.mergeable}/${pr.mergeStateStatus}`;
  if (ms === "MERGEABLE/CLEAN") {
    // nothing to say
  } else if (ms === "MERGEABLE/UNSTABLE") {
    // Deferred: GitHub says UNSTABLE for any failing check, including one the workflow allows to
    // fail. Whether that blocks depends on what the check-runs turn out to be, read below.
    unstable = true;
  } else if (ms === "MERGEABLE/BEHIND") {
    // Branch protection wants the branch up to date. The compare below says how far behind, as a remark.
  } else if (ms === "MERGEABLE/BLOCKED") {
    remarks.push("mergeStateStatus BLOCKED -- branch protection wants a human approval; that is the human's and the colleagues' step, not a gate failure");
  } else if (ms === "MERGEABLE/UNKNOWN" || pr.mergeable === "UNKNOWN") {
    fail(`mergeability not computed yet (${ms}) -- ask again`, "waits");
  } else if (pr.mergeable === "CONFLICTING") {
    fail(`CONFLICTING with ${base} -- rebase`);
  } else {
    fail(`mergeable=${pr.mergeable} mergeStateStatus=${pr.mergeStateStatus}`);
  }

  const cmp = api<{ behind_by?: number; merge_base_commit?: { sha?: string } }>(`repos/${repo.remote}/compare/${base}...${sha}`);
  if (typeof cmp?.behind_by !== "number") fail(`COULD NOT READ how far ${sha} is behind ${base} -- not the same thing as up to date`, "unreadable");
  // Behind is a remark, not a failure: on a busy base the branch falls behind while its own checks
  // run, and the human rebases before merging. A conflict still fails, through mergeable above.
  else if (cmp.behind_by !== 0) remarks.push(`${cmp.behind_by} commits behind ${base} -- rebase before merging`);

  const botLogin = ws.config.gate.reviewBot;
  const bot = botLogin ? reviewBotOf(botLogin) : null;
  const isBotRun = (c: CheckRun) => !!bot && (c.app?.slug === botLogin || c.name.toLowerCase() === bot.status.toLowerCase());
  const rateLimitedRun = (c: CheckRun) => isBotRun(c) && c.status === "completed" && RATE_LIMITED.test(c.output?.title ?? "");

  // CHECK-RUNS AT THIS SHA. Absence is the failure this whole gate exists for.
  const runs = checkRuns(repo, sha);
  let realCheckProblem = false;
  if (runs === undefined) {
    fail(`COULD NOT READ check-runs at ${sha} -- not the same thing as there being none`, "unreadable");
    realCheckProblem = true;
  } else if (runs.length === 0) {
    // Right after a push GitHub may not have created them yet, so time can clear this one.
    fail(`NO check-runs at all at ${sha} -- this is the failure that looks like a pass`, "waits");
    realCheckProblem = true;
  } else {
    for (const c of runs) {
      if (c.status !== "completed") {
        fail(`check '${c.name}' is ${c.status}, not completed`, "waits");
        realCheckProblem = true;
        continue;
      }
      const concl = c.conclusion ?? "-";
      if (concl === "success") continue;
      // Its neutral run says only that it reviewed nothing; the review bot check below speaks for it.
      if (rateLimitedRun(c)) continue;
      if (concl === "skipped") {
        remarks.push(`check '${c.name}' was skipped (path filter or condition) -- not a pass, not a fail`);
      } else if (superseded(c, runs)) {
        remarks.push(`check '${c.name}' concluded ${concl} at ${c.started_at} -- superseded by a later success at the same sha`);
      } else if (allowedFailure(repo, c)) {
        remarks.push(`check '${c.name}' concluded ${concl} but its workflow run concluded success -- the job is continue-on-error, ` +
          "so the repo does not gate on it. Read the failure, do not ignore it; it just is not a blocker.");
      } else if (/deep review/i.test(c.name)) {
        // Failing deep reviews are ignored. Aikido's Deep Review often concludes
        // neutral/"could not complete" for infra reasons; it is not a gate. The repo's own code scan
        // (a separate check) is what gates, and gateChecks below still requires a real job to have run.
        remarks.push(`check '${c.name}' concluded ${concl} -- deep reviews are not a blocker by configuration; the gating scan is a separate check`);
      } else {
        fail(`check '${c.name}' concluded ${concl}`);
        realCheckProblem = true;
      }
    }
    // At least one of the repo's own gate jobs must have RUN. A security scanner alone tests
    // nothing of ours.
    // Right after a push only some jobs may have started, so their absence waits a while first.
    const want = repo.gateChecks;
    if (want.length && !runs.some((c) => want.includes(c.name))) {
      const age = Math.round(sinceHead(runs.map((c) => c.started_at)));
      if (age < graceS()) fail(`none of the repo's gate jobs has started at ${sha} yet (${want.join(",")}), ${age}s after its first check -- waiting up to ${graceS()}s`, "waits");
      else fail(`none of the repo's gate jobs ran at ${sha} (${want.join(",")}) -- the gate is missing, not green`);
    }
  }
  // The deferred UNSTABLE verdict. If every failing check was superseded or allowed to fail,
  // UNSTABLE is GitHub restating that; refusing on it would refuse a PR the repo does not gate.
  if (unstable) {
    if (realCheckProblem) fail("mergeStateStatus UNSTABLE -- a check is still running or failing", "waits");
    else remarks.push("mergeStateStatus UNSTABLE -- from a check the repo does not gate on; see the check remarks above");
  }

  // COMMIT STATUSES: a separate API. Reported, not interpreted, except a green that read nothing.
  // The required review bot's own status is read below, as the question whether it reviewed.
  const isBot = (s: CommitStatus) => !!bot && s.context.toLowerCase() === bot.status.toLowerCase();
  const sts = statuses(repo, sha);
  if (sts === undefined) {
    fail("COULD NOT READ commit statuses -- not the same thing as there being none", "unreadable");
  } else {
    for (const s of sts) {
      if (isBot(s)) continue;
      const desc = s.description ?? "-";
      if (s.state === "success") {
        // A review bot that skips drafts reports the skip as a success. Every PR is a draft until its
        // item reaches undrafting(ws) in state.ts, so its review has to be asked for by hand.
        if (/skipped/i.test(desc) && /draft/i.test(desc)) {
          const why = bot?.trigger ? `\`factory pr-wait\` asks only the review_bot, ${botLogin}`
            : botLogin ? `\`factory pr-wait\` asks no bot, as it knows no trigger for the review_bot, ${botLogin}`
            : "no [gate] review_bot is set, so `factory pr-wait` asks no bot";
          const ask = `ask it for a review by hand; ${why}`;
          remarks.push(`status '${s.context}' is green only because it skipped a draft and reviewed nothing -- ${ask}`);
        } else if (/rate limit|skipped|no review|not run/i.test(desc)) remarks.push(`status '${s.context}' is GREEN but says: ${desc} -- a pass that read nothing`);
      } else {
        fail(`status '${s.context}' is ${s.state} -- ${desc}`, s.state === "pending" ? "waits" : "fatal");
      }
    }
  }

  // THE REVIEW BOT AT THIS HEAD. The bot reviews a PR before it reaches the human, unless it is
  // rate limited, reviewed an earlier head of the PR, or declined this head for good (below). Every PR is a draft until its item
  // reaches undrafting(ws) in state.ts (colleague-review, or your-review with [gate]
  // colleague_review = false), and the bot skips drafts, so it reviews only when asked; a green
  // status from it is no evidence until it says it reviewed this sha.
  if (botLogin && bot && sts !== undefined) {
    const short = sha.slice(0, 7);
    const st = sts.find(isBot);
    const desc = st?.description ?? "-";
    const ask = bot.trigger ? bot.ask : `${bot.ask}, then run this again`;
    const latestRun = (runs ?? []).filter(isBotRun).sort((a, b) => (a.started_at ?? "").localeCompare(b.started_at ?? "")).at(-1);
    // With no status of its own, its finished check-run is its review: after a rebase that carries
    // over a diff it already reviewed, it says "Already reviewed the last commit" and posts no
    // review object.
    const reviewedRun = !st && latestRun?.status === "completed" && latestRun.conclusion === "success" &&
      REVIEWED_RUN.test(latestRun.output?.title ?? "");
    if (st?.state === "pending") fail(`${bot.status} is reviewing ${short} (${desc})`, "waits");
    else if (!reviewedRun && !(st?.state === "success" && !NOT_A_REVIEW.test(desc))) {
      const rs = reviews(repo, n);
      if (rs === undefined) fail(`COULD NOT READ the reviews of #${n} -- cannot say whether ${bot.status} reviewed ${short}`, "unreadable");
      // A review counts only with a body. Each of its replies inside a review thread is a review
      // object of its own, empty, at the head of the moment, so two replies at the head would pass
      // for a review that had been rate limited.
      else if (!rs.some((r) => (r.user?.login ?? "").replace(/\[bot\]$/, "") === botLogin && r.commit_id === sha && !!r.body?.trim())) {
        // Work goes on without the bot when its limits are hit: its latest word at this head,
        // status or check-run, saying it is rate limited lets the PR go without its review, said
        // every time.
        const age = Math.round(sinceHead([...(runs ?? []).map((c) => c.started_at), ...sts.map((x) => x.created_at)]));
        const runTitle = latestRun?.status === "completed" ? (latestRun.output?.title ?? "") : "";
        const said = st ? desc : runTitle;
        const skipped = st ? (SKIPPED.test(desc) ? `its status here says "${desc}"` : "") : SKIPPED.test(runTitle) ? `its check here says "${runTitle}"` : "";
        // Its check-run still running is it reviewing, however long since the ask: it can still be
        // in progress when the grace from the ask runs out. pr-wait's own limit bounds the wait.
        if (latestRun && latestRun.status !== "completed") {
          fail(`${bot.status} is reviewing ${short} (its check here is ${latestRun.status}${latestRun.output?.title ? `: ${latestRun.output.title}` : ""})`, "waits");
        } else {
          // Its review of the PR's first version is enough: at CodeRabbit's account limit of one
          // review an hour, every fix round would queue behind it, so later versions go without it.
          // Its unresolved threads still block, below. The rate-limit waiver needs no history, so
          // it goes first: a history read that fails does not hold back a PR the waiver lets go.
          const limited = (st && RATE_LIMITED.test(desc)) || (latestRun && rateLimitedRun(latestRun));
          const earlier: Earlier = limited ? {} : earlierReview(repo, n, botLogin, sha, rs, isBotRun);
          const prior = !limited && !earlier.unreadable && !earlier.sha && INCREMENTAL_SKIPPED.test(said) ? reviewedPr(repo, n, botLogin, rs) : false;
          if (limited) remarks.push(`${bot.status} is rate limited and has not reviewed ${short}; sent without its review`);
          else if (earlier.unreadable) fail(`COULD NOT READ ${earlier.unreadable} -- cannot say whether ${bot.status} reviewed an earlier head of #${n}`, "unreadable");
          else if (earlier.sha) remarks.push(`${bot.status} reviewed an earlier head, ${earlier.sha.slice(0, 7)}, not ${short}; later versions go without its review`);
          else if (TOO_MANY_FILES.test(said)) remarks.push(declinedRemark(bot.status, short, said));
          else if (prior === undefined) fail(`COULD NOT READ the comments of #${n} -- cannot say whether ${bot.status} ever reviewed it`, "unreadable");
          else if (prior) remarks.push(declinedRemark(bot.status, short, said));
          else if (skipped) failures.push({ text: `${bot.status} has not reviewed ${short}: ${skipped} -- ${ask}`, kind: "fatal", trigger: bot.trigger });
          else if (!st && age < graceS()) fail(`${bot.status} has posted nothing at ${short} yet, ${age}s after its first check -- waiting up to ${graceS()}s`, "waits");
          else if (st) fail(`${bot.status} has not reviewed ${short}: its status here says "${desc}" -- ${ask}`);
          else failures.push({ text: `${bot.status} has not reviewed ${short}: it has posted nothing at this head -- ${ask}`, kind: "fatal", asked: bot.trigger });
        }
      }
    }
  }

  // Unresolved review threads. Fails closed: an API error is not "none".
  const threads = reviewThreads(repo, n);
  if (threads === undefined) {
    fail("COULD NOT READ review threads -- not the same thing as there being none", "unreadable");
  } else {
    if (threads.more) fail("more than 100 review threads; this gate only read the first page");
    if (threads.unresolved.length) fail(`unresolved review threads: ${threads.unresolved.join(", ")}`);
  }

  // THE STATE STORE. If a ticket still has this PR in a working state, the lead has not finished.
  if (!existsSync(ws.stateDir)) {
    fail(`COULD NOT READ the state store at ${ws.stateDir} -- cannot say nothing is outstanding`);
  } else {
    try {
      for (const r of allRecs(ws))
        if (r.state && WORKING.has(r.state) && recPrs(r).some((p) => p.repo === repo.remote && p.number === n))
          fail(`state store says work is still open against #${n} -- ${r.ticket} is ${r.state} (agent ${r.agent ?? "none"})`);
    } catch {
      fail("COULD NOT PARSE the state store -- cannot say nothing is outstanding");
    }
  }

  // PROSE VOLUME. Measured, not blocking.
  let prose: string | undefined;
  const diff = prDiff(repo, n, base, sha);
  if (diff.local) remarks.push(`diff read from ${repo.path}: GitHub refuses it as over 20000 lines`);
  if (diff.status !== 0) {
    prose = "could not read the diff to measure prose -- check comment volume by hand";
  } else {
    const { prose: p, code: c } = proseLines(diff.stdout);
    const volume = ws.config.gate.proseRemark ?? DEFAULT_PROSE_REMARK;
    // Two triggers. The crossover alone cannot see a PR that is comment-heavy and large, where
    // prose never exceeds code; the volume trigger catches that one. The crossover floor is two
    // thirds of the volume trigger, which is 20 at the default of 30.
    if (p >= Math.ceil((volume * 2) / 3) && p > c) prose = `${p} added prose/comment lines against ${c} of code -- check the comment volume`;
    else if (p >= volume) prose = `${p} added prose/comment lines (against ${c} of code), at or over [gate] prose_remark = ${volume}`;
  }
  if (prose) remarks.push(prose);

  // TRANSLATIONS. Every text the PR adds or starts using has a text in every language at the head.
  const t = translationsAt(repo, sha, cmp?.merge_base_commit?.sha ?? base, diff.status === 0 ? diff.stdout : undefined);
  for (const f of t.failures) fail(f);
  for (const u of t.unreadable) fail(u, "unreadable");
  if (t.remark) remarks.push(t.remark);

  // MEDIA. A PR that changes what the app shows carries screenshots; one that does not says so.
  if (!(pr.body ?? "").includes(MEDIA_BEGIN))
    remarks.push("no demo section in the PR body: `factory pr-media` adds screenshots, or --no-visual-change writes the sentence");

  return { remote: repo.remote, n, head: sha, base, draft: pr.isDraft, failures, remarks, prose, sendable: failures.length === 0 };
}

// The latest earlier head of PR #n that the review bot reviewed: a review with a body, an inline
// comment of its own (not a reply), or, at a commit of the PR's, its own check-run saying it
// finished, on any sha but the head. Read in that order, so a PR it reviewed costs no reads beyond
// the reviews already in hand. Reviews and comments are this PR's own. A check-run belongs to a
// commit, so it counts only when GitHub tied it to this PR, and at a commit no other PR has: a
// stacked PR carries its lower PR's commits and the reviews the bot did there. The commit's PRs
// alone do not say whose review it was: GitHub lists only the open and merged ones, so a closed
// PR's review on a commit another PR now carries would read as that one's. A status names no PR, so
// at an earlier commit it counts for nothing.
interface Earlier {
  sha?: string;
  unreadable?: string;
}

function earlierReview(repo: Repo, n: number, botLogin: string, head: string, rs: Review[], isBotRun: (c: CheckRun) => boolean): Earlier {
  const mine = (login: string | undefined) => (login ?? "").replace(/\[bot\]$/, "") === botLogin;
  const review = rs.filter((r) => mine(r.user?.login) && !!r.body?.trim() && !!r.commit_id && r.commit_id !== head).at(-1);
  if (review?.commit_id) return { sha: review.commit_id };
  const comments = reviewComments(repo, n);
  if (comments === undefined) return { unreadable: `the review comments of #${n}` };
  const comment = comments.filter((c) => mine(c.user?.login) && !c.in_reply_to_id && !!c.original_commit_id && c.original_commit_id !== head).at(-1);
  if (comment?.original_commit_id) return { sha: comment.original_commit_id };
  const commits = prCommits(repo, n);
  if (commits === undefined) return { unreadable: `the commits of #${n}` };
  for (const { sha } of [...commits].reverse()) {
    if (sha === head) continue;
    const short = sha.slice(0, 7);
    const runs = checkRuns(repo, sha);
    if (runs === undefined) return { unreadable: `the check-runs at ${short}` };
    const reviewed = runs.some((c) => isBotRun(c) && c.status === "completed" && c.conclusion === "success" &&
      REVIEWED_RUN.test(c.output?.title ?? "") && (c.pull_requests ?? []).some((p) => p.number === n));
    if (!reviewed) continue;
    const prs = commitPulls(repo, sha);
    if (prs === undefined) return { unreadable: `the PRs of commit ${short}` };
    if (prs.length && prs.every((p) => p.number === n)) return { sha };
  }
  return {};
}

// Whether the review bot ever reviewed PR #n, on any head, by author: a review with a body, an
// inline comment, or its walkthrough, which it writes into its summary comment only by reviewing.
// undefined when a read fails.
export function reviewedPr(repo: Repo, n: number, botLogin: string, rs: Review[]): boolean | undefined {
  const mine = (login: string | undefined) => (login ?? "").replace(/\[bot\]$/, "") === botLogin;
  if (rs.some((r) => mine(r.user?.login) && !!r.body?.trim())) return true;
  const inline = reviewComments(repo, n);
  if (inline === undefined) return undefined;
  if (inline.some((c) => mine(c.user?.login))) return true;
  const talk = issueComments(repo, n);
  if (talk === undefined) return undefined;
  return talk.some((c) => mine(c.user?.login) && (c.body ?? "").includes("<!-- walkthrough_start -->"));
}

function superseded(c: CheckRun, runs: CheckRun[]): boolean {
  return runs.some((o) => o.name === c.name && o.conclusion === "success" && (o.started_at ?? "") > (c.started_at ?? ""));
}

// A job the workflow marks continue-on-error fails while its run still concludes success. That is
// the repo saying out loud that the job does not gate. The signal is the disagreement: check-run
// failed, parent workflow run succeeded.
function allowedFailure(repo: Repo, c: CheckRun): boolean {
  const m = /\/actions\/runs\/(\d+)/.exec(c.details_url ?? "");
  if (!m) return false;
  return api<{ conclusion?: string }>(`repos/${repo.remote}/actions/runs/${m[1]}`)?.conclusion === "success";
}

interface Threads {
  more: boolean;
  unresolved: string[];
}

export function reviewThreads(repo: Repo, n: number): Threads | undefined {
  const [owner, name] = repo.remote.split("/");
  const query = `{repository(owner:"${owner}",name:"${name}"){pullRequest(number:${n}){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved path line}}}}}`;
  type Node = { isResolved: boolean; path: string; line: number | null };
  const d = json<{ data?: { repository?: { pullRequest?: { reviewThreads?: { pageInfo: { hasNextPage: boolean }; nodes: Node[] } } } } }>(
    gh("api", "graphql", "-f", `query=${query}`),
  );
  const t = d?.data?.repository?.pullRequest?.reviewThreads;
  if (!t || !Array.isArray(t.nodes)) return undefined;
  return { more: !!t.pageInfo?.hasNextPage, unresolved: t.nodes.filter((x) => !x.isResolved).map((x) => `${x.path}:${x.line ?? "?"}`) };
}

// Added lines of a unified diff, split into prose (comments, and anything in a .md file) and code.
// A block comment's continuation lines carry no marker, so the block is tracked: counting only its
// opening line undercounts exactly the shape that gets a PR rejected, the essay. `{/*` is JSX.
export function proseLines(diff: string): { prose: number; code: number } {
  let prose = 0;
  let code = 0;
  let md = false;
  let inBlock = false;
  for (const raw of splitlines(diff)) {
    if (raw.startsWith("+++ ")) {
      md = raw.endsWith(".md");
      inBlock = false;
      continue;
    }
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    const line = raw.slice(1);
    if (/^\s*$/.test(line)) continue;
    let isProse = false;
    if (md) isProse = true;
    else if (inBlock) {
      isProse = true;
      if (line.includes("*/")) inBlock = false;
    } else if (/^\s*(\/\*|\/\/|#|\*|\{\/\*)/.test(line)) {
      isProse = true;
      if (/^\s*(\/\*|\{\/\*)/.test(line) && !line.includes("*/")) inBlock = true;
    }
    if (isProse) prose++;
    else code++;
  }
  return { prose, code };
}

export function report(v: Verdict): string[] {
  const lines = [`PR ${v.remote}#${v.n}  head ${v.head}  base ${v.base}`];
  if (v.remarks.length) {
    lines.push("REMARKS (not blocking):");
    for (const r of v.remarks) lines.push(`  - ${r}`);
  }
  if (v.sendable) {
    lines.push("SENDABLE -- every check green at this head, no unresolved threads, nothing outstanding.");
  } else {
    lines.push("NOT SENDABLE:");
    v.failures.forEach((f, i) => lines.push(`  ${i + 1}. ${f.text}`));
  }
  return lines;
}
