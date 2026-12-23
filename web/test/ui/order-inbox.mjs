import { launchEdge, makeEval, resolveEdge, waitFor, setFileInput } from './cdp.mjs'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createGateway } from '../../../services/gateway/server.mjs'
import { openStore, bindings, digest, secret } from '../../../services/gateway/store.mjs'
import { parseEnv } from 'node:util'
import { once } from 'node:events'
import { createServer } from 'vite'
import assert from 'node:assert/strict'

// From repository root. Temporary accounts, real read-only organization queries.
// The supplier flow cancels at the second confirmation and never submits an order.
const db = openStore(':memory:')
const live = parseEnv(await readFile('services/gateway/.env.v2','utf8'))
const upstreams = Object.fromEntries(['supplier','audit'].map(name=>[name,{
  base:live[name.toUpperCase()+'_URL'], token:live[name.toUpperCase()+'_TOKEN']
}]))
const origin='http://127.0.0.1:5191'
const gateway=createGateway({db,origin,upstreams})
gateway.listen(0,'127.0.0.1')
await once(gateway,'listening')
const proxy='http://127.0.0.1:'+gateway.address().port
const vite=await createServer({root:'web',mode:'v2',server:{host:'127.0.0.1',port:5191,strictPort:true,proxy:{'/auth':proxy,'/gateway':proxy}}})
const historical='o_35714a32032edb5513a7b078a01a5c9e9963b7bae82b21bbabfc6ed8ff9b05b6'
let pending
async function check(role){
  const password=secret(), invitation=secret()
  const {organization,identity}=bindings[role]
  db.prepare('INSERT INTO invites VALUES (?,?,?,?,?,NULL)').run(digest(invitation),role,identity,organization,Date.now()+60000)
  const registration=await fetch(proxy+'/auth/register',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:role,password,invitation})})
  assert.equal(registration.status,201)
  const dir=await mkdtemp(join(tmpdir(),'cp-v2-inbox-'))
  let edge
  try {
    edge=await launchEdge({port:9397,userDataDir:dir,edgePath:resolveEdge()})
    const {cdp}=edge
    const ev=makeEval(cdp)
    const wait=async expr=>waitFor(()=>ev(expr),{timeout:45000,label:expr})
    const click=selector=>ev('document.querySelector('+JSON.stringify(selector)+').click()')
    const text=label=>wait('document.body.innerText.includes('+JSON.stringify(label)+')')
    const size=async width=>{
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:830,deviceScaleFactor:1,mobile:false})
      await new Promise(r=>setTimeout(r,400))
      assert.ok(await ev('document.documentElement.scrollWidth<=innerWidth'))
    }
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Page.navigate',{url:origin+'/'})
    await wait("!!document.querySelector('.account-form input')")
    await ev(`(()=>{const fields=document.querySelectorAll('.account-form input');fields[0].value='${role}';fields[1].value='${password}';for(const field of fields)field.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.account-form button[type=submit]').click()})()`)
    if (role==='supplier') {
      await wait("[...document.querySelectorAll('nav a')].some(a=>a.innerText.includes('待确认订单'))")
      await ev("[...document.querySelectorAll('nav a')].find(a=>a.innerText.includes('待确认订单')).click()")
    }
    await wait("!!document.querySelector('.list-foot') || !!document.querySelector('.blank[role=alert]')")
    if (!await ev("!!document.querySelector('.open-record')")) {
      await text('暂无相关订单')
      await size(1366)
      await size(390)
      console.log(role,'empty organization workspace OK')
      return
    }
    await size(1366)
    console.log(role,await ev("document.querySelector('.list-foot').innerText"))
    await size(390)
    await click('.open-record')
    await text('订单号')
    if(role==='supplier'){
      pending=await ev("new URL(location.href).searchParams.get('order')")
      await click('.sheet button.primary')
      await text('确认提交')
      await click('.notice .refresh')
      await size(390)
      assert.equal(await ev("!!document.querySelector('.notice')"),false)
      await ev("[...document.querySelectorAll('nav a')].find(a=>a.innerText.includes('已确认订单')).click()")
      await wait("!!document.querySelector('.open-record')")
      await click('.open-record')
      await text('查看接单交易')
      assert.equal(await ev("!!document.querySelector('.sheet button.primary')"),false)
    }else{
      await text('交易时间线')
      await size(390)
      if (pending) {
        await cdp.send('Page.navigate',{url:origin+'/audit?detail=1&view=history&order='+pending})
        await text('等待接单')
        await text('已核对现有交易')
      }
      await cdp.send('Page.navigate',{url:origin+'/audit?detail=1&view=history&order='+historical})
      await text('已核对现有交易')
      await wait("document.querySelectorAll('ol li:not(.muted)').length===5")
      await click('ol summary')
      await text('OrgPMSP')
      await size(390)
      await click('.switch-view')
      await text('报价快照')
      await ev("[...document.querySelectorAll('.choices button')].find(b=>b.innerText.includes('报价快照')).click()")
      await click('.sheet button.primary')
      await text('未提供文件')
      for(const [file,result] of [['QUOTE_SNAPSHOT','内容一致'],['EXECUTION_LOG','内容不一致']]){
        await setFileInput(cdp,'input[type=file]',resolve('artifacts/material-closeout/materials_20261221_01/'+file+'.json'))
        await wait("!document.querySelector('.sheet button.primary').disabled && !document.querySelector('.notice')")
        await click('.sheet button.primary')
        await text(result)
        console.log(file,result)
      }
      await size(390)
    }
    console.log(role,'OK')
  } catch(e) {
    if(edge) console.log(await makeEval(edge.cdp)('document.body.innerText.slice(-640)'))
    throw e
  } finally {
    if(edge){await edge.cdp.send('Browser.close').catch(()=>{});edge.kill()}
    await rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:350})
  }
}
try{
  await vite.listen()
  await check('supplier')
  await check('auditor')
}finally{await vite.close();gateway.close();db.close()}
