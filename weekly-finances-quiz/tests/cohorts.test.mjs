import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { APPLE_BUNDLE_ID,normalizeTransaction } from '../payments/apple.mjs';
import { createAttribution,recordNotification } from '../payments/ledger.mjs';
import { paymentReport,paymentReportQueries } from '../payments/cohorts.mjs';
import { normalizeAppsFlyerPurchase,recordAppsFlyerPurchase } from '../payments/appsflyer.mjs';

const DAY=86400000,now=Date.now(),start=now-40*DAY,end=start+31*DAY;
const base={bundleId:APPLE_BUNDLE_ID,environment:'Production',productId:'com.financialplan.premium.monthly',
  transactionId:'10001',originalTransactionId:'10001',appTransactionId:'50001',purchaseDate:start,
  originalPurchaseDate:start,price:0,currency:'USD',offerDiscountType:'FREE_TRIAL',expiresDate:end,
  inAppOwnershipType:'PURCHASED',type:'Auto-Renewable Subscription',transactionReason:'PURCHASE'};
const notification=(type='SUBSCRIBED')=>({notificationUUID:crypto.randomUUID(),notificationType:type,subtype:'INITIAL_BUY'});
async function fixture(fn){const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("ok")}}',compatibilityDate:'2026-08-06',d1Databases:['DB']});
  try{const db=await mf.getD1Database('DB');await db.exec((await readFile(new URL('../payments/schema.sql',import.meta.url),'utf8')).replace(/\n/g,' '));await fn(db);}finally{await mf.dispose();}}
const link=(db,when=start-1000)=>createAttribution(db,{analyticsAllowed:true,clientId:'123'},when);
const save=(db,t,n=notification())=>recordNotification(db,n,normalizeTransaction(n,t,t.environment,now),t.environment,now);
const charge=(token,change={})=>({...base,appAccountToken:token,transactionId:'10002',price:1990,purchaseDate:end,
  expiresDate:end+31*DAY,transactionReason:'RENEWAL',offerDiscountType:undefined,...change});

