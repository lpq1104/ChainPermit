import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerFile, auditArchive } from './archive.mjs';

test('pending commit, lost receipt, independent audit and tampered content',async t=>{
  const sha=value=>createHash('sha256').update(value).digest('hex');
  const orderId='order_1',kind='QUOTE_SNAPSHOT';
  const evidenceId='auto_'+sha(orderId+'/'+kind);
  const raw=JSON.stringify({kind,orderId});
  const contentBase64=Buffer.from(raw).toString('base64');
  const job={orderId,kind,evidenceId,contentBase64};
  const services={procurement:{base:'https://procurement',token:'p'},audit:{base:'https://audit',token:'a'}};
  let posts=0,corrupt=false,registered=true;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const ok=data=>Response.json({ok:true,data});
    if(url.startsWith('https://audit/')){
      assert.equal(init.headers.Authorization,'Bearer a');
      return ok({orderId,items:registered?[{evidenceId,kind,expectedHash:sha(raw),result:'REGISTERED'}]:[]});
    }
    assert.equal(init.headers.Authorization,'Bearer p');
    if(init.method==='POST'){
      assert.deepEqual(JSON.parse(init.body),{kind,evidenceId,contentBase64});
      posts++;
      return Response.json({ok:false},{status:202});
    }
    if(!posts)return Response.json({ok:false,error:{code:'NOT_FOUND'}},{status:404});
    return ok({evidenceId,sha256:sha(raw),contentBase64:corrupt?'AAAA':contentBase64});
  });
  await assert.rejects(registerFile(services.procurement,job),/COMMIT_PENDING/);
  await registerFile(services.procurement,job);
  assert.equal((await auditArchive(services,orderId,evidenceId)).contentBase64,contentBase64);
  await assert.rejects(auditArchive(services,'order_2',evidenceId),/NOT_FOUND/);
  registered=false;
  await assert.rejects(auditArchive(services,orderId,evidenceId),/NOT_FOUND/);
  registered=true;
  corrupt=true;
  await assert.rejects(auditArchive(services,orderId,evidenceId),/HASH_MISMATCH/);
  await assert.rejects(registerFile(services.procurement,job),/HASH_MISMATCH/);
  assert.equal(posts,1);
});
