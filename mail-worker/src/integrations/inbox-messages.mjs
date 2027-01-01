// Independent read-only message summary & cleaned-body endpoint for Libereal Harness.
// Never mutates mailbox data, returns attachments, or depends on JWT/Webhook services.
import { AUTH_VERSION, WINDOW_SECONDS, canonicalQuery, signingInput } from './inbox-headers.mjs';

export const EXTERNAL_MESSAGES_PATH = '/api/integrations/inbox-messages';

const encoder = new TextEncoder();
const integer = (s) => typeof s === 'string' && /^(0|[1-9][0-9]*)$/.test(s) && Number.isSafeInteger(Number(s));

function reply(status, value, headers = {}) {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

const fail = (status, code) => reply(status, { error: code });

function validMailbox(mailbox) {
  return typeof mailbox === 'string' && !mailbox.includes('\0') && encoder.encode(mailbox).byteLength <= 254 &&
    /^[^\s@]+@[^\s@]+$/.test(mailbox) && mailbox === mailbox.trim().toLowerCase();
}

function validInt(value, min = 0) {
  const s = typeof value === 'number' ? String(value) : value;
  return integer(s) && Number(s) >= min;
}

function config(env) {
  if (!/^[a-f0-9]{64}$/.test(env.INBOX_HEADERS_SECRET || '') || !env.db || !env.inbox_security_db || env.db === env.inbox_security_db) {
    return null;
  }
  if (typeof env.INBOX_HEADERS_MAILBOXES === 'string' && env.INBOX_HEADERS_MAILBOXES.trim() !== '') {
    try {
      const parsed = JSON.parse(env.INBOX_HEADERS_MAILBOXES);
      if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 20) return null;
      const entries = new Map();
      const seenIds = new Set();
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || !validInt(item.accountId, 1) || !validInt(item.minAfter, 0) || !validMailbox(item.mailbox)) {
          return null;
        }
        const accountId = Number(item.accountId);
        if (entries.has(item.mailbox) || seenIds.has(accountId)) return null;
        seenIds.add(accountId);
        entries.set(item.mailbox, { accountId, mailbox: item.mailbox });
      }
      return { entries, defaultEntry: entries.size === 1 ? entries.values().next().value : null };
    } catch {
      return null;
    }
  }
  if (!integer(env.INBOX_HEADERS_ACCOUNT_ID) || Number(env.INBOX_HEADERS_ACCOUNT_ID) < 1 || !validMailbox(env.INBOX_HEADERS_MAILBOX)) {
    return null;
  }
  const single = { accountId: Number(env.INBOX_HEADERS_ACCOUNT_ID), mailbox: env.INBOX_HEADERS_MAILBOX };
  return { entries: new Map([[single.mailbox, single]]), defaultEntry: single };
}

