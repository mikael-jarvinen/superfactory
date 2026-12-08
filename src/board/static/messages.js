// The thread between the human and the lead, newest first, from /api/messages. Names come from the data.
const when = m => m == null ? '' : m < 1 ? 'just now' : m < 60 ? m + 'm ago'
              : m < 1440 ? Math.floor(m/60) + 'h ago' : Math.floor(m/1440) + 'd ago';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i, VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;
const bytes = n => n == null ? '' : n < 1024 ? n + ' B' : n < 1048576 ? (n/1024).toFixed(n < 10240 ? 1 : 0) + ' KB'
                 : (n/1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';

let pressing = false, lastList = '', named = false;
document.getElementById('list').addEventListener('mousedown', () => { pressing = true; });
addEventListener('mouseup', () => { pressing = false; });

function render(d){
  const lead = cap(d.lead);
  if(!named){
    const input = document.getElementById('t');
    if(input) input.placeholder = `Message ${lead} — Enter to send, Shift+Enter for a new line`;
    const leadEl = document.getElementById('lead');
    if(leadEl) leadEl.textContent = lead;
    named = true;
  }
  const doing = document.getElementById('doing');
  if(doing){
    doing.hidden = !d.status;
    doing.className = 'doing' + (d.status === 'idle' ? ' idle' : d.status === 'offline' ? ' offline' : '');
  }
  const words = document.getElementById('words');
  if(words) words.textContent = d.status || '';
  // Replacing the list under a selection moves or drops it, so leave the list alone while the
  // mouse is down on it or a selection sits in it, and whenever nothing in it changed.
  const list = document.getElementById('list'), sel = getSelection();
  if(pressing || (!sel.isCollapsed && list.contains(sel.anchorNode))) return;
  const seen = new Map();
  const items = d.messages.map(m => {
    // A message keeps its key from poll to poll, so its node, and a video playing in it, stays.
    const base = m.id || `${m.t}|${m.kind}`, n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return { key: n ? `${base}#${n}` : base, html: messageHtml(d, lead, m) };
  });
  // An empty thread differs from the skeleton the page starts with, so it is drawn too.
  const html = items.length ? items.map(i => i.html).join('') : 'none';
  if(html !== lastList){ patchList(list, items); lastList = html; }
  festiveCheer(d.messages);
  renderQueue(d);
  markSeen(d);
}

function messageHtml(d, lead, m){
  const mine = m.from === 'human';
  const slot = d.lead_avatar
    ? `<div class="slot">${mine ? `<span class="av human-av" aria-hidden="true">${esc(cap(d.human).charAt(0))}</span>` : face(d.lead_avatar, 'm', lead)}</div>`
    : '';
  const imgs = m.images || (m.image ? [m.image] : []);
  // Files sent with `factory say --file`: images join the screenshots, videos play in place, and
  // anything else is a download link under its own name.
  const files = m.files || [];
  const kindOf = f => IMAGE_EXT.test(f.file) ? 'image' : VIDEO_EXT.test(f.file) ? 'video' : 'file';
  const shot = (f, alt) => `<div class="shot"><a href="/attachments/${esc(f)}" target="_blank" rel="noopener" data-lightbox="/attachments/${esc(f)}"><img src="/attachments/${esc(f)}" alt="${esc(alt)}" loading="lazy"></a></div>`;
  const pics = [...imgs.map(f => shot(f, 'screenshot')), ...files.filter(f => kindOf(f) === 'image').map(f => shot(f.file, f.name))];
  const shots = pics.length ? `<div class="shots">${pics.join('')}</div>` : '';
  const videos = files.filter(f => kindOf(f) === 'video')
    // #t=0.1 makes the browser paint the first frame instead of an empty box until play.
    .map(f => `<div class="video"><video controls preload="metadata" src="/attachments/${esc(f.file)}#t=0.1" title="${esc(f.name)}"></video></div>`).join('');
  const others = files.filter(f => kindOf(f) === 'file');
  const downloads = others.length
    ? `<div class="files">${others.map(f => `<a class="file" href="/attachments/${esc(f.file)}" download="${esc(f.name)}"><span class="fname">${esc(f.name)}</span><span class="fsize">${esc(bytes(f.size))}</span></a>`).join('')}</div>`
    : '';
  const rcptMark = m.receipt === 'seen' ? '&#10003;&#10003; ' : m.receipt === 'delivered' ? '&#10003; ' : '';
  return `
  <div class="msg ${mine ? 'human' : esc(m.kind || 'note')} ${slot ? 'chat' : ''}"${m.qid ? ` id="q-${esc(m.qid)}"` : ''}>${slot}<div class="main">
    <div class="who">
      <span class="name">${esc(mine ? d.human : lead)}</span>
      ${mine ? '' : `<span class="kind">${esc(m.kind || 'note')}</span>`}
      ${m.ticket ? `<span class="tk">${esc(m.ticket)}</span>` : ''}
      ${m.receipt ? `<span class="rcpt ${esc(m.receipt)}">${rcptMark}${esc(m.receipt)}</span>` : ''}
      <span class="when">${esc(when(m.age_min))}</span>
    </div>
    ${m.text ? `<div class="body">${md(m.text)}</div>` : ''}
    ${shots}${videos}${downloads}
    ${m.link ? `<div class="link"><a href="${esc(m.link)}" target="_blank" rel="noopener">${esc(m.link)} &#8599;</a></div>` : ''}
  </div></div>`;
}

// The poll answers every two seconds, and a message's age and receipt change while it is on the
// page. Replacing the whole list each time restarted every video and reloaded every picture, so a
// message whose node is already here is changed in place, only where it differs, and a new message
// is inserted beside the others without touching them.
function patchList(list, items){
  if(!items.length){
    list.innerHTML = `<div class="none">${FESTIVE ? 'No messages yet. The sleigh is still loading.' : 'No messages yet.'}</div>`;
    return;
  }
  const have = new Map();
  for(const el of [...list.children]){
    if(el.dataset.key) have.set(el.dataset.key, el); else el.remove();
  }
  const t = document.createElement('template');
  items.forEach((it, i) => {
    t.innerHTML = it.html.trim();
    const fresh = t.content.firstElementChild;
    fresh.dataset.key = it.key;
    let el = have.get(it.key);
    if(el){ morph(el, fresh); have.delete(it.key); }
    else el = fresh;
    if(list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
  });
  for(const el of have.values()) el.remove();
}

// Makes `a` look like `b` by changing only what differs. A video or picture with the same src is
// left as it is, attributes too, since the viewer's own choices, such as Loop on a video, are
// attributes: so it keeps playing, keeps its position and keeps what the viewer set.
function morph(a, b){
  if(a.nodeType !== b.nodeType || a.nodeName !== b.nodeName){ a.replaceWith(b); return; }
  if(a.nodeType !== 1){ if(a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  if((a.nodeName === 'VIDEO' || a.nodeName === 'IMG') && a.getAttribute('src') === b.getAttribute('src')) return;
  if(a.isEqualNode(b)) return;
  for(const {name} of [...a.attributes]) if(!b.hasAttribute(name)) a.removeAttribute(name);
  for(const {name, value} of [...b.attributes]) if(a.getAttribute(name) !== value) a.setAttribute(name, value);
  const ac = [...a.childNodes], bc = [...b.childNodes];
  bc.forEach((c, i) => { if(i < ac.length) morph(ac[i], c); else a.appendChild(c); });
  for(let i = bc.length; i < ac.length; i++) ac[i].remove();
}

// Waiting questions and decisions, oldest first, in a collapsible panel.
let lastQueue = '', replyTo = null, replyQuote = '';
const firstLine = s => (String(s || '').split('\n').find(l => l.trim()) || '').replace(/^[#>*\s-]+/, '').trim();
const cardText = c => (c.questions && c.questions[0] ? c.questions[0].text : (c.blocked ? c.blocked.note : ''));
function renderQueue(d){
  const q = d.queue || [];
  if(typeof setNavBadge === 'function') setNavBadge('/messages', q.length);
  const panel = document.getElementById('queue'), qlist = document.getElementById('qlist');
  if(!panel || !qlist) return;
  document.getElementById('qcount').textContent = q.length;
  panel.classList.toggle('empty', !q.length);
  const sel = getSelection();
  if(!sel.isCollapsed && qlist.contains(sel.anchorNode)) return;
  const note = d.queue_note ? `<div class="qnote">${esc(d.queue_note)}</div>` : '';
  const html = note + (q.length ? q.map(c => {
    const kinds = (c.kinds || []).map(k => `<span class="kind">${esc(k)}</span>`).join('');
    const head = `${kinds}${c.ticket ? `<span class="tk">${esc(c.ticket)}</span>` : ''}<span class="when">${esc(when(c.age_min))}</span>`;
    const qs = (c.questions || []).map((x, n) => {
      const earlier = n ? `<div class="qearlier">Earlier on this</div>` : '';
      const go = x.in_thread ? `<a class="qgo" href="#q-${esc(x.id)}" data-go="${esc(x.id)}">Jump to thread &#8595;</a>` : '';
      const link = x.link ? `<div class="link"><a href="${esc(x.link)}" target="_blank" rel="noopener">${esc(x.link)} &#8599;</a></div>` : '';
      return `${earlier}<div class="qbody body">${md(x.text)}</div>${link}${go}`;
    }).join('');
    const only = c.unposted
      ? `<div class="qflag">Only the note from blocking the item: the question itself was never posted.</div><div class="qbody body">${md(c.blocked ? c.blocked.note : '')}</div>` : '';
    const blocked = !c.unposted && c.blocked ? `<div class="qblocked">Blocked since ${esc(clockOf(c.blocked.at))}</div>` : '';
    return `<div class="qi${c.unposted ? ' unposted' : ''}" data-card="${esc(c.id)}"><div class="qhead">${head}</div>${qs}${only}${blocked}
      <div class="qact"><button type="button" data-reply="${esc(c.id)}">Reply</button><button type="button" data-done="${esc(c.id)}">Mark handled</button></div></div>`;
  }).join('') : `<div class="none">${FESTIVE ? 'Nothing waiting on you. Time for a gingerbread.' : 'Nothing waiting on you.'}</div>`);
  if(html !== lastQueue){ qlist.innerHTML = html; lastQueue = html; }
  qItems = new Map(q.map(c => [c.id, c]));
}
const clockOf = t => { const d = new Date(t || ''); return isNaN(d) ? '?' : d.toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}); };
let qItems = new Map();

