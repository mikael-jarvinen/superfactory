// Shared across all board pages: escaping, theme switch, durations, live poll, and unified nav.
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const cap = s => String(s ?? '').replace(/^./, c => c.toUpperCase());
const mins = m => m == null ? '' : m < 60 ? m + 'm' : m < 1440 ? Math.floor(m/60) + 'h' : Math.floor(m/1440) + 'd';

// December dresses the board for the season, by the viewer's own date. ?festive=1 or ?festive=0
// overrides that for the rest of the tab, so the look can be checked in any month. Set here, before
// the body is parsed, so festive.css applies from the first paint.
const FESTIVE = (() => {
  let v = null;
  try { v = new URLSearchParams(location.search).get('festive'); } catch {}
  try {
    if(v === '1' || v === '0') sessionStorage.setItem('sf-festive', v);
    else v = sessionStorage.getItem('sf-festive');
  } catch {}
  return v === '1' ? true : v === '0' ? false : new Date().getMonth() === 11;
})();
if(FESTIVE) document.documentElement.dataset.festive = '';

// An agent's round avatar. With no picture: their initial in the same circle when a name is given,
// otherwise nothing. In the festive season it wears a Santa hat, drawn over it by festive.css.
const plainFace = (url, cls, name) => url ? `<img class="av ${cls}" src="${esc(url)}" alt="">`
  : name ? `<span class="av initial ${cls}">${esc(cap(name).charAt(0))}</span>` : '';
const face = (url, cls, name) => {
  const f = plainFace(url, cls, name);
  return FESTIVE && f ? `<span class="festive-hat">${f}</span>` : f;
};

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
  if(FESTIVE) decorate();
});

// A bauble on a sprig of holly, for the two lower corners of the page.
const ORNAMENT = '<svg viewBox="0 0 74 96" aria-hidden="true">'
  + '<path d="M37 0v34" stroke="#94a3b8" stroke-width="1.2"/>'
  + '<path d="M18 22c6-8 14-7 19-1-6 5-14 6-19 1zM56 22c-6-8-14-7-19-1 6 5 14 6 19 1z" fill="#17694a"/>'
  + '<circle cx="34" cy="22" r="3.2" fill="#c0262f"/><circle cx="40" cy="23" r="3.2" fill="#c0262f"/>'
  + '<rect x="31" y="34" width="12" height="7" rx="2" fill="#d9a521"/>'
  + '<circle cx="37" cy="64" r="24" fill="#c0262f"/>'
  + '<path d="M14 60c15 5 31 5 46 0" stroke="#d9a521" stroke-width="3" fill="none"/>'
  + '<path d="M15 70c14 4 30 4 44 0" stroke="#fff" stroke-opacity=".7" stroke-width="2" stroke-dasharray="1 5" stroke-linecap="round" fill="none"/>'
  + '<ellipse cx="28" cy="52" rx="6" ry="4" fill="#fff" fill-opacity=".35" transform="rotate(-30 28 52)"/>'
  + '</svg>';

// Three baubles on strings of different lengths, for the header's empty middle.
const BAUBLES = '<svg viewBox="0 0 64 44" aria-hidden="true">'
  + [[12, 16, 'var(--festive-red)'], [32, 26, 'var(--festive-gold)'], [52, 12, '#2f9e6b']].map(([x, y, c]) =>
    `<path d="M${x} 0v${y - 7}" stroke="#94a3b8" stroke-width="1"/><rect x="${x - 2.5}" y="${y - 8}" width="5" height="3" rx="1" fill="#d9a521"/>`
    + `<circle cx="${x}" cy="${y}" r="6" fill="${c}"/><circle cx="${x - 2}" cy="${y - 2}" r="1.6" fill="#fff" fill-opacity=".55"/>`).join('')
  + '</svg>';

// The garland and baubles in the header, and the snow and ornaments behind the page. Both are aria-hidden
// and catch no clicks, and neither takes any room: the garland is positioned inside the header,
// the sky is a fixed layer under the content.
function decorate(){
  const h = document.querySelector('header');
  if(h && !h.querySelector('.festive-garland')){
    const g = document.createElement('div');
    g.className = 'festive-garland';
    g.setAttribute('aria-hidden', 'true');
    const colours = ['var(--festive-red)', 'var(--festive-gold)', '#2f9e6b', '#3b82f6'];
    // One bulb every 44px across the widest screen; the ones past the edge are clipped.
    g.innerHTML = Array.from({length: 60}, (_, i) =>
      `<i style="left:${i * 44 + 22}px;--c:${colours[i % colours.length]};--t:${(i % 7) * -0.37}s"></i>`).join('');
    h.appendChild(g);
    const b = document.createElement('span');
    b.className = 'festive-baubles';
    b.innerHTML = BAUBLES;
    h.insertBefore(b, h.querySelector('.pulse'));
  }
  if(!document.querySelector('.festive-sky')){
    const s = document.createElement('div');
    s.className = 'festive-sky';
    s.setAttribute('aria-hidden', 'true');
    // Fixed values per flake, so every page load snows the same way and nothing is random to test.
    const flakes = Array.from({length: 56}, (_, i) => {
      const r = k => ((i + 1) * k) % 97 / 97;
      return `<i class="flake" style="--x:${(r(37) * 100).toFixed(1)}%;--s:${(3 + r(11) * 4).toFixed(1)}px;`
        + `--d:${(11 + r(53) * 10).toFixed(1)}s;--delay:${(-r(71) * 20).toFixed(1)}s;`
        + `--drift:${((r(29) - 0.5) * 80).toFixed(0)}px;--rest:${(r(43) * 100).toFixed(1)}vh"></i>`;
    }).join('');
    // The big ornaments only on the centred pages, whose side gutters have room for them.
    const corners = document.querySelector('.wrap')
      ? `<span class="ornament left">${ORNAMENT}</span><span class="ornament right">${ORNAMENT}</span>` : '';
    s.innerHTML = flakes + corners;
    document.body.prepend(s);
  }
}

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
