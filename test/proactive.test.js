/**
 * 主动发送核心：名单/通讯录解析、字数上限、护栏只在 tool 路径生效、审计与统计。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROACTIVE_DEFAULT_DEDUPE_SECONDS,
  PROACTIVE_DEFAULT_MAX_CHARS,
  PROACTIVE_DEFAULT_MAX_PER_HOUR,
  PROACTIVE_HARD_MAX_CHARS,
  PROACTIVE_HARD_MAX_PER_HOUR,
  findConfigTarget,
  guardLevelFor,
  isInRoster,
  noteSend,
  proactiveLimits,
  resolveByName,
  sendBudget,
  sendKey,
  sendProactive,
  targetFromRef
} from '../lib/core/proactive.js';
import { createStore } from '../lib/core/state.js';
import { withDefaults } from '../lib/settings.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dshdt-proactive-'));
}

function fakeDws({ candidates = [], sendOk = true, sendError = 'dws 调用失败', records = [] } = {}) {
  return {
    async resolveContact(query) {
      records.push(['resolveContact', query]);
      return { ok: true, candidates };
    },
    async sendMessage(contact, text, options) {
      records.push(['sendMessage', contact, text, options]);
      if (!sendOk) return { ok: false, error: { message: sendError } };
      return { ok: true, json: { success: true, openTaskId: 'task-1' } };
    }
  };
}

const CONFIG = withDefaults({
  contacts: [
    { name: '张三', openDingTalkId: 'odt_zhangsan', workspaceId: 'ws1' },
    { name: '李四', userId: 'u_lisi', workspaceId: 'ws1' }
  ],
  groups: [{ name: '机票值班群', chatId: 'cid_group_1', workspaceId: 'ws1' }]
});

test('proactiveLimits：缺字段兜底、关闭、硬上限、新增的名单/频控/防重', () => {
  assert.deepEqual(proactiveLimits({}), {
    enabled: true,
    maxChars: PROACTIVE_DEFAULT_MAX_CHARS,
    aiTag: false,
    guard: true,
    allowOutsideRoster: false,
    maxPerHour: PROACTIVE_DEFAULT_MAX_PER_HOUR,
    dedupeSeconds: PROACTIVE_DEFAULT_DEDUPE_SECONDS
  });
  assert.equal(proactiveLimits({ proactive: { enabled: false } }).enabled, false);
  assert.equal(proactiveLimits({ proactive: { maxChars: 99999 } }).maxChars, PROACTIVE_HARD_MAX_CHARS);
  assert.equal(proactiveLimits({ proactive: { maxChars: 0 } }).maxChars, PROACTIVE_DEFAULT_MAX_CHARS);
  assert.equal(proactiveLimits({ proactive: { guard: false } }).guard, false);
  assert.equal(proactiveLimits({ proactive: { maxPerHour: 9999 } }).maxPerHour, PROACTIVE_HARD_MAX_PER_HOUR);
  assert.equal(proactiveLimits({ proactive: { maxPerHour: 0 } }).maxPerHour, PROACTIVE_DEFAULT_MAX_PER_HOUR);
  assert.equal(proactiveLimits({ proactive: { dedupeSeconds: 0 } }).dedupeSeconds, 0);
  assert.equal(proactiveLimits({ proactive: { allowOutsideRoster: true } }).allowOutsideRoster, true);
});

test('targetFromRef：单聊 / 群 / 缺 ID', () => {
  const direct = targetFromRef({ kind: 'direct', name: '张三', openDingTalkId: 'odt_1' });
  assert.equal(direct.ok, true);
  assert.equal(direct.kind, 'direct');
  assert.equal(direct.target.openDingTalkId, 'odt_1');
  assert.equal(direct.label, '张三');

  const group = targetFromRef({ chatId: 'cid_1', name: '值班群' });
  assert.equal(group.kind, 'group');
  assert.equal(group.label, '群「值班群」');
  assert.equal(group.target.chatId, 'cid_1');

  const missing = targetFromRef({ name: '没有 ID' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /缺少收件人/);
});

test('findConfigTarget：私聊优先，群支持「群「x」」写法', () => {
  assert.equal(findConfigTarget(CONFIG, '张三').target.openDingTalkId, 'odt_zhangsan');
  assert.equal(findConfigTarget(CONFIG, '李四').target.userId, 'u_lisi');
  const group = findConfigTarget(CONFIG, '群「机票值班群」');
  assert.equal(group.kind, 'group');
  assert.equal(group.target.chatId, 'cid_group_1');
  assert.equal(findConfigTarget(CONFIG, '不存在'), null);
});

test('resolveByName：名单命中不搜通讯录；重名报候选；唯一命中直接用', async () => {
  const records = [];
  const dws = fakeDws({
    records,
    candidates: [
      { name: '王五', openDingTalkId: 'odt_wangwu', userId: 'u_wangwu' },
      { name: '王五', openDingTalkId: 'odt_wangwu2', userId: 'u_wangwu2' }
    ]
  });

  const fromList = await resolveByName({ config: CONFIG, dws, name: '张三' });
  assert.equal(fromList.ok, true);
  assert.equal(records.length, 0, '名单命中不应该再搜通讯录');

  const duplicated = await resolveByName({ config: CONFIG, dws, name: '王五' });
  assert.equal(duplicated.ok, false);
  assert.match(duplicated.error, /匹配到 2 个人/);
  assert.match(duplicated.error, /odt_wangwu/);
});

test('resolveByName：唯一命中 / 搜不到 / 搜索失败', async () => {
  const unique = await resolveByName({
    config: CONFIG,
    dws: fakeDws({ candidates: [{ name: '赵六', openDingTalkId: 'odt_zhaoliu', userId: 'u_zhaoliu' }] }),
    name: '赵六'
  });
  assert.equal(unique.ok, true);
  assert.equal(unique.target.openDingTalkId, 'odt_zhaoliu');

  const none = await resolveByName({ config: CONFIG, dws: fakeDws({ candidates: [] }), name: '查无此人' });
  assert.equal(none.ok, false);
  assert.match(none.error, /没找到/);

  const failed = await resolveByName({
    config: CONFIG,
    dws: { async resolveContact() { return { ok: false, error: { message: 'dws 超时' } }; } },
    name: '查无此人'
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /dws 超时/);
});

test('sendProactive：默认关闭开关 / 空正文 / 超字数都拒绝', async () => {
  const store = createStore(tempDir());
  const dws = fakeDws();

  const disabled = await sendProactive({
    config: withDefaults({ proactive: { enabled: false } }),
    dws,
    store,
    payload: { to: '张三', text: 'hi' }
  });
  assert.equal(disabled.ok, false);
  assert.match(disabled.error, /已关闭/);

  const empty = await sendProactive({ config: CONFIG, dws, store, payload: { to: '张三', text: '  ' } });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /正文不能为空/);

  const tooLong = await sendProactive({
    config: withDefaults({ proactive: { maxChars: 20 } }),
    dws,
    store,
    payload: { to: '张三', text: 'x'.repeat(21) }
  });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /20 字上限/);
});

test('sendProactive：页面路径原样发送，写 proactive 审计与统计', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });

  const result = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { kind: 'direct', name: '张三', openDingTalkId: 'odt_zhangsan' }, text: '周报我下午发你', via: 'page' }
  });
  assert.equal(result.ok, true);
  assert.equal(result.contact, '张三');
  assert.equal(result.kind, 'direct');

  const call = records.find((r) => r[0] === 'sendMessage');
  assert.equal(call[2], '周报我下午发你');
  assert.equal(call[3].aiTag, false);

  const state = store.load();
  assert.equal(state.stats.proactive, 1);
  const entry = state.audit.at(-1);
  assert.equal(entry.action, 'proactive');
  assert.equal(entry.via, 'page');
  assert.equal(entry.contact, '张三');
});

test('sendProactive：tool 路径过出站护栏（路径/代码块被清理），页面路径不清', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });

  await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_zhangsan' }, text: '看下 /Users/rick/project/a.js 这个文件', via: 'tool' }
  });
  const viaTool = records.find((r) => r[0] === 'sendMessage');
  assert.ok(!viaTool[2].includes('/Users/'), 'tool 路径应抹掉绝对路径');

  const pageRecords = [];
  const pageDws = fakeDws({ records: pageRecords });
  await sendProactive({
    config: CONFIG,
    dws: pageDws,
    store,
    payload: { target: { openDingTalkId: 'odt_zhangsan' }, text: '看下 /Users/rick/project/a.js 这个文件', via: 'page' }
  });
  const viaPage = pageRecords.find((r) => r[0] === 'sendMessage');
  assert.equal(viaPage[2], '看下 /Users/rick/project/a.js 这个文件', '页面手写正文不过护栏');
});

test('sendProactive：护栏可被 config.proactive.guard=false 关掉（off 档）', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });
  await sendProactive({
    config: withDefaults({ contacts: CONFIG.contacts, proactive: { guard: false } }),
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_zhangsan' }, text: '/Users/rick/x', via: 'tool' }
  });
  const call = records.find((r) => r[0] === 'sendMessage');
  assert.equal(call[2], '/Users/rick/x');
  assert.equal(store.load().audit.at(-1).guard.level, 'off');
});

test('sendProactive：发送失败记 error 审计 + proactiveErrors', async () => {
  const store = createStore(tempDir());
  const dws = fakeDws({ sendOk: false, sendError: 'dws 未登录' });
  const result = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_zhangsan' }, text: 'hi' }
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /未登录/);

  const state = store.load();
  assert.equal(state.stats.proactiveErrors, 1);
  assert.equal(state.stats.proactive, 0);
  assert.equal(state.audit.at(-1).action, 'error');
  assert.equal(state.audit.at(-1).stage, 'proactive');
});

test('sendProactive：群目标按 chatId 发送', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });
  const result = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { to: '机票值班群', text: '今晚值班是张三' }
  });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'group');
  assert.equal(result.contact, '群「机票值班群」');
  const call = records.find((r) => r[0] === 'sendMessage');
  assert.equal(call[1].chatId, 'cid_group_1');
});

// ─── P1 硬约束：急停 / 名单边界 / 频控 / 防重 / 护栏分档 ───────────────────────

test('sendProactive：急停（paused）连主动发送一起停', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });
  store.setPaused(true);

  const blocked = await sendProactive({ config: CONFIG, dws, store, payload: { to: '张三', text: 'hi' } });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /已急停/);
  assert.equal(records.filter((r) => r[0] === 'sendMessage').length, 0, '急停时不应发出任何消息');

  store.setPaused(false);
  const ok = await sendProactive({ config: CONFIG, dws, store, payload: { to: '张三', text: 'hi' } });
  assert.equal(ok.ok, true, '恢复后应能发');
});

test('sendProactive：单聊收件人必须在代答名单里（默认），群按 chatId 放行', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records, candidates: [{ name: '王五', openDingTalkId: 'odt_wangwu' }] });

  // 名单外用 ID 直接指定 → 拦截并写 blocked 审计
  const byId = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_wangwu' }, text: 'hi' }
  });
  assert.equal(byId.ok, false);
  assert.match(byId.error, /不在代答名单里/);
  const state = store.load();
  assert.equal(state.stats.proactiveBlocked, 1);
  assert.equal(state.audit.at(-1).action, 'blocked');
  assert.equal(state.audit.at(-1).via, 'roster');

  // 名单外用姓名指定 → 直接拒绝，不去搜通讯录
  const before = records.filter((r) => r[0] === 'resolveContact').length;
  const byName = await sendProactive({ config: CONFIG, dws, store, payload: { to: '王五', text: 'hi' } });
  assert.equal(byName.ok, false);
  assert.match(byName.error, /不在代答名单里/);
  assert.equal(records.filter((r) => r[0] === 'resolveContact').length, before, '名单外不应再搜通讯录');

  // 打开 allowOutsideRoster 后放行
  const loose = await sendProactive({
    config: withDefaults({ contacts: CONFIG.contacts, proactive: { allowOutsideRoster: true } }),
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_wangwu' }, text: 'hi' }
  });
  assert.equal(loose.ok, true);

  // 群不在 groups 名单里也允许（群用显式 chatId）
  const group = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { chatId: 'cid_adhoc', name: '工单群' }, text: '结论如下' }
  });
  assert.equal(group.ok, true);
  assert.equal(group.kind, 'group');
});

test('isInRoster / guardLevelFor / sendKey', () => {
  assert.equal(isInRoster(CONFIG, { openDingTalkId: 'odt_zhangsan' }), true);
  assert.equal(isInRoster(CONFIG, { userId: 'u_lisi' }), true);
  assert.equal(isInRoster(CONFIG, { name: '张三' }), true, '没有 ID 时按姓名匹配');
  assert.equal(isInRoster(CONFIG, { openDingTalkId: 'odt_other' }), false);
  assert.equal(isInRoster(CONFIG, { chatId: 'cid_group_1' }), false, '群不走名单判定');

  const on = proactiveLimits(CONFIG);
  assert.equal(guardLevelFor('tool', on, CONFIG), 'strict');
  assert.equal(guardLevelFor('page', on, CONFIG), 'mark');
  assert.equal(guardLevelFor('pulse', on, CONFIG), 'mark');
  assert.equal(guardLevelFor('tool', { ...on, guard: false }, CONFIG), 'off');
  assert.equal(guardLevelFor('tool', on, { guard: { enabled: false } }), 'off');

  const a = sendKey({ openDingTalkId: 'odt_1' }, 'hi');
  assert.equal(a, sendKey({ openDingTalkId: 'odt_1' }, 'hi'));
  assert.notEqual(a, sendKey({ openDingTalkId: 'odt_1' }, 'hi2'));
  assert.notEqual(a, sendKey({ openDingTalkId: 'odt_2' }, 'hi'));
  assert.equal(sendKey({ openDingTalkId: 'odt_1' }, 'hi', 'idem-1'), 'idem:idem-1');
});

test('sendProactive：频控上限（maxPerHour）', async () => {
  const store = createStore(tempDir());
  const dws = fakeDws();
  const config = withDefaults({ contacts: CONFIG.contacts, proactive: { maxPerHour: 1 } });

  const first = await sendProactive({ config, dws, store, payload: { to: '张三', text: '第一条' } });
  assert.equal(first.ok, true);

  const second = await sendProactive({ config, dws, store, payload: { to: '张三', text: '第二条' } });
  assert.equal(second.ok, false);
  assert.match(second.error, /频控上限/);
});

test('sendProactive：防重复窗口（同收件人 + 同正文）', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });

  const first = await sendProactive({ config: CONFIG, dws, store, payload: { to: '张三', text: '下午三点开会' } });
  assert.equal(first.ok, true);

  const dup = await sendProactive({ config: CONFIG, dws, store, payload: { to: '张三', text: '下午三点开会' } });
  assert.equal(dup.ok, false);
  assert.match(dup.error, /疑似重复/);
  assert.equal(store.load().stats.proactiveBlocked, 1);

  const different = await sendProactive({ config: CONFIG, dws, store, payload: { to: '张三', text: '下午四点开会' } });
  assert.equal(different.ok, true);

  // dedupeSeconds=0 → 关闭防重
  const off = withDefaults({ contacts: CONFIG.contacts, proactive: { dedupeSeconds: 0 } });
  const again1 = await sendProactive({ config: off, dws, store, payload: { to: '李四', text: '同一句' } });
  const again2 = await sendProactive({ config: off, dws, store, payload: { to: '李四', text: '同一句' } });
  assert.equal(again1.ok, true);
  assert.equal(again2.ok, true);
});

test('sendProactive：显式 idempotencyKey 会转给 dws，并按 key 防重', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });

  const payload = {
    to: '张三',
    text: '带幂等键的消息',
    idempotencyKey: 'job-20261208-1'
  };
  const first = await sendProactive({ config: CONFIG, dws, store, payload });
  assert.equal(first.ok, true);
  const call = records.find((r) => r[0] === 'sendMessage');
  assert.equal(call[3].idempotencyKey, 'job-20261208-1');

  const retry = await sendProactive({ config: CONFIG, dws, store, payload: { ...payload, text: '换了个正文但同一个 key' } });
  assert.equal(retry.ok, false);
  assert.match(retry.error, /疑似重复/);
});

test('sendProactive：mark 档不改写只回报命中项，strict 档改写并记 hits', async () => {
  const store = createStore(tempDir());
  const records = [];
  const dws = fakeDws({ records });
  const text = '看下 http://127.0.0.1:8080/x 和 /Users/rick/a.js';

  const tool = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_zhangsan' }, text, via: 'tool' }
  });
  assert.equal(tool.ok, true);
  assert.equal(tool.guard.level, 'strict');
  assert.deepEqual(tool.guard.hits.sort(), ['internal-url', 'path']);
  const toolCall = records.filter((r) => r[0] === 'sendMessage').at(-1);
  assert.ok(!toolCall[2].includes('/Users/'), 'strict 档应改写绝对路径');
  assert.ok(!toolCall[2].includes('127.0.0.1'), 'strict 档应改写内网地址');

  const pageText = '看下 /Users/rick/a.js 这个文件';
  const page = await sendProactive({
    config: CONFIG,
    dws,
    store,
    payload: { target: { openDingTalkId: 'odt_zhangsan' }, text: pageText, via: 'pulse' }
  });
  assert.equal(page.ok, true);
  assert.equal(page.guard.level, 'mark');
  assert.deepEqual(page.guard.hits, ['path']);
  const pageCall = records.filter((r) => r[0] === 'sendMessage').at(-1);
  assert.equal(pageCall[2], pageText, 'mark 档一个字符都不改');

  const audit = store.load().audit.at(-1);
  assert.equal(audit.via, 'pulse');
  assert.equal(audit.guard.level, 'mark');
  assert.deepEqual(audit.guard.hits, ['path']);
});

// ─── 频控/发送历史：供 Pulse 聊天收件箱复用 ───────────────────────────────────

test('sendBudget / noteSend：频控按最近一小时的成功发送计数', () => {
  const store = createStore(tempDir());
  const config = withDefaults({ proactive: { maxPerHour: 2 } });

  assert.equal(sendBudget(store, config).ok, true);

  const state = store.load();
  const now = Date.now();
  noteSend(state, { ts: now - 1000, key: 'k:1', contact: '张三', via: 'page' });
  store.save(state);
  assert.equal(sendBudget(store, config).ok, true, '1 条还没到上限');

  const state2 = store.load();
  noteSend(state2, { ts: now - 500, key: 'k:2', contact: '李四', via: 'tool' });
  store.save(state2);
  const full = sendBudget(store, config);
  assert.equal(full.ok, false);
  assert.match(full.error, /频控上限（2 条\/小时）/);

  // 一小时后旧记录自然出窗（记录仍在盘上，只是不计入窗口）
  const after = sendBudget(store, config, now + 3600 * 1000 + 1000);
  assert.equal(after.ok, true, '超过一小时的发送不再计数');
});
