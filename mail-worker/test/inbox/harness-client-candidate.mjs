// Independent synthetic client for public tests. Actual Harness integration tests stay outside this repository.
import { canonicalQuery, signingInput, AUTH_VERSION, EXTERNAL_PATH } from '../../src/integrations/inbox-headers.mjs';
export async function signedRequest(secret, {after,limit=25,mailbox,nonce, timestamp=Math.floor(Date.now()/1000),origin='https://candidate.invalid'}={}) {
  if (new URL(origin).protocol !== 'https:') throw new Error('https_required');
  const params = new URLSearchParams({after:String(after),limit:String(limit)});
  if (mailbox !== undefined) params.set('mailbox',mailbox);
  const query = canonicalQuery(params);
  nonce ??= crypto.randomUUID().replaceAll('-','');
  const key = await crypto.subtle.importKey('raw',Uint8Array.from(secret.match(/../g),h=>parseInt(h,16)),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const mac = await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(signingInput('GET',EXTERNAL_PATH,query,String(timestamp),nonce)));
  const signature = [...new Uint8Array(mac)].map(v=>v.toString(16).padStart(2,'0')).join('');
  return new Request(`${origin}${EXTERNAL_PATH}?${query}`,{headers:{'X-Inbox-Version':AUTH_VERSION,'X-Inbox-Timestamp':String(timestamp),'X-Inbox-Nonce':nonce,'X-Inbox-Signature':signature}});
}
export function parseHeadersResponse(text) {
  // One strict JSON parse; never eval, unescape or parse JSON a second time.
  const data = JSON.parse(text);
  const keys = (obj, list) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).sort().join() === list.sort().join();
  if (!keys(data,['version','mailbox','nextAfter','blocked','hasMore','emails']) || data.version !== 1 || typeof data.mailbox !== 'string' || !Number.isSafeInteger(data.nextAfter) || data.nextAfter < 0 || typeof data.blocked !== 'boolean' || typeof data.hasMore !== 'boolean' || !Array.isArray(data.emails) || data.emails.length > 25 || (data.hasMore && (data.blocked || data.emails.length !== 25))) throw new Error('invalid_schema');
  let last = -1;
  for (const row of data.emails) {
    if (!keys(row,['emailId','sendEmail','messageId','inReplyTo']) || !Number.isSafeInteger(row.emailId) || row.emailId <= last || !['sendEmail','messageId','inReplyTo'].every(k=>(row[k] === null || typeof row[k] === 'string'))) throw new Error('invalid_schema');
    last = row.emailId;
  }
  if (data.emails.length && last !== data.nextAfter) throw new Error('invalid_cursor');
  return data;
}
