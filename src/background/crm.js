/**
 * Drives the CRM through a real browser tab, because the CRM has no API.
 *
 * The background worker owns navigation and sequencing; the content script
 * (src/content/crm-content.js) owns everything that touches the page. They
 * talk over the small message protocol below so either side can be swapped
 * (a different CRM = a different selector config, not different code).
 */

import { matchPatientRow, buildSearchUrl, buildSearchAttempts } from '../crm/match.js';
import { classifySubmitResult } from '../crm/submit.js';

export const MSG = {
  PING: 'CRM_PING',
  SEARCH: 'CRM_SEARCH',
  CREATE: 'CRM_CREATE',
  FETCH: 'CRM_FETCH',
  SUBMIT: 'CRM_SUBMIT',
  VERIFY: 'CRM_VERIFY'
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
  return config.search?.mode === 'dom'
    ? findPatientViaDom(identifier, config)
    : findPatientViaApi(identifier, config);
}

/**
 * Preferred path: hit the CRM's own search endpoint from inside its tab.
 * No navigation, no selectors, and an empty array is an unambiguous
 * "this patient does not exist".
 */
async function findPatientViaApi(identifier, config) {
  const api = config.search?.api ?? {};
  if (!api.url) {
    throw new CrmError('No search endpoint configured. Set it in Options, or switch the search mode to "dom".', { stage: 'config' });
  }

  const tab = await findOrCreateTab(config.origin);
  const attempts = buildSearchAttempts(identifier, api);
  const tried = [];

  // Every lookup must come back empty before we conclude the patient is
  // missing: a wrong `searchBy`, or an id printed with punctuation the CRM
  // does not store, would otherwise create a duplicate patient.
  for (const attempt of attempts) {
    const res = await send(tab.id, { type: MSG.FETCH, url: attempt.url }, 20000);
    const match = matchPatientRow(res.rows, identifier, api);
    tried.push({
      searchBy: attempt.searchBy,
      term: attempt.term,
      rows: Array.isArray(res.rows) ? res.rows.length : 0
    });

    if (match.ambiguous) {
      throw new CrmError(match.reason, { stage: 'search', detail: { url: attempt.url, candidates: match.candidates } });
    }
    if (match.found) {
      return {
        found: true,
        patientId: match.patientId,
        matchedText: match.row?.[api.labelField ?? 'value'] ?? null,
        matchedVariant: match.matchedVariant ?? null,
        warning: match.warning ?? null,
        reason: match.reason,
        candidates: match.candidates,
        attempts: tried,
        url: attempt.url,
        tabId: tab.id
      };
    }
  }

  return {
    found: false,
    patientId: null,
    matchedText: null,
    warning: null,
    reason: `Not found after ${tried.length} lookup(s): ${tried.map((t) => `${t.searchBy ?? 'default'}=${t.term} (${t.rows} row(s))`).join(', ')}.`,
    candidates: 0,
    attempts: tried,
    url: attempts.at(-1)?.url ?? null,
    tabId: tab.id
  };
}

/** Fallback for CRMs with no JSON endpoint: read the results page. */
async function findPatientViaDom(identifier, config) {
  const tab = await findOrCreateTab(config.origin);
  const url = buildSearchUrl(config.searchUrl, identifier);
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

  const filledRes = await send(tab.id, { type: MSG.CREATE, record, config }, 60000);
  const base = {
    filled: filledRes.filled ?? [],
    unmapped: filledRes.unmapped ?? [],
    truncated: filledRes.truncated ?? [],
    tabId: tab.id,
    resultUrl: filledRes.url ?? null
  };

  if (dryRun || !config.autoSubmit) {
    return { ...base, submitted: false };
  }
  if (!config.form?.submitSelector) {
    return {
      ...base,
      submitted: false,
      needsHuman: 'No submit selector is configured, so the form was filled but not saved.'
    };
  }

  // Clicking Save navigates, which tears down the content script — so click,
  // let the page settle, then re-inject and ask what it landed on.
  await send(tab.id, { type: MSG.SUBMIT, config }, 15000);
  await settleTab(tab.id);
  const page = await send(tab.id, { type: MSG.VERIFY, config }, 15000);
  const verdict = classifySubmitResult(page, config);

  if (verdict.status === 'rejected') {
    throw new CrmError(verdict.reason, {
      stage: 'submit',
      detail: { errors: verdict.errors, url: page.url, filled: base.filled }
    });
  }
  return {
    ...base,
    submitted: verdict.status === 'saved',
    resultUrl: page.url ?? base.resultUrl,
    needsHuman: verdict.status === 'unconfirmed' ? verdict.reason : null,
    reason: verdict.reason
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Give a click time to start navigating, then wait for the load to finish. */
async function settleTab(tabId, { settleMs = 1500, timeoutMs = 25000 } = {}) {
  await delay(settleMs);
  const tab = await chrome.tabs.get(tabId);
  if (tab.status !== 'complete') await waitForLoad(tabId, timeoutMs);
  await delay(300); // let client-side validation paint its messages
}

/** Used by the options page to validate selectors against the live CRM. */
export async function pingCrm(config) {
  await assertReachable(config);
  const tab = await findOrCreateTab(config.origin);
  return send(tab.id, { type: MSG.PING, config }, 15000);
}
