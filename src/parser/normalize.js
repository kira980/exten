/** Value normalisation shared by the parser and the CRM form filler. */

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

/** Arabic-Indic and Eastern Arabic-Indic digits -> ASCII. */
export function toAsciiDigits(s) {
  return String(s).replace(/[٠-٩۰-۹]/g, (d) => {
    const code = d.charCodeAt(0);
    const base = code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - base);
  });
}

export function cleanValue(s) {
  return toAsciiDigits(String(s ?? ''))
    .replace(/ /g, ' ')
    .replace(/[\s‎‏]+/g, ' ')
    .trim()
    .replace(/^[-:–—\s]+/, '')
    .trim();
}

/**
 * Parse a human date into `YYYY-MM-DD`.
 * `hint` disambiguates 03/04/2025: 'dmy' | 'mdy' | 'ymd' | 'auto'.
 * In 'auto' an ambiguous pair is read day-first (the common convention
 * outside the US); flip it in settings if your senders are US-formatted.
 */
export function normalizeDate(raw, hint = 'auto') {
  const s = cleanValue(raw);
  if (!s) return null;

  let m = s.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) return iso(+m[1], +m[2], +m[3]);

  m = s.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (m) {
    let [, a, b, y] = m;
    a = +a; b = +b; y = +y;
    if (y < 100) y += y < 50 ? 2000 : 1900;
    let day, month;
    if (hint === 'mdy') { month = a; day = b; }
    else if (hint === 'dmy') { day = a; month = b; }
    else if (a > 12) { day = a; month = b; }
    else if (b > 12) { month = a; day = b; }
    else { day = a; month = b; } // ambiguous -> day-first
    return iso(y, month, day);
  }

  m = s.match(/\b(\d{1,2})[\s-]([A-Za-z]{3,})[\s-](\d{4})\b/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    return iso(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
  }

  m = s.match(/\b([A-Za-z]{3,})\s+(\d{1,2}),?\s+(\d{4})\b/);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) {
    return iso(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]);
  }

  return null;
}

function iso(y, m, d) {
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function normalizePhone(raw) {
  const s = toAsciiDigits(raw ?? '');
  const digits = s.replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
  return digits.length >= 7 ? digits : null;
}

export function normalizeGender(raw) {
  const s = cleanValue(raw).toLowerCase();
  if (!s) return null;
  if (/^(m|male|ذكر)\b/.test(s)) return 'male';
  if (/^(f|female|أنثى|انثى)\b/.test(s)) return 'female';
  return null;
}

/**
 * Split a display name at the FIRST space: the token before it is the given
 * name, everything after it is the family name. This is the clinic's own rule,
 * so "אחמד מוחמד חוש" is first "אחמד", family "מוחמד חוש".
 *
 * A single-token name has no family name at all — the caller warns about that,
 * because the CRM requires one. Explicit first/last labels in the email always
 * win over this.
 */
export function splitName(fullName) {
  const parts = cleanValue(fullName).replace(/^(mr|mrs|ms|dr)\.?\s+/i, '').split(' ').filter(Boolean);
  if (!parts.length) return { firstName: null, lastName: null };
  if (parts.length === 1) return { firstName: parts[0], lastName: null };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

export function normalizeEmail(raw) {
  const m = cleanValue(raw).match(/[^\s<>@]+@[^\s<>@]+\.[A-Za-z]{2,}/);
  return m ? m[0].toLowerCase() : null;
}

/** "9", "9 sessions", "כמות: 9" -> 9. Returns null when there is no count. */
export function normalizeSessions(raw) {
  const m = toAsciiDigits(raw ?? '').match(/\d+/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Keep digits and separators; drop the RTL noise and stray punctuation. */
export function normalizeNationalId(raw) {
  const s = toAsciiDigits(cleanValue(raw)).replace(/[^\d\-/]/g, '');
  return s.replace(/^[-/]+|[-/]+$/g, '') || null;
}

/**
 * Israeli ת.ז check digit (Luhn-like over 9 digits).
 * Used for a *warning* only: a mistyped id would create a duplicate patient,
 * but plenty of legitimate ids here are foreign or redacted.
 */
export function isValidIsraeliId(raw) {
  const digits = toAsciiDigits(String(raw ?? '')).replace(/\D/g, '');
  if (digits.length !== 9) return null; // not an Israeli id shape -> no opinion
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let d = Number(digits[i]) * ((i % 2) + 1);
    if (d > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}
