// Hosted HTML pages on the board (`factory page publish|list|remove`, served at /pages/<slug>).
// Gives both Claude and Antigravity agents a single self-hosted place to publish reports,
// weekly briefs and design boards without depending on claude.ai artifacts.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { enabled as trackerEnabled } from "../tickets/store.js";
import { FactoryError, now } from "../util.js";
import { enabled as wikiEnabled } from "../wiki/store.js";
import type { Workspace } from "../workspace.js";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export interface PageMeta {
  slug: string;
  title: string;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  files: string[];
}

export const pagesDir = (ws: Workspace) => join(ws.stateDir, "pages");

export function pageUrl(ws: Workspace, slug: string): string {
  const base = ws.config.board.publicUrl
    ? ws.config.board.publicUrl.replace(/\/+$/, "")
    : `http://${ws.config.board.host}:${ws.config.board.port}`;
  return `${base}/pages/${slug}`;
}

function writeAtomic(path: string, data: Buffer | string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function publishPage(
  ws: Workspace,
  opts: { slug: string; file: string; title?: string; author?: string; assets?: string[] },
): { meta: PageMeta; url: string } {
  const { slug, file, assets = [] } = opts;
  if (!SLUG_RE.test(slug))
    throw new FactoryError(`page slug must be lower-case letters, digits and dashes (1..80 chars), got ${JSON.stringify(slug)}`, 2);
  if (!existsSync(file) || !statSync(file).isFile())
    throw new FactoryError(`page source file not found: ${file}`);
  const checkedAssets: { src: string; name: string }[] = [];
  for (const src of assets) {
    if (!existsSync(src) || !statSync(src).isFile())
      throw new FactoryError(`page asset file not found: ${src}`);
    const name = basename(src);
    if (!ASSET_RE.test(name) || name.includes("..") || name === "index.html" || name === "meta.json")
      throw new FactoryError(`invalid asset file name: ${name}`, 2);
    checkedAssets.push({ src, name });
  }
  const dir = join(pagesDir(ws), slug);
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, "index.html"), readFileSync(file));
  for (const a of checkedAssets) writeAtomic(join(dir, a.name), readFileSync(a.src));
  const metaPath = join(dir, "meta.json");
  let prev: PageMeta | null = null;
  try {
    prev = JSON.parse(readFileSync(metaPath, "utf8")) as PageMeta;
  } catch {
    prev = null;
  }
  const ts = now();
  const files = readdirSync(dir).filter((f) => f !== "meta.json" && !f.endsWith(".tmp")).sort();
  const meta: PageMeta = {
    slug,
    title: opts.title?.trim() || prev?.title || slug,
    author: opts.author?.trim() || prev?.author || null,
    createdAt: prev?.createdAt ?? ts,
    updatedAt: ts,
    files,
  };
  writeAtomic(metaPath, JSON.stringify(meta, null, 2) + "\n");
  return { meta, url: pageUrl(ws, slug) };
}