test('a verified first charge on day 31 remains linked to its trial/quiz outside the Metrica queue',()=>fixture(async db=>{
  const token=await link(db),t={...base,appAccountToken:token};
  await save(db,charge(token),notification('DID_RENEW')); // Out-of-order delivery.
  await save(db,t);await save(db,t);
  const r=await paymentReport(db,{now,observationDays:7});
  assert.equal(r.cohorts.length,1);
  assert.equal(r.cohorts[0].trials,1);assert.equal(r.cohorts[0].maturity,'mature');
  assert.equal(r.cohorts[0].first_charges_in_observation,1);assert.equal(r.cohorts[0].quiz_linked_first_charges,1);
  assert.equal(r.cohorts[0].first_charges_after_metrica_window,1);assert.equal(r.cohorts[0].trial_to_first_charge_rate,1);
  assert.equal(r.charges[0].first_payments,1);assert.equal(r.charges[0].gross_charged_amount,1.99);
  assert.equal(r.charges[0].link_status,'quiz_linked');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM payment_conversions').first()).n,0);
  assert.equal(JSON.stringify(r).includes(token),false);assert.equal(JSON.stringify(r).includes('app_account_token'),false);
}));
test('duplicate delivery, later renewal and refund do not create another first payment or erase the charge',()=>fixture(async db=>{
  const token=await link(db);await save(db,{...base,appAccountToken:token});
  const paid=charge(token),n=notification('DID_RENEW');
  await save(db,paid,n);await save(db,paid,n);
  await save(db,charge(token,{transactionId:'10003',purchaseDate:end+DAY}),notification('DID_RENEW'));
  await save(db,{...paid,revocationDate:now},notification('REFUND'));
  await save(db,paid,n);
  const r=await paymentReport(db,{now});
  assert.equal(r.cohorts[0].trials,1);assert.equal(r.cohorts[0].first_charges_to_date,1);
  assert.equal(r.cohorts[0].refunded_first_charges,1);assert.equal(r.charges[0].verified_charges,2);
  assert.equal(r.charges[0].first_payments,1);assert.equal(r.charges[0].revoked_charges,1);
}));
test('unmatched and changed-token purchases remain separate without guessing a quiz visitor',()=>fixture(async db=>{
  const token=await link(db),other=await link(db);
  await save(db,{...base,appAccountToken:token});await save(db,charge(other),notification('DID_RENEW'));
  await save(db,{...base,transactionId:'20001',originalTransactionId:'20001',appTransactionId:'60001'});
  await save(db,charge(undefined,{transactionId:'20002',originalTransactionId:'20001',appTransactionId:'60001'}),notification('DID_RENEW'));
  const r=await paymentReport(db,{now});
  assert.equal(r.cohorts[0].trials,2);assert.equal(r.cohorts[0].quiz_linked_trials,1);
  assert.equal(r.cohorts[0].first_charges_to_date,2);assert.equal(r.cohorts[0].quiz_linked_first_charges,0);
  assert.equal(r.charges.find(x=>x.link_status==='missing_token').verified_charges,1);
}));
test('immature/unknown trial ends never receive a final conversion rate and Sandbox is isolated',()=>fixture(async db=>{
  const token=await link(db);
  await save(db,{...base,appAccountToken:token,purchaseDate:now-DAY,originalPurchaseDate:now-DAY,expiresDate:now+30*DAY});
  await save(db,{...base,transactionId:'20001',originalTransactionId:'20001',expiresDate:undefined});
  await save(db,{...base,environment:'Sandbox',appAccountToken:token});
  await save(db,charge(token,{environment:'Sandbox'}),notification('DID_RENEW'));
  const r=await paymentReport(db,{now});
  assert.equal(r.charges.length,0);assert.equal(r.cohorts.length,2);
  for(const c of r.cohorts)assert.equal(c.trial_to_first_charge_rate,null);
  const sandbox=await paymentReport(db,{now,environment:'Sandbox'});assert.equal(sandbox.charges.length,1);
}));
test('shared purchases and unverified client reports do not become Apple-verified revenue',()=>fixture(async db=>{
  await save(db,{...base,inAppOwnershipType:'FAMILY_SHARED'});
  await save(db,charge(undefined,{inAppOwnershipType:'FAMILY_SHARED'}),notification('DID_RENEW'));
  await recordAppsFlyerPurchase(db,normalizeAppsFlyerPurchase({app_id:'id6756235224',event_name:'af_purchase',event_value:{
    wf_environment:'Production',wf_transaction_id:'20001',wf_original_transaction_id:'20001',
    af_content_id:base.productId,wf_purchase_time_ms:start,wf_price_milliunits:1990,af_currency:'USD',af_revenue:1.99,
    wf_storekit_verified:true,wf_user_initiated:true,wf_initial_purchase:true}},now));
  const r=await paymentReport(db,{now});assert.equal(r.charges.length,0);assert.equal(r.cohorts.length,0);
  assert.equal(r.diagnostics[0].apple_rows_excluded_from_owned_charges,2);
  assert.equal(r.diagnostics[0].appsflyer_client_reports,1);
  assert.throws(()=>paymentReportQueries({now,environment:'wrong'}));assert.throws(()=>paymentReportQueries({now,observationDays:-1}));
}));
test('cohort migration preserves old ledger records and does not invent a trial expiry',()=>fixture(async db=>{
  await db.exec('DROP TABLE apple_transactions');
  const schema=await readFile(new URL('../payments/schema.sql',import.meta.url),'utf8');
  await db.exec(schema.replace('  owned INTEGER CHECK (owned IN (0,1)),\n  expires_date INTEGER,\n','').replace(/\n/g,' '));
  await db.prepare(`INSERT INTO apple_transactions
    (environment,transaction_id,original_transaction_id,product_id,purchase_date,free_trial,received_at)
    VALUES ('Production','10001','10001',?, ?,1,?)`).bind(base.productId,start,now).run();
  await db.exec((await readFile(new URL('../payments/0005_trial_cohorts.sql',import.meta.url),'utf8')).replace(/\n/g,' '));
  const old=await db.prepare('SELECT owned,expires_date FROM apple_transactions').first();
  assert.equal(old.owned,1);assert.equal(old.expires_date,null);
  const r=await paymentReport(db,{now});assert.equal(r.cohorts[0].maturity,'unknown_trial_end');
}));
