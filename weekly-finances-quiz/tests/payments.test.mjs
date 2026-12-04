import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { APPLE_BUNDLE_ID,normalizeTransaction,verifyApple } from '../payments/apple.mjs';
import { createAttribution,recordNotification,validAttribution } from '../payments/ledger.mjs';
import { flushPayments,conversionCsv,SANDBOX_PAYMENT_GOAL } from '../payments/metrica.mjs';
import { appleNotification } from '../payments/handler.mjs';
import { createHandler } from '../worker-handler.mjs';
import { ATTRIBUTION_WINDOW_MS } from '../payments/ledger.mjs';

const now=Date.now(),product='com.financialplan.premium.monthly';
const base={bundleId:APPLE_BUNDLE_ID,environment:'Production',transactionId:'10001',originalTransactionId:'10001',appTransactionId:'50001',productId:product,price:1990,currency:'USD',purchaseDate:now-1000,originalPurchaseDate:now-1000,inAppOwnershipType:'PURCHASED',type:'Auto-Renewable Subscription',transactionReason:'PURCHASE',quantity:1};
const notification=(overrides={})=>({notificationUUID:crypto.randomUUID(),notificationType:'SUBSCRIBED',subtype:'INITIAL_BUY',signedDate:now,...overrides});
async function fixture(fn){
  // The installed workerd binary currently supports dates through 2026-08-06.
  // Production retains 2026-11-05 and is checked separately after deployment.
  const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("ok")}}',compatibilityDate:'2026-08-06',d1Databases:['DB']});
  try{const db=await mf.getD1Database('DB');await db.exec((await readFile(new URL('../payments/schema.sql',import.meta.url),'utf8')).replace(/\n/g,' '));await fn(db);}finally{await mf.dispose();}
}
async function linked(db){return createAttribution(db,{analyticsAllowed:true,clientId:'1234567890123456789',yclid:'9876543210987654321'},now-2000);}
const count=async(db,table)=>Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n);
const save=(db,n,t)=>recordNotification(db,n,normalizeTransaction(n,t,t.environment,now),t.environment,now);