// quiet: after a reply, whose question may have left the queue on its own meanwhile (its ticket moved
// on). A refusal then says nothing worth showing under a message that was sent.
async function handled(id, quiet){
  err.textContent = '';
  try {
    const r = await fetch('/api/messages/handled', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id})});
    if(!r.ok && !(quiet && r.status === 400)) err.textContent = ((await r.json().catch(() => ({}))).error) || 'not marked handled';
  } catch { err.textContent = 'not marked handled: the board is not answering'; }
  lastQueue = '';
  await tick();
}

function startReply(id){
  const i = qItems.get(id);
  if(!i) return;
  const draft = unquote();
  replyTo = id;
  replyQuote = `> ${i.ticket ? i.ticket + ': ' : ''}${firstLine(cardText(i)).slice(0, 200)}\n\n`;
  t.value = replyQuote + draft;
  autoGrow();
  const rt = document.getElementById('replyto'), rp = document.getElementById('replying');
  if(rt) rt.textContent = `Replying to ${i.ticket || (i.kinds || []).join('+')} — sending marks it handled`;
  if(rp) rp.hidden = false;
  t.focus();
  t.setSelectionRange(t.value.length, t.value.length);
  if(typeof scrollTo === 'function') scrollTo({top: 0, behavior: 'smooth'});
}
function unquote(){
  const v = t.value;
  return replyQuote && v.startsWith(replyQuote) ? v.slice(replyQuote.length) : v;
}
function stopReply(){
  replyTo = null; replyQuote = '';
  const r = document.getElementById('replying');
  if(r) r.hidden = true;
}

