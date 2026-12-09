/* getlake.dev product analytics (PostHog) and A/B assignment.
   Project 779183, US cloud. Public client key only. No PII.
   Flags: hero-shiftleft, gate-cta (multivariate: control | test).
   The page must keep working if PostHog or flags fail to load. */
(() => {
  const PH_KEY = 'phc_zmcz3qe7FDs3LynsYNu4okkM4P4G5QfLmqxXTpEMoBvK';
  const API_HOST = 'https://us.i.posthog.com';
  const UI_HOST = 'https://us.posthog.com';
  const FLAGS = ['hero-shiftleft', 'gate-cta'];
  const STORE = 'lake.ab.';
  const SENSITIVE = /^\/(waste-calculator|calculator|try|weekly-limit|lake-gate\/app)(\/|$)/;
  const NO_AUTOCAPTURE = /^\/weekly-limit(\/|$)/; // results show the visitor's own project names; keep click text out of analytics
  const page = (location.pathname.replace(/index\.html$/, '') || '/');
  const sensitive = SENSITIVE.test(page);
  const variants = {};

  const safe = (fn) => { try { return fn(); } catch (_) { return undefined; } };
  const storeGet = (k) => safe(() => localStorage.getItem(k));
  const storeSet = (k, v) => safe(() => localStorage.setItem(k, v));

  function coinFlip() {
    const n = safe(() => crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000);
    return (n == null ? Math.random() : n) < 0.5 ? 'control' : 'test';
  }

  function assigned(flag) {
    const stored = storeGet(STORE + flag);
    if (stored === 'control' || stored === 'test') return stored;
    const v = coinFlip();
    storeSet(STORE + flag, v);
    return v;
  }

  function flagFromPosthog(flag) {
    const ph = window.posthog;
    if (!ph || typeof ph.getFeatureFlag !== 'function') return null;
    const v = safe(() => ph.getFeatureFlag(flag));
    return (v === 'control' || v === 'test') ? v : null;
  }

  function resolve(flag) {
    const fromPh = flagFromPosthog(flag);
    if (fromPh) {
      storeSet(STORE + flag, fromPh);
      variants[flag] = fromPh;
      return fromPh;
    }
    const v = assigned(flag);
    variants[flag] = v;
    return v;
  }

  function relevantVariant() {
    if (page === '/' || page === '') return variants['hero-shiftleft'] || 'control';
    if (page.indexOf('/lake-gate/') === 0 && page.indexOf('/lake-gate/app') !== 0) {
      return variants['gate-cta'] || 'control';
    }
    return (variants['hero-shiftleft'] || 'control');
  }

  function applyElement(el, variant) {
    const html = el.getAttribute('data-ab-' + variant);
    if (html == null) return;
    const svg = el.querySelector(':scope > svg');
    if (svg) {
      Array.from(el.childNodes).forEach((n) => { if (n !== svg) n.remove(); });
      el.insertAdjacentHTML('afterbegin', html + ' ');
    } else {
      el.innerHTML = html;
    }
  }

  let lastPublished = '';

  function applyAll() {
    FLAGS.forEach(resolve);
    document.querySelectorAll('[data-ab-flag]').forEach((el) => {
      const flag = el.getAttribute('data-ab-flag');
      if (!flag) return;
      applyElement(el, resolve(flag));
    });
    document.documentElement.classList.remove('ab-pending');
    publish();
  }

  function publish() {
    const variant = relevantVariant();
    const props = {
      variant: variant,
      hero_shiftleft: variants['hero-shiftleft'] || 'control',
      gate_cta: variants['gate-cta'] || 'control'
    };
    const serial = props.hero_shiftleft + '|' + props.gate_cta + '|' + variant;
    const ph = window.posthog;
    if (ph && typeof ph.register === 'function') safe(() => ph.register(props));
    if (serial === lastPublished) return;
    lastPublished = serial;
    // setPersonProperties can reload flags; only call when values change
    // so onFeatureFlags does not loop.
    if (ph && typeof ph.setPersonProperties === 'function') {
      safe(() => ph.setPersonProperties({
        variant: variant,
        hero_shiftleft: props.hero_shiftleft,
        gate_cta: props.gate_cta
      }));
    }
  }

  function capture(event, props) {
    const ph = window.posthog;
    if (!ph || typeof ph.capture !== 'function') return;
    safe(() => ph.capture(event, Object.assign({
      page: page,
      variant: relevantVariant(),
      hero_shiftleft: variants['hero-shiftleft'] || 'control',
      gate_cta: variants['gate-cta'] || 'control'
    }, props || {})));
  }

  function inferCta(el) {
    const explicit = el.getAttribute('data-cta');
    if (explicit) return explicit;
    if (el.hasAttribute('data-copy')) return null; // copy_install_cmd instead
    if (el.hasAttribute('data-founding-cta') || el.hasAttribute('data-platform-waitlist-cta')) return 'waitlist';
    const href = (el.getAttribute('href') || '').trim();
    if (!href) return null;
    const low = href.toLowerCase();
    if (low.indexOf('discussions/1') !== -1) return 'waitlist';
    if (low.indexOf('/lake-gate/app') !== -1) return 'demo';
    if (low === '#start' || low.indexOf('/#start') !== -1) return 'install-lakegate';
    if (low.indexOf('/waste-calculator') !== -1) return 'waste-calculator';
    if (low.indexOf('/waste-report') !== -1) return 'waste-report';
    if (low.indexOf('/calculator') !== -1) return 'calculator';
    if (low.indexOf('github.com/getlake') !== -1) return 'github';
    if (low === '/lake-gate/' || low === '/lake-gate' || /\/lake-gate\/?(#|\?|$)/.test(low)) return 'lake-gate';
    if (low === '/lake-meter/' || low === '/lake-meter' || /\/lake-meter\/?(#|\?|$)/.test(low)) return 'lake-meter';
    return null;
  }

  function onClick(ev) {
    const el = ev.target && ev.target.closest ? ev.target.closest('a, button') : null;
    if (!el) return;
    if (el.hasAttribute('data-copy')) {
      capture('copy_install_cmd', { cta: 'copy-install', command: el.getAttribute('data-copy') || '' });
      return;
    }
    const cta = inferCta(el);
    if (!cta) return;
    // Skip footer/nav repeats of capability links except the GitHub button and in-body CTAs.
    // GitHub in the header is an intended CTA.
    capture('cta_click', { cta: cta });
  }

  function watchScroll() {
    const seen = { 50: false, 90: false };
    const measure = () => {
      const doc = document.documentElement;
      const top = window.scrollY || doc.scrollTop || 0;
      const view = window.innerHeight || doc.clientHeight || 0;
      const height = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
      const denom = Math.max(height - view, 1);
      const pct = Math.min(100, Math.round(((top + view) / height) * 100));
      const depth = height <= view + 8 ? 90 : Math.round((top / denom) * 100);
      const use = Math.max(pct, depth, height <= view + 8 ? 90 : 0);
      [50, 90].forEach((th) => {
        if (!seen[th] && use >= th) {
          seen[th] = true;
          capture('scroll_depth', { depth: th });
        }
      });
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
  }

  function firstTouchUtm() {
    const keys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
    const found = {};
    const params = new URLSearchParams(location.search);
    keys.forEach((k) => { const v = params.get(k); if (v) found[k] = v; });
    if (!Object.keys(found).length) return;
    const existing = storeGet('lake.utm');
    if (!existing) storeSet('lake.utm', JSON.stringify(found));
    const ph = window.posthog;
    if (ph && typeof ph.register_once === 'function') safe(() => ph.register_once(found));
  }

  // Assign and apply before PostHog loads, from the sticky local bucket.
  const boot = () => { applyAll(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  setTimeout(() => document.documentElement.classList.remove('ab-pending'), 400);

  // Official PostHog snippet (stub), then init.
  !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;void 0!==a?u=e[a]=[]:a="posthog";u.people=u.people||[];u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"};o="init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagPayload isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures onFeatureFlags stopSessionRecording startSessionRecording sessionRecordingStarted identify setPersonProperties group groupIdentify onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey getNextSurveyStep opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug get_distinct_id getGroups reset people".split(" ");for(n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);

  safe(() => {
    window.posthog.init(PH_KEY, {
      api_host: API_HOST,
      ui_host: UI_HOST,
      person_profiles: 'identified_only',
      autocapture: !NO_AUTOCAPTURE.test(page),
      capture_pageview: true,
      capture_pageleave: true,
      persistence: 'localStorage+cookie',
      disable_session_recording: sensitive,
      disable_surveys: true,
      session_recording: {
        maskAllInputs: true,
        maskInputOptions: { password: true, text: true, email: true, number: true, search: true, tel: true, url: true }
      },
      loaded: function (ph) {
        firstTouchUtm();
        if (typeof ph.onFeatureFlags === 'function') {
          ph.onFeatureFlags(function () { applyAll(); });
        }
        applyAll();
      }
    });
  });

  document.addEventListener('click', onClick, true);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchScroll);
  else watchScroll();
})();
