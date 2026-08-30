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
  const summary = { scanned: 0, created: 0, exists: 0, needsReview: 0, notApproved: 0, failed: 0, errors: [] };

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

/** "Name (id) — 9 × treatment" for notifications. */
function sessionLine(record, identifier) {
  const sessions = record.sessionsApproved ? `${record.sessionsApproved} × ` : '';
  const what = record.treatment ? ` — ${sessions}${record.treatment}` : '';
  return `${record.fullName ?? 'Unknown'} (${identifier})${what}`;
}

function tally(summary, status) {
  if (status === STATUS.CREATED) summary.created++;
  else if (status === STATUS.EXISTS) summary.exists++;
  else if (status === STATUS.NEEDS_REVIEW) summary.needsReview++;
  else if (status === STATUS.NOT_APPROVED) summary.notApproved++;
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
    approved: parsed.approved,
    approvalStatus: parsed.approvalStatus,
    approvalEvidence: parsed.approvalEvidence,
    parseWarnings: parsed.warnings,
    snippet: parsed.snippet
  });

  if (!parsed.ok) {
    const error = `Missing required field(s): ${parsed.missing.join(', ')}`;
    await setStatus(messageId, STATUS.PARSE_FAILED, { error, missing: parsed.missing, warnings: parsed.warnings });
    await notifyFailure(settings, `Could not parse "${email.subject}"`, error);
    return STATUS.PARSE_FAILED;
  }

  // A denied — or ambiguously worded — letter must never create a patient.
  if (settings.skipUnapproved && !parsed.approved) {
    await setStatus(messageId, STATUS.NOT_APPROVED, {
      approvalStatus: parsed.approvalStatus,
      evidence: parsed.approvalEvidence,
      reason: parsed.approvalStatus === 'denied'
        ? 'The letter denies the treatment.'
        : 'No approval wording was found, so nothing was created. Review it by hand.'
    });
    await markProcessed(messageId, settings);
    return STATUS.NOT_APPROVED;
  }

  // The identifier is whichever lookup field the letter actually carried:
  // a patient id, or the national id / ת.ז when that is all there is.
  const lookupFields = settings.crm.lookupFields?.length
    ? settings.crm.lookupFields
    : ['patientId'];
  const lookupField = lookupFields.find((f) => parsed.record[f]);
  if (!lookupField) {
    const error = `No patient identifier in the email — looked for ${lookupFields.join(', ')}.`;
    await setStatus(messageId, STATUS.PARSE_FAILED, { error, missing: lookupFields, warnings: parsed.warnings });
    await notifyFailure(settings, `No patient id in "${email.subject}"`, error);
    return STATUS.PARSE_FAILED;
  }
  const identifier = parsed.record[lookupField];

  try {
    await setStatus(messageId, STATUS.SEARCHING, { lookupField, identifier });
    const found = await crm.findPatient(identifier, settings.crm);

    if (found.found) {
      // The CRM's own id — what a future "add this approval to the existing
      // patient" step will need to address the record.
      await upsertJob(messageId, {
        crmPatientId: found.patientId ?? null,
        crmWarning: found.warning ?? null
      });
      await setStatus(messageId, STATUS.EXISTS, {
        lookupField,
        identifier,
        crmPatientId: found.patientId ?? null,
        matchedText: found.matchedText,
        matchedVariant: found.matchedVariant ?? null,
        warning: found.warning ?? null,
        attempts: found.attempts ?? null,
        reason: found.reason ?? null,
        url: found.url
      });
      if (found.warning) await notify('Check this patient match', found.warning);
      await markProcessed(messageId, settings);
      return STATUS.EXISTS;
    }

    await setStatus(messageId, STATUS.CREATING, {
      lookupField,
      identifier,
      attempts: found.attempts ?? null,
      reason: found.reason ?? 'Not found in the CRM.'
    });
    const created = await crm.createPatient(parsed.record, settings.crm, { dryRun: settings.dryRun });

    if (created.submitted) {
      await setStatus(messageId, STATUS.CREATED, {
        identifier,
        filled: created.filled,
        unmapped: created.unmapped,
        truncated: created.truncated,
        reason: created.reason ?? null,
        url: created.resultUrl ?? null
      });
      await markProcessed(messageId, settings);
      if (settings.notifications.onSuccess) {
        await notify('Patient created', sessionLine(parsed.record, identifier));
      }
      return STATUS.CREATED;
    }

    // Not submitted: a dry run, autoSubmit off, or a save the CRM would not
    // confirm. Never reported as created — see src/crm/submit.js.
    await setStatus(messageId, STATUS.NEEDS_REVIEW, {
      identifier,
      filled: created.filled,
      unmapped: created.unmapped,
      truncated: created.truncated,
      resultUrl: created.resultUrl ?? null,
      reason: created.needsHuman
        ?? (settings.dryRun ? 'Dry run: form filled, not submitted' : 'autoSubmit is off: form filled, not submitted')
    });
    if (created.truncated?.length) {
      await addStep(messageId, 'truncated', {
        fields: created.truncated.map((t) => `${t.field} clipped to ${t.max} chars`)
      });
    }
    await notify('Patient form ready for review', `${sessionLine(parsed.record, identifier)} — check the CRM tab and submit.`);
    return STATUS.NEEDS_REVIEW;
  } catch (err) {
    await setStatus(messageId, STATUS.FAILED, {
      stage: err?.stage ?? 'crm',
      error: err?.message ?? String(err),
      detail: err?.detail ?? null
    });
    await notifyFailure(settings, `CRM step failed for ${identifier}`, err?.message ?? String(err));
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
