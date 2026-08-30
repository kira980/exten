import { call, el } from './api.js';

const $ = (id) => document.getElementById(id);
const SEARCH_KEYS = ['inputSelector', 'submitSelector', 'resultRowSelector', 'resultIdSelector', 'noResultsSelector'];
const FORM_KEYS = [
  'patientId', 'firstName', 'lastName', 'fullName', 'nationalId', 'dateOfBirth',
  'gender', 'phone', 'email', 'insurer', 'policyNumber', 'approvalNumber',
  'treatment', 'treatmentCode', 'sessionsApproved', 'approvalDate', 'validUntil',
  'physician', 'letterDate', 'notes',
  'submitSelector', 'successSelector', 'errorSelector', 'formUrlPattern'
];

let settings;

function banner(text, isError = false) {
  $('banner').textContent = text;
  $('banner').className = isError ? 'status-banner error' : 'status-banner';
}

function show(data) {
  $('output').hidden = false;
  $('output').textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
}

function senderRow(rule = { pattern: '', enabled: true, note: '' }) {
  const enabled = el('input', { type: 'checkbox', checked: rule.enabled });
  const pattern = el('input', { type: 'text', value: rule.pattern, placeholder: 'approvals@insurer.com or *@insurer.com' });
  const note = el('input', { type: 'text', value: rule.note ?? '', placeholder: 'note (optional)' });
  const remove = el('button', { title: 'Remove' }, '×');
  const row = el('div', { className: 'sender' }, enabled, pattern, note, remove);
  remove.addEventListener('click', () => row.remove());
  row._read = () => ({ pattern: pattern.value.trim(), enabled: enabled.checked, note: note.value.trim() });
  return row;
}

function selectorRows(container, keys, values) {
  container.replaceChildren(
    ...keys.map((key) => {
      const input = el('input', { type: 'text', value: values[key] ?? '', id: `sel_${container.id}_${key}` });
      return el('label', { className: 'row' }, el('span', {}, key), input);
    })
  );
  container._read = () =>
    Object.fromEntries(keys.map((key) => [key, document.getElementById(`sel_${container.id}_${key}`).value.trim()]));
}

async function load() {
  settings = await call('GET_SETTINGS');

  $('dryRun').checked = settings.dryRun;
  $('autoSubmit').checked = settings.crm.autoSubmit;
  $('notifyFailure').checked = settings.notifications.onFailure;
  $('notifySuccess').checked = settings.notifications.onSuccess;

  $('query').value = settings.gmail.query;
  $('processedLabel').value = settings.gmail.processedLabel;
  $('pollMinutes').value = settings.gmail.pollMinutes;
  $('maxPerRun').value = settings.gmail.maxPerRun;
  $('senders').replaceChildren(...settings.gmail.senders.map(senderRow));

  $('lookupFields').value = (settings.crm.lookupFields ?? []).join(', ');
  $('skipUnapproved').checked = settings.skipUnapproved;
  $('origin').value = settings.crm.origin;
  $('searchUrl').value = settings.crm.searchUrl;
  $('newPatientUrl').value = settings.crm.newPatientUrl;
  const api = settings.crm.search.api ?? {};
  $('searchMode').value = settings.crm.search.mode ?? 'api';
  $('apiUrl').value = api.url ?? '';
  $('apiLabelField').value = api.labelField ?? 'value';
  $('apiIdField').value = api.idField ?? 'PatientId';
  $('apiTypeField').value = api.typeField ?? 'Type';
  $('apiTypeValue').value = api.typeValue ?? 'Patient';
  selectorRows($('searchSelectors'), SEARCH_KEYS, settings.crm.search);
  selectorRows($('formSelectors'), FORM_KEYS, settings.crm.form);

  $('requiredFields').value = settings.parser.requiredFields.join(', ');
  $('dateFormat').value = settings.parser.dateFormat;
  $('labelOverrides').value = JSON.stringify(settings.parser.labelOverrides ?? {}, null, 2);

  const { granted } = await call('CHECK_CRM_PERMISSION');
  banner(granted
    ? 'Settings loaded. CRM access granted.'
    : 'Settings loaded. CRM access NOT granted yet — click "Grant CRM access" below.');
}

