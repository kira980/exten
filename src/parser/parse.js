/**
 * Email text -> patient record.
 *
 * Pure module: no chrome APIs, no DOM. That is what lets tests/parse.test.mjs
 * run it under plain node against real sample emails.
 */
import { mergeRules, MULTILINE_FIELDS } from './rules.js';
import {
  cleanValue, normalizeDate, normalizePhone, normalizeGender,
  normalizeEmail, splitName
} from './normalize.js';

const COLON = /[:：]/;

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
  const required = opts.requiredFields ?? ['patientId', 'fullName'];

  const body = stripQuoted(email.text?.trim() ? email.text : htmlToText(email.html ?? ''));
  const lines = body.split(/\r?\n/);
  // The subject often carries the approval number; parse it as one more line.
  const searchLines = email.subject ? [email.subject, ...lines] : lines;

  /** @type {Record<string, {value:string, label:string, line:number, exact:boolean}>} */
  const hits = {};

  const take = (field, value, label, lineNo, exact) => {
    const v = cleanValue(value);
    if (!v) return false;
    // First hit wins; a later exact match upgrades an earlier fuzzy one.
    if (hits[field] && !(exact && !hits[field].exact)) return false;
    hits[field] = { value: v, label, line: lineNo, exact };
    return true;
  };

  for (let i = 0; i < searchLines.length; i++) {
    const raw = searchLines[i];
    if (!raw || !raw.trim()) continue;

    for (const seg of segments(raw)) {
      if (!COLON.test(seg)) continue;
      const idx = seg.search(COLON);
      const label = seg.slice(0, idx);
      let value = seg.slice(idx + 1);

      const hit = matchLabel(label, index);
      if (!hit) continue;

      if (!cleanValue(value)) {
        // "Label:" on its own line -> value lives on the following line(s).
        value = nextValueLines(searchLines, i, index, MULTILINE_FIELDS.has(hit.field));
      } else if (MULTILINE_FIELDS.has(hit.field)) {
        value = [value, nextValueLines(searchLines, i, index, true)].join(' ');
      }
      take(hit.field, value, cleanValue(label), i, hit.exact);
    }

    // Table layout: label and value in adjacent cells, "Patient No\tMRN-00312".
    const segs = segments(raw);
    if (segs.length >= 2 && !COLON.test(segs[0])) {
      const hit = matchLabel(segs[0], index);
      if (hit && hit.exact) take(hit.field, segs.slice(1).join(' '), segs[0], i, true);
    }

    // Table layout: a bare label line whose value sits on the next line.
    if (!COLON.test(raw)) {
      const hit = matchLabel(raw, index);
      if (hit && hit.exact) {
        take(hit.field, nextValueLines(searchLines, i, index, MULTILINE_FIELDS.has(hit.field)), cleanValue(raw), i, true);
      }
    }
  }

  return buildResult(hits, { body, required, dateHint, email });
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

function buildResult(hits, { body, required, dateHint, email }) {
  const warnings = [];
  const val = (f) => hits[f]?.value ?? null;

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
    notes: val('notes')
  };

  if (val('gender') && !record.gender) warnings.push(`Unrecognised gender: "${val('gender')}"`);
  if (val('phone') && !record.phone) warnings.push(`Unrecognised phone: "${val('phone')}"`);

  const missing = required.filter((f) => !record[f]);
  const fuzzy = Object.entries(hits).filter(([, h]) => !h.exact).map(([f]) => f);
  if (fuzzy.length) warnings.push(`Matched by a loose label: ${fuzzy.join(', ')}`);

  return {
    ok: missing.length === 0,
    record,
    fields: hits,
    missing,
    warnings,
    /** Kept for the status page so a failure can be diagnosed from the UI. */
    snippet: body.slice(0, 2000),
    source: { subject: email.subject ?? null, from: email.from ?? null }
  };
}
