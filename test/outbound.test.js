/**
 * 统一出站层：四条通道都必须留下台账，失败也有账。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { deliver, outboundEntry, pickMessageId, recentOutbound } from '../lib/core/outbound.js';
import { createStore, mergeOutbound } from '../lib/core/state.js';
import { sendProactive } from '../lib/core/proactive.js';
import { withDefaults } from '../lib/settings.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dshdt-outbound-'));
}

const CONFIG = withDefaults({ contacts: [{ name: '张三', openDingTalkId: 'odt_zhangsan', workspaceId: 'ws1' }] });

test('pickMessageId：多种回包层级都能挖到 ID', () => {
  assert.equal(pickMessageId({ openMessageId: 'om_1' }), 'om_1');
  assert.equal(pickMessageId({ data: { result: { messageId: 'm_2' } } }), 'm_2');
  assert.equal(pickMessageId({ receipt: { open_message_id: 'om_3' } }), 'om_3');
  assert.equal(pickMessageId({ success: true }), '');
  assert.equal(pickMessageId(null), '');
});

test('outboundEntry：字段归一、错误截断、成功才带 messageId', () => {
  const ok = outboundEntry({
    ts: '2026-12-08T09:00:00.000Z', intent: 'proactive', via: 'tool', contact: '张三',
    kind: 'direct', text: '你好', guard: { level: 'strict', hits: ['path'] }, ok: true, messageId: 'm_1'
  });
  assert.deepEqual(ok, {
    ts: '2026-12-08T09:00:00.000Z', intent: 'proactive', via: 'tool', contact: '张三',
    kind: 'direct', chars: 2, preview: '你好',
    guard: { level: 'strict', hits: ['path'] }, ok: true, messageId: 'm_1'
  });

  const bad = outboundEntry({ intent: 'weird', via: 'auto', contact: '群「x」', text: 'ab', ok: false, error: 'x'.repeat(400) });
  assert.equal(bad.intent, 'proactive', '未知 intent 归一到 proactive（只区分 reply/proactive）');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.length, 300);
  assert.equal(bad.preview, 'ab', '预览压成单行、截断到 80 字');
  assert.equal(outboundEntry({ text: `a\nb${'x'.repeat(200)}` }).preview.length, 80);
  assert.equal(bad.messageId, undefined);
});

test('deliver：成功写台账 + outbound 计数 + mutate 钩子', async () => {
  const store = createStore(tempDir());
  let mutated = null;

  const res = await deliver({
    store,
    intent: 'proactive',
    via: 'tool',
    contact: '张三',
    kind: 'direct',
    text: '下午三点开会',
    guard: { level: 'strict', hits: [] },
    send: async () => ({ ok: true, json: { success: true, openTaskId: 'task-9' } }),
    mutate: (state) => { mutated = state; state.recentSends = [{ ts: 1, key: 'k:1' }]; }
  });

  assert.equal(res.ok, true);
  assert.equal(res.entry.messageId, 'task-9');
  const state = store.load();
  assert.equal(state.stats.outbound, 1);
  assert.equal(state.stats.outboundErrors || 0, 0);
  assert.equal(state.outbound.length, 1);
  assert.deepEqual(state.outbound[0].guard, { level: 'strict', hits: [] });
  assert.ok(mutated, 'mutate 应被调用');
  assert.deepEqual(state.recentSends, [{ ts: 1, key: 'k:1' }], 'mutate 的写入要一起落盘');
});

test('deliver：失败写错误台账、不动 mutate；transport 抛异常也兜住', async () => {
  const store = createStore(tempDir());
  let mutated = false;

  const failed = await deliver({
    store, intent: 'reply', via: 'confirm', contact: '群「x」', kind: 'group', text: 'hi',
    send: async () => ({ ok: false, error: { message: 'dws 未登录' } }),
    mutate: () => { mutated = true; }
  });
  assert.equal(failed.ok, false);
  assert.match(failed.entry.error, /未登录/);
  assert.equal(mutated, false);

  const thrown = await deliver({
    store, intent: 'proactive', via: 'page', contact: '李四', text: 'hi',
    send: async () => { throw new Error('spawn dws ENOENT'); }
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.entry.error, /ENOENT/);

  const state = store.load();
  assert.equal(state.stats.outbound, 2);
  assert.equal(state.stats.outboundErrors, 2);
  assert.equal(state.outbound.length, 2);
  assert.ok(state.outbound.every((e) => e.ok === false));
});

test('recentOutbound：倒序、按 since 过滤、limit 收敛', () => {
  const state = {
    outbound: [
      { ts: '2026-12-01T00:00:00.000Z', intent: 'reply', contact: 'a', ok: true },
      { ts: '2026-12-08T00:00:00.000Z', intent: 'proactive', contact: 'b', ok: true },
      { ts: '2026-12-08T01:00:00.000Z', intent: 'proactive', contact: 'c', ok: false }
    ]
  };
  assert.deepEqual(recentOutbound(state).map((e) => e.contact), ['c', 'b', 'a']);
  assert.deepEqual(recentOutbound(state, { since: '2026-12-08T00:00:00.000Z' }).map((e) => e.contact), ['c', 'b']);
  assert.equal(recentOutbound(state, { limit: 1 }).length, 1);
  assert.equal(recentOutbound(state, { limit: 9999 }).length, 3, 'limit 超上限时按保留上限收敛而不是报错');
  assert.deepEqual(recentOutbound({}), []);
});

test('mergeOutbound：旧快照写盘也不会吃掉台账', () => {
  const merged = mergeOutbound(
    [{ ts: '2026-12-08T00:00:00.000Z', intent: 'reply', contact: 'a', ok: true }],
    [
      { ts: '2026-12-08T00:00:00.000Z', intent: 'reply', contact: 'a', ok: true },
      { ts: '2026-12-08T01:00:00.000Z', intent: 'proactive', contact: 'b', ok: false }
    ]
  );
  assert.equal(merged.length, 2, '同一 ts+intent+contact+结果只留一条');
  assert.deepEqual(merged.map((e) => e.contact), ['a', 'b'], '按时间升序');
});

test('sendProactive 也写统一台账（不是只写 audit）', async () => {
  const store = createStore(tempDir());
  const dws = {
    async resolveContact() { return { ok: true, candidates: [] }; },
    async sendMessage() { return { ok: true, json: { success: true, messageId: 'm_pro' } }; }
  };

  const res = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { to: '张三', text: '台账里要能看到这条', via: 'tool' }
  });
  assert.equal(res.ok, true);

  const ledger = recentOutbound(store.load());
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].intent, 'proactive');
  assert.equal(ledger[0].via, 'tool');
  assert.equal(ledger[0].contact, '张三');
  assert.equal(ledger[0].messageId, 'm_pro');
  assert.equal(ledger[0].ok, true);
});
