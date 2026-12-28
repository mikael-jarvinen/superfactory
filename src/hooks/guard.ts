// PreToolUse hook for Claude Code's Bash tool, run as `factory hook guard --role R --policy P`.
//
// Reads {"tool_input":{"command": "..."}} on stdin. Exit 0 lets the call through, exit 2 blocks it
// and feeds the reason back to the model. Any trouble blocks (fail closed), including a missing
// --role or --policy: the rendered settings name both, and a guard that guessed its role is the
// one that once told a lead it was a builder.
//
// readonly: DEFAULT DENY. The command is tokenised with shell quoting rules, split into simple
// commands, and every simple command must match a known read-only shape. Writes are allowed only
// under /tmp and the --write-dir directories.
//
// protect (sessions in bypass permissions, where deny rules do not apply): default allow, but no
// push to a protected branch by any spelling, no force push without a lease, no wholesale pushes,
// no branch deletes on origin, no merging through gh, no closing through gh except by the lead on a
// product PR the human named (the --allow-close list), no undrafting through gh except by the lead on
// a PR of the --org, no checkout of a protected branch. The --own-repo repos have main as their only branch and no PRs: a push to main is allowed
// when it names one of them by URL, and so is renaming a branch of one to main. Deleting a branch
// through the API is allowed outside the --org, and for the lead in an --own-repo when GitHub says
// the branch is merged into the default branch. A ruleset is written by the lead alone, as a new one
// on an --own-repo (checkRuleset). The settings of every repo but an --own-repo are the human's, and
// so are any repo's visibility, transfer, archiving and deletion (checkRepoSettings).
//
// Why a parser and not regexes: a blocklist cannot enumerate a shell (`command git commit`, a
// newline before the command, `git -c x=y push origin main`, `git push origin CL-1:main`,
// `--mirror`, `find -delete`, `python3 -c "open(...,'w')"`). An allowlist of shapes can be read and
// audited; test/guard.test.ts is the contract.
//
// Its limit: the guard checks the commands it can parse, through exec wrappers (env, nice, timeout,
// find -exec, ssh <host> ...) and a shell reading its script from a heredoc or a here-string. Code it
// cannot read is outside it: python/node/perl/ruby -c or -e, an editor's command (vi -c '!...'),
// make, npm scripts, a script file. It stops habits and mistakes, not a session set on getting
// around it.
//
// A command word is read by its shape, an allowlist (commandWord): a bare name, an absolute or ~/
// path, or a relative path with no `..`. Any other word (a glob, a brace, ~+, a variable) is
// refused. The program is then named by the file that runs: PATH, then realpath, then basename.
//
// The argv rule fails closed on programs the guard does not read: any later argument that names gh,
// git, ssh, a shell or busybox (ionice gh ..., strace -o x bash -c ...), any option value that does
// (--pre=gh), and any argument holding a line that starts with one (watch 'gh ...', vi -c '!gh ...')
// is checked as a command. Skipped: the arguments of a program that never runs another (DATA_ONLY:
// echo, grep, ls, which, cat, ...; rg without --pre; command -v), and docker run's image word. A git
// -c setting git runs as a command (core.pager, core.sshCommand, *.textconv, ...) is checked too.
// The trigger is any argument whose program, past wrappers (env, nice, timeout, watch, xargs, sudo,
// ...), commandWord names as one the guard reads specially. A string argument run as a shell line
// (tmux new-session/new-window/split-window/run-shell/..., su/runuser -c) is parsed in full like
// bash -c, and a failed parse refuses. Any other string argument holding shell syntax is read for its
// commands that reach gh, git, ssh or a shell (foo 'true; gh pr merge ...'): prose that only looks
// like one (a gh word that is no gh command, a cut that does not parse) is left as text.
//
// Scheduled commands: the lines piped, heredoc'd or here-stringed into `crontab` or `crontab -` (each
// line's command after its five time fields or @word, up to an unescaped %), `at` and `batch` are
// checked as commands. Text the guard cannot see is outside it, like a script file: `crontab <file>`,
// `at -f <file>`, and a pipe from anything but echo or printf (cat cron.txt | crontab -).
import { accessSync, constants as fsConstants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { parseArgs } from "node:util";
import { allowClosePath, closable } from "../allow-close.js";
import { MARKER } from "../gate/comment.js";
import type { HookResult } from "../settings.js";
import { chars, run } from "../util.js";
import { type ReviewState, undrafting } from "../state.js";
import { openWorkspace, resolveWorkspace, type Workspace } from "../workspace.js";

export const POLICIES = ["readonly", "protect"] as const;
export type Policy = (typeof POLICIES)[number];

export interface GuardContext {
  role: string;
  // the system bin dirs, for tests only: a fixture's links stand for a box's (never set from argv)
  binDirs?: readonly string[];
  // set by checkCommand when the command line names HOME other than as $HOME or ${HOME}: then a
  // $HOME/... command word may hold anything
  homeAssigned?: boolean;
  // set by checkCommand when the line changes directory, so a relative path cannot be resolved
  // (cd, pushd, popd, env -C or --chdir, find -execdir or -okdir)
  cwdChanged?: boolean;
  // set by verdict: the whole command line, for a rule that allows one exact command (checkRuleset)
  line?: string;
  policy: Policy;
  writeDirs: string[];
  org?: string;
  ownRepos: string[];
  // [github] lead_merges: product repos where the lead, and only the lead, may `gh pr merge` a PR at a
  // head it names with --match-head-commit. Which PRs it merges is its own call, not the guard's.
  leadMerges?: string[];
  // Whether a branch of owner/repo is merged into the default branch. Tests stub it; the hook asks GitHub.
  isMerged?: (repo: string, branch: string) => boolean;
  // owner/repo's default branch, or null when it cannot be read. Tests stub it; the hook asks GitHub.
  defaultBranch?: (repo: string) => string | null;
  // tests only: a PR's head repo and branch, in place of GitHub's
  prHead?: (repo: string, n: string) => [string, string] | null;
  // state/allow-close.jsonl: the product PRs the human has named for the lead to close. Without it the
  // lead's guard finds the file through its workspace, so a lead launched before the flag existed
  // needs no restart.
  allowClose?: string;
  // The workspace `factory --workspace` named, if any.
  workspace?: string;
  // Where the workspace's PRs leave draft, undrafting(ws). Tests stub it; the hook reads the workspace.
  undrafting?: ReviewState | null;
}

export const PROTECTED = new Set(["main", "master", "staging", "production", "dev"]);
// Platform paths, not anyone's: macOS first, as the design says.
export const TMP_ROOTS = ["/tmp", "/private/tmp"];
const TRUSTED_BIN_DIRS = new Set(["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin", "/opt/homebrew/opt/coreutils/libexec/gnubin"]);

// Where a directory resolves on this box, the one the command runs on: /usr/bin/../bin,
// /usr/bin/X11 (a link to .) and /proc/self/root/usr/bin are all /usr/bin. One that does not exist
// runs nothing, so its normal form is kept. ~ is the home directory; a relative one is from cwd.
function resolveDir(dir: string): string {
  const abs = unresolved(dir === "~" || dir.startsWith("~/") ? homedir() + dir.slice(1) : dir);
  try {
    return realpathSync.native(abs);
  } catch {
    return posix.normalize(abs);
  }
}
// A path from cwd with its `..` left in: the kernel takes link/.. as the link target's parent,
// where posix.resolve (and realpathSync, which calls it) drops both (link/../tool).
function unresolved(p: string): string {
  return p.startsWith("/") ? p : `${process.cwd()}/${p}`;
}
const trustedReal = new Map<readonly string[] | Set<string>, Set<string>>();
function trustedDir(dir: string, dirs: readonly string[] | Set<string> = TRUSTED_BIN_DIRS): boolean {
  let real = trustedReal.get(dirs);
  if (!real) trustedReal.set(dirs, (real = new Set([...dirs].map(resolveDir))));
  return real.has(resolveDir(dir));
}

class Refused extends Error {}

const refuse = (reason: string): never => {
  throw new Refused(reason);
};

// ---------------------------------------------------------------- tokenising

interface Tok {
  t: string;
  op: boolean;
  // the command substitutions inside a double-quoted word, "$(...)", each a command line of its own
  subs?: string[];
  // whether a backtick in it runs, unquoted or in double quotes; in single quotes it is a letter
  tick?: boolean;
}

const PUNCT = ";&|<>()";
const SPACE = " \t\r\n";

// Python's shlex in posix mode with whitespace_split and punctuation_chars ";&|<>()", which is what
// this guard was written against. A token made of punctuation is marked op, so a quoted "|" or ";"
// stays a word.
export function tokenize(cmd: string): Tok[] {
  // a newline ends a command as ";" does, and ends a comment: it is kept until a token reads it
  const text = cmd.replace(/\r/g, "\n");
  const out: Tok[] = [];
  const back: string[] = [];
  let pos = 0;
  const next = () => back.pop() ?? text[pos++] ?? "";
  // the body of a $( ... ) up to its closing parenthesis, with the quoting inside it kept
  const sub = (): string => {
    let depth = 1;
    let q = "";
    let body = "";
    // whether the next character starts a word: after an unquoted, unescaped blank or operator. An
    // escaped one never ends a word, so `\ #` is no comment
    let wordStart = true;
    for (;;) {
      const c = next();
      if (c === "") refuse("cannot parse quoting (No closing parenthesis)");
      if (c === "\\" && q !== "'") {
        const e = next();
        body += c + e;
        // a backslash-newline is removed by bash, so it leaves wordStart as it was
        if (e !== "\n") wordStart = false;
        continue;
      }
      // a # at the start of a word comments out the rest of its line, a ) in it included: bash
      // reads on to the next line for the substitution's end
      if (!q && c === "#" && wordStart) {
        let d = next();
        while (d !== "" && d !== "\n") d = next();
        if (d) back.push(d);
        continue;
      }
      if (q) {
        if (c === q) q = "";
      } else if (c === "'" || c === '"') q = c;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return body;
      body += c;
      wordStart = !q && /[\s;&|()<>]/.test(c);
    }
  };
  for (;;) {
    let tok = "";
    let quoted = false;
    let op = false;
    let state = " ";
    let esc = "a";
    let escaped = -1;
    // where the current double-quoted span began: only a `$` inside it opens a "$(...)", so the `$`
    // of '$'"(USD" is a letter
    let dq = -1;
    const subs: string[] = [];
    let tick = false;
    // tok's length just after an unquoted, unescaped $: a ' there opens a $'...'
    let bareDollar = -1;
    for (;;) {
      const c = next();
      if (c === "`" && (state === " " || state === "a" || state === '"')) tick = true;
      if (state === " ") {
        if (c === "") break;
        if (c === "\n") {
          [tok, state, op] = [";", "c", true];
          continue;
        }
        // an unquoted # at the start of a word starts a comment, to the end of the line (bash's
        // interactive_comments, on in a non-interactive shell); a # inside a word is a letter
        if (c === "#") {
          let d = next();
          while (d !== "" && d !== "\n") d = next();
          if (d) back.push(d);
          continue;
        }
        if (SPACE.includes(c)) {
          if (tok || quoted) break;
          continue;
        }
        // a backslash-newline between words leaves it between words, so a # after it still opens a
        // comment; any other escaped character starts a word
        if (c === "\\") [esc, state] = [" ", "\\"];
        else if (PUNCT.includes(c)) [tok, state, op] = [c, "c", true];
        else if (c === "'" || c === '"') [state, dq] = [c, tok.length];
        else [tok, state, bareDollar] = [c, "a", c === "$" ? 1 : -1];
        continue;
      }
      if (state === "'" || state === '"') {
        quoted = true;
        if (c === "") refuse("cannot parse quoting (No closing quotation)");
        if (c === state) state = "a";
        else if (c === "\\" && state === '"') [esc, state] = [state, "\\"];
        else if (c === "(" && state === '"' && tok.endsWith("$") && tok.length > dq && escaped !== tok.length) {
          const body = sub();
          tok += `(${body})`;
          subs.push(body);
        } else tok += c;
        continue;
      }
      if (state === "\\") {
        if (c === "") refuse("cannot parse quoting (No escaped character)");
        // a backslash-newline outside single quotes joins the lines
        if (c === "\n") {
          state = esc;
          continue;
        }
        // inside double quotes only the quote and the backslash itself are escaped
        if (esc === '"' && c !== "\\" && c !== esc) tok += "\\";
        tok += c;
        if (esc === '"') escaped = tok.length;
        state = esc === " " ? "a" : esc;
        continue;
      }
      if (c === "") break;
      if (SPACE.includes(c)) {
        state = " ";
        if (c === "\n") back.push(c);
        if (tok || quoted) break;
        continue;
      }
      if (state === "c") {
        if (PUNCT.includes(c)) {
          tok += c;
          continue;
        }
        back.push(c);
        break;
      }
      if (c === "'" && bareDollar === tok.length) {
        tok = tok.slice(0, -1) + ansiC(next, (x) => back.push(x));
        quoted = true;
      } else if (c === "'" || c === '"') {
        // a quote ends the $'s adjacency even when its span adds nothing: bash keeps the $ of
        // $""'x'
        [state, dq, bareDollar] = [c, tok.length, -1];
      } else if (c === "\\") [esc, state] = ["a", "\\"];
      else if (!PUNCT.includes(c)) {
        tok += c;
        if (c === "$") bareDollar = tok.length;
      }
      else {
        back.push(c);
        state = " ";
        if (tok || quoted) break;
      }
    }
    if (!tok && !quoted) return out;
    out.push({ t: tok, op, ...(subs.length ? { subs } : {}), ...(tick ? { tick } : {}) });
  }
}

// The body of a $'...' after its opening quote, decoded as bash does, so a comment body written
// $'> Written by agent.\n\n...' reads as what gh is given. \c, which bash reads as a
// control character, and an unclosed quote are refused.
const ANSI_C: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
function ansiC(next: () => string, back: (c: string) => void): string {
  let out = "";
  for (;;) {
    let c = next();
    if (c === "") refuse("cannot parse quoting (No closing quotation)");
    if (c === "'") return out;
    if (c !== "\\") {
      out += c;
      continue;
    }
    c = next();
    if (c === "") refuse("cannot parse quoting (No closing quotation)");
    const digits = (re: RegExp, max: number, first = "") => {
      let d = first;
      while (d.length < max) {
        const x = next();
        if (!re.test(x)) {
          if (x) back(x);
          break;
        }
        d += x;
      }
      return d;
    };
    if (c in ANSI_C) out += ANSI_C[c];
    else if (/[0-7]/.test(c)) out += String.fromCharCode(parseInt(digits(/^[0-7]$/, 3, c), 8) & 0xff);
    else if (c === "x" || c === "u" || c === "U") {
      const d = digits(/^[0-9a-fA-F]$/, c === "x" ? 2 : c === "u" ? 4 : 8);
      out += d ? String.fromCodePoint(parseInt(d, 16)) : "\\" + c;
    } else if (c === "c") refuse("cannot parse quoting (a \\c control character in $'...')");
    else out += "\\" + c;
  }
}

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "|&", "(", ")", ";;"]);
// Longest first. A run such as ");" is two operators, not a word: read as one, `(ls); git commit`
// would be a single command named ls.
const OPS = ["<<<", "&>>", ";;", "&&", "||", "|&", ">>", "<<", ">&", "<&", "<>", ">|", "&>", ";", "&", "|", "(", ")", "<", ">"];

function splitOps(run: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < run.length;) {
    const op = OPS.find((o) => run.startsWith(o, i)) as string;
    out.push(op);
    i += op.length;
  }
  return out;
}

interface Simple {
  words: string[];
  writes: string[];
  reads: string[];
  // what the command reads on stdin that the guard can see: a here-string, a heredoc's body
  stdin?: string[];
  // whether its stdin is the pipe from the command before it
  piped?: boolean;
  // whether a <, <<, <<< or <> on fd 0 replaces that pipe as its stdin
  redirected0?: boolean;
  // what echo and printf earlier in the line print, which a pipe may carry to it
  upstream?: string[];
  // the groups, loops, ifs and subshells it is inside, outermost first, each by its own number; 0 is the line
  scope?: number[];
  // the scopes a ;, &&, || or & closed a pipeline in just before it: what was printed in such a
  // scope before it reaches no pipe after it (`echo 'a " b'; echo true | at now`, and the same in a
  // { })
  cuts?: number[];
}

// Simple commands with the files their redirects write. `2>` arrives as "2" then ">", and the
// bare fd is not a word. `>&1` duplicates a descriptor and writes no file. What runs inside a $( ... ),
// a <( ... ) or a >( ... ), quoted or not, is a simple command of its own, and the word it stood for
// stays in the command around it as `$(`, `<(` or `>(`.
function simpleCommands(toks: Tok[], bodies: string[] = [], ticks: "refuse" | "pass" = "refuse"): Simple[] {
  const flat = toks.flatMap((k) => (k.op ? splitOps(k.t).map((t) => ({ t, op: true })) : [k]));
  const out: Simple[] = [];
  let cur: string[] = [];
  let writes: string[] = [];
  let reads: string[] = [];
  let stdin: string[] = [];
  // fd 0's input: the last <, <<, <<< or <> on it is the one the command reads
  let in0: string | null = null;
  let redirected0 = false;
  let piped = false;
  // open groups, compound commands ({ }, if/while/until/for/case/select) and subshells, for `cuts`
  const scope: number[] = [0];
  let scopes = 0;
  let cuts: number[] = [];
  let substitutions = 0;
  const outer: ({ cur: string[]; writes: string[]; reads: string[]; stdin: string[]; in0: string | null; redirected0: boolean } | null)[] = [];
  const flush = () => {
    if (in0 !== null) stdin.push(in0);
    if (cur.length || writes.length || reads.length || stdin.length) {
      out.push({ words: cur, writes, reads, stdin, piped, redirected0, scope: [...scope], cuts });
      cuts = [];
    }
    [cur, writes, reads, stdin, in0, piped, redirected0] = [[], [], [], [], null, false, false];
  };
  // what runs inside a substitution in a word: a quoted "$(...)" here, a backtick is refused
  const inner = (k: Tok | undefined) => {
    for (const body of k?.subs ?? [])
      for (const line of /^\(.*\)$/s.test(body) ? bodySubstitutions(body.slice(1, -1)) : [body]) out.push(...simpleCommands(tokenize(line), bodies, ticks));
    if (k?.tick && ticks === "refuse") refuse("backtick command substitution");
  };
  const open = () => {
    substitutions++;
    outer.push({ cur, writes, reads, stdin, in0, redirected0 });
    [cur, writes, reads, stdin, in0, redirected0] = [[], [], [], [], null, false];
  };
  for (let i = 0; i < flat.length; i++) {
    const { t, op, subs } = flat[i] as Tok;
    const paren = flat[i + 1]?.op === true && flat[i + 1]?.t === "(";
    inner(flat[i]);
    if (op && (t === "<" || t === ">") && paren) {
      cur.push(`${t}(`);
      i++;
      open();
    } else if (op && t === "(") {
      flush();
      outer.push(null); // a subshell
      scope.push(++scopes);
    } else if (op && t === ")") {
      flush();
      const o = outer.pop();
      if (o) {
        ({ cur, writes, reads, stdin, in0, redirected0 } = o);
        substitutions--;
      } else if (o === null && scope.length > 1) scope.pop();
    } else if (op ? SEPARATORS.has(t) : t === "{" || t === "}") {
      flush();
      if (!op && t === "{") scope.push(++scopes);
      else if (!op && scope.length > 1) scope.pop();
      piped = t === "|" || t === "|&";
      // in a substitution the cut is not tracked, and what was printed stays (over-checks)
      if (!piped && op && substitutions === 0) cuts.push(scope[scope.length - 1] as number);
    } else if (op) {
      // the target is a word too, and a substitution in it runs: `echo x > "$(gh ...)"`
      const next = flat[i + 1];
      inner(next);
      const target = next?.t ?? "";
      const fd = cur.length && /^\d$/.test(cur[cur.length - 1] as string) ? (cur.pop() as string) : null;
      if (t.includes(">") && !(t === ">&" && /^(\d+|-)$/.test(target))) writes.push(target);
      if (t === "<" || t === "<>") reads.push(target);
      const input = t === "<<<" ? target : t === "<<" && /^HEREDOC\d+$/.test(target) ? (bodies[Number(target.slice(7))] ?? "") : null;
      // on fd 0 a later input replaces an earlier one, and a file (in reads) leaves no text; on
      // another fd a text is kept, which over-checks (`bash <<'A' <<'B'` runs only B)
      const onZero = (fd ?? "0") === "0";
      if (onZero && (input !== null || t === "<" || t === "<>")) [in0, redirected0] = [input, true];
      else if (input !== null) stdin.push(input);
      i++;
    } else if (t.endsWith("$") && paren) {
      // `$(` or `X=$(`: what is inside is its own simple command, and a `$(` word stands for its output
      cur.push(t === "$" ? "$(" : t);
      i++;
      open();
    } else {
      if (!cur.length && /^(if|while|until|for|case|select)$/.test(t)) scope.push(++scopes);
      if (!cur.length && /^(fi|done|esac)$/.test(t) && scope.length > 1) scope.pop();
      cur.push(t);
    }
  }
  flush();
  return out;
}

