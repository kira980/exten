#!/usr/bin/env node
// Runs a recipe from Node. Works only if the CRM accepts a header/cookie you
// can supply yourself (bearer token, session cookie). If the CRM's auth is
// tied to the browser session, run the recipe from the extension popup instead.
//
//   node tools/replay.mjs recipes/create-patient.json patient.json \
//        --header "Cookie: session=..." --header "X-CSRF-Token: ..." [--dry]

import fs from 'node:fs';
import { buildRequest, test } from './lib/template.mjs';

const args = process.argv.slice(2);
const positional = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--header'));
const [recipePath, dataPath] = positional;
const dry = args.includes('--dry');
const extraHeaders = {};
args.forEach((a, i) => {
  if (a === '--header') {
    const raw = args[i + 1] || '';
    const idx = raw.indexOf(':');
    if (idx > 0) extraHeaders[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  }
});

if (!recipePath) {
  console.error('usage: node tools/replay.mjs <recipe.json> <patient.json> [--header "K: V"]... [--dry]');
  process.exit(1);
}

const recipe = JSON.parse(fs.readFileSync(recipePath, 'utf8'));
const patient = dataPath ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : {};

const ctx = { patient, steps: {} };

for (const step of recipe.steps || []) {
  if (step.skipIf && test(step.skipIf, ctx)) {
    console.log(`- ${step.name}: skipped (skipIf)`);
    continue;
  }
  const { url, init } = buildRequest(step, ctx, extraHeaders);

  if (dry) {
    console.log(`\n--- ${step.name} (dry run) ---`);
    console.log(init.method, url);
    console.log(init.headers);
    if (init.body) console.log(init.body);
    continue;
  }

  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  ctx.steps[step.name] = json != null ? json : text;
  ctx[step.name] = ctx.steps[step.name];
  console.log(`- ${step.name}: ${res.status} ${res.statusText}`);
  if (text) console.log(text.slice(0, 2000));

  if (step.stopIf && test(step.stopIf, ctx)) {
    console.log(`- ${step.name}: stopping (stopIf matched)`);
    break;
  }
  if (step.failUnlessOk !== false && !res.ok) {
    console.error(`- ${step.name}: aborting, HTTP ${res.status}`);
    process.exitCode = 1;
    break;
  }
}
