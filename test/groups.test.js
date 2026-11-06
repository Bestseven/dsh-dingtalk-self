import test from 'node:test';
import assert from 'node:assert/strict';

import { emptyState } from '../lib/core/state.js';
import { runCycle } from '../lib/core/pipeline.js';
import { contactKey } from '../lib/core/policy.js';
import { createDws, extractMentions, normalizeMessage } from '../lib/core/dws.js';

const BASE = Date.UTC(2026, 10, 3, 2, 0, 0);

const GROUP = {
  name: '群「项目组」',
  groupName: '项目组',
  chatId: 'CID_ABCDEF123456',
  workspaceId: 'ws1',
  autoReply: false
};

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    mode: 'confirm',
    selfUserId: 'ME',
    timeZone: 'Asia/Shanghai',
    overlapSeconds: 120,
    initialLookbackSeconds: 900,
    mergeWindowSeconds: 0,
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
    contacts: [GROUP],
    groups: [],
    limits: { maxRepliesPerHour: 10, minSecondsBetweenReplies: 0, maxReplyChars: 300, maxFetchPerPoll: 50 },
    guard: { enabled: true, stripCodeBlocks: true, redactPaths: true, redactInternalUrls: true, blockedWords: [] },
    agent: { kind: 'headless', profile: 'headless', timeoutSeconds: 120, persona: '简洁' },
    ...overrides
  };
}

function memStore() {
  const holder = { state: emptyState() };
  return {
    isPaused: () => false,
    setPaused: () => {},
    load: () => holder.state,
    save: (s) => { holder.state = s; },
    audit: (s, e) => s.audit.push({ ts: new Date().toISOString(), ...e }),
    peek: () => holder.state
  };
}

function harness({ messages, config = {}, sendOk = true } = {}) {
  const store = memStore();
  const calls = { send: [], list: 0 };
  const adapters = {
    async listMessages() { calls.list += 1; return { ok: true, messages }; },
    async generate() { return { ok: true, reply: '周三上线，我这边联调完就提测。' }; },
    async send(contact, text, key) {
      calls.send.push({ contact, text, key });
      return { ok: sendOk, error: { message: '模拟失败' } };
    }
  };
  const cfg = baseConfig(config);
  return { store, calls, cfg, run: () => runCycle({ config: cfg, state: store.load(), store, adapters, now: BASE }) };
}

test('extractMentions：会话分组的返回能摊平并带上群信息', () => {
  const json = {
    success: true,
    result: [
      {
        openConversationId: 'CID1',
        title: '项目组',
        messages: [
          { messageId: 'm1', text: '@我 这个接口什么时候上？', senderId: 'U1', senderName: '张三', createTime: 1762000000000 },
          { messageId: 'm2', text: '@我 顺便问下价格', senderId: 'U2', senderName: '李四', createTime: 1762000001000 }
        ]
      },
      { openConversationId: 'CID2', title: '另一个群', messages: [{ messageId: 'm3', text: '@我 在吗', senderId: 'U3' }] }
    ]
  };
  const list = extractMentions(json).map(normalizeMessage);
  assert.equal(list.length, 3);
  assert.equal(list[0].chatId, 'CID1');
  assert.equal(list[0].chatTitle, '项目组');
  assert.equal(list[0].senderName, '张三');
  assert.equal(list[2].chatId, 'CID2');
});

test('extractMentions：扁平 message 数组也能解析，且去重', () => {
  const json = {
    result: [
      { messageId: 'm1', text: '@我 一', senderId: 'U1', openConversationId: 'CID1' },
      { messageId: 'm1', text: '@我 一', senderId: 'U1', openConversationId: 'CID1' },
      { openMessageId: 'm2', content: '@我 二', senderId: 'U2', conversationId: 'CID1' }
    ]
  };
  const list = extractMentions(json);
  assert.equal(list.length, 2);
});

test('listMentions：带 --conversation-id 与 ISO 时间窗', async () => {
  const seen = [];
  const dws = createDws({
    runner: async (args) => {
      seen.push(args);
      return {
        ok: true,
        json: { result: [{ openConversationId: 'CID1', title: '群', messages: [{ messageId: 'm1', text: '@我 hi', senderId: 'U1' }] }] }
      };
    }
  });
  const res = await dws.listMentions(GROUP, { sinceMs: BASE - 60_000, now: BASE });
  assert.equal(res.ok, true);
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].chatId, 'CID1');
  const args = seen[0];
  assert.ok(args.includes('list-mentions'));
  assert.ok(args.includes('--conversation-id'));
  assert.ok(args.includes('CID_ABCDEF123456'));
  const start = args[args.indexOf('--start') + 1];
  assert.match(start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
});

