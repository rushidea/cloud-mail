import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalQuery, signingInput, AUTH_VERSION } from '../../src/integrations/inbox-headers.mjs';
import { EXTERNAL_MESSAGES_PATH } from '../../src/integrations/inbox-messages.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const directory = mkdtempSync(join(tmpdir(), 'inbox-messages-'));
const secret = [...crypto.getRandomValues(new Uint8Array(32))].map(v => v.toString(16).padStart(2, '0')).join('');
let mf, db, security, enabledWorker, disabledWorker;

const adapt = worker => ({
  fetch(input, init) {
    return typeof input === 'string'
      ? worker.fetch(input, init)
      : worker.fetch(input.url, { method: input.method, headers: Object.fromEntries(input.headers) });
  },
});

async function signedMessagesRequest(paramsObj = {}, overrides = {}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(paramsObj)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }
  const query = canonicalQuery(params);
  const timestamp = String(overrides.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = overrides.nonce ?? Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
  const macKey = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(secret.match(/../g), h => parseInt(h, 16)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', macKey, new TextEncoder().encode(signingInput('GET', EXTERNAL_MESSAGES_PATH, query, timestamp, nonce))))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  const qs = query ? `?${query}` : '';
  return new Request(`https://candidate.invalid${EXTERNAL_MESSAGES_PATH}${qs}`, {
    method: overrides.method ?? 'GET',
    headers: {
      'X-Inbox-Version': AUTH_VERSION,
      'X-Inbox-Timestamp': timestamp,
      'X-Inbox-Nonce': nonce,
      'X-Inbox-Signature': sig,
    },
  });
}

before(async () => {
  const out = join(directory, 'worker.mjs');
  await build({
    entryPoints: [new URL('../../src/index.js', import.meta.url).pathname],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*', 'cloudflare:*'],
    outfile: out,
    logLevel: 'silent',
  });
  const baseBindings = {
    domain: ['example.invalid'],
    INBOX_HEADERS_ENABLED: 'true',
    INBOX_HEADERS_SECRET: secret,
    INBOX_HEADERS_MAILBOXES: JSON.stringify([
      { accountId: 9, mailbox: 'sales@example.invalid', minAfter: 10 },
      { accountId: 10, mailbox: 'support@example.invalid', minAfter: 5 },
    ]),
  };
  const makeWorker = (name, bindings) => ({
    name,
    modules: true,
    modulesRoot: directory,
    scriptPath: out,
    compatibilityDate: '2026-12-07',
    compatibilityFlags: ['nodejs_compat'],
    bindings,
    d1Databases: { db: 'synthetic-mail-msg', inbox_security_db: 'synthetic-sec-msg' },
    kvNamespaces: ['kv'],
    r2Buckets: ['r2'],
    outboundService() { return new Response('blocked', { status: 502 }); },
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    cf: false,
    workers: [
      makeWorker('enabled', { ...baseBindings, INBOX_MESSAGES_ENABLED: 'true' }),
      makeWorker('disabled', { ...baseBindings, INBOX_MESSAGES_ENABLED: 'false' }),
    ],
    log: new Log(LogLevel.NONE),
  }));
  enabledWorker = adapt(await mf.getWorker('enabled'));
  disabledWorker = adapt(await mf.getWorker('disabled'));
  db = await mf.getD1Database('db', 'enabled');
  security = await mf.getD1Database('inbox_security_db', 'enabled');
  await db.exec(`CREATE TABLE account (account_id INTEGER PRIMARY KEY, email TEXT, is_del INTEGER DEFAULT 0, status INTEGER DEFAULT 0); CREATE TABLE email (email_id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER, type INTEGER DEFAULT 0, status INTEGER DEFAULT 0, is_del INTEGER DEFAULT 0, send_email TEXT, name TEXT, subject TEXT, text TEXT, content TEXT, message_id TEXT, in_reply_to TEXT, create_time TEXT DEFAULT '2026-12-16 01:00:00'); CREATE TABLE attachments (att_id INTEGER PRIMARY KEY AUTOINCREMENT, email_id INTEGER, type INTEGER DEFAULT 0);`);
  await db.prepare('INSERT INTO account (account_id, email) VALUES (?, ?), (?, ?)')
    .bind(9, 'sales@example.invalid', 10, 'support@example.invalid')
    .run();
  await security.exec(readFileSync(new URL('../../security-migrations/0001-inbox-nonce.sql', import.meta.url), 'utf8').replace(/^--.*$/gm, '').replaceAll('\n', ' '));

  await db.prepare(`INSERT INTO email (email_id, account_id, type, status, is_del, send_email, name, subject, text, content, create_time) VALUES
    (1, 9, 0, 0, 0, 'supplier-a@example.org', 'Supplier A', 'Quotation Offer #1', '', '<div>Hello<script>alert(1)</script><p>We want to cooperate on reagents &amp; kits.</p></div>', '2026-12-15 10:00:00'),
    (2, 9, 0, 0, 0, 'supplier-b@example.net', 'Supplier B', 'Catalog 2026', 'Plain text cooperation inquiry.', '', '2026-12-16 02:00:00'),
    (3, 10, 0, 0, 0, 'customer@example.invalid', 'Customer', 'After-sale ticket', 'Support body only.', '', '2026-12-16 03:00:00'),
    (4, 9, 0, 0, 1, 'deleted@example.invalid', 'Deleted', 'Deleted Subject', 'Should not show', '', '2026-12-16 04:00:00'),
    (5, 9, 1, 0, 0, 'sales@example.invalid', 'Sent', 'Sent Subject', 'Outbound sent mail should not show', '', '2026-12-16 05:00:00'),
    (6, 9, 0, 0, 2, 'trashed@example.invalid', 'Trashed', 'Trashed Subject', 'Trash item should not show', '', '2026-12-16 06:00:00')
  `).run();
  await db.prepare('INSERT INTO attachments (email_id, type) VALUES (2, 0)').run();
});

