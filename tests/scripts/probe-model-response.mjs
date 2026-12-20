// Explicitly opt-in: one real model call using only the public fixture.
// Save structural diagnostics, never headers, credentials or response text.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {parseEnv} from 'node:util';
import {DeepSeek} from '../../services/agent/dist/src/dependencies.js';
import {configuration} from '../../services/agent/dist/src/config.js';
const root=resolve(import.meta.dirname,'../..');
const fixture=JSON.parse(await readFile(join(root,'shared/fixtures/procurement-v1.json'),'utf8'));
const env=parseEnv(await readFile(join(root,'services/agent/.env'),'utf8'));
const config=configuration(env);
const diag={at:new Date().toISOString(),formal:false,modelId:config.model.id};
const fetcher=async(...args)=>{
 const r=await fetch(...args);const b=await r.clone().json();
 Object.assign(diag,{httpStatus:r.status,idType:typeof b.id,idMatchesSchema:typeof b.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(b.id),modelType:typeof b.model,modelMatchesSchema:typeof b.model==='string'&&/^[A-Za-z0-9_.:/-]{1,128}$/.test(b.model),choiceCount:b.choices?.length,usageTypes:b.usage?{prompt:typeof b.usage.prompt_tokens,completion:typeof b.usage.completion_tokens}:null,
 choices:b.choices?.map(c=>({finishReason:c.finish_reason,toolCount:c.message?.tool_calls?.length,tools:c.message?.tool_calls?.map(t=>{let a;try{a=JSON.parse(t.function?.arguments)}catch{}return{name:t.function?.name,argumentType:typeof t.function?.arguments,argumentsJsonValid:!!a,quoteId:a?.quoteId,quoteVersion:a?.quoteVersion,rationaleLength:typeof a?.rationale==='string'?[...a.rationale].length:null};})}))});
 return r;
};
try{const r=await new DeepSeek(config.model,fetcher).explain(fixture.task,fixture.quotes,fixture.quotes.find(q=>q.quoteId==='quote_C'));diag.accepted=true;diag.evidence=r.evidence;}catch(e){diag.accepted=false;diag.error=e.message;}
const out=join(root,'artifacts/ai-ui-closeout/model-diagnostics');await mkdir(out,{recursive:true});const file=join(out,Date.now()+'.json');await writeFile(file,JSON.stringify(diag,null,2));console.log(JSON.stringify(diag,null,2));
