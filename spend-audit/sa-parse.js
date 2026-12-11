// Spend-report parser + analyzer for /spend-audit/. Pure functions, no DOM, no network.
// The usage data you paste or upload is read in this browser tab only.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(); else root.SAParse = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- helpers ----------
  const normH = (s) => String(s == null ? '' : s).trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  function num(v, decComma) {
    if (v == null) return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    let s = String(v).trim();
    if (!s) return null;
    let neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    s = s.replace(/^[-−]\s*/, () => { neg = !neg; return ''; });
    s = s.replace(/[$€£\s]|usd|eur|gbp/gi, '');
    let mult = 1;
    const m = s.match(/^([\d.,]+)([kmb])$/i);
    if (m) { s = m[1]; mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()]; }
    if (decComma && (/^\d+(\.\d{3})*,\d+$/.test(s) || /^\d{1,3}(\.\d{3})+$/.test(s))) s = s.replace(/\./g, '').replace(',', '.'); else s = s.replace(/,/g, '');
    if (!/^\d*\.?\d+(e[-+]?\d+)?$/i.test(s) && !/^\d+\.$/.test(s)) return null;
    const n = parseFloat(s) * mult;
    return isFinite(n) ? (neg ? -n : n) : null;
  }
  function toDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' || /^\d{9,13}$/.test(String(v).trim())) {
      let n = Number(v); if (n < 1e11) n *= 1000; // unix seconds -> ms
      const d = new Date(n); return isNaN(d) ? null : d.toISOString().slice(0, 10);
    }
    const s = String(v).trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = s.match(/^(\d{4})-(\d{2})$/); if (m) return m[1] + '-' + m[2] + '-01';
    m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/); if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    if (/[a-z]{3}/i.test(s) || /^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(s)) { const d = new Date(s + (/z|utc|gmt|[+-]\d\d:?\d\d$/i.test(s) ? '' : ' UTC')); if (!isNaN(d) && d.getUTCFullYear() > 2015) return d.toISOString().slice(0, 10); }
    return null;
  }
  const dayNum = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000;

  // ---------- CSV ----------
  function detectDelim(text) {
    const line = (text.split(/\r?\n/).find((l) => l.trim()) || '');
    let best = ',', bc = 0;
    for (const d of [',', ';', '\t', '|']) {
      let c = 0, q = false;
      for (const ch of line) { if (ch === '"') q = !q; else if (!q && ch === d) c++; }
      if (c > bc) { bc = c; best = d; }
    }
    return best;
  }
  function parseCSV(text, delim) {
    const rows = []; let row = [], f = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"' && f === '') q = true;
      else if (c === delim) { row.push(f); f = ''; }
      else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
      else if (c === '\r') { /* skip */ }
      else f += c;
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row); }
    return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
  }

  // ---------- column classification (by header name) ----------
  // Returns {f: field, p: priority (lower = preferred)} or null.
  function classify(raw) {
    const h = normH(raw);
    if (!h || h.length > 48 || h.split('_').length > 6) return null;
    if (/(^|_)(text|audio|image|video)(_|$)/.test(h) && /token/.test(h)) return null; // modality sub-columns
    if (/^(object|id|request_id|session_id_hash)$/.test(h)) return null;
    // dates
    if (/^(usage_date_utc|usage_date|date|day|period)$/.test(h)) return { f: 'date', p: 0 };
    if (/^(start_time|starting_at|start_date|start|timestamp|time|created_at|created|bucket_start|month|week|date_utc)$/.test(h)) return { f: 'date', p: 1 };
    if (/^(ending_at|end_time|end_date)$/.test(h)) return { f: 'date', p: 5 };
    // categorical
    if (/^token_type$/.test(h)) return { f: 'ttype', p: 0 };
    if (/^currency$/.test(h)) return { f: 'currency', p: 0 };
    if (/^(service_tier|tier)$/.test(h)) return { f: 'tier', p: 0 };
    if (/^batch$/.test(h)) return { f: 'batch', p: 0 };
    // cache tokens
    if (/cache/.test(h) && /(read|hit|cached)/.test(h) && !/(cost|amount|price|usd)/.test(h)) return { f: 'cr', p: 0 };
    if (/cache/.test(h) && /(writ|creat)/.test(h) && !/(cost|amount|price|usd)/.test(h)) return { f: 'cw', p: 0 };
    // token counts
    if (/(^|_)(uncached|no_cache)(_|$)/.test(h) && /input/.test(h)) return { f: 'in_unc', p: 0 };
    if ((/(^|_)(input|prompt)(_|$)/.test(h) && /token/.test(h)) || h === 'input' || h === 'input_tokens') return { f: 'in', p: 0 };
    if ((/(^|_)(output|completion)(_|$)/.test(h) && /token/.test(h)) || h === 'output') return { f: 'out', p: 0 };
    if (/^(total_tokens|tokens|total_token)$/.test(h)) return { f: 'ttot', p: 0 };
    if (/(^|_)(requests|num_model_requests|request_count|calls)(_|$)/.test(h) || h === 'num_model_requests') return { f: 'reqs', p: 0 };
    // cost
    if (/(^|_)(cost|spend|amount|price|charge|usd|spent)(_|$)/.test(h) && !/(type|token|count|currency|limit|rate|unit|per_|micro|cent|requests|budget|credit|balance)/.test(h)) {
      const p = { cost_usd: 0, total_cost: 1, cost: 2, amount_value: 3, usd: 4, amount: 6 }[h];
      return { f: 'cost', p: p == null ? 5 : p };
    }
    // dimensions
    if (/^(model|model_name|model_version|model_id|snapshot_id|models|model_used|models_used)$/.test(h) || /^model_/.test(h)) return { f: 'model', p: /^models?$/.test(h) ? 0 : 1 };
    if (/api_key/.test(h) || /^key(_name|_id)?$/.test(h)) return { f: 'key', p: /name/.test(h) ? 0 : /id/.test(h) ? 2 : 1 };
    if (/workspace/.test(h)) return { f: 'ws', p: /name/.test(h) ? 0 : /id/.test(h) ? 2 : 1 };
    if (/^(user|user_id|user_name|user_email|email|actor|actor_email|member|member_email|developer|dev|account_email|actor_id)$/.test(h)) return { f: 'user', p: /email|name/.test(h) ? 0 : 1 };
    if (/^(project|project_id|project_name|project_path|repo|repository)$/.test(h)) return { f: 'proj', p: /name|path/.test(h) ? 0 : 1 };
    if (/^(session|session_id|sessionid)$/.test(h)) return { f: 'sess', p: 0 };
    if (/^(line_item|description|item|sku|product|capability|api_source|usage_type|cost_type)$/.test(h)) return { f: 'item', p: h === 'line_item' ? 0 : h === 'description' ? 1 : 3 };
    return null;
  }
  const DIM_LABEL = { key: 'API key', ws: 'workspace', user: 'user', proj: 'project / repo', sess: 'session', item: 'line item', tier: 'service tier' };

  function mapColumns(headers) {
    const m = {}; // field -> [{h,p}]
    headers.forEach((h) => { const c = classify(h); if (c) (m[c.f] = m[c.f] || []).push({ h, p: c.p }); });
    // duration-suffixed cache write columns (e.g. _5m_, _1h_, _30m_): drop when an un-suffixed total exists
    ['cr', 'cw'].forEach((f) => {
      if (!m[f]) return;
      const plain = m[f].filter((x) => !/_\d+[mhd](_|$)/.test(normH(x.h)));
      if (plain.length && plain.length < m[f].length) m[f] = plain;
    });
    return m;
  }
  const best = (arr) => (arr && arr.length ? arr.slice().sort((a, b) => a.p - b.p)[0].h : null);

  function ttypeOf(s) {
    s = String(s || '').toLowerCase();
    if (/cache/.test(s) && /(read|hit)/.test(s)) return 'cr';
    if (/cache/.test(s) && /(writ|creat)/.test(s)) return 'cw';
    if (/output|completion/.test(s)) return 'out';
    if (/input|prompt/.test(s)) return 'in';
    return '';
  }
  function familyOf(model) {
    const s = String(model || '').toLowerCase();
    if (/ \+ /.test(s)) return 'mixed';
    if (/opus/.test(s)) return 'opus';
    if (/sonnet/.test(s)) return 'sonnet';
    if (/haiku/.test(s)) return 'haiku';
    if (/(^|[^a-z])(mini|nano)|flash|lite/.test(s)) return 'small';
    return '';
  }

  // ---------- records -> rows ----------
  // records: array of flat objects keyed by header. headers: ordered list of keys.
  function buildRows(records, headers, opts) {
    opts = opts || {};
    const map = mapColumns(headers);
    const hset = new Set(headers.map(normH));
    const info = { columns: {}, notes: [], skipped: 0, centsAssumed: false };
    const has = (f) => !!(map[f] && map[f].length);
    if (!has('cost') && !has('in') && !has('in_unc') && !has('out') && !has('cr') && !has('cw') && !has('ttot')) {
      return { ok: false, reason: 'no_cost_or_tokens', message: 'No cost or token columns found.', headers };
    }
    const colDate = best(map.date), colCost = best(map.cost), colModel = best(map.model);
    const pick = (f) => best(map[f]);
    const dimCols = {}; ['key', 'ws', 'user', 'proj', 'sess', 'item', 'tier'].forEach((f) => { if (has(f)) dimCols[f] = pick(f); });
    const costNorm = colCost ? normH(colCost) : '';
    const cents = costNorm === 'amount' && (hset.has('cost_type') || hset.has('token_type') || (opts.apiJson && true));
    if (cents) { info.centsAssumed = true; info.notes.push('Column "' + colCost + '" is read as cents (the documented Anthropic Admin API convention for "amount"). If yours is already in dollars, totals here are 100x too small.'); }
    const openaiIncl = hset.has('input_tokens') && hset.has('input_cached_tokens') && !has('in_unc');
    info.columns.date = colDate; info.columns.cost = colCost; info.columns.model = colModel;
    Object.assign(info.columns, dimCols);
    ['in', 'out', 'cr', 'cw'].forEach((f) => { if (has(f)) info.columns[f] = map[f].map((x) => x.h).join(' + '); });
    if (has('in_unc')) info.columns.in = map.in_unc.map((x) => x.h).join(' + ');
    if (has('ttot') && !has('in') && !has('out') && !has('in_unc')) info.columns.tokens = pick('ttot');
    const decComma = !!opts.decComma;
    const rows = [];
    const currencies = new Set();
    for (const rec of records) {
      const g = (h) => (h == null ? '' : rec[h]);
      const r = { date: null, model: '', cost: null, in: 0, out: 0, cr: 0, cw: 0, tot: 0, reqs: 0, tok: false, dims: {}, tt: '' };
      if (colDate) r.date = toDate(g(colDate));
      if (!r.date && has('date')) for (const c of map.date.slice().sort((a, b) => a.p - b.p)) { const d = toDate(g(c.h)); if (d) { r.date = d; break; } }
      if (colCost) { const c = num(g(colCost), decComma); if (c != null) r.cost = cents ? c / 100 : c; }
      if (has('currency')) { const cu = String(g(pick('currency')) || '').trim().toUpperCase(); if (cu) currencies.add(cu); }
      const sumF = (f) => { let t = 0, any = false; (map[f] || []).forEach((c) => { const v = num(g(c.h), decComma); if (v != null) { t += v; any = true; } }); return any ? t : null; };
      let vin = has('in_unc') ? sumF('in_unc') : sumF('in'), vout = sumF('out'), vcr = sumF('cr'), vcw = sumF('cw'), vtot = sumF('ttot');
      if (openaiIncl && vin != null) vin = Math.max(0, vin - (vcr || 0) - (vcw || 0));
      if (vin != null || vout != null || vcr != null || vcw != null) { r.tok = true; r.in = vin || 0; r.out = vout || 0; r.cr = vcr || 0; r.cw = vcw || 0; }
      else if (vtot != null) { r.tot = vtot; r.tok = true; }
      const rq = sumF('reqs'); if (rq != null) r.reqs = rq;
      let model = colModel ? String(g(colModel) || '').trim() : '';
      let item = dimCols.item ? String(g(dimCols.item) || '').trim() : '';
      const ttc = has('ttype') ? ttypeOf(g(pick('ttype'))) : '';
      r.tt = ttc;
      if (!model && item) { // e.g. "Claude Sonnet 4 Usage - Input Tokens"
        const mm = item.match(/^(.+?)\s+Usage\s*-\s*(.+)$/i);
        const m2 = item.match(/^(.+?)[,:\s-]+\s*((?:cached\s+)?input|output|cache\s+read|cache\s+write)(?:\s+tokens?)?$/i);
        if (mm) { model = mm[1].trim(); if (!r.tt) r.tt = ttypeOf(mm[2]); }
        else if (m2) { model = m2[1].trim(); if (!r.tt) r.tt = ttypeOf(m2[2]); }
        else model = item;
      }
      if (Array.isArray(rec[colModel])) model = rec[colModel].join(' + ');
      r.model = model;
      Object.keys(dimCols).forEach((f) => { if (f === 'item') return; const v = String(g(dimCols[f]) == null ? '' : g(dimCols[f])).trim(); if (v) r.dims[f] = v; });
      if (has('batch')) { const b = String(g(pick('batch'))).toLowerCase(); if (b === 'true' || b === '1' || b === 'yes') r.dims.tier = 'batch'; else if (b === 'false' || b === '0' || b === 'no') r.dims.tier = r.dims.tier || 'standard'; }
      if (r.cost == null && !r.tok) { info.skipped++; continue; }
      // total / summary rows inside the file
      const lab = (model + ' ' + (r.date ? '' : String(g(colDate) || ''))).trim();
      if (/^\s*(grand\s+)?total\b/i.test(lab) || (colDate && /^\s*(grand\s+)?total\s*$/i.test(String(g(colDate))))) { info.skipped++; info.notes.push('Skipped a "Total" row so it is not counted twice.'); continue; }
      rows.push(r);
    }
    if (!rows.length) return { ok: false, reason: 'no_rows', message: 'Columns look right but no data rows had a cost or token value.', headers };
    if (currencies.size) {
      if (currencies.size === 1) info.currency = [...currencies][0]; else { info.currency = 'MIXED'; info.notes.push('The file lists more than one currency (' + [...currencies].join(', ') + '). Amounts are summed as-is, so totals are not meaningful.'); }
      if (info.currency && info.currency !== 'USD' && info.currency !== 'MIXED') info.notes.push('Currency in file: ' + info.currency + '. Amounts are shown with a $ sign but are not converted.');
    }
    if (openaiIncl) info.notes.push('"input_tokens" includes cached tokens (as in the OpenAI usage API), so uncached input = input - cached - cache writes.');
    if (rows.some((r) => !r.date) && colDate) info.notes.push(rows.filter((r) => !r.date).length + ' row(s) had no readable date; they count in totals but not in the by-day view or run-rate span.');
    if (!colDate) info.notes.push('No date column found, so there is no by-day view or monthly run-rate.');
    if (!colCost && !rows.some((r) => r.cost != null)) info.notes.push('No cost column in this file (token counts only), so dollars are not shown and savings are not estimated in dollars. Export the Cost view/data for dollar figures.');
    return { ok: true, rows, info };
  }

  function flatten(o, prefix, out, depth) {
    out = out || {}; depth = depth || 0;
    Object.keys(o).forEach((k) => {
      const v = o[k], key = prefix ? prefix + '.' + k : k;
      if (v && typeof v === 'object' && !Array.isArray(v) && depth < 3) flatten(v, key, out, depth + 1);
      else out[key] = Array.isArray(v) ? v.join(' + ') : v;
    });
    return out;
  }
  const keysOf = (recs) => { const s = new Set(); recs.forEach((r) => Object.keys(r).forEach((k) => s.add(k))); return [...s]; };

  // ---------- format-specific front ends ----------
  function fromCSV(text, label) {
    const delim = detectDelim(text);
    const grid = parseCSV(text.replace(/^\uFEFF/, ''), delim);
    if (grid.length < 2) return { ok: false, reason: 'too_short', message: 'Need a header row and at least one data row.' };
    let hi = 0; // header = first row with >=2 classified columns
    for (let i = 0; i < Math.min(grid.length, 6); i++) { if (grid[i].filter((h) => classify(h)).length >= 2) { hi = i; break; } }
    const headers = grid[hi].map((h) => String(h).trim());
    if (headers.filter((h) => classify(h)).length < 1) return { ok: false, reason: 'no_known_columns', message: 'None of the column headers look like date, model, cost or token columns.', headers };
    const seen = {}; const hs = headers.map((h) => { const k = h || 'col'; seen[k] = (seen[k] || 0) + 1; return seen[k] > 1 ? k + '__' + seen[k] : k; });
    const records = grid.slice(hi + 1).map((r) => { const o = {}; hs.forEach((h, i) => { o[h] = r[i]; }); return o; });
    const res = buildRows(records, hs, { decComma: delim === ';' });
    if (res.ok) res.info.format = label || guessProvider(hs, 'CSV');
    return res;
  }
  function guessProvider(headers, kind) {
    const s = new Set(headers.map(normH));
    if (s.has('num_model_requests') || s.has('line_item') || s.has('input_cached_tokens') || s.has('project_id')) return 'OpenAI ' + kind + ' (columns matched by name)';
    if ([...s].some((h) => /^usage_input_tokens|^usage_date_utc$|^workspace/.test(h)) || s.has('cost_type') || s.has('token_type') || s.has('cache_read_input_tokens') || s.has('uncached_input_tokens') || s.has('workspace_id')) return 'Anthropic ' + kind + ' (columns matched by name)';
    return 'Generic ' + kind + ' (columns matched by name)';
  }

  function fromJSON(text) {
    let o; try { o = JSON.parse(text); } catch (e) { return { ok: false, reason: 'invalid_json', message: 'That looks like JSON but does not parse.' }; }
    // ccusage
    const ccKey = ['daily', 'monthly', 'weekly', 'session', 'sessions', 'blocks'].find((k) => o && Array.isArray(o[k]));
    const ccProjects = o && o.projects && typeof o.projects === 'object' && !Array.isArray(o.projects) ? o.projects : null;
    if (ccKey || ccProjects) {
      const recs = [];
      const addPeriod = (p, proj) => {
        const date = p.date || p.period || p.month || p.week || p.startTime || p.blockStart || p.lastActivity || '';
        const base = { date: date, project: proj || p.projectPath || p.project || '', session: p.sessionId || '' };
        const mb = Array.isArray(p.modelBreakdowns) ? p.modelBreakdowns : null;
        if (mb && mb.length) mb.forEach((b) => recs.push(Object.assign({}, base, { model: b.modelName || b.model || '', cost: b.cost, input_tokens: b.inputTokens, output_tokens: b.outputTokens, cache_creation_tokens: b.cacheCreationTokens, cache_read_tokens: b.cacheReadTokens })));
        else if (p.models && typeof p.models === 'object' && !Array.isArray(p.models)) Object.keys(p.models).forEach((mn) => { const b = p.models[mn] || {}; recs.push(Object.assign({}, base, { model: mn, cost: b.cost != null ? b.cost : b.costUSD, input_tokens: b.inputTokens, output_tokens: b.outputTokens, cache_creation_tokens: b.cacheCreationTokens, cache_read_tokens: b.cacheReadTokens })); });
        else recs.push(Object.assign({}, base, { model: Array.isArray(p.modelsUsed) ? p.modelsUsed.join(' + ') : '', cost: p.totalCost != null ? p.totalCost : p.costUSD, input_tokens: p.inputTokens, output_tokens: p.outputTokens, cache_creation_tokens: p.cacheCreationTokens, cache_read_tokens: p.cacheReadTokens }));
      };
      if (ccKey) o[ccKey].forEach((p) => addPeriod(p));
      if (ccProjects) Object.keys(ccProjects).forEach((pr) => { const arr = Array.isArray(ccProjects[pr]) ? ccProjects[pr] : []; arr.forEach((p) => addPeriod(p, pr)); });
      if (!recs.length) return { ok: false, reason: 'no_rows', message: 'ccusage JSON had no rows.' };
      const res = buildRows(recs, keysOf(recs));
      if (res.ok) { res.info.format = 'ccusage JSON'; if (res.rows.some((r) => / \+ /.test(r.model))) res.info.notes.push('Some rows list several models without a per-model split, so model shares are approximate. Use "ccusage daily --json" (which includes modelBreakdowns) for the exact split.'); }
      return res;
    }
    // API-style: {data:[{starting_at|start_time, results:[...]}]}
    let recs = null, apiJson = false;
    const arr = Array.isArray(o) ? o : (o && Array.isArray(o.data) ? o.data : null);
    if (arr && arr.length && arr.some((b) => b && Array.isArray(b.results))) {
      recs = []; apiJson = true;
      arr.forEach((b) => (b.results || []).forEach((r) => { const f = flatten(r); if (b.starting_at != null) f.starting_at = b.starting_at; else if (b.start_time != null) f.start_time = b.start_time; recs.push(f); }));
    } else if (arr && arr.length && typeof arr[0] === 'object') { recs = arr.map((r) => flatten(r)); }
    else if (o && typeof o === 'object' && !Array.isArray(o)) { recs = [flatten(o)]; }
    if (!recs || !recs.length) return { ok: false, reason: 'no_rows', message: 'JSON had no rows to read.' };
    const headers = keysOf(recs);
    const res = buildRows(recs, headers, { apiJson });
    if (res.ok) res.info.format = apiJson ? (hasKey(headers, 'cost_type') || hasKey(headers, 'description') ? 'Anthropic Admin API cost JSON' : guessProvider(headers, 'API JSON')) : guessProvider(headers, 'JSON');
    return res;
  }
  const hasKey = (hs, k) => hs.some((h) => normH(h) === k);

  // ccusage's box-drawn terminal table (best effort)
  function fromTable(text) {
    const lines = text.split(/\r?\n/);
    const splitRow = (l) => l.trim().replace(/^[│|]/, '').replace(/[│|]$/, '').split(/[│|]/).map((c) => c.trim());
    let hdr = null, cur = null; const recs = [];
    for (const l of lines) {
      if (!/[│|]/.test(l) || !/[A-Za-z0-9]/.test(l)) continue;
      const cells = splitRow(l);
      if (!hdr) { if (cells.some((c) => /^(date|month|week|session|period)$/i.test(c)) && cells.some((c) => /cost/i.test(c))) hdr = cells; continue; }
      if (/^(date|month|week|session|period)$/i.test(cells[0])) continue;
      if (/^total$/i.test(cells[0])) { cur = null; continue; }
      if (toDate(cells[0]) || (cells[0] && !cur && cells.length >= hdr.length - 1 && num(cells[cells.length - 1]) != null)) {
        cur = {}; hdr.forEach((h, i) => { cur[h] = cells[i]; }); cur.__models = []; recs.push(cur);
      } else if (cur) {
        hdr.forEach((h, i) => { if (/model/i.test(h) && cells[i]) cur.__models.push(cells[i]); });
      }
    }
    if (!hdr || !recs.length) return { ok: false, reason: 'no_rows', message: 'Could not find the date/cost table.' };
    const mi = hdr.findIndex((h) => /model/i.test(h));
    recs.forEach((r) => {
      const names = []; if (mi >= 0 && r[hdr[mi]]) names.push(r[hdr[mi]]); (r.__models || []).forEach((x) => names.push(x));
      const clean = names.map((x) => x.replace(/^[-•*]\s*/, '').trim()).filter(Boolean);
      r[mi >= 0 ? hdr[mi] : 'Models'] = clean.join(' + '); delete r.__models;
    });
    const headers = mi >= 0 ? hdr : hdr.concat(['Models']);
    const res = buildRows(recs, headers);
    if (res.ok) { res.info.format = 'ccusage table (terminal output)'; res.info.notes.push('Read from terminal table text. Rows that list several models have no per-model split; paste "ccusage daily --json" for the exact split.'); }
    return res;
  }

  // Claude Code /cost (and similar) text
  function fromClaudeCost(text) {
    const lines = text.split(/\r?\n/); const rows = []; let totalCost = 0, totals = 0;
    const tokRe = /([\d][\d.,]*\s*[kKmMbB]?)\s+(input|output|cache read|cache write|cache creation|cache hit)/gi;
    for (const l of lines) {
      const t = l.match(/total cost:\s*\$?\s*([\d.,]+)/i); if (t) { totalCost += num(t[1]) || 0; totals++; continue; }
      const mm = l.match(/^\s*([A-Za-z][\w.\-/ ]*?[\w.\-/]):\s+(.*)$/);
      if (!mm || /^(total|usage|session|week|current|resets?|limits?)\b/i.test(mm[1])) continue;
      const rest = mm[2]; const r = { date: null, model: mm[1].trim(), cost: null, in: 0, out: 0, cr: 0, cw: 0, tot: 0, reqs: 0, tok: false, dims: {}, tt: '' };
      let m; tokRe.lastIndex = 0;
      while ((m = tokRe.exec(rest))) { const v = num(m[1].replace(/\s+/g, '')) || 0; const k = m[2].toLowerCase(); if (k === 'input') r.in += v; else if (k === 'output') r.out += v; else if (/read|hit/.test(k)) r.cr += v; else r.cw += v; r.tok = true; }
      const c = rest.match(/\(\s*\$\s*([\d.,]+)\s*\)/); if (c) r.cost = num(c[1]);
      if (r.tok || r.cost != null) rows.push(r);
    }
    if (!rows.length && totals) rows.push({ date: null, model: '(session total)', cost: totalCost, in: 0, out: 0, cr: 0, cw: 0, tot: 0, reqs: 0, tok: false, dims: {}, tt: '' });
    if (!rows.length) return { ok: false, reason: 'no_rows', message: 'Found no "Usage by model" lines or "Total cost".' };
    const info = { format: 'Claude Code /cost text', columns: {}, notes: ['Read from /cost style text: per-model lines like "model: 1.2K input, 3.4K output ... ($0.05)". This is a single session, so there is no date range or run-rate.'], skipped: 0 };
    if (rows.length && totals && rows.some((r) => r.cost != null)) { const s = rows.reduce((a, r) => a + (r.cost || 0), 0); if (Math.abs(s - totalCost) > Math.max(0.02, totalCost * 0.03)) info.notes.push('Per-model costs sum to ' + s.toFixed(2) + ' but "Total cost" says ' + totalCost.toFixed(2) + '. Using the per-model lines.'); }
    return { ok: true, rows, info };
  }

  // plain text invoice (very best effort)
  function fromInvoice(text) {
    const rows = []; let declared = null;
    const amtRe = /(-?\(?\$\s?[\d,]+(?:\.\d{1,6})?\)?|-?[\d,]+\.\d{2}\s?USD)\s*$/i;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\s+/g, ' ').trim(); if (!line) continue;
      const m = line.match(amtRe); if (!m) continue;
      const amt = num(m[1]); if (amt == null) continue;
      let label = line.slice(0, m.index).replace(/[.\s|:·\-–]+$/, '').trim();
      label = label.replace(/(\s+[\d,.]+\s*[kKmMbB]?)+$/, '').replace(/\s+(tokens?|requests?)$/i, '').trim();
      if (!label) continue;
      if (/\b(total|amount due|balance due|grand total)\b/i.test(label) && !/\b(subtotal)\b/i.test(label)) { declared = Math.max(declared || 0, amt); continue; }
      if (/\b(subtotal|tax|vat|gst|balance|payment|paid|credit|discount|due|invoice|account|page)\b/i.test(label)) continue;
      const mod = label.replace(/\s*[-–,:]?\s*\b(input|output|cache\b.*|tokens?|requests?|usage)\b.*$/i, '').trim() || label;
      rows.push({ date: null, model: mod, item: label, cost: amt, in: 0, out: 0, cr: 0, cw: 0, tot: 0, reqs: 0, tok: false, dims: { item: label }, tt: '' });
    }
    if (!rows.length) return { ok: false, reason: 'no_amounts', message: 'Found no lines that end in a dollar amount.' };
    const info = { format: 'Invoice / plain text (best effort)', columns: {}, notes: ['Read from plain text: every line that ends in a $ amount is treated as a line item, grouped by its label. Lines with total, tax, credit or payment in the label are not counted as items.'], skipped: 0 };
    const sum = rows.reduce((a, r) => a + r.cost, 0);
    if (declared != null && Math.abs(sum - declared) > Math.max(0.05, declared * 0.02)) info.notes.push('Line items sum to ' + sum.toFixed(2) + ' but the invoice total says ' + declared.toFixed(2) + ' (tax, credits or lines that were not recognized can explain the gap). Using the line items.');
    return { ok: true, rows, info };
  }

  function parse(textIn) {
    const text = String(textIn || '').replace(/^\uFEFF/, '');
    const t = text.trim();
    if (!t) return { ok: false, reason: 'empty', message: 'Nothing to read yet.' };
    if (t.length > 40e6) return { ok: false, reason: 'too_big', message: 'That is over 40 MB. Export one month at a time.' };
    try {
      if (/^[{[]/.test(t)) return fromJSON(t);
      const lines = t.split(/\r?\n/);
      const boxed = lines.filter((l) => /│/.test(l)).length >= 3 || (lines.filter((l) => /^\s*\|.*\|\s*$/.test(l)).length >= 3 && /date|month|week|session/i.test(t) && /cost/i.test(t));
      if (boxed) return fromTable(t);
      const first = lines.find((l) => l.trim()) || '';
      const delim = detectDelim(t);
      const hCells = parseCSV(first, delim)[0] || [];
      if (hCells.length >= 2 && hCells.filter((h) => classify(h)).length >= 2) return fromCSV(t);
      if (/usage by model|total cost:/i.test(t)) return fromClaudeCost(t);
      if (/\$\s?\d/.test(t)) { const r = fromInvoice(t); if (r.ok) return r; }
      if (hCells.length >= 2 && hCells.filter((h) => classify(h)).length >= 1) return fromCSV(t);
      return { ok: false, reason: 'unrecognized', message: 'Could not recognize this as a usage export.', headers: hCells.length > 1 ? hCells.map(String) : undefined };
    } catch (e) {
      return { ok: false, reason: 'exception', message: 'Something in this file broke the parser.' };
    }
  }

  // ---------- analysis ----------
  function groupBy(rows, keyFn) {
    const m = new Map();
    rows.forEach((r) => { const k = keyFn(r); if (k == null) return; const g = m.get(k) || { name: k, cost: 0, tokens: 0, n: 0 }; g.cost += r.cost || 0; g.tokens += r.in + r.out + r.cr + r.cw + r.tot; g.n++; m.set(k, g); });
    return [...m.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  }

  function analyze(parsed) {
    const rows = parsed.rows, info = parsed.info;
    const costKnown = rows.some((r) => r.cost != null);
    const total = rows.reduce((a, r) => a + (r.cost || 0), 0);
    const S = { total, costKnown, rowCount: rows.length, info, notes: info.notes.slice(), suggestions: [] };
    const tok = rows.reduce((a, r) => { a.in += r.in; a.out += r.out; a.cr += r.cr; a.cw += r.cw; a.tot += r.tot; a.any = a.any || r.tok; return a; }, { in: 0, out: 0, cr: 0, cw: 0, tot: 0, any: false });
    S.tokens = tok; S.tokensTotal = tok.in + tok.out + tok.cr + tok.cw + tok.tot;
    S.byModel = rows.some((r) => r.model) ? groupBy(rows, (r) => r.model || '(no model column)') : [];
    S.dims = {};
    ['key', 'ws', 'user', 'proj', 'sess'].forEach((f) => { if (rows.some((r) => r.dims[f])) S.dims[f] = groupBy(rows, (r) => r.dims[f] || '(not set)'); });
    if (/Invoice/.test(info.format || '')) S.dims.item = groupBy(rows, (r) => r.item || r.model);
    const dated = rows.filter((r) => r.date);
    S.byDay = dated.length ? groupBy(dated, (r) => r.date).sort((a, b) => (a.name < b.name ? -1 : 1)) : [];
    if (S.byDay.length) {
      S.first = S.byDay[0].name; S.last = S.byDay[S.byDay.length - 1].name;
      S.spanDays = Math.round(dayNum(S.last) - dayNum(S.first)) + 1;
      if (S.spanDays >= 2 && costKnown) S.monthly = total / S.spanDays * 30.4375;
      if (S.spanDays < 7) S.notes.push('Only ' + S.spanDays + ' day(s) of data, so the monthly run-rate is a rough extrapolation. Export 2 to 4 weeks for a steadier number.');
      else S.notes.push('Run-rate = total / ' + S.spanDays + ' days (' + S.first + ' to ' + S.last + ') x 30.4. The most recent day can be partial, which pulls the estimate down.');
    }
    // top drivers: model x the most specific attribution dimension present
    const dimOrder = ['user', 'key', 'proj', 'ws', 'sess'].filter((f) => S.dims[f]);
    const d0 = dimOrder[0];
    if (costKnown) {
      S.driverLabel = d0 ? (d0 === 'user' ? 'user' : DIM_LABEL[d0]) + ' + model' : 'model';
      S.drivers = groupBy(rows, (r) => (d0 ? (r.dims[d0] || '(not set)') + '  ·  ' : '') + (r.model || '(no model column)')).slice(0, 5);
    }
    // per-token-type cost (when the file has token_type rows or "Input Tokens" style descriptions)
    S.byType = null;
    if (costKnown && rows.some((r) => r.tt)) { const t = { in: 0, out: 0, cr: 0, cw: 0, other: 0 }; rows.forEach((r) => { t[r.tt || 'other'] += r.cost || 0; }); S.byType = t; }

    // ----- suggestions (only from what the data shows) -----
    const sg = [];
    const scale = S.monthly && total > 0 ? S.monthly / total : null;
    const money = (x) => fmt$(x);
    const perMonth = (x) => (scale ? money(x * scale) + '/month' : money(x) + ' in this export');
    if (costKnown && total > 0) {
      const opus = rows.filter((r) => familyOf(r.model) === 'opus').reduce((a, r) => a + (r.cost || 0), 0);
      const share = opus / total;
      if (share >= 0.25) {
        const lo = opus * 0.3 * 0.4, hi = opus * 0.3 * 0.8;
        sg.push({ key: 'opus', hi: scale ? hi * scale : hi, title: 'Opus is ' + pct(share) + ' of spend (' + money(opus) + ')', body: 'Sonnet-class models list at roughly 40% to 80% less per token than Opus, depending on the model generation (check current pricing). Routing about 30% of Opus work (test fixes, renames, summaries, routine edits) to Sonnet would save about ' + range(lo, hi, scale) + '. Keep Opus for the hard planning and debugging.', impact: perMonth(lo) + ' to ' + perMonth(hi), assume: 'Assumes 30% of Opus spend moves and Sonnet is 40% to 80% cheaper.' });
      }
      const small = rows.filter((r) => familyOf(r.model) === 'haiku' || familyOf(r.model) === 'small').reduce((a, r) => a + (r.cost || 0), 0);
      const named = rows.filter((r) => r.model).length;
      if (named && small / total < 0.02 && share < 0.25 && S.byModel.length >= 1 && !/ \+ /.test(S.byModel[0].name) && S.byModel[0].cost / total > 0.8 && opus === 0) {
        sg.push({ key: 'small', hi: 0, title: 'One model is ' + pct(S.byModel[0].cost / total) + ' of spend and no small model shows up', body: 'Everything runs on ' + S.byModel[0].name + '. Cheap tiers (Haiku, mini and nano class) usually handle classification, summaries, commit messages and simple edits. Pick one such task and route it to a small model; compare quality on a handful of cases first.', impact: 'not estimated', assume: 'The file has no prices for other models, so no dollar estimate.' });
      }
    }
    // caching from token counts
    const inAll = tok.in + tok.cr + tok.cw;
    if (tok.any && inAll > 0 && (tok.cr > 0 || tok.cw > 0)) {
      const ratio = tok.cr / inAll;
      if (tok.cw > 0 && tok.cr < tok.cw) {
        sg.push({ key: 'cachew', hi: 0.5, title: 'You write more to the prompt cache than you read back', body: 'Cache writes: ' + abbr(tok.cw) + ' tokens; cache reads: ' + abbr(tok.cr) + '. Cache writes are billed above normal input, so content that is cached but not re-read costs more than not caching it. Look for prompts whose prefix changes on every call (timestamps, request ids early in the prompt) and move the changing part to the end.', impact: 'not estimated', assume: 'Cache write/read ratio ' + (tok.cr ? (tok.cw / tok.cr).toFixed(1) + ':1' : 'no reads') + '.' });
      } else if (ratio < 0.6) {
        let impact = 'not estimated', hi = 0.4, assume = 'Cache-read share of input tokens: ' + pct(ratio) + '.';
        if (S.byType && S.byType.in > 0) { const sv = S.byType.in * 0.2 * 0.9; impact = perMonth(sv); hi = scale ? sv * scale : sv; assume += ' Estimate assumes 20% of uncached input moves to cache reads, priced at about 10% of normal input.'; }
        sg.push({ key: 'cache', hi, title: 'Only ' + pct(ratio) + ' of input tokens are cache reads', body: 'Agentic coding re-sends a long, mostly stable context on every turn, so a healthy cache-read share is typically much higher. Check that the system prompt and tool definitions come first and do not change between calls, and that you are not restarting sessions needlessly.', impact, assume });
      }
    } else if (S.byType && S.byType.in > 0 && S.byType.cr > 0 && /^Anthropic/.test(info.format || '') && (S.byType.cr * 10) / (S.byType.in + S.byType.cr * 10) < 0.6) {
      const est = (S.byType.cr * 10) / (S.byType.in + S.byType.cr * 10), sv = S.byType.in * 0.2 * 0.9;
      sg.push({ key: 'cache', hi: scale ? sv * scale : sv, title: 'Cache reads look like only about ' + pct(est) + ' of input tokens', body: 'Estimated from cost: cache reads are billed at about a tenth of normal input, so their dollar share here implies a low cache-read share of tokens. Check that the system prompt and tool definitions come first and stay identical between calls, and that sessions are not restarted needlessly.', impact: perMonth(sv), assume: 'Estimate assumes 20% of uncached input moves to cache reads at about 10% of the input price. Token share is inferred from cost, not counted.' });
    } else if (S.byType && S.byType.in > 0 && S.byType.cr === 0 && costKnown && /^Anthropic/.test(info.format || '')) {
      sg.push({ key: 'nocache', hi: S.byType.in * 0.1 * 0.9, title: 'No cache-read cost in this export', body: 'The export has input cost but none for cache reads. If your tools use the API directly, enabling prompt caching on the stable prefix usually cuts repeated input cost a lot. Claude Code does this itself, so a total absence here is worth a look.', impact: perMonth(S.byType.in * 0.1 * 0.9), assume: 'Assumes 10% of uncached input moves to cache reads, priced at about 10% of normal input.' });
    }
    // spike day
    if (S.byDay.length >= 5 && costKnown) {
      const vals = S.byDay.map((d) => d.cost).sort((a, b) => a - b); const med = vals[Math.floor(vals.length / 2)];
      const mx = S.byDay.reduce((a, d) => (d.cost > a.cost ? d : a), S.byDay[0]);
      if (med > 0 && mx.cost > 3 * med && mx.cost > total * 0.12) {
        const ex = mx.cost - med;
        sg.push({ key: 'spike', hi: scale ? ex : ex, title: mx.name + ' cost ' + money(mx.cost) + ', ' + (mx.cost / med).toFixed(1) + 'x the median day', body: 'A single day above 3x the median usually means a runaway loop, a retry storm or one big batch job. Find which key or user ran then, and set a per-key daily cap or alert so one bad run cannot spend a week.', impact: 'up to ' + money(ex) + ' for that day', assume: 'Compared with a median day (' + money(med) + '). One-off, not a monthly figure.' });
      }
    }
    // concentration
    ['key', 'user', 'proj', 'ws'].some((f) => {
      const g = S.dims[f]; if (!g || !costKnown || total <= 0) return false;
      const real = g.filter((x) => x.name !== '(not set)');
      if (real.length >= 3 && real[0].cost / total >= 0.5) {
        sg.push({ key: 'conc', hi: 0.3, title: 'One ' + DIM_LABEL[f] + ' is ' + pct(real[0].cost / total) + ' of spend', body: real[0].name + ' accounts for ' + money(real[0].cost) + ' of ' + money(total) + ' across ' + real.length + ' ' + DIM_LABEL[f] + 's. Check whether that is the work you expect, then set a budget or alert on it.', impact: 'not estimated', assume: 'Visibility, not a guaranteed saving.' });
        return true;
      }
      return false;
    });
    // batch
    if (S.dims && rows.some((r) => r.dims.tier) && costKnown) {
      const std = rows.filter((r) => r.dims.tier && r.dims.tier !== 'batch').reduce((a, r) => a + (r.cost || 0), 0);
      const bat = rows.filter((r) => r.dims.tier === 'batch').reduce((a, r) => a + (r.cost || 0), 0);
      if (std > 0 && bat / (std + bat) < 0.05) {
        const sv = std * 0.2 * 0.5;
        sg.push({ key: 'batch', hi: scale ? sv * scale : sv, title: 'Almost nothing runs on the batch tier', body: 'Work that does not need an answer right now (evals, bulk code review, nightly summaries) can use the batch tier at about half the price. If one fifth of your standard-tier spend is like that, you save the amount shown.', impact: perMonth(sv), assume: 'Assumes 20% of standard-tier spend can move to batch at 50% off.' });
      }
    }
    // attribution gap
    if (!S.dims.user && !S.dims.key && !S.dims.proj && !S.dims.ws && !S.dims.sess) {
      sg.push({ key: 'attr', hi: -1, title: 'This export cannot say who or which repo spent it', body: 'There is no user, key, workspace or project column, so spend cannot be split by developer or repo. Give each developer or team its own API key or workspace (or turn on Claude Code OpenTelemetry with a user attribute) and re-export.', impact: 'visibility', assume: '' });
    }
    sg.sort((a, b) => b.hi - a.hi);
    S.suggestions = sg.slice(0, 4);
    if (!S.suggestions.length) S.suggestions.push({ key: 'none', title: 'Nothing obvious stands out in this data', body: 'No single model, key or day dominates enough to flag. A longer date range or a per-developer split may show more.', impact: '', assume: '' });
    return S;
  }

  // ---------- formatting ----------
  function fmt$(x) { if (x == null || !isFinite(x)) return 'n/a'; const a = Math.abs(x); return (x < 0 ? '-$' : '$') + (a >= 1000 ? Math.round(a).toLocaleString('en-US') : a.toFixed(2)); }
  function pct(x) { return (x * 100 >= 10 ? Math.round(x * 100) : Math.round(x * 1000) / 10) + '%'; }
  function abbr(n) { const a = Math.abs(n); return a >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : a >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : a >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(Math.round(n)); }
  function range(lo, hi, scale) { const f = (x) => fmt$(scale ? x * scale : x); return f(lo) + ' to ' + f(hi) + (scale ? ' per month' : ' in this export'); }

  return { parse, analyze, classify, parseCSV, num, toDate, fmt$, pct, abbr, normH };
});
