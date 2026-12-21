// Produce a content-addressed freeze decision only from successful checks.
import fs from 'node:fs';import {resolve,join} from 'node:path';import {createHash} from 'node:crypto';
const root=resolve(import.meta.dirname,'../..'),dir=join(root,'artifacts/freeze-20261221');
const read=p=>JSON.parse(fs.readFileSync(join(dir,p),'utf8').replace(/^\uFEFF/,''));
const source=read('source-inventory.json'),main=read('runtime-comparison.json'),isolated=read('isolated-runtime-comparison.json'),ac06=read('ac06-isolated-result.json');
const local=read('local-checks/results.json'),chaincode=read('local-checks/chaincode-node22.json'),index=read('local-checks/index-selfcheck.json');
if(!main.matches||!isolated.matches||!ac06.passed||ac06.checks.some(x=>!x.passed)||chaincode.exitCode!==0||index.exitCode!==0||local.some(x=>x.exitCode!==0&&x.recheck?.exitCode!==0))throw Error('Freeze checks are incomplete or failed');
const digest=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const tar=join(root,'network/evidence/ac06-isolated/channel-artifacts/chainpermit_freeze-20261221.tar.gz');
const result={release:'freeze-20261221-r1',at:new Date().toISOString(),status:'pre-freeze-verification-passed',formalExperimentComplete:false,
 businessSourceGitHead:source.gitHead,sourceDigest:source.sourceDigest,
 auditChanges:'Verification tools, issue metadata and documentation are pending a separate Git commit; this manifest does not invent its SHA.',
 mainDeployment:read('deployment.json').definition,model:read('deployment.json').model,
 isolatedDeployment:{version:'freeze-20261221',sequence:1,packageId:'chainpermit_freeze-20261221:'+digest(tar)},
 checks:{mainRuntimeMatches:true,isolatedRuntimeMatches:true,ac06Checks:ac06.checks.length,chaincode,local,index},
 evidence:['source-inventory.json','runtime-comparison.json','isolated-runtime-comparison.json','ac06-isolated-result.json','deployment.json'].map(path=>({path,sha256:digest(join(dir,path))})),
 policy:'Recheck after business code, dependency locks, identity mapping or model parameter changes. Do not reset, rebuild or upgrade the formal experiment network during sampling.'};
fs.writeFileSync(join(dir,'freeze-manifest.json'),JSON.stringify(result,null,2));
console.log(result.release+' '+result.status+' '+result.sourceDigest);
