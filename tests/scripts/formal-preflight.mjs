import fs from 'node:fs';import {join} from 'node:path';import {execFileSync} from 'node:child_process';import {root,validateBatch} from '../lib/formal.js';
const batch=process.argv[2];const freeze=validateBatch(batch);if(!batch?.startsWith('formal-'))throw Error('Formal batch required');
if(+process.versions.node.split('.')[0]!==22)throw Error('Run the formal matrix with Node22');
const dir=join(root,'artifacts',batch);fs.mkdirSync(dir,{recursive:true});
const out={at:new Date().toISOString(),batch,freezeRelease:freeze.release,node:process.version,health:[],passed:false};
try{
 for(const [index,name]of ['procurement','supplier','audit','agent'].entries()){
  const r=await fetch('http://127.0.0.1:'+(3101+index)+'/health',{signal:AbortSignal.timeout(15000)});const body=await r.json();out.health.push({name,status:r.status,body});
  if(r.status!==200||body.data?.mode!=='real'||Object.values(body.data.dependencies||{}).some(d=>d.status!=='UP'))throw Error('Real dependency not ready: '+name);
 }
 const report=join(dir,'startup-runtime-'+Date.now()+'.json');
 execFileSync(process.execPath,[join(root,'tests/scripts/freeze-runtime.mjs'),'--report',report],{env:process.env,windowsHide:true,timeout:120000});
 const runtime=JSON.parse(fs.readFileSync(report));if(!runtime.matches)throw Error('Running chaincode differs from current build');out.runtimeReport=report.slice(root.length+1);
 const docker=process.env.DOCKER_PATH||'docker';const args=['exec','-e','CORE_PEER_TLS_ENABLED=true','-e','CORE_PEER_LOCALMSPID=OrgPMSP','-e','CORE_PEER_MSPCONFIGPATH=/work/organizations/peerOrganizations/orgp.example.com/users/orgp-admin@orgp.example.com/msp','-e','CORE_PEER_ADDRESS=peer0.orgp.example.com:7051','-e','CORE_PEER_TLS_ROOTCERT_FILE=/work/organizations/peerOrganizations/orgp.example.com/peers/peer0.orgp.example.com/tls/ca.crt','chainpermit-cli','peer','lifecycle','chaincode','querycommitted','-C','chainpermit','-n','chainpermit','--output','json'];
 out.definition=JSON.parse(execFileSync(docker,args,{encoding:'utf8',windowsHide:true,timeout:30000}));
 for(const key of ['sequence','version','validation_parameter'])if(JSON.stringify(out.definition[key])!==JSON.stringify(freeze.mainDeployment[key]))throw Error('Deployment definition mismatch: '+key);
 const probe=join(dir,'.write-probe');fs.writeFileSync(probe,'ok',{flag:'wx'});fs.unlinkSync(probe);out.passed=true;console.log('FORMAL_PREFLIGHT_OK',batch);
}catch(e){out.error=e.message;process.exitCode=1;console.log('FORMAL_PREFLIGHT_FAILED',e.message);}finally{fs.writeFileSync(join(dir,'preflight-'+Date.now()+'.json'),JSON.stringify(out,null,2));}
