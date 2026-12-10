// /spend-audit/: demand test. GoatCounter pageview + events sa_cta_click and sa_submit (counts only, never the email or note).
// Leads go to FormSubmit (no visitor account). Nothing else leaves the page.
(() => {
  const ENDPOINT = 'https://formsubmit.co/ajax/7ca586e9de81f52af3b4246970f89d8d'; // random alias, forwards to the Lake inbox
  const q = new URLSearchParams(location.search);
  const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  const utm = {};
  UTM.forEach((k) => { const v = q.get(k); if (v) utm[k] = v.slice(0, 80); });
  const tag = utm.utm_source ? [utm.utm_source, utm.utm_campaign || '-', utm.utm_content || '-'].join('/') : 'direct';
  const isTest = q.get('test') === '1';

  const gcQueue = []; let gcTimer = null;
  const gcFlush = () => { const gc = window.goatcounter; if (!(gc && gc.count)) return false; while (gcQueue.length) gc.count(gcQueue.shift()); return true; };
  function gcEvent(path, title) {
    gcQueue.push({ path, title, event: true });
    if (gcFlush() || gcTimer) return;
    let n = 0; gcTimer = setInterval(() => { if (gcFlush() || ++n > 60) { clearInterval(gcTimer); gcTimer = null; } }, 250);
  }
  const $ = (id) => document.getElementById(id);

  const open = $('cta-open'), form = $('lead-form'), done = $('lead-done'), err = $('lead-err'), err2 = $('lead-err2'), email = $('sa-email'), size = $('sa-size'), btn = $('lead-submit');
  let clicked = false;
  open.addEventListener('click', () => {
    if (!clicked) { clicked = true; gcEvent('sa_cta_click', tag); } // window.goatcounter.count({path:'sa_cta_click',event:true})
    form.hidden = false; open.hidden = true; open.setAttribute('aria-expanded', 'true');
    email.focus();
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true; err2.hidden = true;
    const val = (email.value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val) || !size.value) { err.hidden = false; (val ? size : email).focus(); return; }
    if (form.querySelector('[name=_honey]').value) return;
    btn.disabled = true; const label = btn.firstChild.textContent; btn.firstChild.textContent = 'Sending… ';
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 110000);
    const tools = Array.from(form.querySelectorAll('input[name=tools]:checked')).map((c) => c.value).join(', ');
    const body = Object.assign({
      email: val,
      _subject: (isTest ? '[Lake spend-audit lead] TEST ' : '[Lake spend-audit lead] ') + tag,
      _template: 'table', _captcha: 'false',
      kind: isTest ? 'test' : 'lead',
      team_size: size.value, tools: tools || '(none selected)', note: ($('sa-note').value || '').trim().slice(0, 600),
      tag: tag, landing: location.pathname, referrer: document.referrer || '', submitted_at: new Date().toISOString()
    }, utm);
    try {
      const fd = new FormData(); Object.keys(body).forEach((k) => fd.append(k, body[k]));
      const r = await fetch(ENDPOINT, { method: 'POST', headers: { Accept: 'application/json' }, body: fd, signal: ctl.signal }); // FormData = simple CORS request, no preflight
      const j = await r.json().catch(() => ({}));
      if (!r.ok || String(j.success) === 'false') throw new Error('submit failed');
      gcEvent('sa_submit', tag); // window.goatcounter.count({path:'sa_submit',event:true})
      form.hidden = true; done.hidden = false;
    } catch (_) {
      btn.disabled = false; btn.firstChild.textContent = label; err2.hidden = false;
    } finally { clearTimeout(to); }
  });
})();
