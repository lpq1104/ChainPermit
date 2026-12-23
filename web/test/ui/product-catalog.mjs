// Uses temporary databases and accounts. Saves a requirement but never authorizes or writes to Fabric.
import {launchEdge,makeEval,resolveEdge,waitFor} from './cdp.mjs'
import {mkdtemp,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {createServer} from 'vite'
import {createServer as httpServer} from 'node:http'
import {createGateway} from '../../../services/gateway/server.mjs'
import {openStore,bindings,digest,secret} from '../../../services/gateway/store.mjs'
import {supplier} from '../../../services/supplier/dist/src/server.js'
import {Receipts} from '../../../services/supplier/dist/src/receipts.js'
import {buildApp} from '../../../services/procurement/dist/src/app.js'
import {loadConfig} from '../../../services/procurement/dist/src/config.js'
const root=process.cwd(),dir=await mkdtemp(join(tmpdir(),'cp-catalog-'))
const buyerToken=secret()
const sessions=[
 {token:buyerToken,role:'supervisor',organization:'OrgP',identityAlias:'orgp-supervisor',canonicalIdentity:'mock:orgp-supervisor'},
 {token:secret(),role:'agent',organization:'OrgP',identityAlias:'orgp-agent-01',canonicalIdentity:'mock:orgp-agent-01'},
]
let procurement,procurementSource,source,gateway,vite
const agent=httpServer((req,res)=>{
 req.resume()
 res.setHeader('Content-Type','application/json')
 res.end(JSON.stringify({ok:true,data:req.url==='/api/v1/demand-draft'?{
   itemName:'显示器',quantity:2,budgetYuan:'2500',maxDeliveryDays:3,minWarrantyMonths:null,
   specification:'高清',priorities:'节能',questions:['最低保修期是多少？']
 }:{run:null}}))
})
const db=openStore(':memory:'),quotes=new Receipts(':memory:')
const origin='http://127.0.0.1:5191'
try {
 process.chdir(resolve('services/procurement'))
 const prepared=await buildApp(loadConfig({
  SERVICE_MODE:'mock',AUTH_SESSIONS_JSON:JSON.stringify(sessions),DATABASE_PATH:join(dir,'procurement.sqlite'),
 }))
 procurement=prepared.app
 process.chdir(root)
 procurementSource=httpServer(async (req,res)=>{
  // The test creates only drafts. Model the ledger's 404 for their grants.
  if(req.method==='GET'&&req.url.startsWith('/api/v1/grants/')){
   res.writeHead(404,{'Content-Type':'application/json'}).end(JSON.stringify({
    ok:false,error:{code:'NOT_FOUND',message:'Draft has no grant',retryable:false},
   }))
   return
  }
  let payload=''
  for await(const chunk of req)payload+=chunk
  const result=await procurement.inject({method:req.method,url:req.url,headers:req.headers,payload:payload||undefined})
  res.writeHead(result.statusCode,result.headers).end(result.payload)
 })
 procurementSource.listen(0,'127.0.0.1');await once(procurementSource,'listening')
 const supplierToken=secret()
 source=supplier(quotes,{SERVICE_MODE:'mock',MANAGED_CATALOG:'true',SUPPLIER_TOKEN:supplierToken,
  SUPERVISOR_TOKEN:secret(),AGENT_TOKEN:secret()})
 source.listen(0,'127.0.0.1');await once(source,'listening')
 agent.listen(0,'127.0.0.1');await once(agent,'listening')
 const upstreams={agent:{base:'http://127.0.0.1:'+agent.address().port,token:secret()},supplier:{base:'http://127.0.0.1:'+source.address().port,token:supplierToken},
  procurement:{base:'http://127.0.0.1:'+procurementSource.address().port,token:buyerToken}}
 gateway=createGateway({db,origin,upstreams})
 gateway.listen(0,'127.0.0.1');await once(gateway,'listening')
 const proxy='http://127.0.0.1:'+gateway.address().port
 vite=await createServer({root:'web',mode:'v2',define:{'import.meta.env.VITE_USE_MOCK':'false'},
  server:{host:'127.0.0.1',port:5191,strictPort:true,proxy:{'/auth':proxy,'/gateway':proxy}}})
 await vite.listen()
 for(const role of ['supplier','supervisor']) {
  const password=secret(),invitation=secret(),{identity,organization}=bindings[role]
  db.prepare('INSERT INTO invites VALUES (?,?,?,?,?,NULL)').run(digest(invitation),role,identity,organization,Date.now()+60000)
  const registered=await fetch(proxy+'/auth/register',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
   body:JSON.stringify({username:role,password,invitation})})
  assert.equal(registered.status,201)
  const profile=join(dir,role)
  let edge
  try {
   edge=await launchEdge({port:9397,userDataDir:profile,edgePath:resolveEdge()})
   const {cdp}=edge,ev=makeEval(cdp)
   const wait=async expression=>waitFor(()=>ev(expression),{timeout:30000,label:expression})
   const click=async label=>waitFor(()=>ev('(()=>{const b=[...document.querySelectorAll("button")].find(b=>!b.disabled&&b.innerText.trim()==='+JSON.stringify(label)+');if(!b)return false;b.click();return true})()'),{timeout:10000,label})
   const text=async label=>wait('document.body.innerText.includes('+JSON.stringify(label)+')')
   await cdp.send('Page.enable');await cdp.send('Runtime.enable')
   await cdp.send('Page.navigate',{url:origin})
   await wait("!!document.querySelector('.account-form input')")
   await ev(`(()=>{const f=document.querySelectorAll('.account-form input');f[0].value='${role}';f[1].value='${password}';for(const el of f)el.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.account-form').requestSubmit()})()`)
   if(role==='supplier') {
    await text('发布采购报价')
    await ev(`(()=>{const f=document.querySelectorAll('.fields input');for(const [i,value] of ['显示器','2','1200','3','24'].entries()){f[i].value=value;f[i].dispatchEvent(new Event('input',{bubbles:true}))}})()`)
    await click('发布报价');await text('报价已发布')
    assert.equal(quotes.catalog().length,1)
    await cdp.send('Page.reload');await text('显示器')
   }else{
    await text('新建采购');await click('新建采购')
    await wait("!!document.querySelector('datalist option')")
    assert.equal(await ev("document.querySelector('datalist option').value"),'显示器')
    await ev("document.querySelector('.assistant summary').click()")
    await ev("(()=>{const el=document.querySelector('.assistant textarea');el.value='两台高清显示器，预算共2500元，3天内交货，最好节能';el.dispatchEvent(new Event('input',{bubbles:true}))})()")
    await click('分析需求');await text('最低保修期是多少？')
    assert.equal(await ev("document.querySelector('.fields input').value"),'')
    await click('替换表单内容并继续编辑');await text('已填入')
    assert.deepEqual(await ev("Array.from(document.querySelectorAll('.fields input'),x=>x.value)"),['显示器','2','2500','3',''])
    await ev("(()=>{const el=document.querySelectorAll('.fields input')[4];el.value='24';el.dispatchEvent(new Event('input',{bubbles:true}))})()")
    await click('保存需求，设置权限');await text('确认授权')
    await text('显示器 × 2 件')
    await cdp.send('Page.reload');await text('显示器 × 2 件');await text('确认授权')
    const result=await procurement.inject({method:'GET',url:'/api/v1/tasks',headers:{authorization:'Bearer '+buyerToken}})
    const task=result.json().data[0]
    assert.equal(task.productId,quotes.catalog()[0].productId)
    assert.ok(task.requirementText.includes('显示器 2 件'))
    assert.equal(task.budgetLimit,250000)
    await click('修改需求')
    await text('修改采购需求')
    await ev("(()=>{const q=document.querySelectorAll('.fields input')[1];q.value='3';q.dispatchEvent(new Event('input',{bubbles:true}))})()")
    await click('保存修改');await text('显示器 × 3 件')
    await cdp.send('Page.navigate',{url:origin+'/supervisor?view=requests'})
    await text('最近申请');await click('修改需求');await text('修改采购需求')
    await click('取消修改');await click('删除需求');await click('确认删除')
    await text('最近申请中暂无对应记录')
   }
   await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false})
   await new Promise(r=>setTimeout(r,300))
   assert.ok(await ev('document.documentElement.scrollWidth<=innerWidth'))
   console.log(role,'custom product, persistence and mobile layout OK')
  }catch(e){
   if(edge) console.log(await makeEval(edge.cdp)('document.body.innerText.slice(-450)'))
   throw e
  }finally{
   if(edge){await edge.cdp.send('Browser.close').catch(()=>{});edge.kill()}
  }
 }
} finally {
 process.chdir(root)
 agent.close()
 await vite?.close()
 if(gateway)await new Promise(r=>gateway.close(r))
 if(source)await new Promise(r=>source.close(r))
 if(procurementSource)await new Promise(r=>procurementSource.close(r))
 await procurement?.close()
 db.close();quotes.close()
 await rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:350})
}
