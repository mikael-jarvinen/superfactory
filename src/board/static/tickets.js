// The local tracker's tickets: a filterable, rankable list, a clean two-column detail view, and creation form.
// Everything written here is written as the human. Views live in the query string: ?key=RPE-12, ?new=1.
let meta = null;
const OPEN = s => s !== 'Done' && s !== 'Cancelled';
const stateCls = s => 'st-' + s.toLowerCase().replace(/\s+/g, '-');
const badge = s => `<span class="state ${stateCls(s)}">${esc(s)}</span>`;
const labelsOf = p => meta.projects.find(x => x.key === p)?.labels || null;
let listCache = null;
let routes = 0;
const isList = p => !p.get('key') && !p.get('new');

async function route(){
  const p = q(), n = ++routes;
  try {
    if(isList(p)) return await listView(p, n);
    if(p.get('key')) return await ticketView(p.get('key'));
    return await newView(p.get('project'));
  } catch(e){
    if(n === routes) document.getElementById('root').innerHTML = `<div class="panel-card"><div class="err">${esc(e.message)}</div><p>${goLink({}, '&larr; All tickets', 'back-link')}</p></div>`;
  }
}

async function listView(p, n, ms){
  const d = await api('/api/tickets' + (p.get('project') ? '?project=' + encodeURIComponent(p.get('project')) : ''), undefined, ms);
  if(n !== routes) return false;
  meta = d; listCache = d.tickets;
  document.title = 'Tickets · Superfactory';
  const state = p.get('state') || 'open', text = (p.get('q') || '').toLowerCase(), label = p.get('label') || '';
  const counts = {open: 0}; for(const t of d.tickets){ counts[t.state] = (counts[t.state] || 0) + 1; if(OPEN(t.state)) counts.open++; }
  let rows = d.tickets.filter(t => state === 'all' ? true : state === 'open' ? OPEN(t.state) : t.state === state);
  if(label) rows = rows.filter(t => t.labels.includes(label));
  if(text) rows = rows.filter(t => (t.key + ' ' + t.title).toLowerCase().includes(text));
  const keep = {project: p.get('project') || '', q: p.get('q') || '', label};
  const chip = (s, name) => goLink({...keep, state: s}, `${esc(name)} <b>${counts[s] ?? (s === 'all' ? d.tickets.length : 0)}</b>`, 'chip' + (s === state ? ' on' : ''));
  const projects = d.projects.length > 1
    ? `<select id="proj" aria-label="Project"><option value="">All projects</option>${d.projects.map(x => `<option value="${esc(x.key)}" ${x.key === p.get('project') ? 'selected' : ''}>${esc(x.key)} &middot; ${esc(x.name)}</option>`).join('')}</select>` : '';
  document.getElementById('root').innerHTML = `
    <div class="bar"><h1>Tickets</h1>${projects}${goLink({new: 1, project: p.get('project') || ''}, '+ New ticket', 'btn primary')}</div>
    <div class="toolbar">
      <div class="chips">${chip('open', 'Open')}${d.states.map(s => chip(s, s)).join('')}${chip('all', 'All')}</div>
      <input id="search" type="search" placeholder="Search by key or title…" value="${esc(p.get('q') || '')}">
      ${label ? `<p class="filter">Filtered by label <span class="lbl">${esc(label)}</span> ${goLink({...keep, state, label: ''}, '&times; Clear', 'lnk')}</p>` : ''}
    </div>
    <div class="err" id="err"></div>
    <div class="rows">${rows.map(t => `
      <a class="row" href="?key=${esc(t.key)}" data-go="key=${esc(t.key)}" data-key="${esc(t.key)}">
        <span class="grip${OPEN(t.state) ? '' : ' fixed'}"${OPEN(t.state) ? ' title="Drag to reorder"' : ''} aria-hidden="true"></span><span class="k">${esc(t.key)}</span>${badge(t.state)}
        <span class="ti">${esc(t.title)}</span>
        <span class="meta">${t.labels.map(l => `<span class="lbl">${esc(l)}</span>`).join('')}${t.comments ? `<span class="cm">${t.comments} comment${t.comments === 1 ? '' : 's'}</span>` : ''}<span class="ago">${ago(t.updated)}</span></span>
      </a>`).join('') || '<p class="none">No tickets match this view.</p>'}</div>`;
  const s = document.getElementById('search');
  let timer;
  s.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => go({...keep, state, q: s.value}, true), 250); });
  if(p.get('q')) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
  document.getElementById('proj')?.addEventListener('change', e => go({state, project: e.target.value}));
  dragToRank(document.querySelector('.rows'));
  return true;
}

