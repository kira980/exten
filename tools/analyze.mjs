#!/usr/bin/env node
// Turns a capture export into (a) a ranked report of candidate endpoints and
// (b) a draft recipe with the patient values replaced by {{placeholders}}.
//
//   node tools/analyze.mjs capture.json --values values.json
//   node tools/analyze.mjs capture.json --values values.json \
//        --label create-patient --emit recipes/create-patient.json
//
// values.json maps a field name to the exact text you typed into the CRM form,
// e.g. {"firstName":"Johnathan","phone":"0791234567"}. Matching those strings
// inside the captured bodies is what tells us which payload key is which field.

import fs from 'node:fs';

const NOISE = /(google-analytics|googletagmanager|doubleclick|segment\.io|sentry|hotjar|intercom|newrelic|datadog|clarity\.ms|facebook\.net)/i;

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const opt = (name, dflt = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
if (!file) {
  console.error('usage: node tools/analyze.mjs <capture.json> [--values values.json] [--label L] [--emit out.json] [--min N]');
  process.exit(1);
}

const capture = JSON.parse(fs.readFileSync(file, 'utf8'));
const values = opt('values') ? JSON.parse(fs.readFileSync(opt('values'), 'utf8')) : {};
const wantLabel = opt('label');
const minMatches = Number(opt('min', 1));

let entries = capture.entries || capture;
entries = entries.filter((e) => !NOISE.test(e.url));
if (wantLabel) entries = entries.filter((e) => (e.label || '') === wantLabel);

// ---- body decoding ------------------------------------------------------
function decodeBody(text, headers = {}) {
  if (text == null || text === '') return { type: 'none', value: null };
  const ct = (headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
  const t = String(text).trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const v = JSON.parse(t);
      // Captured FormData arrives as [[k,v],...]
      if (Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2)) {
        return { type: 'form', value: Object.fromEntries(v) };
      }
      return { type: 'json', value: v };
    } catch (_) { /* fall through */ }
  }
  if (ct.includes('x-www-form-urlencoded') || /^[^=&\s]+=[^&]*(&|$)/.test(t)) {
    return { type: 'form', value: Object.fromEntries(new URLSearchParams(t)) };
  }
  return { type: 'text', value: text };
}

// ---- walking ------------------------------------------------------------
function* walk(node, path = []) {
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) yield* walk(node[k], path.concat(k));
  } else {
    yield { path: path.join('.'), value: node };
  }
}

const norm = (v) => String(v ?? '').trim().toLowerCase();

function matchFields(decoded, url) {
  const hits = [];
  const seen = new Set();
  const add = (field, where, path, value) => {
    const key = `${field}|${where}|${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ field, where, path, value });
  };
  for (const [field, wanted] of Object.entries(values)) {
    const w = norm(wanted);
    if (!w) continue;
    if (decoded.value && typeof decoded.value === 'object') {
      for (const leaf of walk(decoded.value)) {
        if (norm(leaf.value) === w) add(field, 'body', leaf.path, leaf.value);
        else if (typeof leaf.value === 'string' && leaf.value.length < 400 && norm(leaf.value).includes(w)) {
          add(field, 'body(substring)', leaf.path, leaf.value);
        }
      }
    } else if (decoded.type === 'text' && norm(decoded.value).includes(w)) {
      add(field, 'body(raw)', '', null);
    }
    try {
      const u = new URL(url);
      for (const [k, v] of u.searchParams) if (norm(v) === w) add(field, 'query', k, v);
      if (norm(u.pathname).includes(w)) add(field, 'path', u.pathname, null);
    } catch (_) {}
  }
  return hits;
}

// ---- report -------------------------------------------------------------
const analyzed = entries.map((e) => {
  const decoded = decodeBody(e.requestBody, e.requestHeaders);
  return { entry: e, decoded, hits: matchFields(decoded, e.url) };
});

const writes = analyzed.filter((a) => !['GET', 'HEAD', 'OPTIONS'].includes(a.entry.method));
const ranked = [...analyzed].sort((a, b) => b.hits.length - a.hits.length);

const shortUrl = (u) => { try { const x = new URL(u); return x.pathname + (x.search || ''); } catch (_) { return u; } };

console.log(`# Capture: ${entries.length} request(s)${wantLabel ? ` labelled "${wantLabel}"` : ''}`);
console.log(`# Non-GET (state-changing) requests: ${writes.length}\n`);

console.log('## Endpoints ranked by how many of your known values they carry\n');
for (const a of ranked) {
  if (a.hits.length < minMatches && a.entry.method === 'GET') continue;
  const e = a.entry;
  console.log(`${e.method} ${shortUrl(e.url)}  -> ${e.status ?? '?'}  [${e.label || 'no label'}]  matches: ${a.hits.length}`);
  for (const h of a.hits) console.log(`    ${h.field.padEnd(16)} ${h.where}: ${h.path}`);
  if (a.hits.length) console.log(`    body type: ${a.decoded.type}`);
  console.log();
}

// ---- draft recipe -------------------------------------------------------
const best = ranked.find((a) => a.hits.length > 0 && !['GET', 'HEAD', 'OPTIONS'].includes(a.entry.method))
  || ranked.find((a) => a.hits.length > 0);

function templatize(node) {
  if (typeof node === 'string') {
    let out = node;
    for (const [field, wanted] of Object.entries(values)) {
      if (!wanted) continue;
      if (norm(out) === norm(wanted)) return `{{patient.${field}}}`;
      if (out.includes(wanted)) out = out.split(wanted).join(`{{patient.${field}}}`);
    }
    return out;
  }
  if (Array.isArray(node)) return node.map(templatize);
  if (node && typeof node === 'object') {
    const o = {};
    for (const k of Object.keys(node)) o[k] = templatize(node[k]);
    return o;
  }
  return node;
}

const KEEP_HEADERS = /^(content-type|accept|x-requested-with|x-csrf-token|x-xsrf-token|x-tenant.*|x-clinic.*)$/i;

if (best) {
  const e = best.entry;
  const headers = {};
  for (const k of Object.keys(e.requestHeaders || {})) {
    if (KEEP_HEADERS.test(k)) headers[k] = e.requestHeaders[k];
  }
  const recipe = {
    name: wantLabel || e.label || 'draft',
    note: 'Draft generated by analyze.mjs. Review every field before using it against live data.',
    steps: [
      {
        name: (wantLabel || 'step1').replace(/[^a-z0-9_]/gi, '_'),
        method: e.method,
        url: templatize(e.url),
        headers,
        bodyType: best.decoded.type === 'form' ? 'form' : 'json',
        body: templatize(best.decoded.value)
      }
    ]
  };
  const outPath = opt('emit');
  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(recipe, null, 2));
    console.log(`## Draft recipe written to ${outPath}`);
  } else {
    console.log('## Draft recipe (pass --emit <path> to save)\n');
    console.log(JSON.stringify(recipe, null, 2));
  }
} else {
  console.log('## No request carried any of the values in --values.');
  console.log('   Check the exact spelling/casing of what you typed, or record again with the');
  console.log('   form filled using distinctive values (e.g. "Zzqq Testpatient", "0790000001").');
}
