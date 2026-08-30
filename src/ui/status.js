import { call, fmtTime, el } from './api.js';

const $ = (id) => document.getElementById(id);
const ATTENTION = new Set(['parse_failed', 'failed', 'needs_review', 'pending']);

async function render() {
  const state = await call('GET_STATE');
  const onlyProblems = $('onlyProblems').checked;
  const jobs = (state.jobs ?? []).filter((j) => !onlyProblems || ATTENTION.has(j.status));

  $('banner').textContent = state.lastRun
    ? `Last sync ${fmtTime(state.lastRun.at)} · ${jobs.length} row(s) shown`
    : 'No sync has run yet.';

  $('rows').replaceChildren(...jobs.flatMap((job) => [row(job), detailRow(job)]));
}

function row(job) {
  const patient = job.patient ?? {};
  return el(
    'tr', {},
    el('td', { className: 'muted' }, fmtTime(job.receivedAt)),
    el('td', {},
      el('div', {}, job.subject || '(no subject)'),
      el('div', { className: 'muted' }, job.from || '')),
    el('td', {},
      el('div', {}, patient.patientId ?? patient.nationalId ?? '—'),
      el('div', { className: 'muted' }, patient.fullName ?? ''),
      patient.sessionsApproved
        ? el('div', { className: 'muted' }, `${patient.sessionsApproved} × ${patient.treatment ?? 'sessions'}`)
        : null),
    el('td', {}, el('span', { className: `badge ${job.status}` }, job.status ?? 'pending')),
    el('td', {},
      action('Retry', () => call('RETRY_JOB', { id: job.id })),
      ' ',
      action('Open', () => call('OPEN_JOB', { id: job.id })),
      ' ',
      action('Skip', () => call('SKIP_JOB', { id: job.id })))
  );
}

function detailRow(job) {
  const details = el('details', {},
    el('summary', {}, 'Details'),
    job.error ? el('p', { className: 'error' }, job.error) : null,
    job.approvalStatus
      ? el('p', { className: 'muted' },
          `Approval: ${job.approvalStatus}`,
          job.approvalEvidence ? ` — matched on "${job.approvalEvidence}"` : '')
      : null,
    job.parseWarnings?.length
      ? el('p', { className: 'muted' }, `Warnings: ${job.parseWarnings.join(' · ')}`)
      : null,
    el('h2', {}, 'Parsed fields'),
    el('pre', {}, JSON.stringify(job.patient ?? {}, null, 2)),
    el('h2', {}, 'Timeline'),
    el('pre', {}, (job.steps ?? []).map(formatStep).join('\n') || 'no steps recorded'),
    job.snippet ? el('details', {}, el('summary', {}, 'Email text used'), el('pre', {}, job.snippet)) : null
  );
  return el('tr', {}, el('td', { colSpan: 5 }, details));
}

function formatStep(s) {
  const { at, step, ...rest } = s;
  const extra = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
  return `${new Date(at).toLocaleTimeString()}  ${step}${extra}`;
}

function action(label, fn) {
  const b = el('button', {}, label);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try { await fn(); } catch (err) { $('banner').textContent = err.message; }
    await render();
  });
  return b;
}

$('refresh').addEventListener('click', render);
$('onlyProblems').addEventListener('change', render);
$('run').addEventListener('click', async () => {
  $('banner').textContent = 'Sync running…';
  try { await call('RUN_NOW'); } catch (err) { $('banner').textContent = err.message; }
  await render();
});
$('clear').addEventListener('click', async () => {
  await call('CLEAR_JOBS', { keepUnfinished: true });
  await render();
});

render().catch((err) => { $('banner').textContent = err.message; });
setInterval(() => render().catch(() => {}), 10000);
