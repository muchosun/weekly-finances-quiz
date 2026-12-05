import { createHandler } from './worker-handler.mjs';
import { html, csp } from './build/site.mjs';
import { flushPayments } from './payments/metrica.mjs';
import { configureAppsFlyerAuth } from './payments/appsflyer-setup.mjs';

const handle=createHandler({html,csp});
export default { async fetch(request,env) {
  try{return await handle(request,env);}catch{
    console.error(JSON.stringify({event:'request_failed',path:new URL(request.url).pathname}));
    return Response.json({ok:false,error:'Temporarily unavailable. Please try again.'},{status:503,headers:{'Cache-Control':'no-store'}});
  }
}, async scheduled(controller,env,ctx) {
  ctx.waitUntil((async()=>{try{const result=await configureAppsFlyerAuth(env);console.log(JSON.stringify({event:'appsflyer_auth_setup',...result}));}catch{console.error(JSON.stringify({event:'appsflyer_auth_setup_failed'}));}})());
  ctx.waitUntil(Promise.all(['Production','Sandbox'].map(async environment=>{
    try {
      const result=await flushPayments(env,{environment});
      console.log(JSON.stringify({event:'payment_export_summary',environment,...result}));
    }catch{console.error(JSON.stringify({event:'payment_export_failed',environment}));}
  })));
} };
