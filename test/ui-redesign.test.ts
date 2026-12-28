import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { serve } from "../src/board/server.js";
import { publishPage, renderPagesIndex } from "../src/pages/store.js";
import { create as createTicket } from "../src/tickets/store.js";
import { openWorkspace } from "../src/workspace.js";
import { TOML, tempWorkspace, until } from "./helpers.js";

const STATIC = new URL("../src/board/static/", import.meta.url);
const readStatic = (name: string) => readFileSync(new URL(name, STATIC), "utf8");

const windows: JSDOM[] = [];
after(() => windows.forEach((d) => d.window.close()));

test("every board page loads base.css and common.js, which populates the unified brand mark and nav", () => {
  const pages: [string, string][] = [
    ["board.html", "/"],
    ["messages.html", "/messages"],
    ["tickets.html", "/tickets"],
    ["wiki.html", "/wiki"],
    ["analytics.html", "/analytics"],
    ["github.html", "/github"],
    ["schedules.html", "/schedules"],
  ];
  for (const [file, path] of pages) {
    const html = readStatic(file);
    assert.match(html, /\/static\/base\.css/, `${file} loads base.css`);
    assert.match(html, /\/static\/common\.js/, `${file} loads common.js`);
    assert.match(html, /id="pulse"/, `${file} has #pulse`);
    assert.match(html, /id="theme"/, `${file} has #theme`);

    const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/g, ""), {
      runScripts: "outside-only",
      url: `http://board.test${path}`,
    });
    windows.push(dom);
    Object.assign(dom.window, {
      matchMedia: () => ({ matches: false }),
      fetch: async () => ({ ok: false, status: 404, json: async () => null }),
    });
    new vm.Script(readStatic("common.js"), { filename: "common.js" }).runInContext(dom.getInternalVMContext());
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    assert.ok(dom.window.document.querySelector("header .brand .mark svg"), `${file} renders brand mark SVG`);
    const hrefs = [...dom.window.document.querySelectorAll("header nav a")].map((a) => a.getAttribute("href"));
    assert.deepEqual(hrefs, ["/", "/messages", "/analytics", "/github", "/schedules", "/pages"], `${file} has unified nav`);
    const active = dom.window.document.querySelector("header nav a.on")?.getAttribute("href") ?? null;
    assert.equal(active, ["/", "/messages", "/analytics", "/github", "/schedules", "/pages"].includes(path) ? path : null);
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
    author: 'cal"<b>',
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

  const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/g, ""), {
    runScripts: "outside-only",
    url: "http://board.test/pages",
  });
  windows.push(dom);
  // Before common.js runs, SSR HTML already renders the brand mark SVG and full navigation shell
  assert.ok(dom.window.document.querySelector("header .brand .mark svg"), "/pages SSR renders brand mark SVG without JS");
  const ssrHrefs = [...dom.window.document.querySelectorAll("header nav a")].map((a) => a.getAttribute("href"));
  assert.deepEqual(ssrHrefs, ["/", "/messages", "/analytics", "/github", "/schedules", "/pages"], "/pages SSR renders core nav without JS");
  assert.equal(dom.window.document.querySelector("header nav a.on")?.getAttribute("href"), "/pages");

  Object.assign(dom.window, {
    matchMedia: () => ({ matches: false }),
    fetch: async () => ({ ok: false, status: 404, json: async () => null }),
  });
  new vm.Script(readStatic("common.js"), { filename: "common.js" }).runInContext(dom.getInternalVMContext());
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
  const hrefs = [...dom.window.document.querySelectorAll("header nav a")].map((a) => a.getAttribute("href"));
  assert.deepEqual(hrefs, ["/", "/messages", "/analytics", "/github", "/schedules", "/pages"], "common.js does not duplicate SSR nav links");
  assert.equal(dom.window.document.querySelectorAll("header .brand .mark svg").length, 1, "common.js does not duplicate SSR brand SVG");
  assert.equal(dom.window.document.querySelector("header nav a.on")?.getAttribute("href"), "/pages");
});

