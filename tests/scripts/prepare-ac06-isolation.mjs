// Create a fresh local ledger using isolated copies of existing identities.
// Never edit main network configuration, certificates, volumes or containers.
import fs from 'node:fs';
import {resolve,join} from 'node:path';
const root=resolve(import.meta.dirname,'../..'),net=join(root,'network');
const dest=join(net,'evidence/ac06-isolated');
if(fs.existsSync(dest))throw Error('Isolation directory already exists; preserve and inspect it instead of resetting');
fs.mkdirSync(dest,{recursive:true});
for(const p of ['scripts','tools','organizations','identities','connections','selfcheck','configtx.yaml'])fs.cpSync(join(net,p),join(dest,p),{recursive:true,filter:s=>!s.includes('node_modules')});
fs.mkdirSync(join(dest,'compose'));
let compose=fs.readFileSync(join(net,'compose/docker-compose.yaml'),'utf8');
compose=compose.replace(/^name: chainpermit$/m,'name: chainpermit-ac06')
 .replace(/    name: chainpermit\r?$/m,'    name: chainpermit-ac06')
 .replace(/container_name: (\S+)/g,'container_name: ac06-$1')
 .replace(/CORE_VM_DOCKER_HOSTCONFIG_NETWORKMODE: chainpermit/g,'CORE_VM_DOCKER_HOSTCONFIG_NETWORKMODE: chainpermit-ac06')
 .replace(/CORE_PEER_ID: (\S+)/g,'CORE_PEER_ID: ac06-$1')
 .replace(/hostname: (\S+)/g,'hostname: $1\n    networks:\n      default:\n        aliases: [$1]')
 .replace(/"(\d+):(\d+)"/g,(_,a,b)=>`"127.0.0.1:${+a+20000}:${b}"`);
fs.writeFileSync(join(dest,'compose/docker-compose.yaml'),compose);
fs.writeFileSync(join(dest,'.env'),'CHANNEL_NAME=chainpermit\nCC_NAME=chainpermit\nSELFCHECK_NAME=cpnetcheck\nFABRIC_VERSION=2.5.14\nFABRIC_CA_VERSION=1.5.22\nNODEENV_VERSION=2.5\nDOCKER_ENDPOINT=tcp://docker-api-proxy:2375\n');
// Freeze the current built sources, using the same mapped public identities.
const stage=join(dest,'artifacts/business');fs.mkdirSync(stage,{recursive:true});
for(const p of ['package.json','package-lock.json','tsconfig.json','scripts','src','dist'])fs.cpSync(join(root,'chaincode',p),join(stage,p),{recursive:true});
fs.writeFileSync(join(stage,'staged.json'),'{"frozen":true}\n');
for(const name of ['orgp','orgs','orga']){
 const p=join(dest,'connections',name+'.json');const v=JSON.parse(fs.readFileSync(p));
 v.peerEndpoint='127.0.0.1:'+({orgp:27051,orgs:29051,orga:31051}[name]);
 for(const k of ['tlsCACertPath','ordererTlsCACertPath'])if(v[k])v[k]=resolve(dest,v[k].replace(/^network\//,''));
 for(const i of Object.values(v.identities))for(const k of ['certPath','keyDir'])if(i[k])i[k]=resolve(dest,i[k].replace(/^network\//,''));
 fs.writeFileSync(p,JSON.stringify(v,null,2));
}
fs.writeFileSync(join(dest,'run-isolated.sh'),`#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
source scripts/lib.sh
dc up -d cli docker-api-proxy orderer.example.com peer0.orgp.example.com peer0.orgs.example.com peer0.orga.example.com
bash scripts/30-artifacts.sh
bash scripts/50-create-channel.sh
SELFCHECK_BUILD=0 bash scripts/70-deploy-selfcheck.sh
DEPLOY_NAME=chainpermit DEPLOY_VERSION=freeze-20261221 DEPLOY_SEQUENCE=1 DEPLOY_PATH=/work/artifacts/business DEPLOY_BUILD=0 bash scripts/71-deploy-chaincode.sh
peer_as orgp lifecycle chaincode querycommitted -C chainpermit -n chainpermit --output json
`);
console.log('Prepared isolated network; identity copies are local and Git-ignored: '+dest);
