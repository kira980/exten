# Treatment Approval → CRM — design

## Problem

Insurers email treatment approvals. Each email carries the patient's identifying
details plus the approved treatment. Someone currently reads the email, opens the
CRM, searches for the patient, and types the record in by hand. The CRM has no
API, so there is nothing to integrate with directly.

## Shape of the solution

A Chrome MV3 extension that runs inside the operator's own browser session:

```
 Gmail                     Extension (MV3)                      CRM tab
┌──────────┐   OAuth     ┌──────────────────────────┐        ┌────────────────┐
│ approval │────────────▶│ gmail.js   fetch + decode│        │ /patients?q=ID │
│  emails  │             │ parse.js   text → record │        │ /patients/new  │
└──────────┘             │ pipeline.js orchestration│        └────────────────┘
                         │ crm.js     tab driver    │──msg──▶ crm-content.js
                         │ jobs.js    per-mail state│◀──res── (fills the form)
                         └──────────────────────────┘
                                    │
                          popup / status / options
```

Two hard boundaries make this maintainable:

1. **`src/parser/` is pure.** No `chrome.*`, no DOM. That is what lets
   `tests/parse.test.mjs` run the real parser under plain `node` against saved
   sample emails — the piece most likely to need tuning is the piece with tests.
2. **The CRM is described by data, not code.** Every selector lives in
   `settings.crm`. Onboarding a different CRM, or surviving a CRM redesign, is a
   settings edit — `crm-content.js` never mentions a specific CRM.

## Why an extension and not Playwright

Playwright/Puppeteer can absolutely drive a CRM form. It is the wrong fit *here*:

| | Chrome extension | Playwright |
|---|---|---|
| CRM login | Reuses the session already in the operator's browser | Needs its own login, and breaks on SSO/MFA/device checks |
| Where it runs | The machine already trusted to open the CRM | A server or a second browser profile that must also be trusted with credentials |
| Gmail access | `chrome.identity` OAuth, no password stored | Same OAuth, but you must store and refresh the token yourself |
| Human in the loop | Native: fill the form, let a person eyeball it and click submit | Awkward: headless by default, nobody is watching |
| Ops cost | Load unpacked / push to the Web Store | A host, a scheduler, a browser install, monitoring |
| Fragility | Selector config | Selector config *and* session management |

Where Playwright wins is **unattended, server-side, high volume** — nobody logged
in, hundreds of approvals a night. If you get there, the port is cheap by design:
`settings.crm` and the fill/search logic in `crm-content.js` carry over almost
verbatim, and `parse.js` runs in node already. Treat that as a later mode, not
the starting point.

## Pipeline

`runOnce()` in `src/background/pipeline.js`:

1. **Build the query.** `{from:a@x from:*@y} <extra terms> -label:"CRM/Processed"`.
   With no enabled sender it throws instead of scanning the mailbox — the
   allowlist is a hard gate, not a convenience filter.
2. **List + fetch** up to `maxPerRun` messages, decoding MIME parts as UTF-8
   (Arabic subject lines and names survive intact).
3. **Re-check the sender** on the fetched message. The Gmail query is a filter,
   not a guarantee; this second check is what decides whether patient data is
   touched at all.
4. **Parse** to a record. Missing a required field ⇒ `parse_failed`, with the
   missing list, the warnings, and the email text kept on the job for diagnosis.
   Nothing is written to the CRM.
5. **Read the verdict.** A letter that denies the treatment — or that carries no
   verdict wording at all — ends at `not_approved` and never reaches the CRM.
   See *Approved or not* below.
6. **Search the CRM by identifier.** `crm.lookupFields` lists the fields to try
   in order (`patientId`, then `nationalId`), and the first one the letter
   actually carried becomes the search key — Clalit letters identify the patient
   only by ת.ז. See *Finding the patient* below for how a result is verified.
   Found ⇒ `exists`, nothing is created.
7. **Create.** Fill every mapped field, highlight what was typed, then either
   click submit (`autoSubmit` on, `dryRun` off) or stop at `needs_review` for a
   human to check and click.
8. **Label the message** `CRM/Processed` so the next sweep skips it.

### Statuses

`pending → parsing → parse_failed | not_approved | searching → exists | creating → needs_review | created | failed | skipped`

`exists`, `created`, `not_approved`, and `skipped` are terminal. Everything else is retryable
from the status page, and a retry re-runs from step 2.

### Idempotency

Three independent guards, because double-creating a patient is expensive:

- the Gmail `-label:"CRM/Processed"` clause,
- the job store (terminal jobs are never re-processed),
- the CRM search-before-create itself.

## Failure handling

Every transition appends a timeline entry to the job — `{at, step, …detail}` —
so the status page can answer "what happened to this email" without guesswork.
Failures carry a `stage` (`gmail`, `parse`, `permission`, `search`, `fill`,
`submit`, `confirm`, `timeout`) and a human-readable reason, e.g.:

- *"Missing required field(s): patientId"*
- *"No form fields could be filled — the selectors in Options do not match this page."*
- *"CRM rejected the form: National ID already registered"*
- *"Submitted, but neither a success nor an error banner appeared. Verify in the CRM before re-running."*

