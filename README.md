# Treatment Approval → CRM

Chrome extension (MV3) that reads treatment-approval emails from Gmail, parses the
patient details out of the message text, looks the patient up in a CRM **by
patient id or national id**, and creates them by filling the CRM's own web form
when they are missing — for CRMs with no API.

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
  content/
    crm-content.js      runs in the CRM tab: search, fill, submit
  common/
    settings.js         schema + defaults + sender allowlist logic
    jobs.js             per-email job store
  ui/
    popup / status / options
tests/
  parse.test.mjs        27 tests over tests/fixtures/* (incl. a Clalit letter)
```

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
| `src/parser/rules.js` (or Options → label aliases) | Any labels your senders use that aren't covered |
| `tests/fixtures/` | Real (de-identified) approval emails, so the parser is tested against your actual layouts |

The default selectors point at `crm.example.com` and will match nothing — that is
intentional; **Test selectors** in Options tells you exactly which ones are wrong.