test('attribution requires explicit analytics permission and numeric string IDs',()=>{
  assert.equal(validAttribution({analyticsAllowed:true,clientId:'123'}),true);
  for(const value of [{clientId:'123'},{analyticsAllowed:false,clientId:'123'},{analyticsAllowed:true,clientId:123},{analyticsAllowed:true,clientId:'=FORMULA'},{analyticsAllowed:true,clientId:'123',income:4000}])assert.equal(Boolean(validAttribution(value)),false);
});
test('verified quiz completion stores the ID mapping and returns only the app token and expiry',()=>fixture(async db=>{
  const origin='https://quiz.example';
  const request=()=>new Request(origin+'/api/complete',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({token:'local-fixture-verification',attribution:{analyticsAllowed:true,clientId:'123',yclid:'456'}})});
  const env={PUBLIC_ORIGIN:origin,PAYMENTS_DB:db,PAYMENT_ATTRIBUTION_ENABLED:'1'};
  const approved=createHandler({verify:async()=>({ok:true,status:200,verified:true})});
  const start=Date.now();
  const body=await (await approved(request(),env)).json();
  assert.equal(body.verified,true);
  assert.match(body.appAccountToken,/^[0-9a-f-]{36}$/);
  const stored=await db.prepare('SELECT * FROM payment_attribution WHERE app_account_token=?').bind(body.appAccountToken).first();
  assert.equal(stored.client_id,'123');assert.equal(stored.yclid,'456');
  assert.equal(body.appAccountTokenExpiresAt,stored.expires_at);
  assert.ok(body.appAccountTokenExpiresAt>=start+ATTRIBUTION_WINDOW_MS);
  assert.deepEqual(Object.keys(body).sort(),['appAccountToken','appAccountTokenExpiresAt','ok','status','verified']);
  assert.equal((await (await approved(request(),{...env,PAYMENT_ATTRIBUTION_ENABLED:'0'})).json()).appAccountToken,undefined);
  const denied=createHandler({verify:async()=>({ok:false,status:403,verified:false})});
  assert.equal((await (await denied(request(),env)).json()).appAccountToken,undefined);
  assert.equal(await count(db,'payment_attribution'),1);
}));
test('first linked production payment is queued once, including concurrent duplicate deliveries',()=>fixture(async db=>{
  const appAccountToken=await linked(db),n=notification(),t={...base,appAccountToken};
  await Promise.all([save(db,n,t),save(db,n,t)]);
  assert.equal(await count(db,'apple_notifications'),1);assert.equal(await count(db,'apple_transactions'),1);assert.equal(await count(db,'payment_conversions'),1);
}));
test('sandbox and unmatched purchases never become advertising conversions',()=>fixture(async db=>{
  const appAccountToken=await linked(db);
  await save(db,notification(),{...base,environment:'Sandbox',appAccountToken});
  await save(db,notification(),{...base});
  assert.equal(await count(db,'apple_transactions'),2);assert.equal(await count(db,'payment_conversions'),0);
}));
test('unknown renewals, resubscriptions, zero/missing price, shared purchases and upgrades are excluded',()=>fixture(async db=>{
  const appAccountToken=await linked(db);
  const cases=[
    [notification({notificationType:'DID_RENEW'}),{transactionReason:'RENEWAL'}],
    [notification({subtype:'RESUBSCRIBE'}),{}],
    [notification(),{price:0,offerDiscountType:'FREE_TRIAL'}],
    [notification(),{price:undefined}],
    [notification(),{currency:undefined}],
    [notification(),{inAppOwnershipType:'FAMILY_SHARED'}],
    [notification(),{isUpgraded:true}],
  ];
  for(let i=0;i<cases.length;i++){const [n,change]=cases[i];await save(db,n,{...base,appAccountToken,transactionId:String(11000+i),originalTransactionId:String(11000+i),...change});}
  assert.equal(await count(db,'payment_conversions'),0);
}));
test('trial to first paid renewal works with out-of-order notifications',()=>fixture(async db=>{
  const appAccountToken=await linked(db);
  await save(db,notification({notificationType:'DID_RENEW'}),{...base,appAccountToken,transactionId:'10002',transactionReason:'RENEWAL',originalPurchaseDate:now-1500});
  assert.equal(await count(db,'payment_conversions'),0);
  await save(db,notification(),{...base,appAccountToken,price:0,offerDiscountType:'FREE_TRIAL',purchaseDate:now-1500,originalPurchaseDate:now-1500});
  assert.equal(await count(db,'payment_conversions'),1);
  await save(db,notification({notificationType:'DID_RENEW'}),{...base,appAccountToken,transactionId:'10003',transactionReason:'RENEWAL',purchaseDate:now-500});
  assert.equal(await count(db,'payment_conversions'),1);
}));
test('refund before export cancels pending conversion and cannot be undone by a duplicate purchase',()=>fixture(async db=>{
  const appAccountToken=await linked(db);await save(db,notification(),{...base,appAccountToken});
  await save(db,notification({notificationType:'REFUND'}),{...base,appAccountToken,revocationDate:now});
  await save(db,notification(),{...base,appAccountToken});
  assert.equal((await db.prepare('SELECT state FROM payment_conversions').first()).state,'revoked');
  assert.equal((await db.prepare('SELECT revoked FROM apple_transactions').first()).revoked,1);
}));
test('conversion upload is serialized, correctly priced, and polled separately',()=>fixture(async db=>{
  const appAccountToken=await linked(db);await save(db,notification(),{...base,appAccountToken});
  const env={PAYMENTS_DB:db,PAYMENT_EXPORT_ENABLED:'1',METRICA_OAUTH_TOKEN:'test-only-not-a-real-token',METRICA_COUNTER_ID:'123'};
  let uploads=0;
  const fetcher=async(url,options)=>{
    if(options.method==='POST'){
      uploads++;const csv=await options.body.get('file').text();assert.match(csv,/Yclid,Target,DateTime,Price,Currency/);assert.match(csv,/,app_first_payment,\d+,1.99,USD/);
      return Response.json({uploading:{id:100,status:'UPLOADED'}});
    }
    return Response.json({uploading:{id:100,status:'PROCESSED'}});
  };
  await Promise.all([flushPayments(env,{fetcher,now}),flushPayments(env,{fetcher,now})]);assert.equal(uploads,1);
  await flushPayments(env,{fetcher,now});assert.equal((await db.prepare('SELECT state FROM payment_conversions').first()).state,'processed');
}));
test('ambiguous upload response is not retried and disabled export performs no network calls',()=>fixture(async db=>{
  const appAccountToken=await linked(db);await save(db,notification(),{...base,appAccountToken});
  const env={PAYMENTS_DB:db,PAYMENT_EXPORT_ENABLED:'1',METRICA_OAUTH_TOKEN:'test-only-not-a-real-token',METRICA_COUNTER_ID:'123'};let calls=0;
  const fetcher=async()=>{calls++;throw new Error('connection lost');};
  await flushPayments({...env,PAYMENT_EXPORT_ENABLED:'0'},{fetcher,now});assert.equal(calls,0);
  await flushPayments(env,{fetcher,now});await flushPayments(env,{fetcher,now});assert.equal(calls,1);
  assert.equal((await db.prepare('SELECT state FROM payment_conversions').first()).state,'uncertain');
}));

