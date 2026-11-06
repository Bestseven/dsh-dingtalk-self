/**
 * 断档补抓：订阅模式下没有定时轮询，启动或重连后必须从「上次成功抓取」继续。
 * 这里只测测窗口计算，不碰 dws。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { emptyState } from '../lib/core/state.js';
import { runCycle } from '../lib/core/pipeline.js';

const BASE = Date.UTC(2026, 9, 28, 7, 0, 0); // 2026-10-28T07:00:00Z
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function contact() {
  return { name: '张三', openDingTalkId: 'OD1', userId: '', workspaceId: 'ws1', autoReply: false, sessionId: '' };
}

function config(overrides = {}) {
  return {
    enabled: true,
    mode: 'draft',
    selfUserId: 'ME',
    initialLookbackSeconds: 900,
    overlapSeconds: 120,
    mergeWindowSeconds: 0,
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
    contacts: [contact()],
    limits: { maxRepliesPerHour: 10, minSecondsBetweenReplies: 0, maxReplyChars: 300, maxFetchPerPoll: 50 },
    guard: { enabled: true, stripCodeBlocks: true, redactPaths: true, redactInternalUrls: true, blockedWords: [] },
    agent: { kind: 'headless', profile: 'headless', timeoutSeconds: 120, persona: '简洁' },
    ...overrides
  };
}

async function run({ state, fetchOk = true, cfg = config() } = {}) {
  const sinceMs = [];
  const store = {
    isPaused: () => false,
    load: () => state,
    save: () => {},
    audit: (s, e) => s.audit.push({ ts: new Date().toISOString(), ...e })
  };
  const adapters = {
    async listMessages(target, since) {
      sinceMs.push(since);
      if (!fetchOk) return { ok: false, error: { message: '模拟抓取失败' } };
      return { ok: true, messages: [] };
    },
    async generate() { return { ok: true, reply: 'SKIP' }; },
    async send() { return { ok: true }; }
  };
  await runCycle({ config: cfg, state, store, adapters, now: BASE });
  return sinceMs[0];
}

test('首次启用：没有游标也没有抓取记录，按 initialLookback 回看 15 分钟', async () => {
  const state = emptyState();
  const since = await run({ state });
  assert.equal(since, BASE - 900_000);
});

test('无游标但有 lastFetchAt：从上次成功后继续（多回看 overlap）', async () => {
  const state = emptyState();
  state.lastFetchAt['张三-OD1'] = BASE - HOUR;
  const since = await run({ state });
  assert.equal(since, BASE - HOUR - 120_000);
});

test('断档很久：补抓窗口封顶 maxBackfillSeconds（默认 1 天）', async () => {
  const state = emptyState();
  state.lastFetchAt['张三-OD1'] = BASE - 3 * DAY;
  const since = await run({ state });
  assert.equal(since, BASE - DAY);
});

test('有游标时优先游标，且同样受补抓上限约束', async () => {
  const state = emptyState();
  state.cursors['张三-OD1'] = BASE - 30 * MIN;
  state.lastFetchAt['张三-OD1'] = BASE - 5 * DAY;
  const since = await run({ state });
  assert.equal(since, BASE - 30 * MIN - 120_000);

  const state2 = emptyState();
  state2.cursors['张三-OD1'] = BASE - 5 * DAY;
  const since2 = await run({ state: state2 });
  assert.equal(since2, BASE - DAY);
});

test('抓取成功才推进 lastFetchAt；失败保持原值等恢复后补', async () => {
  const okState = emptyState();
  okState.lastFetchAt['张三-OD1'] = BASE - HOUR;
  await run({ state: okState });
  assert.equal(okState.lastFetchAt['张三-OD1'], BASE);

  const failState = emptyState();
  failState.lastFetchAt['张三-OD1'] = BASE - HOUR;
  await run({ state: failState, fetchOk: false });
  assert.equal(failState.lastFetchAt['张三-OD1'], BASE - HOUR);
});