// Drag-to-rank by grip with pointer events (mouse and touch).
let ranking = false, RANK_MS = 15000;
function dragToRank(list){
  if(!list) return;
  let held = null;
  list.addEventListener('click', e => { if(e.target.closest('.grip:not(.fixed)')) { e.preventDefault(); e.stopPropagation(); } }, true);
  list.addEventListener('pointerdown', e => {
    const grip = e.target.closest('.grip:not(.fixed)');
    if(!grip || e.button > 0) return;
    e.preventDefault();
    if(ranking || held !== null) return;
    const row = grip.closest('.row'), was = row.previousElementSibling;
    const grab = e.clientY - row.getBoundingClientRect().top;
    let y = e.clientY;
    grip.setPointerCapture(e.pointerId);
    held = e.pointerId;
    row.classList.add('dragging');
    const place = () => {
      row.style.transform = '';
      const mid = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
      const open = el => el && !el.querySelector('.grip.fixed');
      for(;;){
        const prev = row.previousElementSibling, next = row.nextElementSibling;
        if(open(prev) && y < mid(prev)) list.insertBefore(row, prev);
        else if(open(next) && y > mid(next)) list.insertBefore(next, row);
        else break;
      }
      const dy = y - grab - row.getBoundingClientRect().top;
      row.style.transform = `translateY(${open(row.nextElementSibling) ? dy : Math.min(dy, 0)}px)`;
    };
    const move = ev => {
      y = ev.clientY;
      if(y < 60) scrollBy(0, -12); else if(y > innerHeight - 60) scrollBy(0, 12);
      place();
    };
    const end = async ev => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      held = null;
      row.classList.remove('dragging'); row.style.transform = '';
      const back = () => was ? was.after(row) : list.prepend(row);
      if(ev.type === 'pointercancel') back();
      if(ev.type === 'pointercancel' || !row.isConnected || row.previousElementSibling === was) return;
      const key = el => el?.dataset.key || null;
      let failed = '';
      ranking = true;
      document.body.classList.add('ranking');
      try {
        try {
          await api('/api/tickets/' + encodeURIComponent(row.dataset.key), {op: 'rank', after: key(row.previousElementSibling), before: key(row.nextElementSibling)}, RANK_MS);
        } catch(err){
          failed = `${row.dataset.key}: ${err.message}${err.timeout ? '; the drop may still land' : ''}`;
          if(err.status) back();
        }
        const p = q();
        if(!isList(p)) return;
        flash(failed);
        const n = ++routes;
        try {
          if(await listView(p, n, RANK_MS)) flash(failed);
        } catch(err){ if(n === routes) flash([failed, `the list was not read again: ${err.message}`].filter(Boolean).join('; ')); }
      } finally {
        ranking = false;
        document.body.classList.remove('ranking');
      }
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  });
}

function labelPicker(project, have){
  const fixed = labelsOf(project);
  if(fixed) return `<div class="labels">${fixed.map(l => `<label class="lbl-pick"><input type="checkbox" value="${esc(l)}" ${have.includes(l) ? 'checked' : ''}> ${esc(l)}</label>`).join('')}</div>`;
  return `<input id="labels" placeholder="Labels, comma separated" value="${esc(have.join(', '))}">`;
}
const pickedLabels = root => {
  const free = root.querySelector('#labels');
  if(free) return free.value.split(',').map(s => s.trim()).filter(Boolean);
  return [...root.querySelectorAll('.lbl-pick input:checked')].map(i => i.value);
};

