import { validPushSecret } from './appsflyer.mjs';
// Optional, one-time setup: credentials are entered by the owner directly as
// Cloudflare Secrets. No token is returned, logged, or stored in D1/source.
export async function configureAppsFlyerAuth(env,{fetcher=fetch,now=Date.now()}={}) {
  const secret=env.APPSFLYER_PUSH_SECRET;
  if(!env.PAYMENTS_DB||!validPushSecret(secret))return {configured:false};
  const fingerprint=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(secret)))).map(x=>x.toString(16).padStart(2,'0')).join('');
  const old=await env.PAYMENTS_DB.prepare("SELECT fingerprint FROM appsflyer_setup WHERE name='push_auth'").first();
  if(old?.fingerprint===fingerprint)return {configured:true};
  if(!env.APPSFLYER_API_V2_TOKEN)return {configured:false};
  const response=await fetcher('https://hq1.appsflyer.com/api/pushapi/v1.0/tokens/app/id6756235224',{
    method:'PUT',headers:{Authorization:`Bearer ${env.APPSFLYER_API_V2_TOKEN}`,'Content-Type':'application/json'},
    body:JSON.stringify({token:secret,token_name:'Authorization'}),signal:AbortSignal.timeout(8000),
  });
  if(!response.ok)return {configured:false,http_status:response.status};
  await env.PAYMENTS_DB.prepare("INSERT INTO appsflyer_setup VALUES ('push_auth',?,?) ON CONFLICT(name) DO UPDATE SET fingerprint=excluded.fingerprint,configured_at=excluded.configured_at").bind(fingerprint,now).run();
  return {configured:true};
}
