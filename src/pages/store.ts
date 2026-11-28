// Hosted HTML pages on the board (`factory page publish|list|remove`, served at /pages/<slug>).
// Gives both Claude and Antigravity agents a single self-hosted place to publish reports,
// weekly briefs and design boards without depending on claude.ai artifacts.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FactoryError, now } from "../util.js";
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

export function renderPagesIndex(ws: Workspace): string {
  const pages = listPages(ws);
  const rows = pages.length
    ? pages.map((p) =>
      `<li><a href="/pages/${encodeURIComponent(p.slug)}">${esc(p.title)}</a>` +
      `<span class="meta">${p.author ? `${esc(p.author)} · ` : ""}${esc(p.updatedAt.slice(0, 16).replace("T", " "))}</span></li>`
    ).join("\n")
    : `<li class="empty">No pages published yet.</li>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Published Pages</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 780px; margin: 2rem auto; padding: 0 1rem; color: #1f2328; background: #fff; }
  h1 { font-size: 1.4rem; margin-bottom: 1rem; }
  nav { margin-bottom: 1.5rem; font-size: 0.9rem; }
  nav a { color: #0969da; text-decoration: none; margin-right: 1rem; }
  ul { list-style: none; padding: 0; }
  li { display: flex; justify-content: space-between; align-items: baseline; padding: 0.65rem 0; border-bottom: 1px solid #e5e7eb; gap: 1rem; }
  li a { color: #0969da; text-decoration: none; font-weight: 500; }
  li a:hover { text-decoration: underline; }
  .meta, .empty { color: #656d76; font-size: 0.85rem; }
</style>
</head>
<body>
<nav><a href="/">Board</a><a href="/messages">Messages</a><a href="/analytics">Analytics</a><a href="/pages">Pages</a></nav>
<h1>Published Pages</h1>
<ul>${rows}</ul>
</body>
</html>`;
}
