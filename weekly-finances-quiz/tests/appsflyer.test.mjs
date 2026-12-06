import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { appsFlyerPush,normalizeAppsFlyerPurchase,recordAppsFlyerPurchase,queueAppsFlyerPayments } from '../payments/appsflyer.mjs';
import { createAttribution,recordNotification } from '../payments/ledger.mjs';
import { normalizeTransaction,APPLE_BUNDLE_ID } from '../payments/apple.mjs';
import { flushPayments } from '../payments/metrica.mjs';
import { configureAppsFlyerAuth } from '../payments/appsflyer-setup.mjs';

const now=Date.now(),secret='fixture-only-authentication-secret-000000000';
const value={wf_environment:'Sandbox',wf_transaction_id:'10001',wf_original_transaction_id:'10001',
  af_content_id:'com.financialplan.premium.monthly',wf_purchase_time_ms:now-1000,wf_price_milliunits:199000,
  af_currency:'RUB',af_revenue:0,wf_storekit_verified:true,wf_user_initiated:true,wf_initial_purchase:true};
const body=(token,change={})=>({app_id:'id6756235224',event_name:'af_purchase',customer_user_id:token,
  event_value:JSON.stringify({...value,...(token?{wf_app_account_token:token}:{}),...change}),idfa:'never-store-this'});
async function fixture(fn){const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("ok")}}',compatibilityDate:'2026-08-06',d1Databases:['DB']});
  try{const db=await mf.getD1Database('DB');await db.exec((await readFile(new URL('../payments/schema.sql',import.meta.url),'utf8')).replace(/\n/g,' '));await fn(db);}finally{await mf.dispose();}}
const n=async(db,table)=>Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n);
const link=async db=>createAttribution(db,{analyticsAllowed:true,clientId:'123'},now-2000);

