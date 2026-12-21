// Use the existing real AI order; register three real archived materials, no model call.
import fs from 'node:fs';import {join} from 'node:path';import {parseEnv} from 'node:util';import {createHash} from 'node:crypto';import {root} from '../lib/formal.js';
const archived=JSON.parse(fs.readFileSync(join(root,'artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/result.json')));
const prefix=process.argv[2];if(!/^materials_[A-Za-z0-9_-]+$/.test(prefix||''))throw Error('Supply a fresh materials_<prefix>');
const dir=join(root,'artifacts/material-closeout',prefix);fs.mkdirSync(join(root,'artifacts/material-closeout'),{recursive:true});fs.mkdirSync(dir);
const env=n=>parseEnv(fs.readFileSync(join(root,'services',n,'.env'),'utf8'));const proc=env('procurement'),sup=env('supplier'),audit=env('audit');const supervisor=JSON.parse(proc.AUTH_SESSIONS_JSON).find(s=>s.role==='supervisor').token;
const result={formal:false,orderId:archived.orderId,checks:[],responses:[],passed:false};
async function api(port,path,token,body){const r=await fetch(`http://127.0.0.1:${port}${path}`,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});const j=await r.json();result.responses.push({port,path,status:r.status,body:j});if(r.status!==200)throw Error(path+': '+r.status);return j;}
function check(name,ok){result.checks.push({name,passed:!!ok});if(!ok)throw Error(name);console.log('PASS '+name);}
try{for(const [kind,content,port,token]of[
 ['QUOTE_SNAPSHOT',archived.plan.planSnapshot,3102,sup.SUPPLIER_TOKEN],
 ['AGENT_TRACE',archived.traces,3101,supervisor],
 ['EXECUTION_LOG',{run:archived.completedRun,execution:archived.execution,permit:archived.permit},3101,supervisor]]){
 const bytes=Buffer.from(JSON.stringify(content)),evidenceId=prefix+'_'+kind.toLowerCase(),contentBase64=bytes.toString('base64');
 const registered=await api(port,`/api/v1/orders/${archived.orderId}/evidence`,token,{evidenceId,kind,contentBase64});
 const hash=createHash('sha256').update(bytes).digest('hex');check(kind+' persisted digest',registered.data.sha256===hash);
 fs.writeFileSync(join(dir,kind+'.json'),bytes);
 for(const [value,expected]of[[contentBase64,'MATCH'],[Buffer.from('changed').toString('base64'),'MISMATCH'],[undefined,'MISSING']]){
  const verified=await api(3103,'/api/v1/audit/verify-evidence',audit.AUDITOR_TOKEN,{orderId:archived.orderId,evidenceId,contentBase64:value});check(kind+' '+expected,verified.data.result===expected&&verified.data.expectedHash===hash);
 }
 }result.passed=true;}catch(e){result.error=e.message;console.log('FAIL '+e.message);process.exitCode=1;}finally{result.at=new Date().toISOString();fs.writeFileSync(join(dir,'result.json'),JSON.stringify(result,null,2));}
