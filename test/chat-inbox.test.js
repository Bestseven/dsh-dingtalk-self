import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatTargetKey, formatChatHistory, readIncomingChat, rememberChatMessage, searchChatDirectory } from '../lib/core/chat-inbox.js';
import { createStore } from '../lib/core/state.js';
import { createDws } from '../lib/core/dws.js';

const atMs = Date.parse('2026-12-03T07:12:08Z');
const incoming = {
  type: 'user_im_message_receive_o2o_all', message_id: 'message-1', conversation_id: 'dm-test',
  sender_open_dingtalk_id: 'unknown-sender', sender: '未登记联系人', content: '收到我的私聊了吗？',
  create_time: '2026-12-03 15:12:08'
};

function read(raw = incoming, kind = 'all-direct') {
  return readIncomingChat({ kind, raw }, { selfUserId: 'me', now: atMs + 1 });
}

test('任意私聊不查 AI 名单；确认事件主体、身份和消息时间', () => {
  const message = read({ payload: JSON.stringify(incoming) });
  assert.equal(message.atMs, atMs);
  assert.equal(message.direction, 'in');
  assert.equal(message.text, incoming.content);
  assert.equal(chatTargetKey(message.target), 'direct:unknown-sender');
  assert.equal(read({ ...incoming, sender_open_dingtalk_id: 'me' }), null);
  assert.equal(read({ quoted_message: incoming }), null);
  assert.equal(read({ ...incoming, type: 'user_im_message_receive_group_all' }), null);
});

test('任意群 @我 可记录，普通群聊天不作为后台触发', () => {
  const mention = { ...incoming, type: 'user_im_message_receive_at', conversation_id: 'new-group' };
  assert.equal(chatTargetKey(read(mention, 'at-me').target), 'group:new-group');
  assert.equal(read(mention, 'all-group'), null);
  assert.equal(read({ ...mention, sendType: 'robot' }, 'at-me'), null);
});

test('收到同一消息不重复记录；AI 拟稿的旧快照写回不会覆盖新来信', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dingtalk-chat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.save(store.load());
  const before = store.load();
  const msg = read();
  assert.equal(rememberChatMessage(store, msg), true);
  assert.equal(rememberChatMessage(store, msg), false);
  store.save(before);
  assert.deepEqual(store.load().chatInbox, [msg]);
});

test('同名候选保留稳定 ID，不能按名字猜收件人', async () => {
  const dws = { resolveContact: async () => ({ ok: true, candidates: [
    { name: '同名', openDingTalkId: 'peer-a' }, { name: '同名', openDingTalkId: 'peer-b' }
  ] }) };
  const result = await searchChatDirectory(dws, {}, '同名', 'direct');
  assert.deepEqual(result.targets.map(chatTargetKey), ['direct:peer-a', 'direct:peer-b']);
});

test('发送走纯文本 stdin、显式收件人、幂等键和回执检查', async () => {
  const calls = [];
  const dws = createDws({ runner: async (args, opts) => {
    calls.push({ args, opts });
    return { ok: true, json: { openMessageId: 'out-message' } };
  } });
  const text = '仅作普通文本 ![示例](./local.png)';
  assert.equal((await dws.sendChatText({ chatId: 'unlisted-group' }, text, 'unique-send')).ok, true);
  const [{ args, opts }] = calls;
  assert(args.includes('--group=unlisted-group'));
  assert(args.includes('--wait-delivery'));
  assert(args.includes('--body-stdin'));
  assert(args.includes('unique-send'));
  assert(!args.includes('--markdown'));
  assert(!args.includes(text));
  assert.equal(opts.input, text);
});

test('打开会话可读取历史，按发送人识别本人消息', () => {
  const target = read().target;
  const result = formatChatHistory([
    { openMessageId: 'my-msg', senderOpenId: 'self-open', text: '手动回了一条', createTime: atMs + 1 },
    { openMessageId: 'new-msg', senderOpenId: 'other-open', text: '对方跟进了', createTime: atMs }
  ], target, ['self-open'], 'Asia/Shanghai');
  assert.deepEqual(result.map(({ id, direction }) => [id, direction]), [['new-msg', 'in'], ['my-msg', 'out']]);
});