addEventListener('DOMContentLoaded', () => {
  const qlist = document.getElementById('qlist');
  if(qlist){
    qlist.addEventListener('click', e => {
      const b = e.target.closest('[data-done],[data-reply],[data-go]');
      if(!b) return;
      if(b.dataset.done){ b.disabled = true; handled(b.dataset.done).finally(() => { if(b.isConnected) b.disabled = false; }); }
      else if(b.dataset.reply) startReply(b.dataset.reply);
      else if(b.dataset.go){
        const m = document.getElementById('q-' + b.dataset.go);
        if(!m) return;
        e.preventDefault();
        m.scrollIntoView({behavior: 'smooth', block: 'start'});
        m.classList.remove('flash'); void m.offsetWidth; m.classList.add('flash');
      }
    });
  }
  const unreply = document.getElementById('unreply');
  if(unreply) unreply.addEventListener('click', () => { t.value = unquote(); stopReply(); autoGrow(); t.focus(); });

  // Lightbox for image attachments
  const lb = document.getElementById('lightbox');
  const lbImg = document.getElementById('lightbox-img');
  const lbOpen = document.getElementById('lightbox-open');
  const lbClose = document.getElementById('lightbox-close');
  const closeLb = () => { if(lb) lb.hidden = true; if(lbImg) lbImg.removeAttribute('src'); };
  if(lb && lbImg && lbOpen){
    document.getElementById('list').addEventListener('click', e => {
      const a = e.target.closest('a[data-lightbox]');
      if(!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button > 0) return;
      e.preventDefault();
      lbImg.src = a.dataset.lightbox;
      lbOpen.href = a.dataset.lightbox;
      lb.hidden = false;
    });
    lb.addEventListener('click', e => { if(e.target === lb) closeLb(); });
    if(lbClose) lbClose.addEventListener('click', closeLb);
    addEventListener('keydown', e => { if(e.key === 'Escape' && !lb.hidden) closeLb(); });
  }
});

