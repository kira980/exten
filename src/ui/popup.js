import { call, fmtTime, el } from './api.js';

const $ = (id) => document.getElementById(id);

async function render() {
  const state = await call('GET_STATE');
  const jobs = state.jobs ?? [];
  const by = (s) => jobs.filter((j) => j.status === s).length;

  $('mode').textContent = state.settings.dryRun
    ? 'Dry run — forms are filled but never submitted.'
    : state.settings.crm.autoSubmit
      ? 'Live — approved patients are submitted automatically.'
      : 'Live — forms are filled and left for you to submit.';

  const last = state.lastRun;
  $('banner').textContent = state.running
    ? 'Sync running…'
    : last
      ? `Last sync ${fmtTime(last.at)} — scanned ${last.summary.scanned}, created ${last.summary.created}, `
        + `already there ${last.summary.exists}, awaiting review ${last.summary.needsReview}, `
        + `not approved ${last.summary.notApproved ?? 0}, failed ${last.summary.failed}`
        + (last.summary.errors?.length ? `\n${last.summary.errors.join('\n')}` : '')
      : 'No sync has run yet.';

  const rows = [
    ['Needs review', 'needs_review'],
    ['Failed to parse', 'parse_failed'],
    ['CRM failures', 'failed'],
    ['Not approved', 'not_approved'],
    ['Created', 'created'],
    ['Already in CRM', 'exists']
  ];
  $('counts').replaceChildren(
    ...rows.map(([label, status]) =>
      el('tr', {}, el('th', {}, label), el('td', {}, String(by(status))))
    )
  );

  $('run').disabled = state.running;
}

$('run').addEventListener('click', async () => {
  $('run').disabled = true;
  $('banner').textContent = 'Sync running…';
  try {
    await call('RUN_NOW');
  } catch (err) {
    $('banner').textContent = `Sync failed: ${err.message}`;
  }
  await render();
});

$('status').addEventListener('click', () =>
  chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/status.html') })
);
$('tryout').addEventListener('click', () =>
  chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/tryout.html') })
);
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

render().catch((err) => { $('banner').textContent = err.message; });
