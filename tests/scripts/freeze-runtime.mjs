// Compare actual running chaincode bytes with the current local build.
import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
const root=resolve(import.meta.dirname,'../..');
const docker=process.env.DOCKER_PATH||'docker';
const isolated=process.argv.includes('--isolated');
const run=(...args)=>execFileSync(docker,args,{timeout:30000,windowsHide:true});
const sha=b=>createHash('sha256').update(b).digest('hex');
function files(dir,prefix=''){return readdirSync(dir,{withFileTypes:true}).flatMap(d=>d.isDirectory()?files(join(dir,d.name),prefix+d.name+'/'):[prefix+d.name]);}
const names=run('ps','--format','{{.Names}}').toString().trim().split(/\r?\n/);
const comparisons=[];
for(const org of ['orgp','orgs','orga']){
 const name=names.find(n=>n.startsWith(`dev-${isolated?'ac06-':''}peer0.${org}.example.com-chainpermit_`));
 if(!name)throw Error('Missing running business chaincode for '+org);
 const image=run('inspect','--format','{{.Image}}',name).toString().trim();
 const entries=files(join(root,'chaincode/dist')).filter(p=>/\.(js|json)$/.test(p)).map(path=>{
  const expected=sha(readFileSync(join(root,'chaincode/dist',path)));
  const actual=sha(run('exec',name,'cat','/usr/local/src/dist/'+path));
  return{path,expected,actual,matches:expected===actual};
 });
 comparisons.push({org,container:name,image,files:entries,matches:entries.every(x=>x.matches)});
}
const result={at:new Date().toISOString(),scope:'current build versus running chaincode',matches:comparisons.every(x=>x.matches),comparisons};
const reportIndex=process.argv.indexOf('--report');
const out=join(root,'artifacts/freeze-20261221');mkdirSync(out,{recursive:true});
const target=reportIndex>=0?resolve(root,process.argv[reportIndex+1]):join(out,isolated?'isolated-runtime-comparison.json':'runtime-comparison.json');
if(!target.startsWith(join(root,'artifacts')+'/')&&!target.startsWith(join(root,'artifacts')+'\\'))throw Error('Report must stay inside artifacts');
writeFileSync(target,JSON.stringify(result,null,2));
console.log(JSON.stringify({matches:result.matches,organizations:comparisons.map(x=>({org:x.org,differences:x.files.filter(f=>!f.matches).map(f=>f.path)}))},null,2));
