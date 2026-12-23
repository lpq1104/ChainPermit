import {z} from 'zod';
import {Fault,id,quoteSchema,upstreamData,type Task} from './contracts.js';
import {data,type Gateways,type PlannerModel} from './dependencies.js';

const inquirySchema=z.object({
  taskId:id, productId:id, quantity:z.int(), revision:z.int(), closed:z.boolean(), suppliers:z.array(id),
  items:z.array(quoteSchema).max(20),
  review:z.object({quoteId:id,rationale:z.string(),modelId:z.string()}).optional(),
  choice:z.object({quoteId:id,reason:z.string()}).optional(),
});
const grantSchema=z.object({taskId:id,grantId:id,status:z.string(),allowedSuppliers:z.array(id)});
const choiceSchema=z.strictObject({revision:z.int(),quoteId:id,reason:z.string().trim().max(500)});

export async function inquiryAction(g:Gateways,task:Task,action:string,model?:PlannerModel,input?:unknown) {
  if(task.preference!=='AI_REVIEW') throw new Fault('INVALID_ARGUMENT');
  const {taskId,productId,quantity,maxDeliveryDays,minWarrantyMonths}=task;
  const checked=(reply:Awaited<ReturnType<Gateways['inquiry']>>)=>{
    if(reply.mode!=='real') throw new Fault('DEPENDENCY_UNAVAILABLE');
    return data(reply);
  };
  const grant=upstreamData(grantSchema,checked(await g.getGrant(task.grantId)));
  if(grant.grantId!==task.grantId || grant.taskId!==taskId) throw new Fault('PLAN_MISMATCH');
  if(grant.status==='Revoked' && action==='close'){
    await g.inquiry(taskId,'close',{});
    return null;
  }
  if(grant.status!=='Active') throw new Fault('INVALID_STATE');
  const suppliers=grant.allowedSuppliers;
  if(action==='publish'){
    return checked(await g.inquiry(taskId,'publish',{taskId,productId,quantity,maxDeliveryDays,minWarrantyMonths,
      specification:task.specification??'',suppliers}));
  }
  const {inquiry:s}=upstreamData(z.object({inquiry:inquirySchema.nullable()}),checked(await g.inquiry(taskId)));
  if(!s){
    if(action==='inquiry') return null;
    throw new Fault('INVALID_STATE');
  }
  if(s.taskId!==taskId || s.productId!==productId || s.quantity!==quantity ||
    s.items.some(q=>!suppliers.includes(q.supplierId)||q.productId!==productId||q.quantity!==quantity))
    throw new Fault('PLAN_MISMATCH');
  const eligible=s.items.filter(q=>q.amount<=task.budgetLimit && q.deliveryDays<=maxDeliveryDays && q.warrantyMonths>=minWarrantyMonths);
  if(action==='inquiry') return s;
  if(action==='recommend'){
    if(s.closed || !eligible.length || !model?.recommend) throw new Fault('INVALID_STATE');
    const review=await model.recommend(task,eligible);
    if(!eligible.some(q=>q.quoteId===review.quoteId)) throw new Fault('PLAN_MISMATCH');
    return checked(await g.inquiry(taskId,'review',{revision:s.revision,...review}));
  }
  if(action==='choose'){
    const parsed=choiceSchema.safeParse(input);
    if(!parsed.success) throw new Fault('INVALID_ARGUMENT');
    const choice=parsed.data;
    if(!s.review || s.closed || s.revision!==choice.revision || !eligible.some(q=>q.quoteId===choice.quoteId) ||
       (choice.quoteId!==s.review.quoteId && !choice.reason)) throw new Fault('INVALID_STATE');
    return checked(await g.inquiry(taskId,'choose',choice));
  }
  throw new Fault('INVALID_ARGUMENT');
}

export async function selectedBid(g:Gateways,task:Task) {
  const s=inquirySchema.parse(await inquiryAction(g,task,'inquiry'));
  const selected=s.items.find(q=>q.quoteId===s.choice?.quoteId);
  const recommended=s.items.find(q=>q.quoteId===s.review?.quoteId);
  if(!s.closed || !selected || !s.review || !recommended || selected.amount>task.budgetLimit ||
      selected.deliveryDays>task.maxDeliveryDays || selected.warrantyMonths<task.minWarrantyMonths)
    throw new Fault('PLAN_MISMATCH');
  const rationale='模型 '+s.review.modelId+' 推荐 '+recommended.supplierId+'\n'+s.review.rationale+
    '\n\n主管选择 '+selected.supplierId+(s.choice?.reason?'。选择理由：'+s.choice.reason:'（采纳推荐）')+
    '\n报价说明：'+selected.description;
  return {decision:s,selected,items:s.items,rationale,modelId:s.review.modelId};
}
