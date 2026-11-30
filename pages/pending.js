// 5C Dashboard v1.41.0 · 2026-11-30 · Five Crafts s.r.o.
'use strict';

// ════════════════════════════════════════════════════════════════
// PENDING REVIEW — low-confidence proposals from the Teams→Claude runbook
// Reads Pending_Review from BOTH workbooks (BD + HR). The dashboard only
// flips Status (Approved / Rejected); the runbook applies Approved rows.
// ════════════════════════════════════════════════════════════════
let DATA_PENDING = [];
let _pendWb = 'all';            // 'all' | 'bd' | 'hr'
let _pendSort = 'conf';         // 'conf' | 'new'
let _pendSel = new Set();       // keys "wb:reviewId"
let _pendDeferred = new Set();  // "Later" — session only, rows stay Pending in Excel
let _pendShowDeferred = false;
let _pendLoadedOnce = false;
let _pendPromise = null;
let _pendErr = { bd: false, hr: false };

const PEND_ACTIONS = {
  create_opportunity: { icon:'⚡',  label:'New opportunity',    kind:'create' },
  create_company:     { icon:'🏢', label:'New company',        kind:'create' },
  create_contact:     { icon:'👤', label:'New contact',        kind:'create' },
  create_event:       { icon:'📅', label:'New event',          kind:'create' },
  create_task:        { icon:'✅', label:'New task',           kind:'create' },
  create_candidate:   { icon:'🧑‍💼', label:'New candidate',      kind:'create' },
  update_opportunity: { icon:'⚡',  label:'Update opportunity', kind:'update' },
  update_candidate:   { icon:'🧑‍💼', label:'Update candidate',   kind:'update' },
};

const _pendKey = it => it.wb + ':' + it.reviewId;

