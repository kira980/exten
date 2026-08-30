/**
 * Deciding whether a CRM search result really is our patient.
 *
 * Pure module — no chrome, no DOM — so the rules below are unit tested.
 *
 * ClinicLicks' search bar endpoint is a typeahead: it does a CONTAINS match
 * over a display string that concatenates the patient's name, national id and
 * phone. Two consequences drive everything here:
 *
 *   1. A returned row is a *candidate*, never a confirmation. The id
 *      `229007349` also appears inside the id `1229007349` and inside the
 *      phone `0522900734`. Attaching an approval to the wrong patient is the
 *      worst thing this tool can do, so a row counts only on an exact match of
 *      a whole token.
 *   2. An empty array is a reliable "no such patient" — that is the signal we
 *      create on.
 */

/** Digits only: "123456789-1" and "123456789 1" are the same id. */
export function digitsOnly(value) {
  return String(value ?? '').replace(/\D/g, '');
}

/**
 * Whole numeric tokens inside a display string, however it is delimited.
 * "אבי כהן | 229007349 | 052-1234567" -> ["229007349", "0521234567"].
 * Runs shorter than 5 digits are ignored: house numbers, ages, list indexes.
 */
export function idTokens(text) {
  const normalised = String(text ?? '')
    // Phones and ids are printed with separators ("052-123-4567",
    // "123456789-1"); join those so each stays ONE token. Spaces are left
    // alone — they separate fields in the display string.
    .replace(/(?<=\d)[-.](?=\d)/g, '');
  return (normalised.match(/\d{5,}/g) ?? []);
}

/** Loose text comparison for name matching: case and punctuation insensitive. */
export function looseText(value) {
  return String(value ?? '')
    .replace(/[‎‏‪-‮⁦-⁩]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase();
}

/**
 * @typedef {Object} MatchConfig
 * @property {string} [labelField]  Row key holding the display string ("value").
 * @property {string} [idField]     Row key holding the CRM's internal id ("PatientId").
 * @property {string} [typeField]   Row key holding the row type ("Type").
 * @property {string} [typeValue]   Only rows with this type are considered ("Patient").
 */

/**
 * Pick the row that exactly matches `identifier`.
 *
 * @param {Array<Object>} rows      Whatever the search endpoint returned.
 * @param {string} identifier       The ת.ז / patient id from the approval email.
 * @param {MatchConfig} config
 * @returns {{found:boolean, ambiguous:boolean, patientId:string|null,
 *            row:Object|null, candidates:number, reason:string}}
 */
export function matchPatientRow(rows, identifier, config = {}) {
  const {
    labelField = 'value',
    idField = 'PatientId',
    typeField = 'Type',
    typeValue = 'Patient'
  } = config;

  if (!Array.isArray(rows)) {
    return fail('The search endpoint did not return a list.', 0);
  }

  const considered = rows.filter(
    (row) => !typeField || !typeValue || !row?.[typeField] || row[typeField] === typeValue
  );
  if (!considered.length) {
    return { found: false, ambiguous: false, patientId: null, row: null, candidates: 0, reason: 'No patient rows returned.' };
  }

  const wantedDigits = digitsOnly(identifier);
  const wantedText = looseText(identifier);

  const exact = considered.filter((row) => {
    const label = row?.[labelField] ?? '';
    // A whole-token digit match is the strong signal.
    if (wantedDigits.length >= 5 && idTokens(label).includes(wantedDigits)) return true;
    // Otherwise fall back to the whole display string being the identifier.
    return Boolean(wantedText) && looseText(label) === wantedText;
  });

  if (exact.length === 1) {
    const row = exact[0];
    return {
      found: true,
      ambiguous: false,
      patientId: row?.[idField] ?? null,
      row,
      candidates: considered.length,
      reason: `Exact match on ${identifier}.`
    };
  }

  if (exact.length > 1) {
    return fail(
      `${exact.length} patients match ${identifier} exactly. Resolve the duplicate in the CRM before this email can be processed.`,
      considered.length,
      true
    );
  }

  // Rows came back, but none of them actually contain this identifier as a
  // whole token — the typeahead matched a substring of a phone or a longer id.
  return {
    found: false,
    ambiguous: false,
    patientId: null,
    row: null,
    candidates: considered.length,
    reason: considered.length
      ? `${considered.length} row(s) returned but none matched ${identifier} exactly — treating the patient as missing.`
      : 'No rows returned.'
  };
}

function fail(reason, candidates, ambiguous = false) {
  return { found: false, ambiguous, patientId: null, row: null, candidates, reason };
}

/** Substitute `{{term}}` (and legacy `{{query}}`) in the search URL template. */
export function buildSearchUrl(template, term) {
  return String(template ?? '')
    .replace(/\{\{\s*(term|query)\s*\}\}/g, encodeURIComponent(term));
}
