import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {DeepSeek} from '../src/dependencies.js';
import {configuration} from '../src/config.js';
import type {Task, Quote} from '../src/contracts.js';
const fixture=JSON.parse(readFileSync(new URL('../../../../shared/fixtures/procurement-v1.json',import.meta.url),'utf8'));
const task=fixture.task as Task,quotes=fixture.quotes as Quote[];
const config=configuration({MODEL_MODE:'real',DEEPSEEK_API_KEY:'test-only-key'}).model;
function response(finish='stop') {return {id:'compat-test',model:'DeepSeek-V4.1-Flash',choices:[{finish_reason:finish,message:{tool_calls:[{function:{name:'SubmitPlan',arguments:JSON.stringify({quoteId:'quote_C',quoteVersion:'v1',rationale:'符合约束，优先更快到货。'})}}]}}]};}
const explain=(body:object)=>new DeepSeek(config,async()=>new Response(JSON.stringify(body),{status:200})).explain(task,quotes,quotes[2]!);
test('complete single SubmitPlan accepts gateway stop and standard tool_calls',async()=>{
 for(const finish of ['stop','tool_calls'])assert.match((await explain(response(finish))).rationale,/quote_C/);
});
test('gateway compatibility still rejects truncation, text, multiple tools and mismatched arguments',async()=>{
 const truncated=response('length');
 const text=response();text.choices[0]!.message.tool_calls=[];
 const multiple=response();multiple.choices[0]!.message.tool_calls.push(multiple.choices[0]!.message.tool_calls[0]!);
 const wrong=response();wrong.choices[0]!.message.tool_calls[0]!.function.arguments=JSON.stringify({quoteId:'quote_B',quoteVersion:'v1',rationale:'wrong'});
 const missing=response();missing.choices[0]!.message.tool_calls[0]!.function.arguments=JSON.stringify({quoteId:'quote_C',quoteVersion:'v1'});
 const extra=response();extra.choices[0]!.message.tool_calls[0]!.function.arguments=JSON.stringify({quoteId:'quote_C',quoteVersion:'v1',rationale:'ok',action:'IssuePermit'});
 for(const body of [truncated,text,multiple,wrong,missing,extra])await assert.rejects(explain(body),e=>(e as {detail:{code:string}}).detail.code==='PLAN_MISMATCH');
});
