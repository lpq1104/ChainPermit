// Stop only the verified local procurement listener; always restore it.
import fs from 'node:fs';import {join} from 'node:path';import {execFileSync,spawn} from 'node:child_process';import {parseEnv} from 'node:util';import {root} from '../lib/formal.js';
const prefix=process.argv[2];if(!/^offline_[A-Za-z0-9_-]+$/.test(prefix||''))throw Error('Supply fresh offline_<prefix>');
const out=join(root,'artifacts/offline-closeout',prefix);fs.mkdirSync(join(root,'artifacts/offline-closeout'),{recursive:true});fs.mkdirSync(out);
const env=n=>parseEnv(fs.readFileSync(join(root,'services',n,'.env'),'utf8'));const p=env('procurement'),s=env('supplier'),a=env('audit');
const archived=JSON.parse(fs.readFileSync(join(root,'artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/result.json')));
const result={formal:false,orderId:archived.orderId,checks:[],passed:false};let stopped=false;
const ps=code=>execFileSync('powershell.exe',['-NoProfile','-Command',code],{encoding:'utf8',windowsHide:true,timeout:30000});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function check(name,ok){result.checks.push({name,passed:!!ok});if(!ok)throw Error(name);console.log('PASS '+name);}
async function get(port,path,token){const r=await fetch(`http://127.0.0.1:${port}${path}`,{headers:token?{Authorization:'Bearer '+token}:{},signal:AbortSignal.timeout(5000)});return{status:r.status,body:await r.json()};}
try{
 check('procurement initially ready',(await get(3101,'/health')).status===200);
 const owner=JSON.parse(ps('$tcp=Get-NetTCPConnection -State Listen -LocalPort 3101 | Select-Object -First 1; Get-CimInstance Win32_Process -Filter ("ProcessId="+$tcp.OwningProcess) | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json'));
 check('listener is expected procurement Node server',owner.ExecutablePath?.toLowerCase().endsWith('node.exe')&&/dist[\\/]src[\\/]server\.js/.test(owner.CommandLine));
 result.originalPid=owner.ProcessId;ps('Stop-Process -Id '+Number(owner.ProcessId));stopped=true;
 await pause(500);let reachable=true;try{await get(3101,'/health');}catch{reachable=false;}check('procurement app stopped',!reachable);
 result.supplier=await get(3102,`/api/v1/orders/${archived.orderId}`,s.SUPPLIER_TOKEN);
 result.audit=await get(3103,`/api/v1/audit/orders/${archived.orderId}`,a.AUDITOR_TOKEN);
 check('OrgS independently reads original confirmed order',result.supplier.status===200&&result.supplier.body.data.order.orderId===archived.orderId&&result.supplier.body.data.order.status==='Confirmed');
 const data=result.audit.body.data;
 check('OrgA independently reads all five histories',result.audit.status===200&&data.order.orderId===archived.orderId&&data.source.peerAlias==='peer0.orga.example.com'&&['Grant','Approval','Permit','Execution','Order'].every(t=>data.history.some(h=>h.type===t&&h.items.length>0)));
 result.passed=true;
}catch(e){result.error=e.message;process.exitCode=1;console.log('FAIL '+e.message);}
finally{
 if(stopped){const log=fs.openSync(join(root,'services/procurement/data/offline-restored.stdout.log'),'a'),err=fs.openSync(join(root,'services/procurement/data/offline-restored.stderr.log'),'a');const node=process.env.NODE22_PATH||process.execPath;
  const child=spawn(node,['dist/src/server.js'],{cwd:join(root,'services/procurement'),env:{...process.env,...p},windowsHide:true,detached:true,stdio:['ignore',log,err]});child.unref();fs.closeSync(log);fs.closeSync(err);result.restoredPid=child.pid;
  let ready=false;for(let n=0;n<30;n++){try{ready=(await get(3101,'/health')).status===200;if(ready)break;}catch{}await pause(1000);}result.restored=ready;if(!ready){result.passed=false;process.exitCode=1;console.log('FAIL procurement restore');}else console.log('PASS procurement restored');
 }result.at=new Date().toISOString();fs.writeFileSync(join(out,'result.json'),JSON.stringify(result,null,2));
}
