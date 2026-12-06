import { timingSafeEqual } from 'node:crypto';
import { PRODUCTS,uuid } from './apple.mjs';
import { conversionTable } from './ledger.mjs';

const id=value=>typeof value==='string'&&/^\d{1,40}$/.test(value);
const invalid=()=>Object.assign(new Error('Invalid AppsFlyer purchase'),{status:400});
export const validPushSecret=value=>typeof value==='string'&&/^[A-Za-z0-9_.-]{32,128}$/.test(value);

// AppsFlyer sends either an object or JSON encoded event_value. Device IDs,
// network attribution and the unfiltered postback are never retained.
export function normalizeAppsFlyerPurchase(body,now=Date.now()) {
  if(!body||typeof body!=='object'||Array.isArray(body))throw invalid();
  if(!['id6756235224','6756235224'].includes(body.app_id))throw invalid();
  if(body.event_name!=='af_purchase')return null;
  let value=body.event_value;
  if(typeof value==='string'){try{value=JSON.parse(value);}catch{throw invalid();}}
  if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();
  const {wf_environment:environment,wf_transaction_id:transactionId,
    wf_original_transaction_id:originalTransactionId,af_content_id:productId,
    wf_purchase_time_ms:purchaseDate,wf_price_milliunits:price,af_currency:currency}=value;
  if(!['Production','Sandbox'].includes(environment)||!id(transactionId)||!id(originalTransactionId)||
    !PRODUCTS.has(productId)||!Number.isSafeInteger(purchaseDate)||purchaseDate<=0||purchaseDate>now+300000||
    !Number.isSafeInteger(price)||price<=0||price>1000000000||typeof currency!=='string'||!/^[A-Z]{3}$/.test(currency)||
    value.wf_storekit_verified!==true||value.wf_user_initiated!==true)throw invalid();
  if(!['number','string'].includes(typeof value.af_revenue)||value.af_revenue==='')throw invalid();
  const revenue=Number(value.af_revenue);
  if(!Number.isFinite(revenue)||(environment==='Sandbox'?revenue!==0:Math.round(revenue*1000)!==price))throw invalid();
  const token=value.wf_app_account_token;
  if(token!==undefined&&!uuid(token))throw invalid();
  const appAccountToken=token?.toLowerCase()||null;
  // The token carried by Apple's purchase is authoritative. Never fall back
  // to a later link, advertising identifier or the most recent quiz visitor.
  if(appAccountToken&&body.customer_user_id&&String(body.customer_user_id).toLowerCase()!==appAccountToken)throw invalid();
  return {environment,transactionId,originalTransactionId,appAccountToken,productId,
    price,currency,purchaseDate,initialPaid:Number(value.wf_initial_purchase===true&&transactionId===originalTransactionId),receivedAt:now};
}

