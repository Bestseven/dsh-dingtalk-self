import test from 'node:test';
import assert from 'node:assert/strict';

import {
  advanceHealth,
  cycleFailed,
  emptyHealth,
  inBackoff,
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  FAILURE_THRESHOLD
} from '../lib/core/health.js';

const summary = (contacts, errors) => ({
  contacts,
  errors: Array.from({ length: errors }, (_, i) => ({ contact: `c${i}`, stage: 'fetch', error: 'boom' }))
});

test('单点抖动不算故障：44 个会话挂 2 个不报警', () => {
  assert.equal(cycleFailed(summary(44, 2)), false);
  assert.equal(cycleFailed(summary(44, 0)), false);
  assert.equal(cycleFailed(summary(0, 0)), false);
});

test('过半失败即视为整体不可用', () => {
  assert.equal(cycleFailed(summary(44, 22)), true);
  assert.equal(cycleFailed(summary(44, 44)), true);
  assert.equal(cycleFailed(summary(2, 1)), true);
});

test('连续失败到阈值才告警，且只报一次', () => {
  let health = emptyHealth();
  let alerts = 0;

  for (let i = 1; i <= FAILURE_THRESHOLD; i += 1) {
    const out = advanceHealth(health, { failed: true, now: 1000 * i });
    health = out.health;
    if (out.alert === 'outage') alerts += 1;
  }
  assert.equal(alerts, 1, '阈值那一轮报一次');
  assert.equal(health.consecutiveFailures, FAILURE_THRESHOLD);
  assert.equal(health.outageNotified, true);

  // 继续失败：不再重复报警
  for (let i = 0; i < 10; i += 1) {
    const out = advanceHealth(health, { failed: true, now: 10_000 + i * 1000 });
    health = out.health;
    assert.equal(out.alert, null);
  }
  assert.equal(health.consecutiveFailures, FAILURE_THRESHOLD + 10);
});

test('退避按指数增长并封顶 10 分钟', () => {
  let health = emptyHealth();
  const backoffs = [];
  for (let i = 1; i <= 12; i += 1) {
    const now = 100_000 * i;
    const out = advanceHealth(health, { failed: true, now });
    health = out.health;
    if (health.backoffUntil > 0) backoffs.push(health.backoffUntil - now);
  }
  assert.equal(backoffs[0], BACKOFF_BASE_MS);
  assert.equal(backoffs[1], BACKOFF_BASE_MS * 2);
  assert.equal(backoffs[2], BACKOFF_BASE_MS * 4);
  assert.ok(backoffs.every((ms) => ms <= BACKOFF_MAX_MS), '退避不得超过上限');
  assert.equal(Math.max(...backoffs), BACKOFF_MAX_MS);
});

test('恢复时补一条消息并把计数清零', () => {
  let health = emptyHealth();
  for (let i = 0; i < FAILURE_THRESHOLD; i += 1) {
    health = advanceHealth(health, { failed: true, now: 1000 }).health;
  }
  const recovered = advanceHealth(health, { failed: false, now: 9000 });
  assert.equal(recovered.alert, 'recovered');
  assert.equal(recovered.health.consecutiveFailures, 0);
  assert.equal(recovered.health.outageNotified, false);
  assert.equal(recovered.health.backoffUntil, 0);
  assert.equal(recovered.health.lastSuccessAt, 9000);

  // 恢复后再正常跑一轮：不该再报
  const again = advanceHealth(recovered.health, { failed: false, now: 9500 });
  assert.equal(again.alert, null);
});

test('从没故障过就不会报"恢复"', () => {
  const out = advanceHealth(emptyHealth(), { failed: false, now: 1 });
  assert.equal(out.alert, null);
});

test('退避期判定', () => {
  assert.equal(inBackoff({ backoffUntil: 0 }, 1000), false);
  assert.equal(inBackoff({ backoffUntil: 5000 }, 1000), true);
  assert.equal(inBackoff({ backoffUntil: 5000 }, 5000), false);
  assert.equal(inBackoff(undefined, 1000), false);
});

test('旧状态没有 health 字段也不炸', () => {
  const out = advanceHealth(undefined, { failed: true, now: 1 });
  assert.equal(out.health.consecutiveFailures, 1);
  assert.equal(out.alert, null);
});
