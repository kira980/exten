import { call, el } from './api.js';

const $ = (id) => document.getElementById(id);

/** The letter from docs — enough to exercise every parser branch. */
const SAMPLE = [
  'שרותי בריאות כללית',
  'חסוי אישי',
  'מערכת אישורים כללית',
  'הודפס בתאריך: 28/08/2026',
  '',
  'לכבוד: אלבטוף רמת הייב התפתחות הילד',
  '',
  'שלום רב,',
  '',
  'ללקוח:',
  'שם:  אבי כהן\t.ת.ז:  229007349',
  '',
  'אושרה הפעולה:',
  'שם שירות:\tקוד שירות כללית:\tקוד משרה"ב:\tקוד שירות ספק מאושר :',
  'ריפוי בדיבור פרטני -התפתחות הילד\t50010\tL9512\t-',
  'כמות מאושרת:',
  '9'
].join('\n');

function banner(text, kind = '') {
  $('banner').textContent = text;
  $('banner').className = kind === 'error' ? 'status-banner error' : 'status-banner';
}

function section(title, body) {
  return el('fieldset', {}, el('legend', {}, title), body);
}

function fieldTable(record) {
  const rows = Object.entries(record)
    .filter(([key]) => key !== 'services')
    .map(([key, value]) => el('tr', {},
      el('th', { style: 'width:180px' }, key),
      el('td', { className: value === null ? 'muted' : '' }, value === null ? '—' : String(value))));
  return el('table', {}, ...rows);
}

function render(out) {
  const parts = [];
  const p = out.parsed;

  parts.push(section('Verdict',
    el('p', {},
      el('span', { className: `badge ${p.approved ? 'created' : 'not_approved'}` },
        p.approvalStatus),
      p.approvalEvidence ? ` — matched on "${p.approvalEvidence}"` : ' — no approval wording found')));

  parts.push(section('Parsed fields', fieldTable(p.record)));

  if (p.record.services?.length > 1) {
    parts.push(section('All services', el('pre', {}, JSON.stringify(p.record.services, null, 2))));
  }

  if (p.warnings?.length) {
    parts.push(section('Warnings',
      el('ul', {}, ...p.warnings.map((w) => el('li', {}, w)))));
  }
  if (!p.ok) {
    parts.push(section('Blocked',
      el('p', { className: 'error' }, `Missing required field(s): ${p.missing.join(', ')}`)));
  }

  if (out.stoppedBecause) {
    parts.push(section('Pipeline would stop here', el('p', {}, out.stoppedBecause)));
  }

  if (out.search) {
    parts.push(section('CRM lookup',
      el('div', {},
        el('p', {}, `Searched by ${out.lookupField} = ${out.identifier}`),
        el('p', {},
          out.search.found
            ? `Found — CRM patient id ${out.search.patientId ?? '(none returned)'}: "${out.search.matchedText}"`
            : 'Not found, so this patient would be created.'),
        out.search.warning ? el('p', { className: 'error' }, out.search.warning) : null,
        el('pre', {}, (out.search.attempts ?? [])
          .map((a) => `${a.searchBy ?? 'default'}=${a.term} → ${a.rows} row(s)`)
          .join('\n') || 'no attempts recorded'))));
  }

  if (out.fill) {
    parts.push(section('Form fill (never saved)',
      el('div', {},
        el('p', {}, `Filled ${out.fill.filled.length} field(s). The CRM tab is left on the form — check it, then close the tab.`),
        el('table', {}, ...out.fill.filled.map((f) =>
          el('tr', {}, el('th', { style: 'width:180px' }, f.field), el('td', {}, f.selector), el('td', {}, f.value)))),
        out.fill.truncated?.length
          ? el('p', { className: 'error' },
              'Clipped to the field limit: ' + out.fill.truncated.map((t) => `${t.field} → ${t.max} chars`).join(', '))
          : null,
        out.fill.unmapped?.length
          ? el('div', {},
              el('p', { className: 'error' }, 'Not filled:'),
              el('ul', {}, ...out.fill.unmapped.map((u) => el('li', {}, `${u.field} (${u.selector}) — ${u.reason}`))))
          : null,
        out.fill.needsHuman ? el('p', { className: 'muted' }, out.fill.needsHuman) : null)));
  }

  $('results').replaceChildren(...parts);
}

function run(mode, label) {
  return async () => {
    banner(`${label}…`);
    $('results').replaceChildren();
    try {
      const out = await call('TRY_TEXT', {
        mode,
        text: $('text').value,
        subject: $('subject').value,
        from: $('from').value
      });
      render(out);
      banner(out.stoppedBecause ?? `${label} finished.`);
    } catch (err) {
      banner(err.message, 'error');
    }
  };
}

$('parse').addEventListener('click', run('parse', 'Parsing'));
$('search').addEventListener('click', run('search', 'Parsing and looking up'));
$('fill').addEventListener('click', run('fill', 'Parsing, looking up and filling'));

$('sample').addEventListener('click', () => {
  $('text').value = SAMPLE;
  $('subject').value = 'מערכת אישורים כללית';
  $('from').value = 'approvals@clalit.example.org';
  banner('Sample letter loaded. The ת.ז is 229007349.');
});
$('clear').addEventListener('click', () => {
  $('text').value = '';
  $('results').replaceChildren();
  banner('Ready.');
});
