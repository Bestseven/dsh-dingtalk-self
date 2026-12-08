/**
 * 状态写盘：审计与计数不能被「持有旧快照的写者」覆盖。
 * 背景：runner 的一轮抓取/生成会持有 state 快照几分钟，结束时整份写回；
 * 期间主动发送/人工确认追加的审计与计数曾经被这样吃掉（2026-11-09 实测）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStore } from '../lib/core/state.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dshdt-state-'));
}

test('旧快照写回时，磁盘上更新的审计与计数会被并回来', () => {
  const store = createStore(tempDir());

  // 1) 一轮开始的快照
  const stale = store.load();
  stale.cursors.k1 = 100;
  store.audit(stale, { contact: '张三', action: 'draft', reply: '草稿一', ts: '2026-11-09T01:00:00.000Z' });
  store.save(stale);

  // 2) 期间另一个写者（主动发送）追加审计 + 计数
  const fresh = store.load();
  store.audit(fresh, { contact: '李四', action: 'proactive', reply: '主动发的一条', via: 'page', ts: '2026-11-09T01:05:00.000Z' });
  fresh.stats.proactive = 1;
  fresh.stats.sent = 3;
  store.save(fresh);

  // 3) 旧快照结束，整份写回（模拟 runner 一轮结束）
  stale.cursors.k1 = 200;
  stale.lastCycle = { at: '2026-11-09T01:06:00.000Z' };
  store.save(stale);

  const after = store.load();
  const actions = after.audit.map((a) => a.action);
  assert.ok(actions.includes('proactive'), '主动发送的审计不能被覆盖');
  assert.ok(actions.includes('draft'), '本轮的审计仍要保留');
  assert.equal(after.audit.length, 2, '审计不重复、不丢失');
  assert.equal(after.stats.proactive, 1, '计数取较大值');
  assert.equal(after.stats.sent, 3, '计数取较大值');
  assert.equal(after.cursors.k1, 200, '其它字段仍以最后一次写入为准');
  assert.equal(after.lastCycle.at, '2026-11-09T01:06:00.000Z');
});

test('重复保存同一份 state 不会把审计条目变两份', () => {
  const store = createStore(tempDir());
  const state = store.load();
  store.audit(state, { contact: '张三', action: 'sent', reply: '好的', ts: '2026-11-09T02:00:00.000Z' });
  store.save(state);
  store.save(store.load());
  store.save(state);
  const after = store.load();
  const matched = after.audit.filter((a) => a.action === 'sent' && a.reply === '好的');
  assert.equal(matched.length, 1);
});

test('统计字段缺失时按磁盘值补齐', () => {
  const store = createStore(tempDir());
  const state = store.load();
  state.stats = { drafts: 1 };
  store.save(state);
  const disk = store.load();
  disk.stats = { drafts: 1, proactive: 2 };
  store.save(disk);
  const stale = store.load();
  stale.stats = { drafts: 2 };
  store.save(stale);
  const after = store.load();
  assert.equal(after.stats.proactive, 2);
  assert.equal(after.stats.drafts, 2);
});

test('旧快照写回时，磁盘上的 recentSends（频控/防重依据）也要并回来', () => {
  const store = createStore(tempDir());

  const stale = store.load();
  stale.recentSends = [{ ts: 1000, key: 'k:a', contact: '张三' }];
  store.save(stale);

  // 期间另一次主动发送写了新的发送历史
  const fresh = store.load();
  fresh.recentSends = [...(fresh.recentSends || []), { ts: 2000, key: 'k:b', contact: '李四' }];
  store.save(fresh);

  // 旧快照整份写回
  stale.cursors.k2 = 1;
  store.save(stale);

  const after = store.load();
  assert.deepEqual(after.recentSends.map((r) => r.key), ['k:a', 'k:b'], '两条发送历史都不能丢');
  assert.equal(after.cursors.k2, 1);
});
