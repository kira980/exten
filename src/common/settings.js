/**
 * Settings schema + persistence.
 *
 * Everything the operator can tune lives here so the extension can be pointed
 * at a different CRM, a different sender list, or a different email layout
 * without touching code.
 */

/** @typedef {Object} SenderRule
 *  @property {string} pattern   Email address or `*@domain.com` wildcard.
 *  @property {boolean} enabled
 *  @property {string} [note]
 */

/** @typedef {Object} CrmAdapterConfig
 *  @property {string} origin        e.g. "https://crm.example.com"
 *  @property {string} searchUrl     URL template, `{{query}}` is substituted.
 *  @property {string} newPatientUrl Form URL for creating a patient.
 *  @property {Object} search        Selectors for the "find by patient id" step.
 *  @property {Object} form          Canonical field -> CSS selector.
 *  @property {boolean} autoSubmit   false = fill and stop for a human click.
 */

export const CANONICAL_FIELDS = [
  'patientId',
  'fullName',
  'firstName',
  'lastName',
  'nationalId',
  'dateOfBirth',
  'gender',
  'phone',
  'email',
  'insurer',
  'policyNumber',
  'approvalNumber',
  'treatment',
  'treatmentCode',
  'approvalDate',
  'validUntil',
  'physician',
  'notes',
  'sessionsApproved',
  'letterDate'
];

