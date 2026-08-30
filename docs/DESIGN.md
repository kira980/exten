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
5. **Search the CRM by patient id.** An *exact* id match (after stripping
   punctuation) counts as found — a substring match would attach a treatment to
   the wrong patient, the worst failure this tool can have. Found ⇒ `exists`,
   nothing is created.
6. **Create.** Fill every mapped field, highlight what was typed, then either
   click submit (`autoSubmit` on, `dryRun` off) or stop at `needs_review` for a
   human to check and click.
7. **Label the message** `CRM/Processed` so the next sweep skips it.

### Statuses

`pending → parsing → parse_failed | searching → exists | creating → needs_review | created | failed | skipped`

`exists`, `created`, and `skipped` are terminal. Everything else is retryable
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

## Parsing strategy

Label-driven, not positional. Approval emails vary between senders but nearly
always print `Label: value`. `src/parser/rules.js` maps canonical fields to label
aliases (English and Arabic); onboarding a new sender is usually an alias, added
from the Options page without touching code. Layouts handled:

- `Label: value` lines,
- several pairs on one line (`Patient ID: 4471   DOB: 12/03/1990`),
- HTML tables (cells become tab-separated text),
- a bare label with the value on the following line,
- wrapped multi-line values for `treatment` and `notes`.

Quoted replies and signatures are cut before parsing, so a forwarded thread can
never resurrect an older patient's id. Values are normalised: dates to
`YYYY-MM-DD` (with a configurable day/month-first hint), Arabic-Indic digits to
ASCII, phones to `+digits`, gender to `male`/`female`, names split into
first/last only when explicit fields are absent.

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

- Selector-based automation breaks when the CRM's markup changes. **Test
  selectors** in Options is the fast diagnosis; failures are loud, not silent.
- The CRM tab must be logged in; a session timeout surfaces as a search or fill
  failure.
- Patient matching is by patient id only. Matching by national id or by
  name+DOB is a natural next step but needs a de-duplication policy first.
- Attachments (PDF approval letters) are not read; only the email body is.
- MV3 service workers are evicted when idle. `chrome.alarms` restarts them, so
  the minimum practical poll interval is one minute.

## Roadmap

1. Per-sender parser profiles, chosen by From address.
2. Update-on-exists: append the new approval to a patient already in the CRM.
3. Attachment/PDF parsing for senders who put the details in the letter.
4. An "unattended" Playwright runner sharing `parse.js` and the selector config.
