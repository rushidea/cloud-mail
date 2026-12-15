import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const manifest = JSON.parse(readFileSync('doc/inbox-integration/protected.json'));
for (const [file, expected] of Object.entries(manifest.files)) {
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), expected, `Protected customization changed: ${file}`);
}
for (const file of ['mail-worker/wrangler.toml', 'mail-worker/wrangler-action.toml']) {
  const text = readFileSync(file, 'utf8');
  for (const key of ['D1_DATABASE_NAME','D1_DATABASE_ID','KV_NAMESPACE_ID','R2_BUCKET_NAME']) assert(text.includes('${' + key + '}'), key);
  for (const key of ['db','kv','r2']) assert(text.includes(`binding = "${key}"`), key);
  assert(!text.includes('INBOX_HEADERS_ENABLED = "true"'));
}
const changed = execFileSync('git', ['diff', '--name-only', manifest.baseline, '--'], {encoding:'utf8'}).trim().split('\n').filter(Boolean);
const fresh = execFileSync('git', ['ls-files','--others','--exclude-standard'], {encoding:'utf8'}).trim().split('\n').filter(Boolean);
for (const file of new Set([...changed,...fresh])) {
  if (/\.(patch|jsonl)$/.test(file)) continue;
  const text = readFileSync(file,'utf8');
  assert(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:AKIA)[A-Z0-9]{16}/.test(text), `Secret material: ${file}`);
  assert(!/\b[a-f0-9]{32}\b|\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/i.test(text), `Storage identifier: ${file}`);
  for (const address of text.matchAll(/[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/gi)) assert(/^(example\.(com|org|net)|[^.]+\.invalid)$/.test(address[1]), `Non-synthetic address: ${file}`);
}
console.log('PASS customization locks, bindings, defaults and added-source redaction');
