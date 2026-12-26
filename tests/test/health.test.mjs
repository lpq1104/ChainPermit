import test from 'node:test';
import assert from 'node:assert/strict';
import { healthProblems } from '../lib/health.mjs';

test('real health rejects a mode mismatch and unhealthy or absent dependencies', () => {
  const reply = {status:200,json:{data:{service:'agent',mode:'real',dependencies:{model:{status:'UP'}}}}};
  assert.deepEqual(healthProblems(reply,'real','agent'),[]);
  assert.ok(healthProblems(reply,'mock','agent').length);
  assert.ok(healthProblems({...reply,status:503},'real','agent').length);
  assert.ok(healthProblems({status:200,json:{data:{service:'agent',mode:'real'}}},'real','agent').length);
  reply.json.data.dependencies.model.status='DOWN';
  assert.deepEqual(healthProblems(reply,'real','agent'),['model=DOWN']);
});
