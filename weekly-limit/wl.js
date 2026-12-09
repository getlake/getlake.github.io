// /weekly-limit/: Claude weekly limit predictor. Everything runs in this page. Usage data is never sent anywhere.
// The only network call this script makes is the optional email form (FormSubmit) and the count-only events
// (GoatCounter + PostHog), which never carry usage data or the email address.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const H = 3600000, DAY = 86400000;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && isFinite(v) && v > 0 ? v : 0);

  // ---------- analytics (counts only) ----------
  const q = new URLSearchParams(location.search);
  const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  const utm = {}; UTM.forEach((k) => { const v = q.get(k); if (v) utm[k] = v.slice(0, 80); });
  const tag = utm.utm_source ? [utm.utm_source, utm.utm_campaign || '-', utm.utm_content || '-'].join('/') : 'direct';
  const isTest = q.get('test') === '1';
  const gcQueue = []; let gcTimer = null;
  const gcFlush = () => { const gc = window.goatcounter; if (!(gc && gc.count)) return false; while (gcQueue.length) gc.count(gcQueue.shift()); return true; };
  function gcEvent(path, title) {
    gcQueue.push({ path, title, event: true });
    if (gcFlush() || gcTimer) return;
    let n = 0; gcTimer = setInterval(() => { if (gcFlush() || ++n > 60) { clearInterval(gcTimer); gcTimer = null; } }, 250);
  }
  const phCapture = (name, props) => { try { window.posthog && window.posthog.capture(name, Object.assign({ page: '/weekly-limit/', tag: tag }, utm, props || {})); } catch (_) {} };
  window.__wlEvents = []; // test hook: names of events fired (no data)
  function track(name, props) { window.__wlEvents.push(name); gcEvent(name, tag); phCapture(name, props); }

  // ---------- state ----------
  const state = { mode: 'logs', files: [], metas: new Map(), cache: null, cacheKey: '', runs: 0, ranCalc: false, sample: false, lastPlan: 'max' };

  // ---------- time ----------
  function lastReset(now, wd, hhmm) {
    const p = (hhmm || '00:00').split(':'); const d = new Date(now); d.setHours(+p[0] || 0, +p[1] || 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() - wd + 7) % 7)); if (d.getTime() > now) d.setDate(d.getDate() - 7); return d;
  }
  const tzName = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { return ''; } };
  const fmtWhen = (t) => { if (t - Date.now() > 14 * DAY) return 'more than two weeks from now'; return new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const fmtDur = (h) => { if (h < 1) return Math.max(1, Math.round(h * 60)) + ' min'; if (h < 48) return (h < 10 ? h.toFixed(1) : Math.round(h)) + ' h'; return (h / 24).toFixed(1) + ' days'; };
  const fmtTok = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n)));
  const fmtPct = (p) => (p >= 10 ? Math.round(p) : p.toFixed(1)) + '%';

  // ---------- parsing ----------
  const modelLabel = (m) => String(m).replace(/-\d{8}$/, '');
  const isFable = (m) => /fable/i.test(m);
  const base = (p) => String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
  const projectFromCwd = (cwd) => { const s = base(cwd); return s.length ? s.slice(-2).join('/') : ''; };
  const projectFromPath = (path) => { const s = base(path); const i = s.lastIndexOf('projects'); if (i >= 0 && s[i + 1] && !/\.jsonl?$/.test(s[i + 1])) return s[i + 1]; return ''; };

  async function readLines(file, onLine) {
    if (file.stream && window.TextDecoder) {
      const rd = file.stream().getReader(), dec = new TextDecoder('utf-8'); let buf = '';
      for (;;) {
        const r = await rd.read(); if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        let i; let from = 0; while ((i = buf.indexOf('\n', from)) >= 0) { onLine(buf.slice(from, i)); from = i + 1; }
        buf = buf.slice(from);
      }
      buf += dec.decode(); if (buf) onLine(buf);
    } else { (await file.text()).split('\n').forEach(onLine); }
  }

  // Parse into de-duplicated assistant-message records. Cutoff drops anything older than the cutoff time.
  async function parseAll(items, pasted, cutoff, metas, progress) {
    const map = new Map(); const st = { files: 0, skippedOld: 0, lines: 0, bad: 0, dup: 0, msgs: 0, newest: 0 };
    const handle = (line, path) => {
      if (line.length < 30 || line.indexOf('"usage"') < 0 || line.indexOf('"assistant"') < 0) return;
      st.lines++;
      let o; try { o = JSON.parse(line); } catch (_) { st.bad++; return; }
      if (!o || o.type !== 'assistant' || !o.message || !o.message.usage) return;
      const m = o.message, u = m.usage, t = Date.parse(o.timestamp);
      if (!isFinite(t) || t < cutoff) return;
      if (!m.model || m.model === '<synthetic>') return;
      const id = m.id ? m.id + ':' + (o.requestId || '') : (o.uuid || '');
      const rec = { t, model: modelLabel(m.model), project: projectFromCwd(o.cwd) || projectFromPath(path) || '(unknown project)', session: String(o.sessionId || (path && base(path).pop()) || 'pasted').replace(/\.jsonl?$/, ''),
        agentId: o.agentId || (/\/subagents\/agent-([^/]+)\.jsonl$/.exec(String(path).replace(/\\/g, '/')) || [])[1] || '', side: o.isSidechain === true || !!o.agentId || /\/subagents\//.test(String(path).replace(/\\/g, '/')),
        i: num(u.input_tokens), o: num(u.output_tokens), cw: num(u.cache_creation_input_tokens), cr: num(u.cache_read_input_tokens) };
      if (id && map.has(id)) { const e = map.get(id); st.dup++; e.i = Math.max(e.i, rec.i); e.o = Math.max(e.o, rec.o); e.cw = Math.max(e.cw, rec.cw); e.cr = Math.max(e.cr, rec.cr); if (rec.side && !e.side) { e.side = true; e.agentId = rec.agentId; } return; }
      map.set(id || ('n' + map.size), rec); st.msgs++; if (t > st.newest) st.newest = t;
    };
    for (let k = 0; k < items.length; k++) {
      const it = items[k]; const f = it.file;
      if (/\.meta\.json$/i.test(it.path || f.name)) continue;
      if (f.lastModified && f.lastModified < cutoff) { st.skippedOld++; continue; }
      st.files++; if (progress) progress('Reading file ' + (k + 1) + ' of ' + items.length + '…');
      await readLines(f, (l) => handle(l, it.path || f.name));
    }
    if (pasted && pasted.trim()) { pasted.split('\n').forEach((l) => handle(l, '')); }
    // label subagents
    const recs = [...map.values()]; recs.forEach((r) => { if (r.side) { const meta = metas.get(r.agentId); r.agentLabel = meta ? meta : (r.agentId ? 'subagent ' + String(r.agentId).slice(0, 7) : 'subagent'); } });
    return { recs, st };
  }

  // ---------- model ----------
  const METRICS = { nocache: (r) => r.i + r.o + r.cw, all: (r) => r.i + r.o + r.cw + r.cr, out: (r) => r.o };
  function groupBy(list, keyFn) { const m = new Map(); list.forEach((r) => { const k = keyFn(r); const e = m.get(k) || { name: k, units: 0, n: 0 }; e.units += r._u; e.n++; m.set(k, e); }); return [...m.values()].sort((a, b) => b.units - a.units); }

  function project(used, cap, pace, now, end) {
    // returns { kind: 'over'|'idle'|'hit'|'safe', hit, endPct }
    if (cap > 0 && used >= cap) return { kind: 'over' };
    if (!(pace > 0)) return { kind: 'idle' };
    const hours = (cap - used) / pace; const hit = now + hours * H;
    const endPct = end ? (used + pace * ((end - now) / H)) / cap * 100 : null;
    if (end && hit > end) return { kind: 'safe', hit, hours, endPct };
    return { kind: 'hit', hit, hours, endPct };
  }

  function readCfg() {
    const v = (id) => $(id).value; const nz = (s) => { const n = parseFloat(s); return isFinite(n) && n > 0 ? Math.min(n, 100) : 0; };
    return { plan: v('wl-plan'), pct: nz(v('wl-pct')), fable: nz(v('wl-fable')), wd: v('wl-wd') === '' ? null : parseInt(v('wl-wd'), 10), time: v('wl-time') || '00:00', pace: v('wl-pace'), metric: v('wl-metric'), pct24: parseFloat(v('wl-pct24')) };
  }
  function windowOf(cfg, now) {
    if (cfg.wd == null) return { start: now - 7 * DAY, end: null, known: false };
    const s = lastReset(now, cfg.wd, cfg.time); const e = new Date(s); e.setDate(e.getDate() + 7); return { start: s.getTime(), end: e.getTime(), known: true };
  }

  function paceSet(totalUnits, unitsIn, now, start) {
    // unitsIn(hours) => units in the last `hours`
    const elapsed = Math.max((now - start) / H, 0.25);
    return [
      { id: 'since', label: 'Average since reset', hours: elapsed, units: totalUnits },
      { id: '72h', label: 'Last 72 hours', hours: Math.min(72, elapsed), units: unitsIn(Math.min(72, elapsed)) },
      { id: '24h', label: 'Last 24 hours', hours: Math.min(24, elapsed), units: unitsIn(Math.min(24, elapsed)) }
    ].map((p) => Object.assign(p, { pace: p.units / p.hours }));
  }

  // ---------- rendering ----------
  const tz = () => { const n = tzName(); return n ? ' (' + n + ')' : ''; };
  function heroHtml(p, pr, cap, win, now) {
    const sub = [];
    if (!pr) return '';
    let cls = '', k = 'Projected cap hit', big = '', note = '';
    if (pr.kind === 'over') { cls = 'over'; big = 'You are already at your cap.'; note = 'The percentage you entered is 100%.'; }
    else if (pr.kind === 'idle') { big = 'No projection: no usage at this pace.'; note = 'There was no usage in the window you picked, so a straight line never reaches the cap. Try a longer pace window.'; }
    else if (pr.kind === 'safe') { cls = 'safe'; k = 'Projected end of week'; big = 'You finish the week at about ' + fmtPct(Math.min(pr.endPct, 99.9)) + ' of your cap.'; note = 'At the ' + p.label.toLowerCase() + ' pace you would not hit the cap before your reset on ' + fmtWhen(win.end) + '.'; }
    else { big = fmtWhen(pr.hit); note = 'About ' + fmtDur(pr.hours) + ' from now' + (win.end ? ', ' + fmtDur((win.end - pr.hit) / H) + ' before your reset on ' + fmtWhen(win.end) : (win.known ? '' : ', reset time unknown')) + '. Based on the ' + p.label.toLowerCase() + ' pace, as a constant rate.'; }
    return '<div class="wl-hero ' + cls + '"><p class="wl-k">' + k + '<span class="wl-badge">estimate</span></p><p class="wl-big">' + esc(big) + '</p><p>' + esc(note) + ' Times are in your local time' + esc(tz()) + '.</p></div>';
  }
  function rowsHtml(list, total, cap, kind) {
    const max = list.length ? list[0].units : 1;
    return '<div class="wl-rows">' + list.map((e) => '<div class="wl-rowx"><span class="wl-name" title="' + esc(e.name) + '">' + esc(e.name) + (e.fable ? ' <span class="wl-flag">Fable</span>' : '') + '</span><span class="wl-bar"><i class="' + (kind || '') + (e.fable ? ' fable' : '') + '" style="width:' + Math.max(1, e.units / max * 100).toFixed(1) + '%"></i></span><span class="wl-val">' + fmtTok(e.units) + ' <small>' + fmtPct(e.units / total * 100) + (cap ? ' · ≈' + fmtPct(e.units / cap * 100) + ' of cap' : '') + '</small></span></div>').join('') + '</div>';
  }
  function paceTable(ps, used, cap, now, end) {
    return '<div class="wl-tablewrap"><table class="wl-table"><thead><tr><th>Pace</th><th class="r">Tokens / hour</th><th>Projected cap hit</th><th class="r">Week ends at</th></tr></thead><tbody>' + ps.map((p) => {
      const r = project(used, cap, p.pace, now, end);
      const hit = r.kind === 'hit' ? esc(fmtWhen(r.hit)) : r.kind === 'safe' ? 'not before reset' : r.kind === 'over' ? 'already there' : 'no usage';
      return '<tr><td>' + esc(p.label) + '</td><td class="r">' + fmtTok(p.pace) + '</td><td>' + hit + '</td><td class="r">' + (r.endPct != null ? '≈' + fmtPct(r.endPct) : '–') + '</td></tr>';
    }).join('') + '</tbody></table></div>';
  }

  function render(html, sample) {
    const out = $('wl-report'); out.hidden = false;
    out.innerHTML = (sample ? '<p class="wl-sample">Sample data: synthetic projects, tokens and percentage, not real usage.</p>' : '') + html + '<p class="wl-note"><b>Estimate only.</b> Anthropic does not publish the weekly limit or how it weighs tokens. These figures come from the numbers you gave and logs on one machine. Check Settings &gt; Usage for the real meter.</p>';
    out.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function showError(msg) { const e = $('wl-error'); e.textContent = msg; e.hidden = !msg; }

  // ---------- calculate: logs ----------
  async function runLogs(opts) {
    const cfg = readCfg(); const now = Date.now(); const win = windowOf(cfg, now); const metric = METRICS[cfg.metric] || METRICS.nocache;
    const items = state.files; const pasted = $('wl-paste').value;
    if (!items.length && !pasted.trim() && !(opts && opts.lines)) { showError('Drop your Claude Code log files (or the projects folder), paste JSONL lines, or switch to "Enter numbers by hand".'); return false; }
    $('wl-run').disabled = true;
    let parsed;
    try {
      const key = items.map((i) => (i.path || i.file.name) + ':' + i.file.size + ':' + i.file.lastModified).join('|') + '#' + pasted.length + '#' + (opts && opts.lines ? 'S' + opts.lines.length : '') + '#' + win.start;
      if (state.cache && state.cacheKey === key) parsed = state.cache;
      else {
        const prog = (t) => { $('wl-filestat').textContent = t; };
        if (opts && opts.lines) { parsed = await parseAll([], opts.lines.join('\n'), now - 8 * DAY, state.metas, prog); }
        else parsed = await parseAll(items, pasted, now - 8 * DAY, state.metas, prog);
        state.cache = parsed; state.cacheKey = key;
      }
    } catch (e) { showError('Could not read those files: ' + (e && e.message ? e.message : 'unknown error')); $('wl-run').disabled = false; return false; }
    $('wl-run').disabled = false;
    const st = parsed.st; const inWin = parsed.recs.filter((r) => r.t >= win.start && r.t <= now + H);
    $('wl-filestat').textContent = st.files + ' file(s) read' + (st.skippedOld ? ', ' + st.skippedOld + ' older than 8 days skipped' : '') + ', ' + st.msgs + ' messages found (' + st.dup + ' repeated lines merged' + (st.bad ? ', ' + st.bad + ' unreadable lines skipped' : '') + ').';
    if (!inWin.length) { showError('No usage found inside your week window (' + fmtWhen(win.start) + ' to now). Check you dropped the folder ~/.claude/projects, and that the logs are from this week. Claude Code keeps logs for 30 days by default.'); return false; }
    showError('');
    inWin.forEach((r) => { r._u = metric(r); });
    const total = inWin.reduce((s, r) => s + r._u, 0);
    if (!(total > 0)) { showError('Those messages have no countable tokens under this setting. Try "All tokens" under the unit options.'); return false; }
    const cap = cfg.pct ? total / (cfg.pct / 100) : 0;
    const unitsIn = (h) => inWin.reduce((s, r) => s + (r.t >= now - h * H ? r._u : 0), 0);
    const ps = paceSet(total, unitsIn, now, win.start);
    const chosen = ps.find((p) => p.id === cfg.pace) || ps[0];
    const pr = cap ? project(total, cap, chosen.pace, now, win.end) : null;

    const byModel = groupBy(inWin, (r) => r.model).map((e) => Object.assign(e, { fable: isFable(e.name) }));
    const byProject = groupBy(inWin, (r) => r.project);
    const main = inWin.filter((r) => !r.side), side = inWin.filter((r) => r.side);
    const mainU = main.reduce((s, r) => s + r._u, 0), sideU = total - mainU;
    const bySub = [{ name: 'Main thread (no subagent)', units: mainU }].concat(groupBy(side, (r) => r.agentLabel)).filter((e) => e.units > 0);
    // sessions
    const sess = new Map(); inWin.forEach((r) => { const e = sess.get(r.session) || { id: r.session, project: r.project, units: 0, sub: 0, models: new Map(), first: r.t, last: r.t }; e.units += r._u; if (r.side) e.sub += r._u; e.models.set(r.model, (e.models.get(r.model) || 0) + r._u); e.first = Math.min(e.first, r.t); e.last = Math.max(e.last, r.t); sess.set(r.session, e); });
    const top = [...sess.values()].sort((a, b) => b.units - a.units).slice(0, 5);
    // daily
    const days = []; { const d0 = new Date(win.start); d0.setHours(0, 0, 0, 0); for (let d = new Date(d0); d.getTime() <= now; d.setDate(d.getDate() + 1)) days.push({ s: d.getTime(), e: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(), u: 0 }); }
    inWin.forEach((r) => { const d = days.find((x) => r.t >= x.s && r.t < x.e); if (d) d.u += r._u; });
    const maxD = Math.max.apply(null, days.map((d) => d.u).concat([1]));

    // what-if without top project
    let whatIf = '';
    if (cap && pr && pr.kind === 'hit' && byProject.length > 1 && byProject[0].units / total >= 0.25) {
      const tp = byProject[0]; const topIn = inWin.filter((r) => r.project === tp.name && r.t >= now - chosen.hours * H).reduce((s, r) => s + r._u, 0);
      const pace2 = Math.max((chosen.units - topIn) / chosen.hours, 0); const r2 = project(total, cap, pace2, now, win.end);
      if (r2.kind === 'hit') whatIf = '<p class="wl-note">If the <b>' + esc(tp.name) + '</b> project had not run at this pace, the same projection moves from ' + esc(fmtWhen(pr.hit)) + ' to ' + esc(fmtWhen(r2.hit)) + '.</p>';
      else if (r2.kind === 'safe' || r2.kind === 'idle') whatIf = '<p class="wl-note">Without the <b>' + esc(tp.name) + '</b> project at this pace, you would not hit the cap before your reset.</p>';
    }
    // fable meter
    let fableHtml = '';
    const fableRecs = inWin.filter((r) => isFable(r.model)); const fableU = fableRecs.reduce((s, r) => s + r._u, 0);
    if (cfg.fable && fableU > 0) {
      const capF = fableU / (cfg.fable / 100); const fps = paceSet(fableU, (h) => fableRecs.reduce((s, r) => s + (r.t >= now - h * H ? r._u : 0), 0), now, win.start); const fp = fps.find((p) => p.id === cfg.pace) || fps[0];
      const fr = project(fableU, capF, fp.pace, now, win.end);
      fableHtml = '<p class="wl-note"><b>Fable meter</b> (calibrated from the ' + fmtPct(cfg.fable) + ' you entered): ' + (fr.kind === 'hit' ? 'projected to hit around ' + esc(fmtWhen(fr.hit)) + '.' : fr.kind === 'safe' ? 'not projected to hit before your reset.' : fr.kind === 'over' ? 'already at the cap.' : 'no recent Fable usage at this pace.') + '</p>';
    } else if (cfg.fable && !fableU) fableHtml = '<p class="wl-note">You entered a Fable percentage, but no Fable-model messages were found in these logs.</p>';

    const stale = st.newest && now - st.newest > 2 * H ? '<p class="wl-note">Your newest message is ' + esc(fmtDur((now - st.newest) / H)) + ' old. The quiet time since then counts as zero usage in the pace.</p>' : '';
    const nocap = cap ? '' : '<p class="wl-note"><b>No projection yet.</b> Enter the percentage that Settings &gt; Usage shows now (field "Used so far this week") and press the button again. The cap size is not public, so that percentage is how this tool learns it.</p>';
    const html = heroHtml(chosen, pr, cap, win, now) + nocap +
      '<div class="wl-cards"><div class="wl-card"><span class="wl-cl">Used this week</span><span class="wl-cv">' + fmtTok(total) + '</span><span class="wl-cs">tokens in your logs' + (cfg.pct ? ', ' + fmtPct(cfg.pct) + ' of your meter' : '') + '</span></div>' +
      '<div class="wl-card"><span class="wl-cl">Estimated cap</span><span class="wl-cv">' + (cap ? fmtTok(cap) : '–') + '</span><span class="wl-cs">' + (cap ? 'derived, not official' : 'needs your %') + '</span></div>' +
      '<div class="wl-card"><span class="wl-cl">Pace</span><span class="wl-cv">' + fmtTok(chosen.pace * 24) + '/day</span><span class="wl-cs">' + esc(chosen.label.toLowerCase()) + '</span></div>' +
      '<div class="wl-card"><span class="wl-cl">Subagents</span><span class="wl-cv">' + fmtPct(sideU / total * 100) + '</span><span class="wl-cs">of this week\'s tokens</span></div></div>' + whatIf + fableHtml + stale +
      (cap ? '<h3>Pace scenarios</h3>' + paceTable(ps, total, cap, now, win.end) : '') +
      '<h3>By model</h3>' + rowsHtml(byModel, total, cap) + '<h3>By project</h3>' + rowsHtml(byProject.slice(0, 10), total, cap) +
      '<h3>By subagent</h3>' + rowsHtml(bySub.slice(0, 10), total, cap, 'sub') + (sideU === 0 ? '<p class="wl-help">No subagent messages found. Drop the whole projects folder to include <code>subagents/</code> files.</p>' : '') +
      '<h3>Top burners: biggest sessions</h3><div class="wl-tablewrap"><table class="wl-table"><thead><tr><th>Session</th><th>Project</th><th>Main model</th><th class="r">Subagent share</th><th class="r">Tokens</th>' + (cap ? '<th class="r">≈ of cap</th>' : '') + '</tr></thead><tbody>' +
      top.map((s) => { const mm = [...s.models.entries()].sort((a, b) => b[1] - a[1])[0][0]; return '<tr><td>' + esc(s.id.slice(0, 8)) + '<br><small>' + esc(fmtWhen(s.first)) + '</small></td><td>' + esc(s.project) + '</td><td>' + esc(mm) + '</td><td class="r">' + fmtPct(s.sub / s.units * 100) + '</td><td class="r">' + fmtTok(s.units) + '</td>' + (cap ? '<td class="r">' + fmtPct(s.units / cap * 100) + '</td>' : '') + '</tr>'; }).join('') + '</tbody></table></div>' +
      '<h3>By day</h3><div class="wl-days">' + days.map((d) => '<div title="' + esc(new Date(d.s).toLocaleDateString()) + ': ' + fmtTok(d.u) + '"><i style="height:' + Math.max(d.u / maxD * 100, d.u ? 2 : 0).toFixed(1) + '%"></i></div>').join('') + '</div><div class="wl-daylab">' + days.map((d) => '<span>' + esc(new Date(d.s).toLocaleDateString(undefined, { weekday: 'short' })) + '</span>').join('') + '</div>' +
      '<p class="wl-help">Window: ' + esc(fmtWhen(win.start)) + ' to now' + (win.end ? ', resets ' + esc(fmtWhen(win.end)) : ' (rolling 7 days, reset time not given)') + '. Units: ' + esc({ nocache: 'input + output + cache writes', all: 'all tokens incl. cache reads', out: 'output tokens' }[cfg.metric]) + '.</p>';
    render(html, !!(opts && opts.sample));
    return { mode: 'logs', cap: !!cap, msgs: st.msgs, files: st.files, subagents: sideU > 0, fable: fableU > 0 };
  }

  // ---------- calculate: by hand ----------
  function runHand(opts) {
    const cfg = readCfg(); const now = Date.now(); const win = windowOf(cfg, now);
    if (!cfg.pct) { showError('Enter the percentage that Settings > Usage shows now ("Used so far this week").'); return false; }
    showError('');
    const elapsed = Math.max((now - win.start) / H, 0.25);
    const rate = cfg.pct / elapsed; // pct per hour
    const ps = [{ id: 'since', label: 'Average since reset', pace: rate }];
    if (isFinite(cfg.pct24) && cfg.pct24 >= 0 && cfg.pct24 <= cfg.pct && elapsed >= 24) ps.push({ id: '24h', label: 'Last 24 hours', pace: (cfg.pct - cfg.pct24) / 24 });
    const chosen = ps.find((p) => p.id === cfg.pace) || ps[0];
    const pr = project(cfg.pct, 100, chosen.pace, now, win.end);
    // burners
    const burn = ($('wl-burn').value || '').split('\n').map((l) => { const m = /^(.*?)[,;:\t]\s*([\d.]+)\s*%?\s*$/.exec(l.trim()); return m ? { name: m[1].trim().slice(0, 60) || 'item', units: parseFloat(m[2]) } : null; }).filter((e) => e && e.units > 0).sort((a, b) => b.units - a.units).slice(0, 10);
    const bt = burn.reduce((s, e) => s + e.units, 0);
    let html = heroHtml(chosen, pr, 100, win, now) +
      '<div class="wl-cards"><div class="wl-card"><span class="wl-cl">Used this week</span><span class="wl-cv">' + fmtPct(cfg.pct) + '</span><span class="wl-cs">your number</span></div>' +
      '<div class="wl-card"><span class="wl-cl">Pace</span><span class="wl-cv">' + fmtPct(chosen.pace * 24) + '/day</span><span class="wl-cs">' + esc(chosen.label.toLowerCase()) + '</span></div>' +
      '<div class="wl-card"><span class="wl-cl">Elapsed</span><span class="wl-cv">' + fmtDur(elapsed) + '</span><span class="wl-cs">since ' + esc(win.known ? 'your reset' : 'the last 7 days') + '</span></div>' +
      '<div class="wl-card"><span class="wl-cl">Plan</span><span class="wl-cv">' + esc({ pro: 'Pro', max: 'Max', ultra: 'Ultra', team: 'Team', other: 'Other' }[cfg.plan]) + '</span><span class="wl-cs">weekly cap, size not public</span></div></div>';
    html += '<h3>Pace scenarios</h3><div class="wl-tablewrap"><table class="wl-table"><thead><tr><th>Pace</th><th class="r">% / day</th><th>Projected cap hit</th><th class="r">Week ends at</th></tr></thead><tbody>' + ps.map((p) => { const r = project(cfg.pct, 100, p.pace, now, win.end); return '<tr><td>' + esc(p.label) + '</td><td class="r">' + fmtPct(p.pace * 24) + '</td><td>' + (r.kind === 'hit' ? esc(fmtWhen(r.hit)) : r.kind === 'safe' ? 'not before reset' : r.kind === 'over' ? 'already there' : 'no usage') + '</td><td class="r">' + (r.endPct != null ? '≈' + fmtPct(r.endPct) : '–') + '</td></tr>'; }).join('') + '</tbody></table></div>';
    if (burn.length) html += '<h3>What you said is burning it</h3>' + rowsHtml(burn, bt, 0) + '<p class="wl-help">Shares are of what you listed, as you entered them.</p>';
    else html += '<p class="wl-note">Add what is burning it (one per line, "name, amount") to see the split. Or drop your logs for the split by model, project and subagent.</p>';
    render(html, false);
    return { mode: 'hand', cap: true, msgs: 0, files: 0, subagents: false, fable: false };
  }

  // ---------- events ----------
  async function calculate(opts) {
    showError('');
    const cfg = readCfg(); state.lastPlan = cfg.plan;
    const r = state.mode === 'hand' && !(opts && opts.lines) ? runHand(opts) : await runLogs(opts);
    if (!r) return;
    state.runs++; state.ranCalc = true;
    const props = { mode: r.mode, plan: cfg.plan, has_pct: r.cap, files: r.files > 20 ? '21+' : String(r.files), msgs_bucket: r.msgs > 10000 ? '10k+' : r.msgs > 1000 ? '1k-10k' : r.msgs > 0 ? '1-1k' : '0', subagents: r.subagents, run_n: state.runs, sample: !!(opts && opts.sample) };
    if (opts && opts.sample) { window.__wlEvents.push('wl_sample_run'); gcEvent('wl_sample_run', tag); phCapture('wl_sample_run', props); }
    else track('wl_calc_run', props);
  }

  function setMode(m) {
    state.mode = m;
    [['logs', 'tab-logs', 'panel-logs'], ['hand', 'tab-hand', 'panel-hand']].forEach(([k, t, p]) => { const on = k === m; $(t).setAttribute('aria-selected', on ? 'true' : 'false'); $(t).tabIndex = on ? 0 : -1; $(p).hidden = !on; });
  }
  $('tab-logs').addEventListener('click', () => setMode('logs'));
  $('tab-hand').addEventListener('click', () => setMode('hand'));
  ['tab-logs', 'tab-hand'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const m = id === 'tab-logs' ? 'hand' : 'logs'; setMode(m); $('tab-' + m).focus(); } }));
  $('wl-run').addEventListener('click', () => { state.sample = false; calculate({}); });

  // files
  function addFiles(list) {
    // list: [{file, path}]
    list.forEach((it) => {
      if (/\.meta\.json$/i.test(it.path || it.file.name)) {
        const m = /agent-([^/\\]+)\.meta\.json$/i.exec(it.path || it.file.name);
        if (m) it.file.text().then((t) => { try { const j = JSON.parse(t); const label = j.agentType || j.description; if (label) { state.metas.set(m[1], String(label).slice(0, 40)); state.cache = null; } } catch (_) {} });
        return;
      }
      if (!/\.(jsonl?|txt)$/i.test(it.file.name)) return;
      state.files.push(it);
    });
    state.cache = null; state.cacheKey = '';
    const n = state.files.length; $('wl-filestat').textContent = n ? n + ' log file(s) ready. Press "Predict my limit".' : 'No .jsonl files found in what you dropped.';
  }
  const fromInput = (inp) => [...inp.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name }));
  $('wl-files').addEventListener('change', (e) => { addFiles(fromInput(e.target)); e.target.value = ''; });
  $('wl-folder').addEventListener('change', (e) => { addFiles(fromInput(e.target)); e.target.value = ''; });
  async function walk(entry, out) {
    if (entry.isFile) { await new Promise((res) => entry.file((f) => { out.push({ file: f, path: entry.fullPath || f.name }); res(); }, res)); }
    else if (entry.isDirectory) {
      const rd = entry.createReader();
      for (;;) { const batch = await new Promise((res) => rd.readEntries(res, () => res([]))); if (!batch.length) break; for (const e of batch) await walk(e, out); }
    }
  }
  const drop = $('wl-drop');
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', async (e) => {
    const dt = e.dataTransfer; if (!dt) return; setMode('logs');
    const entries = []; if (dt.items) for (const it of dt.items) { const en = it.webkitGetAsEntry && it.webkitGetAsEntry(); if (en) entries.push(en); }
    const out = [];
    if (entries.length) { $('wl-filestat').textContent = 'Scanning dropped items…'; for (const en of entries) await walk(en, out); }
    else [...dt.files].forEach((f) => out.push({ file: f, path: f.name }));
    addFiles(out);
  });
  $('wl-clear').addEventListener('click', () => { state.files = []; state.metas = new Map(); state.cache = null; state.cacheKey = ''; $('wl-paste').value = ''; $('wl-filestat').textContent = ''; $('wl-report').hidden = true; $('wl-report').innerHTML = ''; showError(''); });

  // sample data (synthetic)
  function sampleLines(now) {
    let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    const projects = [['/work/acme-api', 0.38], ['/work/web-dashboard', 0.27], ['/work/infra-scripts', 0.15], ['/work/docs-site', 0.1], ['/work/side-project', 0.1]];
    const models = [['claude-opus-5-5', 0.45], ['claude-sonnet-5-5', 0.4], ['claude-fable-5-2', 0.15]];
    const pick = (arr) => { let r = rnd(), a = 0; for (const [v, w] of arr) { a += w; if (r <= a) return v; } return arr[0][0]; };
    const lines = []; let n = 0;
    for (let d = 3; d >= 0; d--) {
      const sessions = 3 + Math.floor(rnd() * 3);
      for (let s = 0; s < sessions; s++) {
        const proj = pick(projects), sid = 'sample' + d + s + 'xxxx', t0 = now - d * DAY - (2 + rnd() * 9) * H, heavy = proj.indexOf('acme') >= 0 ? 2.5 : 1;
        const msgs = Math.floor((25 + rnd() * 70) * heavy);
        for (let k = 0; k < msgs; k++) {
          const t = t0 + k * 90000; if (t > now) break;
          const side = rnd() < 0.3, mdl = pick(models), agent = side ? 'ag' + (1 + Math.floor(rnd() * 3)) + 'abcdef' : '';
          const o = { type: 'assistant', timestamp: new Date(t).toISOString(), cwd: proj, sessionId: sid, isSidechain: side, requestId: 'req_s' + (++n), message: { id: 'msg_s' + n, model: mdl, role: 'assistant', usage: { input_tokens: 5 + Math.floor(rnd() * 20), output_tokens: Math.floor(300 + rnd() * 2500), cache_creation_input_tokens: Math.floor(rnd() * 9000), cache_read_input_tokens: Math.floor(20000 + rnd() * 90000) } } };
          if (side) o.agentId = agent;
          lines.push(JSON.stringify(o));
          if (rnd() < 0.2) lines.push(JSON.stringify(o)); // repeated line, as Claude Code writes one per content block
        }
      }
    }
    return lines;
  }
  $('wl-sample').addEventListener('click', () => {
    const now = Date.now(); const rd = new Date(now - 4 * DAY); rd.setHours(9, 0, 0, 0);
    $('wl-plan').value = 'max'; $('wl-wd').value = String(rd.getDay()); $('wl-time').value = '09:00'; $('wl-pct').value = '58'; $('wl-fable').value = '';
    $('wl-pace').value = 'since'; setMode('logs'); state.sample = true; state.cache = null; state.cacheKey = '';
    const lines = sampleLines(now);
    $('wl-filestat').textContent = 'Using ' + lines.length + ' synthetic sample lines.';
    calculate({ lines, sample: true });
  });

  // ---------- lead form ----------
  const ENDPOINT = 'https://formsubmit.co/ajax/7ca586e9de81f52af3b4246970f89d8d'; // random alias, forwards to the Lake inbox
  const form = $('wl-form'), btn = $('wl-submit');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); $('wl-ferr').hidden = true; $('wl-ferr2').hidden = true;
    const val = ($('wl-email').value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val)) { $('wl-ferr').hidden = false; $('wl-email').focus(); return; }
    if (form.querySelector('[name=_honey]').value) return;
    const pay = $('wl-pay').checked;
    btn.disabled = true; const label = btn.firstChild.textContent; btn.firstChild.textContent = 'Sending… ';
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 110000);
    const body = Object.assign({
      email: val,
      _subject: (isTest ? '[Lake weekly-limit lead] TEST ' : '[Lake weekly-limit lead] ') + tag,
      _template: 'table', _captcha: 'false',
      kind: isTest ? 'test' : 'lead',
      pay_intent: pay ? 'yes' : 'no', price_asked: '$9/month',
      plan: $('wl-plan').value, mode: state.ranCalc ? state.mode : 'none', calc_ran: state.ranCalc ? 'yes' : 'no',
      tag: tag, landing: location.pathname, referrer: document.referrer || '', submitted_at: new Date().toISOString()
    }, utm);
    try {
      const fd = new FormData(); Object.keys(body).forEach((k) => fd.append(k, body[k]));
      const r = await fetch(ENDPOINT, { method: 'POST', headers: { Accept: 'application/json' }, body: fd, signal: ctl.signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || String(j.success) === 'false') throw new Error('submit failed');
      const props = { kind: body.kind, pay_intent: body.pay_intent, plan: body.plan, calc_ran: body.calc_ran };
      track('wl_submit', props); if (pay) track('wl_pay_yes', props);
      form.hidden = true; $('wl-done').hidden = false; $('wl-done-pay').hidden = !pay;
    } catch (_) { btn.disabled = false; btn.firstChild.textContent = label; $('wl-ferr2').hidden = false; }
    finally { clearTimeout(to); }
  });

  // test hook: lets automated checks call the parser/projection without UI. No effect for visitors.
  window.__wl = { lastReset, project, parseAll };
})();
