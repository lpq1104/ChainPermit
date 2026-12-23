import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Fault, id } from './contracts.js';
import type { Receipts } from './receipts.js';

const positive=z.int().positive(), days=z.int().nonnegative();
const terms=z.strictObject({
  minQuantity:positive, maxQuantity:positive, unitPrice:positive,
  deliveryDays:days, warrantyMonths:days, description:z.string().trim().min(1).max(800),
});
const invitation=z.strictObject({
  taskId:id, productId:id, quantity:positive, maxDeliveryDays:days, minWarrantyMonths:days,
  specification:z.string().max(800), suppliers:z.array(id).min(1).max(20),
});
const bid=terms.extend({quoteId:id,quoteVersion:id,supplierId:id,productId:id,quantity:positive,amount:positive});
const review=z.strictObject({quoteId:id, rationale:z.string().max(1200),modelId:id.or(z.string().max(128))});
const state=invitation.extend({
  revision:positive, items:z.array(bid), review:review.optional(),
  choice:z.strictObject({quoteId:id,reason:z.string().max(500)}).optional(), closed:z.boolean(),
});
const decision=z.strictObject({revision:positive,quoteId:id,reason:z.string().max(500)});
const sellerView=(s:z.infer<typeof state>,supplierId:string)=>{
  const {taskId,productId,quantity,maxDeliveryDays,minWarrantyMonths,specification,revision}=s;
  return {taskId,productId,quantity,maxDeliveryDays,minWarrantyMonths,specification,revision,
    mine:s.items.find(q=>q.supplierId===supplierId)};
};

export function inquiryRequest(db:Receipts,role:string,supplierId:string,method:string,path:string,body:unknown) {
  if (method==='GET' && path==='/api/v1/inquiries' && role==='supplier') {
    return {items:db.inquiries().map(s=>state.parse(s))
      .filter(s=>!s.closed && s.suppliers.includes(supplierId)).map(s=>sellerView(s,supplierId))};
  }
  const match=/^\/api\/v1\/inquiries\/([A-Za-z0-9_-]{1,96})(?:\/(publish|bid|review|choose|close))?$/.exec(path);
  if(!match) throw new Fault('NOT_FOUND');
  const taskId=match[1]!, action=match[2];
  if (role!==(action==='bid'?'supplier':'agent')) throw new Fault('FORBIDDEN');
  if(method==='GET' && !action) return {inquiry:db.inquiry(taskId)??null};
  if(method!=='POST'||!action) throw new Fault('INVALID_ARGUMENT');
  if(action==='publish'){
    const input=invitation.parse(body);
    if(input.taskId!==taskId) throw new Fault('INVALID_ARGUMENT');
    return db.changeInquiry(taskId,old=>{
      if(old) return state.parse(old);
      return {...input,items:[],revision:1,closed:false};
    });
  }
  if(action==='bid'){
    const input=terms.extend({revision:positive,previousQuoteId:id.nullable().optional()}).parse(body);
    const {revision,previousQuoteId,...offer}=input;
    const current=state.parse(db.inquiry(taskId));
    if(!current.suppliers.includes(supplierId)) throw new Fault('FORBIDDEN');
    const {quantity,productId}=current;
    const amount=quantity*input.unitPrice;
    if(input.minQuantity>quantity || input.maxQuantity<quantity || !Number.isSafeInteger(amount))
      throw new Fault('INVALID_ARGUMENT');
    const quote={...offer,productId,supplierId,quantity,amount,quoteVersion:'v1',quoteId:'bid_'+randomUUID()};
    db.changeInquiry(taskId,old=>{
      const s=state.parse(old);
      // Other vendors may submit concurrently. Only a stale edit of this vendor's own bid conflicts.
      const prior=s.items.find(q=>q.supplierId===supplierId)?.quoteId??null;
      if(s.closed || (previousQuoteId===undefined ? s.revision!==revision : previousQuoteId!==prior))
        throw new Fault('INVALID_STATE');
      return {...s,revision:s.revision+1,review:undefined,items:[...s.items.filter(q=>q.supplierId!==supplierId),quote]};
    }, quote);
    return {quoteId:quote.quoteId};
  }
  return db.changeInquiry(taskId,old=>{
    if(!old) throw new Fault('NOT_FOUND');
    const s=state.parse(old);
    if(action==='close') return {...s,closed:true};
    if(s.closed) throw new Fault('INVALID_STATE');
    if(action==='review'){
      const {revision,...result}=review.extend({revision:positive}).parse(body);
      if(revision!==s.revision || !s.items.some(q=>q.quoteId===result.quoteId)) throw new Fault('INVALID_STATE');
      return {...s,review:result,revision:s.revision+1};
    }
    const {revision,...choice}=decision.parse(body);
    if(!s.review || revision!==s.revision || !s.items.some(q=>q.quoteId===choice.quoteId))
      throw new Fault('INVALID_STATE');
    return {...s,choice,closed:true};
  });
}
