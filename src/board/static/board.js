// The board: waiting-on-human queue, kanban work columns, fleet roster, stacks and heartbeats, from /api.
let human = '', avatars = {};

// A team's accent is its portraits' backdrop: the top rows of the first member's avatar, averaged once
// per image. Until it is sampled, and for a team with no avatars, the heading keeps the default rule.
const tints = {};
function tint(url){
  if(!url) return '';
  if(url in tints) return tints[url];
  tints[url] = '';
  const img = new Image();
  img.onload = () => {
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 16;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0, 16, 16);
      const d = x.getImageData(0, 0, 16, 2).data;
      const avg = k => Math.round(d.filter((_, i) => i % 4 === k).reduce((a, b) => a + b, 0) / (d.length / 4));
      tints[url] = `rgb(${avg(0)},${avg(1)},${avg(2)})`;
      document.querySelectorAll('[data-tint]').forEach(e => { if(e.dataset.tint === url) e.style.setProperty('--tint', tints[url]); });
    } catch {}
  };
  img.src = url;
  return '';
}

const COL_LABELS = {
  'designing': 'Designing',
  'design-review': 'Design review',
  'building': 'Building',
  'agent-review': 'Agent review',
  'fixing': 'Fixing',
  'gate': 'Gate',
  'your-review': 'Your review',
  'colleague-review': 'Colleague review',
  'blocked': 'Blocked',
};
const colLabel = col => COL_LABELS[col] || cap(String(col).replace(/-/g, ' '));

// A person in the fleet roster: avatar with status dot, name, and current item/status.
function member(p, cls = ''){
  const status = p.ticket
    ? `<span class="tk">${esc(p.ticket)}</span><span class="st">${esc(p.state)}${p.since_min != null ? ' &middot; ' + mins(p.since_min) : ''}</span>`
    : p.in_review && p.in_review.length
    ? `<span class="st">free &middot; ${p.in_review.map(esc).join(', ')} in review</span>`
    : p.unknown
    ? `<span class="st" title="${esc(p.unknown)}">unknown</span>`
    : `<span class="st">${p.alive ? esc(p.status || 'idle') : 'not running'}</span>`;
  return `<div class="mem ${cls}"><span class="face">${face(avatars[p.name], '', p.name)}<span class="dot ${p.alive ? 'on' : ''}"></span></span>
      <div class="info"><div class="nm">${esc(p.name)}</div><div class="status">${status}</div></div></div>`;
}

function roster(g, extraCls = ''){
  const url = g.members.map(m => avatars[m.name]).find(Boolean);
  const t = tint(url);
  return `<div class="roster ${extraCls}"${url ? ` data-tint="${esc(url)}"` : ''}${t ? ` style="--tint:${t}"` : ''}>
      <h3><span class="tt">${esc(g.title)}</span>${g.scope ? `<span class="scope">${esc(g.scope)}</span>` : ''}<span class="n">${g.members.length}</span></h3>
      <div class="people">${g.members.map(p => member(p, extraCls === 'lead-roster' ? 'big' : '')).join('')}</div></div>`;
}

// Whether the fleet roster is open: persisted per browser; starts collapsed on phones.
const TEAM_KEY = 'sf-team-open';
let teamOpen = (() => {
  try { const v = localStorage.getItem(TEAM_KEY); if(v === '1' || v === '0') return v === '1'; } catch {}
  return !matchMedia('(max-width:640px)').matches;
})();

// Whether empty work columns are hidden on desktop: persisted per browser.
const EMPTY_KEY = 'sf-hide-empty';
let hideEmpty = (() => {
  try { return localStorage.getItem(EMPTY_KEY) === '1'; } catch { return false; }
})();

function team(groups){
  const leadGroups = groups.filter(g => g.key === 'lead');
  const staff = groups.filter(g => g.staff);
  const rest = groups.filter(g => g.key !== 'lead' && !g.staff);
  const members = groups.flatMap(g => g.members);
  const topGroups = [...leadGroups.map(g => roster(g, 'lead-roster')), ...staff.map(g => roster(g))];
  return `<section class="bsec team ${teamOpen ? '' : 'shut'}"><h2 class="togh"><button class="shead teamsum" aria-expanded="${teamOpen}" aria-controls="org"><span class="ttl">Team</span><span class="sum">${members.filter(p => p.alive).length} of ${members.length} running</span><span class="more">${teamOpen ? 'Hide' : 'Show'}</span></button></h2>
    <div class="org" id="org">${topGroups.length ? `<div class="team-top">${topGroups.join('')}</div>` : ''}
    ${rest.length ? `<div class="rosters">${rest.map(g => roster(g)).join('')}</div>` : ''}</div></section>`;
}