export async function recordAppsFlyerPurchase(db,t) {
  const old=await db.prepare('SELECT app_account_token,original_transaction_id,product_id,price_milliunits,currency,purchase_date FROM appsflyer_purchases WHERE environment=? AND transaction_id=?').bind(t.environment,t.transactionId).first();
  if(old&&(old.app_account_token!==t.appAccountToken||old.original_transaction_id!==t.originalTransactionId||
    old.product_id!==t.productId||old.price_milliunits!==t.price||old.currency!==t.currency||old.purchase_date!==t.purchaseDate))throw Object.assign(new Error('Conflicting purchase'),{status:409});
  await db.prepare('INSERT OR IGNORE INTO appsflyer_purchases VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(t.environment,t.transactionId,t.originalTransactionId,t.appAccountToken,t.productId,t.price,t.currency,t.purchaseDate,t.initialPaid,t.receivedAt,'appsflyer_storekit_client').run();
}

export async function queueAppsFlyerPayments(db,now=Date.now(),environment='Production') {
  const table=conversionTable(environment);
  if(environment==='Sandbox'){
    // QA counts each paid test transaction, including non-initial purchases.
    // The transaction's UUID/time window and cross-source deduplication still apply.
    await db.prepare(`INSERT OR IGNORE INTO ${table}
      (subject_key,app_account_token,transaction_id,purchase_date,price_milliunits,currency,updated_at)
      SELECT 'sandbox:'||t.transaction_id,t.app_account_token,t.transaction_id,t.purchase_date,t.price_milliunits,t.currency,?
      FROM appsflyer_purchases t JOIN payment_attribution a USING(app_account_token)
      WHERE t.environment=? AND a.created_at<=t.purchase_date
        AND a.expires_at>=? AND a.expires_at>=t.purchase_date AND t.purchase_date<=?
        AND NOT EXISTS (SELECT 1 FROM apple_transactions p WHERE p.environment=t.environment
          AND (p.app_account_token=t.app_account_token OR p.original_transaction_id=t.original_transaction_id)
          AND p.revoked=1)
      ORDER BY t.purchase_date,t.transaction_id`).bind(now,environment,now,now).run();
    return;
  }
  await db.prepare(`INSERT OR IGNORE INTO ${table}
    (subject_key,app_account_token,transaction_id,purchase_date,price_milliunits,currency,updated_at)
    SELECT 'anon:'||t.app_account_token,t.app_account_token,t.transaction_id,t.purchase_date,t.price_milliunits,t.currency,?
    FROM appsflyer_purchases t JOIN payment_attribution a USING(app_account_token)
    WHERE t.environment=? AND t.initial_paid=1 AND a.created_at<=t.purchase_date
      AND a.expires_at>=? AND a.expires_at>=t.purchase_date AND t.purchase_date<=?
      AND NOT EXISTS (SELECT 1 FROM apple_transactions p WHERE p.environment=t.environment
        AND (p.app_account_token=t.app_account_token OR p.original_transaction_id=t.original_transaction_id)
        AND (p.revoked=1 OR (p.price_milliunits>0 AND p.purchase_date<t.purchase_date)))
      AND NOT EXISTS (SELECT 1 FROM appsflyer_purchases p WHERE p.environment=t.environment
        AND (p.app_account_token=t.app_account_token OR p.original_transaction_id=t.original_transaction_id)
        AND (p.purchase_date<t.purchase_date OR (p.purchase_date=t.purchase_date AND p.transaction_id<t.transaction_id)))
    ORDER BY t.purchase_date,t.transaction_id`).bind(now,environment,now,now).run();
}

export async function appsFlyerPush(request,env,{now=Date.now()}={}) {
  const reply=(status,data)=>Response.json(data,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  if(request.method!=='POST')return reply(405,{ok:false});
  const secret=env.APPSFLYER_PUSH_SECRET;
  if(env.APPSFLYER_PAYMENTS_ENABLED!=='1'||!env.PAYMENTS_DB||!validPushSecret(secret))return reply(503,{ok:false});
  const supplied=(request.headers.get('Authorization')||'').replace(/^Bearer /i,'');
  const a=new TextEncoder().encode(supplied),b=new TextEncoder().encode(secret);
  if(a.length!==b.length||!timingSafeEqual(a,b))return reply(401,{ok:false});
  if(request.headers.get('Content-Type')?.split(';')[0].trim()!=='application/json')return reply(415,{ok:false});
  const reader=request.body?.getReader();if(!reader)return reply(400,{ok:false});
  const chunks=[];let size=0;
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536){await reader.cancel();return reply(413,{ok:false});}chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}
  let body;try{body=JSON.parse(new TextDecoder().decode(bytes));}catch{return reply(400,{ok:false});}
  let transaction;
  try{transaction=normalizeAppsFlyerPurchase(body,now);if(transaction)await recordAppsFlyerPurchase(env.PAYMENTS_DB,transaction);}
  catch(error){const status=[400,409].includes(error.status)?error.status:503;console.warn(JSON.stringify({event:'appsflyer_purchase_rejected',status}));return reply(status,{ok:false});}
  console.log(JSON.stringify({event:'appsflyer_push_received',purchase:Boolean(transaction),environment:transaction?.environment||null}));
  return reply(200,{ok:true});
}
