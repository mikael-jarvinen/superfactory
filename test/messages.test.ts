import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { readRecent } from "../src/messages.js";
import { pyDumps } from "../src/util.js";
import { factory, tempWorkspace } from "./helpers.js";

// The store is shared with the old writer, so what is written here must be what it writes.
test("records, events and messages are written as Python's json.dumps writes them", () => {
  assert.equal(pyDumps({ b: [1, { d: null, c: true }], a: "ä€😀\n\"", e: [], f: {} }, { sortKeys: true }),
    '{"a": "\\u00e4\\u20ac\\ud83d\\ude00\\n\\"", "b": [1, {"c": true, "d": null}], "e": [], "f": {}}');
  assert.equal(pyDumps({ pr: { number: 1 }, prs: [] }, { indent: 2 }), '{\n  "pr": {\n    "number": 1\n  },\n  "prs": []\n}');
});

test("say appends one row of any length, and prints a push line of the first line's first 200", () => {
  const ws = tempWorkspace();
  after(() => rmSync(ws, { recursive: true, force: true }));
  const log = join(ws, "state", "messages.jsonl");
  const r = factory(ws, ["say", "WEB-1", "is", "ready", "--ticket", "WEB-1", "--kind", "ready", "--link", "https://example.com/1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "posted to http://localhost:8787/messages\nPUSH NOW: WEB-1 WEB-1 is ready\n");
  assert.match(readFileSync(log, "utf8"),
    /^\{"t": "[^"]+", "text": "WEB-1 is ready", "ticket": "WEB-1", "kind": "ready", "link": "https:\/\/example.com\/1"\}\n$/);
  const long = factory(ws, ["say", "é".repeat(5000) + "\n" + "second line"]);
  assert.equal(long.status, 0, long.stderr);
  assert.equal(long.stdout, `posted to http://localhost:8787/messages\nPUSH NOW: ${"é".repeat(200)}\n`);
  assert.equal(JSON.parse(readFileSync(log, "utf8").trimEnd().split("\n").at(-1) as string).text, "é".repeat(5000) + "\nsecond line");
  assert.equal(factory(ws, ["say", "x", "--kind", "chat"]).status, 2);
});

test("say --via telegram marks a copy of a Telegram text, and only that row carries via", () => {
  const ws = tempWorkspace();
  after(() => rmSync(ws, { recursive: true, force: true }));
  const log = join(ws, "state", "messages.jsonl");
  assert.equal(factory(ws, ["say", "sent on Telegram", "--via", "telegram"]).status, 0);
  assert.equal(factory(ws, ["say", "on the board only"]).status, 0);
  const rows = readFileSync(log, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.text, r.via]), [["sent on Telegram", "telegram"], ["on the board only", undefined]]);
  assert.ok(!("via" in rows[1]), "a row without via keeps its old shape");
  const bad = factory(ws, ["say", "x", "--via", "sms"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--via: invalid choice: 'sms'/);
});

test("say --file copies each file into the attachments dir and records it on the row; a missing one posts nothing", () => {
  const ws = tempWorkspace();
  after(() => rmSync(ws, { recursive: true, force: true }));
  const log = join(ws, "state", "messages.jsonl");
  const dir = join(ws, "state", "attachments");
  const src = join(ws, "to-send");
  mkdirSync(src);
  writeFileSync(join(src, "Shot 1.PNG"), "png-bytes");
  writeFileSync(join(src, "notes.md"), "# notes\n");

  const r = factory(ws, ["say", "look at these", "--file", join(src, "Shot 1.PNG"), "--file", join(src, "notes.md")]);
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(readFileSync(log, "utf8").trimEnd());
  assert.deepEqual(row.files.map((f: { name: string; size: number }) => [f.name, f.size]), [["Shot 1.PNG", 9], ["notes.md", 8]]);
  // Stored under a minted name that keeps a plain, lower-case extension, never the sent name.
  assert.match(row.files[0].file, /^f-[0-9a-f]{12}\.png$/);
  assert.match(row.files[1].file, /^f-[0-9a-f]{12}\.md$/);
  assert.deepEqual(row.files.map((f: { file: string }) => readFileSync(join(dir, f.file), "utf8")), ["png-bytes", "# notes\n"]);

  assert.equal(factory(ws, ["say", "no files"]).status, 0);
  assert.ok(!("files" in JSON.parse(readFileSync(log, "utf8").trimEnd().split("\n").at(-1) as string)), "a row without files keeps its old shape");

  const missing = factory(ws, ["say", "broken", "--file", join(src, "notes.md"), "--file", join(src, "gone.pdf")]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /gone\.pdf'?: no such file/);
  assert.equal(readFileSync(log, "utf8").trimEnd().split("\n").length, 2, "nothing posted");
  assert.equal(readdirSync(dir).length, 2, "nothing copied");
  assert.notEqual(factory(ws, ["say", "a dir", "--file", src]).status, 0);
});

test("the log rotates past a megabyte, and messages reads only the tail", () => {
  const ws = tempWorkspace();
  after(() => rmSync(ws, { recursive: true, force: true }));
  const log = join(ws, "state", "messages.jsonl");
  factory(ws, ["say", "first"]);
  appendFileSync(log, ("x".repeat(99) + "\n").repeat(10_100));
  factory(ws, ["say", "second"]);
  assert.ok(existsSync(log + ".1"));
  assert.equal(readFileSync(log, "utf8").split("\n").length, 2);

  writeFileSync(log, "");
  const row = (text: string, kind: string) => JSON.stringify({ t: "2026-01-02T03:04:05+00:00", text, ticket: null, kind, link: null });
  appendFileSync(log, row("old " + "y".repeat(300 * 1024), "note") + "\n");
  appendFileSync(log, [row("from the human", "human"), row("before the rename", "alex"), row("two\nlines\n", "answer")].join("\n") + "\n");
  const out = factory(ws, ["messages", "-n", "5"]).stdout;
  assert.equal(out,
    "2026-01-02T03:04  alex      human\n    from the human\n" +
    "2026-01-02T03:04  alex      alex\n    before the rename\n" +
    "2026-01-02T03:04  ada       answer\n    two\n    lines\n");
});

// A log that rolled to .1 still shows every message: the rest are in .1.
test("a rollover leaves the newest messages visible, on the page and in messages -n", () => {
  const ws = tempWorkspace();
  after(() => rmSync(ws, { recursive: true, force: true }));
  const log = join(ws, "state", "messages.jsonl");
  const row = (text: string) => JSON.stringify({ t: "2026-11-16T13:40:00+00:00", text, ticket: null, kind: "note", link: null });
  factory(ws, ["say", "the oldest"]);
  appendFileSync(log, ("x".repeat(99) + "\n").repeat(10_100));
  appendFileSync(log, ["m1", "m2", "m3"].map(row).join("\n") + "\n");
  assert.equal(factory(ws, ["say", "m4"]).status, 0);
  assert.ok(existsSync(log + ".1"), "the say rolled the log");
  assert.equal(readRecent(log, 0).at(-1)?.text, "m4");

  const out = factory(ws, ["messages", "-n", "3"]).stdout;
  assert.match(out, /^2026-11-16T13:40 {2}ada {7}note\n {4}m2\n.*\n {4}m3\n.*\n {4}m4\n$/s);
  // The page asks for 60: everything the tail of .1 holds, then the new log, oldest first.
  assert.deepEqual(readRecent(log, 60).map((r) => r.text), ["m1", "m2", "m3", "m4"]);
  assert.deepEqual(readRecent(log, 2).map((r) => r.text), ["m3", "m4"]);
});
