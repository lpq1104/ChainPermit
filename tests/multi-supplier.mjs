// Run from the repository root after building supplier. Only reads the local ledger.
// All invitations, accounts, quote mutations and sessions use isolated in-memory databases.
import {createGateway} from '../services/gateway/server.mjs'
import {issueInvite,openStore,secret} from '../services/gateway/store.mjs'
import {Receipts} from '../services/supplier/dist/src/receipts.js'
import {supplier} from '../services/supplier/dist/src/server.js'
import {connectOrgS} from '../services/supplier/dist/src/fabric.js'
import {orgSettings} from '../services/supplier/dist/src/profile.js'
import assert from 'node:assert/strict'
import {parseEnv} from 'node:util'
import {readFileSync} from 'node:fs'
const env={...parseEnv(readFileSync('services/supplier/.env.v2','utf8')),ORGS_NETWORK_DIR:'network',MANAGED_CATALOG:'true'}
const peers=['supplier_01','supplier_02','supplier_03'].map(id=>[id,connectOrgS(orgSettings(env,id))])
env.SUPPLIER_TOKEN=secret()
env.SUPERVISOR_TOKEN=secret()
env.AGENT_TOKEN=secret()
const db=openStore(':memory:'),store=new Receipts(':memory:')
const listen=async s=>{await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port}
const srv=supplier(store,env,peers[0][1],new Map(peers.slice(1)))
const base=await listen(srv),origin='http://localhost:5173'
const gateway=createGateway({db,origin,upstreams:{supplier:{base,token:env.SUPPLIER_TOKEN}}})
const url=await listen(gateway)
try{
const clients=[]
for(let i=0;i<3;i++){
 const headers={Origin:origin,'Content-Type':'application/json'}
 const api=async(path,body,status=200)=>{
 const r=await fetch(url+path,{headers,method:body?'POST':'GET',body:JSON.stringify(body)})
 if(r.headers.has('set-cookie'))headers.Cookie=r.headers.get('set-cookie').split(';')[0]
 const json=await r.json()
 assert.equal(r.status,status,path+' '+r.status+' '+json.error?.code)
 return json.data}
 const login={username:'vendor'+i,password:secret()}
 await api('/auth/register',{...login,invitation:issueInvite(db,'supplier',24)},201)
 await api('/auth/login',login)
 headers['X-ChainPermit-Session']=(await api('/auth/me')).browserId
 const vendor=(path,body,status)=>api('/gateway/supplier/api/v1/'+path,body,status)
 clients.push(vendor)
 const list=await vendor('orders')
 console.log(i+1,'orders',list.items.length)
 const expected=await peers[i][1].evaluate('ListRecords',{type:'Order',limit:50})
 assert.ok(expected.items.every(o=>o.supplierId===peers[i][0]))
 for(const o of expected.items) assert.ok(list.items.some(item=>item.orderId===o.orderId))
 const quote=await vendor('catalog',{productName:'sample',quantity:2,unitPrice:100+i,deliveryDays:1,warrantyMonths:1})
 assert.equal(quote.supplierId,peers[i][0])
}
for(const [i,vendor] of clients.entries()){
 const {items}=await vendor('catalog')
 assert.equal(items.length,1)
 const route='catalog/'+items[0].quoteId
 await clients[(i+1)%3](route+'/delete',{},404)
 await clients[(i+1)%3](route+'/edit',{productName:'sample',quantity:1,unitPrice:200,deliveryDays:3,warrantyMonths:1},404)
 await vendor(route+'/delete',{})
}
console.log('PASS')
}finally{srv.close();gateway.close();db.close();store.close();peers.forEach(([,p])=>p.close())}
