// Schedules Web UI: CRUD, live cron preview, Run Now, toggle, expandable run history, and built-in watchers.
let latestData = null;
let lastSchedulesKey = null;
let lastWatchersKey = null;
let editingSchedule = null;
let initialRunAtLocal = '';
const openDetails = new Set();

function fmtTime(iso, tz) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(tz ? { timeZone: tz } : {}),
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

function fmtRelative(iso) {
  if (!iso) return '';
  const diff = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diff)) return '';
  const abs = Math.abs(diff);
  const m = Math.round(abs / 60000);
  const label = m < 1 ? '<1m' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d`;
  return diff >= 0 ? `in ${label}` : `${label} ago`;
}

function showToast(msg, isErr = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 4500);
}

async function apiReq(url, method, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' }, cache: 'no-store' };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderUserSchedules(d) {
  const list = d.schedules || [];
  const countEl = document.getElementById('user-count');
  const enabledCount = list.filter((s) => s.enabled).length;
  countEl.textContent = `${enabledCount} active / ${list.length} total`;

  const renderKey = JSON.stringify({ tz: d.timezone, schedules: list });
  if (renderKey === lastSchedulesKey) return;
  lastSchedulesKey = renderKey;

  const root = document.getElementById('user-list');
  if (!list.length) {
    root.innerHTML = `<div class="empty-card">${quiet('No user schedules yet. Click "+ New Schedule" to create one.')}</div>`;
    return;
  }

  root.innerHTML = list.map((s) => {
    const when = s.kind === 'recurring'
      ? `<span class="mono">${esc(s.cron)}</span> <span class="muted">(${esc(s.timezone || d.timezone)})</span>`
      : `<span>${esc(fmtTime(s.runAt))}</span>${s.completed ? ' <span class="badge missed">completed</span>' : ''}`;
    const target = s.target.type === 'agent'
      ? `Agent <b>${esc(s.target.agent)}</b>`
      : `Command <span class="mono">${esc(s.target.command)}</span>`;
    const nextStr = s.nextDueAt
      ? `${esc(fmtTime(s.nextDueAt, s.timezone))} <span class="muted">(${esc(fmtRelative(s.nextDueAt))})</span>`
      : '<span class="muted">—</span>';
    const lastStr = s.lastRunAt
      ? `<span class="badge ${esc(s.lastStatus || '')}">${esc(s.lastStatus || 'unknown')}</span> ${esc(fmtTime(s.lastRunAt))}`
      : '<span class="muted">Never</span>';
    const runs = [...(s.runs || [])].reverse();
    const isOpen = openDetails.has(s.id) ? ' open' : '';
    const runsHtml = runs.length
      ? `<details class="runs-box" data-runs-id="${esc(s.id)}"${isOpen}>
           <summary>Recent run history (${runs.length})</summary>
           <table class="runs-table">
             <thead><tr><th>Time</th><th>Slot</th><th>Status</th><th>Detail / Error</th></tr></thead>
             <tbody>${runs.map((r) => `
               <tr>
                 <td class="mono">${esc(fmtTime(r.at))}</td>
                 <td class="mono">${esc(r.slot === 'manual' ? 'manual' : fmtTime(r.slot, s.timezone))}</td>
                 <td><span class="badge ${esc(r.status)}">${esc(r.status)}</span></td>
                 <td class="mono">${esc(r.error || r.detail || '—')}</td>
               </tr>`).join('')}
             </tbody>
           </table>
         </details>`
      : '';

    return `<article class="sched-card${s.enabled ? '' : ' off'}" data-id="${esc(s.id)}">
      <div class="sched-top">
        <div class="sched-title-row">
          <span class="sched-name">${esc(s.name)}</span>
          <span class="badge ${esc(s.kind)}">${esc(s.kind)}</span>
          <span class="sched-id">${esc(s.id)}</span>
        </div>
        <div class="sched-actions">
          <label class="toggle">
            <input type="checkbox" class="act-toggle" data-id="${esc(s.id)}" ${s.enabled ? 'checked' : ''}>
            <span>${s.enabled ? 'Enabled' : 'Disabled'}</span>
          </label>
          <button type="button" class="btn sm act-run" data-id="${esc(s.id)}">Run Now</button>
          <button type="button" class="btn sm act-edit" data-id="${esc(s.id)}">Edit</button>
          <button type="button" class="btn sm danger act-del" data-id="${esc(s.id)}">Delete</button>
        </div>
      </div>
      <div class="sched-meta">
        <div class="meta-item"><span class="k">Schedule</span><span class="v">${when}</span></div>
        <div class="meta-item"><span class="k">Target</span><span class="v">${target}</span></div>
        <div class="meta-item"><span class="k">Next Due</span><span class="v">${nextStr}</span></div>
        <div class="meta-item"><span class="k">Last Run</span><span class="v">${lastStr}</span></div>
        <div class="meta-item"><span class="k">Catch-up</span><span class="v">${s.catchUpMinutes > 0 ? `${esc(s.catchUpMinutes)} min` : 'Skip missed'}</span></div>
      </div>
      ${s.target.type === 'agent' ? `<div class="prompt-preview">${esc(s.target.prompt)}</div>` : ''}
      ${s.lastError ? `<div class="err-line">${esc(s.lastError)}</div>` : ''}
      ${runsHtml}
    </article>`;
  }).join('');

  root.querySelectorAll('details[data-runs-id]').forEach((det) => {
    det.addEventListener('toggle', () => {
      const id = det.dataset.runsId;
      if (det.open) openDetails.add(id);
      else openDetails.delete(id);
    });
  });
}

function renderSystemWatchers(d) {
  const sw = d.systemWatchers || { daemonAlive: false, jobs: [] };
  const meta = document.getElementById('daemon-meta');
  meta.textContent = sw.daemonAlive
    ? `scheduler pid ${sw.pid} · every ${sw.checkSeconds}s`
    : 'scheduler daemon not running';

  const watchersKey = JSON.stringify(sw);
  if (watchersKey === lastWatchersKey) return;
  lastWatchersKey = watchersKey;

  const root = document.getElementById('system-list');
  const jobs = sw.jobs || [];
  if (!jobs.length) {
    root.innerHTML = `<div class="empty-card">No built-in system watchers configured.</div>`;
    return;
  }
  root.innerHTML = jobs.map((j) => {
    const exitBadge = j.running
      ? '<span class="badge busy-retry">running</span>'
      : j.lastExit === 0
        ? '<span class="badge ok">exit 0</span>'
        : j.lastExit != null
          ? `<span class="badge error">exit ${esc(j.lastExit)}</span>`
          : '<span class="badge missed">idle</span>';
    return `<div class="sys-card">
      <div class="sys-name"><span>${esc(j.name)}</span>${exitBadge}</div>
      <div class="sys-label">${esc(j.label)}</div>
      <div class="sys-row"><span>Next due</span><span>${esc(fmtTime(j.due))}</span></div>
      <div class="sys-row"><span>Last end</span><span>${esc(fmtTime(j.lastEnd))}</span></div>
    </div>`;
  }).join('');
}

function populateAgents(agents, selected) {
  const sel = document.getElementById('f-agent');
  const cur = selected ?? sel.value;
  sel.innerHTML = (agents || []).map((a) =>
    `<option value="${esc(a.name)}">${esc(a.name)} (${esc(a.role)}, ${esc(a.backend)})</option>`
  ).join('');
  if (cur && (agents || []).some((a) => a.name === cur)) sel.value = cur;
}

function toLocalDatetimeInput(iso) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600_000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.getSeconds() ? `${base}:${pad(d.getSeconds())}` : base;
}

function syncRunAtMin() {
  const input = document.getElementById('f-runat');
  const catchUp = Number(document.getElementById('f-catchup').value || 0);
  const enabled = document.getElementById('f-enabled').checked;
  if (!input.disabled && enabled && catchUp <= 0) {
    input.min = toLocalDatetimeInput(new Date().toISOString());
  } else {
    input.removeAttribute('min');
  }
}

function syncFormVisibility() {
  const kind = document.getElementById('f-kind').value;
  const isRecurring = kind === 'recurring';
  document.getElementById('recurring-fields').hidden = !isRecurring;
  document.getElementById('once-fields').hidden = isRecurring;
  document.getElementById('f-cron').disabled = !isRecurring;
  document.getElementById('f-tz').disabled = !isRecurring;
  document.getElementById('f-runat').disabled = isRecurring;
  const ttype = document.getElementById('f-target-type').value;
  const isAgent = ttype === 'agent';
  document.getElementById('agent-field').hidden = !isAgent;
  document.getElementById('prompt-field').hidden = !isAgent;
  document.getElementById('command-field').hidden = isAgent;
  document.getElementById('f-agent').disabled = !isAgent;
  document.getElementById('f-prompt').disabled = !isAgent;
  document.getElementById('f-command').disabled = isAgent;
  syncRunAtMin();
}

let previewTimer = null;
let previewSeq = 0;
async function updateCronPreview() {
  const seq = ++previewSeq;
  const box = document.getElementById('cron-preview');
  const cron = document.getElementById('f-cron').value.trim();
  const tz = document.getElementById('f-tz').value.trim() || latestData?.timezone || 'UTC';
  if (!cron) {
    box.className = 'preview-box';
    box.textContent = 'Enter a cron expression to preview next run times.';
    return;
  }
  try {
    const q = new URLSearchParams({ cron, tz, count: '3' });
    const data = await getJSON(`/api/schedules/preview?${q}`);
    if (seq !== previewSeq) return;
    box.className = 'preview-box';
    box.innerHTML = `Next runs in <b>${esc(data.timezone)}</b>:<ul>${(data.next || []).map((t) =>
      `<li>${esc(fmtTime(t, data.timezone))} (${esc(fmtRelative(t))})</li>`
    ).join('')}</ul>`;
  } catch (e) {
    if (seq !== previewSeq) return;
    box.className = 'preview-box err';
    box.textContent = e.message || 'Invalid cron expression';
  }
}

function scheduleCronPreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updateCronPreview, 180);
}

function openModal(sched) {
  const modal = document.getElementById('sched-modal');
  const errEl = document.getElementById('form-error');
  errEl.hidden = true;
  editingSchedule = sched ? { ...sched } : null;
  initialRunAtLocal = sched?.runAt ? toLocalDatetimeInput(sched.runAt) : '';
  document.getElementById('modal-title').textContent = sched ? `Edit Schedule: ${sched.id}` : 'New Schedule';
  document.getElementById('f-id').value = sched ? sched.id : '';
  document.getElementById('f-name').value = sched ? sched.name : '';
  document.getElementById('f-kind').value = sched ? sched.kind : 'recurring';
  document.getElementById('f-cron').value = sched?.cron || '30 8 * * 1-5';
  document.getElementById('f-tz').value = sched?.timezone || latestData?.timezone || 'UTC';
  document.getElementById('f-runat').value = sched?.runAt ? initialRunAtLocal : toLocalDatetimeInput();
  document.getElementById('f-catchup').value = String(sched?.catchUpMinutes ?? 0);
  document.getElementById('f-enabled').checked = sched ? Boolean(sched.enabled) : true;
  const targetType = sched?.target?.type || 'agent';
  document.getElementById('f-target-type').value = targetType;
  populateAgents(latestData?.agents || [], sched?.target?.type === 'agent' ? sched.target.agent : undefined);
  document.getElementById('f-prompt').value = sched?.target?.type === 'agent' ? sched.target.prompt : '';
  document.getElementById('f-command').value = sched?.target?.type === 'command' ? sched.target.command : '';
  syncFormVisibility();
  updateCronPreview();
  modal.showModal();
}

let refreshTick = null;

function render(d) {
  latestData = d;
  renderUserSchedules(d);
  renderSystemWatchers(d);
}

addEventListener('DOMContentLoaded', () => {
  const modal = document.getElementById('sched-modal');
  document.getElementById('btn-new').addEventListener('click', () => openModal(null));
  document.getElementById('modal-close').addEventListener('click', () => modal.close());
  document.getElementById('modal-cancel').addEventListener('click', () => modal.close());
  document.getElementById('f-kind').addEventListener('change', () => { syncFormVisibility(); updateCronPreview(); });
  document.getElementById('f-target-type').addEventListener('change', syncFormVisibility);
  document.getElementById('f-cron').addEventListener('input', scheduleCronPreview);
  document.getElementById('f-tz').addEventListener('input', scheduleCronPreview);
  document.getElementById('f-catchup').addEventListener('input', syncRunAtMin);
  document.getElementById('f-enabled').addEventListener('change', syncRunAtMin);

  document.querySelectorAll('.chip[data-cron]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('f-cron').value = btn.dataset.cron;
      updateCronPreview();
    });
  });

  document.getElementById('sched-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = document.getElementById('form-error');
    errEl.hidden = true;
    const id = document.getElementById('f-id').value.trim();
    const kind = document.getElementById('f-kind').value;
    const targetType = document.getElementById('f-target-type').value;
    const payload = {
      name: document.getElementById('f-name').value.trim(),
      catchUpMinutes: Number(document.getElementById('f-catchup').value || 0),
      enabled: document.getElementById('f-enabled').checked,
      target: targetType === 'agent'
        ? { type: 'agent', agent: document.getElementById('f-agent').value, prompt: document.getElementById('f-prompt').value }
        : { type: 'command', command: document.getElementById('f-command').value.trim() },
    };
    const isEdit = Boolean(id && editingSchedule);
    const kindChanged = !isEdit || kind !== editingSchedule.kind;
    if (kindChanged) payload.kind = kind;
    if (kind === 'recurring') {
      const cronVal = document.getElementById('f-cron').value.trim();
      const tzVal = document.getElementById('f-tz').value.trim();
      if (kindChanged || cronVal !== (editingSchedule.cron || '')) payload.cron = cronVal;
      if (kindChanged || tzVal !== (editingSchedule.timezone || '')) payload.timezone = tzVal;
    } else {
      const localVal = document.getElementById('f-runat').value;
      if (kindChanged || localVal !== initialRunAtLocal) {
        payload.runAt = localVal ? new Date(localVal).toISOString() : '';
      }
    }
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      if (id) {
        await apiReq(`/api/schedules/${encodeURIComponent(id)}`, 'PATCH', payload);
        showToast(`Updated schedule "${payload.name}"`);
      } else {
        await apiReq('/api/schedules', 'POST', payload);
        showToast(`Created schedule "${payload.name}"`);
      }
      modal.close();
      if (refreshTick) refreshTick();
    } catch (e) {
      errEl.textContent = e.message || 'Save failed';
      errEl.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  document.getElementById('user-list').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    const id = btn.dataset.id;
    if (!id) return;
    const sched = (latestData?.schedules || []).find((s) => s.id === id);

    if (btn.classList.contains('act-edit')) {
      if (sched) openModal(sched);
      return;
    }
    if (btn.classList.contains('act-run')) {
      btn.disabled = true;
      try {
        const res = await apiReq(`/api/schedules/${encodeURIComponent(id)}/run`, 'POST', {});
        const st = res.result?.status || 'ok';
        showToast(`Run Now (${id}): ${st}${res.result?.error ? ` — ${res.result.error}` : ''}`, st !== 'ok');
        if (refreshTick) refreshTick();
      } catch (e) {
        showToast(`Run Now failed: ${e.message}`, true);
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (btn.classList.contains('act-del')) {
      if (!confirm(`Delete schedule "${sched?.name || id}"?`)) return;
      btn.disabled = true;
      try {
        await apiReq(`/api/schedules/${encodeURIComponent(id)}`, 'DELETE');
        showToast(`Deleted schedule "${sched?.name || id}"`);
        if (refreshTick) refreshTick();
      } catch (e) {
        showToast(`Delete failed: ${e.message}`, true);
        btn.disabled = false;
      }
    }
  });

  document.getElementById('user-list').addEventListener('change', async (ev) => {
    const cb = ev.target.closest('.act-toggle');
    if (!cb) return;
    const id = cb.dataset.id;
    const enabled = cb.checked;
    cb.disabled = true;
    try {
      await apiReq(`/api/schedules/${encodeURIComponent(id)}`, 'PATCH', { enabled });
      showToast(`${enabled ? 'Enabled' : 'Disabled'} schedule ${id}`);
      if (refreshTick) refreshTick();
    } catch (e) {
      cb.checked = !enabled;
      showToast(`Toggle failed: ${e.message}`, true);
    } finally {
      cb.disabled = false;
    }
  });

  refreshTick = poll('/api/schedules', render);
});
