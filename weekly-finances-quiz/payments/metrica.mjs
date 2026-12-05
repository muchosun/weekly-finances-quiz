import { claimConversion, attributionFor, queueFirstPayments, conversionTable } from './ledger.mjs';
import { queueAppsFlyerFirstPayments } from './appsflyer.mjs';

export const PAYMENT_GOAL='app_first_payment';
export const SANDBOX_PAYMENT_GOAL='qa_testflight_payment';
export function conversionCsv(row,attribution,goal=PAYMENT_GOAL) {
  if(![PAYMENT_GOAL,SANDBOX_PAYMENT_GOAL].includes(goal))throw new Error('Invalid payment goal');
  const id=attribution.yclid||attribution.client_id;
  if(!/^\d+$/.test(id)||!Number.isSafeInteger(row.price_milliunits)||row.price_milliunits<=0||!/^[A-Z]{3}$/.test(row.currency))throw new Error('Invalid conversion');
  const columns=`${attribution.yclid?'Yclid':'ClientId'},Target,DateTime`;
  const values=`${id},${goal},${Math.floor(row.purchase_date/1000)}`;
  // A verified TestFlight purchase tests delivery without adding fictitious revenue.
  return goal===SANDBOX_PAYMENT_GOAL?`${columns}\n${values}\n`:`${columns},Price,Currency\n${values},${row.price_milliunits/1000},${row.currency}\n`;
}

export async function flushPayments(env,{fetcher=fetch,now=Date.now(),environment='Production'}={}) {
  const table=conversionTable(environment);
  const sandbox=environment==='Sandbox';
  if(sandbox&&env.SANDBOX_METRICA_EXPORT_ENABLED!=='1')return {enabled:false};
  const goal=sandbox?SANDBOX_PAYMENT_GOAL:PAYMENT_GOAL;
  const db=env.PAYMENTS_DB;
  if(!db)return {enabled:false};
  await queueFirstPayments(db,now,environment);
  await queueAppsFlyerFirstPayments(db,now,environment);
  // A lost HTTP response must not automatically create a duplicate conversion.
  await db.prepare(`UPDATE ${table} SET state='uncertain' WHERE state='sending' AND updated_at<?`).bind(now-300000).run();
  if((!sandbox&&env.PAYMENT_EXPORT_ENABLED!=='1')||!env.METRICA_OAUTH_TOKEN)return {enabled:false};
  const counter=String(env.METRICA_COUNTER_ID||'');
  if(!/^\d+$/.test(counter))throw new Error('Counter not configured');
  const pending=await db.prepare(`SELECT subject_key,uploading_id FROM ${table} WHERE state='uploaded' LIMIT 10`).all();
  for(const row of pending.results){
    try {
      const r=await fetcher(`https://api-metrika.yandex.net/management/v1/counter/${counter}/offline_conversions/uploading/${row.uploading_id}`,{headers:{Authorization:`OAuth ${env.METRICA_OAUTH_TOKEN}`},signal:AbortSignal.timeout(15000)});
      if(!r.ok)continue;
      const data=await r.json();const status=data.uploading?.status;
      if(['PROCESSED','LINKAGE_FAILURE'].includes(status))await db.prepare(`UPDATE ${table} SET state=?,updated_at=? WHERE subject_key=? AND state='uploaded'`).bind(status==='PROCESSED'?'processed':'unmatched',now,row.subject_key).run();
    }catch{/* Keep the uploading ID for safe later status checks. */}
  }
  const row=await claimConversion(db,now,environment);
  if(!row)return {enabled:true,sent:0};
  try {
    const attribution=await attributionFor(db,row.app_account_token);
    const file=new FormData();file.append('file',new Blob([conversionCsv(row,attribution,goal)],{type:'text/csv'}),'first-payment.csv');
    const response=await fetcher(`https://api-metrika.yandex.net/management/v1/counter/${counter}/offline_conversions/upload?comment=${encodeURIComponent(sandbox?'WF TestFlight QA':'WF first payment')}`,{method:'POST',headers:{Authorization:`OAuth ${env.METRICA_OAUTH_TOKEN}`},body:file,signal:AbortSignal.timeout(15000)});
    if(!response.ok){
      // Explicit rejection is distinguishable from an ambiguous timeout.
      const state=[401,403].includes(response.status)||(response.status===429&&row.attempts<5)?'pending':'rejected';
      console.error(JSON.stringify({event:'payment_export_rejected',environment,http_status:response.status}));
      await db.prepare(`UPDATE ${table} SET state=?,updated_at=? WHERE subject_key=?`).bind(state,now,row.subject_key).run();return {enabled:true,sent:0};
    }
    const data=await response.json();const id=data.uploading?.id;
    if(!Number.isSafeInteger(id)||id<=0)throw new Error('Upload status unknown');
    await db.prepare(`UPDATE ${table} SET state='uploaded',uploading_id=?,updated_at=? WHERE subject_key=?`).bind(String(id),now,row.subject_key).run();
    return {enabled:true,sent:1};
  }catch{
    await db.prepare(`UPDATE ${table} SET state='uncertain',updated_at=? WHERE subject_key=?`).bind(now,row.subject_key).run();
    return {enabled:true,sent:0};
  }
}
