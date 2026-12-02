// Earshot portal. Plain JS, no build step.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const init = { credentials: 'same-origin', ...opts, headers: { ...(opts.headers || {}) } };
  if (opts.json !== undefined) {
    init.body = JSON.stringify(opts.json);
    init.headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(path, init);
  if (r.status === 401) { showLogin(); throw new Error('signed out'); }
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch (_) {}
    throw new Error(msg);
  }
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}

// ---- sign in ----
function showLogin() { $('app').classList.add('hidden'); $('login').classList.remove('hidden'); $('tokenIn').focus(); }
$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('loginErr').textContent = '';
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: $('tokenIn').value }) });
  if (!r.ok) { $('loginErr').textContent = (await r.json()).detail || 'Could not sign in'; return; }
  $('tokenIn').value = '';
  start();
};

// ---- routing ----
function route() {
  const h = location.hash.replace(/^#/, '') || '/';
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  let nav = 'list';
  if (h.startsWith('/r/')) { showRec(decodeURIComponent(h.slice(3))); $('v-rec').classList.remove('hidden'); }
  else if (h === '/connect') { nav = 'connect'; showConnect(); $('v-connect').classList.remove('hidden'); }
  else if (h === '/server') { nav = 'server'; showServer(); $('v-server').classList.remove('hidden'); }
  else if (h === '/update') { nav = 'update'; showUpdate(); $('v-update').classList.remove('hidden'); }
  else { loadList(); $('v-list').classList.remove('hidden'); }
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('on', a.dataset.nav === nav));
}
window.addEventListener('hashchange', route);

// ---- status line ----
let status = null;
async function poll() {
  try {
    status = await api('/api/status');
    const busy = status.queue > 0;
    $('dot').className = 'dot ' + (status.state === 'error' ? 'bad' : busy ? 'busy' : 'ok');
    $('stateLine').textContent = status.state === 'error' ? 'problem: see Server'
      : busy ? `transcribing · ${status.queue} waiting` : status.state === 'idle' ? 'ready' : status.state;
    $('wave').dataset.busy = busy ? '1' : '';
    if (!busy) delete $('wave').dataset.busy;
    $('waveText').textContent = status.state === 'error' ? 'Has a problem. Open Server to see it.'
      : busy ? `Transcribing · ${status.queue} ${status.queue === 1 ? 'part' : 'parts'} waiting` : 'Ready · waiting for audio';
  } catch (_) {}
}

// ---- list ----
let qTimer;
$('q').oninput = () => { clearTimeout(qTimer); qTimer = setTimeout(loadList, 250); };
const CHIPS = { done: ['ok', 'Saved'], transcribing: ['busy', 'Transcribing'], recording: ['live', 'Recording'], failed: ['bad', 'Failed'] };
function chip(st) {
  const [k, t] = CHIPS[st] || ['', st];
  return `<span class="chip"><span class="dot ${k}"></span>${esc(t)}</span>`;
}
async function loadList() {
  const q = $('q').value.trim();
  const d = await api('/api/recordings?limit=100' + (q ? '&q=' + encodeURIComponent(q) : ''));
  $('recs').innerHTML = d.recordings.map((r) => `
    <a class="item" href="#/r/${encodeURIComponent(r.id)}">
      <div class="t"><span class="grow">${esc(r.title)}</span>${chip(r.status)}</div>
      <div class="m">${esc(r.started)} · ${Math.max(1, Math.round(r.audio_s / 60))} min · ${esc(r.source)}</div>
      <div class="p">${esc(r.preview) || '&nbsp;'}</div>
    </a>`).join('');
  $('recsEmpty').textContent = d.recordings.length ? '' : q ? 'Nothing found.'
    : 'No transcripts yet. Connect the phone (Connect, above) or upload an audio file.';
}

// upload
const drop = $('drop');
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); upload(e.dataTransfer.files); };
$('file').onchange = () => upload($('file').files);
async function upload(files) {
  for (const f of files) {
    drop.textContent = `Uploading ${f.name}…`;
    const fd = new FormData();
    fd.append('file', f);
    fd.append('started_ms', String(f.lastModified || Date.now()));
    try { await api('/api/upload', { method: 'POST', body: fd }); }
    catch (e) { alertLine(`Upload failed: ${e.message}`); }
  }
  drop.textContent = 'Uploaded. The transcript shows here when it is ready.';
  loadList(); poll();
}
function alertLine(msg) { $('recsEmpty').textContent = msg; }

