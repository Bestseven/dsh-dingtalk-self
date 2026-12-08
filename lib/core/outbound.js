/**
 * 出站总闸 + 统一台账。
 *
 * 四条通道（代答确认 / 主动发送·agent / 主动发送·人 / Pulse 聊天收件箱）真正发消息时
 * 都必须经过 `deliver()`。它只负责「记账」：
 *   1) 调调用方给的 transport（sendMessage / sendChatText / sendFile），异常也兜成失败；
 *   2) 成败都往 `state.outbound` 追加一条台账（谁、哪条通道、多少字、护栏档位与命中项）；
 *   3) 维护 `stats.outbound` / `stats.outboundErrors`；
 *   4) 成功后执行调用方给的 `mutate(state)` 钩子（主动发送用它写频控/防重历史）。
 *
 * 策略判定（急停、名单、护栏、频控、防重）故意留在各自入口：代答与主动发送对
 * "人 vs agent" 的处置不同，硬塞进一层只会把差异藏起来。这里只保证「发出去的每一条
 * 都有账可查」，也就是"AI 今天到底替我发了什么"能在一个地方看到。
 */

import { OUTBOUND_KEEP } from './state.js';

const MESSAGE_ID_KEYS = new Set([
  'openMessageId', 'open_message_id', 'openTaskId',
  'messageId', 'message_id', 'msgId', 'msg_id'
]);

/** 从 dws 的回包里挖出消息 ID（层级不一，逐个键找，深度有限）。 */
export function pickMessageId(json) {
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return '';
    for (const [key, value] of Object.entries(node)) {
      if (MESSAGE_ID_KEYS.has(key) && (typeof value === 'string' || typeof value === 'number') && String(value)) {
        return String(value);
      }
      if (value && typeof value === 'object' && !seen.has(value)) {
        seen.add(value);
        const found = walk(value, depth + 1);
        if (found) return found;
      }
    }
    return '';
  };
  return walk(json, 0);
}

/** 台账里只留对账要用的会话标识，不存正文之外的任何东西。 */
export function sanitizeTarget(target) {
  if (!target || typeof target !== 'object') return null;
  const out = {};
  for (const key of ['chatId', 'openDingTalkId', 'userId']) {
    const value = String(target[key] ?? '').trim();
    if (value) out[key] = value;
  }
  const kind = target.chatId ? 'group' : (target.openDingTalkId || target.userId ? 'direct' : '');
  if (kind) out.kind = kind;
  return Object.keys(out).length > 1 ? out : null;
}

/** 组装一条台账（纯函数，便于测试）。 */
export function outboundEntry({
  ts = new Date().toISOString(),
  intent,
  via,
  contact,
  kind,
  target,
  text,
  guard,
  messageId,
  ok,
  error
} = {}) {
  const entry = {
    ts,
    intent: intent === 'reply' ? 'reply' : 'proactive',
    via: String(via || ''),
    contact: String(contact || ''),
    ...(kind ? { kind } : {}),
    ...(sanitizeTarget(target) ? { target: sanitizeTarget(target) } : {}),
    chars: String(text ?? '').length,
    // 只留 80 字预览：够"一眼看到发了什么"和对账匹配，又不会把 state.json 撑大
    preview: String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    ...(guard && guard.level ? { guard: { level: guard.level, hits: guard.hits || [] } } : {}),
    ok: ok === true
  };
  if (entry.ok && messageId) entry.messageId = String(messageId);
  if (!entry.ok) entry.error = String(error || '发送失败').slice(0, 300);
  return entry;
}

/** 读台账：默认最近 50 条、按时间倒序；since 支持毫秒时间戳或 ISO 字符串。 */
export function recentOutbound(state, { since = 0, limit = 50 } = {}) {
  const cutoff = typeof since === 'string' ? Date.parse(since) || 0 : Number(since) || 0;
  const list = Array.isArray(state?.outbound) ? state.outbound : [];
  const filtered = cutoff > 0 ? list.filter((e) => (Date.parse(e?.ts || '') || 0) >= cutoff) : list;
  const max = Math.max(1, Math.min(OUTBOUND_KEEP, Number(limit) || 50));
  return filtered.slice(-max).reverse();
}

/**
 * 执行一次真实发送并记账。
 *
 * @param {object} args
 * @param {object} args.store     createStore() 的返回值
 * @param {'reply'|'proactive'} args.intent
 * @param {string} args.via       通道标识：auto / confirm / tool / page / pulse / pulse-chat
 * @param {string} args.contact   展示用收件人（人话名字）
 * @param {string} [args.kind]    direct / group
 * @param {string} args.text      实际正文
 * @param {{level:string,hits:string[]}} [args.guard]
 * @param {Function} args.send    真正的传输调用，返回 { ok, json?, error? }
 * @param {Function} [args.mutate] 成功后对 state 的额外写入（如频控历史）
 * @returns {Promise<{ok:boolean, json?:object, error?:object, entry:object}>}
 */
export async function deliver({ store, intent, via, contact, kind, target, text, guard, send, mutate }) {
  let result;
  try {
    result = await send();
  } catch (err) {
    result = { ok: false, error: { message: err?.message || String(err) } };
  }

  const ok = Boolean(result?.ok);
  const entry = outboundEntry({
    intent,
    via,
    contact,
    kind,
    target,
    text,
    guard,
    ok,
    messageId: ok ? pickMessageId(result?.json) : '',
    error: ok ? '' : (result?.error?.message || '发送失败')
  });

  const state = store.load();
  state.stats = state.stats || {};
  state.stats.outbound = (state.stats.outbound || 0) + 1;
  if (!ok) state.stats.outboundErrors = (state.stats.outboundErrors || 0) + 1;
  if (ok && typeof mutate === 'function') mutate(state);
  state.outbound = [...(Array.isArray(state.outbound) ? state.outbound : []), entry].slice(-OUTBOUND_KEEP);
  store.save(state);

  return { ...result, ok, entry };
}
