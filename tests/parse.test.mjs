import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseApprovalEmail, htmlToText, stripQuoted } from '../src/parser/parse.js';
import { parseApprovalEmail as parse, detectApprovalStatus } from '../src/parser/parse.js';
import { normalizeDate, splitName, normalizePhone, isValidIsraeliId } from '../src/parser/normalize.js';
import { senderAllowed, buildSenderClause } from '../src/common/settings.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, 'fixtures', name), 'utf8');

test('plain-text approval: every labelled field lands in the record', () => {
  const r = parseApprovalEmail({
    subject: 'Approval APV-2025-88231',
    from: 'Approvals <approvals@insurer.example.com>',
    text: fixture('plain-approval.txt')
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.missing, []);
  assert.equal(r.record.patientId, 'PT-4471');
  assert.equal(r.record.fullName, 'Ahmed M. Hosh');
  assert.equal(r.record.firstName, 'Ahmed');
  assert.equal(r.record.lastName, 'M. Hosh');
  assert.equal(r.record.dateOfBirth, '1990-03-12');
  assert.equal(r.record.gender, 'male');
  assert.equal(r.record.phone, '+966551234567');
  assert.equal(r.record.email, 'ahmed.hosh007@gmail.com');
  assert.equal(r.record.insurer, 'Bupa Arabia');
  assert.equal(r.record.policyNumber, 'BUP-99120');
  assert.equal(r.record.approvalNumber, 'APV-2025-88231');
  assert.equal(r.record.treatmentCode, 'D3330');
  assert.equal(r.record.approvalDate, '2026-08-02');
  assert.equal(r.record.validUntil, '2026-09-02');
  assert.equal(r.record.physician, 'Dr. Sara Nabil');
  assert.match(r.record.notes, /approval letter at reception/);
});

test('a wrapped multi-line treatment is kept whole', () => {
  const r = parseApprovalEmail({ text: fixture('plain-approval.txt') });
  assert.equal(
    r.record.treatment,
    'Root canal treatment, upper left first molar including post-operative review'
  );
});

test('`patient id` wins over the shorter `patient` alias', () => {
  const r = parseApprovalEmail({ text: 'Patient: Someone Else\nPatient ID: PT-1\n' });
  assert.equal(r.record.patientId, 'PT-1');
  assert.equal(r.record.fullName, 'Someone Else');
});

test('columnar layout: two field pairs on one line', () => {
  const r = parseApprovalEmail({ text: fixture('columnar-approval.txt') });
  assert.equal(r.record.patientId, '990211');
  assert.equal(r.record.dateOfBirth, '1985-11-02');
  assert.equal(r.record.fullName, 'Layla Hassan');
  assert.equal(r.record.gender, 'female');
  assert.equal(r.record.approvalNumber, 'AUTH/77/2026');
  assert.equal(r.record.insurer, 'MedNet');
  assert.equal(r.record.validUntil, '2026-09-15');
});

test('quoted reply text is never parsed', () => {
  const r = parseApprovalEmail({ text: fixture('columnar-approval.txt') });
  assert.notEqual(r.record.patientId, 'SHOULD-NOT-BE-PARSED');
  assert.doesNotMatch(r.snippet, /SHOULD-NOT-BE-PARSED/);
});

test('HTML table approval falls back to text extraction', () => {
  const r = parseApprovalEmail({ html: fixture('table-approval.html') });
  assert.equal(r.ok, true);
  assert.equal(r.record.patientId, 'MRN-00312');
  assert.equal(r.record.fullName, 'Omar Khalid');
  assert.equal(r.record.dateOfBirth, '1978-03-03');
  assert.equal(r.record.approvalNumber, 'REF-556677');
  assert.equal(r.record.treatment, 'MRI & Lumbar Spine');
  assert.equal(r.record.validUntil, '2026-12-31');
});

test('missing required fields fail the job instead of creating a bad patient', () => {
  const r = parseApprovalEmail(
    { text: fixture('incomplete-approval.txt') },
    { requiredFields: ['patientId', 'fullName'] }
  );
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing.sort(), ['fullName', 'patientId']);
  assert.equal(r.record.approvalNumber, 'APV-2026-0001');
});

test('required fields are configurable', () => {
  const r = parseApprovalEmail(
    { text: fixture('incomplete-approval.txt') },
    { requiredFields: ['approvalNumber'] }
  );
  assert.equal(r.ok, true);
});

