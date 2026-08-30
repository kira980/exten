/**
 * Per-email job store. One job = one Gmail message travelling through the
 * pipeline. The status page renders straight off this.
 */

export const STATUS = {
  PENDING: 'pending',           // discovered, not started
  PARSING: 'parsing',
  PARSE_FAILED: 'parse_failed', // could not extract required fields
  SEARCHING: 'searching',       // looking the patient up in the CRM
  EXISTS: 'exists',             // found by patient id -> nothing created
  CREATING: 'creating',         // filling the form
  NEEDS_REVIEW: 'needs_review', // form filled, waiting for a human to submit
  CREATED: 'created',
  FAILED: 'failed',             // CRM step blew up
  NOT_APPROVED: 'not_approved',  // the letter denies the treatment
  SKIPPED: 'skipped'            // sender not allowed / manually skipped
};

export const TERMINAL = new Set([
  STATUS.EXISTS, STATUS.CREATED, STATUS.SKIPPED, STATUS.NOT_APPROVED
]);

const KEY = 'jobs';
const MAX_JOBS = 500;

/** @returns {Promise<Record<string, any>>} keyed by Gmail message id */
export async function allJobs() {
  const { [KEY]: jobs } = await chrome.storage.local.get(KEY);
  return jobs ?? {};
}

export async function getJob(id) {
  return (await allJobs())[id] ?? null;
}

export async function listJobs() {
  return Object.values(await allJobs())
    .sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0));
}

export async function upsertJob(id, patch) {
  const jobs = await allJobs();
  const now = Date.now();
  const prev = jobs[id] ?? {
    id,
    createdAt: now,
    steps: [],
    attempts: 0
  };
  const next = { ...prev, ...patch, id, updatedAt: now };
  jobs[id] = next;
  await chrome.storage.local.set({ [KEY]: prune(jobs) });
  return next;
}

/**
 * Append a timeline entry. This is what makes a failure legible after the
 * fact: every job carries the ordered list of what was tried and what broke.
 */
export async function addStep(id, step, detail = {}) {
  const job = (await getJob(id)) ?? (await upsertJob(id, {}));
  const steps = [...(job.steps ?? []), { at: Date.now(), step, ...detail }];
  return upsertJob(id, { steps });
}

export async function setStatus(id, status, detail = {}) {
  await addStep(id, status, detail);
  return upsertJob(id, { status, error: detail.error ?? null });
}

export async function clearJobs({ keepUnfinished = true } = {}) {
  if (!keepUnfinished) {
    await chrome.storage.local.set({ [KEY]: {} });
    return;
  }
  const jobs = await allJobs();
  const kept = Object.fromEntries(
    Object.entries(jobs).filter(([, j]) => !TERMINAL.has(j.status))
  );
  await chrome.storage.local.set({ [KEY]: kept });
}

function prune(jobs) {
  const entries = Object.entries(jobs);
  if (entries.length <= MAX_JOBS) return jobs;
  entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
  return Object.fromEntries(entries.slice(0, MAX_JOBS));
}