function decodeHtmlEntities(input) {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d{1,6});/g, (_, num) => {
      const code = Number(num);
      return Number.isSafeInteger(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function cleanSingleLine(value, maxChars) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() + '…' : cleaned;
}

export function extractPlainMailText(textField, htmlField, maxChars) {
  let raw = typeof textField === 'string' && textField.trim() ? textField : '';
  if (!raw && typeof htmlField === 'string' && htmlField.trim()) {
    raw = decodeHtmlEntities(
      htmlField
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\/\s*(?:p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n')
        .replace(/<[^>]+>/g, ' '),
    );
  }
  const normalized = raw
    .replace(/\u0000/g, '')
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = Array.from(normalized);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() + '…' : normalized;
}

export async function inboxMessages(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== EXTERNAL_MESSAGES_PATH) return null;
  if (env.INBOX_MESSAGES_ENABLED !== 'true') return fail(404, 'disabled');
  if (url.protocol !== 'https:') return fail(400, 'https_required');
  if (request.method !== 'GET') return fail(405, 'method_not_allowed');
  const cfg = config(env);
  if (!cfg) return fail(503, 'unavailable');

  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!['before', 'emailId', 'limit', 'mailbox'].includes(key) || seen.has(key)) {
      return fail(400, 'invalid_query');
    }
    seen.add(key);
  }
  const entry = seen.has('mailbox') ? cfg.entries.get(url.searchParams.get('mailbox')) : cfg.defaultEntry;
  if (!entry || url.search.slice(1) !== canonicalQuery(url.searchParams)) {
    return fail(400, 'invalid_query');
  }

  const isDetail = seen.has('emailId');
  let detailEmailId = null;
  let listLimit = 10;
  let beforeId = null;

  if (isDetail) {
    if (seen.has('limit') || seen.has('before')) return fail(400, 'invalid_query');
    const rawId = url.searchParams.get('emailId');
    if (!integer(rawId) || Number(rawId) < 1) return fail(400, 'invalid_query');
    detailEmailId = Number(rawId);
  } else {
    if (seen.has('limit')) {
      const rawLimit = url.searchParams.get('limit');
      if (!integer(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 20) return fail(400, 'invalid_query');
      listLimit = Number(rawLimit);
    }
    if (seen.has('before')) {
      const rawBefore = url.searchParams.get('before');
      if (!integer(rawBefore) || Number(rawBefore) < 1) return fail(400, 'invalid_query');
      beforeId = Number(rawBefore);
    }
  }

  const timestamp = request.headers.get('X-Inbox-Timestamp');
  const signature = request.headers.get('X-Inbox-Signature');
  const nonce = request.headers.get('X-Inbox-Nonce');
  const version = request.headers.get('X-Inbox-Version');
  const now = Math.floor(Date.now() / 1000);
  if (
    version !== AUTH_VERSION ||
    !integer(timestamp) ||
    Math.abs(Number(timestamp) - now) > WINDOW_SECONDS ||
    !/^[A-Za-z0-9_-]{22,64}$/.test(nonce || '') ||
    !/^[a-f0-9]{64}$/.test(signature || '')
  ) {
    return fail(401, 'unauthorized');
  }

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      Uint8Array.from(env.INBOX_HEADERS_SECRET.match(/../g), h => parseInt(h, 16)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      Uint8Array.from(signature.match(/../g), h => parseInt(h, 16)),
      encoder.encode(signingInput('GET', EXTERNAL_MESSAGES_PATH, canonicalQuery(url.searchParams), timestamp, nonce)),
    );
    if (!ok) return fail(401, 'unauthorized');

    const security = env.inbox_security_db.withSession('first-primary');
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(nonce)))]
      .map(v => v.toString(16).padStart(2, '0'))
      .join('');
    await security.prepare('DELETE FROM inbox_nonce WHERE expires_at <= ?').bind(now).run();
    const claim = await security.prepare(`INSERT INTO inbox_nonce (nonce_hash, created_at, expires_at)
      SELECT ?, ?, ? WHERE (SELECT count(*) FROM inbox_nonce WHERE created_at >= ?) < 60
      ON CONFLICT(nonce_hash) DO NOTHING RETURNING nonce_hash`)
      .bind(digest, now, Math.max(now, Number(timestamp)) + WINDOW_SECONDS + 1, now - 60)
      .first();
    if (!claim) return fail(429, 'replay_or_rate_limited');

    const db = env.db.withSession('first-primary');
    const account = await db.prepare('SELECT email FROM account WHERE account_id = ? AND is_del = 0 AND status = 0')
      .bind(entry.accountId)
      .first();
    if (!account || account.email.trim().toLowerCase() !== entry.mailbox) return fail(503, 'unavailable');

    if (isDetail) {
      const row = await db.prepare(`SELECT e.email_id AS emailId, e.send_email AS sendEmail, e.name AS senderName,
          e.subject, e.text, e.content, e.create_time AS createTime,
          (SELECT COUNT(*) FROM attachments a WHERE a.email_id = e.email_id AND a.type = 0) AS attCount
        FROM email e
        WHERE e.account_id = ? AND e.email_id = ? AND e.type = 0 AND e.status = 0 AND e.is_del = 0`)
        .bind(entry.accountId, detailEmailId)
        .first();
      if (!row) return fail(404, 'not_found');
      return reply(200, {
        version: 1,
        mailbox: entry.mailbox,
        email: {
          emailId: row.emailId,
          sendEmail: cleanSingleLine(row.sendEmail ?? '', 254) || null,
          senderName: cleanSingleLine(row.senderName ?? '', 120),
          subject: cleanSingleLine(row.subject ?? '', 200),
          bodyText: extractPlainMailText(row.text, row.content, 4000),
          createTime: cleanSingleLine(row.createTime ?? '', 64),
          hasAttachments: Number(row.attCount ?? 0) > 0,
        },
      });
    }

    const querySql = beforeId !== null
      ? `SELECT e.email_id AS emailId, e.send_email AS sendEmail, e.name AS senderName,
            e.subject, e.text, e.content, e.create_time AS createTime,
            (SELECT COUNT(*) FROM attachments a WHERE a.email_id = e.email_id AND a.type = 0) AS attCount
         FROM email e
         WHERE e.account_id = ? AND e.type = 0 AND e.status = 0 AND e.is_del = 0 AND e.email_id < ?
         ORDER BY e.email_id DESC LIMIT ?`
      : `SELECT e.email_id AS emailId, e.send_email AS sendEmail, e.name AS senderName,
            e.subject, e.text, e.content, e.create_time AS createTime,
            (SELECT COUNT(*) FROM attachments a WHERE a.email_id = e.email_id AND a.type = 0) AS attCount
         FROM email e
         WHERE e.account_id = ? AND e.type = 0 AND e.status = 0 AND e.is_del = 0
         ORDER BY e.email_id DESC LIMIT ?`;

    const result = beforeId !== null
      ? await db.prepare(querySql).bind(entry.accountId, beforeId, listLimit + 1).all()
      : await db.prepare(querySql).bind(entry.accountId, listLimit + 1).all();

    const rows = result.results || [];
    const hasMore = rows.length > listLimit;
    const sliced = hasMore ? rows.slice(0, listLimit) : rows;
    const emails = sliced.map(row => ({
      emailId: row.emailId,
      sendEmail: cleanSingleLine(row.sendEmail ?? '', 254) || null,
      senderName: cleanSingleLine(row.senderName ?? '', 120),
      subject: cleanSingleLine(row.subject ?? '', 200),
      snippet: extractPlainMailText(row.text, row.content, 600),
      createTime: cleanSingleLine(row.createTime ?? '', 64),
      hasAttachments: Number(row.attCount ?? 0) > 0,
    }));
    const nextBefore = emails.length > 0 ? emails[emails.length - 1].emailId : null;
    return reply(200, { version: 1, mailbox: entry.mailbox, hasMore, nextBefore, emails });
  } catch {
    return fail(503, 'unavailable');
  }
}
