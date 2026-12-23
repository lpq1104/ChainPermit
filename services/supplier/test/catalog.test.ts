import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {Receipts} from '../src/receipts.js';
import {supplier} from '../src/server.js';
test('自建目录初始为空，报价持久化且仅供应商可发布，固定数量报价可供智能体查询',async t=>{
 const db=new Receipts(':memory:');
 const server=supplier(db,{SERVICE_MODE:'mock',MANAGED_CATALOG:'true',SUPPLIER_TOKEN:'supplier',SUPERVISOR_TOKEN:'supervisor',AGENT_TOKEN:'agent'});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>{server.close();db.close()});
 const port=(server.address() as {port:number}).port;
 async function call(path:string,token='supplier',data?:unknown){
  const res=await fetch('http://127.0.0.1:'+port+'/api/v1/'+path,{method:data?'POST':'GET',
   headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(data?{body:JSON.stringify(data)}:{})});
  return {status:res.status,body:await res.json() as any};
 }
 assert.deepEqual((await call('products')).body.data.items,[]);
 const input={productName:'显示器',quantity:2,unitPrice:120000,deliveryDays:3,warrantyMonths:24};
 assert.equal((await call('catalog','supervisor',input)).status,403);
 assert.equal((await call('catalog','agent',input)).status,403);
 const first=(await call('catalog','supplier',input)).body.data;
 assert.equal(first.amount,240000);
 assert.equal(Buffer.from(first.productId.slice(2),'base64url').toString(),'显示器');
 const second=(await call('catalog','supplier',{...input,unitPrice:110000})).body.data;
 assert.notEqual(first.quoteId,second.quoteId);
 assert.equal((await call('products','agent')).body.data.items.length,1);
 assert.equal((await call('quotes?productId='+first.productId+'&quantity=2','agent')).body.data.items.length,2);
 assert.equal((await call('quotes?productId='+first.productId+'&quantity=3','agent')).body.data.items.length,0);
 assert.deepEqual((await call('quotes/'+first.quoteId+'?version=v1','agent')).body.data,first);
 assert.equal((await call('catalog','supplier',{...input,quantity:0})).status,400);
 assert.equal((await call('catalog','supplier',{...input,productName:'中'.repeat(40)})).status,400);
});