// Mark newest visible lead message as seen once per timestamp.
let seenPosted = null;
function markSeen(d){
  if(document.visibilityState !== 'visible') return;
  let newest = null;
  for(const m of d.messages){
    if(m.from !== 'lead' || !m.t || !Number.isFinite(Date.parse(m.t))) continue;
    if(!newest || Date.parse(m.t) > Date.parse(newest.t)) newest = m;
  }
  if(!newest || newest.t === seenPosted || newest.t === d.seen) return;
  if(d.seen && Date.parse(newest.t) <= Date.parse(d.seen)) return;
  const t = newest.t;
  seenPosted = t;
  fetch('/api/messages/seen', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({t})})
    .then(r => { if(r.status >= 500 && seenPosted === t) seenPosted = null; },() => { if(seenPosted === t) seenPosted = null; });
}
const tick = poll('/api/messages', render);
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') tick(); });

const t = document.getElementById('t'), b = document.getElementById('b'), err = document.getElementById('err');
const preview = document.getElementById('preview');
let pending = [];

function addImageFiles(files){
  for(const file of files){
    if(!file || !file.type || file.type.indexOf('image/') !== 0) continue;
    const p = {url: null}, reader = new FileReader();
    pending.push(p);
    reader.onload = () => { p.url = reader.result; drawPreview(); };
    reader.readAsDataURL(file);
  }
}

function drawPreview(){
  preview.innerHTML = '';
  for(const p of pending){
    if(!p.url) continue;
    const box = document.createElement('div'), img = document.createElement('img'), x = document.createElement('button');
    box.className = 'thumb'; img.src = p.url; img.alt = 'attached image';
    x.type = 'button'; x.title = 'Remove'; x.innerHTML = '&times;';
    x.addEventListener('click', () => { pending = pending.filter(q => q !== p); drawPreview(); });
    box.append(img, x); preview.append(box);
  }
  preview.hidden = !preview.childElementCount;
}
function clearPreview(){ pending = []; drawPreview(); }

t.addEventListener('paste', e => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  const files = [];
  for(const it of items){
    if(!it.type || it.type.indexOf('image/') !== 0) continue;
    const file = it.getAsFile();
    if(file){ files.push(file); e.preventDefault(); }
  }
  if(files.length) addImageFiles(files);
});

const attachBtn = document.getElementById('attach');
const fileInput = document.getElementById('fileinput');
if(attachBtn && fileInput){
  attachBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if(fileInput.files && fileInput.files.length) addImageFiles(fileInput.files);
    fileInput.value = '';
  });
}

const formEl = document.getElementById('f');
if(formEl){
  formEl.addEventListener('dragover', e => { e.preventDefault(); formEl.classList.add('dragover'); });
  formEl.addEventListener('dragleave', e => {
    if(e.relatedTarget && formEl.contains(e.relatedTarget)) return;
    formEl.classList.remove('dragover');
  });
  formEl.addEventListener('drop', e => {
    formEl.classList.remove('dragover');
    if(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length){
      e.preventDefault();
      addImageFiles(e.dataTransfer.files);
    }
  });
}

async function send(){
  const text = t.value.trim(), images = pending.filter(p => p.url).map(p => p.url), answered = replyTo;
  if(!text && !images.length) return;
  b.disabled = true; b.textContent = 'Sending…'; err.textContent = '';
  try {
    const r = await (await fetch('/api/messages', {method:'POST', headers:{'Content-Type':'application/json'},
                                                   body: JSON.stringify({text, images})})).json();
    if(r.ok){
      t.value = replyTo && replyTo !== answered ? replyQuote : ''; autoGrow(); clearPreview();
      if(replyTo === answered) stopReply();
      if(answered) await handled(answered, true); else await tick();
    } else { err.textContent = r.error || 'not sent'; }
  } catch { err.textContent = 'not sent: the board is not answering'; }
  b.disabled = false; b.textContent = 'Send'; t.focus();
}
document.getElementById('f').addEventListener('submit', e => { e.preventDefault(); send(); });
t.addEventListener('keydown', e => { if(e.key === 'Enter' && !e.shiftKey){ e.preventDefault(); send(); } });
function autoGrow(){
  if(!t.value){ t.style.height = ''; return; }
  t.style.height = 'auto';
  if(t.scrollHeight) t.style.height = Math.min(t.scrollHeight, 220) + 'px';
}
t.addEventListener('input', autoGrow);
autoGrow();
