#!/usr/bin/env node
// Turns a cURL command into a recipe step. In Chrome DevTools: Network tab,
// right-click the request -> Copy -> Copy as cURL. Paste it into a file.
//
//   node tools/from-curl.mjs req.txt --name create-patient \
//        --values values.json --emit recipes/create-patient.json
//
// Auth headers (cookie, authorization, csrf) are stripped and listed, because
// the browser replay re-supplies them from your live session and a recipe file
// is not a place to keep a session token.

import fs from 'node:fs';
import { templatize } from './lib/template.mjs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !args.includes('--' + a));
const opt = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };

if (!file) {
  console.error('usage: node tools/from-curl.mjs <curl.txt> [--name N] [--values v.json] [--prefix patient] [--emit out.json]');
  process.exit(1);
}

const raw = fs.readFileSync(file, 'utf8');
const values = opt('values') ? JSON.parse(fs.readFileSync(opt('values'), 'utf8')) : {};
const prefix = opt('prefix', 'patient');

// ---- shell-ish tokenizer (handles '...', "...", \ line continuations) ----
function tokenize(src) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < src.length) { cur += src[++i]; continue; }
      if (c === quote) { quote = null; continue; }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === '\\' && (src[i + 1] === '\n' || src[i + 1] === '\r')) { while (/[\r\n]/.test(src[i + 1] || '')) i++; continue; }
    if (c === '^' && /[\r\n]/.test(src[i + 1] || '')) { while (/[\r\n]/.test(src[i + 1] || '')) i++; continue; } // Windows cmd
    if (/\s/.test(c)) {
      if (cur || started) { out.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += c;
    started = true;
  }
  if (cur || started) out.push(cur);
  return out;
}

const tokens = tokenize(raw.trim().replace(/^\s*curl\s+/, ''));

const DROP_HEADERS = /^(cookie|authorization|set-cookie|proxy-authorization|content-length|host|connection|accept-encoding|sec-|if-none-match|if-modified-since|priority|cache-control|pragma|te|upgrade-insecure-requests)/i;
const headers = {};
const dropped = [];
let url = null;
let method = null;
let body = null;
const bodyParts = [];

for (let i = 0; i < tokens.length; i++) {
  const t = tokens[i];
  if (t === '-H' || t === '--header') {
    const h = tokens[++i] || '';
    const idx = h.indexOf(':');
    if (idx > 0) {
      const k = h.slice(0, idx).trim();
      const v = h.slice(idx + 1).trim();
      if (DROP_HEADERS.test(k)) dropped.push(k);
      else headers[k.toLowerCase()] = v;
    }
  } else if (t === '-X' || t === '--request') {
    method = (tokens[++i] || '').toUpperCase();
  } else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '--data-ascii') {
    bodyParts.push(tokens[++i] || '');
  } else if (t === '--data-urlencode') {
    bodyParts.push(tokens[++i] || '');
  } else if (t === '-b' || t === '--cookie') {
    dropped.push('cookie');
    i++;
  } else if (t === '-u' || t === '--user') {
    dropped.push('user (basic auth)');
    i++;
  } else if (t === '--url') {
    url = tokens[++i];
  } else if (/^-(-compressed|-location|L|k|-insecure|s|-silent|i|-include|-http[0-9.]*|-no-[a-z-]+|g|-globoff)$/.test(t)) {
    // no-op flags
  } else if (t.startsWith('-')) {
    // unknown flag; skip a value that does not look like a URL
    if (tokens[i + 1] && !/^https?:\/\//i.test(tokens[i + 1]) && !tokens[i + 1].startsWith('-')) i++;
  } else if (!url && /^https?:\/\//i.test(t)) {
    url = t;
  } else if (!url) {
    url = t;
  }
}

if (bodyParts.length) body = bodyParts.join('&');
if (!method) method = body != null ? 'POST' : 'GET';
if (!url) { console.error('No URL found in that cURL command.'); process.exit(1); }

// ---- body typing ------------------------------------------------------
const ct = (headers['content-type'] || '').toLowerCase();
let bodyType = 'json';
let parsedBody = null;
if (body != null) {
  const t = body.trim();
  if (ct.includes('json') || t.startsWith('{') || t.startsWith('[')) {
    bodyType = 'json';
    try { parsedBody = JSON.parse(t); } catch (_) { parsedBody = body; }
  } else if (ct.includes('x-www-form-urlencoded') || /^[^=&\s]+=/.test(t)) {
    bodyType = 'form';
    parsedBody = Object.fromEntries(new URLSearchParams(t));
  } else {
    bodyType = 'json';
    parsedBody = body;
  }
}

const step = {
  name: (opt('name') || 'step').replace(/[^a-z0-9_]/gi, '_'),
  method,
  url: templatize(url, values, prefix),
  headers
};
if (parsedBody != null) {
  step.bodyType = bodyType;
  step.body = templatize(parsedBody, values, prefix);
}

const recipe = {
  name: opt('name') || 'from-curl',
  note: 'Generated by from-curl.mjs. Review it before running against live data.',
  steps: [step]
};

const unmatched = Object.keys(values).filter((f) => !JSON.stringify(step).includes(`{{${prefix}.${f}}}`));

const outPath = opt('emit');
if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify(recipe, null, 2));
  console.log(`recipe -> ${outPath}`);
} else {
  console.log(JSON.stringify(recipe, null, 2));
}
if (dropped.length) console.log(`\n# stripped auth/transport headers: ${[...new Set(dropped)].join(', ')}`);
if (Object.keys(values).length) {
  const matched = Object.keys(values).filter((f) => !unmatched.includes(f));
  console.log(`# templated: ${matched.join(', ') || '(none)'}`);
  if (unmatched.length) console.log(`# NOT found in the request: ${unmatched.join(', ')} - check the exact spelling you used`);
}
