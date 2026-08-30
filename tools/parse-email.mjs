#!/usr/bin/env node
// Turns an email body into the patient JSON a recipe expects.
// Field patterns live in a config file so you can adjust them without code:
//
//   node tools/parse-email.mjs email.txt --map config/email-map.json
//
// email-map.json example:
// { "firstName": "First name:\\s*(.+)", "phone": "(?:Phone|Mobile):\\s*([0-9+ ]+)" }

import fs from 'node:fs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const mapPath = args[args.indexOf('--map') + 1];
if (!file || !args.includes('--map')) {
  console.error('usage: node tools/parse-email.mjs <email.txt> --map <email-map.json>');
  process.exit(1);
}

const text = fs.readFileSync(file, 'utf8');
const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));

const out = {};
const missing = [];
for (const [field, pattern] of Object.entries(map)) {
  const m = text.match(new RegExp(pattern, 'i'));
  if (m) out[field] = (m[1] ?? m[0]).trim();
  else missing.push(field);
}

if (missing.length) console.error(`# not found in email: ${missing.join(', ')}`);
console.log(JSON.stringify(out, null, 2));
