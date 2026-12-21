// Read-only inventory: hashes tracked source/configuration, never local .env or keys.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
const root=resolve(import.meta.dirname,'../..');
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const files=git('ls-files','--cached','--others','--exclude-standard','-z').split('\0').filter(p=>p&&/^(chaincode|shared|services|web|network|tests|\.github)\//.test(p)
 && !/(^|\/)(organizations|data|node_modules|dist|results|evidence|artifacts)\//.test(p)
 && !/\.(pem|key|crt|sqlite|log)$/.test(p)&&!/(^|\/)\.env$/.test(p));
const sha256=b=>createHash('sha256').update(b).digest('hex');
const records=files.sort().map(path=>({path,sha256:sha256(readFileSync(join(root,path)))}));
const inventory={at:new Date().toISOString(),gitHead:git('rev-parse','HEAD'),
 status:'candidate-not-approved-for-freeze',sourceDigest:sha256(JSON.stringify(records)),
 nodeVersion:process.version,files:records,
 note:'Only tracked source/configuration; runtime deployment, generated identities and check results require separate verification.'};
const out=resolve(root,process.argv[2]||'artifacts/freeze-20261221');mkdirSync(out,{recursive:true});
writeFileSync(join(out,'source-inventory.json'),JSON.stringify(inventory,null,2));
console.log(`Source inventory: ${records.length} files; ${inventory.sourceDigest}`);