export const DEFAULT_SETTINGS = {
  gmail: {
    /** Extra Gmail search terms ANDed with the sender filter. */
    query: 'subject:(approval OR approved) newer_than:30d',
    /** Only these senders are ever processed. */
    senders: /** @type {SenderRule[]} */ ([
      { pattern: '*@insurer.example.com', enabled: true, note: 'Approvals desk' }
    ]),
    /** Gmail label applied to messages we finished, so we never redo them. */
    processedLabel: 'CRM/Processed',
    /** Poll interval in minutes. 0 disables the alarm (manual runs only). */
    pollMinutes: 15,
    /** Cap per run so a backlog can't hammer the CRM. */
    maxPerRun: 10
  },

  crm: /** @type {CrmAdapterConfig} */ ({
    // Defaults target ClinicLicks. The tenant slug ("albtof") and the clinic
    // GUID are per-clinic — change both for a different clinic.
    origin: 'https://app.cliniclicks.com',

    /**
     * Which parsed field identifies the patient, in order of preference.
     * Clalit-style letters carry only a ת.ז, so nationalId is the fallback.
     */
    lookupFields: ['patientId', 'nationalId'],

    search: {
      /**
       * 'api' calls the CRM's own JSON search endpoint from inside its tab —
       * fast, selector-free, and an empty array is a reliable "not found".
       * 'dom' falls back to reading a rendered results page.
       */
      mode: 'api',

      api: {
        // searchBy is always "name": the clinic confirmed id lookups work
        // through it, and an empty array means no such patient.
        url: 'https://app.cliniclicks.com/albtof/manager/PatientDataForSearchBar/0e346566-2af2-4e05-ac4b-b49600ec8d73?searchBy=name&term={{term}}',
        /**
         * The identifier is still searched in several forms (as printed, bare
         * digits, and truncated to the 9 digits of an Israeli ת.ז). Every one
         * must come back empty before the patient counts as missing.
         */
        maxAttempts: 3,
        /** Row keys in the endpoint's response. */
        labelField: 'value',      // "name | national id | phone"
        idField: 'PatientId',     // the CRM's internal id, kept on the job
        typeField: 'Type',
        typeValue: 'Patient'
      },

      // Used only when mode is 'dom'.
      inputSelector: 'input[name="q"]',
      submitSelector: 'button[type="submit"]',
      resultRowSelector: 'table.patients tbody tr',
      resultIdSelector: 'td.patient-id',
      noResultsSelector: '.empty-state'
    },

    /** Only used in 'dom' mode; the API mode needs no results page. */
    searchUrl: 'https://app.cliniclicks.com/albtof/manager/patients?term={{term}}',

    // Note the path: patient creation lives under /patient/new/, not /manager/.
    newPatientUrl: 'https://app.cliniclicks.com/albtof/patient/new/0e346566-2af2-4e05-ac4b-b49600ec8d73',

    /**
     * Only the four fields the clinic asked for are mapped. The rest of the
     * ClinicLicks form is deliberately left alone; add a selector here to
     * start filling one. Available but unmapped:
     *   #Patient_Cellular   טלפון נייד (runs a phoneDigits() plugin)
     *   #Patient_BirthDate  תאריך לידה (Kendo picker, wants dd/mm/yyyy)
     *   #Patient_Gender     מגדר (select: 0=זכר, 1=נקבה, 99=אחר)
     *   #Patient_Hmo        קופ"ח (jQuery autocomplete; 'כללית' for Clalit)
     * #Patient_EntryDate (תאריך רישום) is required but pre-filled with today,
     * so it is left untouched.
     */
    form: {
      firstName: '#Patient_FirstName',      // שם פרטי       (required, max 30)
      lastName: '#Patient_LastName',        // שם משפחה      (required, max 25)
      nationalId: '#Patient_TeudatZehut',   // ת.ז/מספר מזהה (max 50)
      phone: '#Patient_Phone',              // טלפון מטופל/ת (max 20)

      // שמירה
      submitSelector: 'button[type="submit"][name="saveForm"]',
      /**
       * Saving posts the form and navigates. There is no known success banner,
       * so a save is confirmed by the page leaving /patient/new/ — see
       * src/crm/submit.js.
       */
      successSelector: '',
      formUrlPattern: '/patient/new/',
      // ASP.NET MVC unobtrusive validation marks failures with these.
      errorSelector: '.input-validation-error, .field-validation-error'
    },
    autoSubmit: false
  }),

  parser: {
    /** Extra label aliases merged over the built-in rules. */
    labelOverrides: /** @type {Record<string,string[]>} */ ({}),
    /**
     * A message missing any of these is flagged instead of created. The patient
     * identifier is not listed here — crm.lookupFields enforces that separately,
     * so either a patient id or a national id satisfies it.
     */
    requiredFields: ['fullName'],
    dateFormat: 'auto' // 'auto' | 'dmy' | 'mdy' | 'ymd'
  },

  notifications: {
    onFailure: true,
    onSuccess: false
  },

  /** Denied or ambiguous letters never reach the CRM. */
  skipUnapproved: true,

  /** Never auto-submit until the operator has confirmed the mapping works. */
  dryRun: true
};

const KEY = 'settings';

/** Deep-merge stored settings over the defaults so new keys appear on upgrade. */
function merge(base, override) {
  if (Array.isArray(base) || Array.isArray(override)) return override ?? base;
  if (typeof base !== 'object' || base === null) return override ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override ?? {})) {
    out[k] = k in base ? merge(base[k], v) : v;
  }
  return out;
}

export async function getSettings() {
  const stored = await chrome.storage.local.get(KEY);
  return merge(DEFAULT_SETTINGS, stored[KEY] ?? {});
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = merge(current, patch);
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

/** Turn the sender allowlist into a Gmail `from:` clause. */
export function buildSenderClause(senders) {
  const active = (senders ?? []).filter((s) => s.enabled && s.pattern.trim());
  if (!active.length) return null;
  return '{' + active.map((s) => `from:${s.pattern.trim()}`).join(' ') + '}';
}

/** Defence in depth: re-check the sender after fetching the message. */
export function senderAllowed(fromHeader, senders) {
  const addr = (fromHeader.match(/<([^>]+)>/)?.[1] ?? fromHeader).trim().toLowerCase();
  return (senders ?? []).some((rule) => {
    if (!rule.enabled) return false;
    const p = rule.pattern.trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith('*@')) return addr.endsWith(p.slice(1));
    return addr === p;
  });
}