// ── Formatting helpers ───────────────────────────────────────────
function _pendHumanKey(k) {
  return String(k).replace(/[_\-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ').trim().replace(/^./, c => c.toUpperCase());
}
function _pendVal(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.map(_pendVal).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    return Object.entries(v).map(([k, x]) => { const s = _pendVal(x); return s ? `${_pendHumanKey(k)}: ${s}` : ''; })
      .filter(Boolean).join(' · ');
  }
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
}
function _pendValHtml(v) {
  const s = _pendVal(v);
  if (!s) return '';
  if (/^https?:\/\/\S+$/.test(s))
    return `<a href="${esc(s)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" style="color:var(--blue);word-break:break-all">${esc(s)}</a>`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return esc(fmtDate(s));
  return esc(s);
}
function _pendDate(v) {
  const s = String(v || '').trim();
  if (!s) return '—';
  if (/^\d+(\.\d+)?$/.test(s) && parseFloat(s) > 40000) {
    const d = new Date(Math.round((parseFloat(s) - 25569) * 86400000));
    const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${d.getUTCDate()} ${M[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return fmtDate(`${iso[1]}-${iso[2]}-${iso[3]}`);
  const eu = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (eu) return fmtDate(`${eu[3]}-${eu[2].padStart(2,'0')}-${eu[1].padStart(2,'0')}`);
  return s;
}
function _pendTitle(it) {
  const f = (it.fields && typeof it.fields === 'object') ? it.fields : {};
  const norm = x => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
  const pick = (...ks) => {
    for (const k of ks) {
      const kk = Object.keys(f).find(x => norm(x) === k);
      if (kk && _pendVal(f[kk]).trim()) return _pendVal(f[kk]).trim();
    }
    return '';
  };
  const t = (it.entityType + ' ' + it.action).toLowerCase();
  let s = '';
  if (t.includes('opportunity')) {
    s = [pick('client', 'company', 'companyname'), pick('project', 'projectscope', 'scope', 'name', 'title')].filter(Boolean).join(' · ');
  } else if (t.includes('contact') || t.includes('candidate')) {
    s = [pick('firstname', 'first'), pick('lastname', 'last', 'surname')].filter(Boolean).join(' ') || pick('displayname', 'fullname', 'name');
  }
  return s || pick('name', 'title', 'taskname', 'eventname', 'companyname', 'subject', 'project', 'company', 'client') || it.reviewId;
}
function _pendTeamsLink(it) {
  if (!it.msgId || typeof DATA_MSG_LINKS === 'undefined') return '';
  const ml = (DATA_MSG_LINKS || []).find(m => m.msgId === it.msgId && m.webUrl);
  return ml ? ml.webUrl : '';
}
function _pendConf(c) {
  const pct = Math.round((c || 0) * 100);
  const col = c >= 0.65 ? 'var(--blue)' : c >= 0.45 ? 'var(--amber)' : 'var(--red)';
  return `<div title="Confidence ${pct}%" style="display:flex;align-items:center;gap:6px;min-width:112px;flex-shrink:0">
    <div style="flex:1;height:6px;background:var(--border);border-radius:3px;overflow:hidden"><div style="width:${pct}%;height:100%;background:${col}"></div></div>
    <span style="font-size:.7rem;font-weight:700;color:${col};min-width:30px;text-align:right">${pct}%</span></div>`;
}
function _pendFieldsHtml(it) {
  if (!it.fields || typeof it.fields !== 'object') {
    return it.fieldsRaw
      ? `<pre style="margin:0;font-size:.7rem;white-space:pre-wrap;word-break:break-word;color:var(--slate)">${esc(it.fieldsRaw)}</pre>`
      : '<div style="font-size:.74rem;color:var(--slate2)">No fields</div>';
  }
  const entries = Object.entries(it.fields).filter(([, v]) => _pendVal(v) !== '');
  if (!entries.length) return '<div style="font-size:.74rem;color:var(--slate2)">No fields</div>';
  return `<div style="display:grid;grid-template-columns:minmax(110px,170px) 1fr;gap:5px 14px;font-size:.76rem">` +
    entries.map(([k, v]) =>
      `<div style="color:var(--slate);font-weight:600">${esc(_pendHumanKey(k))}</div><div style="color:var(--navy2);word-break:break-word">${_pendValHtml(v)}</div>`
    ).join('') + `</div>`;
}

// ── Data selection ───────────────────────────────────────────────
function _pendVisible() {
  let rows = DATA_PENDING.filter(it => it.status === 'Pending');
  if (_pendWb !== 'all') rows = rows.filter(it => it.wb === _pendWb);
  if (!_pendShowDeferred) rows = rows.filter(it => !_pendDeferred.has(_pendKey(it)));
  rows.sort((a, b) => _pendSort === 'conf'
    ? (b.confidence - a.confidence) || String(b.dateAdded).localeCompare(String(a.dateAdded))
    : String(b.dateAdded).localeCompare(String(a.dateAdded)) || (b.confidence - a.confidence));
  return rows;
}

// ── Rendering ────────────────────────────────────────────────────
function _pendCard(it, i) {
  const am = PEND_ACTIONS[it.action] || { icon:'📌', label:_pendHumanKey(it.action || 'Action'), kind:'create' };
  const kindCol = am.kind === 'update' ? 'var(--blue)' : 'var(--green)';
  const wbBadge = it.wb === 'hr'
    ? `<span style="font-size:.6rem;font-weight:700;padding:1px 6px;border-radius:4px;background:var(--purple-t);color:var(--purple)">HR</span>`
    : `<span style="font-size:.6rem;font-weight:700;padding:1px 6px;border-radius:4px;background:var(--blue-t);color:var(--blue)">BD</span>`;
  const link = _pendTeamsLink(it);
  const chips = (it.signals || '').split(',').map(s => s.trim()).filter(Boolean)
    .map(s => `<span style="font-size:.65rem;padding:1px 7px;border-radius:10px;background:#f1f5f9;color:var(--slate);border:1px solid var(--border)">${esc(s)}</span>`).join(' ');
  const deferred = _pendDeferred.has(_pendKey(it));
  return `<div class="pend-card" id="pend-c-${i}" style="background:var(--card);border:1px solid var(--border);border-radius:10px;margin-bottom:8px;overflow:hidden;${deferred ? 'opacity:.6' : ''}">
    <div onclick="pendToggle(${i})" style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;flex-wrap:wrap">
      <input type="checkbox" ${_pendSel.has(_pendKey(it)) ? 'checked' : ''} onclick="event.stopPropagation();pendSel(${i},this.checked)" style="width:15px;height:15px;accent-color:var(--blue);flex-shrink:0">
      <span style="font-size:1.15rem;flex-shrink:0">${am.icon}</span>
      <div style="flex:1;min-width:200px">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="font-size:.62rem;font-weight:700;text-transform:uppercase;letter-spacing:.4px;padding:1px 7px;border-radius:10px;border:1px solid ${kindCol};color:${kindCol};white-space:nowrap">${esc(am.label)}</span>
          ${wbBadge}
          <span style="font-size:.84rem;font-weight:700;color:var(--navy2)">${esc(_pendTitle(it))}</span>
          ${deferred ? '<span style="font-size:.62rem;color:var(--slate2)">⏳ later</span>' : ''}
        </div>
        <div style="font-size:.68rem;color:var(--slate2);margin-top:2px">${esc(it.channel || '—')} · ${esc(it.sender || '—')} · ${esc(_pendDate(it.dateAdded))} · ${esc(it.reviewId)}</div>
      </div>
      ${_pendConf(it.confidence)}
      <div style="display:flex;gap:5px;flex-shrink:0" onclick="event.stopPropagation()">
        <button onclick="pendAct(${i},'Approved')" style="padding:5px 11px;border-radius:7px;border:1px solid var(--green);background:var(--green-t);color:var(--green);cursor:pointer;font-size:.74rem;font-weight:700;font-family:var(--font)">✅ Approve</button>
        <button onclick="pendAct(${i},'Rejected')" style="padding:5px 11px;border-radius:7px;border:1px solid var(--red);background:var(--red-t);color:var(--red);cursor:pointer;font-size:.74rem;font-weight:700;font-family:var(--font)">❌ Reject</button>
        <button onclick="pendLater(${i})" title="Leave as Pending" style="padding:5px 10px;border-radius:7px;border:1px solid var(--border);background:var(--card);color:var(--slate);cursor:pointer;font-size:.74rem;font-family:var(--font)">⏳ Later</button>
      </div>
      <span id="pend-car-${i}" style="font-size:.7rem;color:var(--slate2);flex-shrink:0">▾</span>
    </div>
    <div id="pend-b-${i}" style="display:none;padding:12px 16px 14px 49px;border-top:1px solid var(--border);background:#fafbfd">
      <div style="font-size:.64rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--slate);margin-bottom:4px">Why Claude proposed this</div>
      <div style="font-size:.78rem;color:var(--navy2);margin-bottom:10px;white-space:pre-wrap">${esc(it.reasoning || '—')}</div>
      ${chips ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px">${chips}</div>` : ''}
      <div style="font-size:.64rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--slate);margin-bottom:6px">Proposed fields · ${esc(_pendHumanKey(it.entityType || 'entity'))}</div>
      ${_pendFieldsHtml(it)}
      <div style="font-size:.68rem;color:var(--slate2);margin-top:10px;display:flex;gap:12px;flex-wrap:wrap;align-items:center">
        <span>${it.wb === 'hr' ? 'HR_Candidates.xlsx' : '5C_Pipeline.xlsx'} · row ${it.row}</span>
        ${link ? `<a href="${esc(link)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" style="color:var(--blue);font-weight:600;text-decoration:none">↗ Open Teams message</a>`
               : (it.msgId ? `<span title="No Web URL in MessageLinks for this message">Msg ${esc(String(it.msgId).slice(-8))}</span>` : '')}
      </div>
    </div>
  </div>`;
}
function _pendEmptyHtml() {
  const bad = (_pendErr.bd || _pendErr.hr)
    ? `<div style="margin-top:8px;font-size:.74rem;color:var(--amber)">⚠ ${[_pendErr.bd ? 'BD' : '', _pendErr.hr ? 'HR' : ''].filter(Boolean).join(' + ')} Pending_Review sheet could not be read — check that the sheet exists.</div>` : '';
  return `<div style="text-align:center;padding:48px 16px;color:var(--slate2)">
    <div style="font-size:2rem;margin-bottom:8px">🎉</div>
    <div style="font-size:.9rem;font-weight:600;color:var(--slate)">Nothing waiting for review</div>
    <div style="font-size:.76rem;margin-top:4px">New low-confidence proposals appear here after the daily run.</div>${bad}</div>`;
}
function _pendListHtml() {
  const vis = _pendVisible();
  return vis.length ? vis.map(it => _pendCard(it, DATA_PENDING.indexOf(it))).join('') : _pendEmptyHtml();
}
function _pendHeadHtml() {
  const all = DATA_PENDING.filter(it => it.status === 'Pending');
  const nBd = all.filter(it => it.wb === 'bd').length, nHr = all.filter(it => it.wb === 'hr').length;
  const vis = _pendVisible();
  const nSel = vis.filter(it => _pendSel.has(_pendKey(it))).length;
  const nDef = all.filter(it => _pendDeferred.has(_pendKey(it))).length;
  const pill = (id, label, n) => `<button onclick="pendSetWb('${id}')" style="padding:5px 12px;border:none;font-size:.74rem;font-weight:600;cursor:pointer;font-family:var(--font);background:${_pendWb === id ? 'var(--navy2)' : 'var(--card)'};color:${_pendWb === id ? '#fff' : 'var(--slate)'}">${label} <span style="opacity:.7">${n}</span></button>`;
  const dis = nSel ? '' : 'disabled';
  const dstyle = nSel ? '' : 'opacity:.45;cursor:not-allowed;';
  return `
  <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
    <div style="font-size:.9rem;font-weight:700;color:var(--navy2)">📥 ${all.length} proposal${all.length === 1 ? '' : 's'} waiting for review</div>
    <div style="display:flex;border:1px solid var(--border);border-radius:8px;overflow:hidden">${pill('all', 'All', all.length)}${pill('bd', 'BD', nBd)}${pill('hr', 'HR', nHr)}</div>
    <select onchange="pendSetSort(this.value)" style="padding:5px 8px;border:1px solid var(--border);border-radius:7px;font-size:.74rem;font-family:var(--font);background:var(--card)">
      <option value="conf" ${_pendSort === 'conf' ? 'selected' : ''}>Sort: highest confidence</option>
      <option value="new" ${_pendSort === 'new' ? 'selected' : ''}>Sort: newest first</option>
    </select>
    <button onclick="pendReload()" title="Reload from Excel" style="padding:5px 10px;border:1px solid var(--border);border-radius:7px;background:var(--card);color:var(--slate);cursor:pointer;font-size:.74rem;font-family:var(--font)">↻ Refresh</button>
    ${nDef ? `<span onclick="pendToggleDeferred()" style="font-size:.72rem;color:var(--blue);cursor:pointer">${_pendShowDeferred ? 'Hide' : 'Show'} ${nDef} deferred</span>` : ''}
  </div>
  <div style="display:flex;align-items:center;gap:10px;padding:8px 14px;background:#f8fafc;border:1px solid var(--border);border-radius:9px;margin-bottom:10px;flex-wrap:wrap">
    <label style="display:flex;align-items:center;gap:6px;font-size:.74rem;color:var(--slate);cursor:pointer;margin:0;text-transform:none;letter-spacing:0;font-weight:500">
      <input type="checkbox" ${vis.length && nSel === vis.length ? 'checked' : ''} ${vis.length ? '' : 'disabled'} onchange="pendSelAll(this.checked)" style="width:15px;height:15px;accent-color:var(--blue)"> Select all (${vis.length})
    </label>
    <span id="pend-bulk-msg" style="font-size:.72rem;color:var(--slate2)">${nSel ? nSel + ' selected' : ''}</span>
    <div style="margin-left:auto;display:flex;gap:6px">
      <button ${dis} onclick="pendBulk('Approved')" style="${dstyle}padding:5px 12px;border-radius:7px;border:1px solid var(--green);background:var(--green-t);color:var(--green);cursor:pointer;font-size:.74rem;font-weight:700;font-family:var(--font)">✅ Approve selected</button>
      <button ${dis} onclick="pendBulk('Rejected')" style="${dstyle}padding:5px 12px;border-radius:7px;border:1px solid var(--red);background:var(--red-t);color:var(--red);cursor:pointer;font-size:.74rem;font-weight:700;font-family:var(--font)">❌ Reject selected</button>
    </div>
  </div>`;
}
function _pendDraw() {
  const out = document.getElementById('pending-out');
  if (!out) return;
  out.innerHTML = `<div id="pend-head">${_pendHeadHtml()}</div><div id="pend-list">${_pendListHtml()}</div>`;
}
function _pendUpdateBadge() {
  const n = DATA_PENDING.filter(it => it.status === 'Pending').length;
  const el = document.getElementById('pl-pending');
  if (!el) return;
  el.textContent = String(n);
  el.style.background = n ? 'var(--amber)' : '';
  el.style.color = n ? '#fff' : '';
}
function _pendAfterChange() {
  _pendUpdateBadge();
  const head = document.getElementById('pend-head');
  if (head) head.innerHTML = _pendHeadHtml();
  const list = document.getElementById('pend-list');
  if (list && !list.querySelector('.pend-card')) list.innerHTML = _pendEmptyHtml();
}
function _pendSetBusy(i, on) {
  const el = document.getElementById('pend-c-' + i);
  if (el) { el.style.opacity = on ? '.5' : ''; el.style.pointerEvents = on ? 'none' : ''; }
}
function _pendRemoveCard(i, animate) {
  const el = document.getElementById('pend-c-' + i);
  if (!el) return;
  if (animate) { el.style.transition = 'opacity .25s'; el.style.opacity = '0'; setTimeout(() => { el.remove(); _pendAfterChange(); }, 260); }
  else el.remove();
}

// ── Loading ──────────────────────────────────────────────────────
function loadPendingReview() {
  if (_pendPromise) return _pendPromise;
  if (typeof P === 'undefined' || typeof P.loadPendingReview !== 'function') { _pendLoadedOnce = true; return Promise.resolve(); }
  _pendPromise = (async () => {
    try {
      const [bd, hr] = await Promise.all([P.loadPendingReview('bd'), P.loadPendingReview('hr')]);
      _pendErr = { bd: !bd.ok, hr: !hr.ok };
      DATA_PENDING = [...bd.items, ...hr.items];
      const keys = new Set(DATA_PENDING.map(_pendKey));
      _pendSel = new Set([..._pendSel].filter(k => keys.has(k)));
      _pendDeferred = new Set([..._pendDeferred].filter(k => keys.has(k)));
    } catch (e) {
      console.warn('Pending load failed:', e.message);
    } finally {
      _pendLoadedOnce = true;
      _pendPromise = null;
      _pendUpdateBadge();
      const pg = document.getElementById('page-pending');
      if (pg && pg.classList.contains('active')) _pendDraw();
    }
  })();
  return _pendPromise;
}
async function renderPending() {
  const out = document.getElementById('pending-out');
  if (!out) return;
  if (_pendLoadedOnce) _pendDraw();
  else out.innerHTML = '<div class="loading"><div class="spinner"></div><span>Loading Pending Review…</span></div>';
  await loadPendingReview();
  _pendDraw();
}
function pendReload() {
  const out = document.getElementById('pending-out');
  if (out) out.innerHTML = '<div class="loading"><div class="spinner"></div><span>Loading Pending Review…</span></div>';
  loadPendingReview().then(_pendDraw);
}

// ── UI handlers ──────────────────────────────────────────────────
function pendToggle(i) {
  const b = document.getElementById('pend-b-' + i), c = document.getElementById('pend-car-' + i);
  if (!b) return;
  const open = b.style.display === 'none';
  b.style.display = open ? 'block' : 'none';
  if (c) c.textContent = open ? '▴' : '▾';
}
function pendSetWb(w) { _pendWb = w; _pendDraw(); }
function pendSetSort(v) { _pendSort = v; _pendDraw(); }
function pendToggleDeferred() { _pendShowDeferred = !_pendShowDeferred; _pendDraw(); }
function pendSel(i, on) {
  const it = DATA_PENDING[i]; if (!it) return;
  if (on) _pendSel.add(_pendKey(it)); else _pendSel.delete(_pendKey(it));
  const head = document.getElementById('pend-head');
  if (head) head.innerHTML = _pendHeadHtml();
}
function pendSelAll(on) {
  _pendVisible().forEach(it => { if (on) _pendSel.add(_pendKey(it)); else _pendSel.delete(_pendKey(it)); });
  _pendDraw();
}
function pendLater(i) {
  const it = DATA_PENDING[i]; if (!it) return;
  _pendDeferred.add(_pendKey(it));
  _pendSel.delete(_pendKey(it));
  toast('⏳ Left as Pending — hidden until you reload', 'info');
  if (_pendShowDeferred) _pendDraw(); else _pendRemoveCard(i, true);
}
async function pendAct(i, status) {
  const it = DATA_PENDING[i];
  if (!it || it._busy) return;
  it._busy = true; _pendSetBusy(i, true);
  const res = await P.patchPendingStatus(it, status);
  it._busy = false;
  if (res.ok) {
    it.status = status; _pendSel.delete(_pendKey(it));
    toast(`${status === 'Approved' ? '✅ Approved' : '❌ Rejected'} ${it.reviewId} — the runbook applies it on its next run`, 'success');
    _pendRemoveCard(i, true);
  } else if (res.stale) {
    it.status = res.status || 'Processed'; _pendSel.delete(_pendKey(it));
    toast(`ℹ️ ${it.reviewId}: ${res.reason} (changed elsewhere)`, 'info');
    _pendRemoveCard(i, true);
  } else {
    _pendSetBusy(i, false);
    toast(`⚠ ${it.reviewId}: ${res.reason || 'Save failed'}`, 'error');
  }
}
async function pendBulk(status) {
  const items = _pendVisible().filter(it => _pendSel.has(_pendKey(it)) && !it._busy);
  if (!items.length) return;
  const verb = status === 'Approved' ? 'Approve' : 'Reject';
  if (!confirm(`${verb} ${items.length} proposal${items.length > 1 ? 's' : ''}?\n\nApproved rows are applied to the production sheets by the runbook at its next run.`)) return;
  let ok = 0, skipped = 0, failed = 0, n = 0;
  for (const it of items) {
    const i = DATA_PENDING.indexOf(it);
    n++;
    const msg = document.getElementById('pend-bulk-msg');
    if (msg) msg.textContent = `Saving ${n}/${items.length}…`;
    it._busy = true; _pendSetBusy(i, true);
    const res = await P.patchPendingStatus(it, status);   // sequential on purpose — one workbook write at a time
    it._busy = false;
    if (res.ok) { it.status = status; ok++; _pendSel.delete(_pendKey(it)); _pendRemoveCard(i, false); }
    else if (res.stale) { it.status = res.status || 'Processed'; skipped++; _pendSel.delete(_pendKey(it)); _pendRemoveCard(i, false); }
    else { failed++; _pendSetBusy(i, false); console.warn('Pending bulk:', it.reviewId, res.reason); }
  }
  _pendAfterChange();
  toast(`${verb === 'Approve' ? '✅' : '❌'} ${ok} ${status.toLowerCase()}` + (skipped ? ` · ${skipped} already processed` : '') + (failed ? ` · ${failed} failed` : ''), failed ? 'error' : 'success');
}
