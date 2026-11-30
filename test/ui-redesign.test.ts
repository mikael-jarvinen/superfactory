import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { serve } from "../src/board/server.js";
import { publishPage, renderPagesIndex } from "../src/pages/store.js";
import { openWorkspace } from "../src/workspace.js";
import { tempWorkspace } from "./helpers.js";

const STATIC = new URL("../src/board/static/", import.meta.url);
const readStatic = (name: string) => readFileSync(new URL(name, STATIC), "utf8");

const windows: JSDOM[] = [];
after(() => windows.forEach((d) => d.window.close()));

test("every board page shares the unified navigation shell, base.css, common.js, and theme button", () => {
  const htmlPages = ["board.html", "messages.html", "tickets.html", "wiki.html", "analytics.html", "github.html"];
  for (const file of htmlPages) {
    const html = readStatic(file);
    assert.match(html, /\/static\/base\.css/, `${file} loads base.css`);
    assert.match(html, /\/static\/common\.js/, `${file} loads common.js`);
    assert.match(html, /id="pulse"/, `${file} has #pulse`);
    assert.match(html, /id="theme"/, `${file} has #theme`);
    for (const href of ["/", "/messages", "/analytics", "/github", "/pages"]) {
      assert.ok(html.includes(`href="${href}"`), `${file} links ${href}`);
    }
  }
});

test("/pages index renders unified shell, serves pages.css, escapes metadata, and handles empty state", async () => {
  const dir = tempWorkspace();
  after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CLAUDE_BIN = join(dir, "bin", "claude");
  const ws = openWorkspace(dir);

  const emptyHtml = renderPagesIndex(ws);
  assert.match(emptyHtml, /\/static\/base\.css/);
  assert.match(emptyHtml, /\/static\/pages\.css/);
  assert.match(emptyHtml, /\/static\/common\.js/);
  assert.match(emptyHtml, /No pages published yet/);

  const srcHtml = join(dir, "report.html");
  const srcAsset = join(dir, "chart.png");
  writeFileSync(srcHtml, "<h1>Report</h1>");
  writeFileSync(srcAsset, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  publishPage(ws, {
    slug: "brief-w48",
    file: srcHtml,
    title: 'Brief <script>alert(1)</script>',
    author: 'warren"<b>',
    assets: [srcAsset],
  });

  const board = await serve(ws, { host: "127.0.0.1", port: 0, plan: null });
  after(() => board.close());

  const cssRes = await fetch(`${board.url}/static/pages.css`);
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers.get("content-type"), "text/css; charset=utf-8");

  const idxRes = await fetch(`${board.url}/pages`);
  assert.equal(idxRes.status, 200);
  const html = await idxRes.text();
  assert.ok(html.includes("Brief &lt;script&gt;alert(1)&lt;/script&gt;"), "title is XSS-escaped");
  assert.ok(!html.includes("<script>alert(1)</script>"), "no unescaped script tag");
  assert.ok(html.includes("1 asset"), "asset count shown");
  assert.ok(html.includes('href="/pages/brief-w48"'), "page card links to slug");
  for (const href of ["/", "/messages", "/analytics", "/github", "/pages"]) {
    assert.ok(html.includes(`href="${href}"`), `/pages nav links ${href}`);
  }
});

test("common.js persists theme toggle, renders theme icon, and updates nav badges", () => {
  const dom = new JSDOM(
    '<header><nav><a href="/">Board</a><a href="/messages">Messages</a></nav><span id="pulse"><span id="at"></span></span><button id="theme"></button></header>',
    { runScripts: "outside-only", url: "http://board.test/" },
  );
  windows.push(dom);
  const w = dom.window;
  Object.assign(w, { matchMedia: () => ({ matches: false }) });
  new vm.Script(readStatic("common.js"), { filename: "common.js" }).runInContext(dom.getInternalVMContext());
  w.document.dispatchEvent(new w.Event("DOMContentLoaded", { bubbles: true }));

  const btn = w.document.getElementById("theme")!;
  assert.ok(btn.querySelector("svg"), "theme button renders an SVG icon");
  assert.equal(btn.getAttribute("aria-label"), "Switch to dark theme");

  btn.click();
  assert.equal(w.document.documentElement.dataset.theme, "dark");
  assert.equal(w.localStorage.getItem("sf-theme"), "dark");
  assert.equal(btn.getAttribute("aria-label"), "Switch to light theme");

  btn.click();
  assert.equal(w.document.documentElement.dataset.theme, "light");
  assert.equal(w.localStorage.getItem("sf-theme"), "light");

  const setNavBadge = (w as unknown as { setNavBadge: (href: string, count: number) => void }).setNavBadge;
  setNavBadge("/messages", 3);
  assert.equal(w.document.querySelector('a[href="/messages"] .nav-dot')?.textContent, "3");
  setNavBadge("/messages", 0);
  assert.equal(w.document.querySelector('a[href="/messages"] .nav-dot'), null);
});

