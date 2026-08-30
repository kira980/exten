/**
 * Gmail REST client.
 *
 * Auth uses chrome.identity.getAuthToken, so the extension never sees a
 * password and the token is managed by Chrome. Scope is gmail.readonly for
 * reading plus gmail.modify only for applying the "processed" label — that
 * label is what makes the pipeline idempotent across reinstalls.
 */
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GmailAuthError extends Error {}
export class GmailApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function getToken({ interactive = false } = {}) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      const err = chrome.runtime.lastError;
      if (err || !token) {
        reject(new GmailAuthError(err?.message ?? 'No Google account authorised'));
        return;
      }
      resolve(token);
    });
  });
}

function dropToken(token) {
  return new Promise((resolve) => chrome.identity.removeCachedAuthToken({ token }, resolve));
}

/** Fetch with one automatic retry after clearing a stale cached token. */
async function api(path, { method = 'GET', body, interactive = false, _retried = false } = {}) {
  const token = await getToken({ interactive });
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

  if (res.status === 401 && !_retried) {
    await dropToken(token);
    return api(path, { method, body, interactive, _retried: true });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new GmailAuthError(`Gmail rejected the request (${res.status}). Re-authorise in Options. ${text.slice(0, 200)}`);
    }
    throw new GmailApiError(`Gmail API ${res.status}`, res.status, text.slice(0, 500));
  }
  return res.json();
}

export async function listMessages(query, max = 25) {
  const params = new URLSearchParams({ q: query, maxResults: String(max) });
  const data = await api(`/messages?${params}`);
  return data.messages ?? [];
}

export async function getMessage(id) {
  return api(`/messages/${id}?format=full`);
}

export async function listLabels() {
  const data = await api('/labels');
  return data.labels ?? [];
}

/** Find or create the bookkeeping label; returns its id. */
export async function ensureLabel(name) {
  const existing = (await listLabels()).find((l) => l.name === name);
  if (existing) return existing.id;
  const created = await api('/labels', {
    method: 'POST',
    body: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }
  });
  return created.id;
}

export async function addLabel(messageId, labelId) {
  return api(`/messages/${messageId}/modify`, {
    method: 'POST',
    body: { addLabelIds: [labelId] }
  });
}

export function header(message, name) {
  const h = message?.payload?.headers?.find(
    (x) => x.name.toLowerCase() === name.toLowerCase()
  );
  return h?.value ?? '';
}

export function decodeBase64Url(data) {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes); // keeps Arabic and accents intact
}

/** Walk the MIME tree and pull out the best text/plain and text/html parts. */
export function extractBody(message) {
  let text = '';
  let html = '';
  const walk = (part) => {
    if (!part) return;
    const data = part.body?.data;
    if (data) {
      const decoded = decodeBase64Url(data);
      if (part.mimeType === 'text/plain' && !text) text = decoded;
      else if (part.mimeType === 'text/html' && !html) html = decoded;
    }
    (part.parts ?? []).forEach(walk);
  };
  walk(message.payload);
  return { text, html };
}

export function toEmail(message) {
  const { text, html } = extractBody(message);
  return {
    id: message.id,
    threadId: message.threadId,
    from: header(message, 'From'),
    subject: header(message, 'Subject'),
    receivedAt: Number(message.internalDate ?? Date.now()),
    text,
    html
  };
}
