import assert from 'node:assert/strict'
import {createHmac} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {supplier} from '../services/supplier/dist/src/server.js'
import {Receipts} from '../services/supplier/dist/src/receipts.js'
import {configuration} from '../services/agent/dist/src/config.js'
import {createAgent} from '../services/agent/dist/src/server.js'
import {planInputSchema,quoteSchema} from '../services/procurement/dist/src/domain/inputs.js'

const task={taskId:'test_rfq',grantId:'test_grant',schemaVersion:1,createdAt:new Date().toISOString(),
 productId:'p_a2V5',quantity:37,maxDeliveryDays:7,minWarrantyMonths:12,budgetLimit:400000,
 requirementText:'37 keyboards',specification:'wired',priorities:'quiet',preference:'AI_REVIEW'}
const grant={grantId:task.grantId,taskId:task.taskId,status:'Active',allowedSuppliers:['supplier_01','supplier_02']}
const env={SERVICE_MODE:'real',MANAGED_CATALOG:'true',SUPPLIER_TOKEN:'example-vendor',AGENT_TOKEN:'example-agent',SUPERVISOR_TOKEN:'example-buyer'}
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return 'http://127.0.0.1:'+s.address().port}
const store=new Receipts(':memory:')
const srv=supplier(store,env,{},new Map([['supplier_02',{}],['supplier_03',{}]]))
const base=await listen(srv)
const config=configuration({SERVICE_MODE:'real',MODEL_MODE:'real',DATABASE_PATH:':memory:',SUPERVISOR_TOKEN:env.SUPERVISOR_TOKEN,
 PROCUREMENT_AGENT_TOKEN:'example-procurement-agent',SUPPLIER_AGENT_TOKEN:env.AGENT_TOKEN,PROCUREMENT_BASE_URL:'http://procurement.example',
 SUPPLIER_BASE_URL:base,DEEPSEEK_BASE_URL:'https://model.example',DEEPSEEK_API_KEY:'mock-model-key',POLL_INTERVAL_MS:'50'})
let plan, invalid=false, offered=[]
const ok=data=>Response.json({ok:true,data})
const agent=createAgent(config,{fetch:async(url,init)=>{
 if(url.startsWith(base+'/'))return fetch(url,init)
 const path=new URL(url).pathname
 if(path.includes('/tasks/'))return ok(task)
 if(path.includes('/grants/'))return ok(grant)
 if(path.endsWith('/chat/completions')){
   const request=JSON.parse(init.body)
   offered=request.tools[0].function.parameters.properties.quoteId.enum
   const choice={quoteId:invalid?'absent':offered.at(-1),quoteVersion:'v1',rationale:'Quiet model with service'}
   return Response.json({id:'test',model:'test-model',choices:[{finish_reason:'tool_calls',message:{
     tool_calls:[{function:{name:'SubmitPlan',arguments:JSON.stringify(choice)}}]}}]})
 }
 if(path==='/api/v1/plans'){
   plan=planInputSchema.parse(JSON.parse(init.body))
   return ok({...plan,status:'PendingApproval'})
 }
 if(path.startsWith('/api/v1/plans/'))return ok({...plan,status:'PendingApproval'})
 throw Error('unexpected '+url)
}})
const agentBase=await listen(agent.server)
function client(url,token){
 return async(path,body,status=200)=>{
   const response=await fetch(url+'/api/v1/'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)})
   const result=await response.json()
   assert.equal(response.status,status,path+': '+JSON.stringify(result))
   return result.data
 }
}
const buyer=client(agentBase,env.SUPERVISOR_TOKEN)
const vendors=['01','02','03'].map(n=>client(base,n==='01'?env.SUPPLIER_TOKEN:createHmac('sha256',env.SUPPLIER_TOKEN).update('orgs-supplier-'+n).digest('base64url')))
const rfq='tasks/test_rfq/',respond='inquiries/test_rfq/bid'
try{
 const catalog=await vendors[0]('catalog',{productName:'key',quantity:100,minQuantity:5,unitPrice:9000,deliveryDays:3,warrantyMonths:12})
 const browse=client(base,env.AGENT_TOKEN)
 const list=await browse('quotes?productId='+catalog.productId+'&quantity=37')
 assert.equal(list.items[0].amount,333000)
 const exactId=list.items[0].quoteId
 assert.equal((await browse('quotes/'+exactId+'?version=v1')).quantity,37)
 await vendors[0]('catalog/'+catalog.quoteId+'/delete',{})
 assert.equal(store.historicalQuote(exactId).quantity,37)
 await browse('quotes/'+exactId+'?version=v1',undefined,404)
 await buyer(rfq+'publish',{})
 assert.deepEqual((await vendors[2]('inquiries')).items,[])
 const inquiry=(await vendors[0]('inquiries')).items[0]
 assert.equal(inquiry.quantity,37)
 assert.ok(!('budgetLimit' in inquiry || 'priorities' in inquiry))
 const bid={revision:1,unitPrice:8500,deliveryDays:3,warrantyMonths:12,description:'basic',minQuantity:5,maxQuantity:100}
 await vendors[2](respond,bid,403)
 await vendors[0](respond,{...bid,maxQuantity:36},400)
 const first=await vendors[0](respond,bid)
 assert.ok(!JSON.stringify(await vendors[1]('inquiries')).includes(first.quoteId))
 await vendors[1](respond,{...bid,previousQuoteId:null,unitPrice:12000})
 await vendors[1](respond,{...bid,previousQuoteId:null,unitPrice:8600},409)
 const r1=(await buyer(rfq+'recommend',{})).inquiry
 assert.deepEqual(offered,[first.quoteId])
 assert.equal(r1.items[0].amount,314500)
 const second=await vendors[1](respond,{...bid,revision:r1.revision,unitPrice:9500,description:'quiet',deliveryDays:6})
 await buyer(rfq+'choose',{revision:r1.revision,quoteId:first.quoteId,reason:''},409)
 invalid=true
 await buyer(rfq+'recommend',{},409)
 invalid=false
 const r2=(await buyer(rfq+'recommend',{})).inquiry
 assert.equal(r2.review.quoteId,second.quoteId)
 await buyer(rfq+'choose',{revision:r2.revision,quoteId:first.quoteId,reason:''},409)
 await buyer(rfq+'choose',{revision:r2.revision,quoteId:first.quoteId,reason:'lower price'},200)
 await vendors[0](respond,{...bid,revision:r2.revision},409)
 assert.deepEqual((await vendors[0]('inquiries')).items,[])
 const exact=quoteSchema.parse(await client(base,env.AGENT_TOKEN)('quotes/'+first.quoteId+'?version=v1'))
 assert.equal(exact.chosen,true)
 assert.equal(exact.inquiryId,task.taskId)
 await buyer('runs',{taskId:task.taskId,runId:'test_run'})
 for(let n=0;n<100&&!plan;n++)await sleep(50)
 assert.equal(plan?.planSnapshot.quoteId,first.quoteId)
 assert.equal(plan.planSnapshot.quantity,37)
 assert.ok(plan.rationale.includes('lower price')&&plan.rationale.includes('Quiet model'))
 console.log('PASS RFQ, invitation isolation, ranges, stale revisions, model shortlist, override, plan')
} finally {await agent.close();srv.close();store.close()}