export function listPages(ws: Workspace): PageMeta[] {
  let slugs: string[];
  try {
    slugs = readdirSync(pagesDir(ws)).filter((s) => SLUG_RE.test(s));
  } catch {
    return [];
  }
  const out: PageMeta[] = [];
  for (const slug of slugs) {
    try {
      const m = JSON.parse(readFileSync(join(pagesDir(ws), slug, "meta.json"), "utf8")) as PageMeta;
      if (m && typeof m.slug === "string") out.push(m);
    } catch {
      if (existsSync(join(pagesDir(ws), slug, "index.html"))) {
        const st = statSync(join(pagesDir(ws), slug, "index.html"));
        const ts = new Date(st.mtimeMs).toISOString();
        out.push({ slug, title: slug, author: null, createdAt: ts, updatedAt: ts, files: ["index.html"] });
      }
    }
  }
  return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export function removePage(ws: Workspace, slug: string): boolean {
  if (!SLUG_RE.test(slug))
    throw new FactoryError(`invalid page slug: ${JSON.stringify(slug)}`, 2);
  const dir = join(pagesDir(ws), slug);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

export function readPageFile(ws: Workspace, slug: string, file = "index.html"): Buffer | null {
  if (!SLUG_RE.test(slug) || !ASSET_RE.test(file) || file.includes("..") || file === "meta.json") return null;
  try {
    return readFileSync(join(pagesDir(ws), slug, file));
  } catch {
    return null;
  }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

interface BoardShell {
  brandMarkSvg: string;
  coreNav: [string, string][];
  trackerLink: [string, string];
  wikiLink: [string, string];
}

function loadBoardShell(): BoardShell {
  const src = readFileSync(new URL("../board/static/common.js", import.meta.url), "utf8");
  const m = src.match(/\/\*BOARD_SHELL_START\*\/([\s\S]*?)\/\*BOARD_SHELL_END\*\//);
  if (!m?.[1]) throw new Error("common.js is missing BOARD_SHELL markers");
  return JSON.parse(m[1]) as BoardShell;
}

const BOARD_SHELL = loadBoardShell();

export function renderPagesIndex(ws: Workspace): string {
  const pages = listPages(ws);
  const navLinks: [string, string][] = [
    ...BOARD_SHELL.coreNav,
    ...(trackerEnabled(ws) ? [BOARD_SHELL.trackerLink] : []),
    ...(wikiEnabled(ws) ? [BOARD_SHELL.wikiLink] : []),
  ];
  const navHtml = navLinks
    .map(([href, label]) => `<a${href === "/pages" ? ' class="on"' : ""} href="${esc(href)}">${esc(label)}</a>`)
    .join("");
  const cards = pages.map((p) => {
    const assetCount = p.files.filter((f) => f !== "index.html").length;
    const updated = p.updatedAt.slice(0, 16).replace("T", " ");
    const search = `${p.title} ${p.slug} ${p.author ?? ""}`.toLowerCase();
    return `<a class="page-card" href="/pages/${encodeURIComponent(p.slug)}" data-search="${esc(search)}">
      <div class="page-top">
        ${p.author ? `<span class="page-badge">${esc(p.author)}</span>` : `<span class="page-badge">Page</span>`}
        ${assetCount ? `<span class="page-assets">${assetCount} asset${assetCount === 1 ? "" : "s"}</span>` : ""}
        <span class="page-arrow" aria-hidden="true">&#8599;</span>
      </div>
      <div class="page-title">${esc(p.title)}</div>
      <div class="page-foot">
        <span class="page-slug">/pages/${esc(p.slug)}</span>
        <span class="page-date">${esc(updated)}</span>
      </div>
    </a>`;
  }).join("\n");
  const body = pages.length
    ? `<div class="pages-grid" id="pages-grid">${cards}</div>
       <div class="pages-empty" id="pages-nomatch" hidden><strong>No matching pages</strong>Try a different search term.</div>`
    : `<div class="pages-empty"><strong>No pages published yet</strong>Publish design canvases, slidesets, or weekly briefs with <code>factory page publish</code>.</div>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pages &middot; Superfactory</title>
<link rel="stylesheet" href="/static/base.css">
<link rel="stylesheet" href="/static/festive.css">
<link rel="stylesheet" href="/static/pages.css">
<script src="/static/common.js"></script>
</head>
<body>
<header>
  <a class="brand" href="/"><span class="mark" aria-hidden="true">${BOARD_SHELL.brandMarkSvg}</span>Superfactory</a>
  <nav>${navHtml}</nav>
  <span class="pulse" id="pulse"><i></i><span id="at">${pages.length} published</span></span>
  <button class="theme" id="theme" type="button" title="Switch theme" aria-label="Switch theme"></button>
</header>
<main class="pages-wrap">
  <div class="pages-head">
    <div>
      <h1>Published Pages <span class="pages-count">${pages.length}</span></h1>
      <p class="pages-sub">Design canvases, slidesets, weekly briefs, and published reports.</p>
    </div>
    ${pages.length ? `<input class="pages-search" id="page-filter" type="search" placeholder="Filter pages…" aria-label="Filter pages">` : ""}
  </div>
  ${body}
</main>
<script>
(() => {
  const input = document.getElementById('page-filter');
  const grid = document.getElementById('pages-grid');
  const empty = document.getElementById('pages-nomatch');
  if(!input || !grid) return;
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    let shown = 0;
    for(const card of grid.children){
      const match = !q || (card.dataset.search || '').includes(q);
      card.hidden = !match;
      if(match) shown++;
    }
    if(empty) empty.hidden = shown > 0;
  });
})();
</script>
</body>
</html>`;
}