test('AppsFlyer rejects missing auth and oversized input before recording purchases',()=>fixture(async db=>{
  const env={PAYMENTS_DB:db,APPSFLYER_PAYMENTS_ENABLED:'1',APPSFLYER_PUSH_SECRET:secret};
  const req=(data,auth=secret)=>new Request('https://quiz.example/api/appsflyer/events',{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json'},body:data});
  assert.equal((await appsFlyerPush(req('{}','bad'),env)).status,401);
  assert.equal((await appsFlyerPush(req('{}'),{...env,APPSFLYER_PUSH_SECRET:undefined})).status,503);
  assert.equal((await appsFlyerPush(req('x'.repeat(65537)),env)).status,413);
  const token=await link(db);
  assert.equal((await appsFlyerPush(req(JSON.stringify(body(token)),'Bearer '+secret),env,{now})).status,200);
  assert.equal(await n(db,'appsflyer_purchases'),1);
  assert.equal(await n(db,'payment_conversions'),0);
}));
test('only exact app and StoreKit purchase metadata are accepted; CUID cannot override the transaction token',()=>{
  for(const change of [{wf_environment:'unknown'},{af_currency:'usd'},{wf_price_milliunits:0},{wf_price_milliunits:199001,af_revenue:199},
    {wf_storekit_verified:false},{wf_user_initiated:false},{wf_purchase_time_ms:now+600000},{af_content_id:'another-app'},
    {wf_app_account_token:'invalid'}])assert.throws(()=>normalizeAppsFlyerPurchase(body(undefined,change),now));
  assert.throws(()=>normalizeAppsFlyerPurchase({...body(),app_id:'wrong'},now));
  const token=crypto.randomUUID();assert.throws(()=>normalizeAppsFlyerPurchase({...body(token),customer_user_id:crypto.randomUUID()},now));
  assert.equal(normalizeAppsFlyerPurchase({...body(),event_name:'install'},now),null);
});
test('duplicate retargeting deliveries and conflicting token changes cannot duplicate or reassign a payment',()=>fixture(async db=>{
  const token=await link(db),t=normalizeAppsFlyerPurchase(body(token),now);
  await Promise.all([recordAppsFlyerPurchase(db,t),recordAppsFlyerPurchase(db,t)]);
  await queueAppsFlyerPayments(db,now,'Sandbox');await queueAppsFlyerPayments(db,now,'Sandbox');
  assert.equal(await n(db,'appsflyer_purchases'),1);assert.equal(await n(db,'sandbox_payment_conversions'),1);
  await assert.rejects(()=>recordAppsFlyerPurchase(db,{...t,appAccountToken:crypto.randomUUID()}),e=>e.status===409);
  assert.equal((await db.prepare('SELECT app_account_token FROM appsflyer_purchases').first()).app_account_token,token);
}));
test('unmatched purchases stay unattributed while linked non-initial Sandbox purchases qualify',()=>fixture(async db=>{
  await link(db);
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(),now));
  const token=await link(db);
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,{wf_transaction_id:'10002',wf_initial_purchase:false}),now));
  await queueAppsFlyerPayments(db,now,'Sandbox');
  assert.equal(await n(db,'sandbox_payment_conversions'),1);
  assert.equal((await db.prepare('SELECT app_account_token FROM sandbox_payment_conversions').first()).app_account_token,token);
}));
test('Sandbox event exports only QA goal without revenue and production remains separate',()=>fixture(async db=>{
  const token=await link(db);
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,{wf_transaction_id:'10002',wf_initial_purchase:false}),now));
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,{wf_environment:'Production',af_revenue:199}),now));
  const env={PAYMENTS_DB:db,PAYMENT_EXPORT_ENABLED:'1',SANDBOX_METRICA_EXPORT_ENABLED:'1',METRICA_OAUTH_TOKEN:'fixture',METRICA_COUNTER_ID:'123'};
  const csv=[];const fetcher=async(url,options)=>{csv.push(await options.body.get('file').text());return Response.json({uploading:{id:csv.length}});};
  await flushPayments(env,{fetcher,now,environment:'Sandbox'});
  await flushPayments(env,{fetcher,now});
  assert.match(csv[0],/,qa_testflight_payment,/);assert.equal(csv[0].split('\n')[0],'ClientId,Target,DateTime');
  assert.match(csv[1],/,app_first_payment,\d+,199,RUB/);
}));
test('distinct Sandbox transactions for one UUID export once each, including after upload processing',()=>fixture(async db=>{
  const token=await link(db);
  const first=normalizeAppsFlyerPurchase(body(token,{wf_transaction_id:'10002',wf_initial_purchase:false}),now);
  const second=normalizeAppsFlyerPurchase(body(token,{wf_transaction_id:'10003',wf_initial_purchase:false,wf_purchase_time_ms:now-500}),now);
  await recordAppsFlyerPurchase(db,first);await recordAppsFlyerPurchase(db,second);
  const env={PAYMENTS_DB:db,SANDBOX_METRICA_EXPORT_ENABLED:'1',METRICA_OAUTH_TOKEN:'fixture',METRICA_COUNTER_ID:'123'};
  const csv=[];const fetcher=async(url,options)=>{
    if(options.method!=='POST')return Response.json({uploading:{status:'PROCESSED'}});
    csv.push(await options.body.get('file').text());return Response.json({uploading:{id:csv.length}});
  };
  await flushPayments(env,{fetcher,now,environment:'Sandbox'});
  await recordAppsFlyerPurchase(db,first);
  await flushPayments(env,{fetcher,now,environment:'Sandbox'});
  await flushPayments(env,{fetcher,now,environment:'Sandbox'});
  assert.equal(csv.length,2);assert.equal(await n(db,'sandbox_payment_conversions'),2);
  assert.equal(await n(db,'payment_conversions'),0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM sandbox_payment_conversions WHERE state='processed' AND attempts=1").first()).n,2);
  for(const file of csv){assert.match(file,/,qa_testflight_payment,/);assert.equal(file.split('\n')[0],'ClientId,Target,DateTime');}
}));
test('Production still excludes non-initial payments and keeps only the first paid transaction per UUID',()=>fixture(async db=>{
  const token=await link(db),nonInitialToken=await link(db);
  const production={wf_environment:'Production',af_revenue:199};
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(nonInitialToken,{...production,wf_transaction_id:'10002',wf_initial_purchase:false}),now));
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,production),now));
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,{...production,wf_transaction_id:'10003',wf_original_transaction_id:'10003',wf_purchase_time_ms:now-500}),now));
  await queueAppsFlyerPayments(db,now,'Production');await queueAppsFlyerPayments(db,now,'Production');
  assert.equal(await n(db,'payment_conversions'),1);assert.equal(await n(db,'sandbox_payment_conversions'),0);
  assert.equal((await db.prepare('SELECT transaction_id FROM payment_conversions').first()).transaction_id,'10001');
  await assert.rejects(()=>queueAppsFlyerPayments(db,now,'unknown'),/Unsupported payment environment/);
}));
test('Sandbox relaxation still rejects expired links and links created after the purchase',()=>fixture(async db=>{
  const expired=await createAttribution(db,{analyticsAllowed:true,clientId:'123'},now-22*86400000);
  const later=await createAttribution(db,{analyticsAllowed:true,clientId:'123'},now);
  for(const [token,id] of [[expired,'10002'],[later,'10003']]){
    await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,{wf_transaction_id:id,wf_initial_purchase:false}),now));
  }
  await queueAppsFlyerPayments(db,now,'Sandbox');assert.equal(await n(db,'sandbox_payment_conversions'),0);
}));
test('Sandbox migration preserves upload state and transaction deduplication while permitting another test purchase',()=>fixture(async db=>{
  await db.exec('DROP TABLE sandbox_payment_conversions');
  await db.exec((await readFile(new URL('../payments/0002_sandbox_conversions.sql',import.meta.url),'utf8')).replace(/\n/g,' '));
  const token=await link(db);
  await db.prepare('INSERT INTO sandbox_payment_conversions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind('anon:'+token,token,'10001',now-1000,199000,'RUB','uploaded','456',now-500,1).run();
  await db.exec((await readFile(new URL('../payments/0004_sandbox_transaction_conversions.sql',import.meta.url),'utf8')).replace(/\n/g,' '));
  const original=await db.prepare('SELECT * FROM sandbox_payment_conversions').first();
  assert.equal(original.state,'uploaded');assert.equal(original.uploading_id,'456');assert.equal(original.attempts,1);
  for(const id of ['10001','10002'])await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase(body(token,{wf_transaction_id:id,wf_initial_purchase:false}),now));
  await queueAppsFlyerPayments(db,now,'Sandbox');
  assert.deepEqual(await db.prepare("SELECT * FROM sandbox_payment_conversions WHERE transaction_id='10001'").first(),original);
  assert.equal(await n(db,'sandbox_payment_conversions'),2);
  assert.equal(await n(db,'payment_conversions'),0);
}));
for(const first of ['Apple','AppsFlyer'])test(`${first} arriving first does not double-count the transaction`,()=>fixture(async db=>{
  const token=await link(db);const t=normalizeAppsFlyerPurchase(body(token),now);
  const notification={notificationUUID:crypto.randomUUID(),notificationType:'SUBSCRIBED',subtype:'INITIAL_BUY'};
  const transaction=normalizeTransaction(notification,{bundleId:APPLE_BUNDLE_ID,environment:'Sandbox',productId:value.af_content_id,
    transactionId:'10001',originalTransactionId:'10001',appAccountToken:token,appTransactionId:'5001',price:199000,currency:'RUB',
    purchaseDate:now-1000,originalPurchaseDate:now-1000,inAppOwnershipType:'PURCHASED',type:'Auto-Renewable Subscription',transactionReason:'PURCHASE'},'Sandbox',now);
  const apple=()=>recordNotification(db,notification,transaction,'Sandbox',now);
  const af=async()=>{await recordAppsFlyerPurchase(db,t);await queueAppsFlyerPayments(db,now,'Sandbox');};
  if(first==='Apple'){await apple();await flushPayments({PAYMENTS_DB:db,SANDBOX_METRICA_EXPORT_ENABLED:'1'},{now,environment:'Sandbox'});await af();}
  else{await af();await apple();}
  await queueAppsFlyerPayments(db,now,'Sandbox');
  assert.equal(await n(db,'sandbox_payment_conversions'),1);
}));

