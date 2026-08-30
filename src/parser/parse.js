/**
 * Email text -> patient record.
 *
 * Pure module: no chrome APIs, no DOM. That is what lets tests/parse.test.mjs
 * run it under plain node against real sample emails.
 */
import {
  mergeRules, MULTILINE_FIELDS, DENIAL_PATTERNS, APPROVAL_PATTERNS, NEUTRAL_PHRASES
} from './rules.js';
import {
  cleanValue, normalizeDate, normalizePhone, normalizeGender,
  normalizeEmail, splitName, normalizeSessions, normalizeNationalId,
  isValidIsraeliId
} from './normalize.js';

const COLON = /[:：]/;
/** Cells printed as a placeholder rather than left blank. */
const EMPTY_VALUES = new Set(['-', '--', '---', 'n/a', 'na', 'none', 'ללא', 'אין', 'لا يوجد']);

/** Strip a plain-text body out of an HTML part. */
export function htmlToText(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/\n{3,}/g, '\n\n');
}

/** Cut quoted replies and signatures so we only parse the newest message. */
export function stripQuoted(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (/^\s*(On .+ wrote:|-{2,}\s*Original Message|_{5,}|From:\s)/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n');
}

function normLabel(s) {
  return cleanValue(s)
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[*_#•\-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Bidi reordering puts a stray dot in front of Hebrew labels (".ת.ז"),
    // and trailing dots are just punctuation. Internal dots are kept: the
    // label really is spelled "ת.ז".
    .replace(/^\.+|\.+$/g, '')
    .trim();
}

/** [field, alias] pairs, longest alias first so `patient id` beats `patient`. */
function aliasIndex(rules) {
  const pairs = [];
  for (const [field, aliases] of Object.entries(rules)) {
    for (const alias of aliases) pairs.push([field, normLabel(alias)]);
  }
  return pairs.sort((a, b) => b[1].length - a[1].length);
}

function matchLabel(labelText, index) {
  const l = normLabel(labelText);
  if (!l) return null;
  for (const [field, alias] of index) {
    if (l === alias) return { field, alias, exact: true };
  }
  // Tolerate decoration around the label: "** Patient ID **", "1. Patient ID".
  for (const [field, alias] of index) {
    if (l.endsWith(' ' + alias) || l.startsWith(alias + ' ')) {
      return { field, alias, exact: false };
    }
  }
  return null;
}

/**
 * One physical line can hold several pairs when the sender used a table or
 * padded columns: "Patient ID: 4471    DOB: 12/03/1990".
 */
function segments(line) {
  return line.split(/\t| {3,}| \| /).map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {{subject?:string, from?:string, text?:string, html?:string}} email
 * @param {{labelOverrides?:object, requiredFields?:string[], dateFormat?:string}} opts
 */
export function parseApprovalEmail(email, opts = {}) {
  const rules = mergeRules(opts.labelOverrides ?? {});
  const index = aliasIndex(rules);
  const dateHint = opts.dateFormat ?? 'auto';
  const required = opts.requiredFields ?? ['fullName'];

  const body = stripQuoted(email.text?.trim() ? email.text : htmlToText(email.html ?? ''));
  const lines = body.split(/\r?\n/);
  // The subject often carries the approval number; parse it as one more line.
  const searchLines = email.subject ? [email.subject, ...lines] : lines;

  /** @type {Record<string, {value:string, label:string, line:number, exact:boolean}>} */
  const hits = {};

  const take = (field, value, label, lineNo, exact) => {
    const v = cleanValue(value);
    if (!v || EMPTY_VALUES.has(v.toLowerCase())) return false;
    // First hit wins; a later exact match upgrades an earlier fuzzy one.
    if (hits[field] && !(exact && !hits[field].exact)) return false;
    hits[field] = { value: v, label, line: lineNo, exact };
    return true;
  };

  /** Value rows already consumed by an aligned table header. */
  const consumed = new Set();
  /** Every service row found under a table header, in order. */
  const services = [];

  for (let i = 0; i < searchLines.length; i++) {
    const raw = searchLines[i];
    if (!raw || !raw.trim() || consumed.has(i)) continue;

    // Aligned table: a row of bare label cells, with the values in the row
    // below lining up one-for-one.
    //   שם שירות: | קוד שירות כללית: | קוד משרה"ב:
    //   ריפוי בדיבור | 50010 | L9512
    const headerCells = segments(raw);
    if (headerCells.length >= 2 && headerCells.every(isLabelCell)) {
      const valueRows = collectValueRows(searchLines, i, headerCells.length);
      if (valueRows.length) {
        for (const { index: j, cells } of valueRows) {
          consumed.add(j);
          const row = {};
          const rowExact = {};
          headerCells.forEach((cell, k) => {
            const hit = matchLabel(cell.replace(/[:：]\s*$/, ''), index);
            if (!hit) return;
            const value = cleanValue(cells[k]);
            // "-" is a printed placeholder, and two columns can map to the
            // same field ("קוד שירות כללית" and "קוד שירות ספק מאושר"):
            // an empty or fuzzier cell must never clobber a real value.
            if (!value || EMPTY_VALUES.has(value.toLowerCase())) return;
            if (row[hit.field] && !(hit.exact && !rowExact[hit.field])) return;
            row[hit.field] = value;
            rowExact[hit.field] = hit.exact;
            if (j === valueRows[0].index) take(hit.field, cells[k], cell, j, hit.exact);
          });
          if (Object.keys(row).length) services.push(row);
        }
        continue;
      }
    }

    const segs = headerCells;
    for (let k = 0; k < segs.length; k++) {
      const seg = segs[k];
      let label;
      let value;

      if (COLON.test(seg)) {
        const idx = seg.search(COLON);
        label = seg.slice(0, idx);
        value = seg.slice(idx + 1);
      } else if (segs.length >= 2 && k === 0) {
        // "Patient No\tMRN-00312" — label and value in adjacent cells.
        label = seg;
        value = segs.slice(1).join(' ');
      } else {
        continue;
      }

      const hit = matchLabel(label, index);
      if (!hit) continue;
      if (!COLON.test(seg) && !hit.exact) continue; // too loose without a colon

      if (!cleanValue(value)) {
        // "שם:\tאבי כהן" — the value is the next cell on this same line.
        const neighbour = segs[k + 1];
        if (neighbour && !isLabelCell(neighbour)) {
          value = neighbour;
          k++; // consumed
        } else {
          // "Label:" alone -> the value lives on the following line(s).
          value = nextValueLines(searchLines, i, index, MULTILINE_FIELDS.has(hit.field));
        }
      } else if (MULTILINE_FIELDS.has(hit.field)) {
        value = [value, nextValueLines(searchLines, i, index, true)].join(' ');
      }
      take(hit.field, value, cleanValue(label), i, hit.exact);
    }

    // Table layout: a bare label line whose value sits on the next line.
    if (!COLON.test(raw)) {
      const hit = matchLabel(raw, index);
      if (hit && hit.exact) {
        take(hit.field, nextValueLines(searchLines, i, index, MULTILINE_FIELDS.has(hit.field)), cleanValue(raw), i, true);
      }
    }
  }

  return buildResult(hits, { body, required, dateHint, email, services });
}

/** A cell that is only a label: "שם שירות:", "Patient ID :" — no value after it. */
function isLabelCell(cell) {
  const t = cell.trim();
  return /[:：]\s*$/.test(t) && t.replace(/[:：]\s*$/, '').trim().length > 0;
}

/**
 * Rows of values under an aligned header. Stops at the first line that is not
 * a full-width data row, so a following label (e.g. "כמות מאושרת:") is safe.
 */
function collectValueRows(lines, headerIndex, width) {
  const rows = [];
  for (let j = headerIndex + 1; j < lines.length; j++) {
    const line = lines[j];
    if (!line || !line.trim()) { if (rows.length) break; else continue; }
    const cells = segments(line);
    if (cells.length !== width || cells.some(isLabelCell)) break;
    rows.push({ index: j, cells });
  }
  return rows;
}

/** Collect the following lines until the next recognised label. */
function nextValueLines(lines, from, index, multiline) {
  const parts = [];
  for (let j = from + 1; j < lines.length; j++) {
    const line = lines[j];
    if (!line || !line.trim()) { if (parts.length) break; else continue; }
    const labelPart = COLON.test(line) ? line.slice(0, line.search(COLON)) : line;
    if (matchLabel(labelPart, index)) break;
    parts.push(line.trim());
    if (!multiline) break;
  }
  return parts.join(' ');
}

function buildResult(hits, { body, required, dateHint, email, services = [] }) {
  const warnings = [];
  const val = (f) => hits[f]?.value ?? null;
  const status = detectApprovalStatus(body);

  let firstName = val('firstName');
  let lastName = val('lastName');
  const fullName = val('fullName') ?? ([firstName, lastName].filter(Boolean).join(' ') || null);
  if ((!firstName || !lastName) && fullName) {
    const split = splitName(fullName);
    firstName = firstName ?? split.firstName;
    lastName = lastName ?? split.lastName;
  }

  const dateField = (f) => {
    const raw = val(f);
    if (!raw) return null;
    const d = normalizeDate(raw, dateHint);
    if (!d) warnings.push(`Could not read a date out of ${f}: "${raw}"`);
    return d;
  };

  const record = {
    patientId: val('patientId'),
    fullName,
    firstName,
    lastName,
    nationalId: val('nationalId'),
    dateOfBirth: dateField('dateOfBirth'),
    gender: val('gender') ? normalizeGender(val('gender')) : null,
    phone: val('phone') ? normalizePhone(val('phone')) : null,
    email: val('email') ? normalizeEmail(val('email')) : null,
    insurer: val('insurer'),
    policyNumber: val('policyNumber'),
    approvalNumber: val('approvalNumber'),
    treatment: val('treatment'),
    treatmentCode: val('treatmentCode'),
    approvalDate: dateField('approvalDate'),
    validUntil: dateField('validUntil'),
    physician: val('physician'),
    notes: val('notes'),
    sessionsApproved: val('sessionsApproved') ? normalizeSessions(val('sessionsApproved')) : null,
    letterDate: dateField('letterDate'),
    approvalStatus: status.status,
    /** Every service row when the letter approves more than one. */
    services
  };

  // The CRM's "שם משפחה" is a required field, but approval letters print one
  // combined name. Say what was inferred rather than let it fail on submit.
  if (fullName && !hits.lastName) {
    const tokens = cleanValue(fullName).split(' ').filter(Boolean);
    if (tokens.length === 1) {
      warnings.push(`"${fullName}" is a single name, so no family name could be derived — the CRM requires one.`);
    } else if (tokens.length > 2) {
      warnings.push(`Split "${fullName}" into first "${record.firstName}" and family "${record.lastName}" — check that is right before saving.`);
    }
  }

  if (record.nationalId) {
    record.nationalId = normalizeNationalId(record.nationalId);
    if (isValidIsraeliId(record.nationalId) === false) {
      warnings.push(`National id ${record.nationalId} fails the Israeli ת.ז check digit — verify it before creating a patient.`);
    }
  }
  if (val('sessionsApproved') && record.sessionsApproved === null) {
    warnings.push(`Could not read a session count from "${val('sessionsApproved')}"`);
  }
  if (status.status === 'unknown') {
    warnings.push('No approval or denial wording was found — treated as not approved.');
  }

  if (val('gender') && !record.gender) warnings.push(`Unrecognised gender: "${val('gender')}"`);
  if (val('phone') && !record.phone) warnings.push(`Unrecognised phone: "${val('phone')}"`);

  const missing = required.filter((f) => !record[f]);
  const fuzzy = Object.entries(hits).filter(([, h]) => !h.exact).map(([f]) => f);
  if (fuzzy.length) warnings.push(`Matched by a loose label: ${fuzzy.join(', ')}`);

  return {
    ok: missing.length === 0,
    approved: status.status === 'approved',
    approvalStatus: status.status,
    approvalEvidence: status.evidence,
    record,
    fields: hits,
    missing,
    warnings,
    /** Kept for the status page so a failure can be diagnosed from the UI. */
    snippet: body.slice(0, 2000),
    source: { subject: email.subject ?? null, from: email.from ?? null }
  };
}

/**
 * Approved or not? Denial wording is tested first: every denial phrase
 * contains an approval phrase inside it ("לא אושר" contains "אושר"), so the
 * order is what makes this correct rather than the patterns.
 *
 * @returns {{status:'approved'|'denied'|'unknown', evidence:string|null}}
 */
export function detectApprovalStatus(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => NEUTRAL_PHRASES.reduce((acc, re) => acc.replace(re, ' '), cleanValue(line)))
    .filter(Boolean);
  const scan = (patterns, status) => {
    for (const line of lines) {
      for (const re of patterns) {
        if (re.test(line)) return { status, evidence: cleanValue(line).slice(0, 120) };
      }
    }
    return null;
  };
  return scan(DENIAL_PATTERNS, 'denied')
    ?? scan(APPROVAL_PATTERNS, 'approved')
    ?? { status: 'unknown', evidence: null };
}
