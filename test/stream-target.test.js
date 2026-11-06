/**
 * 订阅事件 → 处理目标的判定。
 *
 * 最容易错的一条：群里 @我 的事件不能拿 sender 去匹配私聊名单 —— 群里说话的人
 * 很可能也在私聊名单里，那样会被误判成一条私聊。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveStreamTarget, contactKey } from '../lib/core/policy.js';

const GROUPS = [
  { name: '群「需求评审」', groupName: '需求评审', chatId: 'cidGROUP01', workspaceId: 'ws1', autoReply: false }
];
const CONTACTS = [
  { name: '李星月', openDingTalkId: 'DXMSG_LI', userId: 'u-li', workspaceId: 'ws1', autoReply: false }
];

function resolve(overrides = {}) {
  return resolveStreamTarget({
    kind: 'all-direct',
    hints: {},
    groups: GROUPS,
    contacts: CONTACTS,
    groupScope: 'list',
    ...overrides
  });
}

test('私聊事件：命中名单返回 dm 目标', () => {
  const t = resolve({ hints: { conversationId: 'cidDM1', senderId: 'DXMSG_LI' } });
  assert.equal(t.type, 'dm');
  assert.equal(t.key, contactKey(CONTACTS[0]));
});

test('私聊事件：名单外的人返回 null', () => {
  assert.equal(resolve({ hints: { conversationId: 'cidDM2', senderId: 'DXMSG_OTHER' } }), null);
});

test('群 @我：名单内的群返回 group 目标', () => {
  const t = resolve({
    kind: 'at-me',
    hints: { conversationId: 'cidGROUP01', senderId: 'DXMSG_LI' }
  });
  assert.equal(t.type, 'group');
  assert.equal(t.key, contactKey(GROUPS[0]));
});

test('群 @我：名单外的群在 list 模式下丢弃', () => {
  const t = resolve({
    kind: 'at-me',
    hints: { conversationId: 'cidGROUP99', senderId: 'DXMSG_LI' },
    groupScope: 'list'
  });
  assert.equal(t, null);
});

test('群 @我：名单外的群在 all 模式下返回 adhoc 目标', () => {
  const t = resolve({
    kind: 'at-me',
    hints: { conversationId: 'cidGROUP99', senderId: 'DXMSG_LI' },
    groupScope: 'all'
  });
  assert.equal(t.type, 'group-adhoc');
  assert.equal(t.chatId, 'cidGROUP99');
});

test('群 @我：发言人是名单内联系人时，也不能误判成私聊', () => {
  const t = resolve({
    kind: 'at-me',
    hints: { conversationId: 'cidGROUP99', senderId: 'DXMSG_LI' },
    groupScope: 'all'
  });
  assert.equal(t.type, 'group-adhoc');
});

test('群 @我：没有会话 id 时不瞎猜', () => {
  assert.equal(resolve({ kind: 'at-me', hints: { senderId: 'DXMSG_LI' }, groupScope: 'all' }), null);
});
