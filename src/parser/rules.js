/**
 * Label aliases per canonical field.
 *
 * The parser is label-driven rather than positional: approval emails vary in
 * layout between senders, but they almost always print `Something: value`.
 * Add aliases here (or via settings.parser.labelOverrides) when you onboard a
 * new sender instead of writing a new parser.
 */
export const LABEL_RULES = {
  patientId: [
    'patient id', 'patient no', 'patient number', 'patient code', 'mrn',
    'medical record number', 'file no', 'file number', 'chart number',
    'رقم المريض', 'رقم الملف',
    'מספר מטופל', 'מס מטופל', 'מספר תיק', 'מס תיק'
  ],
  fullName: [
    'patient name', 'patient', 'name', 'beneficiary', 'beneficiary name',
    'member name', 'اسم المريض', 'الاسم',
    'שם', 'שם המטופל', 'שם מטופל', 'שם הלקוח', 'שם פרטי ומשפחה'
  ],
  firstName: ['first name', 'given name'],
  lastName: ['last name', 'family name', 'surname'],
  nationalId: [
    'national id', 'nid', 'id number', 'iqama', 'civil id', 'passport',
    'رقم الهوية',
    // Israeli ת.ז, with and without the dots the letters are usually printed with.
    'ת.ז', 'תז', 'ת ז', 'תעודת זהות', 'מספר זהות', 'מס זהות'
  ],
  dateOfBirth: [
    'dob', 'date of birth', 'birth date', 'birthdate', 'تاريخ الميلاد',
    'תאריך לידה', 'ת. לידה'
  ],
  gender: ['gender', 'sex', 'الجنس', 'מין'],
  phone: [
    'phone', 'mobile', 'telephone', 'tel', 'contact number', 'الجوال', 'الهاتف',
    'טלפון', 'נייד', 'סלולרי'
  ],
  email: ['email', 'e-mail', 'email address', 'דואל', 'דואר אלקטרוני'],
  insurer: [
    'insurer', 'insurance', 'insurance company', 'payer', 'tpa',
    'شركة التأمين',
    'קופת חולים', 'קופה', 'מבטח'
  ],
  policyNumber: [
    'policy no', 'policy number', 'policy', 'member id', 'membership no',
    'insurance id', 'رقم البوليصة',
    'מספר חבר', 'מספר מבוטח'
  ],
  approvalNumber: [
    'approval no', 'approval number', 'approval id', 'authorization no',
    'authorization number', 'auth no', 'pre-approval no', 'reference no',
    'reference number', 'رقم الموافقة',
    'מספר אישור', 'מס אישור', 'אסמכתא', 'מספר התחייבות'
  ],
  treatment: [
    'treatment', 'procedure', 'service', 'treatment plan', 'diagnosis',
    'requested service', 'العلاج', 'الإجراء',
    'שם שירות', 'שירות', 'סוג טיפול', 'תיאור השירות', 'פעולה'
  ],
  treatmentCode: [
    'cpt', 'cpt code', 'procedure code', 'service code', 'icd', 'icd-10',
    'קוד שירות', 'קוד שירות כללית', 'קוד פעולה', 'קוד'
  ],
  approvalDate: [
    'approval date', 'approved on', 'date of approval', 'issued on',
    'تاريخ الموافقة', 'תאריך אישור', 'תאריך התחייבות'
  ],
  validUntil: [
    'valid until', 'valid till', 'expiry', 'expiry date', 'expires on',
    'valid through', 'صالح حتى',
    'בתוקף עד', 'תוקף', 'תאריך תפוגה', 'עד תאריך'
  ],
  physician: [
    'physician', 'doctor', 'provider', 'treating doctor', 'consultant',
    'الطبيب', 'רופא', 'רופא מטפל', 'מטפל'
  ],
  notes: ['notes', 'remarks', 'comments', 'ملاحظات', 'הערות', 'הערה'],

  /** How many treatments/visits the payer approved. */
  sessionsApproved: [
    'sessions', 'number of sessions', 'no of sessions', 'approved sessions',
    'quantity', 'approved quantity', 'visits', 'units',
    'כמות מאושרת', 'כמות', 'מספר טיפולים', 'מספר פגישות', 'מספר מפגשים',
    'מספר סשנים', 'מספר ביקורים'
  ],

  /** The letter's own print/issue date — deliberately not approvalDate. */
  letterDate: ['printed on', 'print date', 'date printed', 'הודפס בתאריך', 'תאריך הדפסה']
};

/**
 * Fields whose value may legitimately span several lines under one label.
 * For everything else we stop at the end of the line to avoid swallowing the
 * next field.
 */
export const MULTILINE_FIELDS = new Set(['treatment', 'notes']);

/**
 * Approval / denial detection.
 *
 * The status is rarely a labelled field — it is a sentence ("אושרה הפעולה",
 * "The following request has been APPROVED"). Denials are tested first because
 * every denial phrase contains its own approval phrase ("לא אושר" ⊃ "אושר").
 */
export const DENIAL_PATTERNS = [
  // \b is ASCII-only in JS, so Hebrew/Arabic boundaries use \p{L} lookarounds.
  /לא\s+אושר/u, /נדח(ה|תה)(?!\p{L})/u, /בוטל(ה)?(?!\p{L})/u, /אינ(ה|ו)?\s+מאושר/u,
  /not\s+approved/i, /\bdenied\b/i, /\brejected\b/i, /\bdeclined\b/i,
  /\bcancell?ed\b/i, /غير\s+موافق/u, /مرفوض/u
];

/**
 * Field labels that contain approval wording but state no verdict:
 * "כמות מאושרת" is *approved quantity*, "קוד שירות ספק מאושר" is a code.
 * These are removed from a line before the verdict is read, otherwise any
 * letter carrying a session count would look approved.
 */
export const NEUTRAL_PHRASES = [
  /כמות\s+מאושרת/gu,
  /קוד\s+שירות\s+ספק\s+מאושר/gu,
  /מספר\s+מאושר/gu,
  /approved\s+(quantity|sessions|units|visits|amount)/gi,
  /approval\s+(no|number|id|date|letter)/gi,
  /pre-?approval\s+no/gi
];

export const APPROVAL_PATTERNS = [
  /(?<!\p{L})אושר(ה|ו)?(?!\p{L})/u, /(?<!\p{L})מאושר(ת|ים)?(?!\p{L})/u,
  /(?<!\p{L})התחייבות(?!\p{L})/u,
  /\bapproved\b/i, /\bauthoriz(ed|ation)\b/i, /\bapproval\b/i,
  /تمت?\s+الموافقة/u, /(?<!\p{L})موافقة(?!\p{L})/u
];

export function mergeRules(overrides = {}) {
  const merged = {};
  for (const [field, aliases] of Object.entries(LABEL_RULES)) {
    merged[field] = [...aliases, ...(overrides[field] ?? [])];
  }
  for (const [field, aliases] of Object.entries(overrides)) {
    if (!merged[field]) merged[field] = [...aliases];
  }
  return merged;
}
