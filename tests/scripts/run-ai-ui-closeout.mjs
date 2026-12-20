// Opt-in real integration: creates one task, calls the configured model and
// writes to Fabric through the three role pages. Never part of offline CI.
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {launchEdge, makeEval, waitFor, resolveEdge} from '../../web/test/ui/cdp.mjs';
const prefix=process.argv[2];
if(!/^closeout_[A-Za-z0-9_-]{1,50}$/.test(prefix||'')) throw Error('Supply a fresh closeout_<prefix>');
const root=resolve(import.meta.dirname,'../..');
// Resume retains every business ID; each attempt keeps separate evidence.
const attempt=process.argv.includes('--resume')?`${prefix}-resume-${Date.now()}`:prefix;
const dir=join(root,'artifacts','ai-ui-closeout',attempt);
await mkdir(join(root,'artifacts','ai-ui-closeout'),{recursive:true});
await mkdir(dir,{recursive:false});
const config=parseEnv(await readFile(join(root,'services/procurement/.env'),'utf8'));
const token=JSON.parse(config.AUTH_SESSIONS_JSON).find(x=>x.role==='supervisor').token;
const evidence={prefix,formal:false,mode:'real',startedAt:new Date().toISOString(),checks:[],requests:[],responses:[],exceptions:[]};
const check=(name,ok)=>{evidence.checks.push({name,passed:!!ok});if(!ok)throw Error(name);console.log('PASS',name);};
async function api(port,path){const r=await fetch(`http://127.0.0.1:${port}${path}`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(20000)});if(!r.ok)throw Error(`GET ${path}: ${r.status}`);return r.json();}
for(const port of [3101,3102,3103,3104]){const r=await fetch(`http://127.0.0.1:${port}/health`);const j=await r.json();check(`real health ${port}`,r.status===200&&j.data?.mode==='real');}
const browser=await launchEdge({port:9349,userDataDir:await mkdtemp(join(tmpdir(),'cp-closeout-')),edgePath:resolveEdge()});
const {cdp}=browser;const ev=makeEval(cdp);
const text=()=>ev('document.body.innerText');
const input=(name,value)=>ev(`(()=>{const e=document.querySelector('[name="${name}"]');if(!e)throw Error('Missing ${name}');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
const click=async label=>{await waitFor(()=>ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(label)});return !!b&&!b.disabled})()`),{label:`enabled ${label}`});check(`click ${label}`,await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(label)});if(!b||b.disabled)return false;b.click();return true})()`));};
const until=(s,timeout=30000)=>waitFor(async()=>(await text()).includes(s),{timeout,label:s});
const shot=async name=>{const r=await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});await writeFile(join(dir,name+'.png'),Buffer.from(r.data,'base64'));};
const postCount=()=>evidence.requests.filter(x=>x.method==='POST').length;
await cdp.send('Runtime.enable');await cdp.send('Page.enable');await cdp.send('Network.enable');
cdp.on('Runtime.exceptionThrown',p=>evidence.exceptions.push(p.exceptionDetails.text));
cdp.on('Network.requestWillBeSent',p=>{const u=new URL(p.request.url);if([3101,3102,3103,3104].includes(+u.port))evidence.requests.push({method:p.request.method,port:+u.port,path:u.pathname});});
cdp.on('Network.responseReceived',p=>{const u=new URL(p.response.url);if([3101,3102,3103,3104].includes(+u.port))evidence.responses.push({port:+u.port,path:u.pathname,status:p.response.status});});
try{
 await cdp.send('Page.navigate',{url:'http://127.0.0.1:5173/supervisor'});await until('创建 Task');
 check('real browser mode',(await text()).includes('real 模式'));
 await input('taskId',prefix+'_task');await input('grantId',prefix+'_grant');await click('创建 Task');await until('任务信息');
 await click('创建 Grant');await until('Grant 信息');
 const grant=(await api(3101,`/api/v1/grants/${prefix}_grant`)).data;
 check('Grant active and bound to original task',grant.status==='Active'&&grant.taskId===prefix+'_task');
 await input('runTaskId',prefix+'_task');await input('runId',prefix+'_run');await click('启动 Run');
 const run=await waitFor(async()=>{const r=(await api(3104,`/api/v1/runs/${prefix}_run`)).data;return ['WaitingApproval','Completed','Failed'].includes(r.status)?r:null;},{timeout:90000,label:'persisted model result'});
 check('real model produced persisted plan',['WaitingApproval','Completed'].includes(run.status)&&!!run.planId);
 evidence.waitingRun=run;
 await click('查看方案');await until('1900.00 元');
 const plan=(await api(3101,`/api/v1/plans/${run.planId}`)).data;
 check('selected C at 190000',plan.planSnapshot.quoteId==='quote_C'&&plan.planSnapshot.amount===190000);
 evidence.plan=plan;await shot('01-waiting-approval');
 await input('approvalId',prefix+'_approval');await click(plan.status==='Approved'?'查询审批':'提交审批');await until('审批结果（Approval）');await until('Approved');
 check('approval does not issue permit',!evidence.requests.some(x=>x.method==='POST'&&x.path.endsWith('/permit')));
 await click('显式发证');await until('凭证结果（Permit）');await until('已完成',90000);await until('执行结果（Execution）');
 await click('查询订单');await until('订单结果（Order）');
 const completed=(await api(3104,`/api/v1/runs/${prefix}_run`)).data;
 const execution=(await api(3101,`/api/v1/executions/${completed.executionId}`)).data;
 const orderId=execution.order.orderId;
 evidence.completedRun=completed;evidence.execution=execution;
 const permit=(await api(3101,`/api/v1/permits/${completed.permitId}`)).data;
 const finalGrant=(await api(3101,`/api/v1/grants/${prefix}_grant`)).data;
 evidence.permit=permit;evidence.finalGrant=finalGrant;
 check('Completed with original request and consumed permit',completed.status==='Completed'&&execution.execution.requestId===completed.requestId&&permit.status==='Consumed');
 check('budget charged once',finalGrant.budgetUsed===190000);
 evidence.traces=(await api(3104,`/api/v1/runs/${prefix}_run/traces`)).data;
 await shot('02-completed');
 const posts=postCount();await cdp.send('Page.reload',{ignoreCache:true});await until('订单结果（Order）');check('supervisor reload creates no POST',postCount()===posts);
 await cdp.send('Page.navigate',{url:'http://127.0.0.1:5173/supplier'});await until('确认接单');await input('supplierOrderId',orderId);await click('查询订单');
 await waitFor(async()=>{const t=await text();return t.includes('待供应商确认')||t.includes('已确认接单');},{label:'supplier order state'});
 if(!(await text()).includes('已确认接单'))await click('确认接单');
 await until('已确认接单');await shot('03-supplier-confirmed');
 const confirmedPosts=postCount();await cdp.send('Page.reload',{ignoreCache:true});await until('已确认接单');check('supplier reload creates no POST',postCount()===confirmedPosts);
 await cdp.send('Page.navigate',{url:'http://127.0.0.1:5173/audit'});await until('查询关联');await input('auditOrderId',orderId);await click('查询关联');await until('peer0.orga.example.com');await until('已确认接单');
 const auditEnv=parseEnv(await readFile(join(root,'services/audit/.env'),'utf8'));
 const auditReply=await fetch(`http://127.0.0.1:3103/api/v1/audit/orders/${orderId}`,{headers:{Authorization:`Bearer ${auditEnv.AUDITOR_TOKEN}`}});
 const audit=(await auditReply.json()).data;evidence.audit=audit;
 check('OrgA five histories and confirmed order',auditReply.status===200&&audit.order.status==='Confirmed'
   &&audit.source.peerAlias==='peer0.orga.example.com'
   &&['Grant','Approval','Permit','Execution','Order'].every(type=>audit.history.some(h=>h.type===type&&h.items.length>0)));
 await shot('04-independent-audit');check('no browser JS exceptions',evidence.exceptions.length===0);
 evidence.orderId=orderId;evidence.passed=true;
}catch(e){evidence.passed=false;evidence.failure=e.message;evidence.pageText=await text().catch(()=>null);
 evidence.failedRun=await api(3104,`/api/v1/runs/${prefix}_run`).catch(()=>null);
 evidence.failedTraces=await api(3104,`/api/v1/runs/${prefix}_run/traces`).catch(()=>null);
 await shot('failure').catch(()=>{});console.log('FAIL',e.message);process.exitCode=1;}
finally{evidence.finishedAt=new Date().toISOString();await writeFile(join(dir,'result.json'),JSON.stringify(evidence,null,2));browser.kill();console.log('Evidence:',dir);}