test("/pages SSR extraNav and common.js trackerNav hydrate without duplicating /tickets or /wiki", async () => {
  const noTracker = TOML.replace(/\[tracker\][\s\S]*?done = "Done"\n/, "");
  const localToml = `${noTracker}
[tracker]
kind = "local"

[[tracker.projects]]
key = "APP"
name = "App"
`;
  const wikiOnlyToml = `${TOML}
[wiki]

[[wiki.projects]]
key = "DOCS"
name = "Docs"
`;

  // Local tracker workspace: SSR includes /tickets and /wiki; common.js hydrates backlog count without duplicating links
  const localDir = tempWorkspace(localToml);
  after(() => rmSync(localDir, { recursive: true, force: true }));
  process.env.CLAUDE_BIN = join(localDir, "bin", "claude");
  const localWs = openWorkspace(localDir);
  createTicket(localWs, { project: "APP", title: "Queued item", body: "", labels: [], state: "Backlog" }, { human: true, name: "Alex" });
  const localBoard = await serve(localWs, { host: "127.0.0.1", port: 0, plan: null });
  after(() => localBoard.close());

  const localHtml = await (await fetch(`${localBoard.url}/pages`)).text();
  const localDom = new JSDOM(localHtml.replace(/<script[^>]*><\/script>/g, ""), {
    runScripts: "outside-only",
    url: "http://board.test/pages",
  });
  windows.push(localDom);
  const localDoc = localDom.window.document;
  assert.deepEqual(
    [...localDoc.querySelectorAll("header nav a")].map((a) => a.getAttribute("href")),
    ["/", "/messages", "/analytics", "/github", "/schedules", "/pages", "/tickets", "/wiki"],
    "local-tracker /pages SSR renders /tickets and /wiki",
  );
  assert.equal(localDoc.querySelector("header nav a.on")?.getAttribute("href"), "/pages");

  Object.assign(localDom.window, {
    matchMedia: () => ({ matches: false }),
    fetch: (url: string, init?: RequestInit) => fetch(new URL(url, localBoard.url), init),
  });
  new vm.Script(readStatic("common.js"), { filename: "common.js" }).runInContext(localDom.getInternalVMContext());
  await until(
    "local-tracker /pages backlog count hydration",
    () => localDoc.querySelector('header nav a[href="/tickets"] .nav-count')?.textContent === "1",
    2000,
  );
  assert.deepEqual(
    [...localDoc.querySelectorAll("header nav a")].map((a) => a.getAttribute("href")),
    ["/", "/messages", "/analytics", "/github", "/schedules", "/pages", "/tickets", "/wiki"],
    "common.js trackerNav does not duplicate SSR /tickets or /wiki",
  );
  assert.equal(localDoc.querySelector("header nav a.on")?.getAttribute("href"), "/pages");

  // Wiki-only workspace (Jira + [wiki]): SSR includes /wiki without /tickets; trackerNav({ wiki: true }) keeps it deduplicated
  const wikiDir = tempWorkspace(wikiOnlyToml);
  after(() => rmSync(wikiDir, { recursive: true, force: true }));
  process.env.CLAUDE_BIN = join(wikiDir, "bin", "claude");
  const wikiWs = openWorkspace(wikiDir);
  const wikiBoard = await serve(wikiWs, { host: "127.0.0.1", port: 0, plan: null });
  after(() => wikiBoard.close());

  const wikiHtml = await (await fetch(`${wikiBoard.url}/pages`)).text();
  const wikiDom = new JSDOM(wikiHtml.replace(/<script[^>]*><\/script>/g, ""), {
    runScripts: "outside-only",
    url: "http://board.test/pages",
  });
  windows.push(wikiDom);
  const wikiDoc = wikiDom.window.document;
  assert.deepEqual(
    [...wikiDoc.querySelectorAll("header nav a")].map((a) => a.getAttribute("href")),
    ["/", "/messages", "/analytics", "/github", "/schedules", "/pages", "/wiki"],
    "wiki-only /pages SSR renders /wiki without /tickets",
  );
  assert.equal(wikiDoc.querySelector("header nav a.on")?.getAttribute("href"), "/pages");

  let wikiSummary: unknown = null;
  let trackerNavRan = false;
  Object.assign(wikiDom.window, {
    matchMedia: () => ({ matches: false }),
    fetch: (url: string, init?: RequestInit) => fetch(new URL(url, wikiBoard.url), init),
  });
  new vm.Script(readStatic("common.js"), { filename: "common.js" }).runInContext(wikiDom.getInternalVMContext());
  const wikiWin = wikiDom.window as unknown as { trackerNav: (t: unknown) => void };
  const origTrackerNav = wikiWin.trackerNav;
  wikiWin.trackerNav = (t: unknown) => {
    wikiSummary = t;
    origTrackerNav(t);
    trackerNavRan = true;
  };
  await until("wiki-only /pages trackerNav hydration", () => trackerNavRan, 2000);
  assert.deepEqual(wikiSummary, { wiki: true });
  assert.deepEqual(
    [...wikiDoc.querySelectorAll("header nav a")].map((a) => a.getAttribute("href")),
    ["/", "/messages", "/analytics", "/github", "/schedules", "/pages", "/wiki"],
    "common.js trackerNav does not duplicate SSR /wiki on wiki-only workspace",
  );
  assert.equal(wikiDoc.querySelector("header nav a.on")?.getAttribute("href"), "/pages");
});

