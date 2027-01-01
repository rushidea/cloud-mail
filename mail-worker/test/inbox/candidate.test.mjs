import { test, before, after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signedRequest, parseHeadersResponse } from './harness-client-candidate.mjs';
import { inboxHeaders } from '../../src/integrations/inbox-headers.mjs';
const require = createRequire(new URL('../../package.json',import.meta.url));
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const {Miniflare,Log,LogLevel,convertV4MiniflareOptions} = wranglerRequire('miniflare');
const {build} = wranglerRequire('esbuild');
const directory = mkdtempSync(join(tmpdir(),'inbox-local-'));
const secret = [...crypto.getRandomValues(new Uint8Array(32))].map(v=>v.toString(16).padStart(2,'0')).join('');
let mf, db, security, left, right, multi, regression, regressionDb, outbound=0;
const loginSecret=crypto.randomUUID();const password=crypto.randomUUID();
const adapt = worker => ({fetch(input,init){return typeof input === 'string' ? worker.fetch(input,init) : worker.fetch(input.url,{method:input.method,headers:Object.fromEntries(input.headers)});}});
const config = {INBOX_HEADERS_ENABLED:'true',INBOX_HEADERS_ACCOUNT_ID:'11',INBOX_HEADERS_MAILBOX:'target@example.invalid',INBOX_HEADERS_MIN_AFTER:'10',INBOX_HEADERS_SECRET:secret};
async function request(options={}, target=left) {
  const r = await signedRequest(secret,{after:10,...options});
  return adapt(target).fetch(r);
}
async function insert(id, account=11, status=0, isDel=0, overrides={}) {
  await db.prepare(`INSERT INTO email (email_id,account_id,type,status,is_del,send_email,message_id,in_reply_to,to_email,unread) VALUES (?,?,0,?,?,?,?,?,?,0)`).bind(id,account,status,isDel,overrides.sender ?? 'sender@example.invalid',overrides.message ?? `<message-${id}@example.invalid>`,overrides.reply ?? '<parent@example.invalid>', 'forged@example.invalid').run();
}
before(async()=>{
  const out = join(directory,'worker.mjs');
  await build({entryPoints:[new URL('../../src/index.js',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],outfile:out,logLevel:'silent'});
  const bridge=join(directory,'bridge.mjs');
  await build({stdin:{contents:`import real from '${new URL('../../src/index.js',import.meta.url).pathname}';export default {async fetch(req,env,ctx){if(new URL(req.url).pathname==='/__synthetic-delivery'){const body=await req.json();let rejected=false;await real.email({from:'sender@example.invalid',to:body.to,raw:new Blob([body.raw]).stream(),setReject(){rejected=true;},forward(){throw new Error('unexpected_outbound');}},env,ctx);return Response.json({rejected});}return real.fetch(req,env,ctx);}};`,resolveDir:process.cwd(),sourcefile:'bridge.js'},bundle:true,format:'esm',platform:'browser',conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],outfile:bridge,logLevel:'silent'});
  const worker = (name,bindings=config,extra={}) => ({name,modules:true,modulesRoot:directory,scriptPath:out,compatibilityDate:'2026-12-07',compatibilityFlags:['nodejs_compat'],bindings:{domain:['example.invalid'],...bindings},d1Databases:{db:'synthetic-mail',inbox_security_db:'synthetic-security'},kvNamespaces:['kv'],r2Buckets:['r2'],outboundService(){outbound++;return new Response('isolated_outbound_blocked',{status:502});},...extra});
  const multiConfig = {INBOX_HEADERS_ENABLED:'true',INBOX_HEADERS_SECRET:secret,INBOX_HEADERS_MAILBOXES:JSON.stringify([{accountId:11,mailbox:'target@example.invalid',minAfter:10},{accountId:22,mailbox:'other@example.invalid',minAfter:0}])};
  mf = new Miniflare(convertV4MiniflareOptions({cf:false,workers:[worker('left',{...config,jwt_secret:loginSecret}),worker('right'),worker('multi',multiConfig),worker('regression',{...config,INBOX_HEADERS_ACCOUNT_ID:'1',INBOX_HEADERS_MIN_AFTER:'0',admin:'target@example.invalid',password,jwt_secret:loginSecret},{scriptPath:bridge,d1Databases:{db:'synthetic-regression',inbox_security_db:'synthetic-security'},kvNamespaces:{kv:'synthetic-regression-kv'},r2Buckets:{r2:'synthetic-regression-r2'}}),worker('disabled',{}),worker('missing-security',config,{d1Databases:{db:'synthetic-mail'}})],log:new Log(LogLevel.NONE)}));
  left = adapt(await mf.getWorker('left')); right = adapt(await mf.getWorker('right')); multi = adapt(await mf.getWorker('multi'));
  const kv=await mf.getKVNamespace('kv','left');await kv.put('setting:',JSON.stringify({version:309,emailPrefixFilter:'',resendTokens:{}}));
  db = await mf.getD1Database('db','left'); security = await mf.getD1Database('inbox_security_db','left');
  await db.exec('CREATE TABLE account (account_id INTEGER PRIMARY KEY, email TEXT, is_del INTEGER DEFAULT 0, status INTEGER DEFAULT 0); CREATE TABLE email (email_id INTEGER PRIMARY KEY AUTOINCREMENT,account_id INTEGER,type INTEGER,status INTEGER,is_del INTEGER,send_email TEXT,message_id TEXT,in_reply_to TEXT,to_email TEXT,unread INTEGER);');
  await db.prepare('INSERT INTO account (account_id,email) VALUES (?,?),(?,?)').bind(11,'target@example.invalid',22,'other@example.invalid').run();
  await security.exec(readFileSync(new URL('../../security-migrations/0001-inbox-nonce.sql',import.meta.url),'utf8').replace(/^--.*$/gm,'').replaceAll('\n',' '));
  regression=adapt(await mf.getWorker('regression'));regressionDb=await mf.getD1Database('db','regression');
  const initRes=await regression.fetch('https://candidate.invalid/api/setting/websiteConfig');
  assert.equal(initRes.status,200);
  assert.equal((await initRes.json()).code,200);
  await regressionDb.prepare('INSERT INTO account (account_id,email,user_id) VALUES (2,?,1)').bind('other@example.invalid').run();
  const regressionKv=await mf.getKVNamespace('kv','regression');const settings=JSON.parse(await regressionKv.get('setting:'));await regressionKv.put('setting:',JSON.stringify({...settings,receive:0,tgBotStatus:1,forwardStatus:1,webhookStatus:1,aiCode:1,ruleType:0,loginVerify:1}));
  await insert(11); await insert(12,22); await insert(13,11,6,1); await insert(14); await insert(15,11,0,0,{message:'<quote-"slash\\line\n@example.invalid>',reply:'<a\\b@example.invalid>'});
});
after(async()=>{await mf?.dispose();rmSync(directory,{recursive:true,force:true});});
test('actual Worker external path: two synthetic mailboxes, minimal schema, pending watermark, stable pages, unread unchanged',async()=>{
  const before = await db.prepare('SELECT * FROM email ORDER BY email_id').all();
  let res = await request({limit:25}); assert.equal(res.status,200); assert.equal(res.headers.get('cache-control'),'no-store');assert.equal(res.headers.get('x-inbox-blocked-reason'),'pending_record');
  let data = parseHeadersResponse(await res.text());
  assert.deepEqual(data.emails.map(x=>x.emailId),[11]); assert.equal(data.nextAfter,11); assert.equal(data.blocked,true); assert.equal(data.hasMore,false);
  res = await request({after:11,limit:25}); data = parseHeadersResponse(await res.text()); assert.equal(data.nextAfter,11); assert.equal(data.emails.length,0);
  await db.prepare('UPDATE email SET status=0,is_del=0 WHERE email_id=13').run();
  for (let id=100;id<=126;id++) await insert(id);
  data = parseHeadersResponse(await (await request({after:11})).text()); assert.equal(data.emails.length,25); assert.equal(data.nextAfter,121); assert.equal(data.hasMore,true);
  assert.equal(data.emails.find(row=>row.emailId===15).messageId,'<quote-"slash\\line\n@example.invalid>');
  data = parseHeadersResponse(await (await request({after:121})).text()); assert.deepEqual(data.emails.map(x=>x.emailId),[122,123,124,125,126]); assert.equal(data.hasMore,false);
  const final = await db.prepare('SELECT * FROM email ORDER BY email_id').all();
  assert.deepEqual(before.results.map(({status,is_del,...r})=>r),final.results.filter(r=>r.email_id<100).map(({status,is_del,...r})=>r));
});
test('default off, HTTPS, wrong method, floor, query canonicalization and account switching reject',async()=>{
  assert.equal((await request({},await mf.getWorker('disabled'))).status,404);
  let req = await signedRequest(secret,{after:10});
  assert.equal((await left.fetch(new Request(req.url.replace('https:','http:'),req))).status,400);
  assert.equal((await left.fetch(new Request(req.url,{method:'POST',headers:req.headers}))).status,405);
  for (const opts of [{after:0},{limit:101},{mailbox:'other@example.invalid'}]) assert.equal((await request(opts)).status,400);
  for (const query of ['after=10&after=11','limit=2&after=10','after=010','after=10&accountId=22','after=10&limit=0','after=10&limit=1e2']) assert.equal((await left.fetch('https://candidate.invalid/api/integrations/inbox-headers?'+query)).status,400);
  assert.equal((await request({mailbox:'target@example.invalid'})).status,200);
});
test('authentication rejects missing, malformed, expired, future, tampered path/query/version/nonce/signature without storage writes',async()=>{
  const count=()=>security.prepare('SELECT count(*) AS n FROM inbox_nonce').first('n');const n=await count();
  for (const header of ['X-Inbox-Version','X-Inbox-Timestamp','X-Inbox-Signature','X-Inbox-Nonce']) {
    const req=await signedRequest(secret,{after:10});req.headers.delete(header);assert.equal((await left.fetch(req)).status,401);
  }
  for (const delta of [-62,62]) assert.equal((await request({timestamp:Math.floor(Date.now()/1000)+delta})).status,401);
  for (const [header,value] of [['X-Inbox-Version','v1'],['X-Inbox-Nonce','too-short'],['X-Inbox-Timestamp','NaN'],['X-Inbox-Signature','0'.repeat(64)]]) {
    const req=await signedRequest(secret,{after:10});req.headers.set(header,value);assert.equal((await left.fetch(req)).status,401);
  }
  let req=await signedRequest(secret,{after:10});assert.equal((await left.fetch(new Request(req.url.replace('after=10','after=11'),req))).status,401);
  req=await signedRequest(secret,{after:10});req.headers.set('X-Inbox-Nonce','changed_nonce_long_enough_to_fit');assert.equal((await left.fetch(req)).status,401);
  assert.equal(await count(),n);
});
test('shared D1 unique claim: concurrent identical nonce across two worker isolates accepts exactly once',async()=>{
  const req=await signedRequest(secret,{after:10});
  const responses=await Promise.all(Array.from({length:16},(_,i)=>(i%2?left:right).fetch(req.clone())));
  assert.equal(responses.filter(r=>r.status===200).length,1);assert.equal(responses.filter(r=>r.status===429).length,15);
});
test('actual email handler simulated delivery, successful login and authenticated inbox, attachment, integration read-only',async()=>{
  const deliver=async(to,id)=>{
    const raw=['From: sender@example.invalid','To: forged@example.invalid',`Message-ID: <delivery-${id}@example.invalid>`,'In-Reply-To: <parent@example.invalid>','Subject: synthetic fixture','MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="synthetic-boundary"','','--synthetic-boundary','Content-Type: text/plain','','synthetic body','--synthetic-boundary','Content-Type: text/plain; name="fixture.txt"','Content-Disposition: attachment; filename="fixture.txt"','Content-Transfer-Encoding: base64','','c3ludGhldGljIGF0dGFjaG1lbnQ=','--synthetic-boundary--',''].join('\r\n');
    const res=await regression.fetch('https://candidate.invalid/__synthetic-delivery',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({to,raw})});assert.equal((await res.json()).rejected,false);
  };
  await deliver('target@example.invalid',1);await deliver('other@example.invalid',2);
  const snapshot=await regressionDb.prepare('SELECT * FROM email ORDER BY email_id').all();assert.equal(snapshot.results.length,2);assert.deepEqual(snapshot.results.map(r=>r.account_id),[1,2]);
  const response=await request({after:0},regression);assert.equal(response.status,200);const data=parseHeadersResponse(await response.text());assert.equal(data.emails.length,1);assert.equal(data.emails[0].messageId,'<delivery-1@example.invalid>');
  assert.deepEqual((await regressionDb.prepare('SELECT * FROM email ORDER BY email_id').all()).results,snapshot.results);
  const login=await regression.fetch('https://candidate.invalid/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'target@example.invalid',password})});const loginData=await login.json();assert.equal(loginData.code,200);assert.equal(typeof loginData.data.token,'string');
  const inbox=await regression.fetch('https://candidate.invalid/api/email/list?accountId=1&size=10&type=0',{headers:{Authorization:loginData.data.token}});const listing=await inbox.json();assert.equal(listing.code,200);assert(listing.data);
  const attachment=await regressionDb.prepare('SELECT key FROM attachments LIMIT 1').first();assert(attachment);const download=await regression.fetch('https://candidate.invalid/'+attachment.key);assert.equal(download.status,200);assert.equal(await download.text(),'synthetic attachment');assert.equal(outbound,0);
});
test('sliding rate quota retains backdated requests for a full local window',async()=>{
  await security.exec('DELETE FROM inbox_nonce');
  const results=await Promise.all(Array.from({length:64},(_,i)=>request({timestamp:Math.floor(Date.now()/1000)-58},i%2?left:right)));
  assert.equal(results.filter(r=>r.status===200).length,60);assert.equal(results.filter(r=>r.status===429).length,4);
  const rows=await security.prepare('SELECT created_at,expires_at FROM inbox_nonce').all();assert(rows.results.every(r=>r.expires_at-r.created_at>=61));
  await security.exec('DELETE FROM inbox_nonce');
});
test('runtime account mapping mismatch closes, soft-deleted rows skip without deadlock, invalid headers sanitize safely, and SAVING still blocks',async()=>{
  await db.prepare("UPDATE account SET email='mismatch@example.invalid' WHERE account_id=11").run();assert.equal((await request()).status,503);
  await db.prepare("UPDATE account SET email='target@example.invalid' WHERE account_id=11").run();
  // >25 consecutive soft-deleted rows must not stall or exhaust LIMIT
  for (let id=16;id<=45;id++) await insert(id,11,0,1);
  await insert(46);
  let res=await request({after:15});assert.equal(res.status,200);assert.equal(res.headers.get('x-inbox-blocked-reason'),null);
  let data=parseHeadersResponse(await res.text());assert.equal(data.blocked,false);assert.equal(data.emails[0].emailId,46);
  assert.ok(data.emails.every(row=>row.emailId<16||row.emailId>45));

  // Un-delete row 16 with multibyte UTF-8 overflow (256B > 254B) and NUL byte: field is sanitized to null, cursor still advances
  await db.prepare('UPDATE email SET is_del=0,send_email=? WHERE email_id=16').bind('a'.repeat(2049)).run();
  await db.prepare('UPDATE email SET send_email=? WHERE email_id=16').bind('é'.repeat(128)).run();
  let byteLimitResponse=await request({after:15});assert.equal(byteLimitResponse.status,200);assert.equal(byteLimitResponse.headers.get('x-inbox-sanitized-headers'),'1');assert.equal(byteLimitResponse.headers.get('x-inbox-blocked-reason'),null);
  let sanitizedData=parseHeadersResponse(await byteLimitResponse.text());assert.equal(sanitizedData.blocked,false);assert.equal(sanitizedData.emails[0].emailId,16);assert.equal(sanitizedData.emails[0].sendEmail,null);assert.ok(sanitizedData.nextAfter>=46);

  await db.prepare('UPDATE email SET send_email=? WHERE email_id=16').bind('bad\0value').run();
  byteLimitResponse=await request({after:15});assert.equal(byteLimitResponse.status,200);assert.equal(byteLimitResponse.headers.get('x-inbox-sanitized-headers'),'1');
  const rawBody=await byteLimitResponse.text();assert(!rawBody.includes('\0'));assert(!rawBody.includes('bad'));
  sanitizedData=parseHeadersResponse(rawBody);assert.equal(sanitizedData.blocked,false);assert.equal(sanitizedData.emails[0].emailId,16);assert.equal(sanitizedData.emails[0].sendEmail,null);

  // Clean up row 16 as soft-deleted again, and verify genuine in-flight SAVING row still blocks cursor safely
  await db.prepare('UPDATE email SET is_del=1,send_email=? WHERE email_id=16').bind('sender@example.invalid').run();
  await insert(47,11,6,1);await insert(48);
  res=await request({after:45});assert.equal(res.status,200);assert.equal(res.headers.get('x-inbox-blocked-reason'),'pending_record');
  data=parseHeadersResponse(await res.text());assert.equal(data.blocked,true);assert.equal(data.hasMore,false);assert.deepEqual(data.emails.map(x=>x.emailId),[46]);assert.equal(data.nextAfter,46);
  await db.prepare('UPDATE email SET status=0,is_del=0 WHERE email_id=47').run();
  res=await request({after:46});data=parseHeadersResponse(await res.text());assert.equal(data.blocked,false);assert.equal(data.emails[0].emailId,47);assert.equal(data.emails[1].emailId,48);
});
test('security failure closes, mailbox remains byte-equivalent, expiry cleanup retains boundary',async()=>{
  const baseline=await db.prepare('SELECT * FROM email ORDER BY email_id').all();
  assert.equal((await request({},await mf.getWorker('missing-security'))).status,503);
  const now=Math.floor(Date.now()/1000);
  await security.prepare('INSERT INTO inbox_nonce VALUES (?,?,?),(?,?,?)').bind('expired',now-100,now-1,'future-boundary',now,now+120).run();
  assert.equal((await request()).status,200);
  assert.equal(await security.prepare("SELECT count(*) AS n FROM inbox_nonce WHERE nonce_hash='expired'").first('n'),0);
  assert.equal(await security.prepare("SELECT count(*) AS n FROM inbox_nonce WHERE nonce_hash='future-boundary'").first('n'),1);
  assert.deepEqual((await db.prepare('SELECT * FROM email ORDER BY email_id').all()).results,baseline.results);
  await security.exec('DROP TABLE inbox_nonce');
  assert.equal((await request()).status,503);
});
test('deterministic timestamp knife edge, storage failure and strict escaped JSON parsing',async()=>{
  const previous=Date.now;const second=Math.floor(previous()/1000);Date.now=()=>second*1000;
  try {
    const calls=[];
    const env={...config,db:{},inbox_security_db:{withSession(){calls.push('authenticated');throw new Error('private failure');}}};
    for (const delta of [-61,-60,60,61]) {
      const req=await signedRequest(secret,{after:10,timestamp:second+delta});
      const response=await inboxHeaders(req,env);assert.equal(response.status,Math.abs(delta)>60?401:503);assert(!((await response.text()).includes('private failure')));
    }
    assert.equal(calls.length,2);
  } finally {Date.now=previous;}
  for (const value of ['"{\\"version\\":1}"','{bad json}',JSON.stringify({version:1,emails:[]})]) assert.throws(()=>parseHeadersResponse(value));
});
test('existing attachment route serves local R2; legacy protected mail route still requires authentication',async()=>{
  const r2=await mf.getR2Bucket('r2','left');await r2.put('attachments/synthetic.txt','synthetic attachment');
  const attachment=await left.fetch('https://candidate.invalid/attachments/synthetic.txt');assert.equal(attachment.status,200);assert.equal(await attachment.text(),'synthetic attachment');
  const mail=await left.fetch('https://candidate.invalid/api/email/list',{headers:{Authorization:'invalid'}});assert.equal((await mail.json()).code,401);
});
test('old polling seconds and lifecycle remain functional with synthetic clock',async()=>{
  const source=readFileSync(new URL('../../../mail-vue/src/utils/mailbox-polling.js',import.meta.url),'utf8');
  const pure=source.slice(source.indexOf('export function createMailboxPoller'),source.indexOf('export function useMailboxPolling'));
  const {createMailboxPoller}=await import('data:text/javascript,'+encodeURIComponent(pure));
  let seconds=2,called=0,callback;const clock={setTimeout(fn,delay){assert.equal(delay,seconds*1000);callback=fn;return 1;},clearTimeout(){callback=undefined;}};
  const poll=createMailboxPoller(()=>seconds,async()=>{called++;},clock);poll.start();poll.start();await callback();assert.equal(called,1);poll.stop();assert.equal(callback,undefined);seconds=1;poll.start();assert.equal(callback,undefined);seconds=3;poll.sync();assert(callback);poll.stop();
  for(const hook of ['onMounted(poll.start)','onActivated(poll.start)','onDeactivated(poll.stop)','onBeforeUnmount(poll.stop)'])assert(source.includes(hook));
});

