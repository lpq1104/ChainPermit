import fs from 'node:fs';import {resolve,join} from 'node:path';import {createHash} from 'node:crypto';
import {parseEnv} from 'node:util';
export const root=resolve(import.meta.dirname,'../..');
export const formal=batch=>/^formal-\d{2}$/.test(batch);
export function validateBatch(batch){if(!/^(prerun|formal)-\d{2}$/.test(batch))throw Error('Batch must be prerun-XX or formal-XX');if(formal(batch)){
 const dir=join(root,'artifacts/freeze-20261221');const f=JSON.parse(fs.readFileSync(join(dir,'freeze-manifest.json')));
 if(f.status!=='pre-freeze-verification-passed')throw Error('Freeze verification required');
 const source=JSON.parse(fs.readFileSync(join(dir,'source-inventory.json')));
 if(source.sourceDigest!==f.sourceDigest)throw Error('Freeze inventory mismatch');
 const model=parseEnv(fs.readFileSync(join(root,'services/agent/.env'),'utf8'));
 for(const [field,key]of Object.entries({baseUrl:'DEEPSEEK_BASE_URL',id:'MODEL_ID',temperature:'MODEL_TEMPERATURE',maxTokens:'MODEL_MAX_TOKENS',timeoutMs:'MODEL_TIMEOUT_MS'}))if(String(model[key])!==String(f.model[field]))throw Error('Frozen model setting changed: '+key);
 for(const item of source.files){if(item.path.startsWith('tests/'))continue;
  if(!/^(chaincode\/src|shared\/|services\/[^/]+\/src|web\/src|network\/(configtx|connections|identities))/.test(item.path)&&!/(package(-lock)?\.json|tsconfig[^/]*\.json)$/.test(item.path))continue;
  const digest=createHash('sha256').update(fs.readFileSync(join(root,item.path))).digest('hex');if(digest!==item.sha256)throw Error('Frozen business input changed: '+item.path);
 }
 return f;
}return null;}
export function shortBatch(batch){return (formal(batch)?'f':'p')+Number(batch.split('-')[1]);}