async function newView(project){
  if(!meta) meta = await api('/api/tickets');
  project = project || meta.projects[0]?.key;
  document.title = 'New ticket · Superfactory';
  document.getElementById('root').innerHTML = `
    ${goLink({}, '&larr; All tickets', 'back-link')}
    <div class="panel-card">
      <h1>New ticket</h1>
      <form class="stack" id="f">
        ${meta.projects.length > 1 ? `<div class="field"><label for="project">Project</label><select id="project">${meta.projects.map(x => `<option ${x.key === project ? 'selected' : ''}>${esc(x.key)}</option>`).join('')}</select></div>` : ''}
        <div class="field"><label for="title">Title</label><input id="title" placeholder="Concise summary of the work" required maxlength="300"></div>
        <div class="field"><label for="body">Description</label><textarea id="body" rows="10" placeholder="Markdown supported…"></textarea></div>
        <div class="field"><label>Labels</label><div id="lbls">${labelPicker(project, [])}</div></div>
        <div class="field"><label for="state">State</label><select id="state">${meta.states.map(s => `<option ${s === 'Backlog' ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
        <div class="err" id="err"></div>
        <button class="primary">Create ticket</button>
      </form>
    </div>`;
  const f = document.getElementById('f');
  document.getElementById('project')?.addEventListener('change', e => { document.getElementById('lbls').innerHTML = labelPicker(e.target.value, []); });
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const b = f.querySelector('button'); b.disabled = true;
    try {
      const r = await api('/api/tickets', {project: document.getElementById('project')?.value || project,
        title: document.getElementById('title').value, body: document.getElementById('body').value,
        labels: pickedLabels(f), state: document.getElementById('state').value});
      go({key: r.ticket.key}, true);
    } catch(err){ flash(err.message); b.disabled = false; }
  });
}

let current = null;
async function ticketView(key){
  const t = current = await api('/api/tickets/' + encodeURIComponent(key));
  if(!meta) meta = await api('/api/tickets');
  document.title = `${t.key} · ${t.title}`;
  const rel = t.relations.map(r => `<li><span class="rk">${esc(r.kind.replace(/_/g, ' '))}</span> ${goLink({key: r.to}, esc(r.to))}
      <button type="button" class="x" data-unrelate="${esc(r.kind)}|${esc(r.to)}" title="Remove relation">&times;</button></li>`).join('');
  const links = t.links.map(l => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.title || l.url)} &#8599;</a></li>`).join('');
  const comments = t.comments.map(c => `<div class="msg ${c.by === meta.human ? 'human' : ''}"><div class="who"><span class="name">${esc(c.by)}</span><span class="when">${esc(when(c.t))}</span></div><div class="body">${md(c.body)}</div></div>`).join('');
  document.getElementById('root').innerHTML = `
    ${goLink({}, '&larr; All tickets', 'back-link')}
    <div class="err" id="err"></div>
    <div class="detail-grid">
      <div class="detail-main">
        <div class="panel-card">
          <div class="tkhead"><span class="k">${esc(t.key)}</span>${badge(t.state)}</div>
          <div id="titlebox" class="title-row">
            <h1 class="title" id="title" title="Click to rename">${esc(t.title)}</h1>
            <button type="button" class="lnk" id="renamebtn">Rename</button>
          </div>
          <div class="sh" style="margin-top:18px"><h2>Description</h2><button type="button" class="lnk" id="editbody">Edit</button></div>
          <div class="body md" id="body">${t.body.trim() ? md(t.body) : '<p class="none" style="text-align:left;padding:8px 0">No description yet.</p>'}</div>
        </div>
        <div class="panel-card">
          <div class="sh"><h2>Comments <span class="n">${t.comments.length}</span></h2></div>
          ${comments ? `<div class="comments-list">${comments}</div>` : ''}
          <form class="stack" id="cf"><textarea id="ctext" rows="3" placeholder="Add a comment (Markdown supported)…"></textarea><button class="primary">Comment</button></form>
        </div>
      </div>
      <aside class="detail-side">
        <div class="side-card">
          <div class="side-group">
            <h2>Status</h2>
            <select id="state" class="${stateCls(t.state)}" aria-label="Ticket state">${meta.states.map(s => `<option ${s === t.state ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select>
          </div>
          <div class="side-group">
            <h2>Labels</h2>
            <div id="lbls">${labelPicker(t.project, t.labels)}</div>
          </div>
          <div class="side-group">
            <h2>Relations</h2>
            <ul class="rel">${rel || '<li class="none">None</li>'}</ul>
            <form class="inline" id="relf"><select id="rkind" aria-label="Relation type">${meta.relations.map(k => `<option value="${k}">${k.replace(/_/g, ' ')}</option>`).join('')}</select><input id="rto" placeholder="RPE-12" size="8"><button>Add</button></form>
          </div>
          <div class="side-group">
            <h2>Links</h2>
            <ul class="rel">${links || '<li class="none">None</li>'}</ul>
            <form class="inline" id="linkf"><input id="lurl" type="url" placeholder="https://"><input id="ltitle" placeholder="Title (optional)"><button>Add</button></form>
          </div>
          <div class="side-group">
            <p class="foot">Created ${esc(when(t.created))} by ${esc(t.by)}<br>Updated ${esc(when(t.updated))}${t.source?.system ? `<br>Source: ${esc(t.source.system)}` : ''}</p>
          </div>
        </div>
      </aside>
    </div>`;
  const post = async body => {
    try { current = (await api('/api/tickets/' + encodeURIComponent(t.key), body)).ticket; await ticketView(t.key); }
    catch(e){ flash(e.message); }
  };
  document.getElementById('state').addEventListener('change', e => post({op: 'move', to: e.target.value}));
  document.querySelectorAll('.lbl-pick input').forEach(i => i.addEventListener('change', () => post({op: 'label', name: i.value, add: i.checked})));
  document.getElementById('labels')?.addEventListener('change', async () => {
    const want = pickedLabels(document.getElementById('lbls'));
    for(const l of want.filter(x => !t.labels.includes(x))) await api('/api/tickets/' + t.key, {op: 'label', name: l, add: true}).catch(err => flash(err.message));
    for(const l of t.labels.filter(x => !want.includes(x))) await api('/api/tickets/' + t.key, {op: 'label', name: l, add: false}).catch(err => flash(err.message));
    ticketView(t.key);
  });
  const renderTitle = () => {
    const box = document.getElementById('titlebox');
    box.innerHTML = `<h1 class="title" id="title" title="Click to rename">${esc(t.title)}</h1><button type="button" class="lnk" id="renamebtn">Rename</button>`;
    document.getElementById('title').addEventListener('click', startRename);
    document.getElementById('renamebtn').addEventListener('click', startRename);
  };
  const startRename = () => {
    if(document.getElementById('tf')) return;
    const box = document.getElementById('titlebox');
    box.innerHTML = `<form class="title-edit" id="tf" style="width:100%"><input id="tinput" required maxlength="300"><button class="primary">Save</button><button type="button" class="lnk" id="tcancel">Cancel</button></form>`;
    const inp = document.getElementById('tinput');
    inp.value = t.title;
    inp.focus();
    inp.select();
    document.getElementById('tcancel').addEventListener('click', renderTitle);
    inp.addEventListener('keydown', e => { if(e.key === 'Escape'){ e.preventDefault(); renderTitle(); } });
    document.getElementById('tf').addEventListener('submit', async e => {
      e.preventDefault();
      const v = inp.value.trim();
      if(!v || v === t.title){ renderTitle(); return; }
      const btn = e.target.querySelector('button.primary');
      btn.disabled = true;
      try {
        const updated = (await api('/api/tickets/' + encodeURIComponent(t.key), {op: 'title', title: v})).ticket;
        current = updated;
        t.title = updated.title;
        t.updated = updated.updated;
        document.title = `${t.key} · ${t.title}`;
        renderTitle();
      } catch(err){ flash(err.message); btn.disabled = false; }
    });
  };
  document.getElementById('title').addEventListener('click', startRename);
  document.getElementById('renamebtn').addEventListener('click', startRename);
  const renderBody = () => {
    const box = document.getElementById('body');
    box.innerHTML = t.body.trim() ? md(t.body) : '<p class="none" style="text-align:left;padding:8px 0">No description yet.</p>';
  };
  document.getElementById('editbody').addEventListener('click', () => {
    if(document.getElementById('bf')) return;
    const box = document.getElementById('body');
    box.innerHTML = `<form class="stack" id="bf"><textarea id="btext" rows="16"></textarea><div class="inline"><button class="primary">Save</button><button type="button" class="lnk" id="bcancel">Cancel</button></div></form>`;
    const ta = document.getElementById('btext'); ta.value = t.body; ta.focus();
    document.getElementById('bcancel').addEventListener('click', renderBody);
    document.getElementById('bf').addEventListener('submit', e => { e.preventDefault(); post({op: 'body', body: ta.value}); });
  });
  document.getElementById('relf').addEventListener('submit', e => { e.preventDefault(); post({op: 'relate', kind: document.getElementById('rkind').value, to: document.getElementById('rto').value.trim()}); });
  const closeRelConfirm = () => {
    document.querySelectorAll('.rel-confirm').forEach(c => {
      const li = c.closest('li');
      c.remove();
      const btn = li?.querySelector('[data-unrelate]');
      if(btn) btn.hidden = false;
    });
  };
  document.querySelectorAll('[data-unrelate]').forEach(b => b.addEventListener('click', () => {
    closeRelConfirm();
    const [kind, to] = b.dataset.unrelate.split('|');
    b.hidden = true;
    const wrap = document.createElement('span');
    wrap.className = 'rel-confirm';
    wrap.innerHTML = `<button type="button" class="rel-danger">Remove</button><button type="button" class="lnk rel-cancel">Cancel</button>`;
    b.after(wrap);
    const rm = wrap.querySelector('.rel-danger'), cancel = wrap.querySelector('.rel-cancel');
    const revert = () => { wrap.remove(); b.hidden = false; b.focus(); };
    cancel.addEventListener('click', revert);
    wrap.addEventListener('keydown', e => { if(e.key === 'Escape'){ e.preventDefault(); revert(); } });
    rm.addEventListener('click', () => { rm.disabled = true; post({op: 'relate', kind, to, remove: true}); });
    rm.focus();
  }));
  document.getElementById('linkf').addEventListener('submit', e => { e.preventDefault(); post({op: 'link', url: document.getElementById('lurl').value.trim(), title: document.getElementById('ltitle').value}); });
  document.getElementById('cf').addEventListener('submit', e => {
    e.preventDefault();
    const v = document.getElementById('ctext').value;
    if(v.trim()) post({op: 'comment', body: v});
  });
}

route();
