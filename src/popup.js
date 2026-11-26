const $ = (id) => document.getElementById(id);
const REDACT_HEADERS = /^(authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token|proxy-authorization)$/i;
const REDACT_KEYS = /(token|secret|password|passwd|apikey|api_key|authorization|session)/i;

function redactHeaders(h) {
  const out = {};
  for (const k of Object.keys(h || {})) out[k] = REDACT_HEADERS.test(k) ? '[REDACTED]' : h[k];
  return out;
}

function redactBody(text) {
  if (typeof text !== 'string') return text;
  try {
    const json = JSON.parse(text);
    const walk = (n) => {
      if (Array.isArray(n)) return n.map(walk);
      if (n && typeof n === 'object') {
        const o = {};
        for (const k of Object.keys(n)) o[k] = REDACT_KEYS.test(k) ? '[REDACTED]' : walk(n[k]);
        return o;
      }
      return n;
    };
    return JSON.stringify(walk(json));
  } catch (_) {
    return text;
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function render(entries) {
  $('count').textContent = entries.length;
  const list = $('list');
  list.innerHTML = '';
  for (const e of entries.slice(-100).reverse()) {
    const div = document.createElement('div');
    div.className = 'item';
    const status = e.status ? String(e.status) : '---';
    let path = e.url;
    try { const u = new URL(e.url); path = u.pathname + (u.search || ''); } catch (_) {}

    const head = document.createElement('div');
    head.className = 'head';
    head.innerHTML = `<span class="m">${esc(e.method)}</span> <span class="s${status[0]}">${status}</span> <span class="p">${esc(path)}</span>`;
    head.title = 'Click for the full request';
    div.appendChild(head);

    // Full URL and bodies on demand: a truncated path in this list is the
    // single easiest way to misread a capture.
    const detail = document.createElement('pre');
    detail.className = 'detail';
    detail.hidden = true;
    detail.textContent = [
      e.label ? `label: ${e.label}` : null,
      `url: ${e.url}`,
      e.requestBody ? `request body:\n${e.requestBody.slice(0, 4000)}` : null,
      e.responseBody ? `response body:\n${e.responseBody.slice(0, 4000)}` : null
    ].filter(Boolean).join('\n');
    div.appendChild(detail);

    head.addEventListener('click', () => { detail.hidden = !detail.hidden; });
    list.appendChild(div);
  }
}

async function refresh() {
  // Don't yank an entry out from under someone reading it.
  if (document.querySelector('.detail:not([hidden])')) return;
  const { entries } = await chrome.runtime.sendMessage({ type: 'GET_ENTRIES' });
  render(entries || []);
}

async function init() {
  const cfg = await chrome.storage.local.get(['recording', 'label']);
  $('label').value = cfg.label || '';
  setToggle(!!cfg.recording);
  refresh();
  setInterval(refresh, 1500);
}

function setToggle(on) {
  const b = $('toggle');
  b.textContent = on ? 'Stop recording' : 'Start recording';
  b.classList.toggle('on', on);
  b.dataset.on = on ? '1' : '';
}

$('toggle').addEventListener('click', async () => {
  const on = $('toggle').dataset.on !== '1';
  await chrome.storage.local.set({ recording: on, label: $('label').value.trim() });
  setToggle(on);
});

$('label').addEventListener('change', () => {
  chrome.storage.local.set({ label: $('label').value.trim() });
});

$('clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR' });
  refresh();
});

$('export').addEventListener('click', async () => {
  const { entries } = await chrome.runtime.sendMessage({ type: 'GET_ENTRIES' });
  const redact = $('redact').checked;
  const payload = {
    exportedAt: new Date().toISOString(),
    redacted: redact,
    count: (entries || []).length,
    entries: (entries || []).map((e) => redact ? {
      ...e,
      requestHeaders: redactHeaders(e.requestHeaders),
      responseHeaders: redactHeaders(e.responseHeaders),
      requestBody: redactBody(e.requestBody),
      responseBody: redactBody(e.responseBody)
    } : e)
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `crm-capture-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

function runOnce(tabId, recipe, data) {
  return new Promise(async (resolve) => {
    const runId = Math.random().toString(36).slice(2);
    await chrome.storage.local.remove('lastRecipeResult');
    chrome.tabs.sendMessage(tabId, { type: 'RUN_RECIPE', recipe, data, runId });
    const started = Date.now();
    const poll = setInterval(async () => {
      const { lastRecipeResult } = await chrome.storage.local.get('lastRecipeResult');
      if (lastRecipeResult && lastRecipeResult.runId === runId) {
        clearInterval(poll);
        resolve(lastRecipeResult);
      } else if (Date.now() - started > 30000) {
        clearInterval(poll);
        resolve({ ok: false, error: 'timed out waiting for the page' });
      }
    }, 400);
  });
}

const label = (d, i) => d.phone || d.email || d.mrn || `row${i + 1}`;

$('run').addEventListener('click', async () => {
  const out = $('result');
  let recipe, data;
  try {
    recipe = JSON.parse($('recipe').value);
    data = $('data').value.trim() ? JSON.parse($('data').value) : {};
  } catch (err) {
    out.textContent = 'Invalid JSON: ' + err.message;
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) { out.textContent = 'No active tab.'; return; }

  // One object or an array of them - an array runs one at a time, in order.
  const rows = Array.isArray(data) ? data : [data];
  const btn = $('run');
  btn.disabled = true;
  const lines = [];
  let ok = 0, failed = 0;

  for (let i = 0; i < rows.length; i++) {
    const name = label(rows[i], i);
    out.textContent = [...lines, `[${i + 1}/${rows.length}] ${name}: running...`].join('\n');
    const res = await runOnce(tab.id, recipe, rows[i]);
    const steps = (res.log || []).map((l) =>
      l.skipped ? `${l.step} skipped`
      : l.stopped ? `${l.step} stopped (already exists)`
      : l.aborted ? `${l.step} ABORTED ${l.reason}`
      : `${l.step} ${l.status}`).join(' | ');
    const good = res.ok && !(res.log || []).some((l) => l.aborted);
    good ? ok++ : failed++;
    lines.push(`[${i + 1}/${rows.length}] ${name}: ${good ? 'ok' : 'FAILED'} ${steps}${res.error ? ' ' + res.error : ''}`);
    out.textContent = lines.join('\n');
    if (i < rows.length - 1) await new Promise((r) => setTimeout(r, 600));
  }

  if (rows.length > 1) {
    lines.push(`\n${ok} ok, ${failed} failed`);
    out.textContent = lines.join('\n');
  } else {
    const { lastRecipeResult } = await chrome.storage.local.get('lastRecipeResult');
    out.textContent = lines.join('\n') + '\n\n' + JSON.stringify(lastRecipeResult, null, 2);
  }
  btn.disabled = false;
});

init();
