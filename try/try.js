// /try/: demand smoke test. Tracks page view (GoatCounter pageview of /try/ + PostHog pageview), CTA click, and submit separately.
// Leads go to FormSubmit (no visitor account). The email address is never sent to GoatCounter or PostHog.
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
  const phCapture = (name, props) => { try { window.posthog && window.posthog.capture(name, Object.assign({ page: '/try/', tag: tag }, utm, props || {})); } catch (_) {} };
  const $ = (id) => document.getElementById(id);

  const open = $('cta-open'), form = $('lead-form'), done = $('lead-done'), err = $('lead-err'), err2 = $('lead-err2'), email = $('lead-email'), btn = $('lead-submit');
  let clicked = false;
  open.addEventListener('click', () => {
    if (!clicked) { clicked = true; gcEvent('try-cta-click', tag); phCapture('trial_cta_click'); }
    form.hidden = false; open.hidden = true; open.setAttribute('aria-expanded', 'true');
    email.focus();
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true; err2.hidden = true;
    const val = (email.value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val)) { err.hidden = false; email.focus(); return; }
    if (form.querySelector('[name=_honey]').value) return;
    btn.disabled = true; const label = btn.firstChild.textContent; btn.firstChild.textContent = 'Sending… ';
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 110000);
    const body = Object.assign({
      email: val,
      _subject: (isTest ? '[Lake trial lead] TEST ' : '[Lake trial lead] ') + tag,
      _template: 'table', _captcha: 'false',
      kind: isTest ? 'test' : 'lead',
      tag: tag, landing: location.pathname, referrer: document.referrer || '', submitted_at: new Date().toISOString()
    }, utm);
    try {
      const fd = new FormData(); Object.keys(body).forEach((k) => fd.append(k, body[k]));
      const r = await fetch(ENDPOINT, { method: 'POST', headers: { Accept: 'application/json' }, body: fd, signal: ctl.signal }); // FormData = simple CORS request, no preflight
      const j = await r.json().catch(() => ({}));
      if (!r.ok || String(j.success) === 'false') throw new Error('submit failed');
      gcEvent('try-submit', tag); phCapture('trial_submit', { kind: body.kind });
      form.hidden = true; done.hidden = false;
    } catch (_) {
      btn.disabled = false; btn.firstChild.textContent = label; err2.hidden = false;
    } finally { clearTimeout(to); }
  });
})();
