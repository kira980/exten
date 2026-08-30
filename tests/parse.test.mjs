import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseApprovalEmail, htmlToText, stripQuoted } from '../src/parser/parse.js';
import { normalizeDate, splitName, normalizePhone } from '../src/parser/normalize.js';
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
  assert.equal(r.record.firstName, 'Ahmed M.');
  assert.equal(r.record.lastName, 'Hosh');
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
  const r = parseApprovalEmail({ text: fixture('incomplete-approval.txt') });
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
