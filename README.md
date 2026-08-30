# Treatment Approval → CRM

Chrome extension (MV3) that reads treatment-approval emails from Gmail, parses the
patient details out of the message text, looks the patient up in a CRM **by
patient id or national id**, and creates them by filling the CRM's own web form
when they are missing — for CRMs with no public API.

Targets **ClinicLicks**: patient lookup calls the CRM's own JSON search endpoint
from inside its tab (session cookie included), so an empty response is a
reliable "create this patient".

Parses English, Hebrew and Arabic letters. From a Clalit
(שרותי בריאות כללית) approval it pulls the name, the ת.ז, the treatment and its
service code, the approved session count, and whether the letter approves or
denies — a **denied or verdict-less letter never reaches the CRM**.

- Only mail from an explicit **sender allowlist** is ever read.
- Every email gets a **job** with a step-by-step timeline, so a failure says
  which step broke and why.
- Ships in **dry run**: forms are filled and left for a human to submit.

Full architecture, failure taxonomy, privacy notes and setup: **[docs/DESIGN.md](docs/DESIGN.md)**.

## Layout

```
manifest.json
src/
  background/
    service-worker.js   alarms + message router for the UI
    gmail.js            Gmail REST client (OAuth via chrome.identity)
    crm.js              drives the CRM tab: navigate, inject, message
    pipeline.js         email → parse → search → create, with job state
  parser/               PURE: no chrome, no DOM — unit tested under node
      parse.js            labels, aligned tables, approve/deny verdict
    rules.js            label aliases (en/he/ar) + verdict phrases
    normalize.js        dates, RTL digits, phones, ת.ז check digit
  crm/
    match.js            PURE: verifies a search hit is really this patient
    submit.js           PURE: saved, rejected, or unconfirmed?
  content/
    crm-content.js      runs in the CRM tab: same-origin fetch, fill, submit
  common/
    settings.js         schema + defaults + sender allowlist logic
    jobs.js             per-email job store
  ui/
    popup / status / options / tryout (trial run over pasted text)
tests/
  parse.test.mjs        30 tests over tests/fixtures/* (incl. a Clalit letter)
  match.test.mjs        18 tests on CRM search-result verification
  submit.test.mjs       12 tests on the save verdict and the save gate
```

## Testing it without saving anything

The extension ships unable to save (`dryRun: true`, `autoSubmit: false`), and a
save needs three independent conditions to line up — a test asserts the shipped
defaults cannot write.

Open the popup → **Trial run**, click *Load the sample Clalit letter*, and walk
the three steps: parse only (touches nothing), parse + CRM lookup (read-only),
parse + lookup + fill (types into the form and leaves it for you; close the tab
and nothing is written). No Gmail account is needed for any of it, so this works
before OAuth is set up.

## Getting started

```bash
npm test          # runs the parser suite — no dependencies, node 18+
```

Then load it in Chrome: `chrome://extensions` → Developer mode → **Load
unpacked** → this folder. Set up OAuth and the CRM selectors by following
[the setup steps in the design doc](docs/DESIGN.md#setup).

## What you must fill in

| Where | What |
|---|---|
| `manifest.json` → `oauth2.client_id` | Your Google Cloud OAuth **Chrome Extension** client id |
| Options → Gmail | The approval sender(s) and any extra search terms |
| Options → CRM | Origin, search URL, new-patient URL, the lookup field order, and one CSS selector per field |
| Options → CRM search endpoint | The tenant slug and clinic GUID, if not `albtof` |
| `src/parser/rules.js` (or Options → label aliases) | Any labels your senders use that aren't covered |
| `tests/fixtures/` | Real (de-identified) approval emails, so the parser is tested against your actual layouts |

Search and creation are both wired to the real ClinicLicks system (`albtof`
tenant). Verify search with **Test patient search** in Options, and the form
with **Test selectors** on an open `/patient/new/` page.

Four fields are filled — שם פרטי, שם משפחה, ת.ז/מספר מזהה, טלפון מטופל/ת — and
nothing else on the form is touched. Saving (שמירה) is wired but off: the
extension ships in dry run, filling the form and leaving it for a human. A save
counts as successful only when the CRM leaves the new-patient page and shows no
validation error; anything else becomes `needs_review`, never `created`.
