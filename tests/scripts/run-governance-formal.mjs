// Governance attempts run exclusively on the isolated network, never the frozen main ledger.
import fs from 'node:fs';import {join} from 'node:path';import {execFileSync} from 'node:child_process';import {createHash} from 'node:crypto';import {root,formal,validateBatch,shortBatch} from '../lib/formal.js';import {buildResult} from '../lib/record.js';
const args=process.argv.slice(2),arg=k=>args[args.indexOf(k)+1],batch=arg('--batch'),rounds=Number(arg('--rounds'));validateBatch(batch);if(!Number.isInteger(rounds)||rounds<1||rounds>3)throw Error('Invalid rounds');
const iso=join(root,'network/evidence/ac06-isolated');if(!fs.existsSync(join(iso,'run-isolated.sh')))throw Error('Isolated governance network is required');
let script=fs.readFileSync(join(iso,'scripts/82-verify-governance.sh'),'utf8').replace('NAME="${SELFCHECK_NAME}"','NAME="${CC_NAME}"');
script+=`\npeer_as orgp channel fetch config /work/channel-artifacts/gov/after.pb -c "$CHANNEL_NAME" -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)"
dc exec -T cli sh -c 'configtxlator proto_decode --input /work/channel-artifacts/gov/after.pb --type common.Block | jq .data.data[0].payload.data.config > /work/channel-artifacts/gov/after-config.json'
peer_as orga lifecycle chaincode querycommitted -C "$CHANNEL_NAME" -n "$NAME" --output json > "$ROOT/evidence/governance-definition-after.json"
`;
fs.writeFileSync(join(iso,'scripts/formal-governance.sh'),script);
for(let n=1;n<=rounds;n++){
 const caseId='CP-GOV-001',prefix=shortBatch(batch)+'-cp-gov-001-'+String(n).padStart(2,'0'),dir=join(root,'artifacts',batch,caseId,prefix);fs.mkdirSync(join(root,'artifacts',batch,caseId),{recursive:true});fs.mkdirSync(dir);const startedAt=new Date().toISOString();let passed=false,reason,log='',before,after,definition;
 try{
  const wsl='/mnt/'+iso[0].toLowerCase()+iso.slice(2).replaceAll(String.fromCharCode(92),'/');
  log=execFileSync('wsl.exe',['-d','Ubuntu','--','bash','-lc',`cd '${wsl.replaceAll("'","'\\''")}' && bash scripts/formal-governance.sh`],{encoding:'utf8',windowsHide:true,timeout:240000});
  before=JSON.parse(fs.readFileSync(join(iso,'channel-artifacts/gov/config.json')));after=JSON.parse(fs.readFileSync(join(iso,'channel-artifacts/gov/after-config.json')));definition=JSON.parse(fs.readFileSync(join(iso,'evidence/governance-definition-after.json')));
  const policy=x=>JSON.stringify(x.channel_group.groups.Application.policies);
  if(definition.sequence!==1||definition.version!=='freeze-20261221'||policy(before)!==policy(after))throw Error('Governance definition or policy changed');
  if(!/ENDORSEMENT_POLICY_FAILURE|not agreed|not enough|endorsement.*fail|failed.*endorse/i.test(log)||!/FORBIDDEN|BAD_REQUEST|permission denied|signature set did not satisfy|policy.*not satisfied/i.test(log))throw Error('Missing explicit rejection evidence');
  passed=true;reason='Single-organization lifecycle commit and policy downgrade rejected; OrgA definition and fresh config unchanged';
 }catch(e){reason=e.message;log+=e.stdout||'';log+='\n'+(e.stderr||'');}
 const record=buildResult({caseId,runId:prefix,batchId:batch,mode:'real',formal:formal(batch),environment:{fabricVersion:'2.5.14',chaincodeVersion:'isolated freeze-20261221 / sequence 1',nodeVersion:process.version,services:{fabric:{baseUrl:'grpcs://127.0.0.1:27051',mode:'real'}}},identities:{supervisor:'orgp-admin',agent:'NOT_CONFIGURED',supplier:'NOT_CONFIGURED',auditor:'orga-admin'},inputDigest:createHash('sha256').update(script).digest('hex'),businessIds:{},commit:{status:'NOT_SUBMITTED'},proposalError:{code:'POLICY_REJECTED'},orderCount:0,supplierBusinessCount:0,budgetUsed:0,timing:{e2eMs:Date.now()-Date.parse(startedAt)},startedAt,finishedAt:new Date().toISOString(),passed,reason,notes:'Isolated governance rejection test; no main-network lifecycle or policy updates.',notApplicable:['procurement budget','model latency']});
 for(const [name,data]of Object.entries({result:record,request:{target:'isolated chainpermit',singleOrganization:'OrgP',policy:'AND(OrgP,OrgS)'},response:{before,after,definition},env:record.environment,commit:record.commit}))fs.writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2));fs.writeFileSync(join(dir,'governance.log'),log);
 console.log(passed?'PASS':'FAIL',prefix,reason);if(!passed){process.exitCode=1;break;}
}
