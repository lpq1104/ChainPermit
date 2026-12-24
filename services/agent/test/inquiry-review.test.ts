import assert from 'node:assert/strict';
import test from 'node:test';
import { configuration } from '../src/config.js';
import { Fault, type Quote, type Task } from '../src/contracts.js';
import { DeepSeek, Gateways, type Fetch } from '../src/dependencies.js';
import { inquiryAction } from '../src/inquiries.js';

const task: Task = {
  schemaVersion: 1, taskId: 'request_01', grantId: 'grant_01', productId: 'keyboard',
  quantity: 10, budgetLimit: 200000, maxDeliveryDays: 5, minWarrantyMonths: 12,
  preference: 'AI_REVIEW', requirementText: '采购十把键盘', createdAt: '2026-12-20T00:00:00Z',
};
const fast: Quote = {
  quoteId: 'fast', quoteVersion: 'v1', supplierId: 'supplier_01', productId: task.productId,
  quantity: 10, unitPrice: 20000, amount: 200000, deliveryDays: 2, warrantyMonths: 12, description: '可加急',
};
const cheap: Quote = {
  ...fast, quoteId: 'cheap', quoteVersion: 'v2', supplierId: 'supplier_02', unitPrice: 17000, amount: 170000,
  deliveryDays: 5, description: '标准配送',
};
const expensive: Quote = {
  ...fast, quoteId: 'over', supplierId: 'supplier_03', unitPrice: 20001, amount: 200010,
};

// Exercise the real request/response adapters with scripted replies only.
function harness(answer: object, items = [fast, cheap, expensive]) {
  const config = configuration({
    SERVICE_MODE: 'real', MODEL_MODE: 'real', PROCUREMENT_AGENT_TOKEN: 'fixture-buyer',
    SUPPLIER_AGENT_TOKEN: 'fixture-supplier', DEEPSEEK_API_KEY: 'fixture-key',
    DEEPSEEK_BASE_URL: 'https://model.example',
  });
  const suppliers = ['supplier_01', 'supplier_02', 'supplier_03'];
  const requests: { messages: { content: string }[]; tools: { function: { name: string } }[] }[] = [];
  const writes: unknown[] = [];
  const ok = (data: object) => Response.json({ ok: true, data });
  const fetcher: Fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/v1/grants/grant_01') {
      return ok({ taskId: task.taskId, grantId: task.grantId, status: 'Active', allowedSuppliers: suppliers });
    }
    if (pathname === '/api/v1/inquiries/request_01') {
      return ok({ inquiry: { taskId: task.taskId, productId: task.productId, quantity: task.quantity,
        revision: 7, suppliers, items, closed: false } });
    }
    if (pathname === '/chat/completions') {
      requests.push(JSON.parse(String(init?.body)));
      const tool = { function: { name: 'SubmitPlan', arguments: JSON.stringify(answer) } };
      return Response.json({ id: 'fixture', model: 'fixture-model',
        choices: [{ finish_reason: 'stop', message: { tool_calls: [tool] } }] });
    }
    if (pathname === '/api/v1/inquiries/request_01/review') {
      writes.push(JSON.parse(String(init?.body)));
      return ok({});
    }
    throw new Error('Unexpected request');
  };
  const gateways = new Gateways(config, fetcher);
  const model = new DeepSeek(config.model, fetcher);
  return { requests, writes, review: (priorities: string) =>
    inquiryAction(gateways, { ...task, priorities }, 'recommend', model) };
}

test('the same eligible bids reach review with each buyer preference and retain the inquiry revision', async () => {
  for (const [priority, bid] of [['开课急用，交期优先', fast], ['常规补货，低价优先', cheap]] as const) {
    const h = harness({ quoteId: bid.quoteId, quoteVersion: bid.quoteVersion, rationale: priority });
    await h.review(priority);
    assert.equal(h.requests.length, 1);
    const request = h.requests[0]!;
    const facts = JSON.parse(request.messages[1]!.content);
    assert.equal(facts.偏好, priority);
    assert.deepEqual(facts.合格报价, [fast, cheap]);
    assert.deepEqual(request.tools.map(t => t.function.name), ['SubmitPlan']);
    assert.deepEqual(h.writes, [{ revision: 7, quoteId: bid.quoteId, rationale: priority, modelId: 'fixture-model' }]);
  }
});

test('invalid choices and a valid version belonging to another bid cannot be saved', async () => {
  for (const change of [{ quoteId: 'missing' }, { quoteId: expensive.quoteId },
    { quoteVersion: cheap.quoteVersion }, { action: 'IssuePermit' }]) {
    const h = harness({ quoteId: fast.quoteId, quoteVersion: fast.quoteVersion, rationale: '加急', ...change });
    await assert.rejects(h.review('交期优先'), e => e instanceof Fault && e.detail.code === 'PLAN_MISMATCH');
    assert.equal(h.requests.length, 1);
    assert.equal(h.writes.length, 0);
  }
});

test('unauthorized suppliers or no eligible bids stop review before any model call', async () => {
  const outside = { ...fast, quoteId: 'outside', supplierId: 'uninvited' };
  const late = { ...fast, deliveryDays: 6 };
  const shortWarranty = { ...cheap, warrantyMonths: 11 };
  for (const [items, code] of [[[fast, outside], 'PLAN_MISMATCH'],
    [[late, shortWarranty, expensive], 'INVALID_STATE']] as const) {
    const h = harness({}, [...items]);
    await assert.rejects(h.review('交期优先'), e => e instanceof Fault && e.detail.code === code);
    assert.equal(h.requests.length, 0);
    assert.equal(h.writes.length, 0);
  }
});
