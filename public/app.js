/**
 * StateSync Studio – client
 *
 * All working state lives in one flat map of "fields":
 *   key -> { v: value, t: hybridLogicalClock, d: deviceId }
 * Keys: ui.* (tab, selection), workflow.stage, dash.title, w:<id>:<prop> (widgets),
 *       draft.notes, calc.expr (temporary work), pub.* (half-finished publish wizard),
 *       commit (last saved version), perm.role.
 * Every local edit is recorded in an offline queue (pending) and pushed to the server over a
 * WebSocket whenever one is available. Everything is also cached in localStorage so a closed
 * browser / crash / dead network loses nothing.
 */
(() => {
  'use strict';

  // ---------- identity & storage ----------
  const clean = (s) => String(s || '').toLowerCase().replace(/[^\w-]/g, '').slice(0, 32);
  const Q = new URLSearchParams(location.search);
  const USER = clean(Q.get('u')) || clean(localStorage.getItem('ss:user')) || 'demo';
  const DEVICE = clean(Q.get('d')) || clean(localStorage.getItem('ss:device')) || 'laptop-a';
  try { localStorage.setItem('ss:user', USER); localStorage.setItem('ss:device', DEVICE); } catch {}
  const NS = `ss:${USER}:${DEVICE}:`;
  const load = (k, d) => { try { const v = localStorage.getItem(NS + k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch {} };

  // ---------- state ----------
  let fields = load('fields', {});
  let pending = load('pending', {});      // key -> op awaiting server ack (the offline queue)
  let conflicts = load('conflicts', []);
  let clock = load('clock', 0);
  let simOffline = load('sim', false);
  let devices = [];
  let online = false;
  let lastSync = load('lastSync', 0);
  let inflight = false;
  let showRaw = false;
  let hydrated = false;
  let userNavigated = false;
  let banner = null;
  let ws = null;
  let backoff = 500;

  const view = { tab: 'canvas', selected: '' };
  const STAGES = ['Draft', 'Configure', 'Review', 'Publish'];

  const tick = () => (clock = Math.max(clock + 1, Date.now()));
  const val = (k, d) => (fields[k] && fields[k].v !== undefined && fields[k].v !== null ? fields[k].v : d);
  const beats = (a, b) => (a.t !== b.t ? a.t > b.t : String(a.d) > String(b.d));
  const role = () => val('perm.role', 'editor');
  const readOnly = () => role() === 'viewer';

  let saveTimer = null;
  function persistAll() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      save('fields', fields); save('pending', pending); save('conflicts', conflicts);
      save('clock', clock); save('sim', simOffline); save('lastSync', lastSync);
    }, 80);
  }

  // ---------- state capture ----------
  function setField(key, v) {
    if (readOnly() && !(key.startsWith('ui.') || key === 'perm.role')) return;
    const cur = fields[key];
    const t = tick();
    const base = pending[key] ? pending[key].base : cur ? cur.t : 0;
    pending[key] = { key, v, t, base };
    fields[key] = { v, t, d: DEVICE };
    persistAll();
    scheduleFlush();
    scheduleRender();
  }

  function mergeRemote(key, rec) {
    clock = Math.max(clock, rec.t);
    if (!fields[key] || beats(rec, fields[key])) { fields[key] = rec; return true; }
    return false;
  }

  // ---------- derived model ----------
  function widgetIds() {
    const ids = [];
    for (const k in fields) {
      const m = k.match(/^w:([^:]+):type$/);
      if (m && !val(`w:${m[1]}:del`, false)) ids.push(m[1]);
    }
    return ids.sort();
  }
  const wf = (id, p, d = '') => val(`w:${id}:${p}`, d);

  function snapshot() {
    const s = { 'dash.title': val('dash.title', 'Untitled dashboard') };
    for (const id of widgetIds()) for (const p of ['type', 'title', 'value']) s[`w:${id}:${p}`] = wf(id, p);
    return s;
  }
  function unsavedGroups() {
    let base = {};
    try { base = JSON.parse(val('commit', 'null'))?.snap || {}; } catch {}
    const cur = snapshot();
    const groups = new Set();
    for (const k of new Set([...Object.keys(cur), ...Object.keys(base)])) {
      if (cur[k] !== base[k]) groups.add(k.startsWith('w:') ? k.split(':')[1] : k);
    }
    return groups;
  }
  const unsavedCount = () => unsavedGroups().size;

  function safeEval(expr) {
    if (!/^[\d\s+\-*/().,%^]*$/.test(expr) || !expr.trim()) return null;
    try {
      const r = Function(`"use strict";return (${expr.replace(/\^/g, '**').replace(/,/g, '')})`)();
      return Number.isFinite(r) ? r : null;
    } catch { return null; }
  }

  // ---------- networking / offline queue ----------
  let flushTimer = null;
  function scheduleFlush() { clearTimeout(flushTimer); flushTimer = setTimeout(flush, 200); }
  function flush() {
    if (!ws || ws.readyState !== 1 || !online || inflight || simOffline) return;
    const ops = Object.values(pending);
    if (!ops.length) return;
    inflight = true;
    ws.send(JSON.stringify({ type: 'push', id: String(Date.now()), ops }));
  }

  function connect() {
    if (simOffline || ws) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    try { ws = new WebSocket(`${proto}://${location.host}/ws?u=${USER}&d=${DEVICE}`); } catch { return retry(); }
    ws.onopen = () => { backoff = 500; };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = () => { ws = null; online = false; inflight = false; scheduleRender(); retry(); };
    ws.onerror = () => {};
  }
  function retry() { if (!simOffline) setTimeout(connect, (backoff = Math.min(backoff * 2, 5000))); }

  function addConflict(c) {
    if (conflicts.some((x) => x.id === c.id)) return;
    conflicts.push({ ...c, done: false });
    conflicts = conflicts.slice(-50);
  }

  function onMessage(m) {
    if (m.type === 'hello') {
      for (const k in m.fields) mergeRemote(k, m.fields[k]);
      (m.conflicts || []).forEach(addConflict);
      devices = m.devices || [];
      online = true; lastSync = Date.now();
      if (!hydrated) { hydrated = true; restoreView(); makeBanner(); }
      flush();
    } else if (m.type === 'ops') {
      for (const op of m.ops) mergeRemote(op.key, { v: op.v, t: op.t, d: op.d });
      lastSync = Date.now();
    } else if (m.type === 'ack') {
      inflight = false;
      for (const a of m.accepted) if (pending[a.key] && pending[a.key].t === a.t) delete pending[a.key];
      for (const r of m.rejected) {
        if (pending[r.key] && pending[r.key].t === r.opT) delete pending[r.key];
        fields[r.key] = r.current;
      }
      lastSync = Date.now();
      if (Object.keys(pending).length) flush();
    } else if (m.type === 'conflicts') {
      m.items.forEach(addConflict);
    } else if (m.type === 'presence') {
      devices = m.devices;
    }
    persistAll();
    scheduleRender();
  }

  // ---------- reconstruct & resume ----------
  function restoreView() {
    if (userNavigated) return;
    view.tab = val('ui.tab', 'canvas');
    view.selected = val('ui.selected', '');
  }
  const ago = (t) => {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
  };
  function makeBanner() {
    const keys = Object.keys(fields).filter((k) => k !== 'perm.role');
    if (!keys.length) return;
    const last = keys.map((k) => fields[k]).sort((a, b) => b.t - a.t)[0];
    const parts = [];
    const tabName = { canvas: 'Canvas', data: 'Data & scratchpad', publish: 'Publish' }[val('ui.tab', 'canvas')];
    parts.push(`on the <b>${tabName}</b> tab`);
    const sel = val('ui.selected', '');
    if (sel && widgetIds().includes(sel)) parts.push(`editing widget <b>“${esc(wf(sel, 'title'))}”</b>`);
    parts.push(`at workflow stage <b>${val('workflow.stage', 'Draft')}</b>`);
    const n = unsavedCount();
    if (n) parts.push(`with <b>${n} unsaved change${n > 1 ? 's' : ''}</b>`);
    if (val('draft.notes', '')) parts.push('plus your scratchpad notes');
    if (val('calc.expr', '')) parts.push('and a temporary calculation');
    if (val('pub.step', 1) > 1 && !val('pub.done', null)) parts.push(`and were at <b>step ${val('pub.step', 1)} of 3</b> of publishing`);
    const where = last.d === DEVICE ? 'this device' : `<b>${esc(last.d)}</b>`;
    banner = `Welcome back. Last activity was on ${where} ${ago(last.t)}. You were ${parts.join(', ')}. Everything has been reconstructed here.`;
  }
  setTimeout(() => { if (!hydrated) { hydrated = true; restoreView(); makeBanner(); scheduleRender(); } }, 1500);

  // ---------- rendering ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const short = (v, n = 38) => { const s = String(v ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
  let raf = 0;
  function scheduleRender() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }

  function labelKey(k) {
    if (k === 'dash.title') return 'the dashboard title';
    const m = k.match(/^w:([^:]+):(\w+)$/);
    if (m) return `“${short(wf(m[1], 'title', 'widget'), 24)}” ${m[2]}`;
    return k;
  }

  function widgetHTML(id) {
    const type = wf(id, 'type'); const title = wf(id, 'title'); const v = wf(id, 'value');
    let body = '';
    if (type === 'metric') body = `<div class="big">${esc(v) || '–'}</div>`;
    else if (type === 'bars') {
      const nums = String(v).split(',').map(Number).filter((n) => !isNaN(n));
      const max = Math.max(1, ...nums);
      body = `<div class="bars">${nums.map((n) => `<i style="height:${Math.round((n / max) * 100)}%"></i>`).join('')}</div>`;
    } else body = `<div class="note">${esc(v)}</div>`;
    return `<div class="widget ${view.selected === id ? 'sel' : ''}" data-action="select" data-id="${id}">
      <div class="wt">${esc(title)}</div>${body}</div>`;
  }

  function inspectorHTML() {
    const id = view.selected;
    if (!id || !widgetIds().includes(id)) return `<div class="hint">Select a widget to edit it. Your selection is part of the state that gets restored.</div>`;
    const type = wf(id, 'type');
    const vl = { metric: 'Value', bars: 'Data (comma-separated numbers)', note: 'Text' }[type];
    const d = readOnly() ? 'disabled' : '';
    return `<label>Title</label><input ${d} data-bind="w:${id}:title" data-focus="t${id}" value="${esc(wf(id, 'title'))}">
      <label>${vl}</label>${type === 'note'
        ? `<textarea ${d} data-bind="w:${id}:value" data-focus="v${id}">${esc(wf(id, 'value'))}</textarea>`
        : `<input ${d} data-bind="w:${id}:value" data-focus="v${id}" value="${esc(wf(id, 'value'))}">`}
      <div class="row" style="margin-top:10px"><button class="danger" ${d} data-action="delWidget" data-id="${id}">Delete widget</button></div>`;
  }

  function canvasTab() {
    const ids = widgetIds(); const d = readOnly() ? 'disabled' : ''; const n = unsavedCount();
    return `<div class="card">
      <div class="toolbar">
        <input class="grow" ${d} data-bind="dash.title" data-focus="dt" value="${esc(val('dash.title', 'Untitled dashboard'))}" placeholder="Dashboard title">
        <span class="badge ${n ? '' : 'clean'}">${n ? `${n} unsaved change${n > 1 ? 's' : ''}` : 'All changes saved'}</span>
        <button class="primary" ${d} data-action="commit">Save version</button>
      </div>
      <div class="toolbar">
        <span class="hint" style="margin:0">Add:</span>
        <button ${d} data-action="addWidget" data-type="metric">+ Metric</button>
        <button ${d} data-action="addWidget" data-type="bars">+ Bar chart</button>
        <button ${d} data-action="addWidget" data-type="note">+ Note</button>
      </div>
      ${ids.length ? `<div class="canvas">${ids.map(widgetHTML).join('')}</div>`
        : `<div class="empty">Your dashboard is empty.<br><br><button class="primary" ${d} data-action="sample">Load sample dashboard</button></div>`}
    </div>
    <div class="card"><h3>Inspector</h3>${inspectorHTML()}</div>`;
  }

  function dataTab() {
    const d = readOnly() ? 'disabled' : '';
    const expr = val('calc.expr', ''); const res = safeEval(expr);
    return `<div class="card"><h3>Scratchpad (unsaved work)</h3>
      <textarea ${d} data-bind="draft.notes" data-focus="notes" placeholder="Jot down ideas… they follow you to every device, even before you save.">${esc(val('draft.notes', ''))}</textarea></div>
      <div class="card"><h3>What-if calculator (temporary calculation)</h3>
      <input ${d} data-bind="calc.expr" data-focus="calc" value="${esc(expr)}" placeholder="e.g. (1200 * 1.15) - 340">
      <div class="calc-out">${res === null ? '–' : esc(+res.toFixed(6))}</div>
      <div class="hint">This is never saved to the dashboard, but it is reconstructed on whichever device you open next.</div></div>`;
  }

  function publishTab() {
    const done = val('pub.done', null); const step = val('pub.step', 1);
    const d = readOnly() ? 'disabled' : '';
    if (done) return `<div class="card success"><h3>Published</h3>
      <p>“${esc(val('dash.title', ''))}” was published by <b>${esc(done.by)}</b> ${ago(done.at)} to <b>${esc(val('pub.target', ''))}</b> (${esc(val('pub.visibility', ''))}).</p>
      <button ${d} data-action="pubReset">Start a new publish</button></div>`;
    const n = unsavedCount();
    const title = val('dash.title', 'Untitled dashboard');
    let body = '';
    if (step === 1) body = `<label>Where should it go?</label>
      <select ${d} data-bind="pub.target" data-focus="pt">${['Internal portal', 'Public link', 'Email report'].map((o) => `<option ${val('pub.target', 'Internal portal') === o ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
    else if (step === 2) body = `<label>Who can see it?</label>
      <select ${d} data-bind="pub.visibility" data-focus="pv">${['Team only', 'Whole organisation', 'Anyone with the link'].map((o) => `<option ${val('pub.visibility', 'Team only') === o ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
    else body = `<p>Target: <b>${esc(val('pub.target', 'Internal portal'))}</b> · Visibility: <b>${esc(val('pub.visibility', 'Team only'))}</b></p>
      <label>Type the dashboard title (“${esc(title)}”) to confirm</label>
      <input ${d} data-bind="pub.confirmText" data-focus="pc" value="${esc(val('pub.confirmText', ''))}">
      ${n ? `<div class="hint" style="color:var(--warn)">Save a version first: you have ${n} unsaved change${n > 1 ? 's' : ''}.</div>` : ''}`;
    const canPublish = !readOnly() && !n && val('pub.confirmText', '') === title;
    return `<div class="card"><h3>Publish wizard (partially completed action)</h3>
      <div class="wizard-steps">${[1, 2, 3].map((i) => `<span class="${i === step ? 'on' : ''}">Step ${i}</span>`).join('')}</div>
      ${body}
      <div class="row" style="margin-top:14px">
        <button ${step === 1 ? 'disabled' : ''} data-action="pubStep" data-n="-1">Back</button>
        ${step < 3 ? `<button class="primary" ${d} data-action="pubStep" data-n="1">Next</button>`
          : `<button class="primary" ${canPublish ? '' : 'disabled'} data-action="publish">Publish</button>`}
      </div>
      <div class="hint">Close the tab mid-wizard, or switch device: you resume at the same step with your inputs intact.</div></div>`;
  }

  function aside() {
    const pc = Object.keys(pending).length;
    const mine = conflicts.filter((c) => c.lost.d === DEVICE && !c.done);
    return `<div class="card"><h3>Sync</h3>
        <div class="dev"><span class="dot ${online ? 'on' : ''}"></span>${online ? 'Connected' : simOffline ? 'Offline (simulated)' : 'Offline, changes queue locally'}</div>
        <div class="hint">${pc} change${pc === 1 ? '' : 's'} waiting to sync · last sync ${lastSync ? ago(lastSync) : 'never'}</div>
        <label>Your role (restored with the state)</label>
        <select data-bind="perm.role" data-focus="role">${['viewer', 'editor', 'admin'].map((r) => `<option ${role() === r ? 'selected' : ''}>${r}</option>`).join('')}</select>
        <div class="hint">Viewers can navigate but not edit.</div></div>
      <div class="card"><h3>Devices</h3>
        ${devices.length ? devices.map((x) => `<div class="dev"><span class="dot ${x.online ? 'on' : ''}"></span><b>${esc(x.name)}</b>${x.name === DEVICE ? ' (this)' : ''}<span class="hint" style="margin:0 0 0 auto">${x.online ? 'online' : x.lastSeen ? ago(x.lastSeen) : ''}</span></div>`).join('') : '<div class="hint">No server connection yet.</div>'}
        <div class="hint">Open another tab with <code>?d=tablet-b</code> to act as a second device.</div></div>
      <div class="card"><h3>Conflicts ${mine.length ? `(${mine.length})` : ''}</h3>
        ${mine.length ? mine.map((c) => `<div class="conflict">Your edit to ${esc(labelKey(c.key))} (<q>${esc(short(c.lost.v))}</q>) clashed with <b>${esc(c.won.d)}</b>'s (<q>${esc(short(c.won.v))}</q>). The newer one won.
          <div class="row"><button data-action="restoreMine" data-id="${esc(c.id)}">Restore mine</button><button class="ghost" data-action="dismiss" data-id="${esc(c.id)}">Keep theirs</button></div></div>`).join('')
        : '<div class="hint">None. Concurrent edits to different fields merge automatically; same-field clashes land here.</div>'}</div>
      <div class="card"><h3>Try the demo</h3><ol>
        <li><b>Laptop A</b>: load the sample dashboard, edit a title, type in the scratchpad.</li>
        <li>Click <b>Simulate offline</b> and keep editing.</li>
        <li>Open <code>/?d=tablet-b</code> in another tab: your state is reconstructed.</li>
        <li>Edit the same title on both while A is offline, then go back online to see conflict handling.</li></ol>
        <details ${showRaw ? 'open' : ''} style="margin-top:8px"><summary data-action="raw">Inspect raw synced state</summary>${showRaw ? `<pre>${esc(JSON.stringify(fields, null, 1))}</pre>` : ''}</details></div>`;
  }

  function render() {
    const app = document.getElementById('app');
    const a = document.activeElement;
    const fid = a && a.dataset ? a.dataset.focus : null;
    const sel = fid && a.selectionStart != null ? [a.selectionStart, a.selectionEnd] : null;
    const scrolls = [...app.querySelectorAll('textarea,pre')].map((e) => e.scrollTop);

    const stage = val('workflow.stage', 'Draft'); const si = STAGES.indexOf(stage);
    const cls = simOffline || !online ? 'off' : Object.keys(pending).length ? 'sync' : 'ok';
    const label = simOffline ? 'Offline (simulated)' : !online ? 'Offline' : Object.keys(pending).length ? 'Syncing…' : 'Synced';

    app.innerHTML = `
      <header>
        <div class="brand"><span class="logo">⟳</span>StateSync <small>Studio</small></div>
        <div class="hdr-right">
          <span class="pill">user <b>${esc(USER)}</b></span>
          <span class="pill">device <b>${esc(DEVICE)}</b></span>
          <span class="pill ${cls}">● ${label}</span>
          <button data-action="toggleSim">${simOffline ? 'Go online' : 'Simulate offline'}</button>
        </div>
      </header>
      <div class="stepper">${STAGES.map((s, i) => `<button class="step ${i === si ? 'current' : i < si ? 'done' : ''}" data-action="stage" data-s="${s}" ${readOnly() ? 'disabled' : ''}>${i < si ? '✓ ' : ''}${s}</button>`).join('')}</div>
      ${banner ? `<div class="banner"><div>${banner}</div><button class="ghost" data-action="closeBanner">Dismiss</button></div>` : ''}
      <div class="layout"><main>
        <div class="tabs">${[['canvas', 'Canvas'], ['data', 'Data & scratchpad'], ['publish', 'Publish']].map(([k, n]) => `<button class="tab ${view.tab === k ? 'active' : ''}" data-action="tab" data-t="${k}">${n}</button>`).join('')}</div>
        ${view.tab === 'canvas' ? canvasTab() : view.tab === 'data' ? dataTab() : publishTab()}
      </main><aside>${aside()}</aside></div>`;

    if (fid) {
      const el = app.querySelector(`[data-focus="${fid}"]`);
      if (el) { el.focus(); if (sel) try { el.setSelectionRange(sel[0], sel[1]); } catch {} }
    }
    app.querySelectorAll('textarea,pre').forEach((e, i) => { if (scrolls[i]) e.scrollTop = scrolls[i]; });
  }

  // ---------- events ----------
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 4);
  function addWidget(type, title, value) {
    const id = uid();
    setField(`w:${id}:type`, type); setField(`w:${id}:title`, title); setField(`w:${id}:value`, value);
    return id;
  }
  function go(tab) { userNavigated = true; view.tab = tab; setField('ui.tab', tab); }

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]'); if (!el) return;
    const act = el.dataset.action; const D = el.dataset;
    if (act === 'tab') go(D.t);
    else if (act === 'select') { userNavigated = true; view.selected = D.id; setField('ui.selected', D.id); }
    else if (act === 'stage') setField('workflow.stage', D.s);
    else if (act === 'addWidget') {
      const t = D.type;
      const id = addWidget(t, { metric: 'New metric', bars: 'New chart', note: 'Note' }[t], { metric: '0', bars: '4,7,3,9,6', note: '' }[t]);
      view.selected = id; setField('ui.selected', id);
    } else if (act === 'delWidget') { setField(`w:${D.id}:del`, true); view.selected = ''; setField('ui.selected', ''); }
    else if (act === 'sample') {
      setField('dash.title', 'Sales Overview');
      const a = addWidget('metric', 'Revenue (₹)', '12,40,000'); addWidget('bars', 'Weekly orders', '12,18,9,22,17,26,20');
      addWidget('note', 'Insight', 'Orders dip mid-week. Test a Wednesday promo.');
      view.selected = a; setField('ui.selected', a); setField('workflow.stage', 'Configure');
    } else if (act === 'commit') setField('commit', JSON.stringify({ at: Date.now(), by: DEVICE, snap: snapshot() }));
    else if (act === 'pubStep') setField('pub.step', Math.min(3, Math.max(1, val('pub.step', 1) + Number(D.n))));
    else if (act === 'publish') { setField('pub.done', { at: Date.now(), by: DEVICE }); setField('workflow.stage', 'Publish'); }
    else if (act === 'pubReset') { setField('pub.done', null); setField('pub.step', 1); setField('pub.confirmText', ''); }
    else if (act === 'toggleSim') {
      simOffline = !simOffline; persistAll();
      if (simOffline) { if (ws) ws.close(); online = false; } else { backoff = 500; connect(); }
      scheduleRender();
    } else if (act === 'restoreMine') {
      const c = conflicts.find((x) => x.id === D.id);
      if (c) { c.done = true; setField(c.key, c.lost.v); }
    } else if (act === 'dismiss') { const c = conflicts.find((x) => x.id === D.id); if (c) c.done = true; persistAll(); scheduleRender(); }
    else if (act === 'closeBanner') { banner = null; scheduleRender(); }
    else if (act === 'raw') { e.preventDefault(); showRaw = !showRaw; scheduleRender(); }
  });

  document.addEventListener('input', (e) => {
    const k = e.target.dataset && e.target.dataset.bind;
    if (k) setField(k, e.target.value);
  });

  window.addEventListener('online', () => { if (!ws) { backoff = 500; connect(); } });
  window.addEventListener('offline', () => { online = false; scheduleRender(); });
  window.addEventListener('beforeunload', () => { clearTimeout(saveTimer); save('fields', fields); save('pending', pending); save('conflicts', conflicts); save('clock', clock); });

  // ---------- boot ----------
  restoreView();
  render();
  connect();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  // test hook
  window.__ss = { get fields() { return fields; }, get pending() { return pending; }, DEVICE, USER };
})();
