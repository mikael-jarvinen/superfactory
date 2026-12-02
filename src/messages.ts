import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { lead } from "./fleet.js";
import { notify } from "./notify.js";
import { validKey } from "./state.js";
import type { Workspace } from "./workspace.js";
import { chars, die, now, pyDumps, pyRepr, splitlines } from "./util.js";

export const KINDS = ["ready", "decision", "blocked", "answer", "note"] as const;
export type Kind = (typeof KINDS)[number];
// Where a row came from when it was not written on the board alone. "telegram": a copy of a text that
// already reached the human on Telegram, so it is never waiting for them unread.
export const VIAS = ["telegram"] as const;
export type Via = (typeof VIAS)[number];
// Rows the factory writes itself, which `say` cannot.
export type SystemKind = "watchdog";

// The human's side of the thread. A workspace whose log holds rows under an older kind names it as
// human.legacy_message_kind, and those rows read as the human's too.
export const HUMAN_KIND = "human";

const ROTATE_BYTES = 1_000_000;
const TAIL_BYTES = 256 * 1024;

export interface Message {
  t?: string;
  id?: string;
  text?: string;
  ticket?: string | null;
  kind?: string;
  link?: string | null;
  via?: Via;
  // File names (never paths) of the screenshots pasted on the page, in the order pasted, stored
  // under the attachments dir. Rows written before a message could carry several hold one `image`.
  images?: string[];
  image?: string | null;
  // Files the lead sent with `say --file`, in the order given.
  files?: Attached[];
}

// A file sent with a message: `file` is the name it is stored under in the attachments dir, minted
// here and never taken from the sender; `name` is the sent file's own name, shown on the page and
// offered as the download's name; `size` is in bytes.
export interface Attached {
  file: string;
  name: string;
  size: number;
}

export const rowImages = (row: Message): string[] => row.images ?? (row.image ? [row.image] : []);

// Pasted screenshots and sent files are stored here, beside the message log, and served at
// /attachments/<name>.
export const attachmentsDir = (ws: Workspace): string => join(ws.stateDir, "attachments");

export const MAX_FILES = 10;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

// Copies the files into the attachments dir and returns what the row records. Every file is checked
// before any is copied, so a missing or oversized file attaches nothing, and a copy that fails takes
// the ones already copied with it.
export function attachFiles(ws: Workspace, paths: string[]): Attached[] {
  if (paths.length > MAX_FILES) die(`${paths.length} files, over the ${MAX_FILES} a message takes`);
  const found = paths.map((p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return die(`--file ${pyRepr(p)}: no such file`);
    }
    if (!st.isFile()) die(`--file ${pyRepr(p)}: not a file`);
    if (st.size > MAX_FILE_BYTES) die(`--file ${pyRepr(p)}: ${st.size} bytes, over the ${MAX_FILE_BYTES} a file may be`);
    return { path: p, size: st.size };
  });
  const dir = attachmentsDir(ws);
  mkdirSync(dir, { recursive: true });
  const done: Attached[] = [];
  try {
    for (const f of found) {
      // The stored name keeps a plain extension, so the board serves it with the right type.
      const ext = extname(f.path).toLowerCase();
      const file = `f-${randomBytes(6).toString("hex")}${/^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ""}`;
      copyFileSync(f.path, join(dir, file));
      done.push({ file, name: basename(f.path), size: f.size });
    }
  } catch (e) {
    for (const d of done) unlinkSync(join(dir, d.file));
    return die(`--file: could not copy: ${(e as Error).message}`);
  }
  return done;
}

export function isHuman(ws: Workspace, kind: string | undefined): boolean {
  return kind === HUMAN_KIND || (kind !== undefined && kind === ws.config.human.legacyMessageKind);
}

// Appends a row to the message log, which the page shows.
export function post(ws: Workspace, r: { text: string; kind: Kind | SystemKind; ticket?: string | null; link?: string | null; via?: Via; files?: Attached[] }) {
  mkdirSync(ws.stateDir, { recursive: true });
  // The log only grows and nothing else trims it, so it is rolled here. The page reads the tail
  // either way, and .1 keeps the older half recoverable.
  try {
    if (statSync(ws.messages).size > ROTATE_BYTES) renameSync(ws.messages, ws.messages + ".1");
  } catch {
    // no log yet
  }
  // `via` and `files` only on the rows that have them, so every other row keeps its shape.
  const row = {
    t: now(), text: r.text, ticket: r.ticket ?? null, kind: r.kind, link: r.link ?? null,
    ...(r.via ? { via: r.via } : {}), ...(r.files?.length ? { files: r.files } : {}),
  };
  appendFileSync(ws.messages, pyDumps(row) + "\n");
  return row;
}

