/**
 * Drives the CRM through a real browser tab, because the CRM has no API.
 *
 * The background worker owns navigation and sequencing; the content script
 * (src/content/crm-content.js) owns everything that touches the page. They
 * talk over the small message protocol below so either side can be swapped
 * (a different CRM = a different selector config, not different code).
 */

export const MSG = {
  PING: 'CRM_PING',
  SEARCH: 'CRM_SEARCH',
  CREATE: 'CRM_CREATE'
};

export class CrmError extends Error {
  constructor(message, { stage = 'unknown', detail = null } = {}) {
    super(message);
    this.stage = stage;
    this.detail = detail;
  }
}

/** The CRM origin is user-configured, so its host permission is optional. */
export async function hasCrmPermission(origin) {
  return chrome.permissions.contains({ origins: [`${origin}/*`] });
}

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new CrmError(message, { stage: 'timeout' })), ms))
  ]);
}

async function findOrCreateTab(origin) {
  const [existing] = await chrome.tabs.query({ url: `${origin}/*` });
  if (existing) return existing;
  return chrome.tabs.create({ url: origin, active: false });
}

function waitForLoad(tabId, timeoutMs = 30000) {
  return withTimeout(
    new Promise((resolve) => {
      const listener = (id, info) => {
        if (id === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      chrome.tabs.get(tabId).then((t) => {
        if (t.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      });
    }),
    timeoutMs,
    'The CRM page did not finish loading'
  );
}

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await waitForLoad(tabId);
}

/** Injection is idempotent: the content script guards against double-install. */
async function inject(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['src/content/crm-content.js']
  });
}

async function send(tabId, message, timeoutMs = 30000) {
  await inject(tabId);
  const res = await withTimeout(
    chrome.tabs.sendMessage(tabId, message),
    timeoutMs,
    `The CRM page never answered ${message.type}`
  );
  if (!res) throw new CrmError('Empty response from the CRM page', { stage: message.type });
  if (!res.ok) throw new CrmError(res.error ?? 'CRM step failed', { stage: res.stage ?? message.type, detail: res.detail });
  return res;
}

async function assertReachable(config) {
  if (!(await hasCrmPermission(config.origin))) {
    throw new CrmError(
      `No permission to access ${config.origin}. Open Options and click "Grant CRM access".`,
      { stage: 'permission' }
    );
  }
}

/**
 * Step 1: look the patient up by whichever identifier the letter carried
 * (patient id, or the national id / ת.ז when that is all there is).
 * @returns {Promise<{found:boolean, url?:string, matchedText?:string}>}
 */
export async function findPatient(identifier, config) {
  await assertReachable(config);
  const tab = await findOrCreateTab(config.origin);
  const url = config.searchUrl.replace('{{query}}', encodeURIComponent(identifier));
  await navigate(tab.id, url);
  const res = await send(tab.id, { type: MSG.SEARCH, identifier, config });
  return { found: res.found, url, matchedText: res.matchedText ?? null, tabId: tab.id };
}

/**
 * Step 2: create the patient by filling the CRM's own form.
 * With `dryRun` (or config.autoSubmit === false) the form is filled and left
 * on screen for a human to check and submit.
 */
export async function createPatient(record, config, { dryRun = false } = {}) {
  await assertReachable(config);
  const tab = await findOrCreateTab(config.origin);
  await navigate(tab.id, config.newPatientUrl);
  const submit = config.autoSubmit && !dryRun;
  const res = await send(
    tab.id,
    { type: MSG.CREATE, record, config, submit },
    60000
  );
  return {
    submitted: Boolean(res.submitted),
    filled: res.filled ?? [],
    unmapped: res.unmapped ?? [],
    tabId: tab.id,
    resultUrl: res.url ?? null
  };
}

/** Used by the options page to validate selectors against the live CRM. */
export async function pingCrm(config) {
  await assertReachable(config);
  const tab = await findOrCreateTab(config.origin);
  return send(tab.id, { type: MSG.PING, config }, 15000);
}
