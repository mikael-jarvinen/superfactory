// The wiki: persistent sidebar navigation, comfortable editorial reading view, and conflict-safe editor.
// Views: ?page=RPE/product-vision, &edit=1; ?new=1&project=RPE.
const slug = t => t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '') || 'page';
const DRAFT = ref => 'sf-wiki-draft:' + ref;
const draft = {
  get(ref){ try { return JSON.parse(localStorage.getItem(DRAFT(ref))); } catch { return null; } },
  set(ref, v){ try { localStorage.setItem(DRAFT(ref), JSON.stringify(v)); } catch {} },
  drop(ref){ try { localStorage.removeItem(DRAFT(ref)); } catch {} },
};

let wikiIndex = null;
async function loadIndex(fresh){
  if(!wikiIndex || fresh) wikiIndex = await api('/api/wiki');
  return wikiIndex;
}

function sidebarHtml(idx, activeRef){
  if(!idx || !idx.projects.length) return '';
  return `<aside class="wiki-nav" aria-label="Wiki pages">${idx.projects.map(pr => {
    const pages = idx.pages.filter(x => x.project === pr.key);
    const items = pages.map(x => {
      const ref = pr.key + '/' + x.path;
      const depth = x.path.split('/').length - 1;
      const on = activeRef === ref ? ' on' : '';
      return `<a class="wiki-item${on}" style="--depth:${depth}" href="?page=${esc(ref)}" data-go="page=${esc(ref)}">${esc(x.title)}</a>`;
    }).join('') || `<span class="wiki-item" style="color:var(--mute);cursor:default">No pages yet</span>`;
    return `<div class="wiki-nav-group">
      <div class="wiki-nav-head"><span>${esc(pr.key)} &middot; ${esc(pr.name)}</span>${goLink({new: 1, project: pr.key}, '+ New', 'wiki-nav-add')}</div>
      <div class="wiki-tree">${items}</div></div>`;
  }).join('')}</aside>`;
}

function withSidebar(idx, activeRef, mainHtml){
  const nav = sidebarHtml(idx, activeRef);
  return `<div class="wiki-shell">${nav}<div class="wiki-main">
    <details class="wiki-drawer"><summary>Browse wiki pages</summary>${nav}</details>
    ${mainHtml}</div></div>`;
}

async function route(){
  const p = q();
  try {
    if(p.get('new')) return await editView(null, p.get('project'), p.get('parent'));
    if(p.get('page') && p.get('edit')) return await editView(p.get('page'));
    if(p.get('page')) return await pageView(p.get('page'));
    return await listView();
  } catch(e){
    document.getElementById('root').innerHTML = `<div class="panel-card"><div class="err">${esc(e.message)}</div><p>${goLink({}, '&larr; All pages', 'back-link')}</p></div>`;
  }
}

async function listView(){
  const d = await loadIndex(true);
  document.title = 'Wiki · Superfactory';
  const sections = d.projects.map(pr => {
    const pages = d.pages.filter(x => x.project === pr.key);
    return `<section class="wiki-proj-section"><div class="sh"><h2>${esc(pr.key)} &middot; ${esc(pr.name)} <span class="n">${pages.length}</span></h2>${goLink({new: 1, project: pr.key}, '+ New page', 'btn primary')}</div>
      <div class="rows">${pages.map(x => {
        const depth = x.path.split('/').length - 1;
        return `<a class="row page" style="--depth:${depth}" href="?page=${esc(pr.key + '/' + x.path)}" data-go="page=${esc(pr.key + '/' + x.path)}">
          <span class="ti">${esc(x.title)}</span><span class="meta"><span class="ago">${ago(x.updated)}</span></span></a>`;
      }).join('') || '<p class="none">No pages yet.</p>'}</div></section>`;
  }).join('');
  document.getElementById('root').innerHTML = withSidebar(d, null, `<div class="bar"><h1>Wiki</h1></div>${sections}`);
}