export function say(ws: Workspace, words: string[], opts: { ticket?: string; link?: string; kind?: Kind; via?: Via; files?: string[] }, out = console.log): void {
  const text = words.join(" ").trim();
  if (!text) die("nothing to say");
  if (opts.ticket && !validKey(ws, opts.ticket)) die(`${pyRepr(opts.ticket)} is neither a ticket key nor a local key`);
  const files = opts.files?.length ? attachFiles(ws, opts.files) : [];
  const row = post(ws, { text, ticket: opts.ticket, kind: opts.kind ?? "note", link: opts.link, via: opts.via, files });
  const head = splitlines(text)[0] ?? "";
  notify("superfactory", row.ticket ?? row.kind, chars(head).slice(0, 160).join(""));
  const { host, port } = ws.config.board;
  out(`posted to http://${host}:${port}/messages`);
  // The desktop notification only reaches a machine the human is sitting at. The push reaches their
  // phone, and it is a separate tool call no script can make, so the line is printed here.
  const pre = opts.ticket ? `${opts.ticket} ` : "";
  out(`PUSH NOW: ${chars(pre + head).slice(0, 200).join("")}`);
}

// The tail of the log, never the whole of it: it is append-only and unbounded.
export function readTail(path: string): Message[] {
  return readChunk(path, TAIL_BYTES)?.rows ?? [];
}

// readTail, but null when the log cannot be read (missing, or a transient read failure), so a caller
// can tell that from a log with no matching row. `bytes` is how much of the end to read.
export function tryReadTail(path: string, bytes = TAIL_BYTES): Message[] | null {
  return readChunk(path, bytes)?.rows ?? null;
}

// The newest n rows (n = 0: all the tail holds), continuous across one rollover. `post` renames the
// log to .1 past a megabyte, so right after a rollover the log holds a row or two and the page
// showed only those. While the log is short enough to be read whole and holds fewer than n rows,
// the tail of .1 comes before it. Tails only, of both.
export function readRecent(path: string, n: number): Message[] {
  const cur = tailOf(path);
  let rows = cur.rows;
  if (cur.whole && (n === 0 || rows.length < n)) rows = [...tailOf(path + ".1").rows, ...rows];
  return n === 0 ? rows : rows.slice(-n);
}

// whole: the tail is the whole file, so nothing between it and .1 was skipped. A missing file is
// whole and empty.
function tailOf(path: string): { rows: Message[]; whole: boolean } {
  return readChunk(path, TAIL_BYTES) ?? { rows: [], whole: true };
}

// The last `bytes` of the log as rows, and whether that was the whole file; null when it cannot be read.
function readChunk(path: string, bytes: number): { rows: Message[]; whole: boolean } | null {
  let buf: Buffer;
  let whole = true;
  try {
    const size = statSync(path).size;
    const start = size > bytes ? size - bytes : 0;
    whole = start === 0;
    buf = Buffer.alloc(size - start);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    if (start > 0) {
      const nl = buf.indexOf(0x0a);
      buf = nl < 0 ? Buffer.alloc(0) : buf.subarray(nl + 1);
    }
  } catch {
    return null;
  }
  const rows: Message[] = [];
  for (const line of buf.toString("utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as Message);
    } catch {
      // a torn or foreign line
    }
  }
  return { rows, whole };
}

export function messages(ws: Workspace, n: number, out = console.log): void {
  const rows = readRecent(ws.messages, n);
  if (!rows.length) {
    out("no messages yet");
    return;
  }
  const humanName = ws.config.human.name.toLowerCase();
  const leadName = lead(ws).name;
  for (const r of rows) {
    const who = isHuman(ws, r.kind) ? humanName : leadName;
    out(`${(r.t ?? "").slice(0, 16)}  ${who.padEnd(9)} ${(r.kind ?? "").padEnd(8)} ${r.ticket ?? ""}`.trimEnd());
    for (const line of splitlines(r.text ?? "")) out(`    ${line}`);
    if (r.link) out(`    ${r.link}`);
  }
}