const stackName = st => st.mine ? `${esc(human)}&rsquo;s ${esc(st.label)}` : `${esc(st.label)} ${st.slot}`;

function owner(st){
  if(st.mine) return `<div class="own"><b>${esc(human)}</b> &middot; reserved</div>`;
  const held = st.sites.map(s => s.owner).filter(o => o && !o.idle);
  if(!held.length){
    const free = st.sites.every(s => s.owner && s.owner.free);
    return `<div class="own idle">${free ? 'Free slot' : 'Idle'}</div>`;
  }
  const seen = new Set();
  return `<div class="own">${held.filter(o => !seen.has(o.ticket) && seen.add(o.ticket)).map(o =>
    `${o.who ? `${face(avatars[String(o.who).toLowerCase()], 'c')}<b>${esc(o.who)}</b> ` : ''}<span class="tk">${esc(o.ticket)}</span>` +
    (o.released ? ' &middot; in review, free for next' : '')).join(', ')}</div>`;
}

function stackCard(st){
  if(st.web === false){
    const notes = st.sites.map(s => `<div class="site note">${esc(s.link)}</div>`).join('');
    return `<div class="stack noweb ${st.mine ? 'mine' : ''}">
      <div class="top"><span class="nm">${stackName(st)}</span></div>
      ${owner(st)}<div class="sites">${notes}</div></div>`;
  }
  const down = st.up < st.of;
  const pill = !down ? 'up' : st.of > 1 && st.up ? `${st.of - st.up} of ${st.of} down` : 'down';
  const sites = st.sites.map(s => `<a class="site" href="${esc(s.link)}" target="_blank" rel="noopener">
      <span class="dot ${s.up ? 'on' : 'down'}"></span>${esc(s.name)}
      ${s.up ? '' : `<span class="code">${s.code ? esc(s.code) : 'no answer'}</span>`}<span class="arr">&#8599;</span></a>`).join('');
  return `<div class="stack ${down ? 'down' : ''} ${st.mine ? 'mine' : ''}">
      <div class="top"><span class="nm">${stackName(st)}</span><span class="pill ${down ? 'down' : ''}">${pill}</span></div>
      <div class="host">${esc(st.host)}</div>
      ${owner(st)}<div class="sites">${sites}</div></div>`;
}

let stacksOpen = false;

function stacksPanel(s){
  if(!s.present) return '';
  const head = (sum, bad, more) => `<div class="shead"><h2>Stacks</h2><span class="sum ${bad ? 'bad' : ''}">${sum}</span></div>
    <h2 class="togh"><button class="stacksum" aria-expanded="${stacksOpen}"><span class="ttl">Stacks</span>
      <span class="sum ${bad ? 'bad' : ''}">${sum}</span><span class="more">${more}</span></button></h2>`;
  if(s.checked_s == null)
    return `<aside class="side">${head('Checking…', false, '')}</aside>`;
  const webStacks = s.stacks.filter(x => x.web !== false);
  const up = webStacks.filter(x => x.up === x.of).length, all = webStacks.length;
  const ago = s.checked_s < 60 ? s.checked_s + 's ago' : mins(Math.floor(s.checked_s / 60)) + ' ago';
  const downs = s.stacks.filter(x => x.up < x.of).map(stackName);
  const sum = `${up} of ${all} up${downs.length ? ' &middot; ' + downs.join(', ') + ' down' : ''} &middot; checked ${ago}`;
  const kinds = [...new Set(s.stacks.map(x => x.stack))].map(k => s.stacks.filter(x => x.stack === k))
    .map(l => `<div class="kind ${l.some(x => x.up < x.of) ? 'hasdown' : ''}">${l.map(stackCard).join('')}</div>`).join('');
  return `<aside class="side ${stacksOpen ? 'open' : ''} ${downs.length ? 'anydown' : ''}">
    ${head(sum, downs.length, stacksOpen ? 'Hide' : downs.length ? 'Show all' : 'Show')}
    <div class="kinds">${kinds}</div></aside>`;
}

