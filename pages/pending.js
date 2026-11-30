// 5C Dashboard v1.41.1 · 2026-11-30 · Five Crafts s.r.o.
'use strict';

// ════════════════════════════════════════════════════════════════
// PENDING REVIEW — proposals from the Teams→Claude runbook
// Reads Pending_Review from BOTH workbooks (BD + HR). The dashboard only
// flips Status; the runbook applies Approved rows at its next run.
// Tabs: Pending · Approved (queued) · Rejected · Applied · Error/Duplicate
// ════════════════════════════════════════════════════════════════
let DATA_PENDING = [];
let _pendTab = 'pending';       // pending | approved | rejected | applied | problems
let _pendWb = 'all';            // all | bd | hr
let _pendSort = 'conf';         // conf | new
let _pendSel = new Set();       // keys "wb:reviewId" (Pending tab only)
let _pendDeferred = new Set();  // "Later" — session only, rows stay Pending in Excel
let _pendShowDeferred = false;
let _pendLoadedOnce = false;
let _pendPromise = null;
let _pendErr = { bd: false, hr: false };
let _pendLast = null;           // { key, status, title, timer } — drives the Undo bar
const PEND_CAP = 100;           // max cards shown in non-pending tabs

const PEND_ACTIONS = {
  create_opportunity: { icon:'⚡',  label:'New opportunity',    kind:'create', noun:'opportunity' },
  create_company:     { icon:'🏢', label:'New company',        kind:'create', noun:'company' },
  create_contact:     { icon:'👤', label:'New contact',        kind:'create', noun:'contact' },
  create_event:       { icon:'📅', label:'New event',          kind:'create', noun:'event' },
  create_task:        { icon:'✅', label:'New task',           kind:'create', noun:'task' },
  create_candidate:   { icon:'🧑‍💼', label:'New candidate',      kind:'create', noun:'candidate' },
  update_opportunity: { icon:'⚡',  label:'Update opportunity', kind:'update', noun:'opportunity' },
  update_candidate:   { icon:'🧑‍💼', label:'Update candidate',   kind:'update', noun:'candidate' },
};
const PEND_TABS = [
  { id:'pending',  icon:'⏳', label:'Pending' },
  { id:'approved', icon:'✅', label:'Approved · queued' },
  { id:'rejected', icon:'❌', label:'Rejected' },
  { id:'applied',  icon:'⚙️', label:'Applied' },
  { id:'problems', icon:'⚠️', label:'Error / Duplicate' },
];
const _pendKey = it => it.wb + ':' + it.reviewId;
const _pendBucket = it => { const s = (it.status || '').toLowerCase();
  return s === 'pending' ? 'pending' : s === 'approved' ? 'approved' : s === 'rejected' ? 'rejected' : s === 'applied' ? 'applied' : 'problems'; };
const _pendFile = it => it.wb === 'hr' ? 'HR_Candidates.xlsx' : '5C_Pipeline.xlsx';

