// Shared across all board pages: escaping, theme switch, durations, live poll, and unified nav.
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const cap = s => String(s ?? '').replace(/^./, c => c.toUpperCase());
const mins = m => m == null ? '' : m < 60 ? m + 'm' : m < 1440 ? Math.floor(m/60) + 'h' : Math.floor(m/1440) + 'd';

// An agent's round avatar. With no picture: their initial in the same circle when a name is given,
// otherwise nothing.
const face = (url, cls, name) => url ? `<img class="av ${cls}" src="${esc(url)}" alt="">`
  : name ? `<span class="av initial ${cls}">${esc(cap(name).charAt(0))}</span>` : '';

const ICON_SUN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>';
const ICON_MOON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 9.8A5.6 5.6 0 0 1 6.2 2.5a5.6 5.6 0 1 0 7.3 7.3Z"/></svg>';

function currentTheme(){
  const t = document.documentElement.dataset.theme;
  if(t === 'dark' || t === 'light') return t;
  try { return matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light'; } catch { return 'light'; }
}

function paintThemeBtn(btn){
  if(!btn) return;
  const dark = currentTheme() === 'dark';
  btn.innerHTML = dark ? ICON_SUN : ICON_MOON;
  btn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  btn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
}

// Apply stored theme before first paint so the page never flashes the wrong palette.
try { const t = localStorage.getItem('sf-theme'); if(t) document.documentElement.dataset.theme = t; } catch {}

function syncHead(){
  const h = document.querySelector('header');
  if(h) document.documentElement.style.setProperty('--head', h.offsetHeight + 'px');
}

addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('theme');
  if(btn){
    paintThemeBtn(btn);
    btn.addEventListener('click', () => {
      const next = currentTheme() === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('sf-theme', next); } catch {}
      paintThemeBtn(btn);
    });
  }
  addEventListener('resize', syncHead);
});

// The JSON a board API answers, or a throw that says why there is none: the board's own error when
// a refusal carries one, else the refusal's HTTP status; "its answer is not JSON" for a success
// whose body does not parse; and no message when the board cannot be reached at all.
async function getJSON(url){
  let res;
  try { res = await fetch(url, {cache:'no-store'}); } catch { throw new Error(''); }
  if(!res.ok) throw new Error((await res.json().catch(() => null))?.error || `HTTP ${res.status}`);
  try { return await res.json(); } catch { throw new Error('its answer is not JSON'); }
}

// The pulse goes stale and the header says why, when there is a why.
function notAnswering(e){
  const p = document.getElementById('pulse'), a = document.getElementById('at');
  if(p) p.classList.add('stale');
  if(a) a.textContent = e && e.message ? `not answering: ${e.message}` : 'not answering';
}

// The board answered: the pulse is live again and the header shows the answer's time.
function answered(d){
  const p = document.getElementById('pulse'), a = document.getElementById('at');
  if(p) p.classList.remove('stale');
  if(a) a.textContent = d.at;
}

// Fetch url every two seconds and hand the JSON to render; the pulse says whether the board answers.
function poll(url, render){
  async function tick(){
    let d;
    try { d = await getJSON(url); } catch(e) { notAnswering(e); return; }
    answered(d);
    render(d);
  }
  tick(); setInterval(tick, 2000);
  return tick;
}

// Update a subtle waiting count badge on a nav link (e.g., /messages or /).
function setNavBadge(href, count){
  const a = document.querySelector(`header nav a[href="${href}"]`);
  if(!a) return;
  let badge = a.querySelector('.nav-dot');
  if(!count){
    if(badge) badge.remove();
    return;
  }
  if(!badge){
    badge = document.createElement('span');
    badge.className = 'nav-dot';
    a.appendChild(badge);
  }
  badge.textContent = String(count);
}

// Single source of truth for the brand mark and top-level board routes across all pages.
// Keep the literal valid JSON: src/pages/store.ts parses it to server-render /pages.
const BOARD_SHELL = /*BOARD_SHELL_START*/ {
  "brandMarkSvg": "<svg width=\"12\" height=\"12\" viewBox=\"0 0 12 12\" fill=\"none\"><rect x=\"1.5\" y=\"1.5\" width=\"4\" height=\"4\" rx=\"1\" fill=\"currentColor\"/><rect x=\"6.5\" y=\"1.5\" width=\"4\" height=\"4\" rx=\"1\" fill=\"currentColor\" opacity=\".55\"/><rect x=\"1.5\" y=\"6.5\" width=\"4\" height=\"4\" rx=\"1\" fill=\"currentColor\" opacity=\".55\"/><rect x=\"6.5\" y=\"6.5\" width=\"4\" height=\"4\" rx=\"1\" fill=\"currentColor\"/></svg>",
  "coreNav": [
    ["/", "Board"],
    ["/messages", "Messages"],
    ["/analytics", "Analytics"],
    ["/github", "GitHub"],
    ["/pages", "Pages"]
  ],
  "trackerLink": ["/tickets", "Backlog"],
  "wikiLink": ["/wiki", "Wiki"]
} /*BOARD_SHELL_END*/;

const normPath = p => p.length > 1 ? p.replace(/\/+$/, '') : p;

// The local tracker's links in the header, when the workspace has one: the board passes its
// snapshot's `tracker`, every other page asks once. A local tracker brings the backlog and its wiki;
// a wiki beside another tracker, { wiki: true }, only the wiki. A workspace with neither answers
// 404 and the header stays as it is.
function trackerNav(t){
  const nav = document.querySelector('header nav');
  if(!nav || !t) return;
  const here = normPath(location.pathname);
  const links = t.backlog !== undefined
    ? [[...BOARD_SHELL.trackerLink, t.backlog], [...BOARD_SHELL.wikiLink, null]]
    : t.wiki ? [[...BOARD_SHELL.wikiLink, null]] : [];
  for(const [href, label, count] of links){
    let a = nav.querySelector(`a[href="${href}"]`);
    if(!a){ a = document.createElement('a'); a.href = href; nav.appendChild(a); }
    a.innerHTML = count !== null ? `${esc(label)} <span class="nav-count">${esc(count)}</span>` : esc(label);
    a.classList.toggle('on', here === href);
  }
}

addEventListener('DOMContentLoaded', () => {
  const mark = document.querySelector('header .brand .mark');
  if(mark && !mark.firstElementChild) mark.innerHTML = BOARD_SHELL.brandMarkSvg;
  const nav = document.querySelector('header nav');
  if(!nav) return;
  const here = normPath(location.pathname);
  let prev = null;
  for(const [href, label] of BOARD_SHELL.coreNav){
    let a = nav.querySelector(`a[href="${href}"]`);
    if(!a){
      a = document.createElement('a');
      a.href = href;
      a.textContent = label;
      prev ? prev.after(a) : nav.prepend(a);
    }
    a.classList.toggle('on', here === href);
    prev = a;
  }
  syncHead();
});

addEventListener('DOMContentLoaded', () => {
  if(location.pathname === '/' || typeof fetch !== 'function') return;
  fetch('/api/tickets?summary=1', {cache:'no-store'}).then(r => r.ok ? r.json() : null).then(trackerNav).catch(() => {});
});