// ---- one recording ----
let cur = null, recTimer = null;
async function showRec(id) {
  clearTimeout(recTimer);
  const r = await api('/api/recordings/' + encodeURIComponent(id));
  cur = r;
  $('recTitle').textContent = r.title;
  $('recMeta').textContent = `${r.started}${r.ended ? ' – ' + r.ended.slice(11) : ''} · ${Math.max(1, Math.round(r.audio_s / 60))} min of speech · ${r.source}`
    + (r.status !== 'done' ? ' · ' + r.status : '');
  $('recDl').href = `/api/recordings/${encodeURIComponent(id)}/text?download=true`;
  $('recRetry').classList.toggle('hidden', !r.failed);
  let html = '', job = null;
  for (const l of r.lines) {
    if (job !== null && l.job_id !== job) html += '<div class="gap"></div>';
    job = l.job_id;
    const t = new Date(l.t_ms).toTimeString().slice(0, 8);
    const who = l.speaker ? `<span class="who">Speaker ${l.speaker}</span>` : '';
    html += `<div class="ln s${l.speaker}"><div class="time">${t}</div><div>${who}${esc(l.text)}</div></div>`;
  }
  if (!r.lines.length) html = `<p class="muted">${r.pending ? 'Transcribing… this page updates by itself.' : 'No speech found.'}</p>`;
  $('recLines').innerHTML = html;
  if (r.pending && location.hash === '#/r/' + encodeURIComponent(id)) recTimer = setTimeout(() => showRec(id), 5000);
}
$('recTitle').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } };
$('recTitle').onblur = async () => {
  const t = $('recTitle').textContent.trim();
  if (cur && t && t !== cur.title) { await api('/api/recordings/' + encodeURIComponent(cur.id), { method: 'PATCH', json: { title: t } }); cur.title = t; }
};
$('recCopy').onclick = async () => {
  const text = await api(`/api/recordings/${encodeURIComponent(cur.id)}/text`);
  await navigator.clipboard.writeText(text);
  flash($('recCopy'), 'Copied');
};
$('recDel').onclick = async () => {
  if (!confirm(`Delete "${cur.title}"? This cannot be undone.`)) return;
  await api('/api/recordings/' + encodeURIComponent(cur.id), { method: 'DELETE' });
  location.hash = '#/';
};
$('recRetry').onclick = async () => { await api(`/api/recordings/${encodeURIComponent(cur.id)}/retry`, { method: 'POST' }); showRec(cur.id); };

function flash(btn, text) { const o = btn.textContent; btn.textContent = text; setTimeout(() => (btn.textContent = o), 1500); }

// ---- connect ----
async function showConnect() {
  const p = await api('/api/pair');
  $('qr').innerHTML = p.qr_svg;
  $('pUrl').textContent = p.url;
  $('pTok').textContent = p.token;
  $('mUrl').textContent = p.mcp_url;
  $('mBase').textContent = p.url + '/mcp';
  $('ccCmd').textContent = `claude mcp add --transport http earshot ${p.mcp_url}`;
  $('localNote').classList.toggle('hidden', !p.local);
  showAnywhere();
}

