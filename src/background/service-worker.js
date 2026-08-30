/**
 * MV3 service worker: schedules sweeps and answers the extension's UI pages.
 */
import { getSettings, saveSettings, DEFAULT_SETTINGS } from '../common/settings.js';
import { listJobs, getJob, clearJobs, setStatus, STATUS } from '../common/jobs.js';
import { runOnce, processMessage, isRunning, buildQuery } from './pipeline.js';
import * as crm from './crm.js';
import * as gmail from './gmail.js';
import { parseApprovalEmail } from '../parser/parse.js';

const ALARM = 'approval-sweep';

chrome.runtime.onInstalled.addListener(async () => {
  await saveSettings({}); // materialise defaults on first install
  await rescheduleAlarm();
});

chrome.runtime.onStartup.addListener(rescheduleAlarm);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) runOnce().catch(() => {});
});

export async function rescheduleAlarm() {
  const { gmail: g } = await getSettings();
  await chrome.alarms.clear(ALARM);
  if (g.pollMinutes > 0) {
    chrome.alarms.create(ALARM, { periodInMinutes: Math.max(1, g.pollMinutes) });
  }
}

/** Open the CRM tab so a NEEDS_REVIEW job can be finished by hand. */
async function focusJob(job) {
  const url = job?.steps?.findLast?.((s) => s.url)?.url;
  if (url) await chrome.tabs.create({ url });
  return { ok: true };
}

const handlers = {
  async GET_STATE() {
    const { lastRun } = await chrome.storage.local.get('lastRun');
    return {
      running: isRunning(),
      lastRun: lastRun ?? null,
      settings: await getSettings(),
      jobs: await listJobs()
    };
  },

  async RUN_NOW() {
    return runOnce({ interactive: true });
  },

  async RETRY_JOB({ id }) {
    return { status: await processMessage(id) };
  },

  async SKIP_JOB({ id }) {
    await setStatus(id, STATUS.SKIPPED, { reason: 'Skipped manually' });
    return { ok: true };
  },

  async OPEN_JOB({ id }) {
    return focusJob(await getJob(id));
  },

  async CLEAR_JOBS({ keepUnfinished = true }) {
    await clearJobs({ keepUnfinished });
    return { ok: true };
  },

  async GET_SETTINGS() {
    return getSettings();
  },

  async SAVE_SETTINGS({ patch }) {
    const next = await saveSettings(patch);
    await rescheduleAlarm();
    return next;
  },

  async RESET_SETTINGS() {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
    await rescheduleAlarm();
    return getSettings();
  },

  /** Options page: prove the Gmail side works before touching the CRM. */
  async TEST_GMAIL() {
    const settings = await getSettings();
    const query = await buildQuery(settings);
    await gmail.getToken({ interactive: true });
    const refs = await gmail.listMessages(query, 5);
    const preview = [];
    for (const ref of refs.slice(0, 3)) {
      const msg = await gmail.getMessage(ref.id);
      preview.push({ id: ref.id, from: gmail.header(msg, 'From'), subject: gmail.header(msg, 'Subject') });
    }
    return { query, matched: refs.length, preview };
  },

  /** Options page: prove every configured selector resolves on the live CRM. */
  async TEST_CRM() {
    const { crm: config } = await getSettings();
    return crm.pingCrm(config);
  },

  /** Options page: run a real patient lookup against the CRM, read-only. */
  async TEST_SEARCH({ term }) {
    const { crm: config } = await getSettings();
    if (!term?.trim()) throw new Error('Enter a patient id or ת.ז to search for.');
    return crm.findPatient(term.trim(), config);
  },

  /**
   * Trial run over pasted email text — no Gmail, no job record, and no save.
   *
   * `mode` walks the same pipeline the real sweep uses, one step at a time:
   *   'parse'  — text only, nothing outside the extension is touched
   *   'search' — adds the CRM lookup, which is read-only
   *   'fill'   — adds the form fill, forced to dry run so it CANNOT submit
   */
  async TRY_TEXT({ text, subject, from, mode = 'parse' }) {
    if (!text?.trim()) throw new Error('Paste the email text first.');
    const settings = await getSettings();
    const parsed = parseApprovalEmail({ text, subject, from }, settings.parser);
    const out = { mode, parsed };

    if (mode === 'parse') return out;

    if (!parsed.approved) {
      out.stoppedBecause = `The letter reads as "${parsed.approvalStatus}", so the pipeline would stop here and never touch the CRM.`;
      return out;
    }
    if (!parsed.ok) {
      out.stoppedBecause = `Missing required field(s): ${parsed.missing.join(', ')}. The pipeline would stop here.`;
      return out;
    }

    const lookupFields = settings.crm.lookupFields?.length ? settings.crm.lookupFields : ['patientId'];
    const lookupField = lookupFields.find((f) => parsed.record[f]);
    if (!lookupField) {
      out.stoppedBecause = `No patient identifier in this letter — looked for ${lookupFields.join(', ')}.`;
      return out;
    }
    out.lookupField = lookupField;
    out.identifier = parsed.record[lookupField];
    out.search = await crm.findPatient(out.identifier, settings.crm);

    if (mode === 'search') return out;

    if (out.search.found) {
      out.stoppedBecause = `The patient already exists (CRM id ${out.search.patientId ?? 'unknown'}), so nothing would be created.`;
      return out;
    }
    // dryRun is hard-coded, not read from settings: this path cannot save.
    out.fill = await crm.createPatient(parsed.record, settings.crm, { dryRun: true });
    return out;
  },

  async CHECK_CRM_PERMISSION() {
    const { crm: config } = await getSettings();
    return { granted: await crm.hasCrmPermission(config.origin) };
  }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) return false;
  handler(msg)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err?.message ?? String(err), stage: err?.stage ?? null }));
  return true; // async response
});