test('independent HMAC vector binds exact external path, method, canonical query, nonce and seconds',async()=>{
  const nonce='synthetic_nonce_for_vector';const timestamp=1234567890;
  const request=await signedRequest(secret,{after:10,limit:25,nonce,timestamp});
  const plaintext=['inbox-hmac-v2','GET','/api/integrations/inbox-headers','after=10&limit=25',String(timestamp),nonce].join('\n');
  const expected=createHmac('sha256',Buffer.from(secret,'hex')).update(plaintext).digest('hex');
  assert(request.headers.get('X-Inbox-Signature')===expected,'independent HMAC vector mismatch');
});
test('private binding config injection uses placeholders, supports isolated inbox_security_db, fails closed and removes stale output',()=>{
  const workerRoot=new URL('../../',import.meta.url).pathname;const generated=join(workerRoot,'wrangler.generated.toml');
  const baseEnv={...process.env,D1_DATABASE_NAME:'synthetic-inbox',D1_DATABASE_ID:['a'.repeat(8),'b'.repeat(4),'c'.repeat(4),'d'.repeat(4),'e'.repeat(12)].join('-'),KV_NAMESPACE_ID:'f'.repeat(32),R2_BUCKET_NAME:'synthetic-inbox'};
  delete baseEnv.INBOX_SECURITY_D1_NAME;delete baseEnv.INBOX_SECURITY_D1_ID;
  try {
    // 1. Default without INBOX_SECURITY_D1_*: succeeds with db/kv/r2 only
    const ok=spawnSync(process.execPath,['scripts/render-deploy-config.mjs'],{cwd:workerRoot,env:baseEnv,encoding:'utf8'});assert.equal(ok.status,0);
    let config=readFileSync(generated,'utf8');assert(!config.includes('${'));for(const name of ['db','kv','r2'])assert(config.includes(`binding = "${name}"`));assert(!config.includes('inbox_security_db'));

    // 2. Partial INBOX_SECURITY_D1_NAME missing ID -> fails closed and removes stale output
    const partial=spawnSync(process.execPath,['scripts/render-deploy-config.mjs'],{cwd:workerRoot,env:{...baseEnv,INBOX_SECURITY_D1_NAME:'synthetic-inbox-security'},encoding:'utf8'});
    assert.equal(partial.status,1);assert(!existsSync(generated));assert(!partial.stderr.includes('synthetic-inbox'));

    // 3. Reusing primary D1 ID or name for inbox_security_db -> fails closed
    const dup=spawnSync(process.execPath,['scripts/render-deploy-config.mjs'],{cwd:workerRoot,env:{...baseEnv,INBOX_SECURITY_D1_NAME:'synthetic-inbox-security',INBOX_SECURITY_D1_ID:baseEnv.D1_DATABASE_ID},encoding:'utf8'});
    assert.equal(dup.status,1);assert(!existsSync(generated));

    // 4. Distinct valid INBOX_SECURITY_D1_* -> emits isolated inbox_security_db binding
    const secId=['1'.repeat(8),'2'.repeat(4),'3'.repeat(4),'4'.repeat(4),'5'.repeat(12)].join('-');
    const withSec=spawnSync(process.execPath,['scripts/render-deploy-config.mjs'],{cwd:workerRoot,env:{...baseEnv,INBOX_SECURITY_D1_NAME:'synthetic-inbox-security',INBOX_SECURITY_D1_ID:secId},encoding:'utf8'});
    assert.equal(withSec.status,0,withSec.stderr);
    config=readFileSync(generated,'utf8');assert(!config.includes('${'));
    for(const name of ['db','inbox_security_db','kv','r2'])assert(config.includes(`binding = "${name}"`),name);
    assert(config.includes('database_name = "synthetic-inbox-security"'));

    // 5. Missing required primary variable -> fails closed without leaking input names
    const missing={...baseEnv};delete missing.D1_DATABASE_ID;const bad=spawnSync(process.execPath,['scripts/render-deploy-config.mjs'],{cwd:workerRoot,env:missing,encoding:'utf8'});assert.equal(bad.status,1);assert(!existsSync(generated));assert(!bad.stderr.includes('synthetic-inbox'));
  } finally {rmSync(generated,{force:true});}
});
test('multi-mailbox INBOX_HEADERS_MAILBOXES requires listed mailbox, enforces per-mailbox floor and isolates accounts',async()=>{
  await security.exec(readFileSync(new URL('../../security-migrations/0001-inbox-nonce.sql',import.meta.url),'utf8').replace(/^--.*$/gm,'').replaceAll('\n',' '));
  assert.equal((await request({after:10},multi)).status,400);
  assert.equal((await request({after:10,mailbox:'stranger@example.invalid'},multi)).status,400);
  assert.equal((await request({after:9,mailbox:'target@example.invalid'},multi)).status,400);

  const tRes=await request({after:10,mailbox:'target@example.invalid'},multi);
  assert.equal(tRes.status,200);
  const tData=parseHeadersResponse(await tRes.text());
  assert.equal(tData.mailbox,'target@example.invalid');
  assert.ok(tData.emails.every(row=>row.emailId!==12));

  const oRes=await request({after:0,mailbox:'other@example.invalid'},multi);
  assert.equal(oRes.status,200);
  const oData=parseHeadersResponse(await oRes.text());
  assert.equal(oData.mailbox,'other@example.invalid');
  assert.deepEqual(oData.emails.map(row=>row.emailId),[12]);
});
test('v3.7.0 trash rows skip cleanly and re-running auto-migration preserves seconds-based auto_refresh',async()=>{
  await insert(127,11,0,2);
  await insert(128,11,0,0);
  const trashRes=await request({after:126});
  assert.equal(trashRes.status,200);
  assert.equal(trashRes.headers.get('x-inbox-blocked-reason'),null);
  const trashData=parseHeadersResponse(await trashRes.text());
  assert.equal(trashData.blocked,false);
  assert.deepEqual(trashData.emails.map(row=>row.emailId),[128]);
  assert.equal(trashData.nextAfter,128);

  await regressionDb.prepare('UPDATE setting SET auto_refresh = 20').run();
  const regressionKv=await mf.getKVNamespace('kv','regression');
  await regressionKv.delete('setting:');
  const cfgRes=await regression.fetch('https://candidate.invalid/api/setting/websiteConfig');
  assert.equal(cfgRes.status,200);
  const cfgBody=await cfgRes.json();
  assert.equal(cfgBody.code,200);
  assert.equal(cfgBody.data.autoRefresh,20);
  assert.equal(await regressionDb.prepare('SELECT auto_refresh FROM setting LIMIT 1').first('auto_refresh'),20);

  const tables=(await regressionDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(r=>r.name);
  assert.ok(tables.includes('folder'));
  assert.ok(tables.includes('cache'));
  const emailCols=(await regressionDb.prepare('PRAGMA table_info(email)').all()).results.map(c=>c.name);
  for(const col of ['trash_time','folder_id','summary']) assert.ok(emailCols.includes(col),col);
  const settingCols=(await regressionDb.prepare('PRAGMA table_info(setting)').all()).results.map(c=>c.name);
  assert.ok(settingCols.includes('trash_clean_days'));
  const roleCols=(await regressionDb.prepare('PRAGMA table_info(role)').all()).results.map(c=>c.name);
  assert.ok(roleCols.includes('folder_count'));
});
