// Runs in the page's MAIN world at document_start, before the CRM's own code.
// Wraps fetch / XMLHttpRequest / form submits so we can see request+response
// bodies, which neither devtools export nor chrome.webRequest gives us cleanly.
(() => {
  const TAG = 'CRMREC';
  const MAX_BODY = 200 * 1024; // bytes of text we keep per body
  const SKIP_URL = /\.(png|jpe?g|gif|svg|webp|ico|css|js|woff2?|ttf|map)(\?|$)/i;

  let recording = false;
  let label = '';

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.tag !== TAG) return;
    if (ev.data.type === 'CONFIG') {
      recording = !!ev.data.recording;
      label = ev.data.label || '';
    } else if (ev.data.type === 'RUN_RECIPE') {
      runRecipe(ev.data.recipe, ev.data.data, ev.data.runId);
    }
  });

  const send = (entry) => {
    try {
      window.postMessage({ tag: TAG, type: 'ENTRY', entry }, '*');
    } catch (_) { /* structured clone failure - drop the entry */ }
  };

  const clip = (s) => {
    if (typeof s !== 'string') return s;
    return s.length > MAX_BODY ? s.slice(0, MAX_BODY) + `\n...[truncated ${s.length - MAX_BODY} chars]` : s;
  };

  const abs = (u) => { try { return new URL(u, location.href).href; } catch (_) { return String(u); } };

  const headersToObj = (h) => {
    const out = {};
    if (!h) return out;
    if (typeof Headers !== 'undefined' && h instanceof Headers) {
      h.forEach((v, k) => { out[k] = v; });
    } else if (Array.isArray(h)) {
      for (const [k, v] of h) out[k] = v;
    } else if (typeof h === 'object') {
      for (const k of Object.keys(h)) out[k] = String(h[k]);
    }
    return out;
  };

  const bodyToText = async (body) => {
    if (body == null) return null;
    if (typeof body === 'string') return clip(body);
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return clip(body.toString());
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const pairs = [];
      for (const [k, v] of body.entries()) {
        pairs.push([k, typeof v === 'string' ? v : `[file:${v.name || ''}:${v.size || 0}]`]);
      }
      return clip(JSON.stringify(pairs));
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      try { return clip(await body.text()); } catch (_) { return `[blob:${body.size}]`; }
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[binary:${body.byteLength || body.buffer.byteLength}]`;
    try { return clip(JSON.stringify(body)); } catch (_) { return '[unserializable]'; }
  };

  const base = (kind, method, url) => ({
    kind,
    label,
    method: (method || 'GET').toUpperCase(),
    url: abs(url),
    page: location.href,
    startedAt: new Date().toISOString(),
    t0: performance.now()
  });

  const finish = (e, extra) => {
    Object.assign(e, extra);
    e.durationMs = Math.round(performance.now() - e.t0);
    delete e.t0;
    send(e);
  };

  const interesting = (url, method) => {
    if (!recording) return false;
    if (SKIP_URL.test(url)) return false;
    return true;
  };

  // ---- fetch -------------------------------------------------------------
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      let url, method, reqHeaders, reqBodySrc;
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          url = input.url;
          method = (init && init.method) || input.method;
          reqHeaders = Object.assign(headersToObj(input.headers), headersToObj(init && init.headers));
          reqBodySrc = (init && init.body != null) ? init.body : null;
        } else {
          url = String(input);
          method = (init && init.method) || 'GET';
          reqHeaders = headersToObj(init && init.headers);
          reqBodySrc = init && init.body != null ? init.body : null;
        }
      } catch (_) { /* fall through to a plain call */ }

      const p = origFetch.apply(this, arguments);
      if (!interesting(url || '', method)) return p;

      const e = base('fetch', method, url);
      e.requestHeaders = reqHeaders || {};
      // Clone a Request body up front; it is unreadable after the call starts.
      const bodyPromise = (reqBodySrc != null)
        ? bodyToText(reqBodySrc)
        : (typeof Request !== 'undefined' && input instanceof Request
            ? input.clone().text().then(clip).catch(() => null)
            : Promise.resolve(null));

      return p.then(async (res) => {
        try {
          const copy = res.clone();
          const [reqBody, resBody] = await Promise.all([
            bodyPromise,
            copy.text().then(clip).catch(() => null)
          ]);
          finish(e, {
            requestBody: reqBody,
            status: res.status,
            statusText: res.statusText,
            responseHeaders: headersToObj(res.headers),
            responseBody: resBody
          });
        } catch (_) { /* never break the app for a recording */ }
        return res;
      }, async (err) => {
        try { finish(e, { requestBody: await bodyPromise, error: String(err) }); } catch (_) {}
        throw err;
      });
    };
  }

  // ---- XMLHttpRequest ----------------------------------------------------
  const XP = XMLHttpRequest.prototype;
  const origOpen = XP.open;
  const origSend = XP.send;
  const origSetHeader = XP.setRequestHeader;

  XP.open = function (method, url) {
    this.__rec = { method, url, headers: {} };
    return origOpen.apply(this, arguments);
  };

  XP.setRequestHeader = function (k, v) {
    if (this.__rec) this.__rec.headers[k] = v;
    return origSetHeader.apply(this, arguments);
  };

  XP.send = function (body) {
    const r = this.__rec;
    if (r && interesting(abs(r.url), r.method)) {
      const e = base('xhr', r.method, r.url);
      e.requestHeaders = r.headers;
      const bodyPromise = bodyToText(body);
      this.addEventListener('loadend', async () => {
        let resBody = null;
        try {
          if (this.responseType === '' || this.responseType === 'text') resBody = clip(this.responseText);
          else if (this.responseType === 'json') resBody = clip(JSON.stringify(this.response));
          else resBody = `[responseType:${this.responseType}]`;
        } catch (_) {}
        let resHeaders = {};
        try {
          for (const line of (this.getAllResponseHeaders() || '').trim().split(/\r?\n/)) {
            const i = line.indexOf(':');
            if (i > 0) resHeaders[line.slice(0, i).trim()] = line.slice(i + 1).trim();
          }
        } catch (_) {}
        finish(e, {
          requestBody: await bodyPromise,
          status: this.status,
          statusText: this.statusText,
          responseHeaders: resHeaders,
          responseBody: resBody
        });
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---- classic form posts (server-rendered CRMs) -------------------------
  document.addEventListener('submit', (ev) => {
    const form = ev.target;
    if (!recording || !form || form.tagName !== 'FORM') return;
    try {
      const fd = new FormData(form);
      const pairs = [];
      for (const [k, v] of fd.entries()) pairs.push([k, typeof v === 'string' ? v : `[file:${v.name || ''}]`]);
      const e = base('form', form.method || 'GET', form.action || location.href);
      finish(e, {
        requestHeaders: { 'content-type': form.enctype || 'application/x-www-form-urlencoded' },
        requestBody: JSON.stringify(pairs),
        note: 'navigational form submit - response body not captured'
      });
    } catch (_) {}
  }, true);

  // ---- WebSocket / SSE (SignalR-style CRMs push search over a socket) -----
  const isHeartbeat = (t) => typeof t === 'string' && (t.length < 24 || /^\{"type":6\}/.test(t));

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    class RecordingWebSocket extends OrigWS {
      constructor(url, protocols) {
        protocols === undefined ? super(url) : super(url, protocols);
        this.addEventListener('message', (ev) => {
          if (!recording) return;
          const data = typeof ev.data === 'string' ? ev.data : `[${ev.data && ev.data.constructor ? ev.data.constructor.name : 'binary'}]`;
          if (isHeartbeat(data)) return;
          const e = base('ws-recv', 'WS', url);
          finish(e, { responseBody: clip(data) });
        });
      }
      send(data) {
        if (recording) {
          const text = typeof data === 'string' ? data : `[${data && data.constructor ? data.constructor.name : 'binary'}]`;
          if (!isHeartbeat(text)) {
            const e = base('ws-send', 'WS', this.url);
            finish(e, { requestBody: clip(text) });
          }
        }
        return super.send(data);
      }
    }
    window.WebSocket = RecordingWebSocket;
  }

  const OrigES = window.EventSource;
  if (OrigES) {
    class RecordingEventSource extends OrigES {
      constructor(url, config) {
        config === undefined ? super(url) : super(url, config);
        this.addEventListener('message', (ev) => {
          if (!recording || isHeartbeat(ev.data)) return;
          const e = base('sse', 'SSE', url);
          finish(e, { responseBody: clip(String(ev.data)) });
        });
      }
    }
    window.EventSource = RecordingEventSource;
  }

  // ---- recipe replay, run inside the page so the session cookies apply ----
  const getPath = (obj, path) =>
    String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

  const fill = (node, ctx) => {
    if (typeof node === 'string') {
      const whole = node.match(/^\{\{\s*([^}]+?)\s*\}\}$/);
      if (whole) return getPath(ctx, whole[1]);
      return node.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, p) => {
        const v = getPath(ctx, p);
        return v == null ? '' : String(v);
      });
    }
    if (Array.isArray(node)) return node.map((n) => fill(n, ctx));
    if (node && typeof node === 'object') {
      const out = {};
      for (const k of Object.keys(node)) out[fill(k, ctx)] = fill(node[k], ctx);
      return out;
    }
    return node;
  };

  const test = (cond, ctx) => {
    if (!cond) return false;
    const left = getPath(ctx, cond.path);
    const right = cond.value;
    switch (cond.op || '==') {
      case '==': return left == right;
      case '!=': return left != right;
      case '>': return Number(left) > Number(right);
      case '<': return Number(left) < Number(right);
      case 'exists': return left !== undefined && left !== null;
      case 'empty': return left == null || (Array.isArray(left) && left.length === 0) || left === '';
      case 'nonempty': return Array.isArray(left) ? left.length > 0 : !!left;
      default: return false;
    }
  };

  async function runStep(step, ctx) {
    const url = fill(step.url, ctx);
    const init = {
      method: step.method || 'GET',
      headers: fill(step.headers || {}, ctx),
      credentials: 'include'
    };
    if (step.body != null && init.method !== 'GET' && init.method !== 'HEAD') {
      const body = fill(step.body, ctx);
      if (step.bodyType === 'form') {
        init.body = new URLSearchParams(body).toString();
        init.headers['content-type'] = init.headers['content-type'] || 'application/x-www-form-urlencoded;charset=UTF-8';
      } else {
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
        init.headers['content-type'] = init.headers['content-type'] || 'application/json';
      }
    }
    const res = await origFetch.call(window, url, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, ok: res.ok, text: text.slice(0, MAX_BODY), json };
  }

  async function runRecipe(recipe, data, runId) {
    const ctx = { patient: data || {}, steps: {} };
    const log = [];
    try {
      for (const step of (recipe.steps || [])) {
        if (step.skipIf && test(step.skipIf, ctx)) {
          log.push({ step: step.name, skipped: true, reason: 'skipIf matched' });
          continue;
        }
        const r = await runStep(step, ctx);
        ctx.steps[step.name] = r.json != null ? r.json : r.text;
        ctx[step.name] = ctx.steps[step.name];
        log.push({ step: step.name, status: r.status, ok: r.ok, response: r.text.slice(0, 4000) });
        if (step.stopIf && test(step.stopIf, ctx)) {
          log.push({ step: step.name, stopped: true, reason: 'stopIf matched' });
          break;
        }
        if (step.failUnlessOk !== false && !r.ok) {
          log.push({ step: step.name, aborted: true, reason: `HTTP ${r.status}` });
          break;
        }
      }
      window.postMessage({ tag: TAG, type: 'RECIPE_RESULT', runId, ok: true, log }, '*');
    } catch (err) {
      window.postMessage({ tag: TAG, type: 'RECIPE_RESULT', runId, ok: false, error: String(err), log }, '*');
    }
  }

  window.postMessage({ tag: TAG, type: 'READY' }, '*');
})();
