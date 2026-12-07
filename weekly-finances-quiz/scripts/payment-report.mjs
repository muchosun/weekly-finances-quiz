import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir,writeFile } from 'node:fs/promises';
import { resolve,dirname } from 'node:path';
import { paymentReportQueries } from '../payments/cohorts.mjs';

const args=process.argv.slice(2);
const value=flag=>{const i=args.indexOf(flag);return i<0?undefined:args[i+1];};
if(!args.includes('--remote'))throw new Error('Use --remote to read the existing payments D1 database. No data is modified.');
const environment=value('--environment')||'Production';
const observationDays=Number(value('--observation-days')??7),now=Date.now();
const queries=Object.entries(paymentReportQueries({now,environment,observationDays}));
const raw=execFileSync(process.execPath,[fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url)),
  'd1','execute','weekly-finances-payments','--remote','--command',queries.map(([,sql])=>sql).join(';\n'),'--json'],
  {cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8',maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']});
const responses=JSON.parse(raw);
if(responses.length!==queries.length||responses.some(r=>!r.success))throw new Error('Report query failed');
const report={generatedAt:new Date(now).toISOString(),environment,cohortTimezone:'UTC',observationDaysAfterTrial:observationDays,
  ...Object.fromEntries(queries.map(([key],i)=>[key,responses[i].results]))};
const table=rows=>!rows.length?'Нет данных.':[
  '| '+Object.keys(rows[0]).join(' | ')+' |',
  '| '+Object.keys(rows[0]).map(()=>'---').join(' | ')+' |',
  ...rows.map(r=>'| '+Object.values(r).map(v=>v??'—').join(' | ')+' |')
].join('\n');
const markdown=`# Weekly Finances — оплаты и trial-когорты\n\nСрез: ${report.generatedAt}; среда: ${environment}. Дни когорт — UTC.\n\nОкно наблюдения: ${observationDays} дней после фактического конца trial. Незрелым и неизвестным срокам конверсия не присваивается.\n\n## Когорты\n\n${table(report.cohorts)}\n\n## Проверенные транзакции Apple\n\n${table(report.charges)}\n\n## Диагностика\n\n${table(report.diagnostics)}\n\nСуммы разделены по валютам. Gross — сумма Apple transaction price, не банковские поступления после комиссии и налогов. Отозванные транзакции показаны отдельно; AppsFlyer client reports не включены в проверенные Apple оплаты. Вариант paywall пока не передаётся и не угадывается.\n`;
const out=value('--out');
if(out){const path=resolve(out);await mkdir(dirname(path),{recursive:true});await writeFile(path+'.json',JSON.stringify(report,null,2)+'\n');await writeFile(path+'.md',markdown);}
console.log(JSON.stringify(report,null,2));
