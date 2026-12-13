import { mkdirSync } from 'node:fs';
import { Receipts } from './receipts.js';
import { supplier } from './server.js';

mkdirSync('data',{recursive:true});
const store = new Receipts('data/supplier.sqlite');
const server = supplier(store,process.env);
server.listen(Number(process.env.PORT ?? 3102),process.env.HOST ?? '127.0.0.1',()=>{
  console.log('5号 supplier mock listening',server.address());
});
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>server.close(()=>store.close()));
