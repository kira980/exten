// Shared placeholder/condition engine. injected.js carries its own copy because
// a MAIN-world content script cannot import modules.

export const getPath = (obj, path) =>
  String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function fill(node, ctx) {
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
}

export function test(cond, ctx) {
  if (!cond) return false;
  const left = getPath(ctx, cond.path);
  switch (cond.op || '==') {
    case '==': return left == cond.value;
    case '!=': return left != cond.value;
    case '>': return Number(left) > Number(cond.value);
    case '<': return Number(left) < Number(cond.value);
    case 'contains': return String(left ?? '').includes(String(cond.value));
    case 'exists': return left !== undefined && left !== null;
    case 'empty': return left == null || left === '' || (Array.isArray(left) && left.length === 0);
    case 'nonempty': return Array.isArray(left) ? left.length > 0 : !!left;
    default: return false;
  }
}

export const norm = (v) => String(v ?? '').trim().toLowerCase();

// Replace known literal values with {{prefix.field}} placeholders.
export function templatize(node, values, prefix = 'patient') {
  if (typeof node === 'string') {
    let out = node;
    for (const [field, wanted] of Object.entries(values)) {
      if (wanted == null || wanted === '') continue;
      if (norm(out) === norm(wanted)) return `{{${prefix}.${field}}}`;
      if (out.includes(wanted)) out = out.split(wanted).join(`{{${prefix}.${field}}}`);
    }
    return out;
  }
  if (Array.isArray(node)) return node.map((n) => templatize(n, values, prefix));
  if (node && typeof node === 'object') {
    const o = {};
    for (const k of Object.keys(node)) o[k] = templatize(node[k], values, prefix);
    return o;
  }
  return node;
}

// Build the fetch init for one step. Returns { url, init }.
export function buildRequest(step, ctx, extraHeaders = {}) {
  const url = fill(step.url, ctx);
  const headers = { ...fill(step.headers || {}, ctx), ...extraHeaders };
  const init = { method: (step.method || 'GET').toUpperCase(), headers };
  if (step.body != null && !['GET', 'HEAD'].includes(init.method)) {
    const body = fill(step.body, ctx);
    if (step.bodyType === 'form') {
      init.body = new URLSearchParams(body).toString();
      headers['content-type'] = headers['content-type'] || 'application/x-www-form-urlencoded;charset=UTF-8';
    } else if (typeof body === 'string') {
      init.body = body;
    } else {
      init.body = JSON.stringify(body);
      headers['content-type'] = headers['content-type'] || 'application/json';
    }
  }
  return { url, init };
}