test("common.js persists theme toggle, renders theme icon, and updates nav badges", () => {
  const dom = new JSDOM(
    '<header><a class="brand" href="/"><span class="mark"></span>Superfactory</a><nav></nav><span id="pulse"><span id="at"></span></span><button id="theme"></button></header>',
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

test("board preserves DOM across stack age ticks and updates toggles synchronously", async () => {
  let checkedS = 2;
  let apiDown = false;
  const makeSnap = () => ({
    at: "12:00:00",
    human: "Alex",
    avatars: {},
    plumbing: [],
    teams: [{ key: "lead", title: "Lead", members: [{ name: "ada", alive: true }] }],
    stacks: {
      present: true,
      checked_s: checkedS,
      stacks: [
        {
          stack: "web",
          label: "Web",
          slot: 1,
          host: "dev-1",
          mine: false,
          up: 1,
          of: 1,
          sites: [{ name: "app", link: "http://example.test", up: true, code: 200, owner: { idle: true, free: true } }],
        },
      ],
    },
    columns: ["building", "your-review", "gate"],
    waiting_on_you: ["your-review"],
    descriptions: { building: "Active build", "your-review": "Human review", gate: "Automated checks" },
    tickets: [
      { ticket: "APP-1", title: "Ready PR", column: "your-review", agent: "bea", local: false, age_min: 12, question: null, line: null, design: null, prs: [] },
    ],
  });
  const dom = new JSDOM(
    '<header><a class="brand" href="/"><span class="mark"></span>Superfactory</a><nav></nav><span id="pulse"><span id="at"></span></span><button id="theme"></button></header><div id="root"></div>',
    { runScripts: "outside-only", url: "http://board.test/" },
  );
  windows.push(dom);
  const w = dom.window;
  const ticks: (() => Promise<void>)[] = [];
  Object.assign(w, {
    fetch: async () => {
      if (apiDown) throw new Error("offline");
      return { ok: true, status: 200, json: async () => makeSnap() };
    },
    matchMedia: () => ({ matches: false }),
    setInterval: (fn: () => Promise<void>) => (ticks.push(fn), 0),
  });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "board.js"]) new vm.Script(readStatic(f), { filename: f }).runInContext(ctx);
  await until("board spotlight", () => w.document.querySelector(".spotlight"), 5000);
  assert.match(w.document.querySelector(".spotlight")!.textContent!, /Waiting on Alex.*APP-1/);
  assert.equal(w.document.querySelector('a[href="/"] .nav-dot')?.textContent, "1");
  assert.equal(w.document.querySelector("[data-stack-age]")?.textContent, "checked 2s ago");

  // 2s tick where only stacks.checked_s advances must keep the same DOM nodes intact
  const cardBefore = w.document.getElementById("tk-APP-1")!;
  cardBefore.classList.add("flash");
  checkedS = 4;
  await ticks[0]!();
  assert.equal(w.document.getElementById("tk-APP-1"), cardBefore, "card DOM node preserved across stack age tick");
  assert.ok(cardBefore.classList.contains("flash"), "flash class preserved across stack age tick");
  assert.equal(w.document.querySelector("[data-stack-age]")?.textContent, "checked 4s ago");

  // Toggle team & stacks without triggering a DOM rebuild on the next tick
  (w.document.querySelector(".teamsum") as HTMLElement).click();
  assert.ok(w.document.querySelector(".team")!.classList.contains("shut"));
  (w.document.querySelector(".stacksum") as HTMLElement).click();
  assert.ok(w.document.querySelector(".side")!.classList.contains("open"));
  checkedS = 6;
  await ticks[0]!();
  assert.equal(w.document.getElementById("tk-APP-1"), cardBefore, "card DOM node preserved after team/stack toggle");

  // Hide-empty toggle updates button label, aria-pressed, and empty-strip synchronously even while /api is down
  apiDown = true;
  const toggle = w.document.getElementById("toggle-empty") as HTMLElement;
  const strip = w.document.querySelector(".empty-strip") as HTMLElement;
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(strip.hidden, true);
  toggle.click();
  assert.ok(w.document.querySelector(".board")!.classList.contains("hide-empty"));
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(toggle.textContent, "Show 2 empty");
  assert.equal(strip.hidden, false);
});

test("messages lightbox, autoGrow reset, dragleave child filtering, and Mark handled offline recovery", async () => {
  const html = readStatic("messages.html").replace(/<script src[^>]*><\/script>/g, "");
  assert.ok(!html.includes('src=""'), "messages.html omits empty img src");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://board.test/messages" });
  windows.push(dom);
  const w = dom.window;
  let offline = false;
  let handledCalls = 0;
  const payload = {
    at: "12:00:00",
    human: "Alex",
    lead: "ada",
    lead_avatar: null,
    status: "idle",
    seen: null,
    queue: [{ id: "q1", kinds: ["question"], ticket: "APP-1", age_min: 2, questions: [{ id: "m1", text: "Ready to ship?", in_thread: false }] }],
    messages: [{ t: "2026-11-30T10:00:00Z", from: "human", text: "look", images: ["shot1.png"], age_min: 1, receipt: "sent" }],
  };
  Object.assign(w, {
    fetch: async (url: string, init?: { method?: string }) => {
      if (offline) throw new Error("offline");
      if (url === "/api/messages" && init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === "/api/messages/handled") {
        handledCalls++;
        payload.queue = [];
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => payload };
    },
    matchMedia: () => ({ matches: false }),
    setInterval: () => 0,
    scrollTo: () => {},
  });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "marked.umd.js", "purify.min.js", "markdown.js", "messages.js"]) {
    new vm.Script(readStatic(f), { filename: f }).runInContext(ctx);
  }
  await until("attachment to render", () => w.document.querySelector("a[data-lightbox]"), 5000);

  // Lightbox opens and removes src attribute on close
  const lb = w.document.getElementById("lightbox")!;
  const lbImg = w.document.getElementById("lightbox-img")!;
  assert.equal(lb.hidden, true);
  assert.equal(lbImg.getAttribute("src"), null, "no empty src on initial load");
  (w.document.querySelector("a[data-lightbox]") as HTMLElement).click();
  assert.equal(lb.hidden, false);
  assert.equal(lbImg.getAttribute("src"), "/attachments/shot1.png");
  w.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape" }));
  assert.equal(lb.hidden, true);
  assert.equal(lbImg.getAttribute("src"), null, "src attribute removed on close");

  // autoGrow updates height on Reply, Cancel, and Send
  const ta = w.document.getElementById("t") as HTMLTextAreaElement;
  Object.defineProperty(ta, "scrollHeight", { configurable: true, get: () => (ta.value ? 180 : 44) });
  (w.document.querySelector('[data-reply="q1"]') as HTMLElement).click();
  assert.equal(ta.style.height, "180px", "Reply expands textarea");
  w.document.getElementById("unreply")!.click();
  assert.equal(ta.style.height, "", "Cancel resets textarea height");

  ta.value = "line1\nline2\nline3\nline4\nline5";
  ta.dispatchEvent(new w.Event("input"));
  assert.equal(ta.style.height, "180px");
  w.document.getElementById("f")!.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await until("send to clear textarea", () => ta.value === "", 2000);
  assert.equal(ta.style.height, "", "Send resets textarea height");

  // dragleave into child element preserves .dragover; leaving form clears it
  const formEl = w.document.getElementById("f")!;
  formEl.dispatchEvent(new w.Event("dragover", { cancelable: true }));
  assert.ok(formEl.classList.contains("dragover"));
  const innerLeave = new w.MouseEvent("dragleave", { bubbles: true, relatedTarget: ta });
  formEl.dispatchEvent(innerLeave);
  assert.ok(formEl.classList.contains("dragover"), "dragleave into child keeps .dragover");
  const outerLeave = new w.MouseEvent("dragleave", { bubbles: true, relatedTarget: w.document.body });
  formEl.dispatchEvent(outerLeave);
  assert.ok(!formEl.classList.contains("dragover"), "dragleave outside form clears .dragover");

  // Mark handled while board is unreachable leaves button connected, re-enables it via .finally(), and allows retry
  const doneBtn = w.document.querySelector('[data-done="q1"]') as HTMLButtonElement;
  offline = true;
  doneBtn.click();
  assert.equal(doneBtn.disabled, true, "Mark handled disables button while request is in flight");
  await until("offline Mark handled error recovery", () => !doneBtn.disabled && w.document.getElementById("err")!.textContent !== "", 2000);
  assert.equal(doneBtn.isConnected, true, "button remains connected when both handled() and tick() fail offline");
  assert.match(w.document.getElementById("err")!.textContent!, /the board is not answering/);

  offline = false;
  doneBtn.click();
  await until("retried Mark handled to clear queue card", () => !w.document.querySelector('[data-done="q1"]'), 2000);
  assert.equal(handledCalls, 1);
  assert.equal(w.document.getElementById("err")!.textContent, "");
});