function collect() {
  let labelOverrides;
  try {
    labelOverrides = JSON.parse($('labelOverrides').value || '{}');
  } catch (err) {
    throw new Error(`Extra label aliases is not valid JSON: ${err.message}`);
  }

  return {
    dryRun: $('dryRun').checked,
    skipUnapproved: $('skipUnapproved').checked,
    notifications: { onFailure: $('notifyFailure').checked, onSuccess: $('notifySuccess').checked },
    gmail: {
      query: $('query').value.trim(),
      processedLabel: $('processedLabel').value.trim(),
      pollMinutes: Number($('pollMinutes').value) || 0,
      maxPerRun: Math.max(1, Number($('maxPerRun').value) || 10),
      senders: [...$('senders').children].map((r) => r._read()).filter((s) => s.pattern)
    },
    crm: {
      origin: $('origin').value.trim().replace(/\/$/, ''),
      searchUrl: $('searchUrl').value.trim(),
      newPatientUrl: $('newPatientUrl').value.trim(),
      autoSubmit: $('autoSubmit').checked,
      lookupFields: $('lookupFields').value.split(',').map((s) => s.trim()).filter(Boolean),
      search: {
        ...$('searchSelectors')._read(),
        mode: $('searchMode').value,
        api: {
          url: $('apiUrl').value.trim(),
          labelField: $('apiLabelField').value.trim() || 'value',
          idField: $('apiIdField').value.trim() || 'PatientId',
          typeField: $('apiTypeField').value.trim(),
          typeValue: $('apiTypeValue').value.trim()
        }
      },
      form: $('formSelectors')._read()
    },
    parser: {
      requiredFields: $('requiredFields').value.split(',').map((s) => s.trim()).filter(Boolean),
      dateFormat: $('dateFormat').value,
      labelOverrides
    }
  };
}

$('addSender').addEventListener('click', () => $('senders').append(senderRow()));

$('save').addEventListener('click', async () => {
  try {
    settings = await call('SAVE_SETTINGS', { patch: collect() });
    banner('Saved.');
  } catch (err) {
    banner(err.message, true);
  }
});

$('reset').addEventListener('click', async () => {
  if (!confirm('Reset every setting to the defaults?')) return;
  await call('RESET_SETTINGS');
  await load();
  banner('Reset to defaults.');
});

// chrome.permissions.request needs a user gesture, so it lives here, not in
// the service worker.
$('grant').addEventListener('click', async () => {
  const origin = $('origin').value.trim().replace(/\/$/, '');
  if (!/^https?:\/\//.test(origin)) return banner('Enter the CRM origin first, e.g. https://crm.example.com', true);
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  banner(granted ? `Access to ${origin} granted.` : 'Permission was declined.', !granted);
});

$('testSearch').addEventListener('click', async () => {
  banner('Searching the CRM…');
  try {
    const res = await call('TEST_SEARCH', { term: $('searchTerm').value });
    banner(res.found
      ? `Found. CRM patient id ${res.patientId ?? '(none returned)'} — matched "${res.matchedText}".`
      : `Not found — this patient would be created. ${res.reason ?? ''}`);
    show(res);
  } catch (err) {
    banner(`Search test failed: ${err.message}`, true);
  }
});

$('testGmail').addEventListener('click', async () => {
  banner('Asking Gmail…');
  try {
    const res = await call('TEST_GMAIL');
    banner(`Gmail query matched ${res.matched} message(s).`);
    show(res);
  } catch (err) {
    banner(`Gmail test failed: ${err.message}`, true);
  }
});

$('testCrm').addEventListener('click', async () => {
  banner('Checking selectors against the CRM tab…');
  try {
    const res = await call('TEST_CRM');
    const missing = [
      ...Object.entries(res.data?.form ?? res.form ?? {}),
      ...Object.entries(res.data?.search ?? res.search ?? {})
    ].filter(([, v]) => v && !v.present).map(([k]) => k);
    banner(missing.length
      ? `These selectors matched nothing on ${res.url}: ${missing.join(', ')}`
      : `Every configured selector resolved on ${res.url}.`, missing.length > 0);
    show(res);
  } catch (err) {
    banner(`CRM test failed: ${err.message}`, true);
  }
});

load().catch((err) => banner(err.message, true));
