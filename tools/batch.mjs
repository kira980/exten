#!/usr/bin/env node
// Runs one recipe over many patients. Dry by default: nothing is sent unless
// you pass --go.
//
//   node tools/batch.mjs recipes/create-patient.json patients.csv
//   node tools/batch.mjs recipes/create-patient.json patients.json --go \
//        --header "Cookie: session=..." --log runs/2026-11-26.jsonl --delay 800
//
// The log is JSON Lines, one row per patient. Re-running with the same --log
// skips patients already logged as ok, so an interrupted run resumes instead
// of creating duplicates.

import fs from 'node:fs';
import path from 'node:path';
import { buildRequest, test } from './lib/template.mjs';

const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(`--${n}`);

const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { if (!['go', 'stop-on-error'].includes(args[i].slice(2))) i++; continue; }
  positional.push(args[i]);
}
const [recipePath, dataPath] = positional;
if (!recipePath || !dataPath) {
  console.error('usage: node tools/batch.mjs <recipe.json> <patients.csv|patients.json> [--go] [--header "K: V"]... [--log f.jsonl] [--delay ms] [--key field] [--stop-on-error]');
  process.exit(1);
}

const go = flag('go');
const stopOnError = flag('stop-on-error');
const delay = Number(opt('delay', 500));
const logPath = opt('log');
const keyField = opt('key');

const extraHeaders = {};
args.forEach((a, i) => {
  if (a === '--header') {
    const raw = args[i + 1] || '';
    const idx = raw.indexOf(':');
    if (idx > 0) extraHeaders[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  }
});

const recipe = JSON.parse(fs.readFileSync(recipePath, 'utf8'));

// ---- input ------------------------------------------------------------
function parseCsv(text) {
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const header = (rows.shift() || []).map((h) => h.trim());
  return rows
    .filter((r) => r.some((c) => c.trim() !== ''))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const rawInput = fs.readFileSync(dataPath, 'utf8');
let patients = path.extname(dataPath).toLowerCase() === '.csv'
  ? parseCsv(rawInput)
  : JSON.parse(rawInput);
if (!Array.isArray(patients)) patients = [patients];

// ---- resume -----------------------------------------------------------
const rowKey = (p, i) => (keyField && p[keyField]) || p.phone || p.email || p.mrn || `row${i + 1}`;
const done = new Set();
if (logPath && fs.existsSync(logPath)) {
  for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r.ok) done.add(r.key); } catch (_) {}
  }
  if (done.size) console.log(`# resuming: ${done.size} already done in ${logPath}`);
}
if (logPath) fs.mkdirSync(path.dirname(logPath), { recursive: true });

const writeLog = (rec) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(rec) + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!go) console.log('# DRY RUN - nothing is sent. Add --go when the output looks right.\n');

let okCount = 0, failCount = 0, skipCount = 0;

for (let i = 0; i < patients.length; i++) {
  const patient = patients[i];
  const key = rowKey(patient, i);
  if (done.has(key)) { skipCount++; console.log(`[${i + 1}/${patients.length}] ${key}: already done, skipping`); continue; }

  const ctx = { patient, steps: {} };
  let rowOk = true;
  const steps = [];

  for (const step of recipe.steps || []) {
    if (step.skipIf && test(step.skipIf, ctx)) { steps.push({ step: step.name, skipped: true }); continue; }
    const { url, init } = buildRequest(step, ctx, extraHeaders);

    if (!go) {
      console.log(`[${i + 1}/${patients.length}] ${key}  ${init.method} ${url}`);
      if (init.body) console.log(`    ${init.body}`);
      steps.push({ step: step.name, dry: true });
      continue;
    }

    let res, text;
    try {
      res = await fetch(url, init);
      text = await res.text();
    } catch (err) {
      console.error(`[${i + 1}/${patients.length}] ${key}  ${step.name}: ${err}`);
      steps.push({ step: step.name, error: String(err) });
      rowOk = false;
      break;
    }
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    ctx.steps[step.name] = json != null ? json : text;
    steps.push({ step: step.name, status: res.status, body: text.slice(0, 500) });
    console.log(`[${i + 1}/${patients.length}] ${key}  ${step.name}: ${res.status}`);

    if (step.stopIf && test(step.stopIf, ctx)) { steps.push({ step: step.name, stopped: true }); break; }
    if (step.failUnlessOk !== false && !res.ok) { rowOk = false; break; }
  }

  if (go) {
    rowOk ? okCount++ : failCount++;
    writeLog({ at: new Date().toISOString(), key, ok: rowOk, steps });
    if (!rowOk && stopOnError) { console.error('# stopping: --stop-on-error and this row failed'); break; }
    if (i < patients.length - 1) await sleep(delay);
  }
}

if (go) {
  console.log(`\n# done: ${okCount} ok, ${failCount} failed, ${skipCount} skipped${logPath ? ` (log: ${logPath})` : ''}`);
  if (failCount) process.exitCode = 1;
} else {
  console.log(`\n# ${patients.length} row(s) would run. Add --go to send.`);
}