test('one-time AppsFlyer auth setup is idempotent and never saves credentials to D1',()=>fixture(async db=>{
  const env={PAYMENTS_DB:db,APPSFLYER_PUSH_SECRET:secret,APPSFLYER_API_V2_TOKEN:'fixture-api-token'};
  let calls=0;
  const fetcher=async(url,request)=>{
    calls++;assert.equal(url,'https://hq1.appsflyer.com/api/pushapi/v1.0/tokens/app/id6756235224');
    assert.equal(request.method,'PUT');assert.equal(request.headers.Authorization,'Bearer fixture-api-token');
    assert.deepEqual(JSON.parse(request.body),{token:secret,token_name:'Authorization'});
    return new Response(null,{status:200});
  };
  assert.deepEqual(await configureAppsFlyerAuth(env,{fetcher,now}),{configured:true});
  const saved=await db.prepare('SELECT * FROM appsflyer_setup').first();
  assert.match(saved.fingerprint,/^[a-f0-9]{64}$/);assert.equal(saved.configured_at,now);
  assert.equal(JSON.stringify(saved).includes(secret),false);
  assert.deepEqual(await configureAppsFlyerAuth({...env,APPSFLYER_API_V2_TOKEN:undefined},{fetcher,now}),{configured:true});
  assert.equal(calls,1);
}));
test('AppsFlyer auth setup preserves an unpaid-plan or rejected-token failure for diagnosis',()=>fixture(async db=>{
  const env={PAYMENTS_DB:db,APPSFLYER_PUSH_SECRET:secret,APPSFLYER_API_V2_TOKEN:'fixture-api-token'};
  assert.deepEqual(await configureAppsFlyerAuth(env,{fetcher:async()=>new Response(null,{status:402}),now}),{configured:false,http_status:402});
  assert.equal(await n(db,'appsflyer_setup'),0);
}));