after(async () => {
  await mf?.dispose();
  rmSync(directory, { recursive: true, force: true });
});

test('inbox-messages requires INBOX_MESSAGES_ENABLED=true, valid HMAC-v2 signature, and replay protection', async () => {
  const rDisabled = await disabledWorker.fetch(await signedMessagesRequest({ mailbox: 'sales@example.invalid', limit: 5 }));
  assert.equal(rDisabled.status, 404);
  assert.deepEqual(await rDisabled.json(), { error: 'disabled' });

  const req = await signedMessagesRequest({ mailbox: 'sales@example.invalid', limit: 5 });
  assert.equal((await enabledWorker.fetch(new Request(req.url, { method: 'POST', headers: req.headers }))).status, 405);

  const badReq = new Request(req.url, { method: 'GET', headers: { ...Object.fromEntries(req.headers), 'X-Inbox-Signature': '0'.repeat(64) } });
  assert.equal((await enabledWorker.fetch(badReq)).status, 401);

  assert.equal((await enabledWorker.fetch(req.clone())).status, 200);
  assert.equal((await enabledWorker.fetch(req.clone())).status, 429);
});

test('inbox-messages lists newest non-deleted incoming mail with HTML/script stripping, pagination, and account isolation', async () => {
  const res1 = await enabledWorker.fetch(await signedMessagesRequest({ mailbox: 'sales@example.invalid', limit: 1 }));
  assert.equal(res1.status, 200);
  const page1 = await res1.json();
  assert.equal(page1.mailbox, 'sales@example.invalid');
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextBefore, 2);
  assert.equal(page1.emails.length, 1);
  assert.equal(page1.emails[0].emailId, 2);
  assert.equal(page1.emails[0].hasAttachments, true);

  const res2 = await enabledWorker.fetch(await signedMessagesRequest({ mailbox: 'sales@example.invalid', limit: 5, before: page1.nextBefore }));
  assert.equal(res2.status, 200);
  const page2 = await res2.json();
  assert.equal(page2.hasMore, false);
  assert.equal(page2.emails.length, 1);
  assert.equal(page2.emails[0].emailId, 1);
  assert.equal(page2.emails[0].hasAttachments, false);
  assert.ok(!page2.emails[0].snippet.includes('<script>'));
  assert.ok(page2.emails[0].snippet.includes('reagents & kits.'));

  const detailRes = await enabledWorker.fetch(await signedMessagesRequest({ mailbox: 'sales@example.invalid', emailId: 1 }));
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.email.subject, 'Quotation Offer #1');
  assert.ok(!detail.email.bodyText.includes('alert(1)'));

  const crossAccount = await enabledWorker.fetch(await signedMessagesRequest({ mailbox: 'sales@example.invalid', emailId: 3 }));
  assert.equal(crossAccount.status, 404);

  const trashedDetail = await enabledWorker.fetch(await signedMessagesRequest({ mailbox: 'sales@example.invalid', emailId: 6 }));
  assert.equal(trashedDetail.status, 404);
});
