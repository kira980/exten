import test from 'node:test';
import assert from 'node:assert/strict';

import { classifySubmitResult, formPatternFrom } from '../src/crm/submit.js';

const config = {
  newPatientUrl: 'https://app.cliniclicks.com/albtof/patient/new/GUID',
  form: {
    submitSelector: 'button[type="submit"][name="saveForm"]',
    errorSelector: '.input-validation-error, .field-validation-error',
    formUrlPattern: '/patient/new/'
  }
};

const page = (over = {}) => ({
  url: config.newPatientUrl, errors: [], successPresent: false, formPresent: true, ...over
});

test('leaving the new-patient page counts as saved', () => {
  const v = classifySubmitResult(page({ url: 'https://app.cliniclicks.com/albtof/patient/details/77' }), config);
  assert.equal(v.status, 'saved');
});

test('validation messages mean rejected, whatever the URL says', () => {
  const v = classifySubmitResult(page({ errors: ['זהו שדה חובה'] }), config);
  assert.equal(v.status, 'rejected');
  assert.match(v.reason, /זהו שדה חובה/);
});

test('errors win even when the page also navigated', () => {
  const v = classifySubmitResult(
    page({ url: 'https://app.cliniclicks.com/albtof/patient/details/77', errors: ['שגיאה'] }),
    config
  );
  assert.equal(v.status, 'rejected');
});

test('still on the form with no error is unconfirmed, never saved', () => {
  const v = classifySubmitResult(page(), config);
  assert.equal(v.status, 'unconfirmed');
  assert.match(v.reason, /Check the patient in the CRM/);
});

test('an explicit success marker is honoured', () => {
  const withMarker = { ...config, form: { ...config.form, successSelector: '.alert-success' } };
  const v = classifySubmitResult(page({ successPresent: true }), withMarker);
  assert.equal(v.status, 'saved');
});

test('the form URL pattern is derived when not configured', () => {
  assert.equal(formPatternFrom('https://app.cliniclicks.com/albtof/patient/new/GUID'), '/patient/new/');
  assert.equal(formPatternFrom('https://example.com/patients'), null);

  const noPattern = { newPatientUrl: config.newPatientUrl, form: { errorSelector: '.x' } };
  const v = classifySubmitResult(page({ url: 'https://app.cliniclicks.com/albtof/patient/details/77' }), noPattern);
  assert.equal(v.status, 'saved');
});

test('a missing page report is unconfirmed rather than a crash', () => {
  const v = classifySubmitResult(undefined, config);
  assert.equal(v.status, 'unconfirmed');
});
