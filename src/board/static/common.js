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

// The garland, baubles, countdown and sleigh in the header, and the snow, stars, drift and ornaments
// behind the page. All of it is aria-hidden and catches no clicks, and none of it takes room from
// the page: the garland and sleigh are positioned inside the header, the countdown only fills the
// header's free middle, and the sky is a fixed layer under the content.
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
    // The countdown takes the header's free middle, before the baubles, and gives way before it
    // would ever push the nav or the pulse.
    const c = document.createElement('span');
    c.className = 'festive-count';
    c.innerHTML = `${STAR}<span class="festive-count-words"></span>`;
    h.insertBefore(c, b);
    countdown(c.lastElementChild);
    // Now and then a sleigh crosses the header's top edge, behind everything in it.
    const sl = document.createElement('div');
    sl.className = 'festive-sleigh';
    sl.setAttribute('aria-hidden', 'true');
    sl.innerHTML = `<span>${SLEIGH}</span>`;
    h.appendChild(sl);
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
    // Gold stars that twinkle in the gaps, a few to a screen.
    const stars = Array.from({length: 14}, (_, i) => {
      const r = k => ((i + 3) * k) % 89 / 89;
      return `<i class="twinkle" style="left:${(4 + r(41) * 92).toFixed(1)}%;top:${(6 + r(23) * 70).toFixed(1)}%;`
        + `--s:${(9 + r(13) * 8).toFixed(0)}px;--t:${(-r(61) * 4).toFixed(1)}s"></i>`;
    }).join('');
    s.innerHTML = flakes + stars + `<div class="festive-drift">${DRIFT}</div>` + corners;
    document.body.prepend(s);
  }
}

const STAR = '<svg class="festive-star" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 .8l1.9 4.6 4.9.4-3.7 3.2 1.1 4.8L8 11.3l-4.2 2.5 1.1-4.8L1.2 5.8l4.9-.4z" fill="var(--festive-gold)"/></svg>';

// Two reindeer, Rudolph in front, pulling a sleigh with a sack of presents.
const SLEIGH = '<svg viewBox="0 0 120 26" aria-hidden="true">'
  + [[52, null], [82, '#ef4444']].map(([x, nose]) =>
    `<g transform="translate(${x} 4)"><path d="M4 9c3-2 13-2 17 0l2-4 2 1-1 4c2 1 2 4 0 5l1 6h-2l-1-5-2 1 1 4h-2l-1-4h-9l-1 4H6l1-4-2-1-1 5H2l1-6C1 13 1 11 4 9z" fill="#8a5a3b"/>`
    + `<path d="M23 5l-1-4M23 3l2-2M21 2l-2-1" stroke="#b08968" stroke-width="1.1" stroke-linecap="round" fill="none"/>`
    + `<circle cx="24.6" cy="9.4" r="${nose ? 1.6 : .9}" fill="${nose || '#3b2a1e'}"/></g>`).join('')
  + '<path d="M36 15h20M75 15h11" stroke="#d9a521" stroke-width=".9"/>'
  + '<g transform="translate(-62 0)">'
  + '<path d="M98 8H72c-4 0-6 3-6 7v2h28c3 0 4-2 4-4z" fill="#c0262f"/>'
  + '<path d="M72 8h26" stroke="#d9a521" stroke-width="1.4"/>'
  + '<path d="M100 21H68c-3 0-5-2-5-4" stroke="#d9a521" stroke-width="1.6" fill="none" stroke-linecap="round"/>'
  + '<path d="M94 17l1 4M72 17l-1 4" stroke="#d9a521" stroke-width="1.2"/>'
  + '<path d="M84 8c1-6-9-7-10-2l-1 2z" fill="#8a5a3b"/>'
  + '<rect x="74" y="2.5" width="6" height="5.5" rx="1" fill="#2f9e6b"/><path d="M77 2.5v5.5" stroke="#f3c34b" stroke-width="1"/>'
  + '</g></svg>';

// Rolling snow along the foot of the page, behind every card.
const DRIFT = '<svg viewBox="0 0 1200 80" preserveAspectRatio="none" aria-hidden="true">'
  + '<path d="M0 46C90 22 170 30 250 42s160 6 240-12 190-14 270 8 150 18 240 0 140-20 200-8v110H0z" fill="var(--festive-drift-back)"/>'
  + '<path d="M0 60c110-24 210-18 300-4s170 10 260-6 200-10 280 10 170 10 250-6 80-6 110-2v28H0z" fill="var(--festive-drift)"/>'
  + '<path d="M0 60c110-24 210-18 300-4s170 10 260-6 200-10 280 10 170 10 250-6 80-6 110-2" fill="none" stroke="var(--festive-drift-edge)" stroke-width="1.5" vector-effect="non-scaling-stroke"/>'
  + '</svg>';

// A small tree with presents under it, for a work column with nothing in it.
const LITTLE_TREE = '<svg class="festive-tree" viewBox="0 0 40 34" aria-hidden="true">'
  + '<path d="M14 0l1.2 2.6 2.8.3-2.1 1.9.6 2.8L14 6.2l-2.5 1.4.6-2.8L10 2.9l2.8-.3z" fill="var(--festive-gold)"/>'
  + '<path d="M14 6l-6 8h3l-6 8h4l-6 8h22l-6-8h4l-6-8h3z" fill="#1f7a52"/>'
  + '<circle cx="12" cy="15" r="1.3" fill="#ef4b55"/><circle cx="17" cy="21" r="1.3" fill="#f3c34b"/><circle cx="9" cy="25" r="1.3" fill="#60a5fa"/><circle cx="19" cy="27" r="1.3" fill="#ef4b55"/>'
  + '<rect x="12.5" y="30" width="3" height="4" fill="#8a5a3b"/>'
  + '<rect x="24" y="24" width="9" height="10" rx="1" fill="#c0262f"/><path d="M28.5 24v10M24 28h9" stroke="#f3c34b" stroke-width="1.4"/>'
  + '<rect x="33" y="28" width="7" height="6" rx="1" fill="#2563eb"/><path d="M36.5 28v6" stroke="#fff" stroke-width="1.2"/>'
  + '</svg>';