// ── Generic helpers ──────────────────────────────────────────────
const _pendNorm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
const _pendTok  = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean).sort().join(' ');
function _pendHumanKey(k) {
  return String(k).replace(/[_\-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim().replace(/^./, c => c.toUpperCase());
}
function _pendVal(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.map(_pendVal).filter(Boolean).join(', ');
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => { const s = _pendVal(x); return s ? `${_pendHumanKey(k)}: ${s}` : ''; }).filter(Boolean).join(' · ');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
}
function _pendValHtml(v) {
  const s = _pendVal(v);
  if (!s) return '';
  if (/^https?:\/\/\S+$/.test(s)) return `<a href="${esc(s)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" style="color:var(--blue);word-break:break-all">${esc(s)}</a>`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return esc(fmtDate(s));
  return esc(s);
}
function _pendTs(v) {   // sortable number from serial / ISO / dd.mm.yyyy
  const s = String(v || '').trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3]) / 86400000 + 25569;
  const eu = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (eu) return Date.UTC(+eu[3], +eu[2] - 1, +eu[1]) / 86400000 + 25569;
  return 0;
}
function _pendDate(v) {
  const s = String(v || '').trim();
  if (!s) return '—';
  const n = _pendTs(s);
  if (!n) return s;
  const d = new Date(Math.round((n - 25569) * 86400000));
  const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${d.getUTCDate()} ${M[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
const _pD = () => ({
  pipe:  typeof DATA_PIPE      !== 'undefined' ? DATA_PIPE      : [],
  comp:  typeof DATA_COMPANIES !== 'undefined' ? DATA_COMPANIES : [],
  cont:  typeof DATA_CONTACTS  !== 'undefined' ? DATA_CONTACTS  : [],
  evt:   typeof DATA_EVENTS    !== 'undefined' ? DATA_EVENTS    : [],
  task:  typeof DATA_TASKS     !== 'undefined' ? DATA_TASKS     : [],
  hr:    typeof DATA_HR        !== 'undefined' ? DATA_HR        : [],
  msgs:  typeof DATA_MSG_LINKS !== 'undefined' ? DATA_MSG_LINKS : [],
});

// ── Fields: flatten + lookups ────────────────────────────────────
const PEND_ID_KEYS = ['pid','id','opportunityid','oppid','projectid','candidateid','fcid','recordid','target','match','where','updates','changes','fields','set','new','proposed'];
function _pendFlat(it) {
  const f = (it.fields && typeof it.fields === 'object' && !Array.isArray(it.fields)) ? it.fields : {};
  const flat = {};
  Object.entries(f).forEach(([k, v]) => { flat[k] = v; });
  ['updates','changes','fields','set','new','proposed','target','match','where'].forEach(c => {
    const kk = Object.keys(f).find(x => _pendNorm(x) === c);
    if (kk && f[kk] && typeof f[kk] === 'object' && !Array.isArray(f[kk])) Object.entries(f[kk]).forEach(([a, b]) => { flat[a] = b; });
  });
  return flat;
}
function _pendNf(flat, ...keys) {
  for (const k of keys) {
    const kk = Object.keys(flat).find(x => _pendNorm(x) === k);
    if (kk) { const v = _pendVal(flat[kk]).trim(); if (v) return v; }
  }
  return '';
}

// ── Context engine: duplicates / current record / diff ───────────
const PEND_OPP_MAP  = { status:'s', priority:'prio', prio:'prio', owner:'owner', contact:'contact', project:'p', projectscope:'p', scope:'p', client:'c', company:'c', companyname:'c', detail:'d', details:'d', description:'d', notes:'d', source:'src', src:'src', projectstart:'projStart', start:'projStart', startdate:'projStart' };
const PEND_CAND_MAP = { status:'status', owner:'owner', responsible:'owner', role:'role', seniority:'seniority', notes:'notes', note:'notes', competencies:'competencies', skills:'competencies', phone:'phone', telefon:'phone', email:'email', country:'country', availablefrom:'availableFrom', termofnextcall:'nextCall', nextcall:'nextCall', linkedin:'linkedin' };

function _pendCurrent(it, flat) {
  const t = (it.action || '').toLowerCase(), D = _pD();
  if (t === 'update_opportunity') {
    const id = _pendNf(flat, 'pid', 'id', 'opportunityid', 'oppid', 'projectid');
    let r = id ? D.pipe.find(x => x.pid === id) : null;
    if (!r) {
      const c = _pendNf(flat, 'client', 'company', 'companyname'), p = _pendNf(flat, 'project', 'projectscope', 'scope');
      if (c && p) r = D.pipe.find(x => _pendNorm(x.c) === _pendNorm(c) && _pendNorm(x.p) === _pendNorm(p));
    }
    return r ? { rec: r, map: PEND_OPP_MAP, title: r.c + (r.p ? ' · ' + r.p : ''), ref: { type:'pipe', key: r.c + '|||' + r.p } } : null;
  }
  if (t === 'update_candidate') {
    const id = _pendNf(flat, 'id', 'fcid', 'candidateid');
    let r = id ? D.hr.find(x => x.id === id) : null;
    if (!r) {
      const nm = [_pendNf(flat, 'firstname'), _pendNf(flat, 'lastname')].filter(Boolean).join(' ') || _pendNf(flat, 'displayname', 'fullname', 'name');
      if (nm) r = D.hr.find(x => _pendTok(x.displayName || x.name) === _pendTok(nm));
    }
    return r ? { rec: r, map: PEND_CAND_MAP, title: r.displayName || r.name || r.id, ref: { type:'hr', key: r.id } } : null;
  }
  return null;
}
function _pendDiff(it, flat, cur) {
  if (!cur) return [];
  const skip = new Set(PEND_ID_KEYS);
  const out = [];
  Object.entries(flat).forEach(([k, v]) => {
    const nk = _pendNorm(k);
    if (skip.has(nk)) return;
    const prop = cur.map[nk];
    const proposed = _pendVal(v).trim();
    if (!proposed) return;
    const current = prop ? String(cur.rec[prop] ?? '').trim() : null;
    out.push({ label: _pendHumanKey(k), current, proposed, changed: current === null ? true : _pendNorm(current) !== _pendNorm(proposed) });
  });
  return out;
}
function _pendDups(it, flat) {
  const t = (it.action || '').toLowerCase(), D = _pD(), out = [];
  const add = (level, text, ref) => out.push({ level, text, ref });
  if (t === 'create_opportunity') {
    const c = _pendNf(flat, 'client', 'company', 'companyname'), p = _pendNf(flat, 'project', 'projectscope', 'scope', 'name', 'title');
    const ex = c && p ? D.pipe.find(x => _pendNorm(x.c) === _pendNorm(c) && _pendNorm(x.p) === _pendNorm(p)) : null;
    if (ex) add('exact', `Opportunity already exists: ${ex.c} · ${ex.p} (${ex.s})`, { type:'pipe', key: ex.c + '|||' + ex.p });
    if (c) {
      const co = D.comp.find(x => _pendNorm(x.name) === _pendNorm(c));
      if (co) add('info', `Company known: ${co.name}`, { type:'company', key: co.id || co.name });
      else add('info', `“${c}” is not in Companies yet`);
      const n = D.pipe.filter(x => _pendNorm(x.c) === _pendNorm(c) && !['Done','Cancelled'].includes(x.s) && !(ex && x === ex)).length;
      if (n) add('info', `${n} other active opportunit${n > 1 ? 'ies' : 'y'} for this client`);
    }
  } else if (t === 'create_company') {
    const nm = _pendNf(flat, 'name', 'companyname', 'company');
    if (nm) {
      const ex = D.comp.find(x => _pendNorm(x.name) === _pendNorm(nm));
      if (ex) add('exact', `Company already exists: ${ex.name}`, { type:'company', key: ex.id || ex.name });
      else {
        const sim = _pendNorm(nm).length >= 4 ? D.comp.find(x => { const a = _pendNorm(x.name), b = _pendNorm(nm); return a.includes(b) || b.includes(a); }) : null;
        if (sim) add('similar', `Similar company: ${sim.name}`, { type:'company', key: sim.id || sim.name });
      }
    }
  } else if (t === 'create_contact') {
    const em = _pendNf(flat, 'email').toLowerCase();
    const nm = [_pendNf(flat, 'firstname'), _pendNf(flat, 'lastname')].filter(Boolean).join(' ') || _pendNf(flat, 'name', 'displayname', 'fullname');
    const ex = D.cont.find(x => (em && String(x.email || '').toLowerCase() === em) || (nm && _pendTok((x.firstName || '') + ' ' + (x.lastName || '')) === _pendTok(nm)));
    if (ex) add('exact', `Contact already exists: ${((ex.firstName || '') + ' ' + (ex.lastName || '')).trim()}${ex.company ? ' · ' + ex.company : ''}`, { type:'contact', key: ex.id });
    const co = _pendNf(flat, 'company', 'companyname');
    if (co && !D.comp.find(x => _pendNorm(x.name) === _pendNorm(co))) add('info', `Company “${co}” is not in Companies yet`);
  } else if (t === 'create_event') {
    const nm = _pendNf(flat, 'name', 'eventname', 'title');
    const ex = nm ? D.evt.find(x => _pendNorm(x.name) === _pendNorm(nm)) : null;
    if (ex) add('exact', `Event already exists: ${ex.name} (${fmtDate(ex.dateFrom)})`, { type:'event', key: ex.id });
  } else if (t === 'create_task') {
    const nm = _pendNf(flat, 'taskname', 'name', 'title');
    const ex = nm ? D.task.find(x => _pendNorm(x.taskName) === _pendNorm(nm) && x.status === 'Open') : null;
    if (ex) add('exact', `Open task with the same name exists: ${ex.taskName} (${ex.id})`, { type:'task', key: ex.id });
  } else if (t === 'create_candidate') {
    const em = _pendNf(flat, 'email').toLowerCase(), li = _pendNorm(_pendNf(flat, 'linkedin', 'li'));
    const nm = [_pendNf(flat, 'firstname', 'jmeno'), _pendNf(flat, 'lastname', 'prijmeni')].filter(Boolean).join(' ') || _pendNf(flat, 'name', 'displayname', 'fullname');
    const ex = D.hr.find(x => (em && String(x.email || '').toLowerCase() === em) || (li.length > 8 && _pendNorm(x.linkedin) === li) || (nm && _pendTok(x.displayName || x.name) === _pendTok(nm)));
    if (ex) add('exact', `Candidate already exists: ${ex.displayName || ex.name} (${ex.id}, ${ex.status || '—'})`, { type:'hr', key: ex.id });
  }
  return out;
}
function _pendCtx(it) {
  const flat = _pendFlat(it);
  const isUpdate = (PEND_ACTIONS[it.action] || {}).kind === 'update' || /^update_/.test(it.action || '');
  const cur = isUpdate ? _pendCurrent(it, flat) : null;
  const diff = _pendDiff(it, flat, cur);
  const dups = isUpdate ? [] : _pendDups(it, flat);
  return { flat, isUpdate, cur, diff, dups, nChanged: diff.filter(d => d.changed).length };
}
function _pendTitle(it, ctx) {
  const flat = ctx.flat, t = ((it.entityType || '') + ' ' + (it.action || '')).toLowerCase();
  let s = '';
  if (t.includes('opportunity')) s = [_pendNf(flat, 'client', 'company', 'companyname'), _pendNf(flat, 'project', 'projectscope', 'scope', 'name', 'title')].filter(Boolean).join(' · ');
  else if (t.includes('contact') || t.includes('candidate')) s = [_pendNf(flat, 'firstname', 'first'), _pendNf(flat, 'lastname', 'last', 'surname')].filter(Boolean).join(' ') || _pendNf(flat, 'displayname', 'fullname', 'name');
  s = s || _pendNf(flat, 'name', 'title', 'taskname', 'eventname', 'companyname', 'subject', 'project', 'company', 'client');
  if (!s && ctx.cur) s = ctx.cur.title;
  return s || it.reviewId;
}
function _pendTeamsMsg(it) {
  if (!it.msgId) return null;
  return _pD().msgs.find(m => m.msgId === it.msgId) || null;
}

// ── Pieces of HTML ───────────────────────────────────────────────
function _pendConf(c) {
  const pct = Math.round((c || 0) * 100);
  const col = c >= 0.65 ? 'var(--blue)' : c >= 0.45 ? 'var(--amber)' : 'var(--red)';
  return `<div title="Claude's confidence: ${pct}%" style="display:flex;align-items:center;gap:6px;min-width:112px;flex-shrink:0">
    <div style="flex:1;height:6px;background:var(--border);border-radius:3px;overflow:hidden"><div style="width:${pct}%;height:100%;background:${col}"></div></div>
    <span style="font-size:.7rem;font-weight:700;color:${col};min-width:30px;text-align:right">${pct}%</span></div>`;
}
function _pendChip(text, fg, bg, bd) {
  return `<span style="font-size:.64rem;font-weight:700;padding:1px 7px;border-radius:10px;background:${bg};color:${fg};border:1px solid ${bd};white-space:nowrap">${text}</span>`;
}
function _pendFacts(it, ctx) {
  const parts = [];
  if (ctx.isUpdate && ctx.cur) {
    ctx.diff.filter(d => d.changed).slice(0, 3).forEach(d => parts.push(`${esc(d.label)}: <span style="color:var(--slate2)">${esc(d.current || '—')}</span> → <b>${esc(d.proposed)}</b>`));
  } else {
    const skip = new Set([...PEND_ID_KEYS, 'client','company','companyname','project','projectscope','scope','name','title','firstname','lastname','displayname','fullname','taskname','eventname','subject','notes','detail','details','description']);
    Object.entries(ctx.flat).forEach(([k, v]) => {
      if (parts.length >= 3 || skip.has(_pendNorm(k))) return;
      const s = _pendVal(v).trim();
      if (s && s.length <= 40) parts.push(`${esc(_pendHumanKey(k))}: <b>${esc(s)}</b>`);
    });
  }
  return parts.join(' &nbsp;·&nbsp; ');
}
function _pendSummaryHtml(it, ctx, am) {
  const noun = am.noun || 'record', file = _pendFile(it), title = esc(_pendTitle(it, ctx));
  const st = _pendBucket(it);
  let what;
  if (ctx.isUpdate) what = ctx.cur
    ? `Updates the existing ${noun} <b>${title}</b> — <b>${ctx.nChanged}</b> field${ctx.nChanged === 1 ? '' : 's'} would change.`
    : `Updates an existing ${noun}, but the target record was not found in the dashboard data.`;
  else what = `Creates a new ${noun} <b>${title}</b> in ${file}.`;
  const box = (bg, bd, head, body) => `<div style="flex:1;min-width:230px;background:${bg};border:1px solid ${bd};border-radius:8px;padding:8px 11px"><div style="font-size:.64rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;margin-bottom:3px;color:var(--navy2)">${head}</div><div style="font-size:.76rem;color:var(--navy2)">${body}</div></div>`;
  if (st === 'pending') return `<div style="font-size:.8rem;color:var(--navy2);margin-bottom:8px">${what}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
      ${box('var(--green-t)', 'var(--green-l)', '✅ If you approve', `Queued — the 03:00 CET runbook ${ctx.isUpdate ? 'applies the change to the existing record' : 'writes it with a generated ID and a duplicate check'}.`)}
      ${box('var(--red-t)', 'var(--red-l)', '❌ If you reject', 'Nothing is written. The proposal is closed.')}
    </div>`;
  if (st === 'approved') return `<div style="font-size:.8rem;color:var(--navy2);margin-bottom:12px">${what}<br><span style="color:var(--green);font-weight:600">✅ Approved — waiting for the next runbook run (03:00 CET).</span> You can still send it back to Pending.</div>`;
  if (st === 'rejected') return `<div style="font-size:.8rem;color:var(--navy2);margin-bottom:12px">${what}<br><span style="color:var(--red);font-weight:600">❌ Rejected — nothing was written.</span> You can send it back to Pending.</div>`;
  if (st === 'applied')  return `<div style="font-size:.8rem;color:var(--navy2);margin-bottom:12px">${what}<br><span style="color:var(--slate);font-weight:600">⚙️ Applied${it.appliedDate ? ' ' + esc(_pendDate(it.appliedDate)) : ''}${it.appliedBy ? ' by ' + esc(it.appliedBy) : ''}.</span></div>`;
  return `<div style="font-size:.8rem;color:var(--navy2);margin-bottom:12px">${what}<br><span style="color:var(--amber);font-weight:600">⚠️ ${esc(it.status || 'Needs attention')}${it.appliedDate ? ' · ' + esc(_pendDate(it.appliedDate)) : ''}${it.appliedBy ? ' · ' + esc(it.appliedBy) : ''}</span></div>`;
}
function _pendFlagsHtml(it, ctx, i) {
  const rows = [];
  ctx.dups.forEach((d, j) => {
    const warn = d.level === 'exact' || d.level === 'similar';
    const col = d.level === 'exact' ? ['var(--amber)', '#fffbeb', '#fde68a'] : d.level === 'similar' ? ['var(--amber)', '#fffbeb', '#fde68a'] : ['var(--slate)', '#f8fafc', 'var(--border)'];
    rows.push(`<div style="display:flex;align-items:center;gap:8px;padding:5px 10px;border-radius:7px;background:${col[1]};border:1px solid ${col[2]};font-size:.75rem;color:${col[0]}">
      <span>${warn ? '⚠️' : 'ℹ️'}</span><span style="flex:1">${esc(d.text)}</span>
      ${d.ref ? `<a onclick="event.stopPropagation();pendOpenRef(${i},${j})" style="color:var(--blue);cursor:pointer;font-weight:600;white-space:nowrap">Open →</a>` : ''}</div>`);
  });
  if (ctx.isUpdate && !ctx.cur) rows.push(`<div style="padding:5px 10px;border-radius:7px;background:var(--red-t);border:1px solid var(--red-l);font-size:.75rem;color:var(--red)">⚠️ The record this update targets was not found in the dashboard data (deleted, or not loaded yet).</div>`);
  if (ctx.isUpdate && ctx.cur) rows.push(`<div style="display:flex;align-items:center;gap:8px;padding:5px 10px;border-radius:7px;background:#f8fafc;border:1px solid var(--border);font-size:.75rem;color:var(--slate)"><span>🎯</span><span style="flex:1">Target: <b>${esc(ctx.cur.title)}</b></span><a onclick="event.stopPropagation();pendOpenCur(${i})" style="color:var(--blue);cursor:pointer;font-weight:600">Open →</a></div>`);
  return rows.length ? `<div style="display:flex;flex-direction:column;gap:5px;margin-bottom:12px">${rows.join('')}</div>` : '';
}
function _pendFieldsBlock(it, ctx) {
  const lbl = (txt) => `<div style="font-size:.64rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--slate);margin-bottom:6px">${txt}</div>`;
  if (ctx.isUpdate && ctx.cur && ctx.diff.length) {
    return lbl('Proposed changes') + `<table style="width:100%;border-collapse:collapse;font-size:.76rem;margin-bottom:12px">
      <thead><tr style="text-align:left;color:var(--slate)"><th style="padding:3px 8px 3px 0;width:150px">Field</th><th style="padding:3px 8px">Current</th><th style="padding:3px 8px">Proposed</th></tr></thead><tbody>` +
      ctx.diff.map(d => d.changed
        ? `<tr style="background:#fffbeb"><td style="padding:4px 8px 4px 6px;font-weight:600;color:var(--slate)">${esc(d.label)}</td><td style="padding:4px 8px;color:var(--slate2)">${esc(d.current === null ? '(unknown)' : d.current || '—')}</td><td style="padding:4px 8px;color:var(--navy2);font-weight:700">→ ${esc(d.proposed)}</td></tr>`
        : `<tr style="color:var(--slate2)"><td style="padding:4px 8px 4px 6px">${esc(d.label)}</td><td style="padding:4px 8px">${esc(d.current || '—')}</td><td style="padding:4px 8px">no change</td></tr>`).join('') + `</tbody></table>`;
  }
  const f = it.fields;
  if (!f || typeof f !== 'object') {
    return lbl('Proposed fields') + (it.fieldsRaw ? `<pre style="margin:0 0 12px;font-size:.7rem;white-space:pre-wrap;word-break:break-word;color:var(--slate)">${esc(it.fieldsRaw)}</pre>` : '<div style="font-size:.74rem;color:var(--slate2);margin-bottom:12px">No fields</div>');
  }
  const entries = Object.entries(f).filter(([, v]) => _pendVal(v) !== '');
  if (!entries.length) return lbl('Proposed fields') + '<div style="font-size:.74rem;color:var(--slate2);margin-bottom:12px">No fields</div>';
  return lbl(`Proposed ${esc(_pendHumanKey(it.entityType || 'fields'))}`) + `<div style="display:grid;grid-template-columns:minmax(110px,170px) 1fr;gap:5px 14px;font-size:.76rem;margin-bottom:12px">` +
    entries.map(([k, v]) => `<div style="color:var(--slate);font-weight:600">${esc(_pendHumanKey(k))}</div><div style="color:var(--navy2);word-break:break-word">${_pendValHtml(v)}</div>`).join('') + `</div>`;
}

// ── Card ─────────────────────────────────────────────────────────
function _pendCard(it, i) {
  const am = PEND_ACTIONS[it.action] || { icon:'📌', label:_pendHumanKey(it.action || 'Action'), kind:/^update_/.test(it.action || '') ? 'update' : 'create', noun:'record' };
  const ctx = _pendCtx(it);
  const bucket = _pendBucket(it), ro = bucket !== 'pending';
  const kindCol = am.kind === 'update' ? 'var(--blue)' : 'var(--green)';
  const wbBadge = it.wb === 'hr'
    ? `<span style="font-size:.6rem;font-weight:700;padding:1px 6px;border-radius:4px;background:var(--purple-t);color:var(--purple)">HR</span>`
    : `<span style="font-size:.6rem;font-weight:700;padding:1px 6px;border-radius:4px;background:var(--blue-t);color:var(--blue)">BD</span>`;
  const tm = _pendTeamsMsg(it);
  const chips = (it.signals || '').split(',').map(s => s.trim()).filter(Boolean)
    .map(s => `<span style="font-size:.65rem;padding:1px 7px;border-radius:10px;background:#f1f5f9;color:var(--slate);border:1px solid var(--border)">${esc(s)}</span>`).join(' ');
  const warn = ctx.dups.find(d => d.level === 'exact') || ctx.dups.find(d => d.level === 'similar');
  const flag = warn ? _pendChip(warn.level === 'exact' ? '⚠ Already exists' : '≈ Similar exists', '#b45309', '#fffbeb', '#fde68a')
    : (ctx.isUpdate && !ctx.cur) ? _pendChip('⚠ Target not found', 'var(--red)', 'var(--red-t)', 'var(--red-l)')
    : (ctx.isUpdate && ctx.cur) ? _pendChip(`${ctx.nChanged} change${ctx.nChanged === 1 ? '' : 's'}`, 'var(--blue)', 'var(--blue-t)', 'var(--blue-l)') : '';
  const facts = _pendFacts(it, ctx);
  const deferred = bucket === 'pending' && _pendDeferred.has(_pendKey(it));
  const stBadge = ro ? ({
    approved: _pendChip('✅ Approved · queued', 'var(--green)', 'var(--green-t)', 'var(--green-l)'),
    rejected: _pendChip('❌ Rejected', 'var(--red)', 'var(--red-t)', 'var(--red-l)'),
    applied:  _pendChip(`⚙️ Applied${it.appliedDate ? ' ' + esc(_pendDate(it.appliedDate)) : ''}`, 'var(--slate)', '#f1f5f9', 'var(--border)'),
  }[bucket] || _pendChip('⚠️ ' + esc(it.status || 'Check'), '#b45309', '#fffbeb', '#fde68a')) : '';
  const btn = (cls, border, bg, fg, txt, onclick, tip) => `<button onclick="${onclick}" title="${esc(tip)}" style="padding:5px 11px;border-radius:7px;border:1px solid ${border};background:${bg};color:${fg};cursor:pointer;font-size:.74rem;font-weight:700;font-family:var(--font)">${txt}</button>`;
  const actions = !ro
    ? btn('', 'var(--green)', 'var(--green-t)', 'var(--green)', '✅ Approve', `pendAct(${i},'Approved')`, 'Queue it — the runbook applies it at the next run')
      + btn('', 'var(--red)', 'var(--red-t)', 'var(--red)', '❌ Reject', `pendAct(${i},'Rejected')`, 'Discard it — nothing is written')
      + btn('', 'var(--border)', 'var(--card)', 'var(--slate)', '⏳ Later', `pendLater(${i})`, 'Leave it Pending for now')
    : (bucket === 'approved' || bucket === 'rejected')
      ? btn('', 'var(--border)', 'var(--card)', 'var(--slate)', '↩ Back to Pending', `pendRevert(${i})`, 'Undo the decision (only possible until the runbook processes it)')
      : '';
  return `<div class="pend-card" id="pend-c-${i}" style="background:var(--card);border:1px solid var(--border);border-radius:10px;margin-bottom:8px;overflow:hidden;${deferred ? 'opacity:.6' : ''}">
    <div onclick="pendToggle(${i})" style="display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;flex-wrap:wrap">
      ${ro ? '' : `<input type="checkbox" ${_pendSel.has(_pendKey(it)) ? 'checked' : ''} onclick="event.stopPropagation();pendSel(${i},this.checked)" style="width:15px;height:15px;accent-color:var(--blue);flex-shrink:0">`}
      <span style="font-size:1.15rem;flex-shrink:0">${am.icon}</span>
      <div style="flex:1;min-width:220px">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="font-size:.62rem;font-weight:700;text-transform:uppercase;letter-spacing:.4px;padding:1px 7px;border-radius:10px;border:1px solid ${kindCol};color:${kindCol};white-space:nowrap">${esc(am.label)}</span>
          ${wbBadge}
          <span style="font-size:.84rem;font-weight:700;color:var(--navy2)">${esc(_pendTitle(it, ctx))}</span>
          ${flag}${stBadge}
          ${deferred ? '<span style="font-size:.62rem;color:var(--slate2)">⏳ later</span>' : ''}
        </div>
        ${facts ? `<div style="font-size:.72rem;color:var(--slate);margin-top:3px">${facts}</div>` : ''}
        <div style="font-size:.68rem;color:var(--slate2);margin-top:2px">${esc(it.channel || '—')} · ${esc(it.sender || '—')} · ${esc(_pendDate(it.dateAdded))} · ${esc(it.reviewId)}</div>
      </div>
      ${ro ? '' : _pendConf(it.confidence)}
      <div style="display:flex;gap:5px;flex-shrink:0" onclick="event.stopPropagation()">${actions}</div>
      <span id="pend-car-${i}" style="font-size:.7rem;color:var(--slate2);flex-shrink:0">▾</span>
    </div>
    <div id="pend-b-${i}" style="display:none;padding:12px 16px 14px 49px;border-top:1px solid var(--border);background:#fafbfd">
      ${_pendSummaryHtml(it, ctx, am)}
      ${_pendFlagsHtml(it, ctx, i)}
      ${_pendFieldsBlock(it, ctx)}
      <div style="font-size:.64rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--slate);margin-bottom:4px">Why Claude proposed this · confidence ${Math.round((it.confidence || 0) * 100)}%</div>
      <div style="font-size:.78rem;color:var(--navy2);margin-bottom:8px;white-space:pre-wrap">${esc(it.reasoning || '—')}</div>
      ${chips ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px">${chips}</div>` : ''}
      ${tm && tm.snippet ? `<div style="border-left:3px solid var(--blue-l);background:#fff;padding:7px 11px;border-radius:0 7px 7px 0;margin-bottom:10px">
        <div style="font-size:.66rem;color:var(--slate2);margin-bottom:2px">💬 ${esc(tm.channel || it.channel || '')} · ${esc(tm.author || '')}${tm.ts ? ' · ' + esc(_pendDate(tm.ts)) : ''}</div>
        <div style="font-size:.78rem;color:var(--navy2);font-style:italic">“${esc(tm.snippet)}”</div></div>` : ''}
      <div style="font-size:.68rem;color:var(--slate2);display:flex;gap:12px;flex-wrap:wrap;align-items:center">
        <span>${_pendFile(it)} · row ${it.row}</span>
        ${tm && tm.webUrl ? `<a href="${esc(tm.webUrl)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" style="color:var(--blue);font-weight:600;text-decoration:none">↗ Open Teams message</a>`
          : (it.msgId ? `<span title="This message has no link in MessageLinks">Msg …${esc(String(it.msgId).slice(-8))}</span>` : '')}
      </div>
    </div>
  </div>`;
}

// ── Selection / counts / head ────────────────────────────────────
function _pendInWb(it) { return _pendWb === 'all' || it.wb === _pendWb; }
function _pendCounts() {
  const c = { pending:0, approved:0, rejected:0, applied:0, problems:0 };
  DATA_PENDING.filter(_pendInWb).forEach(it => { c[_pendBucket(it)]++; });
  return c;
}
function _pendVisible() {
  let rows = DATA_PENDING.filter(it => _pendBucket(it) === _pendTab && _pendInWb(it));
  if (_pendTab === 'pending' && !_pendShowDeferred) rows = rows.filter(it => !_pendDeferred.has(_pendKey(it)));
  rows.sort((a, b) => _pendSort === 'conf'
    ? (b.confidence - a.confidence) || (_pendTs(b.dateAdded) - _pendTs(a.dateAdded))
    : (_pendTs(b.dateAdded) - _pendTs(a.dateAdded)) || (b.confidence - a.confidence));
  return _pendTab === 'pending' ? rows : rows.slice(0, PEND_CAP);
}
function _pendEmptyHtml() {
  const msg = {
    pending:  ['🎉', 'Nothing waiting for review', 'New low-confidence proposals appear here after the daily run.'],
    approved: ['✅', 'Nothing approved and queued', 'Approved proposals wait here until the next runbook run applies them.'],
    rejected: ['❌', 'No rejected proposals', ''],
    applied:  ['⚙️', 'Nothing applied yet', 'Proposals the runbook has written to the sheets show up here.'],
    problems: ['⚠️', 'No errors or duplicates', ''],
  }[_pendTab];
  const bad = (_pendErr.bd || _pendErr.hr)
    ? `<div style="margin-top:8px;font-size:.74rem;color:var(--amber)">⚠ ${[_pendErr.bd ? 'BD' : '', _pendErr.hr ? 'HR' : ''].filter(Boolean).join(' + ')} Pending_Review sheet could not be read — check that the sheet exists.</div>` : '';
  return `<div style="text-align:center;padding:48px 16px;color:var(--slate2)"><div style="font-size:2rem;margin-bottom:8px">${msg[0]}</div>
    <div style="font-size:.9rem;font-weight:600;color:var(--slate)">${msg[1]}</div><div style="font-size:.76rem;margin-top:4px">${msg[2]}</div>${bad}</div>`;
}
function _pendListHtml() {
  const vis = _pendVisible();
  const more = _pendTab !== 'pending' ? DATA_PENDING.filter(it => _pendBucket(it) === _pendTab && _pendInWb(it)).length - vis.length : 0;
  return (vis.length ? vis.map(it => _pendCard(it, DATA_PENDING.indexOf(it))).join('') : _pendEmptyHtml())
    + (more > 0 ? `<div style="text-align:center;font-size:.74rem;color:var(--slate2);padding:8px">Showing the latest ${PEND_CAP} — ${more} older not shown</div>` : '');
}
function _pendUndoHtml() {
  if (!_pendLast) return '';
  const ok = _pendLast.status === 'Approved';
  return `<div style="display:flex;align-items:center;gap:10px;padding:8px 14px;border-radius:9px;margin-bottom:10px;background:${ok ? 'var(--green-t)' : 'var(--red-t)'};border:1px solid ${ok ? 'var(--green-l)' : 'var(--red-l)'};font-size:.78rem;color:var(--navy2)">
    <span>${ok ? '✅' : '❌'}</span>
    <span style="flex:1"><b>${ok ? 'Approved' : 'Rejected'}</b> ${esc(_pendLast.title)} <span style="color:var(--slate)">— ${ok ? 'queued for the next runbook run' : 'nothing will be written'}</span></span>
    <button onclick="pendUndoLast()" style="padding:4px 12px;border-radius:7px;border:1px solid var(--border);background:#fff;color:var(--navy2);cursor:pointer;font-size:.74rem;font-weight:700;font-family:var(--font)">↩ Undo</button></div>`;
}
function _pendHeadHtml() {
  const cnt = _pendCounts();
  const all = DATA_PENDING;
  const nBd = all.filter(it => it.wb === 'bd' && _pendBucket(it) === _pendTab).length, nHr = all.filter(it => it.wb === 'hr' && _pendBucket(it) === _pendTab).length;
  const vis = _pendVisible();
  const nSel = vis.filter(it => _pendSel.has(_pendKey(it))).length;
  const nDef = DATA_PENDING.filter(it => _pendBucket(it) === 'pending' && _pendInWb(it) && _pendDeferred.has(_pendKey(it))).length;
  const tab = t => { const on = _pendTab === t.id, n = cnt[t.id];
    return `<button onclick="pendSetTab('${t.id}')" style="padding:8px 14px;border:none;border-bottom:2px solid ${on ? 'var(--blue)' : 'transparent'};background:none;cursor:pointer;font-family:var(--font);font-size:.78rem;font-weight:${on ? 700 : 600};color:${on ? 'var(--blue)' : 'var(--slate)'};white-space:nowrap">${t.icon} ${t.label} <span style="display:inline-block;min-width:18px;text-align:center;padding:0 5px;border-radius:10px;font-size:.66rem;font-weight:700;background:${t.id === 'pending' && n ? 'var(--amber)' : '#eef1f6'};color:${t.id === 'pending' && n ? '#fff' : 'var(--slate)'}">${n}</span></button>`; };
  const pill = (id, label, n) => `<button onclick="pendSetWb('${id}')" style="padding:5px 12px;border:none;font-size:.74rem;font-weight:600;cursor:pointer;font-family:var(--font);background:${_pendWb === id ? 'var(--navy2)' : 'var(--card)'};color:${_pendWb === id ? '#fff' : 'var(--slate)'}">${label} <span style="opacity:.7">${n}</span></button>`;
  const dis = nSel ? '' : 'disabled', dstyle = nSel ? '' : 'opacity:.45;cursor:not-allowed;';
  const bulk = _pendTab !== 'pending' ? '' : `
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
  return `
  <div style="display:flex;border-bottom:1px solid var(--border);margin-bottom:12px;overflow-x:auto">${PEND_TABS.map(tab).join('')}</div>
  <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
    <div style="display:flex;border:1px solid var(--border);border-radius:8px;overflow:hidden">${pill('all', 'All', nBd + nHr)}${pill('bd', 'BD', nBd)}${pill('hr', 'HR', nHr)}</div>
    <select onchange="pendSetSort(this.value)" style="padding:5px 8px;border:1px solid var(--border);border-radius:7px;font-size:.74rem;font-family:var(--font);background:var(--card)">
      <option value="conf" ${_pendSort === 'conf' ? 'selected' : ''}>Sort: highest confidence</option>
      <option value="new" ${_pendSort === 'new' ? 'selected' : ''}>Sort: newest first</option>
    </select>
    <button onclick="pendReload()" title="Reload from Excel" style="padding:5px 10px;border:1px solid var(--border);border-radius:7px;background:var(--card);color:var(--slate);cursor:pointer;font-size:.74rem;font-family:var(--font)">↻ Refresh</button>
    ${nDef && _pendTab === 'pending' ? `<span onclick="pendToggleDeferred()" style="font-size:.72rem;color:var(--blue);cursor:pointer">${_pendShowDeferred ? 'Hide' : 'Show'} ${nDef} deferred</span>` : ''}
  </div>
  ${_pendUndoHtml()}${bulk}`;
}
function _pendDraw() {
  const out = document.getElementById('pending-out');
  if (!out) return;
  out.innerHTML = `<div id="pend-head">${_pendHeadHtml()}</div><div id="pend-list">${_pendListHtml()}</div>`;
}
function _pendUpdateBadge() {
  const n = DATA_PENDING.filter(it => _pendBucket(it) === 'pending').length;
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
function _pendClearLast() { if (_pendLast && _pendLast.timer) clearTimeout(_pendLast.timer); _pendLast = null; }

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
function pendSetTab(t) { _pendTab = t; _pendDraw(); }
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
function pendOpenRef(i, j) {
  const it = DATA_PENDING[i]; if (!it) return;
  const d = _pendCtx(it).dups[j];
  if (d && d.ref && typeof gsearchOpen === 'function') gsearchOpen(d.ref);
}
function pendOpenCur(i) {
  const it = DATA_PENDING[i]; if (!it) return;
  const c = _pendCtx(it).cur;
  if (c && c.ref && typeof gsearchOpen === 'function') gsearchOpen(c.ref);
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
  const title = _pendTitle(it, _pendCtx(it));
  it._busy = true; _pendSetBusy(i, true);
  const res = await P.patchPendingStatus(it, status, 'Pending');
  it._busy = false;
  if (res.ok) {
    it.status = status; _pendSel.delete(_pendKey(it));
    _pendClearLast();
    _pendLast = { key: _pendKey(it), status, title, timer: setTimeout(() => { _pendLast = null; _pendAfterChange(); }, 12000) };
    toast(`${status === 'Approved' ? '✅ Approved' : '❌ Rejected'} ${it.reviewId}`, 'success');
    _pendAfterChange();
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
async function pendRevert(i) {
  const it = DATA_PENDING[i];
  if (!it || it._busy) return;
  const from = it.status;
  if (from !== 'Approved' && from !== 'Rejected') return;
  it._busy = true; _pendSetBusy(i, true);
  const res = await P.patchPendingStatus(it, 'Pending', from);
  it._busy = false;
  if (res.ok) {
    it.status = 'Pending';
    if (_pendLast && _pendLast.key === _pendKey(it)) _pendClearLast();
    toast(`↩ ${it.reviewId} is Pending again`, 'success');
  } else if (res.stale) {
    it.status = res.status || it.status;
    toast(`ℹ️ ${it.reviewId}: ${res.reason} — can no longer be reverted`, 'info');
  } else {
    toast(`⚠ ${it.reviewId}: ${res.reason || 'Save failed'}`, 'error');
  }
  _pendUpdateBadge();
  _pendDraw();
}
function pendUndoLast() {
  if (!_pendLast) return;
  const i = DATA_PENDING.findIndex(it => _pendKey(it) === _pendLast.key);
  if (i >= 0) return pendRevert(i);
}
async function pendBulk(status) {
  const items = _pendVisible().filter(it => _pendSel.has(_pendKey(it)) && !it._busy);
  if (!items.length) return;
  const verb = status === 'Approved' ? 'Approve' : 'Reject';
  if (!confirm(`${verb} ${items.length} proposal${items.length > 1 ? 's' : ''}?\n\nApproved rows are applied to the production sheets by the runbook at its next run. You can still send them back to Pending from the ${status} tab until then.`)) return;
  let ok = 0, skipped = 0, failed = 0, n = 0;
  for (const it of items) {
    const i = DATA_PENDING.indexOf(it);
    n++;
    const msg = document.getElementById('pend-bulk-msg');
    if (msg) msg.textContent = `Saving ${n}/${items.length}…`;
    it._busy = true; _pendSetBusy(i, true);
    const res = await P.patchPendingStatus(it, status, 'Pending');   // sequential on purpose — one workbook write at a time
    it._busy = false;
    if (res.ok) { it.status = status; ok++; _pendSel.delete(_pendKey(it)); _pendRemoveCard(i, false); }
    else if (res.stale) { it.status = res.status || 'Processed'; skipped++; _pendSel.delete(_pendKey(it)); _pendRemoveCard(i, false); }
    else { failed++; _pendSetBusy(i, false); console.warn('Pending bulk:', it.reviewId, res.reason); }
  }
  _pendClearLast();
  _pendAfterChange();
  toast(`${verb === 'Approve' ? '✅' : '❌'} ${ok} ${status.toLowerCase()}` + (skipped ? ` · ${skipped} already processed` : '') + (failed ? ` · ${failed} failed` : ''), failed ? 'error' : 'success');
}