const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "in", "!", "time", "{", "}"]);
const REFUSED_WRAPPERS = new Set(["sudo", "doas", "exec", "eval", "source", ".", "xargs", "parallel", "watch", "caffeinate", "script"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish", "ksh"]);

function checkEnvName(n: string) {
  if (n.startsWith("GIT_") || ["PATH", "HOME", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"].includes(n))
    refuse(`environment override ${n} is not allowed`);
}

// `export PATH=…` overrides the environment as surely as the `PATH=…` prefix does, so both forms
// are refused alike. The other builtins that assign change PATH, HOME and GIT_* just the same,
// since those are already exported.
const ASSIGNERS = new Set(["export", "declare", "typeset", "readonly", "local"]);
function checkExport(words: string[]) {
  const [w, ...args] = words;
  if (!ASSIGNERS.has(w as string)) return;
  for (const a of args) if (/^[A-Za-z_]\w*=/.test(a)) checkEnvName(a.split("=", 1)[0] as string);
}

// The index of a wrapper's command: past its options, and the next word too for those in `vals`
// (`nice -n 5`; an attached value, `-n5` or `--adjustment=5`, is one word).
function pastOptions(words: string[], vals: string[]): number {
  let j = 1;
  for (; j < words.length && (words[j] as string).startsWith("-") && words[j] !== "-"; j++) {
    if (words[j] === "--") return j + 1;
    if (vals.includes(words[j] as string)) j++;
  }
  return j;
}

// Drop shell keywords, env assignments and wrappers so the real command name is first. A wrapper
// whose command cannot be read off the line is refused; timeout's, nice's, setsid's, stdbuf's,
// flock's and env -S's can, so theirs is checked.
const GIT_COMMAND_CONFIG = new RegExp("^(core\\.(pager|sshcommand|editor|askpass|gitproxy)|sequence\\.editor|pager\\.[^=]+|diff\\.external|" +
  "(diff|difftool|mergetool|man|browser)\\.[^=]+\\.(textconv|command|cmd)|merge\\.[^=]+\\.driver|filter\\.[^=]+\\.(clean|smudge|process)|" +
  "credential(\\.[^=]+)?\\.helper|gpg(\\.[^=]+)?\\.program|remote\\.[^=]+\\.(uploadpack|receivepack)|uploadpack\\.packobjectshook|" +
  "sendemail\\.[^=]*cmd|web\\.browser|instaweb\\.httpd)=");

function stripPrefixes(words: string[]): string[] {
  if (["for", "select", "case", "function"].includes(words[0] ?? "")) return [];
  while (words.length && KEYWORDS.has(words[0] as string)) words = words.slice(1);
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0] as string)) {
    checkEnvName((words[0] as string).split("=", 1)[0] as string);
    words = words.slice(1);
  }
  for (;;) {
    const w = words[0];
    if (w === undefined) return words;
    if (w.startsWith("\\")) words = [w.slice(1), ...words.slice(1)];
    else if (["command", "nohup", "builtin"].includes(w)) words = words.slice(1);
    else if (w === "env") {
      let j = 1;
      let split: string | undefined;
      for (; j < words.length && ((words[j] as string).startsWith("-") || (words[j] as string).includes("=")); j++) {
        const a = words[j] as string;
        if (a === "--") continue;
        if (a.startsWith("--")) {
          const [opt, value] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
          const takes = ["--unset", "--chdir", "--split-string"].includes(opt);
          const v = takes && value === undefined ? (words[++j] ?? "") : value;
          if (opt === "--split-string") split = v;
        } else if (a.startsWith("-")) {
          // a cluster of short options, -iv0; -u, -C and -S take the rest of it or the next word
          const k = [...a.slice(1)].findIndex((c) => "uCS".includes(c));
          if (k >= 0) {
            const v = a.length > k + 2 ? a.slice(k + 2) : (words[++j] ?? "");
            if (a[k + 1] === "S") split = v;
          }
        } else checkEnvName(a.split("=", 1)[0] as string);
        if (split !== undefined) break;
      }
      // env -S "gh pr merge 1": the string is split into the command's words
      words = split === undefined ? words.slice(j) : ["env", ...tokenize(split).filter((k) => !k.op).map((k) => k.t), ...words.slice(j + 1)];
    } else if (w === "nice") words = words.slice(pastOptions(words, ["-n", "--adjustment"]));
    else if (w === "setsid") words = words.slice(pastOptions(words, []));
    else if (w === "stdbuf") words = words.slice(pastOptions(words, ["-i", "-o", "-e", "--input", "--output", "--error"]));
    else if (w === "flock") {
      // flock [options] <lock file> <command>, or <lock file> -c '<command line>'
      const j = pastOptions(words, ["-w", "--timeout", "-E", "--conflict-exit-code"]) + 1;
      const c = words[j];
      words = c === "-c" || c === "--command" ? ["sh", "-c", words[j + 1] ?? ""] : words.slice(j);
    } else if (w === "timeout") {
      let j = 1;
      for (; j < words.length && (words[j] as string).startsWith("-"); j++) if (["-s", "-k", "--signal", "--kill-after"].includes(words[j] as string)) j++;
      words = words.slice(j + 1);
    } else if (REFUSED_WRAPPERS.has(w)) refuse(`'${w}' is not allowed in this session`);
    else {
      checkExport(words);
      return words;
    }
  }
}

const LOCAL_BIN = ["vendor/bin/", "./vendor/bin/", "node_modules/.bin/"];

function cmdName(words: string[]): [string, string[]] {
  const w = words[0] as string;
  if (!w.includes("/")) return [w.toLowerCase(), words];
  const local = LOCAL_BIN.some((p) => w.startsWith(p));
  if (!TRUSTED_BIN_DIRS.has(posix.dirname(w)) && !local) refuse(`executable by path '${w}' is not allowed`);
  const b = posix.basename(w);
  return local ? [b.toLowerCase(), words] : [b.toLowerCase(), [b, ...words.slice(1)]];
}

// os.path.normpath: no trailing slash.
function normpath(p: string): string {
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

function writable(p: string, ctx: GuardContext): boolean {
  if (!p || p.startsWith("-")) return true; // flags are not paths
  if (p.startsWith("$") || p.startsWith("~")) return false;
  if (p.split("/").includes("..")) return false;
  const n = normpath(p);
  if (TMP_ROOTS.some((r) => n.startsWith(r + "/")) || ["/dev/null", "/dev/stdout", "/dev/stderr"].includes(n)) return true;
  return ctx.writeDirs.some((d) => n.startsWith(d.replace(/\/+$/, "") + "/"));
}

const flagsOf = (args: string[]) => args.filter((a) => a.startsWith("-"));
const posOf = (args: string[]) => args.filter((a) => !a.startsWith("-"));

// ---------------------------------------------------------------- git

const GIT_BARE_FLAGS = new Set(["--no-pager", "-p", "--paginate", "--no-replace-objects", "--bare", "--literal-pathspecs",
  "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks"]);

// --exec-path with no value prints the path; with =value it relocates git and is refused
const GIT_INFO_FLAGS = new Set(["--version", "--exec-path", "--html-path", "--man-path", "--info-path"]);

// The subcommand and its arguments after global options. Blocks alias definitions and relocation.
function gitParts(words: string[], ctx: GuardContext): [string, string[]] {
  for (let i = 1; i < words.length;) {
    const w = words[i] as string;
    if (GIT_BARE_FLAGS.has(w)) {
      i++;
      continue;
    }
    // options git answers and exits on, reading nothing after them: --help is `git help` with the rest
    if (w === "--help") return ["help", words.slice(i + 1)];
    if (GIT_INFO_FLAGS.has(w)) return ["version", []];
    if (["--git-dir", "--work-tree", "--namespace", "--exec-path"].some((p) => w.startsWith(p))) refuse("git --git-dir/--work-tree is not allowed");
    if (w === "-C") {
      i += 2;
      continue;
    }
    if (w.startsWith("-C")) {
      i++;
      continue;
    }
    if (w.startsWith("-c")) {
      const val = w === "-c" ? (words[i + 1] ?? "") : w.slice(2);
      const low = val.toLowerCase();
      const pager = low.startsWith("core.pager") && ctx.policy === "readonly" && val.includes("=") && !["=cat", "=less", "="].some((e) => val.endsWith(e));
      if (low.startsWith("alias.") || low.startsWith("core.hookspath") || low.startsWith("core.fsmonitor") || pager) refuse(`git -c ${val} is not allowed`);
      // a setting whose value git runs as a command is checked as that command
      if (GIT_COMMAND_CONFIG.test(low) && val.includes("=")) checkCommand(val.slice(val.indexOf("=") + 1).replace(/^!/, ""), ctx);
      i += w === "-c" ? 2 : 1;
      continue;
    }
    if (w.startsWith("-")) refuse(`unknown git global option ${w}`);
    return [w, words.slice(i + 1)];
  }
  return ["", []];
}

const READONLY_GIT = new Set(["log", "show", "diff", "status", "rev-parse", "cherry", "blame", "ls-files", "ls-tree", "ls-remote", "grep",
  "cat-file", "merge-base", "rev-list", "describe", "name-rev", "shortlog", "whatchanged", "diff-tree",
  "diff-index", "diff-files", "count-objects", "for-each-ref", "show-ref", "var", "version", "--version", "help",
  "range-diff", "check-ignore", "check-attr", "show-branch", "annotate", "verify-commit", "fsck"]);

function checkGitReadonly(words: string[], ctx: GuardContext): void {
  const [sub, args] = gitParts(words, ctx);
  const flags = flagsOf(args);
  const pos = posOf(args);
  if (READONLY_GIT.has(sub)) return;
  switch (sub) {
    case "fetch":
      for (const a of pos)
        if (a.includes(":") && !(a.split(":", 2)[1] as string).startsWith("refs/remotes/")) refuse("git fetch with a refspec that updates a local branch is not allowed");
      return;
    case "reflog":
      if (pos.length && pos[0] !== "show") refuse("git reflog may only show");
      return;
    case "remote":
      if (!pos.length || ["show", "get-url"].includes(pos[0] as string) || (flags.length === 1 && flags[0] === "-v")) return;
      return refuse("git remote may only list or show");
    case "config":
      if (flags.some((f) => ["--unset", "--unset-all", "--add", "--replace-all", "--edit", "-e", "--file", "-f", "--rename-section", "--remove-section"].includes(f)))
        refuse("git config may only read");
      if (pos.length >= 2) refuse("git config may only read (a value was given)");
      return;
    case "branch": {
      const bad = new Set(["-f", "--force", "-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "--set-upstream-to", "-u", "--unset-upstream", "--edit-description"]);
      if (flags.some((f) => bad.has(f.split("=")[0] as string))) refuse("git branch may only list");
      const listing = flags.some((f) => ["-l", "--list", "-a", "-r", "-v", "-vv", "--contains", "--merged", "--no-merged", "--points-at"].includes(f) ||
        ["--format", "--sort", "--contains=", "--merged=", "--no-merged="].some((p) => f.startsWith(p)));
      if (pos.length && !listing) refuse("git branch <name> creates a branch; use --list");
      return;
    }
    case "tag":
      if (pos.length && !flags.some((f) => ["-l", "--list", "-n", "--contains", "--points-at"].includes(f) || f.startsWith("-n"))) refuse("git tag <name> creates a tag; use -l");
      if (flags.some((f) => ["-d", "--delete", "-f", "--force", "-a", "-s", "-m"].includes(f))) refuse("git tag may only list");
      return;
    case "stash":
      if (!pos.length || ["list", "show"].includes(pos[0] as string)) return;
      return refuse("git stash may only list or show");
    case "worktree":
      if (pos[0] === "list") return;
      return refuse("git worktree may only list");
    case "symbolic-ref":
      if (pos.length <= 1 && !flags.some((f) => f === "-d" || f === "--delete")) return;
      return refuse("git symbolic-ref may only read");
  }
  refuse(`git ${sub || "(no subcommand)"} is not read-only`);
}

function protectedRef(a: string): boolean {
  a = a.replace(/^\+/, "");
  const dst = a.includes(":") ? (a.split(":", 2)[1] as string) : a;
  if (dst === "" && a.includes(":")) return true;
  return PROTECTED.has(dst.replace(/^refs\/heads\//, "").toLowerCase());
}

function checkGitProtect(words: string[], ctx: GuardContext): void {
  const [sub, args] = gitParts(words, ctx);
  const flags = flagsOf(args);
  const pos = posOf(args);
  const isProtected = (p: string) => PROTECTED.has(p.toLowerCase());
  if (sub === "push") {
    // a ref the guard cannot read could be main (`git push origin "$B"`)
    if (pos.some((p) => /[$`]/.test(p)))
      refuse("a push whose remote or branch comes from a variable or a substitution cannot be checked: name the branch, git push -u origin <branch>");
    if (!pos.length || (pos.length === 1 && pos[0] === "origin") || ["--all", "--mirror", "--prune", "--tags"].some((f) => flags.includes(f)))
      refuse("push exactly one branch by name: git push -u origin <branch>");
    for (const f of flags) {
      if (f === "-d" || f === "--delete") refuse("deleting a remote branch is not allowed");
      if (f.startsWith("--force-with-lease=") || f.startsWith("--force-if-includes=")) refuse("--force-with-lease takes no value here; use bare --force-with-lease");
      if (f === "--force" || f === "-f" || (/^-[a-zA-Z]+$/.test(f) && f.slice(1).includes("f"))) refuse("force pushes need --force-with-lease, never --force or -f");
    }
    for (const a of pos[0] === "origin" ? pos.slice(1) : pos) {
      if (a.startsWith("+")) refuse("a + refspec is a force push; use --force-with-lease");
      // `:branch` is a delete: an empty source pushes nothing over the destination.
      if (a.startsWith(":") || (a.includes(":") && a.split(":", 2)[1] === "")) refuse("deleting a remote branch is not allowed");
      // By URL only: the guard cannot see which repo a remote called origin is. `:main` deletes, so never.
      const ownRepo = ctx.ownRepos.some((r) => pos[0] === `https://github.com/${r}` || pos[0] === `https://github.com/${r}.git`);
      if (protectedRef(a) && (!ownRepo || a.startsWith(":"))) refuse(`pushing to a protected branch (${a}) is not allowed`);
    }
    return;
  }
  if (sub === "checkout" || sub === "switch") {
    if (flags.some((f) => ["-b", "-B", "-c", "-C", "--orphan", "--detach"].includes(f)) || args.includes("--")) return;
    if (pos.length && isProtected(pos[0] as string)) refuse(`checking out ${pos[0]} in a shared clone is not allowed`);
    return;
  }
  if (sub === "branch") {
    if (flags.some((f) => ["-f", "--force", "-m", "-M", "--move", "-d", "-D", "--delete"].includes(f)) && pos.some(isProtected))
      refuse("moving, forcing or deleting a protected branch is not allowed");
    return;
  }
  if ((sub === "update-ref" || sub === "symbolic-ref") && pos.some((p) => isProtected(p.replace(/^refs\/heads\//, ""))))
    refuse("rewriting a protected ref is not allowed");
}

// ---------------------------------------------------------------- gh

const READ_FIELDS = new Set(["per_page", "page", "state", "sort", "direction", "since", "q", "head", "base"]);

// True when a `gh api` call would write: a non-GET method, or fields or input other than paging.
function ghApiWrites(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "-X" || a === "--method") {
      if (i + 1 < args.length && (args[i + 1] as string).toUpperCase() !== "GET") return true;
    } else if (a.startsWith("-X") && a.length > 2 && a.slice(2).toUpperCase() !== "GET") {
      return true;
    } else if (a.startsWith("--method=") && (a.split("=", 2)[1] as string).toUpperCase() !== "GET") {
      return true;
    } else if (a === "--input" || a.startsWith("--input=")) {
      return true;
    } else if (["-f", "-F", "--field", "--raw-field"].includes(a) || /^-(f|F)[^ ]/.test(a) || a.startsWith("--field=") || a.startsWith("--raw-field=")) {
      const val = a.startsWith("--") && a.includes("=") ? a.slice(a.indexOf("=") + 1)
        : a.length > 2 && !a.startsWith("--") ? a.slice(2)
          : (args[i + 1] ?? "");
      const key = val.split("=", 1)[0] as string;
      if (READ_FIELDS.has(key)) continue;
      if (key === "query" && !val.toLowerCase().includes("mutation")) continue; // a graphql read
      return true;
    }
  }
  return false;
}

const GH_READ = new Set(["pr view", "pr diff", "pr list", "pr checks", "pr status", "issue view", "issue list", "repo view", "run list",
  "run view", "release list", "release view", "label list", "workflow list", "workflow view", "auth status"]);
const GH_READ_ANY = new Set(["search", "status", "browse"]);

function checkGhReadonly(words: string[]): void {
  const args = words.slice(1);
  if (!args.length) return;
  if (args[0] === "api") {
    if (ghApiWrites(args.slice(1))) refuse("gh api may only read (GET, no fields except paging or a graphql query)");
    return;
  }
  const second = args[1] !== undefined && !args[1].startsWith("-") ? args[1] : undefined;
  if ((second !== undefined && GH_READ.has(`${args[0]} ${second}`)) || GH_READ_ANY.has(args[0] as string)) return;
  refuse(`gh ${args.slice(0, 2).join(" ")} is not read-only`);
}

const API_DELETE_BRANCH = /^(-X|--method)\s*=?\s*DELETE repos\/([\w.-]+)\/([\w.-]+)\/git\/refs\/heads\/([\w./-]+)$/;
const API_RENAME_TO_MAIN = /^(-X|--method)\s*=?\s*POST repos\/([\w.-]+\/[\w.-]+)\/branches\/[\w./-]+\/rename -f new_name=main$/;

// Merged means GitHub's compare of the default branch with the branch finds nothing ahead: every
// commit on the branch is already in the default branch, so deleting it loses nothing. A squash
// merge leaves the branch ahead and reads as unmerged. Any failure reads as unmerged. The GitHub
// lookups one verdict makes share one budget, well inside the hook's 10 s timeout: Claude Code lets
// a call through when its hook times out, so a stalled GitHub must end the lookups with time left
// for the guard to refuse. A lookup past the budget has failed. The budget is kept by a monotonic
// clock, which a change to the system's time does not move.
export const GITHUB_BUDGET_MS = 6_000;
let githubDeadline = 0;
const startLookups = () => {
  githubDeadline = performance.now() + GITHUB_BUDGET_MS;
};
function ghLookup(args: string[]): string | null {
  const left = Math.floor(githubDeadline - performance.now());
  if (left < 250) return null;
  const r = run("gh", args, { timeout: left, killSignal: "SIGKILL" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function mergedOnGitHub(repo: string, branch: string): boolean {
  const base = ghLookup(["api", `repos/${repo}`, "--jq", ".default_branch"]);
  return base !== null && ghLookup(["api", `repos/${repo}/compare/${base}...${branch}`, "--jq", ".ahead_by"]) === "0";
}

function defaultBranchOnGitHub(repo: string): string | null {
  return ghLookup(["api", `repos/${repo}`, "--jq", ".default_branch"]);
}

// A write to a branch of a product repo: refused on a protected name, and on the repo's own default
// branch, which may be trunk or nextjs. When the default cannot be read, refused.
function checkBranchWrite(repo: string, branch: string, ctx: GuardContext, why: string): void {
  // no branch is the default branch: create_or_update_file and delete_file commit there without one
  if (!branch || protectedRef(branch)) refuse(why);
  const d = (ctx.defaultBranch ?? defaultBranchOnGitHub)(repo);
  if (d === null) return refuse(`the default branch of ${repo} cannot be read, so a write to ${branch} cannot be checked`);
  if (d.toLowerCase() === branch.replace(/^\+/, "").replace(/^refs\/heads\//, "").toLowerCase()) refuse(why);
}

// Updating a PR's branch merges or rebases its base into its head, a write to the head branch: on a
// product repo it follows the rule for any branch write, so a PR whose head is the default branch
// or a protected one is refused, as is one whose head cannot be read. That holds for a PR into the
// factory's own repo too: its head may be a fork's, a product repo's default branch. There a head
// that cannot be read stays allowed: it is almost always the factory's own.
function checkPrHeadWrite(repo: string, n: string, ctx: GuardContext): void {
  const ownBase = ctx.ownRepos.some((r) => r.toLowerCase() === repo.toLowerCase());
  if (!/^\d+$/.test(n)) return ownBase ? undefined : refuse(`updating a branch of ${repo} needs the PR's number, so the guard can read its head`);
  const head = (ctx.prHead ?? prHeadOnGitHub)(repo, n);
  if (head === null) return ownBase ? undefined : refuse(`the head of ${repo}#${n} cannot be read, so updating its branch cannot be checked`);
  const [headRepo, ref] = head as [string, string];
  if (ctx.ownRepos.some((r) => r.toLowerCase() === headRepo.toLowerCase())) return;
  checkBranchWrite(headRepo, ref, ctx, `${repo}#${n}'s head is ${headRepo}:${ref}, and updating it writes to that branch`);
}
function prHeadOnGitHub(repo: string, n: string): [string, string] | null {
  const out = ghLookup(["api", `repos/${repo}/pulls/${n}`, "--jq", '.head.repo.full_name + " " + .head.ref']);
  const m = out === null ? null : /^(\S+\/\S+) (\S+)$/.exec(out);
  return m ? [m[1] as string, m[2] as string] : null;
}

// The owner/repo a `gh pr <merge|close|...>` targets, from --repo/-R or a PR URL. null when the
// command relies on the cwd's remote, which the guard cannot resolve -- the caller then fails safe.
// gh takes the repo from a PR URL over --repo, so a URL and a --repo that disagree, or two of
// either, are refused: the guard would check one repo while gh acts on the other.
function ghPrRepo(args: string[]): string | null {
  const slug = /^[\w.-]+\/[\w.-]+$/;
  const named: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    let v: string | undefined;
    if (a === "--repo" || a === "-R") v = args[++i] ?? "";
    else if (a.startsWith("--repo=")) v = a.slice(7);
    else if (a.startsWith("-R") && a.length > 2) v = a.slice(2);
    else if (["--body", "-b", "--comment", "-c", "--subject", "-t", "--title"].includes(a)) i++; // text, not a selector
    else v = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/\d+/.exec(a)?.[1];
    if (v === undefined) continue;
    if (!slug.test(v)) return null;
    named.push(v.toLowerCase());
  }
  if (new Set(named).size > 1) refuse(`the command names more than one repo (${[...new Set(named)].join(", ")}), and gh acts on a PR URL's over --repo's`);
  return named[0] ?? null;
}

// The PR number a `gh pr close` names, by a number or a PR URL of the repo it targets. null for a
// branch name, a second selector, a flag the guard does not know, or a URL and --repo that disagree.
function ghCloseNumber(args: string[], repo: string): number | null {
  const sel: string[] = [];
  for (let i = 2; i < args.length; i++) {
    const a = args[i] as string;
    if (["--repo", "-R", "--comment", "-c", "--reason", "-r", "--duplicate-of"].includes(a)) i++;
    else if (/^--(repo|comment|reason|duplicate-of)=/.test(a) || /^-[Rcr]./.test(a)) continue;
    else if (a.startsWith("-")) return null; // --delete-branch among them: a product branch is not the lead's to delete
    else sel.push(a);
  }
  if (sel.length !== 1) return null;
  const s = sel[0] as string;
  if (/^[1-9]\d*$/.test(s)) return Number(s);
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/([1-9]\d*)(\/.*)?$/.exec(s);
  return m && (m[1] as string).toLowerCase() === repo.toLowerCase() ? Number(m[2]) : null;
}

// The workspace this session works in: --workspace, then FACTORY_WORKSPACE, then the nearest
// factory.toml above the session's project directory or the cwd. Null when there is no workspace or
// its config does not load, so the guard refuses with what it knows instead of throwing.
function sessionWorkspace(flag: string | undefined): Workspace | null {
  try {
    return openWorkspace(resolveWorkspace({ flag, cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd() }));
  } catch {
    return null;
  }
}

// The allow-close list of the session's workspace. Read only when a product PR is closed; undefined
// when there is no workspace or its config does not load.
function workspaceAllowClose(flag: string | undefined): string | undefined {
  const ws = sessionWorkspace(flag);
  return ws === null ? undefined : allowClosePath(ws.stateDir);
}

// How the lead undrafts a product PR. Where PRs leave draft in colleague-review, that is
// `factory pr-open-for-review`, which records the move; with [gate] colleague_review = false it
// refuses, and the human's your-review is undrafted by hand. With no workspace found, only what works
// in both.
function workspaceUndrafting(flag: string | undefined): ReviewState | null {
  const ws = sessionWorkspace(flag);
  return ws === null ? null : undrafting(ws);
}
function howToUndraft(ctx: GuardContext): string {
  const where = ctx.undrafting !== undefined ? ctx.undrafting : workspaceUndrafting(ctx.workspace);
  const byHand = "`gh pr ready <n> -R owner/repo`";
  if (where === "colleague-review") return `the lead's, by \`factory pr-open-for-review <TICKET>\` or ${byHand}`;
  if (where === "your-review") return `the lead's, by ${byHand} once its item is in your-review (colleague review is off here, so pr-open-for-review refuses)`;
  return `the lead's, by ${byHand}`;
}

// The flags `gh pr merge` takes on a lead_merges repo, and whether each takes a value. Anything else is
// refused: --admin above all, which would merge past the repo's required checks and reviews.
const LEAD_MERGE_FLAGS: Record<string, boolean> = {
  "--repo": true, "-R": true, "--match-head-commit": true, "--squash": false, "-s": false, "--merge": false, "-m": false,
  "--rebase": false, "-r": false, "--delete-branch": false, "-d": false, "--auto": false, "--subject": true, "-t": true,
  "--body": true, "-b": true, "--body-file": true, "-F": true,
};
const HOW_TO_MERGE = "the lead merges a lead_merges PR as `gh pr merge <n> -R owner/repo --match-head-commit <40-hex sha> [--squash|--merge|--rebase]`";

// Refuses a `gh pr merge` by the lead on a lead_merges repo unless it names an explicit -R, one PR by
// number, and the exact head it was reviewed at, so a push after the review cannot ride along.
function checkLeadMerge(args: string[]): void {
  let repoFlag = false;
  let head: string | undefined;
  const sel: string[] = [];
  for (let i = 2; i < args.length; i++) {
    const a = args[i] as string;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : /^-[A-Za-z]./.test(a) ? a.slice(0, 2) : a;
    if (!a.startsWith("-")) { sel.push(a); continue; }
    if (!(name in LEAD_MERGE_FLAGS)) refuse(`${name} is not allowed when the lead merges a product PR; ${HOW_TO_MERGE}`);
    let value: string | undefined;
    if (LEAD_MERGE_FLAGS[name]) value = eq > 0 ? a.slice(eq + 1) : name !== a ? a.slice(2) : args[++i];
    if (name === "--repo" || name === "-R") repoFlag = true;
    if (name === "--match-head-commit") head = value;
  }
  if (!repoFlag) refuse(`merging a product PR needs an explicit -R owner/repo; ${HOW_TO_MERGE}`);
  if (sel.length !== 1 || !/^[1-9]\d*$/.test(sel[0] as string)) refuse(`merging a product PR needs exactly one PR number; ${HOW_TO_MERGE}`);
  if (head === undefined || !/^[0-9a-f]{40}$/i.test(head)) refuse(`merging a product PR needs --match-head-commit with the full 40-character head sha it was reviewed at; ${HOW_TO_MERGE}`);
}

const HOW_TO_CLOSE = "a product PR closes only once the human has named that exact PR and the lead has recorded it with " +
  "`factory allow-close <repo-key> <n> --words \"<the human's words>\"`";

// The comment rule. A comment the factory's sessions post goes out under the human's token login,
// so the review watcher tells it from the human's own by the marker it starts with. A comment write
// passes only when its body is in the command and starts with the marker, or is a bot trigger; a
// body from a file, a $(...) or a variable cannot be checked here.
const COMMENT_HINT = `start the body with "${MARKER}" (or post it with \`factory pr-comment\`), in the command itself, not from a file or $(...)`;
const markedBody = (b: string) => b.trimStart().startsWith(MARKER) || /^@coderabbitai\b/.test(b.trimStart());
const UNCHECKABLE = `a comment's body must be checkable: ${COMMENT_HINT}`;
const UNMARKED = `this comment would read as the human's own: ${COMMENT_HINT}`;

// gh's flags for the commands that can post a comment, read as gh reads them (pflag): a value
// flag's value may be attached (-bhi) or given with = (--body=hi), the last of a repeated flag wins,
// short booleans cluster, and -- ends the options. Each flag maps to its long name; a flag not
// listed is a boolean, and one gh does not know fails the command before it posts.
const REPO = { "-R": "repo", "--repo": "repo" };
const BODY = { "-b": "body", "--body": "body", "-F": "body-file", "--body-file": "body-file" };
const COMMENT = { "-c": "comment", "--comment": "comment" };
const GH_VALUES: Record<string, Record<string, string>> = {
  "pr comment": { ...REPO, ...BODY },
  "issue comment": { ...REPO, ...BODY },
  "pr review": { ...REPO, ...BODY },
  "pr close": { ...REPO, ...COMMENT },
  "pr reopen": { ...REPO, ...COMMENT },
  "issue close": { ...REPO, ...COMMENT, "-r": "reason", "--reason": "reason", "--duplicate-of": "duplicate-of" },
  "issue reopen": { ...REPO, ...COMMENT },
  "repo edit": { ...REPO, "-d": "description", "--description": "description", "-h": "homepage", "--homepage": "homepage", "--default-branch": "default-branch",
    "--add-topic": "add-topic", "--remove-topic": "remove-topic", "--squash-merge-commit-message": "squash-message", "--visibility": "visibility" },
  settings: { ...REPO, "-o": "org", "--org": "org", "-b": "body", "--body": "body", "-e": "env", "--env": "env", "-f": "env-file", "--env-file": "env-file",
    "-a": "app", "--app": "app", "-r": "repos", "--repos": "repos", "-v": "visibility", "--visibility": "visibility", "-t": "title", "--title": "title" },
  api: {
    "-f": "raw-field", "--raw-field": "raw-field", "-F": "field", "--field": "field", "-H": "header", "--header": "header",
    "-X": "method", "--method": "method", "-q": "jq", "--jq": "jq", "-t": "template", "--template": "template",
    "--input": "input", "--hostname": "hostname", "--cache": "cache", "-p": "preview", "--preview": "preview",
  },
};
const COMMENT_BOOLS = { "-e": "editor", "--editor": "editor", "-w": "web", "--web": "web", "--delete-last": "delete-last" };
const GH_BOOLS: Record<string, Record<string, string>> = { "pr comment": COMMENT_BOOLS, "issue comment": COMMENT_BOOLS };

interface GhArgs {
  pos: string[];
  flags: [string, string][]; // value flags, in order
  bools: Set<string>;
}

// A boolean given a value (--web=false) is what pflag's ParseBool makes of it, the last one winning;
// a value it does not parse fails the command, which posts nothing, and is read as off so the body
// is still checked (--web=false stays inline and posts its --body).
const PFLAG_TRUE = new Set(["1", "t", "T", "true", "TRUE", "True"]);
function setBool(bools: Set<string>, name: string, value: string | undefined): void {
  if (value === undefined || PFLAG_TRUE.has(value)) bools.add(name);
  else bools.delete(name);
}

export function parseGh(cmd: string, args: string[]): GhArgs {
  const vals = GH_VALUES[cmd] ?? {};
  const bools = GH_BOOLS[cmd] ?? {};
  const out: GhArgs = { pos: [], flags: [], bools: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      out.pos.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (vals[name]) out.flags.push([vals[name] as string, eq < 0 ? args[++i] ?? "" : a.slice(eq + 1)]);
      else setBool(out.bools, bools[name] ?? name.slice(2), eq < 0 ? undefined : a.slice(eq + 1));
    } else if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const f = `-${a[j]}`;
        // -b=hi is "hi" and -w=false is false: pflag drops an = right after the letter when a value
        // follows it; a bare -b= is "="
        const eqValue = a[j + 1] === "=" && a.length > j + 2;
        if (vals[f]) {
          out.flags.push([vals[f] as string, eqValue ? a.slice(j + 2) : j + 1 < a.length ? a.slice(j + 1) : args[++i] ?? ""]);
          break;
        }
        if (eqValue) {
          setBool(out.bools, bools[f] ?? f.slice(1), a.slice(j + 2));
          break;
        }
        out.bools.add(bools[f] ?? f.slice(1));
      }
    } else out.pos.push(a);
  }
  return out;
}

// The method of a `gh api` call: with no -X, a field or --input makes it a POST.
const apiMethod = (p: GhArgs) => (last(p, "method") ?? (fieldsOf(p).length || last(p, "input") !== undefined ? "POST" : "GET")).toUpperCase();
const last = (p: GhArgs, name: string) => p.flags.filter(([n]) => n === name).at(-1)?.[1];

// A field of gh api: -f is a string, -F typed (an @file or @- is read by gh).
interface Field {
  typed: boolean;
  key: string;
  value: string;
}
const fieldsOf = (p: GhArgs): Field[] =>
  p.flags.filter(([n]) => n === "field" || n === "raw-field").map(([n, f]) => {
    const eq = f.indexOf("=");
    return { typed: n === "field", key: eq < 0 ? f : f.slice(0, eq), value: eq < 0 ? "" : f.slice(eq + 1) };
  });
const fromFile = (f: Field) => f.typed && f.value.startsWith("@");

// The REST paths that post a comment, a review or a reply.
const COMMENT_PATHS = /(^|\/)(issues|pulls)\/(\d+\/)?(comments|reviews)\b|\/replies\b|(^|\/)commits\/[^/]+\/comments\b/;

// Whether a REST endpoint may post a comment. The shell fills an expansion in it ($N, ${N}, $(...),
// `...`) before gh sees it, so an expansion reads as any one segment (issues/$N/comments is a
// comment route), and an endpoint whose route an expansion may supply, one with no literal segment
// after its last expansion ("$P", repos/o/r/issues/$N), is taken as one that may.
const EXPANSION = /\$\{[^}]*\}|\$\([^)]*\)|\$\w+|\$[@*#?$!-]|`[^`]*`/g;
function commentRoute(endpoint: string): boolean {
  const path = endpoint.replace(/\?.*$/s, "");
  if (COMMENT_PATHS.test(path.replace(EXPANSION, "0"))) return true;
  let end = -1;
  for (const m of path.matchAll(EXPANSION)) end = (m.index as number) + m[0].length;
  return end >= 0 && !/^\/[^/$`]+/.test(path.slice(end));
}

// The GraphQL mutations that post or edit a comment, a review's body or a reply.
const COMMENT_MUTATIONS = /\b(addComment|addPullRequestReview|addPullRequestReviewComment|addPullRequestReviewThread|addPullRequestReviewThreadReply|updateIssueComment|updatePullRequestReview|updatePullRequestReviewComment|submitPullRequestReview)\s*\(/;

// What a query's variables say: a string variable's value, and every body inside an input object.
interface Vars {
  value(name: string): string | undefined; // undefined: not given, or not checkable
  bodies(name: string): string[] | null; // null: not given, or not checkable
}

// A query from a file is read by gh when it runs, and could be anything by then, so it is not read
// here: a file-backed query or request body is refused.
const QUERY_FILE = "a GraphQL query from a file (query=@file, --input) cannot be checked for a comment: put the query inline";

function collectBodies(v: unknown, out: string[]): boolean {
  if (Array.isArray(v)) return v.every((x) => collectBodies(x, out));
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k === "body") {
        if (typeof x !== "string") return false;
        out.push(x);
      } else if (!collectBodies(x, out)) return false;
    }
  }
  return true;
}

// A query as GraphQL reads it: a # comment, to the end of its line, and a comma are ignored tokens,
// so they may stand between a field and its (, or between body: and its value; a string's own #
// and , stay. An unclosed string is refused.
function gqlSource(q: string): string {
  let out = "";
  for (let i = 0; i < q.length; i++) {
    const c = q[i] as string;
    if (c === '"') {
      const block = q.startsWith('"""', i);
      let j = i + (block ? 3 : 1);
      for (; j < q.length; j++) {
        if (q[j] === "\\") j++;
        else if (block ? q.startsWith('"""', j) : q[j] === '"') break;
        else if (!block && q[j] === "\n") j = q.length;
      }
      if (j >= q.length) refuse("a GraphQL string that does not close cannot be checked");
      const end = j + (block ? 3 : 1);
      out += q.slice(i, end);
      i = end - 1;
    } else if (c === "#") {
      while (i + 1 < q.length && q[i + 1] !== "\n" && q[i + 1] !== "\r") i++;
      out += " ";
    } else out += c === "," ? " " : c;
  }
  return out;
}

function checkQuery(raw: string, vars: Vars): void {
  const q = gqlSource(raw);
  // a read passes; so does a mutation that posts no comment (resolveReviewThread)
  if (!/\bmutation\b/.test(q) || !COMMENT_MUTATIONS.test(q)) return;
  for (const m of q.matchAll(/\bbody\s*:\s*("""[\s\S]*?"""|"(?:[^"\\]|\\.)*"|\$\w+)/g)) {
    const v = m[1] as string;
    let text: string;
    if (v.startsWith("$")) text = vars.value(v.slice(1)) ?? refuse(UNCHECKABLE);
    else if (v.startsWith('"""')) text = v.slice(3, -3);
    else {
      try {
        text = JSON.parse(v) as string;
      } catch {
        text = v.slice(1, -1);
      }
    }
    if (!markedBody(text)) refuse(UNMARKED);
  }
  for (const m of q.matchAll(/\binput\s*:\s*\$(\w+)/g)) {
    const bodies = vars.bodies(m[1] as string) ?? refuse(UNCHECKABLE);
    for (const b of bodies) if (!markedBody(b)) refuse(UNMARKED);
  }
}

function checkGraphql(p: GhArgs): void {
  if (last(p, "input") !== undefined) refuse(QUERY_FILE);
  const fields = fieldsOf(p);
  const qf = fields.filter((f) => f.key === "query").at(-1);
  if (!qf) return;
  const q = qf.value;
  // -f query=@f is sent as the text "@f", but it reads as a file to whoever wrote it: refused alike
  if (q.startsWith("@")) refuse(QUERY_FILE);
  // a query the shell builds ($(...), `...`, $VAR) is not what this check sees
  if (/\$\(|`/.test(q) || /^\s*\$\w/.test(q)) refuse(`a GraphQL query built by the shell cannot be checked: put the query inline`);
  const named = (n: string) => fields.filter((f) => f.key === n || f.key.startsWith(`${n}[`));
  checkQuery(q, {
    value: (n) => {
      const f = fields.filter((x) => x.key === n).at(-1);
      return f && !fromFile(f) ? f.value : undefined;
    },
    bodies: (n) => {
      const fs = named(n);
      // gh builds the object from i[...] fields; the whole object as one value, or a part from a file, cannot be read
      if (!fs.length || fs.some((f) => f.key === n || fromFile(f))) return null;
      return fs.filter((f) => /\[body\]$/.test(f.key)).map((f) => f.value);
    },
  });
}

// gh's command path as cobra finds it. Flags may come before each command word, and pr's and issue's
// persistent -R/--repo takes the next word (gh -R o/r pr comment 1, gh pr --repo o/r close 2). The
// words come back with the path first and every other word after it in its order, so a parser of
// the command's flags still sees the repo. api's path is one word.
const GH_PATH_VALUES = new Set(["-R", "--repo"]);
export function ghPath(args: string[]): string[] {
  const path: string[] = [];
  const rest: string[] = [];
  let i = 0;
  for (; i < args.length && path.length < (path[0] === "api" ? 1 : 2); i++) {
    const a = args[i] as string;
    if (a === "--") break;
    if (a.startsWith("-") && a !== "-") {
      rest.push(a);
      if (GH_PATH_VALUES.has(a) && i + 1 < args.length) rest.push(args[++i] as string);
    } else path.push(a);
  }
  return [...path, ...rest, ...args.slice(i)];
}

function checkCommentWrite(raw: string[]): void {
  const args = ghPath(raw);
  checkGhCommand(args); // an alias or an extension could post anything
  const [g, sub] = args;
  if ((g === "pr" || g === "issue") && sub) {
    const cmd = `${g} ${sub}`;
    if (!GH_VALUES[cmd]) return;
    const p = parseGh(cmd, args.slice(2));
    if (sub === "close" || sub === "reopen") {
      const c = last(p, "comment");
      if (c !== undefined && !markedBody(c)) refuse(UNMARKED);
      return;
    }
    // --web opens the browser, where the human writes; --delete-last posts nothing
    if (p.bools.has("web") || p.bools.has("delete-last")) return;
    if (last(p, "body-file") !== undefined || p.bools.has("editor")) refuse(UNCHECKABLE);
    const body = last(p, "body");
    if (body === undefined) {
      if (sub === "review") return; // an approval or a review with no words
      refuse(`a comment needs --body: ${COMMENT_HINT}`);
    }
    if (!markedBody(body as string)) refuse(UNMARKED);
    return;
  }
  if (g !== "api") return;
  const p = parseGh("api", args.slice(1));
  const endpoint = p.pos[0] ?? "";
  // gh posts to an absolute URL as given, and /graphql is GitHub's GraphQL endpoint by any host
  // (api.github.com, or a GHE's /api/graphql): read as checkApiProtect reads it
  if (/^(api\/)?graphql\/?(\?.*)?$/i.test(endpoint.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+/, ""))) return checkGraphql(p);
  const fields = fieldsOf(p);
  const method = apiMethod(p);
  if (method === "GET" || method === "DELETE" || !commentRoute(endpoint)) return;
  if (last(p, "input") !== undefined) refuse(UNCHECKABLE);
  // a review's own body and each of its comments' (comments[][body])
  for (const f of fields) {
    if (f.key !== "body" && !/\[body\]$/.test(f.key)) continue;
    if (fromFile(f)) refuse(UNCHECKABLE);
    if (!markedBody(f.value)) refuse(UNMARKED);
  }
}

// gh's own top-level commands and help topics, from gh 2.97's `gh help`, with their cobra aliases
// (cs, ext, rs, a11y...), and `gh version`, which `gh help` does not list.
// Any other first word is a user alias, a shell alias or an extension, and could run anything, so
// it is refused. gh lets no alias shadow a built-in, so this needs no read of gh's config. Making
// an alias or getting an extension is refused outright.
const GH_BUILTINS = new Set(["agent-task", "agent-tasks", "agent", "agents", "alias", "api", "attestation", "at", "auth", "browse",
  "cache", "codespace", "cs", "completion", "config", "copilot", "discussion", "extension", "extensions", "ext", "gist", "gpg-key",
  "help", "issue", "label", "licenses", "org", "pr", "preview", "project", "release", "repo", "ruleset", "rs", "run", "search",
  "secret", "skill", "skills", "ssh-key", "status", "variable", "version", "workflow",
  // help topics
  "accessibility", "a11y", "actions", "environment", "exit-codes", "formatting", "mintty", "reference", "telemetry"]);
const GH_ALIAS_HINT = "gh aliases and extensions can't be checked: run the full gh command";
export function checkGhCommand(args: string[]): void {
  const [c, sub] = args;
  // no command word: only flags (gh --version, gh --help) pass; anything after a `--` could be an alias
  if (c === undefined || (c.startsWith("-") && args.every((a) => a.startsWith("-") && a !== "--"))) return;
  if (!GH_BUILTINS.has(c)) refuse(`gh ${c}: ${GH_ALIAS_HINT}`);
  if (c === "alias" && ["set", "import", "delete"].includes(sub ?? "")) refuse(`gh alias ${sub}: ${GH_ALIAS_HINT}`);
  if (["extension", "extensions", "ext"].includes(c) && ["install", "upgrade", "exec"].includes(sub ?? ""))
    refuse(`gh ${c} ${sub}: ${GH_ALIAS_HINT}`);
}

// A `gh api` call read as gh reads it: its method, endpoint and fields. With no -X, a field or
// --input makes it a POST.
const API_VALUES = new Set(["-X", "--method", "-f", "-F", "--field", "--raw-field", "-H", "--header", "-q", "--jq", "-t", "--template",
  "--hostname", "--cache", "-p", "--preview", "--input"]);
interface ApiCall { method: string; endpoint: string; fields: { key: string; value: string }[]; input: boolean }
function apiCall(args: string[]): ApiCall {
  let method: string | undefined;
  let endpoint: string | undefined;
  let input = false;
  const fields: { key: string; value: string }[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : /^-[A-Za-z]./.test(a) && API_VALUES.has(a.slice(0, 2)) ? a.slice(0, 2) : a;
    if (!a.startsWith("-") || a === "-") {
      endpoint ??= a;
      continue;
    }
    if (!API_VALUES.has(flag)) continue;
    const value = eq > 0 ? a.slice(eq + 1) : flag !== a ? a.slice(2) : (args[++i] ?? "");
    if (flag === "-X" || flag === "--method") method = value.toUpperCase();
    else if (flag === "--input") input = true;
    else if (["-f", "-F", "--field", "--raw-field"].includes(flag)) {
      const k = value.indexOf("=");
      fields.push({ key: k < 0 ? value : value.slice(0, k), value: k < 0 ? "" : value.slice(k + 1) });
    }
  }
  return { method: method ?? (fields.length || input ? "POST" : "GET"), endpoint: endpoint ?? "", fields, input };
}

// What a `gh api` write does to a PR, an issue or a repo. On a repo that is not the
// factory's own, setting a PR's or issue's state closes it, a lock is a lock, and a write to the repo
// itself (DELETE, PATCH) is the human's. A GraphQL mutation that merges, closes, locks or deletes is
// refused wherever it points, and one the guard cannot read is refused. A merge of one branch into
// another, a transfer, and a contents write to the default branch or a protected one land on main
// as surely as a push does; a contents write names its branch, as create_or_update_file does over MCP.
// createCommitOnBranch's branch cannot be read reliably, and git push is how a builder commits.
// updatePullRequestBranch names its PR by a node id, whose head the guard cannot read: gh pr
// update-branch, whose head it reads, is the way.
const GQL_PROTECTION = /\b(create|update|delete)(RepositoryRuleset|BranchProtectionRule)\b/i;
const API_REPO_WRITE = /^repos\/([^/\s?]+)\/([^/\s?]+)\/(merges|transfer|contents)(?:[/?]|$)/i;
const API_TARGET = /^repos\/([^/\s?]+)\/([^/\s?]+)(?:\/(pulls|issues)\/(\d+)(\/lock)?)?\/?(?:\?.*)?$/;
const GQL_REFUSED = /\b(mergePullRequest|closePullRequest|reopenPullRequest|enablePullRequestAutoMerge|lockLockable|unlockLockable|deleteRepository|archiveRepository|mergeBranch|enqueuePullRequest|createCommitOnBranch|closeIssue|reopenIssue|updatePullRequestBranch)\b/i;

// A write to a ruleset. A new ruleset only adds limits, since GitHub applies every active one, so the
// lead may create one on an --own-repo. Changing or deleting one can take limits away, and any other
// repo's, and an organisation's, are the human's. The body is read here, before the command runs, so
// the call has to be the whole command line, word for word: anything beside it could rewrite the file
// first, and any other flag could change what is sent.
const HOW_TO_PROTECT = "the lead adds a ruleset to one of the factory's own repos as " +
  "`gh api -X POST repos/<owner>/<repo>/rulesets --input </absolute/path.json>`, alone on its command line";
const RULESET_CREATE = /^gh api (?:-X|--method) POST \/?repos\/([\w.-]+\/[\w.-]+)\/rulesets --input (\/[\w.@+/-]+)$/;
function checkRuleset(args: string[], ctx: GuardContext): void {
  const p = parseGh("api", args);
  const method = apiMethod(p);
  if (method === "GET" || method === "HEAD" || !p.pos.some((e) => /\/rulesets(?:[/?]|$)/i.test(e))) return;
  if (ctx.role !== "lead") refuse("writing a ruleset is the lead's, and only as a new one on one of the factory's own repos");
  if (method !== "POST") refuse(`a ${method} of a ruleset can take protection away, so it is the human's; ${HOW_TO_PROTECT}`);
  const m = RULESET_CREATE.exec((ctx.line ?? "").trim());
  if (!m) return refuse(`the guard cannot tell what this ruleset call sends; ${HOW_TO_PROTECT}`);
  const repo = m[1] as string;
  const file = m[2] as string;
  if (!ctx.ownRepos.some((r) => r.toLowerCase() === repo.toLowerCase())) refuse(`the rulesets of ${repo} are the human's: it is not one of the factory's own repos`);
  let body: unknown;
  try {
    // a regular file only: /dev/stdin is one thing here and another for gh
    if (!statSync(file).isFile() || /^\/(dev|proc)\//.test(file)) throw new Error("not a file");
    body = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return refuse(`the guard cannot read ${file} as JSON, so it cannot tell what the ruleset does`);
  }
  const b = (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.enforcement !== "active") refuse(`the ruleset in ${file} must have "enforcement": "active"`);
  if (b.target !== "branch") refuse(`the ruleset in ${file} must have "target": "branch"`);
  if (b.bypass_actors !== undefined && !(Array.isArray(b.bypass_actors) && b.bypass_actors.length === 0))
    refuse(`the ruleset in ${file} must let nobody past it: "bypass_actors": []`);
}

function checkApiProtect(args: string[], ctx: GuardContext): void {
  const a = apiCall(args);
  if (a.method === "GET" || a.method === "HEAD") return;
  const ep = a.endpoint.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
  if (ep === "graphql") {
    const queries = a.fields.filter((f) => f.key === "query").map((f) => f.value);
    if (a.input || queries.some((q) => q.startsWith("@") || /\$\(|`/.test(q) || /^\s*\$\w/.test(q)))
      refuse("a GraphQL call the guard cannot read (query=@file, --input, a $(...) or a variable) is not allowed: put the query inline");
    // only a mutation writes: a query, or the {...} shorthand, may name a mutation and change nothing
    if (queries.some((q) => /\bmutation\b/.test(q) && (GQL_REFUSED.test(q) || (/\bupdate(PullRequest|Issue)\b/i.test(q) && /\bstate\b/i.test(q)))))
      refuse("merging, closing, locking, deleting or updating a PR's branch through GraphQL is not allowed; use gh pr merge, gh pr close or gh pr update-branch");
    if (queries.some((q) => /\bmutation\b/.test(q) && GQL_PROTECTION.test(q)))
      refuse(`writing a ruleset or a branch protection rule through GraphQL is not allowed; ${HOW_TO_PROTECT}`);
    if (queries.some((q) => /\bmutation\b/.test(q) && GQL_SETTINGS.test(q)))
      refuse("changing a repo's settings through GraphQL is not allowed: it names the repo by an id the guard cannot read");
    return;
  }
  const own = (repo: string) => ctx.ownRepos.some((r) => r.toLowerCase() === repo.toLowerCase());
  // PUT pulls/N/update-branch is `gh pr update-branch` by another route, a write to the PR's head.
  // gh fills {owner} and {repo} from the cwd's remote, which the guard cannot read.
  if (/\/pulls\/[^/]*\/update-branch\/?(\?|$)/i.test(ep)) {
    const u = /^repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)\/update-branch\/?(?:\?.*)?$/i.exec(ep);
    if (!u) refuse("updating a PR's branch through the API needs repos/owner/name/pulls/<number>/update-branch spelled out, so the guard can read its head");
    checkPrHeadWrite((u as RegExpExecArray)[1] as string, (u as RegExpExecArray)[2] as string, ctx);
  }
  const w = API_REPO_WRITE.exec(ep);
  if (w && !own(`${w[1]}/${w[2]}`)) {
    const repo = `${w[1]}/${w[2]}`;
    if (w[3]?.toLowerCase() === "merges") refuse(`merging a branch of ${repo} through the API is not allowed; open a PR`);
    if (w[3]?.toLowerCase() === "transfer") refuse(`transferring ${repo} is the human's call`);
    const branch = a.fields.filter((f) => f.key === "branch").map((f) => f.value);
    const why = `a contents write to ${repo} needs -f branch=<a feature branch>: without one it commits to the default branch`;
    if (a.input || branch.length !== 1 || !branch[0] || branch[0].startsWith("@") || /[$`]/.test(branch[0] as string)) refuse(why);
    // gh fills {owner}, {repo} and {branch} in a typed field from the cwd's repo and checkout,
    // which the guard cannot read: -F branch={branch} on the default branch writes there
    if (/\{(owner|repo|branch)\}/.test(branch[0] as string)) refuse(`${why}; gh fills a {placeholder} from the checkout, which the guard cannot read`);
    checkBranchWrite(repo, branch[0] as string, ctx, why);
  }
  const m = API_TARGET.exec(ep);
  if (!m) return;
  const repo = `${m[1]}/${m[2]}`;
  if (own(repo)) return;
  if (m[5]) refuse(`locking or unlocking ${repo}#${m[4]} through the API is the human's and colleagues' call`);
  if (m[4] && (a.input || a.fields.some((f) => f.key === "state")))
    refuse(`setting the state of ${repo}#${m[4]} through the API is not allowed; close it with gh pr close, and ${HOW_TO_CLOSE}`);
  if (!m[3]) refuse(`a ${a.method} of the repo ${repo} itself is the human's call`);
}

// A repo's settings, by gh or the REST API. Outside the factory's own repos every one of them is the
// human's: visibility, features, name, who has access, secrets, webhooks, keys, what Actions may do.
// On an --own-repo the rest is allowed, and what cannot be taken back is not: visibility, transfer,
// archiving, deletion. A repo the command does not spell out is nobody's the guard can check.
const SETTINGS_READS: Record<string, Set<string>> = {
  secret: new Set(["list", "ls"]), variable: new Set(["list", "ls", "get"]), "deploy-key": new Set(["list", "ls"]), autolink: new Set(["list", "ls", "view"]),
};
const API_SETTINGS = new RegExp("^repos/([^/]+)/([^/]+)/(?:collaborators|invitations|hooks|keys|topics|autolinks|environments|pages|properties|interaction-limits|" +
  "vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting|immutable-releases|code-scanning/default-setup|tags/protection|" +
  "(?:actions|dependabot|codespaces|agents)/(?:organization-)?(?:secrets|variables|permissions|runners|oidc|cache/(?:usage-policy|retention-limit|storage-limit)))(?:[/?]|$)", "i");
const GQL_SETTINGS = /\b(unarchiveRepository|updateRepository|updateRepositoryWebCommitSignoffSetting|updateTopics|(create|update|delete)Environment)\b/i;
const repoSlug = (r: string) => /^(?:(?:https:\/\/)?github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(r)?.[1] ?? null;

function checkRepoSettings(args: string[], ctx: GuardContext): void {
  const own = (repo: string | null) => repo !== null && ctx.ownRepos.some((r) => r.toLowerCase() === repo.toLowerCase());
  const settings = (repo: string | null, what: string) => {
    if (!own(repo)) refuse(repo === null ? `${what} needs its repo spelled out as owner/name, so the guard can tell whose it is` : `${what}: the settings of ${repo} are the human's`);
  };
  const never = (what: string) => refuse(`${what} is the human's, on every repo`);
  const [g = "", sub = ""] = args;
  if (g === "repo" || g === "secret" || g === "variable") {
    const nested = g === "repo" && (sub === "deploy-key" || sub === "autolink");
    const group = nested ? sub : g;
    const p = parseGh(g === "repo" && sub === "edit" ? "repo edit" : "settings", args.slice(nested || g === "repo" ? 2 : 1));
    if (p.bools.has("help")) return;
    const what = `gh ${g} ${sub}`;
    if (group !== "repo") {
      const verb = p.pos[0];
      if (verb === undefined || SETTINGS_READS[group]?.has(verb)) return;
      if (last(p, "org") !== undefined || p.bools.has("user") || p.bools.has("u")) refuse(`${what}: an organisation's or a user's ${group}s are the human's`);
      return settings(repoSlug(last(p, "repo") ?? ""), nested ? `${what} ${verb}` : what);
    }
    if (["archive", "unarchive", "delete"].includes(sub)) never(what);
    if (sub === "rename") settings(repoSlug(last(p, "repo") ?? ""), what);
    if (sub === "edit") {
      if (last(p, "visibility") !== undefined) never("changing a repo's visibility");
      settings(p.pos.length === 1 ? repoSlug(p.pos[0] as string) : null, what);
    }
    return;
  }
  if (g !== "api") return;
  const p = parseGh("api", args.slice(1));
  const method = apiMethod(p);
  if (method === "GET" || method === "HEAD") return;
  const ep = (p.pos[0] ?? "").replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
  if (/^(orgs|teams)\//i.test(ep)) refuse(`a ${method} to ${ep} changes an organisation, which is the human's`);
  if (/^repositories\//i.test(ep)) refuse("a write to a repo by its number is not allowed: name it as repos/owner/name, so the guard can tell whose it is");
  const named = (m: RegExpExecArray) => (/[{}$`]/.test(`${m[1]}${m[2]}`) ? null : `${m[1]}/${m[2]}`);
  const s = API_SETTINGS.exec(ep);
  if (s) return settings(named(s), `a ${method} to ${ep}`);
  if (/^repos\/[^/]+\/[^/]+\/transfer\/?(\?|$)/i.test(ep)) never("transferring a repo");
  const r = /^repos\/([^/?]+)\/([^/?]+)\/?(?:\?.*)?$/i.exec(ep);
  if (!r) return;
  if (method === "DELETE") never("deleting a repo");
  const keys = fieldsOf(p).map((f) => f.key.toLowerCase());
  if (last(p, "input") !== undefined || keys.some((k) => /[$`]/.test(k))) refuse(`the guard cannot read which settings this ${method} changes: give each as -f or -F name=value`);
  if (keys.some((k) => ["private", "visibility", "archived"].includes(k))) never("changing a repo's visibility, or archiving it,");
  settings(named(r), `a ${method} to ${ep}`);
}

function checkGhProtect(words: string[], ctx: GuardContext): void {
  let args = ghPath(words.slice(1));
  checkGhCommand(args);
  if (args[0] === "api") checkRuleset(args.slice(1), ctx);
  checkRepoSettings(args, ctx);
  // gh issue close, reopen, lock and unlock act on a PR given its number (gh's issue/close.go
  // closes it as a PR), and offline an issue's number cannot be told from a PR's: checked as gh pr
  if (args[0] === "issue" && ["close", "reopen", "lock", "unlock"].includes(args[1] ?? "")) args = ["pr", ...args.slice(1)];
  if (args[0] === "api") checkApiProtect(args.slice(1), ctx);
  if (args[0] === "pr" && args[1] === "update-branch") {
    const repo = ghPrRepo(args);
    if (repo === null) refuse("updating a PR's branch needs an explicit --repo owner/name (or a PR URL) so the guard can confirm whose repo it is");
    const sel = args.slice(2).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""));
    const url = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/.exec(sel[0] ?? "");
    checkPrHeadWrite(repo as string, sel.length === 1 ? (url?.[1] ?? (sel[0] as string)) : "", ctx);
  }
  if (args[0] === "pr" && ["merge", "close", "reopen", "lock", "unlock"].includes(args[1] ?? "")) {
    const repo = ghPrRepo(args);
    if (repo === null) refuse("merging or closing a PR needs an explicit --repo owner/name (or a PR URL) so the guard can confirm whose repo it is");
    const target = (repo as string).toLowerCase();
    // a factory-own repo (lyyti-factory / superfactory): the lead and its assistants may merge or close it.
    if (!ctx.ownRepos.some((r) => r.toLowerCase() === target)) {
      // the lead may merge in the repos named in leadMerges, one PR at the head it names
      // (checkLeadMerge)
      if (args[1] === "merge" && ctx.role === "lead" && (ctx.leadMerges ?? []).some((r) => r.toLowerCase() === target)) {
        checkLeadMerge(args);
        return;
      }
      if (args[1] !== "close") refuse(`${args[1]} of a PR on a product repo is the human's and colleagues' call, always`);
      const n = ghCloseNumber(args, repo as string);
      if (n === null) refuse(`closing a product PR needs its number or URL in the command, one selector and no --delete-branch, so the guard can check it; ${HOW_TO_CLOSE}`);
      if (ctx.role !== "lead") refuse(`closing a product PR is the lead's; ${HOW_TO_CLOSE}`);
      const list = ctx.allowClose ?? workspaceAllowClose(ctx.workspace);
      if (list === undefined) refuse(`the guard found no workspace, so no allow-close list, to check ${repo}#${n} against; ${HOW_TO_CLOSE}`);
      if (!closable(list as string, repo as string, n as number))
        refuse(`${repo}#${n} is not on the allow-close list; ${HOW_TO_CLOSE}`);
    }
  }
  if (args[0] === "pr" && args[1] === "ready" && !args.includes("--undo")) {
    const repo = ghPrRepo(args);
    if (repo === null) refuse(`undrafting a PR needs an explicit --repo owner/name (or a PR URL) so the guard can confirm whose repo it is; undrafting a product-repo PR is ${howToUndraft(ctx)}`);
    const target = (repo as string).toLowerCase();
    // The lead may undraft, on a product repo of the
    // --org; a builder or reviewer still goes through the lead.
    const lead = ctx.role === "lead" && ctx.org !== undefined && target.split("/")[0] === ctx.org.toLowerCase();
    if (!lead && !ctx.ownRepos.some((r) => r.toLowerCase() === target)) refuse(`undrafting a product-repo PR is ${howToUndraft(ctx)}; gh pr ready --undo is fine`);
    // a factory-own repo (lyyti-factory / superfactory): the lead and its assistants may undraft it to merge it.
  }
  if (args[0] === "api" && ghApiWrites(args.slice(1)) && /(pulls\/\d+\/merge|git\/refs|branches\/\S+\/(protection|rename))/.test(args.join(" "))) {
    const rest = args.slice(1).join(" ");
    const del = API_DELETE_BRANCH.exec(rest);
    if (del && !PROTECTED.has((del[4] as string).toLowerCase())) {
      if ((del[2] as string).toLowerCase() !== ctx.org?.toLowerCase()) return;
      const repo = `${del[2]}/${del[3]}`;
      if (ctx.role === "lead" && ctx.ownRepos.some((r) => r.toLowerCase() === repo.toLowerCase())) {
        if ((ctx.isMerged ?? mergedOnGitHub)(repo, del[4] as string)) return;
        refuse(`${del[4]} is not merged into ${repo}'s default branch, so it stays`);
      }
    }
    const rename = API_RENAME_TO_MAIN.exec(rest);
    if (rename && ctx.ownRepos.includes(rename[2] as string)) return;
    refuse("writing merges or refs through the API is not allowed");
  }
}

// A GitHub MCP tool that posts a comment, review body or reply: its body is held to the same rule.
// The GitHub MCP tools that post or edit a comment or review, today's names and the names other
// releases of the server use (create_pull_request_review, add_pull_request_review_comment...).
export const MCP_COMMENT_TOOLS = /^mcp__.+?__(add_issue_comment|create_issue_comment|update_issue_comment|add_reply_to_pull_request_comment|reply_to_pull_request_comment|add_comment_to_pending_review|add_pull_request_review_comment(_to_pending_review)?|create_pull_request_review_comment|update_pull_request_review_comment|update_pull_request_comment|pull_request_review_write|create_pull_request_review|update_pull_request_review|create_pending_pull_request_review|submit_pending_pull_request_review|create_and_submit_pull_request_review)$/i;

// A comment tool's call: its body, and each comments[].body a review carries, must start with the
// marker. The second argument is the tool input, or the body alone.
export function mcpCommentVerdict(tool: string, input: unknown): string | null {
  if (!MCP_COMMENT_TOOLS.test(tool)) return null;
  const tin = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : { body: input };
  const comments = Array.isArray(tin.comments) ? (tin.comments as unknown[]) : [];
  const bodies = [tin.body, ...comments.map((c) => (c !== null && typeof c === "object" ? (c as Record<string, unknown>).body : c))];
  for (const body of bodies) {
    if (typeof body !== "string" || !body.trim()) continue;
    if (!markedBody(body)) return `this comment would read as the human's own: ${COMMENT_HINT}`;
  }
  return null;
}

// The GitHub MCP server's tools reach the same PRs as gh, so the guard sees them too. A read
// passes. A merge, close or undraft is checked as the gh command it equals, a comment must carry
// the marker, and a commit to a branch follows git push's rule for protected branches. Any other
// write, including a tool the server adds later, is refused, and a readonly session writes nothing.
// The hook sees only mcp__<server>__<tool>, so a GitHub tool is known by its tool name whatever its
// server is called; an unknown tool is refused only on a server named like GitHub's, and every
// other server's tools pass.
const MCP_TOOL = /^mcp__(.+?)__(.+)$/;
const MCP_GITHUB_READ = /^(get_\w+|list_\w+|search_\w+|issue_read|pull_request_read)$/;
const MCP_GITHUB_BRANCH_WRITES = new Set(["push_files", "create_or_update_file", "delete_file", "create_branch"]);
const MCP_GITHUB_WRITES = new Set(["create_pull_request", "update_pull_request", "update_pull_request_branch", "issue_write", "sub_issue_write"]);
function checkMcpGithub(tool: string, tin: Record<string, unknown>, ctx: GuardContext): void {
  const [, server = "", name = ""] = MCP_TOOL.exec(tool) ?? [];
  const known = MCP_COMMENT_TOOLS.test(tool) || name === "merge_pull_request" || MCP_GITHUB_BRANCH_WRITES.has(name) || MCP_GITHUB_WRITES.has(name);
  if (!known && (!/github/i.test(server) || MCP_GITHUB_READ.test(name))) return;
  if (ctx.policy === "readonly") refuse(`${name} writes to GitHub, and this session may only read`);
  const str = (k: string) => (typeof tin[k] === "string" ? (tin[k] as string) : "");
  const repo = `${str("owner")}/${str("repo")}`;
  const n = String(tin.pullNumber ?? "");
  if (MCP_COMMENT_TOOLS.test(tool)) {
    const why = mcpCommentVerdict(tool, tin);
    if (why !== null) refuse(why);
  } else if (name === "merge_pull_request") {
    const head = str("expectedHeadSha");
    const method = str("merge_method");
    checkGhProtect(["gh", "pr", "merge", n, "-R", repo, ...(head ? ["--match-head-commit", head] : []), ...(method ? [`--${method}`] : [])], ctx);
  } else if (MCP_GITHUB_BRANCH_WRITES.has(name)) {
    const own = ctx.ownRepos.some((r) => r.toLowerCase() === repo.toLowerCase());
    if (!own) checkBranchWrite(repo, str("branch"), ctx, `pushing to a protected branch (${str("branch")}) is not allowed`);
  } else if (!MCP_GITHUB_WRITES.has(name)) refuse(`${name} is a GitHub MCP write the guard does not know, so it is refused; use gh`);
  if (name === "update_pull_request_branch") checkPrHeadWrite(repo, n, ctx);
  if (name === "update_pull_request") {
    if (tin.state === "closed") checkGhProtect(["gh", "pr", "close", n, "-R", repo], ctx);
    // the PR edit API reopens a closed PR given state=open, as gh pr reopen does
    if (tin.state === "open") checkGhProtect(["gh", "pr", "reopen", n, "-R", repo], ctx);
    if (tin.draft === false) checkGhProtect(["gh", "pr", "ready", n, "-R", repo], ctx);
  }
  // the Issues API closes a PR by its number too, and the guard cannot tell an issue from a PR
  // an issue_write create opens a new issue, whatever its state field says: only an update sets one
  if (name === "issue_write" && tin.method !== "create" && tin.state === "closed") checkGhProtect(["gh", "pr", "close", String(tin.issue_number ?? ""), "-R", repo], ctx);
  if (name === "issue_write" && tin.method !== "create" && tin.state === "open") checkGhProtect(["gh", "pr", "reopen", String(tin.issue_number ?? ""), "-R", repo], ctx);
}

export function mcpVerdict(tool: string, tin: Record<string, unknown>, ctx: GuardContext): string | null {
  startLookups();
  try {
    checkMcpGithub(tool, tin, ctx);
    return null;
  } catch (e) {
    return e instanceof Refused ? e.message : `the guard failed (${(e as Error).message})`;
  }
}

// ---------------------------------------------------------------- read-only allowlist

const PLAIN_READ = new Set(["ls", "cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "wc", "sort", "uniq", "cut", "tr",
  "awk", "jq", "yq", "diff", "comm", "cmp", "file", "stat", "du", "df", "pwd", "cd", "echo", "printf", "true", "false",
  "test", "[", "[[", "which", "whereis", "type", "date", "basename", "dirname", "realpath", "readlink", "md5", "shasum",
  "id", "whoami", "uname", "sw_vers", "hostname", "sleep", "seq", "column", "paste", "join", "nl", "xxd", "strings",
  "tree", "ps", "env", "printenv", "export", "set", "unset", "local", "read", "return", "exit", "break", "continue",
  "shift", "getconf", "git-lfs", "od", "hexdump", "rev", "expand", "unexpand", "fold", "fmt", "look", "bc", "expr", "let",
  "declare", "typeset", "readonly", "alias", "unalias", "hash", "wait", "jobs", "kill", "history", "fc", "ulimit", "umask",
  "tput", "clear", "stty", "tty", "yes", "cal", "uptime", "w", "who", "last", "arch", "sysctl", "nproc", "launchctl",
  "open", "say", "pbcopy", "pbpaste", "plutil", "defaults", "mdfind", "mdls", "sips", "textutil", "iconv", "base64",
  "openssl", "gzip", "gunzip", "zcat", "bzip2", "bunzip2", "xz", "unzip", "zipinfo", "diff3", "sdiff", "vimdiff", "man",
  "apropos", "whatis", "info", "help", "tldr", "curl", "wget", "nc", "dig", "host", "nslookup", "ping", "traceroute",
  "ifconfig", "networksetup", "scutil", "security", "codesign", "spctl", "xcode-select", "xcrun", "swift", "swiftc"]);
// read-only by name, but each of these acts on the machine
const PLAIN_REFUSED = new Set(["kill", "launchctl", "security", "defaults", "networksetup", "open", "say", "pbcopy", "codesign", "spctl", "xcode-select"]);
const TMP_WRITERS = new Set(["mkdir", "touch", "cp", "mv", "rm", "rmdir", "ln", "rsync", "install", "tee", "truncate", "dd", "chmod", "chown", "unzip", "tar", "zip"]);
const INTERPRETERS = new Set(["python", "python3", "node", "deno", "bun", "ruby", "perl", "php", "swift", "lua", "tclsh", "osascript", "applescript",
  "expect", "sqlite3", "psql", "mysql", "redis-cli", "ed", "ex", "vi", "vim", "nvim", "nano", "emacs", "pico", "screen", "tmux"]);

function checkReadonly({ words: raw, writes }: Simple, ctx: GuardContext): void {
  for (const t of writes) if (!writable(t, ctx)) refuse(`redirect to '${t}' writes outside /tmp`);
  let words = stripPrefixes(raw);
  if (!words.length) return;
  let name;
  [name, words] = cmdName(words);
  const args = words.slice(1);
  const flags = flagsOf(args);
  const pos = posOf(args);
  if (name === "git") return checkGitReadonly(words, ctx);
  if (name === "gh") return checkGhReadonly(words);
  if (name === "php" && pos[0] === "artisan" && ["test", "route:list", "about", "config:show", "env", "list", "--version", "inspire"].includes(pos[1] ?? "")) return;
  if (INTERPRETERS.has(name) || SHELLS.has(name)) refuse(`'${name}' can write anything; not allowed in a read-only session`);
  if (name === "sed") {
    if (flags.some((f) => /^-[a-zA-Z]*i.*$/.test(f) || f.startsWith("--in-place"))) refuse("sed -i edits files");
    return;
  }
  if (name === "find") {
    if (args.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a))) refuse("find -delete/-exec is not allowed");
    return;
  }
  if (name === "curl" || name === "wget") {
    if (name === "wget" || flags.some((f) => ["-o", "-O", "--output", "--remote-name", "-T", "--upload-file", "-d", "--data", "--data-binary", "-F", "--form", "-X", "--request"].includes(f) ||
      ["--output=", "--data", "-o", "-X"].some((p) => f.startsWith(p))))
      refuse("downloading to a file or sending data is not allowed");
    return;
  }
  if (TMP_WRITERS.has(name)) {
    if (["tar", "zip", "unzip", "dd"].includes(name)) refuse(`${name} is not allowed in a read-only session`);
    if (["cp", "mv", "install", "rsync", "ln"].includes(name)) {
      // only the destination has to be under /tmp; sources may be anywhere readable
      if (!pos.length) refuse(`${name} without arguments`);
      const dests = pos.length >= 2 ? pos.slice(-1) : pos;
      if (!dests.every((d) => writable(d, ctx)) || pos.some((p) => p.split("/").includes(".."))) refuse(`${name} destination must be under /tmp`);
      if (name === "ln" && !pos.every((p) => writable(p, ctx))) refuse("ln may only create links under /tmp");
      return;
    }
    if (!pos.length || !pos.every((p) => writable(p, ctx))) refuse(`${name} may only touch paths under /tmp`);
    return;
  }
  if (PLAIN_READ.has(name)) {
    if (name === "awk" && pos.some((a) => /(>{1,2}\s*["']|>>|system\s*\()/.test(a))) refuse("awk program writes a file or runs a command");
    if (PLAIN_REFUSED.has(name)) refuse(`${name} is not allowed in a read-only session`);
    return;
  }
  // test and lint runners, read-only invocations only
  if (["--fix", "--write", "--apply", "--fix-dry-run"].some((x) => args.includes(x)) && !args.includes("--check")) refuse("auto-fixing runners edit files; run the check form");
  const p0 = pos[0] ?? "";
  if (name === "npm" && (args[0] === "test" || (args[0] === "run" && ["lint", "check-types", "typecheck", "test", "test:unit", "test:ci", "tsc"].includes(args[1] ?? "")))) return;
  if (name === "npx" && ["jest", "tsc", "eslint", "vitest", "prettier", "cypress"].includes(p0) && (args.includes("--check") || p0 !== "prettier") && !(p0 === "cypress" && pos.includes("run"))) return;
  if (name === "yarn" && ["lint", "test", "check-types", "typecheck", "jest", "tsc"].includes(p0)) return;
  if (name === "pnpm" && ["test", "lint", "check-types"].includes(p0)) return;
  if (["phpstan", "phpunit", "pest", "phplint", "phpcs", "psalm"].includes(name)) return;
  if (name === "pint") {
    if (args.includes("--test")) return;
    refuse("pint rewrites files; use pint --test");
  }
  if (name === "rector") {
    if (args.includes("--dry-run")) return;
    refuse("rector rewrites files; use --dry-run");
  }
  if (name === "composer" && ["show", "validate", "outdated", "licenses", "why", "why-not", "depends", "prohibits", "check-platform-reqs"].includes(p0)) return;
  const pubReads = !(p0 === "pub" && pos.length > 1 && !["deps", "outdated"].includes(pos[1] as string));
  if (name === "flutter" && ["analyze", "test", "doctor", "--version", "pub"].includes(p0) && pubReads) return;
  if (name === "dart" && ((["analyze", "--version", "pub"].includes(p0) && pubReads) ||
    (p0 === "format" && (args.includes("--set-exit-if-changed") || args.includes("--output=none") || (args.includes("-o") && args.includes("none")))))) return;
  if (name === "docker" && p0 === "compose" && pos.length > 1) {
    const tool = pos[3]?.split("/").pop() ?? "";
    if (["ps", "logs", "config", "ls", "top", "images", "version"].includes(pos[1] as string)) return;
    if (pos[1] === "exec" && ["phpunit", "phpstan", "pest", "pint"].includes(tool) && !(tool === "pint" && !args.includes("--test"))) return;
  }
  if (name === "claude" && p0 === "agents") return;
  if (name === "factory" && factoryScheduleSub(words.slice(1)) !== null) {
    const sub = factoryScheduleSub(words.slice(1));
    if (sub && ["list", "show", "status"].includes(sub)) return;
  }
  refuse(`'${chars(words.join(" ")).slice(0, 60).join("")}' is not in the read-only allowlist`);
}

// The script a shell runs: its -c line, or the script file it names. Neither means it reads its
// script from stdin. `-s` reads stdin too, its other words being the script's arguments.
const STDIN_FILES = new Set(["-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
function shellScript(args: string[]): { code?: string; file?: string } {
  let stdin = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") return stdin || args[i + 1] === undefined ? {} : { file: args[i + 1] as string };
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) return { code: args[i + 1] ?? "" };
    if (["-o", "+o", "-O", "+O", "--rcfile", "--init-file"].includes(a)) i++;
    else if (STDIN_FILES.has(a)) return {};
    else if (/^[-+]./.test(a)) stdin ||= /^-[a-zA-Z]*s/.test(a);
    else return stdin ? {} : { file: a };
  }
  return {};
}

// ssh's options that take a value. Its first other word is the host, options may follow the host
// too, and the rest is the command line it runs there.
const SSH_VALUES = "BbcDEeFIiJLlmOoPpQRSWw";
function sshCommand(args: string[]): string {
  let host = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") return args.slice(i + 1 + Number(!host)).join(" ");
    if (/^-./.test(a)) {
      if ([...a.slice(1)].findIndex((c) => SSH_VALUES.includes(c)) === a.length - 2) i++;
    } else if (host) return args.slice(i).join(" ");
    else host = true;
  }
  return "";
}

// The command word, read by its shape: an allowlist, applied to every command word including the
// one after a wrapper. Every other shape is refused:
//  1. A bare name, [A-Za-z0-9._+:-].
//  2. An absolute path, or one under ~/, $HOME/ or ${HOME}/ (unless the line names HOME otherwise).
//  3. A relative path with no .. segment.
// Refused: a glob or brace character, quoted or not ({env,gh,...}, /usr/bin/e?v), any other ~ form
// (~+, ~-, ~user), a variable, a substitution or a backtick, which the shell expands into anything.
//
// Then the program is the file that runs, not its spelling (rsh and slogin are ssh, rbash
// is bash, /usr/lib/git-core/git-push is git push): a bare name is looked up on PATH, a path is the
// file itself, and its realpath's basename names it. gh, git, git-<sub> (as git <sub>), ssh, find and
// the shells are themselves wherever they live; busybox, which is all of them, is refused. Any other
// program is itself (env, nice, xargs, ...) when its file resolves into a system bin dir, and
// otherwise a project script, which runs. A file that is not there is named by its spelling, and a
// relative path on a line that changes directory (cd, pushd, popd, env -C, find -execdir) cannot be
// resolved, so it is named by its spelling too. Returns the words to check, or [] for a script.
const BARE_WORD = /^([\w.+:-]+|\[\[?)$/;
const CHECKED_ANYWHERE = new Set(["gh", "git", "ssh", "find"]);
// the programs stripPrefixes reads as wrappers, or refuses
const WRAPPERS = new Set(["env", "nice", "setsid", "stdbuf", "flock", "timeout", "nohup", ...REFUSED_WRAPPERS]);
function executable(p: string): boolean {
  try {
    accessSync(p, fsConstants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    const p = posix.join(dir || process.cwd(), name);
    if (executable(p)) return p;
  }
  return null;
}
function realFile(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}
// the words a program name stands for when the guard checks it wherever it lives, or null
function anywhere(name: string): string[] | null {
  const n = name.toLowerCase();
  if (n === "busybox") refuse("busybox runs any of its applets (sh, env, find, xargs, ...), which the guard cannot check: run the program itself");
  if (/^git-[\w-]+$/.test(n)) return ["git", n.slice(4)];
  if (CHECKED_ANYWHERE.has(n)) return [n];
  if (SHELLS.has(name)) return [name];
  // the other shells, and a versioned or static file of one (ksh93, mksh-static), read as sh
  return /^(r?ba|da|z|k|mk|lk|tc|c|y|po|a)?sh(\d[\w.]*|-static)?$/.test(n) ? ["sh"] : null;
}
function commandWord(words: string[], ctx: GuardContext): string[] {
  for (;;) {
    let w = words[0];
    if (w === undefined) return words;
    let file: string | null = null;
    // the path as the shell finds it, before any link in its last part is followed
    let where: string | null = null;
    let trusted: boolean;
    const dirs = ctx.binDirs ?? TRUSTED_BIN_DIRS;
    const bare = BARE_WORD.test(w);
    if (bare) {
      where = onPath(w);
      file = where && realFile(where);
      // not on PATH: a builtin, or a program that is not there, named by its spelling
      trusted = file === null;
    } else {
      const cannot = (why: string) => refuse(`the command '${w}' ${why}, which the guard cannot check: run it by its name or its plain path`);
      const home = /^\$(?:HOME|\{HOME\})(\/.*)$/.exec(w);
      if (home) {
        if (ctx.homeAssigned) cannot("is under a HOME this line sets");
        w = `~${home[1]}`;
      }
      if (/[$`]/.test(w)) cannot("runs whatever its variable or substitution holds");
      if (/[*?[\]{}]/.test(w)) cannot("is a glob or a brace expansion");
      if (!w.includes("/")) cannot("is not a plain name");
      if (/^~(?!\/)/.test(w) || w.indexOf("~", 1) >= 0) cannot("uses a ~ form other than ~/");
      const relative = !w.startsWith("/") && !w.startsWith("~");
      if (relative && w.split("/").includes("..")) cannot("climbs out of the project with ..");
      if (relative && ctx.cwdChanged) trusted = true;
      else {
        where = unresolved(w.startsWith("~") ? homedir() + w.slice(1) : w);
        file = realFile(where);
        trusted = file === null && trustedDir(posix.dirname(w), dirs);
      }
    }
    const spelled = posix.basename(w);
    const real = file === null ? spelled : posix.basename(file);
    // A system program is named by where its directory resolves plus its name as written: on
    // ubuntu-26.04 /usr/bin/env is a link to /usr/lib/cargo/bin/coreutils/env. A file
    // outside the bin dirs is a system program too when a bin dir's name of it resolves to it (a link
    // to that env is env); any other file there is named by what it is, or not at all.
    const system = file !== null && (trustedDir(posix.dirname(file), dirs) || [...dirs].some((d) => realFile(`${d}/${real}`) === file));
    if (file !== null) trusted = system || (where !== null && trustedDir(posix.dirname(where), dirs));
    // a system program keeps its spelling unless its file is a wrapper (/tmp/e linked to env is env)
    // git runs the subcommand its argv[0] names, so a git-push linked to git is git push
    const sub = real.toLowerCase() === "git" && /^git-[\w-]+$/i.test(spelled);
    const named = (sub ? anywhere(spelled) : anywhere(real)) ?? anywhere(spelled) ?? (trusted ? [system && WRAPPERS.has(real) ? real : spelled] : null);
    if (named === null) return bare ? words : [];
    const next = stripPrefixes([...named, ...words.slice(1)]);
    // stripPrefixes took nothing off, so this is the command; otherwise read the one after the wrapper
    if (next[0] === named[0] && next.length === named.length + words.length - 1) return next;
    words = next;
  }
}

const ARGV_CHECKED = new Set(["gh", "git", "ssh"]);
// the programs the guard reads specially: an argument naming one starts a check. Builtins (exec,
// eval, source, .) are left out, since a program cannot exec them.
const TRIGGERS = new Set([...ARGV_CHECKED, ...SHELLS, "sh", "busybox", "find", "xargs", "crontab", "at", "batch",
  ...[...WRAPPERS, ...REFUSED_WRAPPERS].filter((w) => !["exec", "eval", "source", "."].includes(w))]);
// whether an argument word, read as a command word, names a program the guard reads specially
function namesChecked(w: string, ctx: GuardContext): boolean {
  if (!BARE_WORD.test(w) && !/^(\/|~\/|\.\/|\$\{?HOME\}?\/)[^\s*?[\]{}`]*$/.test(w)) return false;
  if (TRIGGERS.has((w.split("/").pop() ?? "").toLowerCase())) return true;
  let named: string[];
  try {
    named = commandWord([w], ctx);
  } catch (e) {
    if (e instanceof Refused && /busybox/.test(e.message)) throw e;
    return false;
  }
  // nothing left: a wrapper by another name, which stripPrefixes took off
  if (!named.length) return !KEYWORDS.has(w) && !w.includes("/");
  return TRIGGERS.has((named[0] as string).toLowerCase());
}

// whether words[i] is a string the program runs through sh: tmux's shell-command arguments, and the
// -c of su, runuser and sg
const TMUX_SHELL_CMDS = new Set(["new-session", "new", "new-window", "neww", "split-window", "splitw", "respawn-pane", "respawnp",
  "respawn-window", "respawnw", "run-shell", "run", "if-shell", "if", "pipe-pane", "pipep", "display-popup", "popup"]);
function runsShellString(words: string[], i: number): boolean {
  const name = (words[0] as string).toLowerCase();
  if (name === "tmux") return words.slice(1, i).some((w) => TMUX_SHELL_CMDS.has(w));
  if (["su", "runuser", "sg"].includes(name)) return ["-c", "--command"].includes(words[i - 1] as string) || /^--command=/.test(words[i] as string);
  return false;
}

// the commands in a string, split at shell separators whatever the quoting, that start with a
// program the guard reads specially (after keywords and assignments) and reach gh, git, ssh or a
// shell: each is checked as a line from that word, or by its words when it does not parse. A piece
// that starts with any other word, or reaches none of those (`sudo usermod` in a message), is text.
function checkTriggerPieces(line: string, ctx: GuardContext): void {
  // the program the piece runs, past its wrappers, is gh, git, ssh or a shell
  const reaches = (ws: string[]): boolean => {
    try {
      const n = posix.basename(commandWord(ws, ctx)[0] ?? "").toLowerCase();
      return ARGV_CHECKED.has(n) || SHELLS.has(n) || n === "sh" || n === "busybox";
    } catch {
      return false;
    }
  };
  // what only a real command line can mean is refused; a piece that does not parse, a gh word that
  // is no gh command, ssh with no command, or a $variable command is prose cut from a message
  // (and in a string that does not parse, a shell word with nothing after it, `readKeyboard(sh)`)
  const textual = (check: () => void, cut = false): void => {
    try {
      check();
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (!/^(cannot parse|gh \S+: gh aliases and extensions|ssh with no command|the command '\$)/.test(e.message) &&
        !(cut && /reading its script from a pipe/.test(e.message))) throw e;
    }
  };
  // a string that parses is read by the guard's own parser; any other is split at separators
  let simples: Simple[] | null = null;
  try {
    simples = simpleCommands(tokenize(line));
  } catch {
    simples = null;
  }
  if (simples) {
    for (const simple of simples) {
      const ws = simple.words;
      let k = 0;
      while (k < ws.length && (KEYWORDS.has(ws[k] as string) || /^[A-Za-z_]\w*=/.test(ws[k] as string))) k++;
      if (k >= ws.length || !namesChecked(ws[k] as string, ctx)) continue;
      if (reaches(ws.slice(k))) textual(() => checkProtect({ ...simple, words: ws.slice(k) }, ctx), !simple.piped && !simple.stdin?.length && !simple.reads.length);
    }
    return;
  }
  for (const piece of line.split(/[;&|\n`()]|\$\(/)) {
    const ws = piece.trim().split(/\s+/).filter(Boolean);
    let k = 0;
    while (k < ws.length && (KEYWORDS.has(ws[k] as string) || /^[A-Za-z_]\w*=/.test(ws[k] as string))) k++;
    if (k >= ws.length || !namesChecked(ws[k] as string, ctx)) continue;
    if (!reaches(ws.slice(k))) continue;
    textual(() => {
      try {
        checkCommand(ws.slice(k).join(" "), ctx);
      } catch (e) {
        if (!(e instanceof Refused) || !/^cannot parse/.test(e.message)) throw e;
        checkProtect({ words: ws.slice(k), writes: [], reads: [] }, ctx);
      }
    }, true);
  }
}

// Programs that only ever read their arguments as data. Not man (-P, MANPAGER), less, more, vi,
// awk, sed, find, xargs, tar, rsync, make or docker: each can run a program it is given.
const DATA_ONLY = new Set(["type", "which", "ls", "readlink", "realpath", "stat", "file", "grep", "cat", "head", "tail", "wc", "echo", "printf", "apt-cache", "dpkg-query"]);
function dataOnly(words: string[], raw: string[]): boolean {
  const name = (words[0] as string).toLowerCase();
  if (DATA_ONLY.has(name)) return true;
  // rg runs a program with --pre
  if (name === "rg") return !words.some((w) => /^--pre(-glob)?(=|$)/.test(w));
  // `command -v gh` names gh; stripPrefixes has dropped `command`, so look for it just before
  if (/^-[pvV]*[vV][pvV]*$/.test(name) && raw.length > words.length && raw.slice(raw.length - words.length).every((w, k) => w === words[k]))
    return raw[raw.length - words.length - 1] === "command";
  return false;
}

// the index of docker run's or create's image word, or -1. Only options known to take a value skip
// the next word; any other is read as a flag, so a misread lands on a word that is still scanned.
const DOCKER_VALUE_OPTS = new Set(["-a", "-c", "-e", "-h", "-l", "-m", "-p", "-u", "-v", "-w", "--add-host", "--attach", "--cap-add", "--cap-drop",
  "--cgroupns", "--cidfile", "--cpus", "--cpu-shares", "--device", "--dns", "--entrypoint", "--env", "--env-file", "--gpus", "--group-add", "--hostname",
  "--ipc", "--label", "--label-file", "--log-driver", "--log-opt", "--memory", "--mount", "--name", "--network", "--net", "--pid", "--platform", "--publish",
  "--pull", "--restart", "--runtime", "--security-opt", "--shm-size", "--stop-signal", "--stop-timeout", "--tmpfs", "--ulimit", "--user", "--volume", "--workdir"]);
function dockerImage(words: string[]): number {
  if ((words[0] as string).toLowerCase() !== "docker") return -1;
  let i = ["run", "create"].includes(words[1] ?? "") ? 2 : words[1] === "container" && ["run", "create"].includes(words[2] ?? "") ? 3 : -1;
  if (i < 0) return -1;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === "--") return i + 1;
    if (!w.startsWith("-")) return i;
    if (DOCKER_VALUE_OPTS.has(w)) i++;
  }
  return -1;
}

// For `factory [--workspace <dir>] schedule <verb> ...`: returns the schedule subcommand verb,
// or null when the command is not `factory schedule`.
function factoryScheduleSub(args: string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === "--workspace") { i += 2; continue; }
    if (a.startsWith("--workspace=")) { i += 1; continue; }
    break;
  }
  if (args[i] !== "schedule") return null;
  return args[i + 1] ?? "";
}

// `factory schedule ...` is allowed cleanly in protect mode: prompt text is natural language for
// an agent (not executed by this shell), while a scheduled `--command <shell>` is checked like crontab.
function checkFactorySchedule(words: string[], ctx: GuardContext): void {
  const args = words.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--command" && i + 1 < args.length) {
      checkCommand(args[i + 1] as string, ctx);
      i++;
    } else if (a.startsWith("--command=")) {
      checkCommand(a.slice("--command=".length), ctx);
    }
  }
}

function checkProtect({ words: raw, reads, stdin = [], piped = false, redirected0 = false, upstream = [] }: Simple, ctx: GuardContext): void {
  let words = stripPrefixes(raw);
  words = commandWord(words, ctx);
  if (!words.length) return;
  const name = (words[0] as string).toLowerCase();
  if (name === "factory" && factoryScheduleSub(words.slice(1)) !== null) {
    checkFactorySchedule(words, ctx);
    return;
  }
  if (name === "crontab" || name === "at" || name === "batch") checkScheduled(name, words, [...stdin, ...(piped && !redirected0 ? upstream : [])], ctx);
  // Fail closed on argv: a program the guard does not read as gh, git, ssh or a shell may still run
  // its arguments (ionice, strace, systemd-run, docker exec), so any later word that names one of
  // those, by commandWord's shape and file rule, is checked as a command from there on, and a word
  // holding a command line whose first word names one (watch 'gh pr merge 1', vi -c '!gh ...'), or
  // an option's value that does (--pre=gh), is checked as that line or word. The command word's
  // arguments are skipped only for a program that can never run another (DATA_ONLY), and for docker
  // run's image word.
  if (!ARGV_CHECKED.has(name) && !SHELLS.has(name) && name !== "sh" && !dataOnly(words, raw)) {
    const image = dockerImage(words);
    for (let i = 1; i < words.length; i++) {
      if (i === image) continue;
      const w = words[i] as string;
      // an option's value, --pre=gh, and a line an editor runs, vi -c '!gh pr merge 1'
      const value = /^--?[\w-]+=/.test(w) ? w.slice(w.indexOf("=") + 1) : w;
      const line = value.trim().replace(/^[:!]+/, "");
      // a string a program runs through sh (tmux new 'a; b', su -c) is parsed as a shell line and
      // every command in it checked; one that does not parse is refused. Any other program's string
      // may be code or a message (python3 -c, sed, a commit body), so only the commands in it that
      // start with a program the guard reads specially are checked, each as a shell line.
      if (/\s|[;&|`]/.test(line) && runsShellString(words, i)) checkCommand(line, ctx);
      else if (/[\s;&|`(]/.test(line)) checkTriggerPieces(line, ctx);
      else if (namesChecked(line, ctx)) checkProtect({ words: [line, ...words.slice(i + 1)], writes: [], reads: [], stdin, piped }, ctx);
    }
  }
  if (name === "git") return checkGitProtect(words, ctx);
  if (name === "gh") return checkGhProtect(words, ctx);
  // `bash -c '<script>'` is the script, checked like any other command line, and so is the heredoc or
  // here-string a shell reads as its script. A script file is outside the guard (see the header). A
  // script the guard cannot see, from a pipe or a <( ... ), is refused.
  if (SHELLS.has(name)) {
    const { code, file } = shellScript(words.slice(1));
    if (code !== undefined) return checkCommand(code, ctx);
    if (file !== undefined && !/^[<>]\($/.test(file)) return;
    if (file === undefined && stdin.length) return stdin.forEach((script) => checkCommand(script, ctx));
    if (file === undefined && reads.some((r) => !STDIN_FILES.has(r))) return; // bash < script.sh, a script file
    refuse(`${name} reading its script from a pipe or a <( ... ) cannot be checked: run the commands themselves, or ${name} -c '...'`);
  }
  // the command find runs on each file, up to its `;` or `+`
  if (name === "find")
    for (let i = 1; i < words.length; i++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[i] as string)) continue;
      let j = i + 1;
      while (j < words.length && words[j] !== ";" && words[j] !== "+") j++;
      checkProtect({ words: words.slice(i + 1, j), writes: [], reads: [] }, ctx);
      i = j;
    }
  if (name === "ssh") {
    // with no command, the remote login shell runs what ssh reads on stdin
    const remote = sshCommand(words.slice(1));
    if (remote) checkCommand(remote, ctx);
    else if (stdin.length) stdin.forEach((script) => checkCommand(script, ctx));
    else if (piped || reads.some((r) => r !== "/dev/null"))
      refuse("ssh with no command runs its stdin on the host, which the guard cannot see: give the command, ssh <host> '<command>'");
  }
}

// ---------------------------------------------------------------- secret files
//
// Every role, both policies. A grep's redaction can miss a key, so no command prints a secret
// file's contents, filtered or not. What cannot print it stays allowed: test -f, ls, stat, grep
// -q/-l/-c, writing it by redirect, editing it in place with sed -i, and copying a template into
// it. The stack scripts write .env inside `factory stack up`, which the guard never sees into.

// Committed templates hold no secrets, and builders read them to learn the keys.
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.dist", ".env.template"]);

export function secretFile(p: string): boolean {
  const b = posix.basename(p.replace(/\/+$/, ""));
  if (ENV_TEMPLATES.has(b)) return false;
  return b === ".env" || b.startsWith(".env.") || b === "lyyti-config.php" || b === "auth.json" || b.endsWith(".token");
}

// A glob counts when it could expand to one. A shell's * does not match a leading dot.
const SECRET_SAMPLES = [".env", ".env.local", "lyyti-config.php", "auth.json", "github.token"];
function namesSecret(word: string): boolean {
  const b = posix.basename(word.replace(/\/+$/, ""));
  if (!/[*?[]/.test(b)) return secretFile(word);
  let re: RegExp | null;
  try {
    re = new RegExp(`^${b.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  } catch {
    re = globRegex(b);
  }
  // A glob that matches nothing reaches the command as it was typed.
  if (re === null) return secretFile(word);
  return SECRET_SAMPLES.some((x) => (!x.startsWith(".") || b.startsWith(".")) && re.test(x));
}

// The shell's reading of a glob, for the words the translation above cannot compile: a grep pattern
// such as `stacks\[` or `[^-+]`. A backslash quotes the next character, a `[` with no closing `]` is
// literal, and `!` or `^` first negates a bracket. null when a bracket's range is out of order, which
// matches nothing.
function globRegex(glob: string): RegExp | null {
  const lit = (c: string) => (/\w/.test(c) ? c : `\\${c}`);
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "\\" && i + 1 < glob.length) {
      out += lit(glob[++i] as string);
      continue;
    }
    if (c === "*" || c === "?") {
      out += c === "*" ? ".*" : ".";
      continue;
    }
    if (c === "[") {
      const neg = glob[i + 1] === "!" || glob[i + 1] === "^";
      let j = i + 1 + Number(neg) + Number(glob[i + 1 + Number(neg)] === "]");
      while (j < glob.length && glob[j] !== "]") j += glob[j] === "\\" ? 2 : 1;
      if (j < glob.length) {
        const body = [...glob.slice(i + 1 + Number(neg), j).replace(/\\(.)/g, "$1")];
        out += `[${neg ? "^" : ""}${body.map((x, k) => (x === "-" && k > 0 && k < body.length - 1 ? "-" : lit(x))).join("")}]`;
        i = j;
        continue;
      }
    }
    out += lit(c);
  }
  try {
    return new RegExp(`^${out}$`);
  } catch {
    return null;
  }
}

// A path named inside an interpreter's code, `open('.env')`; `process.env.X` is not one.
const SECRET_IN_CODE = /(^|[^\w.])(\.env(\.[\w-]+)?|lyyti-config\.php|auth\.json|[\w-]+\.token)(?![\w.-])/;

// Commands that print what they read, or hand it to something that will.
const PRINTERS = new Set(["cat", "tac", "head", "tail", "less", "more", "most", "bat", "nl", "od", "xxd", "hexdump", "strings", "base64",
  "cut", "sort", "uniq", "awk", "gawk", "sed", "grep", "egrep", "fgrep", "rg", "ag", "ack", "jq", "yq", "paste", "column", "fold", "fmt",
  "rev", "tr", "iconv", "diff", "sdiff", "diff3", "vimdiff", "comm", "join", "view", "vi", "vim", "nvim", "nano", "emacs", "pico", "ed", "ex",
  "plutil", "openssl", "gzip", "zcat", "tee", "dd", "envsubst", "pbcopy"]);
// A shell's -c line is parsed as a command line of its own, so only these are read as code.
const CODE_RUNNERS = new Set(["python", "python3", "node", "deno", "bun", "ruby", "perl", "php", "osascript", "lua", "tclsh"]);
// grep/rg flags whose output carries no line of the file: quiet, names only, counts.
const GREP_SILENT = /^-([a-zA-Z]*[qlLc][a-zA-Z]*)$|^--(quiet|silent|files-with-matches|files-without-match|count)$/;

function checkSecrets({ words: raw, reads }: Simple): void {
  const secret = (w: string) => namesSecret(w);
  for (const r of reads) if (secret(r)) refuse(`reading ${r} into a command prints a secret; check it is set with grep -q instead`);
  const words = raw.filter((w) => !/^\w+=/.test(w));
  if (!words.length) return;
  const name = posix.basename(words[0] as string);
  const args = words.slice(1);
  const named = args.filter((a) => !a.startsWith("-") && secret(a));
  if (CODE_RUNNERS.has(name) && args.some((a) => SECRET_IN_CODE.test(a) && !ENV_TEMPLATES.has(posix.basename(a))))
    refuse(`${name} with a secret file in its code could print it; check the key with grep -q instead`);
  if (!named.length) return;
  const file = named[0] as string;
  const why = `${file} holds secrets, and ${name} would print them. Check a key is set with \`grep -q '^KEY=' ${file} && echo set\``;
  if (["grep", "egrep", "fgrep", "rg", "ag"].includes(name)) {
    if (args.some((a) => GREP_SILENT.test(a))) return;
    refuse(why);
  }
  if (name === "sed") {
    if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")) && !args.some((a) => a === "-n" || /(^|;)\s*\d*,?\d*\s*[pw]\b/.test(a)))
      return; // edited in place, nothing printed
    refuse(why);
  }
  if (["cp", "mv", "ln", "install", "rsync"].includes(name)) {
    const pos = args.filter((a) => !a.startsWith("-"));
    if (pos.length >= 2 && secret(pos[pos.length - 1] as string)) return; // into another secret file
    if (pos.slice(0, -1).some(secret)) refuse(`copying ${file} out to a file that is not a secret one exposes it to the next reader`);
    return;
  }
  if (PRINTERS.has(name) || CODE_RUNNERS.has(name)) refuse(why);
}

// ---------------------------------------------------------------- the hook

// The body starts on the line after the one holding <<DELIM, whatever else is on that line, and
// ends at a line that is the delimiter (after tabs, for <<-). The delimiter is any word, END-DATA
// as well as EOF, quoted in whole or in part (<<EN'D-DATA' ends at END-DATA). With any part quoted
// the body is text; unquoted, bash runs each $(...) and `...` in it.
const HEREDOC_OPEN = /(?<!<)<<(-?)[ \t]*((?:[^\s'"<>;&|()\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+)/g;
interface Heredoc { start: number; head: number; rest: string; body: string; quoted: boolean; end: number }
// Whether text[at] is shell code: not in a comment, where an unquoted # at the start of a word runs
// to the end of its line, nor inside quotes, where `<<EOF` is text (`echo '<<EOF'` opens no
// heredoc, and the lines after it are commands). A $( inside double quotes is code again, as in
// --body "$(cat <<'EOF' ... EOF)", until its ).
function isCode(text: string, at: number): boolean {
  // what each open level is: a quote, a $( or ( of code, or the line
  const stack: string[] = [""];
  let comment = false;
  for (let i = 0; i < at; i++) {
    const c = text[i] as string;
    const top = stack[stack.length - 1] as string;
    if (comment) {
      if (c === "\n") comment = false;
    } else if (top === "'") {
      if (c === "'") stack.pop();
    } else if (c === "\\") i++;
    else if (top === '"') {
      if (c === '"') stack.pop();
      else if (c === "$" && text[i + 1] === "(") {
        stack.push("(");
        i++;
      }
    } else if (c === "'" || c === '"') stack.push(c);
    else if (c === "(") stack.push("(");
    else if (c === ")" && stack.length > 1) stack.pop();
    else if (c === "#" && (i === 0 || /[\s;&|()<>]/.test(text[i - 1] as string))) comment = true;
  }
  return !comment && !["'", '"'].includes(stack[stack.length - 1] as string);
}
function nextHeredoc(text: string, from: number): Heredoc | null {
  HEREDOC_OPEN.lastIndex = from;
  for (let m = HEREDOC_OPEN.exec(text); m; m = HEREDOC_OPEN.exec(text)) {
    // \<<EOF is a < and a <EOF: an escaped first < opens no heredoc
    if (/(^|[^\\])(\\\\)*\\$/.test(text.slice(Math.max(0, m.index - 64), m.index))) continue;
    if (!isCode(text, m.index)) continue;
    const word = m[2] as string;
    const delim = word.replace(/\\(.)|'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_, e?: string, sq?: string, dq?: string) =>
      e ?? sq ?? (dq ?? "").replace(/\\([$`"\\\n])/g, "$1"));
    const head = m.index + m[0].length;
    const nl = text.indexOf("\n", head);
    if (nl < 0) return null;
    const quoted = /['"\\]/.test(word);
    let at = nl + 1;
    while (at <= text.length) {
      let eol = text.indexOf("\n", at);
      let line = text.slice(at, eol < 0 ? text.length : eol);
      // with the delimiter unquoted, bash joins a line ending in \ to the next before it compares
      // (EO\ and F end the body at EOF)
      while (!quoted && eol >= 0 && /(^|[^\\])(\\\\)*\\$/.test(line)) {
        const next = text.indexOf("\n", eol + 1);
        line = line.slice(0, -1) + text.slice(eol + 1, next < 0 ? text.length : next);
        eol = next;
      }
      // the whole line is the delimiter: `EOF ` with a trailing space is still body
      if ((m[1] ? line.replace(/^\t+/, "") : line) === delim)
        return { start: m.index, head, rest: text.slice(head, nl), body: text.slice(nl + 1, Math.max(nl + 1, at - 1)), quoted, end: eol < 0 ? text.length : eol + 1 };
      if (eol < 0) break;
      at = eol + 1;
    }
    // no closing line: the lines stay and are read as commands, which over-checks
  }
  return null;
}

// What echo or printf prints, or null for any other command. Only \\n, \\t and \\\\ are read, and
// only %s, %d and %%: any other escape (\\x67, \\147, \\c) in echo's words or printf's format, or
// any other format (%.2s, %b), is UNREADABLE, which a pipe into crontab, at or batch refuses.
const UNREADABLE = "\u0000unreadable";
function printedText(words: string[]): string | null {
  const name = posix.basename(words[0] ?? "");
  const esc = (t: string): string | null =>
    /\\[^nt\\]|\\$/.test(t.replace(/\\\\/g, "")) ? null : t.replace(/\\(n|t|\\)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : "\\"));
  if (name === "echo") {
    let i = 1;
    while (/^-[neE]+$/.test(words[i] ?? "")) i++;
    return esc(words.slice(i).join(" ")) ?? UNREADABLE;
  }
  if (name === "printf") {
    // `printf -- FORMAT`: the -- ends the options and is not the format
    if (words[1] === "--") words = [words[0] as string, ...words.slice(2)];
    const fmt = words[1];
    if (fmt === undefined) return "";
    if (fmt.replace(/%%|%[sd]/g, "").includes("%")) return UNREADABLE;
    const lit = fmt.split(/(%%|%[sd])/);
    if (lit.some((piece, x) => x % 2 === 0 && esc(piece) === null)) return UNREADABLE;
    const args = words.slice(2);
    let out = "";
    do {
      // an argument is printed as it is: printf reads escapes only in the format and %b
      out += lit.map((piece, x) => (x % 2 === 0 ? esc(piece) : piece === "%%" ? "%" : (args.shift() ?? ""))).join("");
    } while (args.length && lit.length > 1 && lit.some((piece, x) => x % 2 === 1 && piece !== "%%"));
    return out;
  }
  return null;
}

// crontab, at and batch run the commands on their stdin later: each is checked now. A cron line is
// its command after the five time fields or an @word, up to the first unescaped % (cron's stdin); a
// blank line, a # comment and a VAR=value line are not commands, and any other line is checked whole.
// A file they read instead is outside the guard (see the header).
function checkScheduled(name: string, words: string[], texts: string[], ctx: GuardContext): void {
  let file = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i] as string;
    if (name === "crontab") {
      if (w === "-u") i++;
      else if (/^-[lrei]+$/.test(w)) return; // list, remove, edit: nothing is read from stdin
      else if (w !== "-" && !w.startsWith("-")) file = true;
    } else {
      if (/^-[qtfm]*[qtf]$/.test(w)) {
        if (w.endsWith("f")) file = true;
        i++;
      } else if (/^-[a-zA-Z]*[lrdc]/.test(w) && w.startsWith("-")) return; // list, remove, cat a job
      else if (w.startsWith("-") && /f/.test(w)) file = true;
    }
  }
  if (file) return;
  for (const text of texts) {
    if (text === UNREADABLE) refuse("what printf prints here cannot be read: write the line plainly");
    if (name !== "crontab") {
      checkCommand(text, ctx);
      continue;
    }
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || /^[A-Za-z_]\w*\s*=/.test(line)) continue;
      const m = /^@\w+\s+(.*)$/s.exec(line) ?? /^(?:\S+\s+){5}(.*)$/s.exec(line);
      const command = m ? (m[1] as string).replace(/(^|[^\\])%.*$/s, "$1") : line;
      checkCommand(command, ctx);
    }
  }
}

// The command lines of the $(...) and `...` in an unquoted heredoc's body, which bash runs as it reads
// it; $((...)) is arithmetic, and only what it substitutes runs.
function bodySubstitutions(body: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") i++;
    else if (c === "`") {
      let j = i + 1;
      while (j < body.length && body[j] !== "`") j += body[j] === "\\" ? 2 : 1;
      if (j >= body.length) refuse("cannot parse quoting (No closing backtick)");
      out.push(body.slice(i + 1, j).replace(/\\([`$\\])/g, "$1"));
      i = j;
    }
    else if (c === "$" && body[i + 1] === "(") {
      let depth = 0;
      let q = "";
      let j = i + 1;
      for (; j < body.length; j++) {
        const d = body[j] as string;
        if (d === "\\" && q !== "'") j++;
        else if (q) { if (d === q) q = ""; }
        else if (d === "'" || d === '"') q = d;
        else if (d === "(") depth++;
        else if (d === ")" && --depth === 0) break;
      }
      if (j >= body.length) refuse("cannot parse quoting (No closing parenthesis)");
      const inner = body.slice(i + 2, j);
      if (/^\(.*\)$/s.test(inner)) out.push(...bodySubstitutions(inner.slice(1, -1)));
      else out.push(inner);
      i = j;
    }
  }
  return out;
}

// A line with each heredoc's body taken out and kept by its number, which takes the delimiter's
// place after its own `<<`; and the command lines an unquoted body's substitutions run.
function heredocsOut(cmd: string): { text: string; bodies: string[]; runs: string[] } {
  let text = cmd;
  const bodies: string[] = [];
  const runs: string[] = [];
  for (let h = nextHeredoc(text, 0); h; h = nextHeredoc(text, h.start + 1)) {
    if (!h.quoted) runs.push(...bodySubstitutions(h.body));
    const header = `<< HEREDOC${bodies.push(h.body) - 1}${h.rest}`;
    text = text.slice(0, h.start) + header + "\n" + text.slice(h.end);
  }
  return { text, bodies, runs };
}

// The words of each simple command a line runs, as the guard reads the line: at its control
// operators, inside $(...), <(...), >(...), backticks and heredoc bodies, and what a $((...))
// substitutes. Throws on a line that does not parse.
export function lineCommands(line: string): string[][] {
  const { text, bodies, runs } = heredocsOut(line);
  const out = simpleCommands(tokenize(text), bodies, "pass").map((c) => c.words).filter((w) => w.length);
  for (const body of [...runs, ...backtickBodies(text)]) out.push(...lineCommands(body));
  return out;
}

function checkCommand(cmd: string, ctx: GuardContext): void {
  if (!ctx.homeAssigned && /\bHOME\b/.test(cmd.replace(/\$\{?HOME\b/g, ""))) ctx = { ...ctx, homeAssigned: true };
  if (!ctx.cwdChanged && /(^|[^\w.-])(cd|pushd|popd)\b|\s-(execdir|okdir)\b|\s--chdir\b|\benv\b[^;&|\n]*\s-[A-Za-z]*C/.test(cmd)) ctx = { ...ctx, cwdChanged: true };
  // heredocs: keep the header, drop the body so its lines are not parsed as commands. The newline
  // after the closing delimiter stays: without it the next line was read as the header's arguments.
  // Each body is kept by its number, which takes the delimiter's place after its own `<<`, so the
  // body is the stdin of the command that opens it (`bash < x.sh <<'E' | cat`).
  const { text, bodies, runs } = heredocsOut(cmd);
  for (const body of runs) checkCommand(body, ctx);
  // the comment rule, over the whole line so a cd before a gh is seen (readonly refuses gh writes)
  if (ctx.policy !== "readonly" && namesGh(cmd)) checkComments(cmd);
  const pipe = pipeTracker();
  for (const simple of simpleCommands(tokenize(text), bodies)) {
    pipe(simple, printedText(stripPrefixes(simple.words)));
    checkSecrets({ ...simple, words: stripPrefixes(simple.words) });
    if (ctx.policy === "readonly") checkReadonly(simple, ctx);
    else checkProtect(simple, ctx);
  }
}

type Takes = "req" | "opt" | "none";

// The wrappers a command can run behind, and their short options as each tool's getopt string has
// them (a: takes a value, attached or the next word; a:: only an attached one): sudo 1.9, GNU
// coreutils (env's a: is 9's), findutils and time, and bash's exec and command. A group is read as
// getopt reads it: the first letter with a value takes the rest of the word, or the next word when
// nothing is attached (sudo -nu root gh, timeout -vs KILL 5 gh, exec -ca x gh).
const getopts = (spec: string): Record<string, Takes> => {
  const out: Record<string, Takes> = {};
  for (const m of spec.matchAll(/([^:])(:{0,2})/g)) out[m[1] as string] = m[2] === ":" ? "req" : m[2] === "::" ? "opt" : "none";
  return out;
};
const WRAPPER_SHORT: Record<string, Record<string, Takes>> = {
  sudo: getopts("Aa:BbC:c:D:Eeg:Hh::iKklNnPp:R:r:SsT:t:U:u:Vv"),
  xargs: getopts("0a:d:E:e::I:i::L:l::n:oP:prs:tx"),
  env: getopts("a:C:iS:u:v0"),
  timeout: getopts("k:s:v"),
  nice: getopts("n:"),
  nohup: {}, time: getopts("af:o:pqvV"), exec: getopts("a:cl"), command: getopts("pvV"), builtin: {},
  stdbuf: getopts("i:o:e:"),
};

// One short-option word of a wrapper, as getopt reads it: whether it takes the next word, and
// whether it has a letter the wrapper's table does not (which the tool refuses; this cannot tell
// what it was meant to be).
function shortOption(name: string, o: string): { next: boolean; unknown: boolean } {
  const table = WRAPPER_SHORT[name] ?? {};
  for (let j = 1; j < o.length; j++) {
    const t = table[o[j] as string];
    if (t === undefined) return { next: false, unknown: true };
    if (t !== "none") return { next: t === "req" && j + 1 === o.length, unknown: false };
  }
  return { next: false, unknown: false };
}

// Whether the words after an option this cannot read may run gh: gh or a shell by name, a word that
// names gh, or one from a variable or a substitution before what looks like a comment write
// (sudo --frob x $G pr comment).
const mayRunGh = (rest: string[]): boolean =>
  rest.some((x, k) =>
    x === "gh" || SHELLS.has(posix.basename(x.replace(/^\\/, "")).toLowerCase()) || namesGh(x) ||
    (dynamicWord(x) && writeAfter(rest.slice(k + 1))));
// Whether what follows a word this cannot read may be a comment write, the word being any words at
// all: G="gh pr"; $G comment 5 splits to gh pr comment 5, so the word may end in pr, issue or api.
const writeAfter = (rest: string[], line = ""): boolean =>
  (line !== "" && looksLikeWrite([line])) || looksLikeWrite(rest) || ["pr", "issue", "api"].some((g) => looksLikeWrite([g, ...rest]));
// A word bash makes from a variable or a substitution ($G, ${G}, $(...), `...`) that lineValues
// could not resolve, which this cannot read.
const dynamicWord = (w: string): boolean => /\$[A-Za-z_{(0-9@*#?!$-]|`/.test(w);

// Whether words a command this cannot read gets look like a comment write, wherever they stand (a
// -c script's included): what checkCommentWrite checks, pr or issue comment or review, a --comment
// on close or reopen, and api with a body field, a comment or review mutation, or a method other
// than GET on a comment route. A PR's own body (create, edit) is no comment to this rule. A read is
// let through, so a $G that is gh after all only ever reads (1,143 real reads
// refused when every such word was).
function looksLikeWrite(rest: string[]): boolean {
  const t = rest.flatMap((w) => w.split(/[\s;&|()'"`]+/)).filter(Boolean);
  return t.some((w, k) => {
    const after = t.slice(k + 1);
    if (w === "pr" || w === "issue") {
      let j = 0;
      while ((after[j] ?? "").startsWith("-")) j += /^(-R|--repo)$/.test(after[j] as string) ? 2 : 1;
      const sub = after[j];
      const flags = after.slice(j + 1);
      if (sub === "comment" || sub === "review") return true;
      if (sub === "close" || sub === "reopen") return flags.some((f) => /^(-c|--comment)(=|$)/.test(f) || /^-c./.test(f));
      return false;
    }
    if (w !== "api") return false;
    // a field that is a comment's body (body=, comments[][body]=), --input, or a GraphQL mutation
    // that adds or edits a comment or a review; a query, a commit message or a label is no comment
    if (after.some((f) => /^(-[fF]|--(raw-)?field=)?(\w*\[\]\[)?body\]?=/.test(f) || /^--input(=|$)/.test(f))) return true;
    if (after.some((f) => /(add|update)\w*(Comment|Review)|submitPullRequestReview/i.test(f))) return true;
    // a GraphQL query read from a file is not seen, so it may be a mutation
    if (after.includes("graphql") && after.some((f, i) => /^(-F|--field=)query=@/.test(f) || (/^query=@/.test(f) && /^(-F|--field)$/.test(after[i - 1] ?? ""))))
      return true;
    const m = after.findIndex((f) => /^(-X|--method)(=|$)/.test(f) || /^-X./.test(f));
    if (m < 0) return false;
    const f = after[m] as string;
    const method = (/^(-X|--method)$/.test(f) ? after[m + 1] ?? "" : f.replace(/^(-X|--method=)/, "")).toUpperCase();
    // the endpoint is the first word that is no flag and no flag's value, as gh reads it: a field's
    // value (-f sha="$MAIN") is no route
    let e = 0;
    while (e < after.length && (after[e] as string).startsWith("-"))
      e += /^(-[XHfFqtp]|--(method|header|field|raw-field|jq|template|input|preview|hostname|cache))$/.test(after[e] as string) ? 2 : 1;
    return method !== "GET" && commentRoute(after[e] ?? "");
  });
}

// Variables this line's words can be read through: one the line sets once, on its own (G=gh; $G),
// to a value of plain path letters, and a directory the session's environment sets (HOME, PWD,
// CLAUDE_JOB_DIR and the like), read as a path by its basename, when the line never names it bare
// (no HOME=, export HOME, read HOME, for HOME in). A value with a blank or a glob bash would split
// or expand, and a name set twice or set any other way, stays unread.
const ENV_DIRS = ["HOME", "PWD", "OLDPWD", "TMPDIR", "CLAUDE_JOB_DIR", "CLAUDE_PROJECT_DIR", "XDG_RUNTIME_DIR"];
// A name the line sets twice is read only when its values are the same but for the first word's
// directory, one program by its basename (G=~/.local/bin/gh; [ -x $G ] || G=~/agents/bin/gh), as
// which one bash runs depends on the path taken (G="gh pr view"; G="gh pr comment"). A value with
// blanks is read as the words bash splits it into (P="node $CLAUDE_JOB_DIR/tmp/p.mjs"; $P ...).
// `named` is whether the line names a variable this could not read, bare (G=$(...), read G, for G
// in).
function lineValues(text: string, sims: Simple[]): { vals: Map<string, string>; named: (n: string) => boolean } {
  const bare = (n: string) => (text.match(new RegExp(`(?<![\\w$])(?<!\\$\\{)${n}(?!\\w)`, "g")) ?? []).length;
  const vals = new Map<string, string>();
  for (const n of ENV_DIRS) if (bare(n) === 0) vals.set(n, `/${n}`);
  const isSet = (sim: Simple) => sim.words.length > 0 && sim.words.every((w) => /^[A-Za-z_]\w*=/.test(w));
  const seen = new Map<string, string[]>();
  const same = (a: string, b: string) => {
    const [x = "", ...xs] = a.trim().split(/\s+/);
    const [y = "", ...ys] = b.trim().split(/\s+/);
    return posix.basename(x) === posix.basename(y) && xs.join(" ") === ys.join(" ");
  };
  for (const sim of sims) {
    if (!isSet(sim)) continue;
    for (const w of sim.words) {
      const n = w.slice(0, w.indexOf("="));
      const vs = [...(seen.get(n) ?? []), resolveWord(w.slice(n.length + 1), vals)];
      seen.set(n, vs);
      if (!ENV_DIRS.includes(n) && bare(n) === vs.length && vs.every((v) => /^[\w@%+=:,./~ \t-]*$/.test(v) && same(v, vs[0] as string)))
        vals.set(n, vs[vs.length - 1] as string);
      else vals.delete(n);
    }
  }
  return { vals, named: (n: string) => bare(n) > 0 && !vals.has(n) };
}
// A word with each $N and ${N} lineValues read put in; any other stays as written.
const resolveWord = (w: string, vals: Map<string, string>): string =>
  w.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (m, a?: string, b?: string) => vals.get((a ?? b) as string) ?? m);

// Each wrapper's long options, from the tools themselves (GNU coreutils, findutils and time, sudo
// 1.9; env's --argv0 is coreutils 9's), by how each takes a value: req as --o=V or --o V, opt only as
// --o=V (`xargs --max-lines gh` runs gh), none not at all. exec, command and builtin
// are bash's and have none. Like getopt_long, longOption reads a unique prefix as its option
// (--max-a is --max-args, timeout --sig is --signal); one it cannot read, unknown or ambiguous, is null.
const longs = (req: string[], opt: string[], none: string[]): Record<string, Takes> =>
  Object.fromEntries([...req.map((o) => [o, "req"]), ...opt.map((o) => [o, "opt"]), ...[...none, "help", "version"].map((o) => [o, "none"])].map(([o, t]) => [`--${o}`, t as Takes]));
const WRAPPER_LONG: Record<string, Record<string, Takes>> = {
  sudo: longs(["chdir", "chroot", "close-from", "command-timeout", "group", "host", "other-user", "prompt", "role", "type", "user"], ["preserve-env"],
    ["askpass", "background", "bell", "edit", "list", "login", "non-interactive", "preserve-groups", "remove-timestamp", "reset-timestamp", "set-home", "shell", "stdin", "validate"]),
  xargs: longs(["arg-file", "delimiter", "max-args", "max-chars", "max-procs", "process-slot-var"], ["eof", "max-lines", "replace"],
    ["null", "interactive", "no-run-if-empty", "exit", "verbose", "show-limits", "open-tty"]),
  env: longs(["unset", "chdir", "split-string", "argv0"], ["block-signal", "default-signal", "ignore-signal"], ["ignore-environment", "null", "list-signal-handling", "debug"]),
  timeout: longs(["kill-after", "signal"], [], ["foreground", "preserve-status", "verbose"]),
  nice: longs(["adjustment"], [], []),
  nohup: longs([], [], []),
  time: longs(["format", "output"], [], ["append", "portability", "quiet", "verbose"]),
  stdbuf: longs(["input", "output", "error"], [], []),
  exec: {}, command: {}, builtin: {},
};
function longOption(name: string, o: string): string | null {
  const table = WRAPPER_LONG[name] ?? {};
  const eq = o.indexOf("=");
  const k = eq < 0 ? o : o.slice(0, eq);
  const hits = k in table ? [k] : Object.keys(table).filter((n) => n.startsWith(k));
  return hits.length === 1 ? (hits[0] as string) + (eq < 0 ? "" : o.slice(eq)) : null;
}
// Whether a wrapper's long option, read whole by longOption, takes the next word as its value.
const takesNext = (name: string, o: string): boolean => WRAPPER_LONG[name]?.[o] === "req";

// An env option as getopt reads it: the -S/--split-string value it carries (taking the next word when
// none is attached), null for another option it has read whole (-u NAME, -iC dir), undefined for
// one left to the generic reading.
function envSplit(o: string, nextWord: () => string | undefined): string | null | undefined {
  if (o === "--split-string") return nextWord() ?? "";
  if (o.startsWith("--split-string=")) return o.slice(15);
  if (o.startsWith("--") || !/^-[^-]/.test(o)) return undefined;
  for (let j = 1; j < o.length; j++) {
    const c = o[j] as string;
    if (c === "S") return j + 1 < o.length ? o.slice(j + 1) : nextWord() ?? "";
    if (c === "u" || c === "C") {
      if (j + 1 === o.length) nextWord();
      return null;
    }
  }
  return null;
}

// The words from the command a simple command runs: past shell keywords, VAR=value words and the
// wrappers above with their options (timeout's duration too). `echo gh pr comment` runs echo.
function commandWords(words: string[], via: { name: string; opts: string[] }[] = []): string[] {
  let i = 0;
  const assignment = (w: string | undefined) => w !== undefined && /^[A-Za-z_]\w*=/.test(w);
  while (i < words.length) {
    const w = words[i] as string;
    // case WORD in, for NAME in WORDS, select and [[ ... ]] run no command of their own: a $o there
    // is a word tested, not one run (case "$st" in ...)
    if (w === "case" || w === "for" || w === "select" || w === "[[") return [];
    if (KEYWORDS.has(w) || assignment(w)) {
      i++;
      continue;
    }
    const name = posix.basename(w.replace(/^\\/, "")).toLowerCase();
    if (!WRAPPER_SHORT[name]) return words.slice(i);
    const seen: string[] = [];
    via.push({ name, opts: seen });
    i++;
    // env's lone - is its -i
    while (i < words.length && (words[i] as string).startsWith("-") && (words[i] !== "-" || name === "env")) {
      let o = words[i] as string;
      // nice -NUM and --NUM (a negative one) are its adjustment
      if (name === "nice" && /^-[-+]?\d+$/.test(o)) {
        seen.push(o);
        i++;
        continue;
      }
      if (o.startsWith("--") && o !== "--") {
        // a long option this cannot read might take the next word or not, so what runs after it is
        // not known: refused if gh or a shell may (timeout --sig KILL 5 gh, sudo --us)
        const read = longOption(name, o);
        if (read === null && mayRunGh(words.slice(i + 1))) refuse(`${name} ${o}: an option this cannot read, so whether it runs gh cannot be checked`);
        o = read ?? o;
      }
      const short = o.startsWith("--") ? null : shortOption(name, o);
      if (short?.unknown && mayRunGh(words.slice(i + 1))) refuse(`${name} ${o}: an option this cannot read, so whether it runs gh cannot be checked`);
      seen.push(o);
      i++;
      if (o === "--") break;
      // env -S splits its value into the command and its first arguments
      if (name === "env") {
        const split = envSplit(o, () => words[i++]);
        if (split === null) continue;
        if (split !== undefined) return commandWords([...tokenize(split).map((k) => k.t), ...words.slice(i)], via);
      }
      // `command -v gh` and `command -V gh` look a name up and run nothing
      if (name === "command" && /^-[pvV]*[vV][pvV]*$/.test(o)) return [];
      if (short ? short.next : takesNext(name, o)) seen.push(words[i++] as string);
    }
    if (name === "timeout") i++;
    while ((name === "env" || name === "sudo") && assignment(words[i])) i++;
  }
  return [];
}

// What a pipe carries: in each scope from the line inward, what was printed there since its last cut,
// up to where the next scope inward opened (a group's stdin is what was piped into it). Called on each
// simple command in order with what it prints; sets a piped one's upstream.
function pipeTracker(): (simple: Simple, printed: string | null) => void {
  const said: string[] = [];
  const opened = new Map<number, number>([[0, 0]]);
  const cut = new Map<number, number>([[0, 0]]);
  return (simple, printed) => {
    const path = simple.scope ?? [0];
    for (const id of simple.cuts ?? []) cut.set(id, said.length);
    for (const id of path) if (!opened.has(id)) [opened, cut].forEach((m) => m.set(id, said.length));
    if (simple.piped) simple.upstream = path.flatMap((id, k) => said.slice(cut.get(id) ?? 0, k + 1 < path.length ? opened.get(path[k + 1] as number) : said.length));
    // a command piped text it does not print, sed or tr, passes on what this cannot read, not that
    // text (printf '...' | sed 's/Written by agent/x/' | sh)
    if (printed !== null) said.push(printed);
    else if (simple.piped && simple.upstream?.length) said.push(UNREADABLE);
  };
}

// What a command's stdin can be, of what the line shows: its heredocs and here-strings, and what echo
// and printf print earlier in a pipe. Printed text with an escape this cannot read is refused, as
// what gh or a shell is given from it cannot be checked (printf '\147h pr comment ...' | sh).
function shownInput(s: Simple, into: string): string[] {
  const out = [...(s.stdin ?? []), ...(s.piped && !s.redirected0 ? (s.upstream ?? []) : [])];
  if (out.includes(UNREADABLE)) refuse(`what echo or printf prints into ${into} here cannot be read, so a comment it posts cannot be checked: write the line plainly`);
  return out;
}

// One xargs short-option word, read as xargs reads it: left to right, the first letter that takes a
// value ends the cluster and the rest of the word is that value, so -dI is a delimiter of I and -ri
// is -r -i. I, d, E, n, L, P, s and a with nothing after them take the next word; i, e and l take
// only an attached value. Only I and i set the replace slot (i's is {}).
const XARGS_VALUE = "IiedElnLPsa";
function xargsShort(o: string): { next: boolean; slot?: string | "next" } {
  for (let j = 1; j < o.length; j++) {
    const c = o[j] as string;
    if (!XARGS_VALUE.includes(c)) continue;
    const rest = o.slice(j + 1);
    const next = !"iel".includes(c) && rest === "";
    if (c === "I") return { next, slot: next ? "next" : rest };
    if (c === "i") return { next, slot: rest || "{}" };
    return { next };
  }
  return { next: false };
}

// How xargs splits its input and runs its command, from the options commandWords recorded: the
// delimiter -d or -0 sets (its items are taken as they are, quotes and all), and the batch -n or -L
// sets (each batch is its own run), the last of the two winning. -s cuts batches where this cannot
// tell. -a and --arg-file read the items from a file, not stdin. -E, -e and --eof end the input at a
// word, which this does not cut at. A -d value is a letter or a C escape (\n, \t, \\, \0, an octal or hex code).
function xargsSplit(opts: string[]): { delim: string | null; args?: number; lines?: number; sized: boolean; file: boolean; eof: boolean } {
  const out: { delim: string | null; args?: number; lines?: number; sized: boolean; file: boolean; eof: boolean } = { delim: null, sized: false, file: false, eof: false };
  const delim = (v: string): string => {
    const m = /^(?:(.)|\\([ntrabfv\\])|\\([0-7]{1,3})|\\x([0-9a-fA-F]{1,2}))$/s.exec(v);
    if (!m) return refuse(`xargs -d ${v}: a delimiter this cannot read, so a comment it posts cannot be checked`);
    if (m[1] !== undefined) return m[1];
    if (m[2] !== undefined) return ({ n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", "\\": "\\" } as Record<string, string>)[m[2]] as string;
    return String.fromCharCode(parseInt((m[3] ?? m[4]) as string, m[3] !== undefined ? 8 : 16));
  };
  const count = (v: string | undefined): number => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : 1;
  };
  const set = (c: string, v: string | undefined): void => {
    if (c === "0") out.delim = "\0";
    else if (c === "d") out.delim = delim(v ?? "");
    else if (c === "n") [out.args, out.lines] = [count(v), undefined];
    else if (c === "L" || c === "l") [out.args, out.lines] = [undefined, v ? count(v) : 1];
    else if (c === "s") out.sized = true;
    else if (c === "a") out.file = true;
    else if (c === "E" || c === "e") out.eof = true;
  };
  for (let i = 0; i < opts.length; i++) {
    const o = opts[i] as string;
    if (o.startsWith("--")) {
      const [k, eq] = o.includes("=") ? [o.slice(0, o.indexOf("=")), o.slice(o.indexOf("=") + 1)] : [o, undefined];
      const v = eq ?? (takesNext("xargs", o) ? opts[++i] : undefined);
      const c = ({ "--null": "0", "--delimiter": "d", "--max-args": "n", "--max-lines": "L", "--max-chars": "s", "--arg-file": "a", "--eof": "E" } as Record<string, string>)[k];
      if (c) set(c, v);
      continue;
    }
    for (let j = 1; j < o.length; j++) {
      const c = o[j] as string;
      if (!XARGS_VALUE.includes(c)) {
        set(c, undefined);
        continue;
      }
      const rest = o.slice(j + 1);
      set(c, rest === "" && !"iel".includes(c) ? opts[++i] : rest);
      break;
    }
  }
  return out;
}

// xargs' items in its default mode, line by line: words split at blanks, with '...', "..." and \
// quoting as xargs reads them (no quote spans a line). An unclosed quote is refused.
function xargsWords(text: string): string[][] {
  const lines: string[][] = [];
  for (const line of text.split("\n")) {
    const words: string[] = [];
    let w: string | null = null;
    let q = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i] as string;
      if (q) {
        if (c === q) q = "";
        else w += c;
      } else if (c === "'" || c === '"') [q, w] = [c, w ?? ""];
      else if (c === "\\" && i + 1 < line.length) w = (w ?? "") + line[++i];
      else if (c === " " || c === "\t") {
        if (w !== null) words.push(w);
        w = null;
      } else w = (w ?? "") + c;
    }
    if (q) refuse("xargs input with an unclosed quote: a comment it posts cannot be checked");
    if (w !== null) words.push(w);
    if (words.length) lines.push(words);
  }
  return lines;
}

// One input line as xargs -I passes it in its default mode: leading blanks cut, '...', "..." and \
// quoting removed, other blanks kept. An unclosed quote is null: xargs stops there and runs nothing
// for it, and the line is still checked as it is written.
function xargsLine(line: string): string | null {
  let out = "";
  let q = "";
  const text = line.replace(/^[ \t]+/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (q) {
      if (c === q) q = "";
      else out += c;
    } else if (c === "'" || c === '"') q = c;
    else if (c === "\\" && i + 1 < text.length) out += text[++i];
    else out += c;
  }
  return q ? null : out;
}

// The runs xargs makes of one input: its items, cut into batches as its options say.
function xargsBatches(input: string, how: ReturnType<typeof xargsSplit>): string[][] {
  if (how.delim !== null) {
    const items = input.split(how.delim);
    if (items[items.length - 1] === "") items.pop();
    const n = how.args ?? how.lines;
    if (!n) return [items];
    const out: string[][] = [];
    for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
    return out;
  }
  const lines = xargsWords(input);
  const out: string[][] = [];
  if (how.lines) for (let i = 0; i < lines.length; i += how.lines) out.push(lines.slice(i, i + how.lines).flat());
  else if (how.args) for (let i = 0, all = lines.flat(); i < all.length; i += how.args) out.push(all.slice(i, i + how.args));
  else out.push(lines.flat());
  return out;
}

// xargs' replace string, from the options commandWords recorded (each value after its option).
function replaceString(opts: string[]): string | null {
  let r: string | null = null;
  for (let i = 0; i < opts.length; i++) {
    const o = opts[i] as string;
    if (o === "--replace") r = "{}";
    else if (o.startsWith("--replace=")) r = o.slice("--replace=".length) || "{}";
    else if (o.startsWith("--")) {
      if (takesNext("xargs", o)) i++;
    } else {
      const x = xargsShort(o);
      const v = x.next ? (opts[++i] ?? "") : undefined;
      if (x.slot !== undefined) r = x.slot === "next" ? (v as string) : x.slot;
    }
  }
  return r;
}

// Whether a line may run gh once bash has removed its quotes: g"h", 'g'h, g\h and g$'h' are all gh.
// It only picks the lines the comment rule parses, so it may say yes too often; the rule itself
// reads the parsed command names. env's -Sgh names it too. A \n or \t that echo or printf prints
// splits words as well: printf 'a\ngh ...' | sh runs gh, so each is read both ways. An octal, hex
// or unicode escape can spell gh itself (printf '\147h ...' | sh), so a line with one is parsed,
// where printed text it cannot read is refused only on its way into a shell.
const GH_WORD = /(?:\b|-[A-Za-z]*S)gh\b/i;
export const namesGh = (cmd: string): boolean =>
  /\\(?:[0-7]|x[0-9a-f]|[uU][0-9a-f])/i.test(cmd) ||
  [cmd, cmd.replace(/\\[nt]/g, " ")].some((c) => GH_WORD.test(c.replace(/\$(?=['"])/g, "").replace(/["'\\]/g, "")));

// Only the comment rule, for a session that runs no guard (an assistant) or whose guard leaves gh
// alone: the marked-comments hook. A gh run as a command is checked, by name or path, behind any
// wrapper; a shell's -c script and eval's words are checked as a command line.
function checkComments(cmd: string): void {
  // heredocs as checkCommand reads them: a body is not commands, but an unquoted one's $(...) runs
  let text = cmd;
  const bodies: string[] = [];
  for (let h = nextHeredoc(text, 0); h; h = nextHeredoc(text, h.start + 1)) {
    if (!h.quoted) for (const body of bodySubstitutions(h.body)) checkComments(body);
    text = text.slice(0, h.start) + `<< HEREDOC${bodies.push(h.body) - 1}${h.rest}` + "\n" + text.slice(h.end);
  }
  // a backtick runs its command line: that line is checked here, and the protect policy refuses
  // backticks on its own, so a status line that prints `date` is no refusal here
  for (const body of backtickBodies(text)) if (namesGh(body)) checkComments(body);
  // what echo and printf print earlier in a pipe, which it may carry to a shell (pipeTracker)
  const pipe = pipeTracker();
  const sims = simpleCommands(tokenize(text), bodies, "pass");
  const { vals, named } = lineValues(text, sims);
  // a whole $V whose value has blanks is the words bash splits it into
  const read = (ws: string[]) => ws.flatMap((w) => {
    const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(w);
    const v = m ? vals.get((m[1] ?? m[2]) as string) : undefined;
    return v !== undefined && /\s/.test(v) ? v.trim().split(/\s+/) : [resolveWord(w, vals)];
  });
  for (const s of sims) {
    // commandWords, not protect's stripPrefixes: this rule holds sessions that run no protect
    // guard, so an env override or a wrapper is no refusal here
    const via: { name: string; opts: string[] }[] = [];
    const words = commandWords(read(s.words), via);
    pipe(s, printedText(words));
    // a command word from a variable or a substitution may be gh: G=gh; $G pr comment ..., and
    // $(echo gh) pr comment .... This line names gh, or it would not be read here. One lineValues
    // cannot read is refused before what looks like a comment write, not a read. The whole line is
    // read for one too when what the word holds was made on it: a substitution, or a variable the
    // line sets some way this cannot read (G=$(echo gh pr comment 5 --body); $G hi).
    const w0 = words[0] ?? "";
    const made = /\$\(|`/.test(w0) || [...w0.matchAll(/\$\{?([A-Za-z_]\w*)/g)].some((m) => named(m[1] as string));
    if (dynamicWord(w0) && writeAfter(words.slice(1), made ? text : "")) refuse("a command word from a variable or a substitution cannot be checked for a comment it posts: name the command");
    const name = posix.basename((words[0] ?? "").replace(/^\\/, "")).toLowerCase();
    // xargs runs its command with its input as more arguments (echo '...' | xargs gh, and | xargs
    // -0 bash -c). A gh or a shell it runs is checked with each text the line shows that input can
    // be. Input the line does not show is refused, except under -I, where it only fills the replace
    // string's slots of a command the line shows whole: that command is checked as written. Shown
    // input under -I goes into those slots, each line and the whole text, so a -c script made of it
    // is the script checked (xargs -I{} sh -c '{}').
    const xargs = via.find((v) => v.name === "xargs");
    if (xargs && (name === "gh" || SHELLS.has(name))) {
      const inputs = shownInput(s, name);
      const slot = replaceString(xargs.opts);
      if (!inputs.length && slot === null) refuse(`xargs runs ${name} on input this line does not show, so a comment it posts cannot be checked`);
      const q = (w: string) => `'${w.replace(/'/g, "'\\''")}'`;
      const script = SHELLS.has(name) ? shellScript(words.slice(1)) : {};
      // each run xargs makes is checked as its own command, with its items as xargs passes them
      // (-n1 runs gh on 5 alone, and -d '\n' keeps an item's quotes)
      const how = xargsSplit(xargs.opts);
      // -a reads the items from a file the line does not show, slots under -I too
      // the items after an eof word are never passed, so a marked --body there hides the run's own
      if (how.eof) refuse(`xargs -E stops ${name}'s input at a word this does not cut at, so a comment it posts cannot be checked`);
      if (how.file) refuse(`xargs -a reads ${name}'s input from a file this line does not show, so a comment it posts cannot be checked`);
      if (how.sized && slot === null) refuse(`xargs -s cuts ${name}'s runs where this cannot tell, so a comment it posts cannot be checked`);
      // GNU xargs lets a later -L, -l, -n or --max-* undo -I: {} stays as written and the input is
      // appended. Which one wins is order and version, so the two together are refused
      if (slot !== null && (how.args !== undefined || how.lines !== undefined))
        refuse(`xargs -I with -L, -l or -n may run ${name} with its input appended, not in {}, so a comment it posts cannot be checked: use one of them`);
      for (const input of inputs) {
        if (slot !== null) {
          const items = how.delim !== null ? input.split(how.delim) : input.split(/\n|\\n/);
          // in its default mode xargs takes each line's quotes and backslashes as it does for any
          // item, so sh gets --body > Written..., a redirection; each is read both ways
          const unquoted = how.delim !== null ? [] : items.map(xargsLine).filter((l): l is string => l !== null);
          for (const line of new Set([input, ...items, ...unquoted]))
            checkComments(words.map((w) => q(slot ? w.split(slot).join(how.delim !== null ? line : line.replace(/^[ \t]+/, "")) : w)).join(" "));
          continue;
        }
        for (const batch of xargsBatches(input, how)) {
          // a shell whose -c has no script yet takes the batch's first item as it
          if (script.code === "") checkComments(batch[0] ?? "");
          checkComments([...words, ...batch].map(q).join(" "));
        }
      }
      if (slot !== null) checkComments(words.map(q).join(" "));
      continue;
    }
    if (name === "gh") checkCommentWrite(words.slice(1));
    else if (SHELLS.has(name)) {
      const script = shellScript(words.slice(1));
      if (script.code !== undefined) checkComments(script.code);
      // no -c and no script file: the shell runs its stdin, a heredoc or here-string included,
      // which a quoted heredoc's delimiter does not keep from running
      else if (script.file === undefined)
        for (const input of shownInput(s, name)) if (namesGh(input)) checkComments(input);
    } else if (name === "eval" && words.length > 1) checkComments(words.slice(1).join(" "));
  }
}

// The command lines inside a line's backticks, outside single quotes; \` and \\ inside one are the
// letters bash makes of them. An unclosed backtick is refused.
function backtickBodies(text: string): string[] {
  const out: string[] = [];
  let q = "";
  // a $'...' takes \' as a letter, so it ends where a plain '...' would not, and a backtick after
  // it may run though it reads as quoted. One before a backtick is refused
  let ansi = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (q !== "'" && c === "$" && text[i + 1] === "'") ansi = true;
    // where it ends is not read here, so a backtick anywhere after it, in what reads as '...' too
    if (ansi && c === "`") refuse("cannot parse quoting (a $'...' before a backtick): write the line without one");
    if (q === "'") {
      if (c === "'") q = "";
    } else if (c === "\\") i++;
    else if (c === "'" && !q) q = c;
    else if (c === '"') q = q ? "" : c;
    else if (c === "`") {
      let body = "";
      let j = i + 1;
      for (; j < text.length && text[j] !== "`"; j++) {
        if (text[j] === "\\" && /[`\\$]/.test(text[j + 1] ?? "")) j++;
        body += text[j];
      }
      if (j >= text.length) refuse("cannot parse quoting (No closing backtick)");
      out.push(body);
      i = j;
    }
  }
  return out;
}

// The comment rule alone: a command that names no gh cannot post through it, and nothing here
// refuses for any other reason, so the hook never takes a tool away.
export function commentVerdict(cmd: string): string | null {
  if (!namesGh(cmd)) return null;
  try {
    checkComments(cmd);
    return null;
  } catch (e) {
    return e instanceof Refused ? e.message : `the comment check failed (${(e as Error).message})`;
  }
}

// The reason a command is refused, or null when it may run. Anything unexpected refuses.
export function verdict(cmd: string, ctx: GuardContext): string | null {
  startLookups();
  try {
    checkCommand(cmd, { ...ctx, line: cmd });
    return null;
  } catch (e) {
    return e instanceof Refused ? e.message : `the guard failed (${(e as Error).message})`;
  }
}

function context(argv: string[], workspace: string | undefined): GuardContext {
  const { values } = parseArgs({
    args: argv, strict: true, allowPositionals: false,
    options: {
      "role": { type: "string" }, "policy": { type: "string" }, "write-dir": { type: "string", multiple: true },
      "org": { type: "string" }, "own-repo": { type: "string", multiple: true }, "allow-close": { type: "string" },
      "lead-merge": { type: "string", multiple: true },
    },
  });
  if (!values.role) throw new Error("--role is missing");
  if (!(POLICIES as readonly string[]).includes(values.policy ?? "")) throw new Error(`--policy must be one of ${POLICIES.join(", ")}`);
  return { role: values.role, policy: values.policy as Policy, writeDirs: values["write-dir"] ?? [], org: values.org, ownRepos: values["own-repo"] ?? [],
    leadMerges: values["lead-merge"] ?? [], allowClose: values["allow-close"], workspace };
}

export function hook(argv: string[], input: string, workspace?: string): HookResult {
  let ctx: GuardContext;
  try {
    ctx = context(argv, workspace);
  } catch (e) {
    return { code: 2, stderr: `guard: refused. ${(e as Error).message}. The session's settings were rendered wrong, so every command is refused until it is relaunched.\n` };
  }
  const refused = (reason: string, cmd: string): HookResult =>
    ({ code: 2, stderr: `guard[${ctx.role}]: refused. ${reason}\nCommand: ${chars(cmd).slice(0, 300).join("")}\n` });
  let call: { tool_name?: unknown; tool_input?: Record<string, unknown> };
  try {
    call = JSON.parse(input) as typeof call;
  } catch {
    return refused("hook input was not the expected JSON", "");
  }
  const tin = call.tool_input ?? {};
  const str = (k: string) => (typeof tin[k] === "string" ? (tin[k] as string) : "");
  // Read prints the file; Grep prints matching lines only in content mode.
  if (call.tool_name === "Read") {
    const f = str("file_path");
    return secretFile(f) ? refused(`${f} holds secrets; check a key is set with \`grep -q '^KEY=' ${f} && echo set\``, f) : { code: 0 };
  }
  if (call.tool_name === "Grep") {
    const target = [str("path"), str("glob")].find((x) => x && namesSecret(x));
    return target && str("output_mode") === "content"
      ? refused(`${target} holds secrets; Grep may list or count matches there, not print them`, target) : { code: 0 };
  }
  if (typeof call.tool_name === "string" && call.tool_name.startsWith("mcp__")) {
    const reason = mcpVerdict(call.tool_name, tin, ctx);
    return reason === null ? { code: 0 } : refused(reason, call.tool_name);
  }
  const cmd = tin.command ?? "";
  if (typeof cmd !== "string" || !cmd.trim()) return { code: 0 };
  const reason = verdict(cmd, ctx);
  return reason === null ? { code: 0 } : refused(reason, cmd);
}
