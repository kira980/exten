import test from 'node:test';
import assert from 'node:assert/strict';

import {
  matchPatientRow, idTokens, digitsOnly, looseText, buildSearchUrl
} from '../src/crm/match.js';

/** A row shaped like the ClinicLicks search-bar endpoint returns. */
const row = (value, PatientId = 'crm-1', Type = 'Patient') => ({ value, PatientId, Type });

test('an empty array is a reliable "patient does not exist"', () => {
  const m = matchPatientRow([], '22900734911');
  assert.equal(m.found, false);
  assert.equal(m.ambiguous, false);
  assert.equal(m.candidates, 0);
});

test('an exact ת.ז match returns the CRM internal patient id', () => {
  const m = matchPatientRow([row('אבי כהן | 229007349 | 052-123-4567', 'guid-42')], '229007349');
  assert.equal(m.found, true);
  assert.equal(m.patientId, 'guid-42');
  assert.match(m.reason, /Exact match/);
});

test('the typeahead is a CONTAINS search, so a longer id must not match', () => {
  // 229007349 is a substring of 1229007349 — the endpoint would return this row.
  const m = matchPatientRow([row('שרה לוי | 1229007349 | 0521234567')], '229007349');
  assert.equal(m.found, false);
  assert.match(m.reason, /none matched .* exactly/);
});

test('an id appearing inside a phone number must not match', () => {
  const m = matchPatientRow([row('דנה כהן | 111111111 | 052-290-0734')], '0522900734');
  assert.equal(m.found, true, 'the phone itself is a legitimate whole-token match');
  const m2 = matchPatientRow([row('דנה כהן | 111111111 | 052-290-0734')], '2900734');
  assert.equal(m2.found, false, 'a fragment of the phone must not match');
});

test('identifier punctuation is ignored on both sides', () => {
  const m = matchPatientRow([row('אבי כהן | 123456789-1 | 0521234567')], '123456789 1');
  assert.equal(m.found, true);
  assert.equal(digitsOnly('123456789-1'), '1234567891');
});

test('two exact matches are ambiguous and must never be guessed between', () => {
  const m = matchPatientRow([
    row('אבי כהן | 229007349 | 0521234567', 'guid-1'),
    row('אבי כהן | 229007349 | 0529999999', 'guid-2')
  ], '229007349');
  assert.equal(m.found, false);
  assert.equal(m.ambiguous, true);
  assert.match(m.reason, /2 patients match/);
});

test('non-patient rows are ignored', () => {
  const m = matchPatientRow([
    row('מרפאת אלבטוף | 229007349', 'clinic-1', 'Clinic'),
    row('אבי כהן | 229007349 | 0521234567', 'guid-9', 'Patient')
  ], '229007349');
  assert.equal(m.found, true);
  assert.equal(m.patientId, 'guid-9');
});

test('a non-array response is reported, not treated as "not found"', () => {
  const m = matchPatientRow({ error: 'unauthorised' }, '229007349');
  assert.equal(m.found, false);
  assert.match(m.reason, /did not return a list/);
});

test('row field names are configurable', () => {
  const m = matchPatientRow(
    [{ Display: 'אבי כהן 229007349', Id: 'x-7' }],
    '229007349',
    { labelField: 'Display', idField: 'Id', typeField: '', typeValue: '' }
  );
  assert.equal(m.found, true);
  assert.equal(m.patientId, 'x-7');
});

test('digit runs shorter than five are not tokens', () => {
  assert.deepEqual(idTokens('בית 12 דירה 3 | 229007349'), ['229007349']);
});

test('phone and id separators are joined, field separators are not', () => {
  assert.deepEqual(idTokens('אבי כהן 229007349 0521234567'), ['229007349', '0521234567']);
  assert.deepEqual(idTokens('052-123-4567'), ['0521234567']);
});

test('name matching falls back to the whole display string', () => {
  const m = matchPatientRow([row('אבי כהן')], 'אבי  כהן');
  assert.equal(m.found, true);
  assert.equal(looseText('Avi  Cohen!'), 'avi cohen');
});

test('the search URL template is substituted and encoded', () => {
  assert.equal(
    buildSearchUrl('https://app.cliniclicks.com/albtof/manager/PatientDataForSearchBar/GUID?searchBy=name&term={{term}}', '229007349'),
    'https://app.cliniclicks.com/albtof/manager/PatientDataForSearchBar/GUID?searchBy=name&term=229007349'
  );
  assert.equal(buildSearchUrl('/s?q={{term}}', 'אבי כהן'), '/s?q=%D7%90%D7%91%D7%99%20%D7%9B%D7%94%D7%9F');
});

test('an id printed with punctuation is searched in several forms', async () => {
  const { identifierVariants } = await import('../src/crm/match.js');
  const variants = identifierVariants('123456789-1');
  assert.deepEqual(variants.map((v) => v.term), ['123456789-1', '1234567891', '123456789']);
});

test('every searchBy is tried before a patient counts as missing', async () => {
  const { buildSearchAttempts } = await import('../src/crm/match.js');
  const api = { url: '/s?searchBy={{searchBy}}&term={{term}}', searchBy: ['id', 'name'] };
  const attempts = buildSearchAttempts('229007349', api);
  assert.deepEqual(attempts.map((a) => `${a.searchBy}=${a.term}`), ['id=229007349', 'name=229007349']);
});

test('the attempt list is capped so a run cannot hammer the CRM', async () => {
  const { buildSearchAttempts } = await import('../src/crm/match.js');
  const api = { url: '/s?searchBy={{searchBy}}&term={{term}}', searchBy: ['id', 'name'], maxAttempts: 2 };
  assert.equal(buildSearchAttempts('123456789-1', api).length, 2);
});

test('a match on the shortened id is flagged for confirmation', async () => {
  const { matchPatientRow } = await import('../src/crm/match.js');
  const m = matchPatientRow(
    [{ value: 'אבי כהן 123456789 0521234567', PatientId: 'g1', Type: 'Patient' }],
    '123456789-1'
  );
  assert.equal(m.found, true);
  assert.equal(m.matchedKind, 'israeliId');
  assert.match(m.warning, /first 9 digits/);
});

test('an exact match on the printed id carries no warning', async () => {
  const { matchPatientRow } = await import('../src/crm/match.js');
  const m = matchPatientRow(
    [{ value: 'אבי כהן 1234567891 0521234567', PatientId: 'g1', Type: 'Patient' }],
    '123456789-1'
  );
  assert.equal(m.found, true);
  assert.equal(m.warning, null);
});