test("board renders waiting-on-human spotlight strip and toggles empty columns", async () => {
  const snap = {
    at: "12:00:00",
    human: "Mikko",
    avatars: {},
    plumbing: [],
    teams: [{ key: "lead", title: "Lead", members: [{ name: "niilo", alive: true }] }],
    stacks: { present: false, stacks: [] },
    columns: ["building", "your-review", "gate"],
    waiting_on_you: ["your-review"],
    descriptions: { building: "Active build", "your-review": "Human review", gate: "Automated checks" },
    tickets: [
      { ticket: "APP-1", title: "Ready PR", column: "your-review", agent: "drake", local: false, age_min: 12, question: null, line: null, design: null, prs: [] },
    ],
  };
  const dom = new JSDOM(
    '<header><nav><a href="/">Board</a></nav><span id="pulse"><span id="at"></span></span><button id="theme"></button></header><div id="root"></div>',
    { runScripts: "outside-only", url: "http://board.test/" },
  );
  windows.push(dom);
  const w = dom.window;
  Object.assign(w, { fetch: async () => ({ ok: true, status: 200, json: async () => snap }), matchMedia: () => ({ matches: false }), setInterval: () => 0 });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "board.js"]) new vm.Script(readStatic(f), { filename: f }).runInContext(ctx);
  for (const end = Date.now() + 5000; !w.document.querySelector(".spotlight");) {
    if (Date.now() > end) assert.fail("board did not render spotlight");
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.match(w.document.querySelector(".spotlight")!.textContent!, /Waiting on Mikko.*APP-1/);
  assert.equal(w.document.querySelector('a[href="/"] .nav-dot')?.textContent, "1");

  const toggle = w.document.getElementById("toggle-empty") as HTMLElement;
  assert.ok(toggle, "toggle-empty button shown when some columns are empty");
  toggle.click();
  assert.ok(w.document.querySelector(".board")!.classList.contains("hide-empty"));
});

test("messages lightbox opens on attachment click and closes on button or Escape", async () => {
  const html = readStatic("messages.html").replace(/<script src[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://board.test/messages" });
  windows.push(dom);
  const w = dom.window;
  const payload = {
    at: "12:00:00",
    human: "Mikko",
    lead: "niilo",
    lead_avatar: null,
    status: "idle",
    seen: null,
    queue: [],
    messages: [{ t: "2026-11-30T10:00:00Z", from: "human", text: "look", images: ["shot1.png"], age_min: 1, receipt: "sent" }],
  };
  Object.assign(w, {
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    matchMedia: () => ({ matches: false }),
    setInterval: () => 0,
  });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "marked.umd.js", "purify.min.js", "markdown.js", "messages.js"]) {
    new vm.Script(readStatic(f), { filename: f }).runInContext(ctx);
  }
  w.document.dispatchEvent(new w.Event("DOMContentLoaded", { bubbles: true }));
  for (const end = Date.now() + 5000; !w.document.querySelector("a[data-lightbox]");) {
    if (Date.now() > end) assert.fail("attachment never rendered");
    await new Promise((r) => setTimeout(r, 20));
  }
  const lb = w.document.getElementById("lightbox")!;
  assert.equal(lb.hidden, true);
  (w.document.querySelector("a[data-lightbox]") as HTMLElement).click();
  assert.equal(lb.hidden, false);
  assert.equal(w.document.getElementById("lightbox-img")!.getAttribute("src"), "/attachments/shot1.png");
  w.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape" }));
  assert.equal(lb.hidden, true);
});
