import { createHash } from 'node:crypto';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const identifier = /^[A-Za-z0-9_-]{1,96}$/;
const kinds = ['QUOTE_SNAPSHOT','AGENT_TRACE','EXECUTION_LOG'];
const fileId = (orderId,kind) => 'auto_'+sha(orderId+'/'+kind);

async function call(service,path,body) {
  const reply = await fetch(service.base+'/api/v1/'+path,{
    method:body ? 'POST':'GET', redirect:'error', signal:AbortSignal.timeout(90000),
    headers:{Authorization:'Bearer '+service.token,'Content-Type':'application/json'},
    body:body && JSON.stringify(body),
  });
  const value = await reply.json();
  if(reply.status===202) throw new Error('COMMIT_PENDING');
  if(!reply.ok || value.ok!==true || value.meta?.mode==='mock')
    throw new Error(value.error?.code || 'UPSTREAM_ERROR');
  return value.data;
}

async function readFile(service,evidenceId,expected) {
  const data=await call(service,'evidence/'+evidenceId+'/content');
  if(data.evidenceId!==evidenceId || data.sha256!==expected ||
     sha(Buffer.from(data.contentBase64,'base64'))!==expected) throw new Error('HASH_MISMATCH');
  return data;
}

export async function registerFile(service,job) {
  const {orderId,evidenceId,contentBase64,kind}=job;
  if(!identifier.test(orderId)||!kinds.includes(kind)||fileId(orderId,kind)!==evidenceId)
    throw new Error('INVALID_ARCHIVE');
  const bytes=Buffer.from(contentBase64,'base64');
  const file=JSON.parse(bytes.toString());
  if(file.orderId!==orderId || file.kind!==kind) throw new Error('INVALID_ARCHIVE');
  const expected=sha(bytes);
  // A lost acknowledgement must not create a second registration.
  try { return await readFile(service,evidenceId,expected); }
  catch(error) { if(error.message!=='NOT_FOUND') throw error; }
  await call(service,'orders/'+orderId+'/evidence',{evidenceId,kind,contentBase64});
  return readFile(service,evidenceId,expected);
}

export function startArchiving(upstreams) {
  async function drain(){
    try {
      for(let i=0;i<12;i++){
        const {job}=await call(upstreams.agent,'archives');
        if(!job) break;
        let error=null;
        try { await registerFile(upstreams.procurement,job); }
        catch(err) {
          error=/^[A-Z_]{1,64}$/.test(err.message)?err.message:'NETWORK_ERROR';
          console.warn('Archive retry scheduled',job.orderId,job.kind,error);
        }
        await call(upstreams.agent,'archives',{evidenceId:job.evidenceId,error});
      }
    } catch { console.warn('Archive queue unavailable, retrying'); }
    setTimeout(drain,10000).unref();
  }
  void drain();
}

export async function auditArchive(upstreams,orderId,evidenceId) {
  if(!identifier.test(orderId)) throw new Error('INVALID_ARGUMENT');
  if(!evidenceId) return call(upstreams.agent,'archives/'+orderId);
  const list=await call(upstreams.audit,'audit/orders/'+orderId+'/evidence');
  const entry=list.items.find(item=>item.evidenceId===evidenceId && item.result==='REGISTERED');
  if(list.orderId!==orderId || !entry || !kinds.includes(entry.kind) || fileId(orderId,entry.kind)!==evidenceId)
    throw new Error('NOT_FOUND');
  return readFile(upstreams.procurement,evidenceId,entry.expectedHash);
}