// ---- anywhere access (paid address) ----
let awTimer = null;
async function showAnywhere(a) {
  a = a || await api('/api/anywhere');
  $('awBuy').href = a.buy_url;
  $('awDom').textContent = a.domain;
  const on = ['on', 'starting', 'error'].includes(a.state) && a.url;
  $('awOff').classList.toggle('hidden', !!on);
  $('awOn').classList.toggle('hidden', !on);
  if (on) {
    $('awUrl').textContent = a.url;
    $('awDot').className = 'dot ' + (a.state === 'on' ? 'ok' : a.state === 'error' ? 'bad' : 'busy');
    $('awMsg').textContent = a.state === 'on' ? 'Connected. Your phone can reach this server from anywhere.' : a.message;
    $('awNext').classList.toggle('hidden', a.state !== 'on');
  } else {
    $('awErr').textContent = a.state === 'ended' ? a.message + ' Paste a new code to turn it on again.' : '';
  }
  clearTimeout(awTimer);
  if (a.state === 'starting' && location.hash === '#/connect') awTimer = setTimeout(() => showConnect(), 3000);
}
let nameTimer = null;
$('awName').oninput = () => {
  const n = $('awName').value.trim().toLowerCase();
  $('awEx').textContent = n || 'your-name';
  clearTimeout(nameTimer);
  $('awNameMsg').innerHTML = '&nbsp;';
  if (n.length < 3) return;
  nameTimer = setTimeout(async () => {
    try {
      const r = await api('/api/anywhere/name?name=' + encodeURIComponent(n));
      $('awNameMsg').textContent = r.ok ? 'Free: ' + r.url : r.error;
    } catch (_) {}
  }, 400);
};
$('awGo').onclick = async () => {
  const b = $('awGo');
  $('awErr').textContent = '';
  if (!$('awCode').value.trim() || !$('awName').value.trim()) { $('awErr').textContent = 'Paste your code and type a name.'; return; }
  b.disabled = true; b.textContent = 'Turning on… (up to 30 s)';
  try {
    await api('/api/anywhere', { method: 'POST', json: { code: $('awCode').value, name: $('awName').value } });
    $('awCode').value = '';
    await showConnect();
  } catch (e) {
    $('awErr').textContent = e.message;
  } finally { b.disabled = false; b.textContent = 'Turn on'; }
};
$('awStop').onclick = async () => {
  if (!confirm('Turn off Anywhere access? The phone then reaches this server on your home Wi-Fi only. Your code still works if you want to turn it on again.')) return;
  await api('/api/anywhere', { method: 'DELETE' });
  await showConnect();
};
document.addEventListener('click', async (e) => {
  const id = e.target.dataset && e.target.dataset.copy;
  if (id) { await navigator.clipboard.writeText($(id).textContent); flash(e.target, 'Copied'); }
  const tab = e.target.dataset && e.target.dataset.tab;
  if (tab) {
    document.querySelectorAll('#aiTabs button').forEach((b) => b.classList.toggle('on', b === e.target));
    document.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== tab));
  }
});

// ---- server ----
async function showServer() {
  await poll();
  const s = status;
  const rows = [
    ['State', s.error ? `<span style="color:var(--bad)">${esc(s.error)}</span>` : esc(s.state)],
    ['Speech model', esc(s.model)],
    ['Runs on', `${s.device === 'cuda' ? 'NVIDIA GPU' : 'CPU'} <span class="muted">(${esc(s.device_note)})</span>`],
    ['Speaker models', s.speaker_models ? 'ready' : 'not downloaded (run: sudo earshot update)'],
    ['Transcripts', `${s.recordings} recordings, ${s.audio_hours} h of speech`],
    ['Speed', s.speed ? `${s.speed}× real time` : '—'],
    ['Waiting', s.queue + (s.failed ? ` · <span style="color:var(--bad)">${s.failed} failed</span>` : '')],
    ['Free disk', `${s.disk_free_gb} GB`],
    ['Address', esc(s.url)],
    ['Version', esc(s.version)],
  ];
  $('kv').innerHTML = rows.map(([k, v]) => `<div>${k}</div><div>${v}</div>`).join('');
  const d = await api('/api/settings');
  $('sModel').innerHTML = `<option value="auto">Automatic (large-v3 with a GPU, large-v3-turbo without)</option>` +
    Object.keys(d.models).map((m) => `<option value="${m}">${m}</option>`).join('');
  const st = d.settings;
  $('sModel').value = st.model; $('sDevice').value = st.device; $('sLang').value = st.language;
  $('sDiarize').checked = st.diarize; $('sSkip').checked = st.skip_background; $('sKeep').checked = st.keep_audio;
  const note = () => { $('sModelNote').textContent = d.models[$('sModel').value] || 'Picks the best model for this computer.'; };
  $('sModel').onchange = note; note();
}
$('sSave').onclick = async () => {
  await api('/api/settings', { method: 'PUT', json: {
    model: $('sModel').value, device: $('sDevice').value, language: $('sLang').value,
    diarize: $('sDiarize').checked, skip_background: $('sSkip').checked, keep_audio: $('sKeep').checked } });
  $('sSaved').textContent = 'Saved. A new model downloads before the next transcript.';
  setTimeout(() => ($('sSaved').textContent = ''), 5000);
};
$('rotate').onclick = async () => {
  if (!confirm('Make a new token? The phone and AI tools must be connected again.')) return;
  await api('/api/token', { method: 'POST' });
  location.hash = '#/connect';
};
$('mRotate').onclick = async () => {
  if (!confirm('Make a new MCP address? AI tools that use the old address stop working until you give them the new one.')) return;
  await api('/api/mcp-token', { method: 'POST' });
  await showConnect();
  $('mRotated').textContent = 'Done. Copy the new address above into your AI tools.';
};
// ---- updates ----
let upd = null, updTimer = null, sawUpdating = false;
function ago(sec) {
  if (!sec) return 'never';
  const m = Math.round((Date.now() / 1000 - sec) / 60);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}
