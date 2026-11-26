# CRM Traffic Recorder

The CRM has no API, so we make one out of what the CRM's own web UI already
does. This repo has three parts:

1. **A Chrome extension** that records the real XHR/fetch/form traffic the CRM
   makes while you create or search a patient — including request and response
   bodies, which a devtools HAR export does not reliably give you.
2. **`tools/analyze.mjs`**, which reads a recording plus the values you typed
   into the form and tells you which endpoint and which payload field maps to
   which patient field. It emits a draft *recipe*.
3. **A recipe runner**, in the extension popup (uses your live browser session)
   and in `tools/replay.mjs` (for token/cookie auth), that performs
   search-then-create for a new patient without touching the UI.

Plus `tools/parse-email.mjs`, which turns a referral email into the patient
JSON a recipe consumes — the last link in the "email arrives → patient exists"
chain.

## Before you start

Only record traffic on a CRM account you are authorised to use, and check
whether your agreement with the CRM vendor allows automated requests. Captures
contain real patient data and session tokens: they are ignored by
`.gitignore`, keep them that way, and delete them when you are done.

## 1. Install the extension

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select this repository folder.
3. Pin "CRM Traffic Recorder" to the toolbar.

It hooks `fetch`, `XMLHttpRequest`, form submits, WebSocket frames and
server-sent events at `document_start` in the page's own JS context, so it sees the payload before it is encrypted and the
response after it is decrypted. It never sends anything anywhere — everything
stays in `chrome.storage.local` until you export it.

## 2. Record the two actions

Use a scratch/test patient with **distinctive values** — that is what makes the
analysis step work. `Zzqq Testpatient`, phone `0790000001`, DOB `1990-04-05`
beats `John Smith`.

1. Open the CRM, log in, navigate to the patient screen.
2. Open the popup, type the label `search-patient`, click **Start recording**.
3. Search for a patient that exists, then search for one that does not (both
   answers matter — that is how the recipe learns to tell "already there" from
   "not there").
4. Change the label to `create-patient` (the label is stamped on every request
   from that moment), then fill in the form and save.
5. **Stop recording** → **Export JSON**. Keep "Redact auth headers" ticked if
   you are going to share the file; untick it only for a capture that stays on
   your machine.

Save the file into `captures/`.

Click any row in the captured list to expand it — the list truncates long paths
to fit, so the full URL and the request/response bodies live in that detail
panel. If a URL looks like it has no search text in it, expand it before
concluding that; a trailing query string is the usual answer.

## 3. Analyse it

Write down exactly what you typed:

```json
// captures/values.json
{ "firstName": "Zzqq", "lastName": "Testpatient", "phone": "0790000001", "dob": "1990-04-05" }
```

```bash
node tools/analyze.mjs captures/crm-capture-*.json --values captures/values.json
```

It filters out analytics noise, ranks every request by how many of your known
values it carries, prints the JSON path of each match, and drafts a recipe:

```
POST /api/v2/patients  -> 201  [create-patient]  matches: 4
    firstName        body: person.given_name
    lastName         body: person.family_name
    phone            body: contact.mobile
    dob              body: birth_date
```

Restrict it to one action and save the draft:

```bash
node tools/analyze.mjs captures/crm-capture-*.json --values captures/values.json \
  --label create-patient --emit recipes/create-patient.json
```

Try it on the bundled example first:

```bash
node tools/analyze.mjs examples/sample-capture.json --values examples/sample-values.json
```

## 4. Turn the drafts into one recipe

A recipe is a list of steps run in order, with `{{patient.field}}` placeholders
and each step's parsed response available to later steps as
`{{steps.<name>.<path>}}`. See `recipes/example-search-then-create.json`:

```json
{
  "steps": [
    { "name": "search", "method": "GET",
      "url": "https://crm.example.com/api/patients?q={{patient.phone}}",
      "stopIf": { "path": "steps.search.total", "op": ">", "value": 0 } },
    { "name": "create", "method": "POST",
      "url": "https://crm.example.com/api/patients",
      "bodyType": "json",
      "body": { "first_name": "{{patient.firstName}}", "mobile": "{{patient.phone}}" } }
  ]
}
```

