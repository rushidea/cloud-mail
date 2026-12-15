// Independent integration: never call mailbox mutation services or JWT/Webhook code.
export const EXTERNAL_PATH = '/api/integrations/inbox-headers';
export const AUTH_VERSION = 'inbox-hmac-v2';
export const WINDOW_SECONDS = 60;
const encoder = new TextEncoder();
const integer = (s) => typeof s === 'string' && /^(0|[1-9][0-9]*)$/.test(s) && Number.isSafeInteger(Number(s));
const encode = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
export function canonicalQuery(params) {
  return [...params].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => `${encode(k)}=${encode(v)}`).join('&');
}
export function signingInput(method, path, query, timestamp, nonce) {
  return [AUTH_VERSION, method, path, query, timestamp, nonce].join('\n');
}
function reply(status, value, headers = {}) {
  return Response.json(value, {status, headers:{'Cache-Control':'no-store', 'Pragma':'no-cache', 'X-Content-Type-Options':'nosniff', ...headers}});
}
const fail = (status, code) => reply(status, {error:code});
function validMailbox(mailbox) {
  return typeof mailbox === 'string' && !mailbox.includes('\0') && encoder.encode(mailbox).byteLength <= 254 &&
    /^[^\s@]+@[^\s@]+$/.test(mailbox) && mailbox === mailbox.trim().toLowerCase();
}
function validInt(value, min = 0) {
  const s = typeof value === 'number' ? String(value) : value;
  return integer(s) && Number(s) >= min;
}
function config(env) {
  if (!/^[a-f0-9]{64}$/.test(env.INBOX_HEADERS_SECRET || '') || !env.db || !env.inbox_security_db || env.db === env.inbox_security_db) return null;
  if (typeof env.INBOX_HEADERS_MAILBOXES === 'string' && env.INBOX_HEADERS_MAILBOXES.trim() !== '') {
    try {
      const parsed = JSON.parse(env.INBOX_HEADERS_MAILBOXES);
      if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 20) return null;
      const entries = new Map(), seenIds = new Set();
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || !validInt(item.accountId, 1) || !validInt(item.minAfter, 0) || !validMailbox(item.mailbox)) return null;
        const accountId = Number(item.accountId), floor = Number(item.minAfter);
        if (entries.has(item.mailbox) || seenIds.has(accountId)) return null;
        seenIds.add(accountId);
        entries.set(item.mailbox, { accountId, mailbox: item.mailbox, floor });
      }
      return { entries, defaultEntry: entries.size === 1 ? entries.values().next().value : null };
    } catch {
      return null;
    }
  }
  if (!integer(env.INBOX_HEADERS_ACCOUNT_ID) || Number(env.INBOX_HEADERS_ACCOUNT_ID) < 1 ||
      !integer(env.INBOX_HEADERS_MIN_AFTER) || !validMailbox(env.INBOX_HEADERS_MAILBOX)) return null;
  const single = {accountId:Number(env.INBOX_HEADERS_ACCOUNT_ID), mailbox:env.INBOX_HEADERS_MAILBOX, floor:Number(env.INBOX_HEADERS_MIN_AFTER)};
  return { entries: new Map([[single.mailbox, single]]), defaultEntry: single };
}
export async function inboxHeaders(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== EXTERNAL_PATH) return null;
  if (env.INBOX_HEADERS_ENABLED !== 'true') return fail(404, 'disabled');
  if (url.protocol !== 'https:') return fail(400, 'https_required');
  if (request.method !== 'GET') return fail(405, 'method_not_allowed');
  const cfg = config(env);
  if (!cfg) return fail(503, 'unavailable');
  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!['after','limit','mailbox'].includes(key) || seen.has(key)) return fail(400, 'invalid_query');
    seen.add(key);
  }
  const after = url.searchParams.get('after');
  const limit = url.searchParams.get('limit') ?? '25';
  const entry = seen.has('mailbox') ? cfg.entries.get(url.searchParams.get('mailbox')) : cfg.defaultEntry;
  if (!integer(after) || !entry || Number(after) < entry.floor || limit !== '25' ||
      url.search.slice(1) !== canonicalQuery(url.searchParams)) return fail(400, 'invalid_query');
  const timestamp = request.headers.get('X-Inbox-Timestamp');
  const signature = request.headers.get('X-Inbox-Signature');
  const nonce = request.headers.get('X-Inbox-Nonce');
  const version = request.headers.get('X-Inbox-Version');
  const now = Math.floor(Date.now()/1000);
  if (version !== AUTH_VERSION || !integer(timestamp) || Math.abs(Number(timestamp)-now) > WINDOW_SECONDS ||
      !/^[A-Za-z0-9_-]{22,64}$/.test(nonce || '') || !/^[a-f0-9]{64}$/.test(signature || '')) return fail(401, 'unauthorized');
  try {
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(env.INBOX_HEADERS_SECRET.match(/../g), h => parseInt(h,16)), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
    // WebCrypto verifies fixed-length HMAC in the runtime, with no JS early-exit comparison.
    const ok = await crypto.subtle.verify('HMAC', key, Uint8Array.from(signature.match(/../g), h => parseInt(h,16)), encoder.encode(signingInput('GET', EXTERNAL_PATH, canonicalQuery(url.searchParams), timestamp, nonce)));
    if (!ok) return fail(401, 'unauthorized');
    // Authentication precedes ALL security storage writes. Both databases must use primary reads.
    const security = env.inbox_security_db.withSession('first-primary');
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(nonce)))].map(v => v.toString(16).padStart(2,'0')).join('');
    await security.prepare('DELETE FROM inbox_nonce WHERE expires_at <= ?').bind(now).run();
    // Single serialized SQLite statement: rate decision and unique claim are atomic across isolates.
    const claim = await security.prepare(`INSERT INTO inbox_nonce (nonce_hash, created_at, expires_at)
      SELECT ?, ?, ? WHERE (SELECT count(*) FROM inbox_nonce WHERE created_at >= ?) < 60
      ON CONFLICT(nonce_hash) DO NOTHING RETURNING nonce_hash`).bind(digest, now, Math.max(now,Number(timestamp))+WINDOW_SECONDS+1, now-60).first();
    if (!claim) return fail(429, 'replay_or_rate_limited');
    const db = env.db.withSession('first-primary');
    const account = await db.prepare('SELECT email FROM account WHERE account_id = ? AND is_del = 0 AND status = 0').bind(entry.accountId).first();
    if (!account || account.email.trim().toLowerCase() !== entry.mailbox) return fail(503, 'unavailable');
    // Exclude completed soft-deleted and non-receive rows; block only on in-flight SAVING writes.
    const result = await db.prepare(`SELECT email_id AS emailId, send_email AS sendEmail,
      message_id AS messageId, in_reply_to AS inReplyTo, status, is_del AS isDel
      FROM email WHERE account_id = ? AND type = 0 AND email_id > ?
        AND (status = 6 OR (status = 0 AND is_del = 0))
      ORDER BY email_id ASC LIMIT ?`).bind(entry.accountId, Number(after), Number(limit)+1).all();
    const validHeader = (v, max) => v === null || (typeof v === 'string' && !v.includes('\0') && encoder.encode(v).byteLength <= max);
    const emails = [];
    let nextAfter = Number(after), blocked = false, hasMore = false, reason = '', sanitizedCount = 0;
    const cleanField = (v, max) => {
      if (validHeader(v, max)) return v;
      sanitizedCount++;
      return null;
    };
    for (const row of result.results) {
      if (emails.length === Number(limit)) { hasMore = true; break; }
      if (!Number.isSafeInteger(row.emailId) || row.emailId <= nextAfter) throw new Error('invalid_row');
      if (row.status === 6) { blocked = true; hasMore = false; reason = 'pending_record'; break; }
      emails.push({
        emailId: row.emailId,
        sendEmail: cleanField(row.sendEmail, 254),
        messageId: cleanField(row.messageId, 998),
        inReplyTo: cleanField(row.inReplyTo, 998),
      });
      nextAfter = row.emailId;
    }
    const headers = {};
    if (blocked) headers['X-Inbox-Blocked-Reason'] = reason;
    if (sanitizedCount > 0) headers['X-Inbox-Sanitized-Headers'] = String(sanitizedCount);
    return reply(200, {version:1, mailbox:entry.mailbox, nextAfter, blocked, hasMore, emails}, headers);
  } catch {
    // Never return/log SQL errors, headers, signatures, mailbox contents or secrets.
    return fail(503, 'unavailable');
  }
}
