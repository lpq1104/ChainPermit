import { z } from 'zod';

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const version = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const txId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const positiveInt = z.number().int().positive();
const nonnegativeInt = z.number().int().nonnegative();

export const runRequest = z.strictObject({ runId: id, taskId: id });
export const taskSchema = z.object({
  schemaVersion: z.literal(1),
  taskId: id,
  grantId: id,
  productId: id,
  requirementText: z.string().refine((text) => text.trim() !== '' && [...text].length <= 4000),
  quantity: positiveInt,
  budgetLimit: positiveInt,
  maxDeliveryDays: nonnegativeInt,
  minWarrantyMonths: nonnegativeInt,
  preference: z.enum(['FASTEST_DELIVERY','AI_REVIEW']),
  specification:z.string().max(800).optional(), priorities:z.string().max(800).optional(),
  createdAt: z.iso.datetime(),
});
const quoteFields = {
  quoteId: id,
  quoteVersion: version,
  supplierId: id,
  productId: id,
  quantity: positiveInt,
  unitPrice: positiveInt,
  amount: positiveInt,
  deliveryDays: nonnegativeInt,
  warrantyMonths: nonnegativeInt,
};
export const quoteSchema = z.object({
  ...quoteFields,
  description: z.string().refine((text) => [...text].length <= 4000),
}).refine(({ quantity, unitPrice, amount }) =>
  Number.isSafeInteger(quantity * unitPrice) && amount === quantity * unitPrice);
export const productsSchema = z.object({ items: z.array(z.object({ productId: id })) });
export const quotesSchema = z.object({ items: z.array(quoteSchema).max(20) });
export const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1), taskId: id, grantId: id, ...quoteFields,
}).refine(({ quantity, unitPrice, amount }) => quantity * unitPrice === amount);
export const planSchema = z.object({
  planId: id,
  planSnapshot: snapshotSchema,
  planHash: digest,
  status: z.enum(['PendingApproval', 'Approved']),
  approvalId: id.optional(),
  permitId: id.optional(),
  operationId: id.optional(),
});
export const permitSchema = z.object({
  permitId: id,
  approvalId: id,
  grantId: id,
  supplierId: id,
  action: z.literal('CREATE_ORDER'),
  planHash: digest,
  amount: positiveInt,
  status: z.enum(['Active', 'Consumed', 'Revoked']),
});
export const executionSchema = z.object({
  execution: z.object({
    executionId: id, orderId: id, requestId: id, permitId: id, approvalId: id, grantId: id,
    planHash: digest, payloadHash: digest, consumeTxId: txId,
  }),
  order: z.object({
    orderId: id, executionId: id, permitId: id, supplierId: id, planHash: digest,
    planSnapshot: snapshotSchema, amount: positiveInt, status: z.enum(['PendingSupplier', 'Confirmed']),
  }),
});
export const operationSchema = z.object({
  operationId: id,
  requestId: id.optional(),
  status: z.enum(['PENDING', 'VALID', 'INVALID', 'UNKNOWN']),
  txId: txId.optional(),
  validationCode: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
});
export const transactionSchema = z.object({
  status: z.enum(['VALID', 'INVALID', 'UNKNOWN']),
  txId: txId.optional(),
  validationCode: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
});

const errors = {
  INVALID_ARGUMENT: [400, '请求字段、路径或请求体不符合契约', false],
  UNAUTHENTICATED: [401, '会话缺失或无效', false],
  FORBIDDEN: [403, '该会话没有操作权限', false],
  IDENTITY_MISMATCH: [403, '签名身份与授权不匹配', false],
  NOT_FOUND: [404, '未找到当前会话可访问的记录', false],
  GRANT_REVOKED: [409, '授权已撤销', false],
  PERMIT_REVOKED: [409, '执行凭证已撤销', false],
  PERMIT_CONSUMED: [409, '执行凭证已消费', false],
  PLAN_MISMATCH: [409, '方案、凭证或执行结果与任务不一致', false],
  BUDGET_EXCEEDED: [409, '预算不足', false],
  IDEMPOTENCY_CONFLICT: [409, '同一个编号已绑定不同输入', false],
  INVALID_STATE: [409, '该任务已有活动运行或当前状态不允许操作', false],
  COMMIT_INVALID: [409, '交易提交已确认无效', false],
  COMMIT_TIMEOUT: [202, '交易提交结果待查', true],
  PAYLOAD_TOO_LARGE: [413, 'JSON 请求体超过 1 MiB', false],
  DEPENDENCY_UNAVAILABLE: [503, '依赖服务暂不可用', true],
  INTERNAL_ERROR: [500, '服务内部错误', false],
} as const;

export type Code = keyof typeof errors;
export const isCode = (value: unknown): value is Code => typeof value === 'string' && Object.hasOwn(errors, value);

export class Fault extends Error {
  readonly status: number;
  readonly detail: { code: Code; message: string; retryable: boolean };

  constructor(code: Code, message?: string) {
    const [status, defaultMessage, retryable] = errors[code];
    super(message ?? defaultMessage);
    this.status = status;
    this.detail = { code, message: this.message, retryable };
  }
}

export function upstreamData<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Fault('DEPENDENCY_UNAVAILABLE', '依赖响应不符合接口契约');
  return parsed.data;
}

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

export type Mode = 'mock' | 'real';
export type Task = z.infer<typeof taskSchema>;
export type Quote = z.infer<typeof quoteSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
export type PlanInput = {
  planId: string;
  planSnapshot: Snapshot;
  planHash: string;
  rationale: string;
  quoteRefs: { quoteId: string; quoteVersion: string }[];
};
export type Consumption = {
  requestId: string;
  permitId: string;
  planSnapshot: Snapshot;
  planHash: string;
  supplierId: string;
  amount: number;
  action: 'CREATE_ORDER';
};
export type RunStatus = 'Running' | 'WaitingApproval' | 'Completed' | 'NoSolution' | 'Failed';
export type Run = z.infer<typeof runRequest> & {
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  traceRefs: string[];
  planId?: string;
  approvalId?: string;
  permitId?: string;
  requestId?: string;
  executionId?: string;
  operationId?: string;
  reason?: string;
  unmetConstraints?: string[];
  error?: Fault['detail'];
};
export type TraceEntry = {
  tool: string;
  startedAt: string;
  finishedAt: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  businessIds: Record<string, string>;
  txId?: string;
};
export type Trace = TraceEntry & { sequence: number };
export type DependencyState = { status: 'UP' | 'DOWN' | 'NOT_CONFIGURED' };
