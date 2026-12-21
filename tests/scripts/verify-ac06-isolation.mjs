// Real read-only AC-06 check; only temporary HTTP processes are started/stopped.
import fs from 'node:fs';import {resolve,join} from 'node:path';import {parseEnv} from 'node:util';
import {execFileSync,spawn} from 'node:child_process';import {createHash} from 'node:crypto';
const root=resolve(import.meta.dirname,'../..'),iso=join(root,'network/evidence/ac06-isolated');
const docker=process.env.DOCKER_PATH||'docker',node22=process.env.NODE22_PATH||process.execPath;
const out=join(root,'artifacts/freeze-20261221');fs.mkdirSync(out,{recursive:true});
const run=(...a)=>execFileSync(docker,a,{timeout:120000,windowsHide:true,encoding:'utf8'});
const mapping=JSON.parse(fs.readFileSync(join(iso,'identities/identity-map.json'),'utf8'));
const env=n=>parseEnv(fs.readFileSync(join(root,'services',n,'.env'),'utf8'));
const record={at:new Date().toISOString(),formal:false,passed:false,checks:[],queries:[],health:[]};
function check(name,ok){record.checks.push({name,passed:!!ok});if(!ok)throw Error(name);console.log('PASS '+name);}
function peer(cli,org,alias,...args){const dom=org+'.example.com',port={orgp:7051,orgs:9051,orga:11051}[org];return run('exec','-e','CORE_PEER_TLS_ENABLED=true','-e','CORE_PEER_LOCALMSPID='+{orgp:'OrgPMSP',orgs:'OrgSMSP',orga:'OrgAMSP'}[org],'-e',`CORE_PEER_MSPCONFIGPATH=/work/organizations/peerOrganizations/${dom}/users/${alias}@${dom}/msp`,'-e',`CORE_PEER_ADDRESS=peer0.${dom}:${port}`,'-e',`CORE_PEER_TLS_ROOTCERT_FILE=/work/organizations/peerOrganizations/${dom}/peers/peer0.${dom}/tls/ca.crt`,cli,'peer',...args);}
const info=cli=>JSON.parse(peer(cli,'orgp','orgp-admin','channel','getinfo','-c','chainpermit').split('Blockchain info: ')[1]);
function snapshot(){return{channel:info('chainpermit-cli'),containers:JSON.parse(run('inspect','peer0.orgp.example.com','peer0.orgs.example.com','peer0.orga.example.com','orderer.example.com')).map(c=>({name:c.Name,id:c.Id,mounts:c.Mounts.map(m=>({source:m.Source,destination:m.Destination})).sort((a,b)=>a.destination.localeCompare(b.destination))})),identityMapSha256:createHash('sha256').update(fs.readFileSync(join(root,'network/identities/identity-map.json'))).digest('hex')};}
const children=[];const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function query(role,type){const i=mapping.identities.find(i=>i.role===role);const data=JSON.parse(peer('ac06-chainpermit-cli',i.org,i.alias,'chaincode','query','-C','chainpermit','-n','chainpermit','-c',JSON.stringify({Args:['ListRecords',JSON.stringify({type,limit:1})]})));record.queries.push({role,type,data});check(`${role} empty ${type}`,data.items.length===0&&data.bookmark==='');}
function start(name,args,settings){const log=fs.openSync(join(iso,name+'.stdout.log'),'a'),err=fs.openSync(join(iso,name+'.stderr.log'),'a');const c=spawn(node22,args,{cwd:join(root,'services',name),env:{...process.env,...settings},windowsHide:true,stdio:['ignore',log,err]});children.push(c);fs.closeSync(log);fs.closeSync(err);}
try{
 record.mainBefore=snapshot();record.isolatedBefore=info('ac06-chainpermit-cli');
 for(const type of ['Grant','Approval','Permit','Execution','Order'])await query('auditor',type);
 for(const [r,t]of[['supervisor','Grant'],['agent','Grant'],['supplier','Order']])await query(r,t);
 const p=env('procurement'),s=env('supplier'),a=env('audit');const supProfile=JSON.parse(fs.readFileSync(join(iso,'connections/orgs.json')));
 const keydir=supProfile.identities.supplier.keyDir;
 start('supplier',['dist/src/main.js'],{...s,PORT:'3142',SERVICE_MODE:'real',DATABASE_PATH:join(iso,'supplier-empty.sqlite'),ORGS_NETWORK_DIR:iso,ORGS_PEER_ENDPOINT:'127.0.0.1:29051',ORGS_CERT_PATH:supProfile.identities.supplier.certPath,ORGS_KEY_PATH:join(keydir,fs.readdirSync(keydir)[0]),ORGS_TLS_CERT_PATH:supProfile.tlsCACertPath});
 start('procurement',['dist/src/server.js'],{...p,PORT:'3141',SERVICE_MODE:'real',DATABASE_PATH:join(iso,'procurement-empty.sqlite'),ORGP_CONNECTION_PROFILE:join(iso,'connections/orgp.json'),SUPPLIER_BASE_URL:'http://127.0.0.1:3142',SUPPLIER_AGENT_TOKEN:s.AGENT_TOKEN});
 start('audit',['--import','tsx','src/serve.ts'],{...a,PORT:'3143',SERVICE_MODE:'real',ORGA_CONNECTION_PROFILE:join(iso,'connections/orga.json')});
 for(const [service,port]of[['procurement',3141],['supplier',3142],['audit',3143]]){
  let final;for(let n=0;n<30;n++){try{const r=await fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(10000)});const body=await r.json();final={service,port,status:r.status,body};if(r.status===200)break;}catch{}await sleep(1000);}
  record.health.push(final||{service,port,status:'UNREACHABLE'});check(service+' real empty health',final?.status===200&&final.body.data.mode==='real');
 }
 for(const type of ['Grant','Approval','Permit','Execution','Order'])await query('auditor',type);
 record.isolatedAfter=info('ac06-chainpermit-cli');record.mainAfter=snapshot();
 check('no isolated ledger writes during verification',record.isolatedBefore.height===record.isolatedAfter.height);
 check('main ledger containers mounts and identity map unchanged',JSON.stringify(record.mainBefore)===JSON.stringify(record.mainAfter));
 record.passed=true;
}catch(e){record.error=e.message;console.log('FAIL '+e.message);process.exitCode=1;}
finally{for(const c of children)c.kill('SIGTERM');record.finishedAt=new Date().toISOString();fs.writeFileSync(join(out,'ac06-isolated-result.json'),JSON.stringify(record,null,2));}