Step fields: `name`, `method`, `url`, `headers`, `bodyType` (`json` | `form`),
`body`, `skipIf`, `stopIf`, `failUnlessOk` (default `true`).
Conditions take `path`, `op` (`==` `!=` `>` `<` `exists` `empty` `nonempty`)
and `value`. `stopIf` on the search step is the dedupe guard: if the patient is
already there, the create step never runs.

Things to fix in the draft by hand: values that came out hardcoded but are
really per-patient, IDs the CRM generated (`clinic_id`, tenant ids — usually
keep them), and anything the analyzer redacted.

## 4b. Shortcut: skip the extension entirely

If you can already see the request in DevTools, you do not need to record it.
Network tab → right-click the request → **Copy** → **Copy as cURL**, paste it
into a file, then:

```bash
node tools/from-curl.mjs req.txt --name create-patient \
  --values captures/values.json --emit recipes/create-patient.json
```

It strips the cookie/authorization headers (and tells you which it dropped),
keeps the ones that matter like `x-csrf-token` and `x-requested-with`, and
reports any value it could **not** find in the request — which is itself useful,
because it means that field goes somewhere else.

## 5. Run it

**From the browser (preferred).** The popup's *Replay a recipe* section paste
the recipe and a patient JSON, then run it on the active CRM tab. Requests go
out from the page with your existing session, so cookies, CSRF tokens and
same-origin rules all just work. Test against a scratch patient first.

Paste a single object to do one patient, or a JSON **array** to do many — they
run one at a time, in order, with the result of each shown as it finishes.

**From Node**, when the CRM accepts an auth header you can supply:

```bash
node tools/replay.mjs recipes/create-patient.json patient.json --dry
node tools/replay.mjs recipes/create-patient.json patient.json \
  --header "Cookie: session=..." --header "X-CSRF-Token: ..."
```

`--dry` prints exactly what would be sent without sending it. Always start there.

## 6. Many patients at once

`tools/batch.mjs` runs one recipe over a CSV or a JSON array. **It sends
nothing without `--go`:**

```bash
# shows every request it would send, sends none of them
node tools/batch.mjs recipes/create-patient.json patients.csv

# for real, with a log
node tools/batch.mjs recipes/create-patient.json patients.csv --go \
  --header "Cookie: session=..." --log runs/today.jsonl --delay 800
```

The CSV header row supplies the field names, so `firstName,lastName,phone,dob`
feeds `{{patient.firstName}}` and friends.

The log is JSON Lines, one row per patient. Point a re-run at the same `--log`
and rows already recorded as ok are skipped, so an interrupted run resumes
rather than creating everyone twice. `--delay` spaces the requests out;
`--stop-on-error` halts on the first failure instead of carrying on.

Duplicate protection comes from two places and you want both: the `stopIf` on
the search step (the CRM's own answer about whether the patient exists) and the
resume log (what this tool already did).

## 7. From an email

```bash
cp config/email-map.example.json config/email-map.json   # then tune the regexes
node tools/parse-email.mjs referral.txt --map config/email-map.json > patient.json
node tools/replay.mjs recipes/create-patient.json patient.json --dry
```

The map is `field -> regex`, first capture group wins. Once a real referral
email is in hand the patterns can be tightened to its actual layout.

## What is not built yet

- Mailbox polling (IMAP/Gmail) to trigger this automatically. That is a small
  script once the recipe is proven, and it should keep a human confirmation
  step in the loop before creating a patient record.
- Re-login handling. If the CRM session expires the replay fails with a 401/302
  rather than re-authenticating; running from the extension while logged in
  sidesteps this.

## Layout

```
manifest.json            extension manifest (MV3)
src/injected.js          MAIN-world hooks for fetch / XHR / form submit + recipe runner
src/content.js           bridge between page and extension
src/background.js        entry storage
src/popup.*              record / export / replay UI
tools/analyze.mjs        capture -> endpoint report + draft recipe
tools/from-curl.mjs      DevTools "Copy as cURL" -> recipe
tools/replay.mjs         run one recipe from Node
tools/batch.mjs          run a recipe over a CSV/JSON list, with resume
tools/parse-email.mjs    email -> patient JSON
tools/lib/template.mjs   shared placeholder + condition engine
recipes/                 your recipes (one example included)
captures/                recordings - gitignored
```

## Send me

Export a capture with **create patient** and **search patient** labelled, plus
the `values.json` of what you typed, and I can finish the real recipe from it.
Redact the auth headers before sharing, and replace real patient details with a
test patient's.
