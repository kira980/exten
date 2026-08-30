/**
 * CRM page driver.
 *
 * Runs inside the CRM tab and does the only three things the page is needed
 * for: prove the selectors resolve (PING), look a patient up by id (SEARCH),
 * and fill the new-patient form (CREATE). All selectors arrive in the message
 * from the background worker, so this file is CRM-agnostic.
 */
(() => {
  if (window.__treatmentApprovalCrmDriver) return; // injection is idempotent
  window.__treatmentApprovalCrmDriver = true;

  const CONTROL_KEYS = new Set(['submitSelector', 'successSelector', 'errorSelector']);
  const HILITE = '2px solid #2e7d32';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Wait for any of the selectors to appear; resolves with the first match. */
  async function waitForAny(selectors, timeout = 10000) {
    const list = selectors.filter(Boolean);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      for (const sel of list) {
        const el = document.querySelector(sel);
        if (el && isVisible(el)) return { el, selector: sel };
      }
      await sleep(150);
    }
    return null;
  }

  function isVisible(el) {
    return !!(el.offsetParent || el.getClientRects().length);
  }

  const loose = (s) => String(s ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();

  /**
   * Set a value the way a user would, so frameworks that listen on the native
   * setter (React, Vue) actually register the change.
   */
  function setValue(el, value) {
    const str = String(value);
    if (el.isContentEditable) {
      el.focus();
      el.textContent = str;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return true;
    }
    if (el.tagName === 'SELECT') return setSelect(el, str);

    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    el.focus();
    if (setter) setter.call(el, str); else el.value = str;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    return true;
  }

  /** Match a dropdown option by value, then by exact text, then by prefix. */
  function setSelect(select, value) {
    const options = [...select.options];
    const target =
      options.find((o) => loose(o.value) === loose(value)) ??
      options.find((o) => loose(o.textContent) === loose(value)) ??
      options.find((o) => loose(o.textContent).startsWith(loose(value))) ??
      options.find((o) => loose(value).startsWith(loose(o.textContent)) && loose(o.textContent));
    if (!target) return false;
    select.value = target.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function fillForm(record, form) {
    const filled = [];
    const unmapped = [];
    const truncated = [];

    for (const [field, selector] of Object.entries(form)) {
      if (CONTROL_KEYS.has(field) || !selector) continue;
      const raw = record[field];
      if (raw === null || raw === undefined || raw === '') continue;

      const el = document.querySelector(selector);
      if (!el) { unmapped.push({ field, selector, reason: 'selector matched nothing' }); continue; }
      if (el.disabled || el.readOnly) { unmapped.push({ field, selector, reason: 'field is read-only' }); continue; }

      // The CRM enforces maxlength, so a long value would be silently clipped
      // on submit. Clip it here instead and say so — a half-written family
      // name in a patient record is worth a warning.
      let value = String(raw);
      const max = Number(el.getAttribute('maxlength') ?? 0);
      if (max > 0 && value.length > max) {
        truncated.push({ field, selector, max, original: value });
        value = value.slice(0, max);
      }

      if (setValue(el, value)) {
        el.style.outline = HILITE; // show the operator exactly what we typed
        filled.push({ field, selector, value });
      } else {
        unmapped.push({ field, selector, reason: `no option matching "${value}"` });
      }
    }
    return { filled, unmapped, truncated };
  }

  async function searchPatient({ identifier, config }) {
    const s = config.search ?? {};
    // If searchUrl carried the query the results are already on screen;
    // otherwise type into the CRM's own search box.
    if (s.inputSelector && !config.searchUrl?.includes('{{query}}')) {
      const input = document.querySelector(s.inputSelector);
      if (!input) return { ok: false, stage: 'search', error: `Search box not found: ${s.inputSelector}` };
      setValue(input, identifier);
      const btn = s.submitSelector && document.querySelector(s.submitSelector);
      if (btn) btn.click();
      else input.form?.requestSubmit?.();
    }

    const appeared = await waitForAny([s.resultRowSelector, s.noResultsSelector], 12000);
    if (!appeared) {
      return {
        ok: false,
        stage: 'search',
        error: 'Neither results nor an empty-state appeared — check resultRowSelector / noResultsSelector.',
        detail: { url: location.href }
      };
    }

    const rows = s.resultRowSelector ? [...document.querySelectorAll(s.resultRowSelector)] : [];
    const target = loose(identifier);
    for (const row of rows) {
      const cell = s.resultIdSelector ? row.querySelector(s.resultIdSelector) : row;
      const text = loose(cell?.textContent ?? '');
      // Require an exact match: a substring hit would attach a treatment to
      // the wrong patient, which is the worst failure this tool can have.
      if (text === target) {
        return { ok: true, found: true, matchedText: (cell?.textContent ?? '').trim(), url: location.href };
      }
    }
    return { ok: true, found: false, rowsSeen: rows.length, url: location.href };
  }

  async function createPatient({ record, config, submit }) {
    const form = config.form ?? {};
    const { filled, unmapped, truncated } = fillForm(record, form);

    if (!filled.length) {
      return {
        ok: false,
        stage: 'fill',
        error: 'No form fields could be filled — the selectors in Options do not match this page.',
        detail: { unmapped, url: location.href }
      };
    }
    if (!submit) {
      return { ok: true, submitted: false, filled, unmapped, truncated, url: location.href };
    }

    // No Save button configured: fill and hand over rather than fail.
    if (!form.submitSelector) {
      return {
        ok: true,
        submitted: false,
        filled,
        unmapped,
        truncated,
        needsHuman: 'No submit selector is configured, so the form was filled but not saved.',
        url: location.href
      };
    }

    const btn = document.querySelector(form.submitSelector);
    if (!btn) {
      return { ok: false, stage: 'submit', error: `Submit button not found: ${form.submitSelector}`, detail: { filled, unmapped, truncated } };
    }
    btn.click();

    const outcome = await waitForAny([form.successSelector, form.errorSelector], 20000);
    if (!outcome) {
      return {
        ok: false,
        stage: 'confirm',
        error: 'Submitted, but neither a success nor an error banner appeared. Verify in the CRM before re-running.',
        detail: { filled, unmapped, url: location.href }
      };
    }
    if (form.errorSelector && outcome.selector === form.errorSelector) {
      return {
        ok: false,
        stage: 'submit',
        error: `CRM rejected the form: ${outcome.el.textContent.trim().slice(0, 300)}`,
        detail: { filled, unmapped, truncated, url: location.href }
      };
    }
    return { ok: true, submitted: true, filled, unmapped, truncated, url: location.href };
  }

  /**
   * Same-origin JSON fetch from inside the CRM page.
   *
   * This runs in the page's own origin so the session cookie is sent as a
   * first-party request. The background worker cannot do this: its origin is
   * chrome-extension://, so a SameSite=Lax session cookie would be dropped and
   * the CRM would answer with its login page.
   *
   * Deliberately dumb: it fetches and hands back rows. Deciding whether a row
   * is the right patient happens in src/crm/match.js, which is unit tested.
   */
  async function fetchJson({ url }) {
    let res;
    try {
      res = await fetch(url, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
      });
    } catch (err) {
      return { ok: false, stage: 'search', error: `Request to the CRM failed: ${err.message}` };
    }

    if (res.status === 401 || res.status === 403) {
      return { ok: false, stage: 'session', error: `The CRM returned ${res.status} — the session is no longer signed in. Log in to the CRM tab and retry.` };
    }
    if (!res.ok) {
      return { ok: false, stage: 'search', error: `The CRM search endpoint returned ${res.status}.` };
    }

    const text = await res.text();
    // A login redirect answers 200 with HTML, which would otherwise look like
    // "no results" and silently create duplicate patients.
    if (/^\s*</.test(text)) {
      return {
        ok: false,
        stage: 'session',
        error: 'The search endpoint returned HTML instead of JSON — the CRM session has probably expired. Log in to the CRM tab and retry.',
        detail: { snippet: text.slice(0, 200) }
      };
    }
    try {
      return { ok: true, rows: JSON.parse(text), url };
    } catch (err) {
      return { ok: false, stage: 'search', error: `The CRM search response was not JSON: ${err.message}`, detail: { snippet: text.slice(0, 200) } };
    }
  }

  function ping({ config }) {
    const form = config.form ?? {};
    const probe = (selector) => (selector ? { selector, present: !!document.querySelector(selector) } : null);
    return {
      ok: true,
      url: location.href,
      form: Object.fromEntries(
        Object.entries(form).map(([field, sel]) => [field, probe(sel)]).filter(([, v]) => v)
      ),
      search: Object.fromEntries(
        Object.entries(config.search ?? {}).map(([k, sel]) => [k, probe(sel)]).filter(([, v]) => v)
      )
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const run = async () => {
      try {
        switch (msg?.type) {
          case 'CRM_PING': return ping(msg);
          case 'CRM_FETCH': return await fetchJson(msg);
          case 'CRM_SEARCH': return await searchPatient(msg);
          case 'CRM_CREATE': return await createPatient(msg);
          default: return { ok: false, error: `Unknown message ${msg?.type}` };
        }
      } catch (err) {
        return { ok: false, stage: msg?.type, error: err?.message ?? String(err) };
      }
    };
    run().then(sendResponse);
    return true; // keep the channel open for the async reply
  });
})();