test("tickets inline rename cancel preserves drafts and relation delete requires inline confirmation", async () => {
  const html = readStatic("tickets.html").replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://board.test/tickets?key=APP-1" });
  windows.push(dom);
  const w = dom.window;
  const posts: unknown[] = [];
  let failNextPost = false;
  const ticket = {
    key: "APP-1",
    project: "APP",
    title: "Original title",
    body: "Initial body",
    state: "In Progress",
    labels: [],
    relations: [{ kind: "blocks", to: "APP-2" }],
    links: [],
    comments: [],
    created: "2026-11-30T10:00:00Z",
    updated: "2026-11-30T10:00:00Z",
    by: "Alex",
  };
  const meta = {
    human: "Alex",
    projects: [{ key: "APP", name: "App", labels: ["bug", "ui"] }],
    states: ["Backlog", "Todo", "In Progress", "In Review", "Done", "Cancelled"],
    relations: ["blocks", "relates_to"],
    tickets: [ticket],
  };
  Object.assign(w, {
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") {
        if (failNextPost) {
          failNextPost = false;
          return { ok: false, status: 503, json: async () => ({ error: "temporarily unavailable" }) };
        }
        const body = JSON.parse(init.body || "{}");
        posts.push(body);
        if (body.op === "title") ticket.title = body.title;
        if (body.op === "relate" && body.remove) ticket.relations = [];
        return { ok: true, status: 200, json: async () => ({ ticket }) };
      }
      if (url === "/api/tickets/APP-1") return { ok: true, status: 200, json: async () => ticket };
      return { ok: true, status: 200, json: async () => meta };
    },
    matchMedia: () => ({ matches: false }),
  });
  const ctx = dom.getInternalVMContext();
  for (const f of ["common.js", "marked.umd.js", "purify.min.js", "markdown.js", "tracker.js", "tickets.js"]) {
    new vm.Script(readStatic(f), { filename: f }).runInContext(ctx);
  }
  await until("ticket view to render", () => w.document.getElementById("title"), 5000);

  // Open description edit and enter comment draft
  w.document.getElementById("editbody")!.click();
  const btext = w.document.getElementById("btext") as HTMLTextAreaElement;
  const ctext = w.document.getElementById("ctext") as HTMLTextAreaElement;
  btext.value = "unsaved description edit";
  ctext.value = "unsaved comment draft";

  // Start rename and cancel via Cancel button — drafts stay intact
  w.document.getElementById("renamebtn")!.click();
  w.document.getElementById("tcancel")!.click();
  assert.equal((w.document.getElementById("btext") as HTMLTextAreaElement).value, "unsaved description edit");
  assert.equal((w.document.getElementById("ctext") as HTMLTextAreaElement).value, "unsaved comment draft");

  // Start rename and cancel via Escape — drafts stay intact
  w.document.getElementById("renamebtn")!.click();
  w.document.getElementById("tinput")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal((w.document.getElementById("btext") as HTMLTextAreaElement).value, "unsaved description edit");
  assert.equal((w.document.getElementById("ctext") as HTMLTextAreaElement).value, "unsaved comment draft");

  // Cancel description edit — comment draft stays intact
  w.document.getElementById("bcancel")!.click();
  assert.equal((w.document.getElementById("ctext") as HTMLTextAreaElement).value, "unsaved comment draft");

  // Inline rename error recovery: failed save flashes #err; subsequent successful retry clears #err
  w.document.getElementById("renamebtn")!.click();
  const tinput = w.document.getElementById("tinput") as HTMLInputElement;
  tinput.value = "Updated title";
  failNextPost = true;
  w.document.getElementById("tf")!.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await until("failed rename to flash #err", () => w.document.getElementById("err")!.textContent !== "", 2000);
  assert.equal(w.document.getElementById("err")!.textContent, "temporarily unavailable");
  const saveTitleBtn = w.document.querySelector("#tf button.primary") as HTMLButtonElement;
  assert.equal(saveTitleBtn.disabled, false, "rename save button re-enabled after failure");
  w.document.getElementById("tf")!.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await until("retried rename to succeed", () => w.document.getElementById("title")?.textContent === "Updated title", 2000);
  assert.equal(w.document.getElementById("err")!.textContent, "", "successful rename retry clears stale #err");

  // Clicking × on a relation reveals inline confirmation instead of deleting immediately
  const unrelBtn = w.document.querySelector("[data-unrelate]") as HTMLButtonElement;
  unrelBtn.click();
  assert.equal(unrelBtn.hidden, true, "× button marked hidden during confirmation");
  assert.equal(posts.length, 1, "first click does not immediately delete relation");
  const cancelBtn = w.document.querySelector(".rel-cancel") as HTMLButtonElement;
  assert.ok(cancelBtn, "inline cancel button rendered");
  cancelBtn.click();
  assert.equal(posts.length, 1, "cancelling relation removal posts nothing");
  assert.equal(unrelBtn.hidden, false, "× button restored on cancel");

  // Failed relation delete re-enables Remove so user can retry without cancelling
  unrelBtn.click();
  const rmBtn = w.document.querySelector(".rel-danger") as HTMLButtonElement;
  failNextPost = true;
  rmBtn.click();
  await until("failed relation removal to flash #err", () => w.document.getElementById("err")!.textContent !== "", 2000);
  assert.equal(rmBtn.disabled, false, "Remove button re-enabled after failed delete");
  rmBtn.click();
  await until("retried relation removal to post", () => posts.length >= 2, 2000);
  assert.deepEqual(posts[1], { op: "relate", kind: "blocks", to: "APP-2", remove: true });
});

test("CSS specificity keeps status colors on #state, [hidden] wins over button flex, and header nav scrolls cleanly", () => {
  const trackerCss = readStatic("tracker.css");
  assert.match(trackerCss, /\.tracker-wrap select\.st-in-progress/, "#state select matches .st-* specificity");
  assert.match(trackerCss, /\.tracker-wrap select\.st-done/, "#state done matches .st-* specificity");
  assert.ok(!trackerCss.includes(".tkhead select"), "dead .tkhead select rule removed");

  const baseCss = readStatic("base.css");
  assert.match(baseCss, /\[hidden\]\{display:none !important\}/, "base.css forces [hidden] to override component display rules");
  const navBlock = baseCss.match(/\nnav\{[^}]+\}/)?.[0] ?? "";
  assert.match(navBlock, /overflow-x:auto/, "desktop nav enables horizontal scroll to avoid colliding with .pulse/.theme");
});
