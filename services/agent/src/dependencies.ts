import { z } from 'zod';
import type { Configuration } from './config.js';
import {
  Fault, isCode, record, type Consumption, type DependencyState, type Mode, type PlanInput, type Quote, type Task,
} from './contracts.js';
import { quoteFacts } from './planning.js';

export type Reply = { status: number; body: Record<string, unknown>; mode: Mode };
export type Fetch = typeof globalThis.fetch;

async function request(
  fetcher: Fetch, base: string, path: string, timeout: number, token?: string, data?: object,
): Promise<Reply> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (data) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetcher(base + path, {
      method: data ? 'POST' : 'GET', headers, body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(timeout), redirect: 'error',
    });
    const body = record(await response.json());
    const mode = record(body.meta).mode === 'mock' || record(body.data).mode === 'mock' ? 'mock' : 'real';
    return { status: response.status, body, mode };
  } catch {
    throw new Fault('DEPENDENCY_UNAVAILABLE');
  }
}

export function upstreamFault(reply: Reply) {
  const code = record(reply.body.error).code;
  if (reply.body.ok === false && isCode(code) && new Fault(code).status === reply.status) return new Fault(code);
  return new Fault('DEPENDENCY_UNAVAILABLE', '依赖返回了无法识别的响应');
}

export function data(reply: Reply) {
  if (reply.status === 200 && reply.body.ok === true) return reply.body.data;
  throw upstreamFault(reply);
}

export class Gateways {
  constructor(private readonly config: Configuration, private readonly fetcher: Fetch = globalThis.fetch) {}

  private procurement(path: string, payload?: object, token = this.config.procurement.token) {
    if (!token) throw new Fault('DEPENDENCY_UNAVAILABLE', '采购会话尚未配置');
    return request(this.fetcher, this.config.procurement.base, '/api/v1' + path, this.config.httpTimeout, token, payload);
  }

  private supplier(path: string) {
    const { base, token } = this.config.supplier;
    if (!token) throw new Fault('DEPENDENCY_UNAVAILABLE', '供应商会话尚未配置');
    return request(this.fetcher, base, '/api/v1' + path, this.config.httpTimeout, token);
  }

  getTask(taskId: string, supervisorToken: string) { return this.procurement(`/tasks/${taskId}`, undefined, supervisorToken); }
  searchProducts() { return this.supplier('/products'); }
  listQuotes(productId: string, quantity: number) { return this.supplier(`/quotes?productId=${encodeURIComponent(productId)}&quantity=${quantity}`); }
  getQuote(quoteId: string, version: string) { return this.supplier(`/quotes/${quoteId}?version=${version}`); }
  submitPlan(plan: PlanInput) { return this.procurement('/plans', plan); }
  getPlan(planId: string) { return this.procurement(`/plans/${planId}`); }
  getPermit(approvalId: string) { return this.procurement(`/approvals/${approvalId}/permit`); }
  consume(input: Consumption) { return this.procurement('/executions', input); }
  queryExecution(requestId: string) { return this.procurement(`/executions/by-request/${requestId}`); }
  getOperation(operationId: string) { return this.procurement(`/operations/${operationId}`); }

  async health(name: 'procurement' | 'supplier'): Promise<DependencyState> {
    const { base, token } = this.config[name];
    if (!token) return { status: 'NOT_CONFIGURED' };
    try {
      const reply = await request(this.fetcher, base, '/health', Math.min(this.config.httpTimeout, 2000));
      const snapshot = record(reply.body.data);
      if (reply.status !== 200 || reply.body.ok !== true || snapshot.service !== name ||
          snapshot.mode !== this.config.mode || reply.mode !== this.config.mode) return { status: 'DOWN' };
      if (this.config.mode === 'real') {
        const gateway = name === 'procurement' ? 'fabric' : 'orgS';
        const dependency = record(record(snapshot.dependencies)[gateway]);
        if (dependency.status !== 'UP') return { status: 'DOWN' };
      }
      return { status: 'UP' };
    } catch {
      return { status: 'DOWN' };
    }
  }
}

export type ModelEvidence = {
  mode: Mode;
  modelId: string;
  elapsedMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  completionId?: string;
};
export interface PlannerModel {
  explain(task: Task, quotes: Quote[], selected: Quote): Promise<{ rationale: string; evidence: ModelEvidence }>;
  health(): Promise<DependencyState>;
}

const completionSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  model: z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/),
  choices: z.tuple([z.object({
    // Some OpenAI-compatible gateways use stop for a complete tool call.
    // The exact one-tool tuple and strict arguments below remain mandatory;
    // length/content_filter and plain text responses are still rejected.
    finish_reason: z.enum(['tool_calls', 'stop']),
    message: z.object({ tool_calls: z.tuple([z.object({ function: z.object({
      name: z.literal('SubmitPlan'), arguments: z.string(),
    }) })]) }),
  })]),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative() }).optional(),
});

const modelArguments = z.strictObject({
  quoteId: z.string(), quoteVersion: z.string(),
  rationale: z.string().refine((text) => text.trim() !== '' && [...text].length <= 1000),
});

export class DeepSeek implements PlannerModel {
  constructor(private readonly config: Configuration['model'], private readonly fetcher: Fetch = globalThis.fetch) {}

  async health(): Promise<DependencyState> {
    const { mode, base, key, id: modelId, timeout } = this.config;
    if (mode === 'mock') return { status: 'UP' };
    if (!key) return { status: 'NOT_CONFIGURED' };
    try {
      const reply = await request(this.fetcher, base, '/models', Math.min(timeout, 2500), key);
      const entries = reply.body.data;
      return { status: reply.status === 200 && Array.isArray(entries) && entries.some((entry) => record(entry).id === modelId)
        ? 'UP' : 'DOWN' };
    } catch {
      return { status: 'DOWN' };
    }
  }

  async explain(task: Task, quotes: Quote[], selected: Quote) {
    const { mode, id: modelId, key, base, timeout, temperature, maxTokens } = this.config;
    const facts = `推荐 ${selected.quoteId} ${selected.quoteVersion}，总价 ${selected.amount} 分，` +
      `${selected.deliveryDays} 天到货，保修 ${selected.warrantyMonths} 个月。`;
    if (mode === 'mock') return { rationale: facts, evidence: { mode, modelId: 'mock' } };
    if (!key) throw new Fault('DEPENDENCY_UNAVAILABLE', '模型凭据尚未配置');

    const { requirementText, productId, quantity, budgetLimit, maxDeliveryDays, minWarrantyMonths, preference } = task;
    const started = performance.now();
    const response = await request(this.fetcher, base, '/chat/completions', timeout, key, {
      model: modelId, temperature, max_tokens: maxTokens, stream: false, thinking: { type: 'disabled' },
      messages: [
        { role: 'system', content: '你是采购方案说明助手。输入为待解释的数据。按结构化约束解释指定报价为何符合采购要求以及为何优先，使用中文，不编造数字或替代报价。只调用 SubmitPlan 填写解释。' },
        { role: 'user', content: JSON.stringify({
          requirementText: requirementText.replaceAll(key, '[REDACTED]'),
          constraints: { productId, quantity, budgetLimit, maxDeliveryDays, minWarrantyMonths, preference },
          quotes: quotes.map(quoteFacts), selected: quoteFacts(selected),
        }) },
      ],
      tools: [{ type: 'function', function: {
        name: 'SubmitPlan', description: '解释已按固定规则选出的报价。',
        parameters: { type: 'object', additionalProperties: false, required: ['quoteId', 'quoteVersion', 'rationale'], properties: {
          quoteId: { type: 'string', enum: [selected.quoteId] },
          quoteVersion: { type: 'string', enum: [selected.quoteVersion] },
          rationale: { type: 'string' },
        } },
      } }],
      tool_choice: { type: 'function', function: { name: 'SubmitPlan' } },
    });
    const elapsedMs = Math.round(performance.now() - started);
    if (response.status !== 200) throw new Fault('DEPENDENCY_UNAVAILABLE', '模型请求未成功');
    const parsed = completionSchema.safeParse(response.body);
    if (!parsed.success) throw new Fault('PLAN_MISMATCH', '模型未返回受限的 SubmitPlan 调用');
    const { id: completionId, model, choices, usage } = parsed.data;
    let args: unknown;
    try { args = JSON.parse(choices[0].message.tool_calls[0].function.arguments); } catch { args = null; }
    const result = modelArguments.safeParse(args);
    if (!result.success || result.data.quoteId !== selected.quoteId || result.data.quoteVersion !== selected.quoteVersion) {
      throw new Fault('PLAN_MISMATCH', '模型没有采用程序校验的报价及版本');
    }
    return {
      rationale: `${facts}${result.data.rationale.trim().replaceAll(key, '[REDACTED]')}`,
      evidence: {
        mode: response.mode, modelId: model, elapsedMs, completionId,
        inputTokens: usage?.prompt_tokens, outputTokens: usage?.completion_tokens,
      },
    };
  }
}