// What an empty place says in the season; the plain words the rest of the year.
const QUIET = ['Nothing under the tree yet', 'All quiet at the North Pole', 'The elves are on a cocoa break',
  'Not a creature is stirring', 'Snowed in, nothing here', 'An empty stocking, for now', 'The sleigh is still on its way'];
const quiet = (plain, i = 0, tree = true) => FESTIVE ? esc(QUIET[i % QUIET.length]) + (tree ? LITTLE_TREE : '') : esc(plain);

// The days to Christmas Eve and to New Year by the viewer's own clock, and on 31 December the
// hours, minutes and seconds to midnight. It writes into its own chip only.
function countdown(el){
  const day = 864e5;
  const paint = () => {
    const now = new Date(), y = now.getFullYear();
    const today = new Date(y, now.getMonth(), now.getDate());
    let eve = new Date(y, 11, 24);
    if(today > eve) eve = new Date(y + 1, 11, 24);
    const toEve = Math.round((eve - today) / day);
    const toNewYear = Math.round((new Date(y + 1, 0, 1) - today) / day);
    const days = n => n === 1 ? '1 day' : `${n} days`;
    let words, tick = false;
    if(now.getMonth() === 11 && now.getDate() === 31){
      const left = Math.max(0, Math.floor((new Date(y + 1, 0, 1) - now) / 1000));
      const two = n => String(n).padStart(2, '0');
      words = left ? `<b>New Year in ${Math.floor(left / 3600)}h ${two(Math.floor(left / 60) % 60)}m ${two(left % 60)}s</b>` : '<b>Happy New Year!</b>';
      tick = left > 0;
    } else if(now.getMonth() === 0 && now.getDate() === 1){
      words = '<b>Happy New Year!</b>';
    } else if(toEve === 0){
      words = `<b>It's Christmas Eve!</b> &middot; New Year in ${days(toNewYear)}`;
    } else if(now.getMonth() === 11 && now.getDate() > 24){
      words = `<b>Merry Christmas</b> &middot; New Year in ${days(toNewYear)}`;
    } else {
      words = `<b>${toEve === 1 ? 'Christmas Eve tomorrow' : `${days(toEve)} to Christmas Eve`}</b> &middot; ${days(toNewYear)} to New Year`;
    }
    if(el.innerHTML !== words) el.innerHTML = words;
    // Every second on New Year's Eve, otherwise once a minute, so a tab left open turns over at midnight.
    setTimeout(paint, tick ? 1000 - now.getMilliseconds() : 60000 - now.getSeconds() * 1000);
  };
  paint();
}

// A burst of confetti and stars when a new "ready" message arrives, not for the ones already there
// when the page opened. It goes off in the gutters beside the message, behind every card, and lasts
// two seconds; nobody who asked for less motion gets it.
let cheered = null;
function festiveCheer(messages){
  if(!FESTIVE) return;
  const key = m => `${m.t}|${m.kind}|${m.ticket || ''}`;
  const ready = (messages || []).filter(m => m.kind === 'ready').map(key);
  if(cheered === null){ cheered = new Set(ready); return; }
  const fresh = ready.filter(k => !cheered.has(k));
  fresh.forEach(k => cheered.add(k));
  if(!fresh.length) return;
  try { if(matchMedia('(prefers-reduced-motion:reduce)').matches) return; } catch {}
  const sky = document.querySelector('.festive-sky'), msg = document.querySelector('.msg.ready');
  if(!sky || !msg) return;
  const box = msg.getBoundingClientRect(), top = sky.getBoundingClientRect().top;
  const y = Math.max(20, Math.min(box.top + Math.min(box.height, 160) / 2 - top, innerHeight - top - 40));
  const colours = ['var(--festive-red)', 'var(--festive-gold)', '#2f9e6b', '#ffffff', '#60a5fa'];
  const burst = document.createElement('div');
  burst.className = 'festive-burst';
  burst.innerHTML = [-1, 1].map(side => Array.from({length: 26}, (_, i) => {
    const a = (i / 26) * Math.PI * 0.9 - Math.PI * 0.45, far = 70 + (i * 37) % 130;
    const x = side < 0 ? box.left - 10 : box.right + 10;
    return `<i class="${i % 4 ? 'bit' : 'star'}" style="left:${x.toFixed(0)}px;top:${y.toFixed(0)}px;`
      + `--dx:${(side * Math.cos(a) * far).toFixed(0)}px;--dy:${(Math.sin(a) * far - 30).toFixed(0)}px;`
      + `--r:${(i * 53) % 360}deg;--c:${colours[i % colours.length]};--w:${(i * 7) % 90}ms"></i>`;
  }).join('')).join('');
  sky.appendChild(burst);
  setTimeout(() => burst.remove(), 2600);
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
    ["/schedules", "Schedules"],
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
