/** Thin promise wrapper over the service worker's message handlers. */
export async function call(type, payload = {}) {
  const res = await chrome.runtime.sendMessage({ type, ...payload });
  if (!res) throw new Error('The background worker did not respond.');
  if (!res.ok) throw new Error(res.error ?? 'Unknown error');
  return res.data;
}

export function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleString() : '—';
}

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}