That last one is deliberately not treated as success: the extension refuses to
label the email processed when it cannot confirm the write.

Desktop notifications fire on failure (configurable) and optionally on success.

## Approved or not

The verdict is almost never a labelled field — it is a sentence: `אושרה הפעולה`,
`The following request has been APPROVED`. So it is detected by phrase, with two
rules that matter more than the patterns themselves:

1. **Denials are tested first.** Every denial phrase contains an approval phrase
   inside it — `לא אושר` contains `אושר`, `not approved` contains `approved`. The
   ordering, not the regex, is what makes this correct.
2. **Verdict-free labels are stripped first.** `כמות מאושרת` (*approved
   quantity*) and `קוד שירות ספק מאושר` (*approved provider service code*)
   contain approval wording but state no verdict. Without removing them, any
   letter carrying a session count would read as approved. `NEUTRAL_PHRASES` in
   `rules.js` is where you add more.

An undetectable verdict is `unknown`, which is treated as **not approved** —
the letter is flagged for a human rather than guessed at. Every job records the
status and the exact line it matched on, so the status page can show *why* a
letter was judged approved.

## Finding the patient

ClinicLicks has no public API, but its search bar is backed by a JSON typeahead
endpoint that the extension can call from inside the CRM's own tab:

```
GET /{tenant}/manager/PatientDataForSearchBar/{clinicGuid}?searchBy=name&term=229007349

[]                                                    -> no such patient
[{"value":"<name> | <ת.ז> | <phone>",
  "PatientId":"<crm internal id>","Type":"Patient"}]   -> candidate rows
```

This is much better than scraping a results page: no navigation, no selectors,
and `[]` is an unambiguous "create this patient". Three details make it safe.

**The fetch runs in the page, not in the worker.** The content script issues it
with `credentials: 'same-origin'`, so the CRM's session cookie is sent as a
first-party request. The service worker cannot do this — its origin is
`chrome-extension://`, so a `SameSite=Lax` session cookie is dropped and the CRM
answers with its login page instead of data.

**A 200 with HTML is a failure, not an empty result.** A logged-out session
redirects to a login page, which would otherwise parse as "no patient found" and
silently create duplicates. Any response that starts with `<` is reported as an
expired session.

`searchBy` is always `name`: the clinic confirmed that id lookups resolve
through it, and that a missing patient returns `[]`.

**Every lookup must miss before a patient counts as missing.** A create is
triggered by *no results*, so a single failed lookup is the one thing that can
produce a duplicate patient. Each identifier is therefore searched in three
forms — as printed (`123456789-1`), digits only (`1234567891`), and the first 9
digits, the length of an Israeli ת.ז — and every one must come back empty. A
match found only on the shortened form is reported as a warning for a human to
confirm.

**A returned row is a candidate, never a confirmation.** The endpoint does a
CONTAINS match over a display string concatenating name, ת.ז and phone — the
observed data proves it, since `term=229007349` matched while the longer
`term=22900734911` did not. So `229007349` also appears inside the id
`1229007349` and inside the phone `0522900734`. `src/crm/match.js` therefore
accepts a row only when the identifier equals a **whole numeric token** of the
display string, and treats two exact matches as `ambiguous` — a duplicate in the
CRM stops the job rather than picking one. That module is pure and carries 13
tests, because attaching an approval to the wrong patient is the worst thing
this tool can do.

When a patient is found, the row's `PatientId` — the CRM's internal id — is kept
on the job. That is the handle a future "add this approval to the existing
patient" step needs.

`crm.search.mode` switches between this (`api`) and the selector-based results
page (`dom`) for a CRM with no such endpoint.

## Parsing strategy

Label-driven, not positional. Approval emails vary between senders but nearly
always print `Label: value`. `src/parser/rules.js` maps canonical fields to label
aliases (English and Arabic); onboarding a new sender is usually an alias, added
from the Options page without touching code. Layouts handled:

- `Label: value` lines,
- several pairs on one line (`Patient ID: 4471   DOB: 12/03/1990`),
- a label cell and its value cell side by side (`שם:⇥אבי כהן`),
- **aligned header/value tables**, where a row of bare label cells is followed by
  rows of values lining up one-for-one — the Clalit service table. Multiple value
  rows under one header all land in `record.services`; the first also fills the
  top-level `treatment` / `treatmentCode`,
- HTML tables (cells become tab-separated text),
- a bare label with the value on the following line,
- wrapped multi-line values for `treatment` and `notes`.

A cell printed as `-`, `N/A` or `ללא` counts as empty, so a placeholder column
(`קוד שירות ספק מאושר: -`) never overwrites the real value in a column that maps
to the same field.

Quoted replies and signatures are cut before parsing, so a forwarded thread can
never resurrect an older patient's id. Values are normalised: dates to
`YYYY-MM-DD` (with a configurable day/month-first hint), Arabic-Indic digits to
ASCII, phones to `+digits`, gender to `male`/`female`, session counts to
integers, names split into first/last only when explicit fields are absent.

