// Opt-in fetch observer for final experiments. Never writes credentials or headers.
import fs from 'node:fs';
const original=globalThis.fetch;
const target=process.env.CP_MODEL_OBSERVER_PATH;
let sequence=0;
function append(value){
  let text=JSON.stringify(value);
  const key=process.env.DEEPSEEK_API_KEY;
  if(key)text=text.split(key).join('[REDACTED]');
  fs.appendFileSync(target,text+'\n');
}
if(target)globalThis.fetch=async function(url,init){
  if(!String(url).endsWith('/chat/completions'))return original(url,init);
  const id=++sequence,start=performance.now();
  append({phase:'request',id,at:new Date().toISOString(),url:String(url),request:JSON.parse(init.body)});
  try{
    const response=await original(url,init);
    append({phase:'response',id,status:response.status,elapsedMs:performance.now()-start,response:await response.clone().json()});
    return response;
  }catch(error){append({phase:'error',id,elapsedMs:performance.now()-start,error:error.name});throw error;}
};
