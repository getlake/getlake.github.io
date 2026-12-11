// /spend-audit/: (A) instant in-browser spend report, (B) one-field lead form.
// The usage data you paste or upload is parsed in this tab by /spend-audit/sa-parse.js and never leaves it.
// GoatCounter gets counts only (page view + events sa_cta_click, sa_submit, sa_report_run, sa_sample_run, sa_parse_fail),
// each with a title of utm_source/utm_campaign/utm_content (+ a format or failure label). Never file contents.
// The only network call that carries user input is the email form, to FormSubmit.
(() => {
  const ENDPOINT = 'https://formsubmit.co/ajax/7ca586e9de81f52af3b4246970f89d8d'; // random alias, forwards to the Lake inbox
  const q = new URLSearchParams(location.search);
  const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  const utm = {};
  UTM.forEach((k) => { const v = q.get(k); if (v) utm[k] = v.slice(0, 80); });
  const tag = utm.utm_source ? [utm.utm_source, utm.utm_campaign || '-', utm.utm_content || '-'].join('/') : 'direct';
  const isTest = q.get('test') === '1';
  const P = window.SAParse;

  const gcQueue = []; let gcTimer = null;
  const gcFlush = () => { const gc = window.goatcounter; if (!(gc && gc.count)) return false; while (gcQueue.length) gc.count(gcQueue.shift()); return true; };
  function gcEvent(path, title) {
    gcQueue.push({ path, title, event: true });
    if (gcFlush() || gcTimer) return;
    let n = 0; gcTimer = setInterval(() => { if (gcFlush() || ++n > 60) { clearInterval(gcTimer); gcTimer = null; } }, 250);
  }
  const $ = (id) => document.getElementById(id);
  const slug = (s) => String(s || '').toLowerCase().replace(/\(.*?\)/g, '').trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  // ---------- lead forms (one email field each) ----------
  async function sendLead(form, emailEl, btn, kindExtra, onOk, onFail) {
    const val = (emailEl.value || '').trim();
    if (form.querySelector('[name=_honey]').value) return;
    btn.disabled = true; const label = btn.firstChild.textContent; btn.firstChild.textContent = 'Sending… ';
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 110000);
    const body = Object.assign({
      email: val,
      _subject: (isTest ? '[Lake spend-audit lead] TEST ' : '[Lake spend-audit lead] ') + tag,
      _template: 'table', _captcha: 'false',
      kind: isTest ? 'test' : (kindExtra.kind || 'lead'),
      tag: tag, landing: location.pathname, referrer: document.referrer || '', submitted_at: new Date().toISOString()
    }, kindExtra.fields || {}, utm);
    try {
      const fd = new FormData(); Object.keys(body).forEach((k) => fd.append(k, body[k]));
      const r = await fetch(ENDPOINT, { method: 'POST', headers: { Accept: 'application/json' }, body: fd, signal: ctl.signal }); // FormData = simple CORS request, no preflight
      const j = await r.json().catch(() => ({}));
      if (!r.ok || String(j.success) === 'false') throw new Error('submit failed');
      gcEvent('sa_submit', tag + (kindExtra.titleSuffix || '')); // window.goatcounter.count({path:'sa_submit',event:true})
      onOk();
    } catch (_) {
      btn.disabled = false; btn.firstChild.textContent = label; onFail();
    } finally { clearTimeout(to); }
  }

  const form = $('lead-form'), email = $('sa-email'), err = $('lead-err'), err2 = $('lead-err2');
  let clicked = false;
  const firstTouch = () => { if (!clicked) { clicked = true; gcEvent('sa_cta_click', tag); } }; // window.goatcounter.count({path:'sa_cta_click',event:true})
  email.addEventListener('focus', firstTouch);
  $('lead-submit').addEventListener('pointerdown', firstTouch);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault(); err.hidden = true; err2.hidden = true; firstTouch();
    if (!EMAIL_RE.test((email.value || '').trim())) { err.hidden = false; email.focus(); return; }
    sendLead(form, email, $('lead-submit'), { kind: 'lead' }, () => { form.hidden = true; $('lead-done').hidden = false; }, () => { err2.hidden = false; });
  });

  const fuForm = $('fu-form'), fuEmail = $('fu-email');
  let lastRun = { kind: 'report', fmt: '' };
  fuForm.addEventListener('submit', (ev) => {
    ev.preventDefault(); $('fu-err').hidden = true; $('fu-err2').hidden = true;
    if (!EMAIL_RE.test((fuEmail.value || '').trim())) { $('fu-err').hidden = false; fuEmail.focus(); return; }
    sendLead(fuForm, fuEmail, $('fu-submit'), { kind: 'report_followup', fields: { after_report: lastRun.kind === 'sample' ? 'sample' : 'own data', report_format: lastRun.fmt }, titleSuffix: ' | followup' },
      () => { fuForm.hidden = true; $('fu-done').hidden = false; }, () => { $('fu-err2').hidden = false; });
  });

  // ---------- instant report ----------
  const input = $('sa-input'), repErr = $('rep-err'), out = $('report');
  let pending = null; // text of a large uploaded file that is not placed in the textarea
  const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const add = (parent, ...kids) => { kids.forEach((k) => k && parent.appendChild(k)); return parent; };
  const money = (x) => P.fmt$(x);

  function barTable(title, groups, S, opts) {
    opts = opts || {};
    const sec = h('section', 'rp-sec'); sec.appendChild(h('h3', null, title));
    const useCost = S.costKnown;
    const val = (g) => (useCost ? g.cost : g.tokens);
    const tot = groups.reduce((a, g) => a + Math.max(val(g), 0), 0) || 1;
    const max = Math.max.apply(null, groups.map(val).concat([1e-9]));
    const shown = groups.slice(0, opts.n || 8), rest = groups.slice(opts.n || 8);
    const t = h('div', 'bt');
    const row = (name, v, share) => {
      const r = h('div', 'bt-row'); const nm = h('span', 'bt-name', name); nm.title = name;
      const bar = h('span', 'bt-bar'); const fill = h('i'); fill.style.width = Math.max(1, Math.round(Math.max(v, 0) / max * 100)) + '%'; bar.appendChild(fill);
      add(r, nm, bar, h('span', 'bt-val', useCost ? money(v) : P.abbr(v) + ' tok'), h('span', 'bt-sh', P.pct(share)));
      return r;
    };
    shown.forEach((g) => t.appendChild(row(g.name, val(g), Math.max(val(g), 0) / tot)));
    if (rest.length) { const v = rest.reduce((a, g) => a + val(g), 0); t.appendChild(row('Other (' + rest.length + ')', v, Math.max(v, 0) / tot)); }
    sec.appendChild(t); return sec;
  }

  function render(S, isSample) {
    out.textContent = ''; out.hidden = false;
    const head = h('div', 'rp-head');
    add(head, h('h2', null, isSample ? 'Sample report' : 'Your report'));
    if (isSample) head.appendChild(h('p', 'rp-badge', 'Sample data, made up for illustration. Prices in it are placeholders, not real rates.'));
    out.appendChild(head);

    const tiles = h('div', 'tiles');
    const tile = (k, v, sub) => { const t = h('div', 'tile'); add(t, h('p', 'tk', k), h('p', 'tv', v), sub ? h('p', 'ts', sub) : null); return t; };
    if (S.costKnown) tiles.appendChild(tile('Total spend', money(S.total), S.first ? S.first + ' to ' + S.last : 'no dates in file'));
    else tiles.appendChild(tile('Total tokens', P.abbr(S.tokensTotal), 'no cost column in this file'));
    tiles.appendChild(tile('Projected per month', S.monthly ? money(S.monthly) : 'n/a', S.monthly ? 'from ' + S.spanDays + ' days of data' : (S.costKnown ? 'needs dates over 2+ days' : 'needs cost and dates')));
    if (S.tokens.any && S.tokens.in + S.tokens.cr + S.tokens.cw > 0 && (S.tokens.cr || S.tokens.cw)) tiles.appendChild(tile('Cache-read share', P.pct(S.tokens.cr / (S.tokens.in + S.tokens.cr + S.tokens.cw)), 'of input tokens'));
    else tiles.appendChild(tile('Rows read', String(S.rowCount), S.info.skipped ? S.info.skipped + ' skipped' : 'none skipped'));
    out.appendChild(tiles);

    const sv = h('section', 'rp-sec'); sv.appendChild(h('h3', null, 'Where you could save'));
    S.suggestions.forEach((s, i) => {
      const c = h('div', 'sug'); const top = h('div', 'sug-top');
      add(top, h('span', 'sug-n', String(i + 1)), h('b', null, s.title));
      c.appendChild(top); c.appendChild(h('p', null, s.body));
      if (s.impact) { const im = h('p', 'sug-imp'); add(im, h('span', null, 'Rough impact: '), h('b', null, s.impact)); c.appendChild(im); }
      if (s.assume) c.appendChild(h('p', 'sug-as', s.assume));
      sv.appendChild(c);
    });
    sv.appendChild(h('p', 'sug-note', 'These are estimates from your numbers plus the stated assumptions, not guarantees. Check current vendor pricing before you act.'));
    out.appendChild(sv);

    if (S.byModel.length) out.appendChild(barTable('By model', S.byModel, S));
    const labels = { user: 'By user', key: 'By API key', ws: 'By workspace', proj: 'By project / repo', sess: 'By session', item: 'By line item' };
    ['user', 'key', 'ws', 'proj', 'sess', 'item'].forEach((f) => { if (S.dims[f]) out.appendChild(barTable(labels[f], S.dims[f], S)); });

    if (S.byDay.length > 1) {
      const sec = h('section', 'rp-sec'); sec.appendChild(h('h3', null, 'By day'));
      const useCost = S.costKnown; const v = (d) => (useCost ? d.cost : d.tokens); const mx = Math.max.apply(null, S.byDay.map(v).concat([1e-9]));
      const chart = h('div', 'days'); chart.setAttribute('role', 'img');
      chart.setAttribute('aria-label', 'Daily ' + (useCost ? 'spend' : 'tokens') + ' from ' + S.first + ' to ' + S.last + ', peak ' + (useCost ? money(mx) : P.abbr(mx)));
      S.byDay.forEach((d) => { const b = h('i'); b.style.height = Math.max(2, Math.round(Math.max(v(d), 0) / mx * 100)) + '%'; b.title = d.name + ': ' + (useCost ? money(v(d)) : P.abbr(v(d)) + ' tokens'); chart.appendChild(b); });
      sec.appendChild(chart);
      sec.appendChild(add(h('div', 'days-ax'), h('span', null, S.first), h('span', null, 'peak ' + (useCost ? money(mx) : P.abbr(mx))), h('span', null, S.last)));
      out.appendChild(sec);
    }

    if (S.drivers && S.drivers.length) {
      const sec = h('section', 'rp-sec'); sec.appendChild(h('h3', null, 'Top 5 cost drivers (' + S.driverLabel + ')'));
      const ol = h('ol', 'drv'); S.drivers.forEach((g) => { const li = h('li'); add(li, h('span', null, g.name), h('b', null, money(g.cost) + '  ·  ' + P.pct(g.cost / (S.total || 1)))); ol.appendChild(li); });
      sec.appendChild(ol); out.appendChild(sec);
    }

    const det = h('details', 'rp-parsed'); det.appendChild(h('summary', null, 'What we parsed, and what we assumed'));
    const ul = h('ul'); const li = (t) => ul.appendChild(h('li', null, t));
    li('Format detected: ' + S.info.format + '. ' + S.rowCount + ' rows read' + (S.info.skipped ? ', ' + S.info.skipped + ' skipped (empty or total rows)' : '') + '.');
    const cn = S.info.columns || {}, nm = { date: 'date', cost: 'cost', model: 'model', key: 'API key', ws: 'workspace', user: 'user', proj: 'project', sess: 'session', in: 'input tokens', out: 'output tokens', cr: 'cache read', cw: 'cache write', tokens: 'tokens' };
    const used = Object.keys(nm).filter((k) => cn[k]).map((k) => nm[k] + ' = "' + cn[k] + '"');
    if (used.length) li('Columns used: ' + used.join('; ') + '.');
    S.notes.forEach(li);
    li('Everything above was computed in your browser from what you gave us. Nothing was sent anywhere.');
    det.appendChild(ul); out.appendChild(det);

    $('followup').hidden = false;
    out.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }

  const FAIL_TEXT = {
    empty: 'Paste an export first, or use the sample data.',
    unrecognized: 'We could not recognize this as a usage export.',
    no_known_columns: 'None of the column headers look like date, model, cost or token columns.',
    no_cost_or_tokens: 'We found columns, but none with a cost or token count.',
    no_rows: 'The columns look right but there were no usable rows.',
    too_short: 'We need a header row and at least one data row.',
    invalid_json: 'That looks like JSON but it does not parse.',
    too_big: 'That file is over 40 MB. Export one month at a time.',
    exception: 'Something in this file broke the parser.'
  };
  function showFail(res, text) {
    repErr.textContent = '';
    repErr.appendChild(h('b', null, (res.message || FAIL_TEXT[res.reason] || 'Could not read that.') + ' '));
    if (res.headers && res.headers.length) repErr.appendChild(document.createTextNode('Headers we saw: ' + res.headers.slice(0, 12).map((x) => '"' + String(x).replace(/[^\x20-\x7e]/g, '?').slice(0, 40) + '"').join(', ') + '. '));
    repErr.appendChild(document.createTextNode('Nothing was sent anywhere. Try the Anthropic or OpenAI export, ccusage --json, or the sample. If a real export fails, email the header row only to '));
    const a = h('a', null, 'hello@getlake.dev'); a.href = 'mailto:hello@getlake.dev'; repErr.appendChild(a); repErr.appendChild(document.createTextNode('.'));
    repErr.hidden = false;
    gcEvent('sa_parse_fail', tag + ' | ' + (res.reason || 'unknown'));
  }

  function run(text, isSample) {
    repErr.hidden = true;
    let res;
    try { res = P.parse(text); } catch (_) { res = { ok: false, reason: 'exception' }; }
    if (!res.ok) { showFail(res); return; }
    let S; try { S = P.analyze(res); } catch (_) { showFail({ ok: false, reason: 'exception' }); return; }
    lastRun = { kind: isSample ? 'sample' : 'report', fmt: slug(res.info.format) };
    render(S, isSample);
    gcEvent(isSample ? 'sa_sample_run' : 'sa_report_run', tag + ' | ' + lastRun.fmt);
  }

  function sampleCSV() { // deterministic, clearly labelled as made-up in the report. Placeholder prices.
    let seed = 20261211; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const price = { 'claude-opus': [5, 25], 'claude-sonnet': [3, 15], 'claude-haiku': [1, 5] }; // $/M tokens, placeholder
    const keys = [['ci-bot', 0.5], ['dev-a', 0.9], ['dev-b', 0.7], ['dev-c', 0.6], ['dev-d', 0.3]];
    const lines = ['date,model,api_key,workspace,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,cost_usd'];
    for (let d = 0; d < 30; d++) {
      const dt = new Date(Date.UTC(2026, 10, 1 + d)).toISOString().slice(0, 10);
      keys.forEach(([k, act]) => {
        Object.keys(price).forEach((m) => {
          const w = m === 'claude-opus' ? (k === 'dev-b' ? 1.6 : 0.5) : m === 'claude-sonnet' ? 0.7 : 0.15;
          if (rnd() > act * (m === 'claude-haiku' ? 0.4 : 0.9) && !(d === 17 && k === 'ci-bot' && m === 'claude-opus')) return;
          const spike = (d === 17 && k === "ci-bot") ? 40 : 1;
          const inp = Math.round((1 + rnd() * 4) * 1e5 * w * spike), out = Math.round((0.5 + rnd() * 1.5) * 1e5 * w * spike);
          const cr = Math.round(inp * (0.15 + rnd() * 0.35)), cw = Math.round(inp * (0.2 + rnd() * 0.2));
          const [pi, po] = price[m]; const c = (inp * pi + out * po + cr * pi * 0.1 + cw * pi * 1.25) / 1e6;
          lines.push([dt, m + '-sample', k, k === 'ci-bot' || k === 'dev-a' ? 'Default' : 'Platform', inp, cr, cw, out, c.toFixed(4)].join(','));
        });
      });
    }
    return lines.join('\n');
  }

  $('run-report').addEventListener('click', () => { run(pending != null ? pending : input.value, false); });
  $('run-sample').addEventListener('click', () => { pending = null; run(sampleCSV(), true); });
  async function readFile(f) {
    if (!f) return;
    repErr.hidden = true;
    if (f.size > 40e6) { showFail({ reason: 'too_big' }); return; }
    let text; try { text = await (f.text ? f.text() : new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsText(f); })); } catch (_) { showFail({ reason: 'exception' }); return; }
    if (text.length > 1.5e6) { pending = text; input.value = ''; input.placeholder = 'Loaded ' + f.name + ' (' + Math.round(f.size / 1024).toLocaleString('en-US') + ' KB) in this tab. Click "Run my report".'; }
    else { pending = null; input.value = text; }
    run(text, false);
  }
  $('sa-file').addEventListener('change', (e) => { readFile(e.target.files && e.target.files[0]); e.target.value = ''; });
  input.addEventListener('input', () => { pending = null; });
  const box = $('report-box');
  ['dragover', 'dragenter'].forEach((ev) => box.addEventListener(ev, (e) => { e.preventDefault(); box.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => box.addEventListener(ev, (e) => { e.preventDefault(); box.classList.remove('drag'); }));
  box.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) readFile(f); });
})();
