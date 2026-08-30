/**
 * The pipeline: Gmail message -> parsed record -> CRM lookup -> CRM create.
 *
 * Every transition is written to the job store before and after it happens, so
 * the status page can always say which step a message died on and why.
 */
import { getSettings, buildSenderClause, senderAllowed } from '../common/settings.js';
import { STATUS, TERMINAL, upsertJob, getJob, setStatus, addStep } from '../common/jobs.js';
import { parseApprovalEmail } from '../parser/parse.js';
import * as gmail from './gmail.js';
import * as crm from './crm.js';

let running = false;

export function isRunning() {
  return running;
}

/** Build the Gmail query. Without an enabled sender we refuse to run at all. */
export async function buildQuery(settings) {
  const clause = buildSenderClause(settings.gmail.senders);
  if (!clause) {
    throw new Error('No senders are enabled. Add at least one sender in Options — the extension will never scan your whole mailbox.');
  }
  const parts = [clause, settings.gmail.query?.trim()].filter(Boolean);
  if (settings.gmail.processedLabel) parts.push(`-label:"${settings.gmail.processedLabel}"`);
  return parts.join(' ');
}

/** One full sweep: discover new approval emails and push them through. */
export async function runOnce({ interactive = false } = {}) {
  if (running) return { skipped: true, reason: 'A run is already in progress' };
  running = true;
  const summary = { scanned: 0, created: 0, exists: 0, needsReview: 0, failed: 0, errors: [] };

  try {
    const settings = await getSettings();
    const query = await buildQuery(settings);

    if (interactive) await gmail.getToken({ interactive: true });

    const refs = await gmail.listMessages(query, settings.gmail.maxPerRun);
    for (const ref of refs) {
      const existing = await getJob(ref.id);
      if (existing && TERMINAL.has(existing.status)) continue;
      summary.scanned++;
      const outcome = await processMessage(ref.id, settings);
      tally(summary, outcome);
    }
  } catch (err) {
    summary.errors.push(err?.message ?? String(err));
    await notify('Approval sync failed', err?.message ?? String(err), true);
  } finally {
    running = false;
    await chrome.storage.local.set({ lastRun: { at: Date.now(), summary } });
  }
  return summary;
}

function tally(summary, status) {
  if (status === STATUS.CREATED) summary.created++;
  else if (status === STATUS.EXISTS) summary.exists++;
  else if (status === STATUS.NEEDS_REVIEW) summary.needsReview++;
  else if (status === STATUS.PARSE_FAILED || status === STATUS.FAILED) summary.failed++;
}

/**
 * Process a single Gmail message. Safe to call again for a retry: it re-reads
 * the message and re-runs every step from the top.
 */
export async function processMessage(messageId, settingsArg) {
  const settings = settingsArg ?? (await getSettings());
  let email;

  try {
    const message = await gmail.getMessage(messageId);
    email = gmail.toEmail(message);
    await upsertJob(messageId, {
      from: email.from,
      subject: email.subject,
      receivedAt: email.receivedAt,
      threadId: email.threadId,
      attempts: ((await getJob(messageId))?.attempts ?? 0) + 1
    });
  } catch (err) {
    await setStatus(messageId, STATUS.FAILED, { stage: 'gmail', error: err.message });
    await notifyFailure(settings, 'Could not read the email', err.message);
    return STATUS.FAILED;
  }

  // Re-check the sender on the fetched message: the Gmail query is a filter,
  // not a guarantee, and this decides whether we touch patient data at all.
  if (!senderAllowed(email.from, settings.gmail.senders)) {
    await setStatus(messageId, STATUS.SKIPPED, { reason: `Sender not allowed: ${email.from}` });
    return STATUS.SKIPPED;
  }

  await setStatus(messageId, STATUS.PARSING);
  const parsed = parseApprovalEmail(email, settings.parser);
  await upsertJob(messageId, {
    patient: parsed.record,
    parseWarnings: parsed.warnings,
    snippet: parsed.snippet
  });

  if (!parsed.ok) {
    const error = `Missing required field(s): ${parsed.missing.join(', ')}`;
    await setStatus(messageId, STATUS.PARSE_FAILED, { error, missing: parsed.missing, warnings: parsed.warnings });
    await notifyFailure(settings, `Could not parse "${email.subject}"`, error);
    return STATUS.PARSE_FAILED;
  }

  const patientId = parsed.record.patientId;

  try {
    await setStatus(messageId, STATUS.SEARCHING, { patientId });
    const found = await crm.findPatient(patientId, settings.crm);

    if (found.found) {
      await setStatus(messageId, STATUS.EXISTS, { patientId, matchedText: found.matchedText, url: found.url });
      await markProcessed(messageId, settings);
      return STATUS.EXISTS;
    }

    await setStatus(messageId, STATUS.CREATING, { patientId });
    const created = await crm.createPatient(parsed.record, settings.crm, { dryRun: settings.dryRun });

    if (created.submitted) {
      await setStatus(messageId, STATUS.CREATED, { patientId, filled: created.filled, unmapped: created.unmapped });
      await markProcessed(messageId, settings);
      if (settings.notifications.onSuccess) {
        await notify('Patient created', `${parsed.record.fullName} (${patientId})`);
      }
      return STATUS.CREATED;
    }

    // Dry run or autoSubmit off: the form is filled and waiting for a human.
    await setStatus(messageId, STATUS.NEEDS_REVIEW, {
      patientId,
      filled: created.filled,
      unmapped: created.unmapped,
      reason: settings.dryRun ? 'Dry run: form filled, not submitted' : 'autoSubmit is off: form filled, not submitted'
    });
    await notify('Patient form ready for review', `${parsed.record.fullName} (${patientId}) — check the CRM tab and submit.`);
    return STATUS.NEEDS_REVIEW;
  } catch (err) {
    await setStatus(messageId, STATUS.FAILED, {
      stage: err?.stage ?? 'crm',
      error: err?.message ?? String(err),
      detail: err?.detail ?? null
    });
    await notifyFailure(settings, `CRM step failed for ${patientId}`, err?.message ?? String(err));
    return STATUS.FAILED;
  }
}

/** Label the message so a later sweep never reprocesses it. */
async function markProcessed(messageId, settings) {
  const name = settings.gmail.processedLabel;
  if (!name) return;
  try {
    const labelId = await gmail.ensureLabel(name);
    await gmail.addLabel(messageId, labelId);
    await addStep(messageId, 'labelled', { label: name });
  } catch (err) {
    // Non-fatal: the job store also guards against reprocessing.
    await addStep(messageId, 'label_failed', { error: err.message });
  }
}

async function notifyFailure(settings, title, message) {
  if (settings?.notifications?.onFailure === false) return;
  await notify(title, message, true);
}

async function notify(title, message, isError = false) {
  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: isError ? `⚠ ${title}` : title,
      message: String(message).slice(0, 300)
    });
  } catch {
    // Notifications are best-effort; the status page is the source of truth.
  }
}