test('label overrides onboard a new sender without code changes', () => {
  const r = parseApprovalEmail(
    { text: 'Case Ref: X-9\nPatient Name: Nour Ali\n' },
    { labelOverrides: { patientId: ['case ref'] } }
  );
  assert.equal(r.record.patientId, 'X-9');
});

test('Arabic labels and Arabic-Indic digits are supported', () => {
  const r = parseApprovalEmail({ text: 'رقم المريض: ٤٤٧١\nاسم المريض: نور علي\n' });
  assert.equal(r.record.patientId, '4471');
  assert.equal(r.record.fullName, 'نور علي');
});

test('unrecognised values are surfaced as warnings, not silently dropped', () => {
  const r = parseApprovalEmail({ text: 'Patient ID: 1\nPatient Name: A B\nDOB: sometime in 1990\n' });
  assert.equal(r.record.dateOfBirth, null);
  assert.match(r.warnings.join('\n'), /Could not read a date/);
});

test('date disambiguation follows the configured hint', () => {
  assert.equal(normalizeDate('03/04/2025', 'dmy'), '2025-04-03');
  assert.equal(normalizeDate('03/04/2025', 'mdy'), '2025-03-04');
  assert.equal(normalizeDate('13/04/2025', 'auto'), '2025-04-13');
  assert.equal(normalizeDate('not a date'), null);
});

test('name splitting keeps a single token as the given name', () => {
  assert.deepEqual(splitName('Cher'), { firstName: 'Cher', lastName: null });
  assert.deepEqual(splitName('Dr. Sara Nabil'), { firstName: 'Sara', lastName: 'Nabil' });
  assert.deepEqual(splitName('אחמד מוחמד חוש'), { firstName: 'אחמד', lastName: 'מוחמד חוש' });
});

test('phones shorter than 7 digits are rejected', () => {
  assert.equal(normalizePhone('123'), null);
});

test('sender allowlist gates processing and builds the Gmail clause', () => {
  const senders = [
    { pattern: 'approvals@insurer.example.com', enabled: true },
    { pattern: '*@tpa.example.org', enabled: true },
    { pattern: 'old@disabled.com', enabled: false }
  ];
  assert.equal(senderAllowed('Approvals <approvals@insurer.example.com>', senders), true);
  assert.equal(senderAllowed('bot@tpa.example.org', senders), true);
  assert.equal(senderAllowed('phish@evil.com', senders), false);
  assert.equal(senderAllowed('old@disabled.com', senders), false);
  assert.equal(
    buildSenderClause(senders),
    '{from:approvals@insurer.example.com from:*@tpa.example.org}'
  );
  assert.equal(buildSenderClause([]), null);
});

test('helpers behave on empty input', () => {
  assert.equal(stripQuoted(''), '');
  assert.equal(htmlToText('<p>hi<br>there</p>').trim(), 'hi\nthere');
});

// ---------------------------------------------------------------------------
// Hebrew: Clalit (שרותי בריאות כללית) approval letter
// ---------------------------------------------------------------------------

test('Clalit letter: name, ת.ז, treatment, approval and session count', () => {
  const r = parseApprovalEmail({
    subject: 'מערכת אישורים כללית',
    from: 'אישורים <approvals@clalit.example.org>',
    text: fixture('clalit-approval.txt')
  });

  assert.equal(r.ok, true);
  assert.equal(r.approved, true);
  assert.equal(r.approvalStatus, 'approved');
  assert.equal(r.approvalEvidence, 'אושרה הפעולה:');

  assert.equal(r.record.fullName, 'xxxx');
  assert.equal(r.record.nationalId, '123456789-1');
  assert.equal(r.record.treatment, 'ריפוי בדיבור פרטני -התפתחות הילד');
  assert.equal(r.record.treatmentCode, '50010');
  assert.equal(r.record.sessionsApproved, 9);
  assert.equal(r.record.letterDate, '2026-08-28');
});

test('an aligned header/value table maps columns positionally', () => {
  const r = parseApprovalEmail({ text: fixture('clalit-approval.txt') });
  assert.deepEqual(r.record.services, [
    { treatment: 'ריפוי בדיבור פרטני -התפתחות הילד', treatmentCode: '50010' }
  ]);
});