test('sendMessage：群目标走 --conversation-id，私聊仍走 --open-dingtalk-id', async () => {
  const seen = [];
  const dws = createDws({ runner: async (args) => { seen.push(args); return { ok: true, json: { success: true } }; } });

  await dws.sendMessage(GROUP, '收到，我看下。', { idempotencyKey: 'k1' });
  const groupArgs = seen[0];
  assert.ok(groupArgs.includes('--conversation-id'));
  assert.equal(groupArgs[groupArgs.indexOf('--conversation-id') + 1], 'CID_ABCDEF123456');
  assert.ok(!groupArgs.includes('--open-dingtalk-id'));
  assert.ok(groupArgs.includes('--ai-tag=false'));

  await dws.sendMessage({ name: '张三', openDingTalkId: 'OD1' }, '在的');
  const dmArgs = seen[1];
  assert.ok(dmArgs.includes('--open-dingtalk-id'));
  assert.ok(!dmArgs.includes('--conversation-id'));
});

test('sendMessage：群里回谁就 @ 谁（正文带占位符）', async () => {
  const seen = [];
  const dws = createDws({ runner: async (args) => { seen.push(args); return { ok: true, json: { success: true } }; } });
  await dws.sendMessage({ ...GROUP, atOpenDingTalkId: 'OD_ASKER' }, '周三上线。');
  const args = seen[0];
  const content = args[args.indexOf('--content') + 1];
  assert.equal(content, '<@OD_ASKER> 周三上线。');
  assert.equal(args[args.indexOf('--at-open-dingtalk-ids') + 1], 'OD_ASKER');
});

test('群目标 contactKey 与私聊不冲突', () => {
  const g = contactKey(GROUP);
  const dm = contactKey({ name: '张三', openDingTalkId: 'OD1' });
  assert.notEqual(g, dm);
  assert.match(g, /^群_项目组_-g-/);
});

test('群 pipeline：confirm 档只进待确认队列，不发送', async () => {
  const h = harness({
    messages: [{ messageId: 'm1', text: '@我 接口什么时候上？', senderId: 'U1', senderName: '张三', createTime: BASE - 1000 }]
  });
  const summary = await h.run();
  assert.equal(summary.confirms.length, 1);
  assert.equal(h.calls.send.length, 0);
  const key = contactKey(h.cfg.contacts[0]);
  assert.ok(h.store.peek().confirm[key]);
});

test('群 pipeline：auto + autoReply 才真正发送到群', async () => {
  const h = harness({
    config: { mode: 'auto', contacts: [{ ...GROUP, autoReply: true }] },
    messages: [{ messageId: 'm1', text: '@我 接口什么时候上？', senderId: 'U1', senderName: '张三', createTime: BASE - 1000 }]
  });
  const summary = await h.run();
  assert.equal(summary.sent.length, 1);
  assert.equal(h.calls.send.length, 1);
  assert.equal(h.calls.send[0].contact.chatId, GROUP.chatId);
});

test('群 pipeline：自己发的消息不处理', async () => {
  const h = harness({
    messages: [{ messageId: 'm1', text: '@我 自己发的', senderId: 'ME', createTime: BASE - 1000 }]
  });
  const summary = await h.run();
  assert.equal(summary.fresh, 0);
  assert.equal(summary.confirms.length, 0);
});

test('群 pipeline：机器人 @ 不代答，人发的照常出草稿', async () => {
  const h = harness({
    messages: [
      { messageId: 'm1', text: '@我 值班工单提醒', senderId: 'BOT1', sendType: 'robot', createTime: BASE - 2000 },
      { messageId: 'm2', text: '@我 接口什么时候上？', senderId: 'U1', sendType: 'user', createTime: BASE - 1000 }
    ]
  });
  const summary = await h.run();
  assert.equal(summary.fresh, 1, '机器人那条不进入待处理');
  assert.equal(summary.confirms.length, 1);
  const key = contactKey(h.cfg.contacts[0]);
  assert.ok(h.store.peek().confirm[key], '人发的应该出草稿');
});