async function pageView(ref){
  const [idx, pg] = await Promise.all([loadIndex(false), api('/api/wiki/' + ref.split('/').map(encodeURIComponent).join('/'))]);
  document.title = pg.title + ' · Wiki';
  const hist = pg.history.slice().reverse().map(h => `<li><span>${esc(when(h.t))}</span> &middot; <b>${esc(h.by)}</b> <span class="sha">${esc(h.sha)}</span></li>`).join('');
  const main = `
    ${goLink({}, '&larr; All pages', 'back-link')}
    <article class="wiki-article">
      <div class="sh">
        <h1>${esc(pg.title)}</h1>
        <div class="wiki-actions">
          ${goLink({new: 1, project: pg.project, parent: pg.path}, '+ Child page', 'btn')}
          ${goLink({page: ref, edit: 1}, 'Edit', 'btn primary')}
        </div>
      </div>
      <div class="wiki-meta">
        <span class="wiki-path">${esc(pg.project)}/${esc(pg.path)}</span>
        <span>Updated ${esc(when(pg.updated))}</span>
      </div>
      <div class="body md page-body">${md(pg.body)}</div>
      ${hist ? `<details class="hist"><summary>Revision history (${pg.history.length})</summary><ul>${hist}</ul></details>` : ''}
    </article>`;
  document.getElementById('root').innerHTML = withSidebar(idx, ref, main);
}

async function editView(ref, project, parent){
  const [idx, pg] = await Promise.all([
    loadIndex(false),
    ref ? api('/api/wiki/' + ref.split('/').map(encodeURIComponent).join('/')) : Promise.resolve(null),
  ]);
  const key = ref || `new:${project}/${parent || ''}`;
  const saved = draft.get(key);
  const useDraft = saved && (!pg || saved.base === pg.sha);
  document.title = (pg ? `Edit ${pg.title}` : 'New page') + ' · Wiki';
  const main = `
    ${ref ? goLink({page: ref}, '&larr; ' + esc(pg.title), 'back-link') : goLink({}, '&larr; All pages', 'back-link')}
    <div class="panel-card">
      <h1>${ref ? 'Edit page' : 'New page'}</h1>
      <form class="stack edit" id="f">
        <div class="field">
          <label for="title">Title</label>
          <input id="title" placeholder="Page title" required maxlength="300">
        </div>
        ${ref ? '' : `<p class="foot">Saved as <span class="wiki-path" id="path"></span></p>`}
        <div class="field">
          <label for="body">Content (Markdown)</label>
          <textarea id="body" rows="22" placeholder="Write in Markdown…"></textarea>
        </div>
        <div class="err" id="err"></div>
        <div id="theirs"></div>
        <div class="inline">
          <button id="save" class="primary">Save page</button>
          <button type="button" id="preview">Preview</button>
          ${ref ? goLink({page: ref}, 'Cancel', 'lnk') : goLink({}, 'Cancel', 'lnk')}
        </div>
        <div class="body md" id="pv" hidden></div>
      </form>
    </div>`;
  document.getElementById('root').innerHTML = withSidebar(idx, ref, main);
  const title = document.getElementById('title'), body = document.getElementById('body');
  title.value = useDraft ? saved.title : pg ? pg.title : '';
  body.value = useDraft ? saved.body : pg ? pg.body : '';
  if(useDraft) flash('Restored your unsaved draft');
  let base = pg ? pg.sha : null;
  const pathOf = () => (parent ? parent + '/' : '') + slug(title.value);
  const showPath = () => { const s = document.getElementById('path'); if(s) s.textContent = `${project}/${pathOf()}`; };
  showPath();
  const keep = () => draft.set(key, {base, title: title.value, body: body.value});
  title.addEventListener('input', () => { showPath(); keep(); });
  body.addEventListener('input', keep);
  document.getElementById('preview').addEventListener('click', () => {
    const pv = document.getElementById('pv'); pv.hidden = !pv.hidden; if(!pv.hidden) pv.innerHTML = md(body.value);
  });
  document.getElementById('f').addEventListener('submit', async e => {
    e.preventDefault();
    const target = ref || `${project}/${pathOf()}`;
    const b = document.getElementById('save'); b.disabled = true;
    try {
      await api('/api/wiki/' + target.split('/').map(encodeURIComponent).join('/'), {title: title.value, body: body.value, base});
      draft.drop(key);
      wikiIndex = null;
      go({page: target}, true);
    } catch(err){
      b.disabled = false;
      if(err.status === 409 && err.data.current){
        const cur = err.data.current;
        flash(ref ? 'Someone saved this page since you opened it. Your text is still here; theirs is below. Save again to put yours over theirs.'
          : 'A page with that path already exists; change the title.');
        if(ref){
          base = cur.sha; keep();
          document.getElementById('theirs').innerHTML = `<details open class="hist"><summary>Their version</summary><pre class="theirs">${esc(cur.body)}</pre></details>`;
        }
      } else flash(err.message);
    }
  });
}

route();
