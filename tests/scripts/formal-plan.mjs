import fs from 'node:fs';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
import {root,validateBatch} from '../lib/formal.js';
import {createHash} from 'node:crypto';
export function plan(){const cases=JSON.parse(fs.readFileSync(join(root,'tests/cases/cases.json'))).cases;
 const code=fs.readFileSync(join(root,'tests/scripts/run-matrix.js'),'utf8');const groups=new Map([...code.matchAll(/caseId: '(CP-[A-Z]+-\d+)', group: '([^']+)'/g)].map(x=>[x[1],x[2]]));
 return cases.map(c=>({caseId:c.caseId,rounds:c.rounds,mode:c.mode,runner:c.caseId==='CP-DB-001'?'run-db-baseline.js':c.caseId==='CP-LOOP-001'?'run-loop.js':c.caseId==='CP-GOV-001'?'run-governance-formal.mjs':c.caseId.startsWith('CP-AI-')?'run-ai-formal.mjs':groups.has(c.caseId)?'run-matrix.js':null,group:groups.get(c.caseId),faultInjection:/CP-(RECOV|OFFLINE|QUORUM|API-00[45]|GOV)/.test(c.caseId)}));}
if(process.argv[1]?.endsWith('formal-plan.mjs')){
 const args=process.argv.slice(2),value=key=>args.includes(key)?args[args.indexOf(key)+1]:undefined;
 const batch=value('--batch')||'formal-01';if(!/^formal-\d{2}$/.test(batch))throw Error('Supply formal-XX');
 const all=plan(),requested=value('--case')?.split(',');if(args.includes('--case')&&!requested)throw Error('--case needs IDs');
 if(requested?.some(id=>!all.some(c=>c.caseId===id)))throw Error('Unknown case ID');
 const selected=requested?all.filter(c=>requested.includes(c.caseId)):all;
 if(!selected.length)throw Error('No matching cases');
 console.log(JSON.stringify({batch,totalPlannedRounds:all.reduce((n,c)=>n+c.rounds,0),selected,unimplemented:all.filter(c=>!c.runner).map(c=>c.caseId),executing:args.includes('--execute')},null,2));
 if(args.includes('--execute')){validateBatch(batch);if(!/^formal-\d{2}$/.test(batch))throw Error('Formal execution requires formal-XX');if(selected.some(c=>!c.runner))throw Error('Selected plan includes unimplemented cases');
  const dir=join(root,'artifacts',batch);fs.mkdirSync(dir,{recursive:true});const lock=join(dir,'execution.lock');fs.writeFileSync(lock,String(process.pid),{flag:'wx'});
  try{const preflight=spawnSync(process.execPath,[join(root,'tests/scripts/formal-preflight.mjs'),batch],{stdio:'inherit',env:process.env});if(preflight.status!==0)throw Error('Startup checks failed before samples');
   const tooling=['scripts','lib'].flatMap(sub=>fs.readdirSync(join(root,'tests',sub)).filter(n=>/\.(mjs|js)$/.test(n)).map(n=>({path:'tests/'+sub+'/'+n,sha256:createHash('sha256').update(fs.readFileSync(join(root,'tests',sub,n))).digest('hex')})));
   fs.writeFileSync(join(dir,'plan-'+Date.now()+'.json'),JSON.stringify({at:new Date().toISOString(),batch,selected,freeze:validateBatch(batch),tooling},null,2));for(const c of selected){const flags=['--batch',batch,'--rounds',String(c.rounds)];if(c.group)flags.push('--group',c.group,'--case',c.caseId);else if(c.caseId==='CP-GOV-001'||c.caseId.startsWith('CP-AI-'))flags.push('--case',c.caseId);const r=spawnSync(process.execPath,[join(root,'tests/scripts',c.runner),...flags],{cwd:join(root,'tests'),stdio:'inherit',env:process.env});if(r.status!==0)throw Error('Stopped on failure: '+c.caseId);}}finally{fs.unlinkSync(lock);}
 }
}