**RTL specifics.** Bidi control characters (LRM/RLM, embeddings, isolates) are
stripped from every value — Hebrew and Arabic mail is full of them. Bidi
reordering also leaves a stray dot in front of Hebrew labels (`.ת.ז` for `ת.ז`),
so leading and trailing dots are removed from labels while internal ones are
kept. An Israeli ת.ז that fails its check digit produces a **warning**, not a
failure: a typo would create a duplicate patient, but plenty of legitimate ids
are foreign or redacted.

Anything unparseable becomes a warning on the job rather than a silent `null`.

## Privacy and safety

This tool handles patient data. The design keeps that in mind:

- **Least scope.** `gmail.readonly` plus `gmail.modify` *only* to apply the
  processed label. No send, no delete.
- **Least reach.** The CRM host permission is optional and granted per-origin
  from the Options page; `<all_urls>` is never requested at install.
- **No third party.** Nothing leaves the browser except calls to
  `gmail.googleapis.com` and the CRM itself. There is no backend, no analytics.
- **Local storage only.** `chrome.storage.local` (not `sync`) holds jobs, which
  include parsed patient details; capped at 500 jobs and clearable from the
  status page. Consider clearing routinely, or reducing what the job keeps, if
  your jurisdiction's rules require it.
- **Dry run by default.** The extension ships refusing to submit anything.

Before production use, check this against your local rules (HIPAA / GDPR / the
Saudi PDPL, as applicable): a browser extension that reads clinical mail and
writes to a clinical system is in scope for them, and the answers depend on your
organisation, not on this code.

## Testing without saving anything

The extension ships unable to save: `dryRun: true` and `autoSubmit: false`.
`shouldSubmit()` requires **three** independent conditions before a click — not
a dry run, autoSubmit on, and a submit selector configured — so no single wrong
setting can cause an unintended write. A test asserts the shipped defaults
cannot save.

The **Trial run** page (`src/ui/tryout.html`, linked from the popup) walks the
real pipeline over pasted email text, with no Gmail account, no job record, and
no possibility of a save — its fill step passes `dryRun: true` literally rather
than reading it from settings. Three steps, in increasing order of reach:

1. **Parse only** — nothing outside the extension is touched. Shows the verdict
   and the line it matched on, every parsed field, and any warnings.
2. **Parse + look up** — adds the CRM search, which is read-only. Shows each
   lookup attempt and its row count, so a "would be created" can be checked
   against what the CRM actually returned.
3. **Parse + look up + fill** — types into the new-patient form and leaves it on
   screen with each filled field outlined. Close the tab and nothing is written.

This is the fastest way to onboard a new sender: paste a letter, see which
labels were missed, add aliases in Options, paste again.

## Setup

1. **Google Cloud**: create a project, enable the Gmail API, configure the OAuth
   consent screen, create an OAuth **Chrome Extension** client id.
2. Load the extension unpacked (`chrome://extensions` → Developer mode) to get
   its extension id, register that id with the OAuth client, and paste the client
   id into `manifest.json` → `oauth2.client_id`.
3. Options → add the approval sender(s) → **Test Gmail access**.
4. Options → set the CRM origin and URLs → **Grant CRM access**.
5. Open the CRM's new-patient form, then Options → **Test selectors** and fix
   anything reported missing.
6. Run a sweep with **dry run** on; check the filled form and the status page.
7. Only then turn dry run off, and turn on auto-submit if you want it hands-free.

Publishing to the Web Store with `gmail.readonly` requires Google's restricted
scope review (a security assessment for a public listing). Private distribution
inside a Google Workspace org avoids that — usually the right route for a clinic.

## Known limits

- The search endpoint is an internal, undocumented one: it can change without
  notice. Failures are loud (non-JSON, wrong shape, HTTP error all stop the job),
  never silent.
- Selector-based form filling breaks when the CRM's markup changes. **Test
  selectors** in Options is the fast diagnosis; failures are loud, not silent.
- The CRM tab must be logged in; a session timeout surfaces as a search or fill
  failure.
- The `-1` suffix on the printed ת.ז is not understood: it is searched for as
  printed, as bare digits, and truncated to 9. If it turns out to encode
  something specific (a family member index, a check digit), the variant list in
  `identifierVariants` should be narrowed to match.
- Patient matching is by a single identifier (patient id, else national id).
  Matching on name+DOB is a natural next step but needs a de-duplication policy
  first.
- When a patient already exists, the approval is **not** recorded against them —
  the job stops at `exists`. Appending the treatment and session count to an
  existing patient is the top roadmap item.
- Attachments (PDF approval letters) are not read; only the email body is.
- MV3 service workers are evicted when idle. `chrome.alarms` restarts them, so
  the minimum practical poll interval is one minute.

## Roadmap

1. Update-on-exists: append the approved treatment and session count to a
   patient the CRM already has, instead of stopping at `exists`.
2. Per-sender parser profiles, chosen by From address (a Clalit profile, a
   Maccabi profile, …) rather than one merged alias list.
3. Attachment/PDF parsing for senders who put the details in the letter.
4. An "unattended" Playwright runner sharing `parse.js` and the selector config.