// Who the PR is assigned to: each one's GitHub avatar, small and round, and their name, or the login
// when GitHub has no name. Nothing when nobody is.
function assignees(list){
  if(!list || !list.length) return '';
  return list.map(a => `<span class="asg" title="assigned to ${esc(a.login)}"><img src="${esc(a.avatar)}" alt="" width="16" height="16" loading="lazy" referrerpolicy="no-referrer">${esc(a.name)}</span>`).join('');
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
function review(r){
  if(!r) return '';
  const tip = r.reviewers.map(x => `${x.login}: ${x.state.toLowerCase().replace('_', ' ')}`).join(', ');
  const when = `checked ${r.checked_s < 60 ? 'just now' : mins(Math.floor(r.checked_s / 60)) + ' ago'}${r.stale ? ', and the last read failed' : ''}`;
  const head = {
    none: ['none', 'No reviews yet'],
    commented: ['seen', `${plural(r.reviewers.length, 'review')} &middot; commented`],
    changes: ['changes', 'Changes requested'],
    approved: ['ok', r.ready ? 'Approved &middot; ready to merge' : 'Approved'],
    merged: ['done', 'Merged'],
    closed: ['done', 'Closed'],
  }[r.state] || ['none', esc(r.state)];
  const open = r.state !== 'merged' && r.state !== 'closed';
  const more = open ? [
    r.draft ? '<span class="rv x">draft</span>' : '',
    r.threads ? `<span class="rv x">${plural(r.threads, 'open thread')}</span>` : '',
    r.conflicts ? '<span class="rv x bad">conflicts</span>' : '',
    r.stale ? '<span class="rv x">stale</span>' : '',
  ].join('') : '';
  return `<span class="rvs" title="${esc((tip ? tip + ' \u00b7 ' : '') + when)}"><span class="rv ${head[0]}${r.ready ? ' ready' : ''}">${head[1]}</span>${more}</span>`;
}

function waitingStrip(d){
  const items = d.tickets.filter(t => d.waiting_on_you.includes(t.column));
  if(typeof setNavBadge === 'function') setNavBadge('/', items.length);
  if(!items.length) return '';
  const pills = items.map(t => `<a class="spot-pill" href="#tk-${esc(t.ticket)}" data-jump="${esc(t.ticket)}"><span class="sk">${esc(t.ticket)}</span>${t.title ? `<span class="stitle">${esc(t.title)}</span>` : ''}<span class="scol">${esc(colLabel(t.column))}</span></a>`).join('');
  return `<div class="spotlight" role="region" aria-label="Waiting on ${esc(d.human)}"><span class="spotlight-head"><span class="dot you"></span>Waiting on ${esc(d.human)}<span class="spotlight-count">${items.length}</span></span><div class="spotlight-items">${pills}</div></div>`;
}

function work(d){
  const emptyCols = [];
  const cols = d.columns.map(col => {
    const mine = d.waiting_on_you.includes(col);
    const here = d.tickets.filter(t => t.column === col);
    if(!here.length) emptyCols.push(col);
    const cards = here.map(t => `
      <div class="card" id="tk-${esc(t.ticket)}">
        <div class="krow">
          <div class="k">${esc(t.ticket)}${t.local ? '<span class="tag">local</span>' : ''}</div>
          ${t.age_min != null ? `<span class="age-top">${mins(t.age_min)}</span>` : ''}
        </div>
        ${t.title ? `<div class="t">${esc(t.title)}</div>` : ''}
        <div class="m">${t.agent ? `${face(avatars[t.agent], 'c', t.agent)}<span class="who">${esc(t.agent)}</span>` : '<span class="who none">unassigned</span>'}</div>
        ${t.prs.length ? `<div class="pr">${t.prs.map(p => `<div class="prl"><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.repo)}#${esc(p.number)}</a>${assignees(p.assignees)}${review(p.review)}</div>`).join('')}</div>` : ''}
        ${t.design ? `<div class="pr"><div class="prl design-links"><a href="${esc(t.design.slides)}" target="_blank" rel="noopener">Design slides &#8599;</a>${t.design.canvas ? `<a href="${esc(t.design.canvas)}" target="_blank" rel="noopener">Canvas &#8599;</a>` : ''}</div></div>` : ''}
        ${t.question ? `<div class="q">${esc(t.question)}</div>` : ''}
        ${t.line && t.line !== t.question ? `<div class="line">${esc(t.line)}</div>` : ''}
      </div>`).join('');
    return `<div class="col ${mine ? 'you' : ''} ${here.length ? '' : 'none'}" data-col="${esc(col)}" id="col-${esc(col)}">
      <div class="colhead"><span class="cdot" aria-hidden="true"></span><h3>${esc(colLabel(col))}</h3><span class="count">${here.length}</span></div>
      <p class="why">${esc(d.descriptions[col] || '')}</p>
      ${cards || '<div class="empty">No items</div>'}</div>`;
  }).join('');
  const toggleBtn = emptyCols.length && emptyCols.length < d.columns.length
    ? `<button type="button" class="toggle-pill" id="toggle-empty" aria-pressed="${hideEmpty}">${hideEmpty ? `Show ${emptyCols.length} empty` : `Hide empty (${emptyCols.length})`}</button>`
    : '';
  const emptyStrip = hideEmpty && emptyCols.length && emptyCols.length < d.columns.length
    ? `<div class="empty-strip"><span>Empty stages:</span>${emptyCols.map(c => `<span class="empty-tag">${esc(colLabel(c))}</span>`).join('')}</div>`
    : '';
  return `<section class="bsec"><div class="shead"><h2>Work</h2><span class="sum">${d.tickets.length} open</span>${toggleBtn ? `<div class="shead-actions">${toggleBtn}</div>` : ''}</div>
    <div class="board ${hideEmpty && emptyCols.length < d.columns.length ? 'hide-empty' : ''}">${cols}</div>${emptyStrip}</section>`;
}

let lastHtml = '';
function render(d){
  human = d.human; avatars = d.avatars || {};
  trackerNav(d.tracker);
  const plumbing = d.plumbing.map(h => {
    const stale = h.age_s == null || h.age_s > 7800;
    const when = h.age_s == null ? 'never' : Math.floor(h.age_s / 60) + 'm ago';
    return `<span class="hb ${stale ? 'stale' : ''}"><i></i>${esc(h.name.replace(/\.heartbeat$/, ''))} &middot; ${when}</span>`;
  }).join('');
  const side = stacksPanel(d.stacks);
  const html = `<div class="layout ${side ? 'stacked' : ''}">${side}<main>${waitingStrip(d)}${work(d)}${team(d.teams)}</main></div>${plumbing ? `<footer>${plumbing}</footer>` : ''}`;
  // Skip DOM replacement when nothing changed so text selection and hover states stay intact.
  const sel = getSelection();
  const root = document.getElementById('root');
  if(html === lastHtml || (!sel.isCollapsed && root.contains(sel.anchorNode))) return;
  const kept = document.querySelector('.side')?.scrollTop || 0;
  root.innerHTML = html;
  lastHtml = html;
  const aside = document.querySelector('.side');
  if(aside) aside.scrollTop = kept;
}

document.getElementById('root').addEventListener('click', e => {
  const t = e.target.closest('.teamsum');
  if(t){
    teamOpen = !teamOpen;
    try { localStorage.setItem(TEAM_KEY, teamOpen ? '1' : '0'); } catch {}
    t.closest('.team').classList.toggle('shut', !teamOpen);
    t.setAttribute('aria-expanded', teamOpen);
    t.querySelector('.more').textContent = teamOpen ? 'Hide' : 'Show';
    lastHtml = '';
    return;
  }
  const b = e.target.closest('.stacksum');
  if(b){
    stacksOpen = !stacksOpen;
    const side = b.closest('.side');
    side.classList.toggle('open', stacksOpen);
    b.setAttribute('aria-expanded', stacksOpen);
    b.querySelector('.more').textContent = stacksOpen ? 'Hide' : side.classList.contains('anydown') ? 'Show all' : 'Show';
    lastHtml = '';
    return;
  }
  const emp = e.target.closest('#toggle-empty');
  if(emp){
    hideEmpty = !hideEmpty;
    try { localStorage.setItem(EMPTY_KEY, hideEmpty ? '1' : '0'); } catch {}
    const board = document.querySelector('.board');
    if(board) board.classList.toggle('hide-empty', hideEmpty);
    lastHtml = '';
    tick();
    return;
  }
  const jump = e.target.closest('[data-jump]');
  if(jump){
    const target = document.getElementById('tk-' + jump.dataset.jump);
    if(target){
      e.preventDefault();
      target.scrollIntoView({behavior:'smooth', block:'center'});
      target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash');
    }
  }
});

const tick = poll('/api', render);
