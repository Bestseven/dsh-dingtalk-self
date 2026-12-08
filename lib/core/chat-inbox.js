import { parseCreateTime } from './time.js';

const INBOX_KEEP = 400;
const EVENT_KINDS = {
  'all-direct': 'user_im_message_receive_o2o_all',
  'at-me': 'user_im_message_receive_at'
};
const field = (value, max = 256) => typeof value === 'string' ? value.trim().slice(0, max) : '';

export function normalizeChatTarget(raw) {
  const name = field(raw?.name, 160);
  if (raw?.kind === 'group') {
    const chatId = field(raw.chatId);
    return chatId && name ? { kind: 'group', name, chatId } : null;
  }
  if (raw?.kind === 'direct') {
    const openDingTalkId = field(raw.openDingTalkId);
    const userId = field(raw.userId);
    return name && (openDingTalkId || userId) ? { kind: 'direct', name, openDingTalkId, userId } : null;
  }
  return null;
}

export function chatTargetKey(target) {
  return target.kind === 'group' ? `group:${target.chatId}`
    : target.openDingTalkId ? `direct:${target.openDingTalkId}` : `user:${target.userId}`;
}

function findEvent(value, expected, depth = 0) {
  if (!value || depth > 5) return null;
  if (typeof value === 'string') {
    if (!value.trim().startsWith('{')) return null;
    try { return findEvent(JSON.parse(value), expected, depth + 1); } catch { return null; }
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const id = field(value.message_id || value.messageId || value.openMessageId);
  // Only unwrap event envelopes, never mistake quoted/forwarded messages for the sender.
  if (id && (!value.type || value.type === expected)) return value;
  for (const key of ['data', 'payload', 'event', 'body', 'message']) {
    const event = findEvent(value[key], expected, depth + 1);
    if (event) return event;
  }
  return null;
}

export function readIncomingChat({ kind, raw }, { selfUserId, timeZone, now = Date.now() } = {}) {
  if (!Object.hasOwn(EVENT_KINDS, kind)) return null;
  const event = findEvent(raw, EVENT_KINDS[kind]);
  if (!event) return null;
  const openDingTalkId = field(event.sender_open_dingtalk_id || event.senderOpenDingTalkId);
  const userId = field(event.sender_user_id || event.senderUserId || event.senderId);
  const chatId = field(event.conversation_id || event.openConversationId || event.conversationId);
  if ((selfUserId && (selfUserId === openDingTalkId || selfUserId === userId)) || event.send_type === 'robot' || event.sendType === 'robot') return null;
  const sender = field(event.senderName || event.sender, 160);
  const isGroup = kind === 'at-me';
  const target = normalizeChatTarget(isGroup
    ? { kind: 'group', name: field(event.conversation_title || event.conversationTitle) || '钉钉群聊', chatId }
    : { kind: 'direct', name: sender || '钉钉联系人', openDingTalkId, userId });
  if (!target) return null;

  return {
    id: field(event.message_id || event.messageId || event.openMessageId), target, direction: 'in',
    senderName: sender,
    text: field(event.content || event.text, 10_000) || '[非文本消息，请到钉钉查看]',
    atMs: parseCreateTime(event.create_time ?? event.createTime, timeZone)
      ?? parseCreateTime(event.event_time ?? event.timestamp, timeZone) ?? now
  };
}

export function mergeChatInbox(before = [], current = []) {
  const entries = new Map();
  for (const item of [...before, ...current]) {
    if (item?.id && !entries.has(item.id)) entries.set(item.id, item);
  }
  return [...entries.values()].sort((a, b) => a.atMs - b.atMs).slice(-INBOX_KEEP);
}

export function rememberChatMessage(store, message) {
  const state = store.load();
  const messages = Array.isArray(state.chatInbox) ? state.chatInbox : [];
  if (messages.some((item) => item.id === message.id)) return false;
  state.chatInbox = mergeChatInbox(messages, [message]);
  store.save(state);
  return true;
}

export async function searchChatDirectory(dws, state, query, kind) {
  const found = kind === 'group' ? await dws.searchChatGroups(query) : await dws.resolveContact(query);
  const cached = (state.chatInbox || []).slice().reverse().map((message) => message.target)
    .filter((target) => target?.kind === kind && target.name.toLowerCase().includes(query.toLowerCase()));
  if (!found.ok && !cached.length) return { ok: false, error: '钉钉搜索失败，请确认登录后重试' };
  const results = new Map();
  for (const entry of [...(found.candidates || []), ...cached]) {
    const target = normalizeChatTarget({ ...entry, kind });
    if (!target) continue;
    const key = chatTargetKey(target);
    if (!results.has(key)) results.set(key, target);
  }
  return { ok: true, targets: [...results.values()].slice(0, 40), partial: found.ok === false || found.partial === true };
}

export function formatChatHistory(rows, target, selfIds, timeZone) {
  const own = new Set(selfIds.filter(Boolean));
  return rows.flatMap((message) => {
    const id = field(message.openMessageId || message.messageId);
    const atMs = parseCreateTime(message.createTime, timeZone);
    if (!id || !atMs) return [];
    return [{
      id, target, atMs,
      direction: own.has(message.senderOpenId) || own.has(message.senderId) ? 'out' : 'in',
      senderName: field(message.senderName, 160),
      text: field(message.text, 10_000) || '[非文本消息，请到钉钉查看]'
    }];
  }).sort((a, b) => a.atMs - b.atMs);
}