async function loadUpdate() {
  try { upd = await api('/api/update'); } catch (_) { return null; }   // the server restarts during an update
  $('updBadge').classList.toggle('hidden', !upd.available);
  $('navUpdate').title = upd.available ? 'A new version is ready' : '';
  return upd;
}
function drawUpdate() {
  const u = upd;
  if (!u) { $('uMsg').textContent = 'Earshot is restarting with the new version…'; return; }
  const busy = u.pending || u.state === 'updating';
  $('uSetup').classList.toggle('hidden', u.installed);
  $('uCur').textContent = u.current || u.version || '…';
  $('uLatest').textContent = u.latest || '…';
  $('uChecked').textContent = u.pending ? 'checking…' : ago(u.checked);
  $('uMsg').textContent = !u.installed ? ''
    : u.state === 'updating' ? 'Updating. This takes 1–5 minutes. Earshot restarts at the end; this page reloads by itself.'
    : u.pending ? 'Asking the server…'
    : u.state === 'error' ? u.message
    : u.available ? `A new version is ready: ${u.notes.length} ${u.notes.length === 1 ? 'change' : 'changes'}. Your transcripts and settings stay.`
    : u.state === 'unknown' ? 'Not checked yet.' : 'Earshot is up to date.';
  $('uGo').classList.toggle('hidden', !u.available || busy || !u.installed);
  $('uCheck').disabled = busy || !u.installed;
  $('uNotesBox').classList.toggle('hidden', !u.notes.length);
  $('uNotes').innerHTML = u.notes.map((n) => `<li><span class="d">${esc(n.date)}</span><span>${esc(n.text)}</span></li>`).join('');
  $('uLogBox').classList.toggle('hidden', !u.log.length);
  $('uLog').textContent = u.log.join('\n');
}
async function showUpdate() {
  clearTimeout(updTimer);
  await loadUpdate();
  drawUpdate();
  const busy = !upd || upd.pending || upd.state === 'updating';
  if (busy) sawUpdating = sawUpdating || !upd || upd.state === 'updating';
  if (sawUpdating && upd && upd.state === 'done') { sawUpdating = false; setTimeout(() => location.reload(), 1500); return; }
  if (busy && location.hash === '#/update') updTimer = setTimeout(showUpdate, 2000);
}
$('uCheck').onclick = async () => { await api('/api/update', { method: 'POST', json: { action: 'check' } }); showUpdate(); };
$('uGo').onclick = async () => {
  if (!confirm('Update Earshot now? It restarts at the end (about 1–5 minutes). Recordings sent meanwhile wait on the phone.')) return;
  sawUpdating = true;
  await api('/api/update', { method: 'POST', json: { action: 'update' } });
  showUpdate();
};
setInterval(() => { if (!$('app').classList.contains('hidden')) loadUpdate(); }, 30 * 60 * 1000);

$('logout').onclick = async () => { await api('/api/logout', { method: 'POST' }); showLogin(); };

// ---- start ----
async function start() {
  try { await poll(); if (!status) return; } catch (_) { return; }
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  route();
  loadUpdate();
}
setInterval(() => { if (!$('app').classList.contains('hidden')) poll(); }, 5000);
start();