test('TestFlight export uses a separate goal without revenue and cannot consume the production conversion',()=>fixture(async db=>{
  const appAccountToken=await linked(db);
  await save(db,notification(),{...base,environment:'Sandbox',appAccountToken});
  await save(db,notification(),{...base,appAccountToken});
  const env={PAYMENTS_DB:db,PAYMENT_EXPORT_ENABLED:'1',METRICA_OAUTH_TOKEN:'test-only-not-a-real-token',METRICA_COUNTER_ID:'123'};
  const files=[];
  const fetcher=async(url,options)=>{
    files.push(await options.body.get('file').text());
    return Response.json({uploading:{id:200+files.length,status:'UPLOADED'}});
  };
  await flushPayments(env,{fetcher,now,environment:'Sandbox'});
  assert.equal(files.length,0);assert.equal(await count(db,'sandbox_payment_conversions'),0);
  await flushPayments({...env,SANDBOX_METRICA_EXPORT_ENABLED:'1'},{fetcher,now,environment:'Sandbox'});
  assert.match(files[0],new RegExp(`,${SANDBOX_PAYMENT_GOAL},`));
  assert.doesNotMatch(files[0],/Price|Currency|1\.99|,app_first_payment,/);
  await flushPayments(env,{fetcher,now});
  assert.match(files[1],/,app_first_payment,\d+,1\.99,USD/);
  assert.equal((await db.prepare('SELECT state FROM sandbox_payment_conversions').first()).state,'uploaded');
  assert.equal((await db.prepare('SELECT state FROM payment_conversions').first()).state,'uploaded');
}));

test('a rejected OAuth token preserves a conversion for delivery after authorization is repaired',()=>fixture(async db=>{
  const appAccountToken=await linked(db);await save(db,notification(),{...base,appAccountToken});
  const env={PAYMENTS_DB:db,PAYMENT_EXPORT_ENABLED:'1',METRICA_OAUTH_TOKEN:'test-only-not-a-real-token',METRICA_COUNTER_ID:'123'};
  await flushPayments(env,{fetcher:async()=>new Response('',{status:401}),now});
  assert.equal((await db.prepare('SELECT state FROM payment_conversions').first()).state,'pending');
  await flushPayments(env,{fetcher:async()=>Response.json({uploading:{id:300}}),now:now+1000});
  assert.equal((await db.prepare('SELECT state FROM payment_conversions').first()).state,'uploaded');
}));
test('Apple endpoint rejects forged, oversized and malformed requests without recording data',()=>fixture(async db=>{
  const env={PAYMENTS_DB:db};const req=body=>new Request('https://quiz.example/api/apple/notifications/production',{method:'POST',headers:{'Content-Type':'application/json'},body});
  assert.equal((await appleNotification(req('{broken'),env,'Production')).status,400);
  assert.equal((await appleNotification(req('x'.repeat(131073)),env,'Production')).status,413);
  assert.equal((await appleNotification(req(JSON.stringify({signedPayload:'x'.repeat(40)})),env,'Production')).status,400);
  assert.equal(await count(db,'apple_notifications'),0);
  await assert.rejects(()=>verifyApple('x'.repeat(40),'Production'));
}));
test('verified Apple test notification succeeds without manufacturing a payment',()=>fixture(async db=>{
  const n=notification({notificationType:'TEST'});
  const request=new Request('https://quiz.example/api/apple/notifications/sandbox',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({signedPayload:'fixture-signed-payload-is-not-a-real-token'})});
  assert.equal((await appleNotification(request,{PAYMENTS_DB:db},'Sandbox',{verify:async()=>({notification:n,transaction:null}),now})).status,200);
  assert.equal(await count(db,'apple_notifications'),1);assert.equal(await count(db,'apple_transactions'),0);assert.equal(await count(db,'payment_conversions'),0);
}));
test('CSV refuses invalid identifiers and maps Apple milliunits to currency units',()=>{
  assert.equal(conversionCsv({price_milliunits:1990,currency:'USD',purchase_date:100000},{client_id:'123'}),'ClientId,Target,DateTime,Price,Currency\n123,app_first_payment,100,1.99,USD\n');
  assert.throws(()=>conversionCsv({price_milliunits:1990,currency:'USD',purchase_date:100000},{client_id:'=bad'}));
});
