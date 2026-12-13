import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { supplier } from '../src/server.js';
import { confirmationId, Receipts } from '../src/receipts.js';

test('5号 HTTP contract', async t => {
  const store = new Receipts(':memory:');
  const env = { AGENT_TOKEN:randomUUID(), SUPPLIER_TOKEN:randomUUID(), SUPERVISOR_TOKEN:randomUUID() };
  assert.throws(()=>supplier(store,{...env,AGENT_TOKEN:env.SUPPLIER_TOKEN}));
  const server=supplier(store,env).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();store.close();});
  const addr=server.address();
  if (!addr || typeof addr==='string') throw Error();
  const base='http://127.0.0.1:'+addr.port;
  async function check(path:string, status=200, token:string=env.AGENT_TOKEN, extra:Record<string,string>={}) {
    const r=await fetch(base+path,{headers:{...(token?{Authorization:'Bearer '+token}:{}),...extra}});
    assert.equal(r.status,status,path);
    const body=await r.json() as any;
    assert.equal(body.meta.mode,'mock');
    assert.equal(body.ok,status===200);
    assert.equal(body.transaction,undefined);
    return body;
  }
  await t.test('health, preflight and three roles', async()=>{
    assert.equal((await check('/health',200,'')).data.dependencies.orgS.status,'NOT_CONFIGURED');
    const r=await fetch(base+'/api/v1/products',{method:'OPTIONS',headers:{Origin:'http://localhost:5173'}});
    assert.equal(r.status,204);
    assert.equal(r.headers.get('access-control-allow-origin'),'http://localhost:5173');
    for (const token of Object.values(env)) {
      assert.equal((await check('/api/v1/products',200,token)).data.items[0].productId,'keyboard');
    }
  });
  const url='/api/v1/quotes?productId=keyboard&quantity=';
  await t.test('fixed prices, repeated queries, exact version only',async()=>{
    const a=await check(url+'10');
    assert.deepEqual(a.data.items.map((q:any)=>q.quoteId),['quote_A','quote_B','quote_C','quote_D']);
    assert.deepEqual((await check(url+'9')).data.items,[]);
    assert.deepEqual(await check(url+'10'),a);
    assert.equal((await check('/api/v1/quotes/quote_C?version=v1')).data.amount,190000);
    assert.equal((await check('/api/v1/quotes/quote_C?version=v2',404)).error.code,'NOT_FOUND');
  });
  await t.test('reject malformed quantities, duplicate and extra parameters',async()=>{
    for (const raw of ['','-1','0','1.5','1e1','9007199254740992','10&quantity=10','10&x=1']) {
      assert.equal((await check(url+raw,400)).error.code,'INVALID_ARGUMENT');
    }
    await check('/api/v1/quotes/quote_C',400);
  });
  await t.test('access and disconnected peer',async()=>{
    await check(url+'10',401,'');
    await check(url+'10',403,env.AGENT_TOKEN,{'X-Role':'supplier'});
    await check('/api/v1/orders/example',403);
    assert.equal((await check('/api/v1/orders/example',503,env.SUPPLIER_TOKEN)).error.retryable,true);
    assert.equal(store.count(),0);
  });
});

test('5号 SQLite local transaction, replay, conflict and reopen with synthetic confirmations',()=>{
  const dir=mkdtempSync(join(tmpdir(),'supplier-'));
  const file=join(dir,'test.sqlite');
  let db=new Receipts(file);
  try {
    const event={orderId:'order_1',confirmationId:confirmationId('order_1'),txId:'test_only',status:'VALID'} as const;
    for(const status of ['UNKNOWN','INVALID'] as const) db.accept({...event,status});
    assert.equal(db.count(),0);
    assert.throws(()=>db.accept({...event,confirmationId:'wrong'}),/INVALID_ARGUMENT/);
    assert.equal(db.accept(event),'accepted');
    db.close();
    db=new Receipts(file);
    assert.equal(db.accept(event),'replayed');
    assert.throws(()=>db.accept({...event,txId:'other'}),/IDEMPOTENCY_CONFLICT/);
    assert.equal(db.count(),1);
  } finally { db.close(); rmSync(dir,{recursive:true}); }
});