test('a "-" placeholder column never overwrites a real value', () => {
  // "קוד שירות ספק מאושר: -" maps to the same field as "קוד שירות כללית: 50010".
  const r = parseApprovalEmail({ text: fixture('clalit-approval.txt') });
  assert.equal(r.record.treatmentCode, '50010');
});

test('the bidi dot in ".ת.ז" does not break the label', () => {
  const r = parseApprovalEmail({ text: 'שם:\tאבי כהן\n.ת.ז:\t123456782\n' });
  assert.equal(r.record.fullName, 'אבי כהן');
  assert.equal(r.record.nationalId, '123456782');
});

test('a denied letter is never treated as an approval', () => {
  const denied = fixture('clalit-approval.txt').replace('אושרה הפעולה:', 'לא אושרה הפעולה:');
  const r = parseApprovalEmail({ text: denied });
  assert.equal(r.approvalStatus, 'denied');
  assert.equal(r.approved, false);
});

test('denial wording wins over the approval wording it contains', () => {
  assert.equal(detectApprovalStatus('לא אושרה הפעולה').status, 'denied');
  assert.equal(detectApprovalStatus('אושרה הפעולה').status, 'approved');
  assert.equal(detectApprovalStatus('נדחתה הבקשה').status, 'denied');
  assert.equal(detectApprovalStatus('The request was not approved').status, 'denied');
  assert.equal(detectApprovalStatus('has been APPROVED').status, 'approved');
});

test('a letter with no verdict wording is unknown, not approved', () => {
  const r = parseApprovalEmail({ text: 'שם: אבי כהן\nכמות מאושרת: 4\n' });
  assert.equal(r.approvalStatus, 'unknown');
  assert.equal(r.approved, false);
  assert.match(r.warnings.join(' '), /No approval or denial wording/);
});

test('multiple service rows under one header are all captured', () => {
  const text = [
    'אושרה הפעולה:',
    'שם שירות:\tקוד שירות כללית:',
    'ריפוי בדיבור\t50010',
    'ריפוי בעיסוק\t50020',
    'כמות מאושרת:',
    '12'
  ].join('\n');
  const r = parseApprovalEmail({ text }, { requiredFields: [] });
  assert.equal(r.record.services.length, 2);
  assert.equal(r.record.services[1].treatment, 'ריפוי בעיסוק');
  assert.equal(r.record.treatment, 'ריפוי בדיבור'); // the first row leads
  assert.equal(r.record.sessionsApproved, 12);
});

test('session counts are read as numbers', () => {
  const r = parseApprovalEmail({ text: 'Patient Name: A B\nApproved sessions: 6 visits\n' }, { requiredFields: [] });
  assert.equal(r.record.sessionsApproved, 6);
});

test('a ת.ז failing its check digit warns but does not block', () => {
  const r = parseApprovalEmail({ text: 'שם: אבי כהן\nת.ז: 123456789\nאושרה הפעולה\n' });
  assert.equal(r.record.nationalId, '123456789');
  assert.equal(isValidIsraeliId('123456789'), false);
  assert.match(r.warnings.join(' '), /check digit/);
  assert.equal(r.ok, true);
});

test('English fixtures still parse after the Hebrew additions', () => {
  const r = parse({ text: fixture('plain-approval.txt') });
  assert.equal(r.record.patientId, 'PT-4471');
  assert.equal(r.record.treatmentCode, 'D3330');
  assert.equal(r.approved, true);
});

test('a single-token name warns that no family name exists', () => {
  const r = parseApprovalEmail({ text: 'שם: xxxx\nאושרה הפעולה\n' });
  assert.equal(r.record.firstName, 'xxxx');
  assert.equal(r.record.lastName, null);
  assert.match(r.warnings.join(' '), /no family name could be derived/);
});

test('a name splits at the first space: given name, then family name', () => {
  const r = parseApprovalEmail({ text: 'שם: אחמד מוחמד חוש\nאושרה הפעולה\n' });
  assert.equal(r.record.firstName, 'אחמד');
  assert.equal(r.record.lastName, 'מוחמד חוש');
  assert.equal(r.warnings.length, 0);
});

test('a two-part name splits without a warning', () => {
  const r = parseApprovalEmail({ text: 'שם: אבי כהן\nאושרה הפעולה\n' });
  assert.equal(r.record.firstName, 'אבי');
  assert.equal(r.record.lastName, 'כהן');
  assert.equal(r.warnings.length, 0);
});
