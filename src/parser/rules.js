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
    'رقم المريض', 'رقم الملف'
  ],
  fullName: [
    'patient name', 'patient', 'name', 'beneficiary', 'beneficiary name',
    'member name', 'اسم المريض', 'الاسم'
  ],
  firstName: ['first name', 'given name'],
  lastName: ['last name', 'family name', 'surname'],
  nationalId: [
    'national id', 'nid', 'id number', 'iqama', 'civil id', 'passport',
    'رقم الهوية'
  ],
  dateOfBirth: ['dob', 'date of birth', 'birth date', 'birthdate', 'تاريخ الميلاد'],
  gender: ['gender', 'sex', 'الجنس'],
  phone: ['phone', 'mobile', 'telephone', 'tel', 'contact number', 'الجوال', 'الهاتف'],
  email: ['email', 'e-mail', 'email address'],
  insurer: [
    'insurer', 'insurance', 'insurance company', 'payer', 'tpa',
    'شركة التأمين'
  ],
  policyNumber: [
    'policy no', 'policy number', 'policy', 'member id', 'membership no',
    'insurance id', 'رقم البوليصة'
  ],
  approvalNumber: [
    'approval no', 'approval number', 'approval id', 'authorization no',
    'authorization number', 'auth no', 'pre-approval no', 'reference no',
    'reference number', 'رقم الموافقة'
  ],
  treatment: [
    'treatment', 'procedure', 'service', 'treatment plan', 'diagnosis',
    'requested service', 'العلاج', 'الإجراء'
  ],
  treatmentCode: ['cpt', 'cpt code', 'procedure code', 'service code', 'icd', 'icd-10'],
  approvalDate: ['approval date', 'approved on', 'date of approval', 'issued on', 'تاريخ الموافقة'],
  validUntil: [
    'valid until', 'valid till', 'expiry', 'expiry date', 'expires on',
    'valid through', 'صالح حتى'
  ],
  physician: ['physician', 'doctor', 'provider', 'treating doctor', 'consultant', 'الطبيب'],
  notes: ['notes', 'remarks', 'comments', 'ملاحظات']
};

/**
 * Fields whose value may legitimately span several lines under one label.
 * For everything else we stop at the end of the line to avoid swallowing the
 * next field.
 */
export const MULTILINE_FIELDS = new Set(['treatment', 'notes']);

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
