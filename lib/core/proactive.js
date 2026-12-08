/**
 * 主动发送（proactive send）：以本人钉钉身份，主动给某个同事或群发一条消息。
 *
 * 与代答链路的差异只在「要不要人先确认」，其余硬约束两路共用（P1 统一管理）：
 *   · 急停（paused）对两路都生效 —— 一个开关停住所有钉钉出站；
 *   · 收件人边界：单聊必须在代答名单里（除非 `proactive.allowOutsideRoster`）；群按 chatId 放行；
 *   · 出站护栏分档：agent（via=tool）走 strict 改写，人（page/pulse）走 mark 只提示不改写；
 *   · 频控（`proactive.maxPerHour`）与防重复（`proactive.dedupeSeconds`）在此统一执行；
 *   · 审计与统计一条都不能少：`action:'proactive'` / `action:'blocked'` + `stats.proactive`。
 *
 * 状态写入由 runner 负责（它是 state.json 的唯一写者），本模块只操作传入的 store。
 */

import { createHash } from 'node:crypto';

import { guardReply } from './guard.js';
import { deliver } from './outbound.js';
import { formatOutbound } from './format-outbound.js';

/** 硬上限：无论配置怎么写都不超过这个字数（钉钉单条消息也吃不下更多）。 */
export const PROACTIVE_HARD_MAX_CHARS = 8000;
export const PROACTIVE_DEFAULT_MAX_CHARS = 2000;
/** 频控默认与硬顶（条/小时）。 */
export const PROACTIVE_DEFAULT_MAX_PER_HOUR = 20;
export const PROACTIVE_HARD_MAX_PER_HOUR = 200;
/** 相同收件人 + 相同正文的防重窗口（秒）。 */
export const PROACTIVE_DEFAULT_DEDUPE_SECONDS = 120;
/** 发送历史只留最近这么多条 / 这么久，供频控与防重判断。 */
const SEND_HISTORY_KEEP_COUNT = 200;
const SEND_HISTORY_KEEP_MS = 6 * 3600 * 1000;

/** 合并默认值后的主动发送参数（配置里缺字段 / 老配置都能用）。 */
export function proactiveLimits(config) {
  const p = config?.proactive || {};
  const max = Number(p.maxChars);
  const perHour = Number(p.maxPerHour);
  const dedupe = Number(p.dedupeSeconds);
  return {
    enabled: p.enabled !== false,
    maxChars: Number.isFinite(max) && max > 0
      ? Math.min(PROACTIVE_HARD_MAX_CHARS, Math.floor(max))
      : PROACTIVE_DEFAULT_MAX_CHARS,
    aiTag: p.aiTag === true,
    guard: p.guard !== false,
    allowOutsideRoster: p.allowOutsideRoster === true,
    maxPerHour: Number.isFinite(perHour) && perHour > 0
      ? Math.min(PROACTIVE_HARD_MAX_PER_HOUR, Math.floor(perHour))
      : PROACTIVE_DEFAULT_MAX_PER_HOUR,
    dedupeSeconds: Number.isFinite(dedupe) && dedupe >= 0
      ? Math.min(3600, Math.floor(dedupe))
      : PROACTIVE_DEFAULT_DEDUPE_SECONDS
  };
}

/** 护栏档位：tool=strict（改写），page/pulse=mark（只提示），关掉则 off。 */
export function guardLevelFor(via, limits, config) {
  if (!limits.guard || config?.guard?.enabled === false) return 'off';
  return via === 'tool' ? 'strict' : 'mark';
}

function groupLabel(name) {
  const text = String(name || '').trim();
  if (!text) return '群';
  return text.startsWith('群「') ? text : `群「${text}」`;
}

/**
 * 把客户端传的收件人引用归一成 pipeline/dws 认识的目标对象。
 * @returns {{ ok: true, kind: 'direct'|'group', label: string, target: object } | { ok: false, error: string }}
 */
export function targetFromRef(ref) {
  const r = ref && typeof ref === 'object' ? ref : {};
  const chatId = String(r.chatId || r.conversationId || '').trim();
  const openDingTalkId = String(r.openDingTalkId || r.open_dingtalk_id || '').trim();
  const userId = String(r.userId || r.userid || '').trim();
  const name = String(r.name || r.to || '').trim();

  if (chatId) {
    const label = groupLabel(name);
    return { ok: true, kind: 'group', label, target: { name: label, chatId } };
  }
  if (openDingTalkId || userId) {
    const label = name || openDingTalkId || userId;
    return {
      ok: true,
      kind: 'direct',
      label,
      target: { name: label, openDingTalkId, userId }
    };
  }
  return { ok: false, error: '缺少收件人：需要 openDingTalkId / userId（单聊）或 chatId（群）' };
}

/** 在插件配置的名单里按姓名找（私聊优先，其次群）。 */
export function findConfigTarget(config, name) {
  const want = String(name || '').trim();
  if (!want) return null;
  const contact = (config?.contacts || []).find((c) => c && c.name === want);
  if (contact) {
    return {
      ok: true,
      kind: 'direct',
      label: contact.name,
      target: { name: contact.name, openDingTalkId: contact.openDingTalkId || '', userId: contact.userId || '' }
    };
  }
  const normalized = want.replace(/^群[「"]|」$|"$/g, '').trim();
  const group = (config?.groups || []).find((g) => g && (g.name === want || g.name === normalized));
  if (group) {
    const label = groupLabel(group.name);
    return { ok: true, kind: 'group', label, target: { name: label, chatId: group.chatId } };
  }
  return null;
}

/**
 * 单聊收件人是否在代答名单里。群不在此列（群用显式 chatId，且 groupScope=all 本就允许任意群）。
 * ID 命中优先；没有 ID 时退回姓名匹配。
 */
export function isInRoster(config, target) {
  const contacts = config?.contacts || [];
  const id = String(target?.openDingTalkId || target?.userId || '').trim();
  if (id) {
    return contacts.some((c) => c && (String(c.openDingTalkId || '') === id || String(c.userId || '') === id));
  }
  const name = String(target?.name || '').trim();
  return Boolean(name) && contacts.some((c) => c && c.name === name);
}

function outsideRosterError(label) {
  return `「${label}」不在代答名单里；要给名单外的人发消息，先把 TA 加进设置页的名单，`
    + '或在设置里打开 proactive.allowOutsideRoster';
}

/**
 * 只有姓名时怎么找收件人：先查名单，再搜通讯录；重名不猜，直接报候选让人用 ID 指定。
 * `allowOutsideRoster=false` 时名单外的姓名直接拒绝，不去通讯录里"捡"人。
 */
export async function resolveByName({ config, dws, name, allowOutsideRoster = true }) {
  const want = String(name || '').trim();
  if (!want) return { ok: false, error: '缺少收件人姓名' };

  const fromConfig = findConfigTarget(config, want);
  if (fromConfig) return fromConfig;

  if (allowOutsideRoster === false) {
    return { ok: false, error: outsideRosterError(want) };
  }

  if (!dws || typeof dws.resolveContact !== 'function') {
    return { ok: false, error: `名单里没有「${want}」，且当前环境不能搜索通讯录` };
  }
  const found = await dws.resolveContact(want);
  if (!found.ok) {
    return { ok: false, error: `通讯录搜索失败：${found.error?.message || 'dws 调用失败'}` };
  }
  const candidates = (found.candidates || []).filter((c) => c && (c.openDingTalkId || c.userId));
  const exact = candidates.filter((c) => c.name === want);
  const pool = exact.length > 0 ? exact : candidates;

  if (pool.length === 1) {
    const person = pool[0];
    return {
      ok: true,
      kind: 'direct',
      label: person.name || want,
      target: {
        name: person.name || want,
        openDingTalkId: person.openDingTalkId || '',
        userId: person.userId || ''
      }
    };
  }
  if (pool.length === 0) return { ok: false, error: `通讯录里没找到「${want}」` };
  const listed = pool.slice(0, 5).map((c) => `${c.name}（${c.openDingTalkId || c.userId}）`).join('、');
  return {
    ok: false,
    error: `「${want}」匹配到 ${pool.length} 个人，请用 openDingTalkId 指定：${listed}`
  };
}

/** 防重键：同一收件人 + 同一正文算同一条；调用方给了 idempotencyKey 就以它为准。 */
export function sendKey(target, text, idempotencyKey = '') {
  const idem = String(idempotencyKey || '').trim();
  if (idem) return `idem:${idem}`;
  const who = String(target?.chatId || target?.openDingTalkId || target?.userId || target?.name || '');
  const digest = createHash('sha256').update(`${who}\u0000${text}`).digest('hex').slice(0, 16);
  return `k:${digest}`;
}

function recentSendsOf(state, now) {
  const list = Array.isArray(state?.recentSends) ? state.recentSends : [];
  return list
    .filter((r) => r && Number.isFinite(Number(r.ts)) && now - Number(r.ts) < SEND_HISTORY_KEEP_MS)
    .slice(-SEND_HISTORY_KEEP_COUNT);
}

/**
 * 频控判定：最近一小时的成功发送数达到上限即拒绝。
 * 供主动发送与 Pulse 聊天收件箱共用，避免两处各写一套。
 */
export function sendBudget(store, config, now = Date.now()) {
  const limits = proactiveLimits(config);
  const history = recentSendsOf(store?.load?.() || {}, now);
  const sentThisHour = history.filter((r) => now - Number(r.ts) < 3600 * 1000).length;
  if (sentThisHour >= limits.maxPerHour) {
    return {
      ok: false,
      error: `主动发送已达频控上限（${limits.maxPerHour} 条/小时），稍后再试或改配置 proactive.maxPerHour`
    };
  }
  return { ok: true, history, now, limits };
}

/** 记一条成功发送历史（频控 / 防重依据）；调用方负责 store.save。 */
export function noteSend(state, { ts, key, contact, via }) {
  const now = Number(ts) || Date.now();
  state.recentSends = [...recentSendsOf(state, now), { ts: now, key, contact, via }]
    .slice(-SEND_HISTORY_KEEP_COUNT);
  return state.recentSends;
}

/**
 * 执行一次主动发送。
 *
 * @param {object} args
 * @param {object} args.config    已合并默认值的配置（withDefaults 之后）
 * @param {object} args.dws       createDws() 的返回值
 * @param {object} args.store     createStore() 的返回值（runner 的 store）
 * @param {object} args.payload   { target?, to?, text, aiTag?, via?: 'page'|'pulse'|'tool', idempotencyKey? }
 * @returns {Promise<{ ok: boolean, error?: string, sent?: boolean, contact?: string, kind?: string, chars?: number }>}
 */
export async function sendProactive({ config, dws, store, payload }) {
  // ① 急停：一个开关停住所有钉钉出站（代答 + 主动发送）。
  if (typeof store?.isPaused === 'function' && store.isPaused()) {
    return { ok: false, error: '已急停：所有钉钉出站（含主动发送）都已暂停' };
  }

  const limits = proactiveLimits(config);
  if (!limits.enabled) {
    return { ok: false, error: '主动发送已关闭（配置 proactive.enabled=false）' };
  }

  const p = payload && typeof payload === 'object' ? payload : {};
  const text = String(p.text ?? '').trim();
  if (text === '') return { ok: false, error: '消息正文不能为空' };
  if (text.length > limits.maxChars) {
    return { ok: false, error: `消息超过 ${limits.maxChars} 字上限（当前 ${text.length} 字）` };
  }

  // ② 收件人：先解析，再按名单边界判定（单聊必须在名单里）。
  let resolved;
  if (p.target && typeof p.target === 'object') {
    resolved = targetFromRef(p.target);
  } else if (typeof p.to === 'string' && p.to.trim() !== '') {
    resolved = await resolveByName({
      config,
      dws,
      name: p.to.trim(),
      allowOutsideRoster: limits.allowOutsideRoster
    });
  } else {
    resolved = { ok: false, error: '缺少收件人：请选择联系人或群' };
  }
  if (!resolved.ok) return resolved;

  const contactLabel = resolved.label || resolved.target.name || '未知收件人';
  if (resolved.kind === 'direct' && !limits.allowOutsideRoster && !isInRoster(config, resolved.target)) {
    const reason = outsideRosterError(contactLabel);
    const state = store.load();
    state.stats.proactiveBlocked = (state.stats.proactiveBlocked || 0) + 1;
    store.audit(state, { contact: contactLabel, action: 'blocked', stage: 'proactive', reason, via: 'roster' });
    store.save(state);
    return { ok: false, error: reason };
  }

  // ③ 护栏分档：agent 改写，人只提示。
  const via = p.via === 'tool' ? 'tool' : (p.via === 'pulse' ? 'pulse' : 'page');
  const level = guardLevelFor(via, limits, config);
  let body = text;
  let truncated = false;
  let hits = [];
  if (level !== 'off') {
    const guarded = guardReply(text, { ...config.guard, maxChars: limits.maxChars, mode: level });
    if (!guarded.ok) {
      const state = store.load();
      state.stats.proactiveBlocked = (state.stats.proactiveBlocked || 0) + 1;
      store.audit(state, {
        contact: contactLabel, action: 'blocked', stage: 'proactive',
        reason: `出站护栏拦下了这条消息：${guarded.reason}`, via: level
      });
      store.save(state);
      return { ok: false, error: `出站护栏拦下了这条消息：${guarded.reason}` };
    }
    body = guarded.text;
    truncated = guarded.truncated === true;
    hits = guarded.hits || [];
  }

  // ③.5 排版：长文字必须结构化（短文字原样，不破坏聊天口吻）
  const layout = formatOutbound(body, { mode: 'markdown', ...(config.format || {}) });
  // 排版不能让消息超出字数上限：超了就退回未排版版本
  if (layout.text.length <= limits.maxChars) body = layout.text;

  // ④ 频控 + 防重复（读最新状态，缩小 runner 补扫快照的竞争窗口）。
  const budget = sendBudget(store, config);
  if (!budget.ok) return budget;
  const { history, now } = budget;

  const idempotencyKey = String(p.idempotencyKey || '').trim();
  const key = sendKey(resolved.target, body, idempotencyKey);
  const windowMs = limits.dedupeSeconds * 1000;
  if (windowMs > 0 && history.some((r) => r.key === key && now - Number(r.ts) < windowMs)) {
    const reason = `${limits.dedupeSeconds} 秒内已给「${contactLabel}」发过相同内容，疑似重复，已拦下`;
    const state = store.load();
    state.stats.proactiveBlocked = (state.stats.proactiveBlocked || 0) + 1;
    store.audit(state, { contact: contactLabel, action: 'blocked', stage: 'proactive', reason, via: 'dedupe' });
    store.save(state);
    return { ok: false, error: reason };
  }

  const aiTag = typeof p.aiTag === 'boolean' ? p.aiTag : limits.aiTag;
  // 走统一出站层：台账 + outbound 计数 + 频控历史都在 deliver 里落，失败也有账。
  const sent = await deliver({
    store,
    intent: 'proactive',
    via,
    contact: contactLabel,
    kind: resolved.kind,
    target: resolved.target,
    text: body,
    guard: { level, hits },
    send: () => dws.sendMessage(resolved.target, body, {
      aiTag: aiTag === true,
      ...(idempotencyKey ? { idempotencyKey } : {})
    }),
    mutate: (state) => noteSend(state, { ts: now, key, contact: contactLabel, via })
  });

  const state = store.load();

  if (!sent.ok) {
    state.stats.proactiveErrors = (state.stats.proactiveErrors || 0) + 1;
    store.audit(state, {
      contact: contactLabel,
      action: 'error',
      stage: 'proactive',
      error: sent.error?.message || '发送失败'
    });
    store.save(state);
    return { ok: false, error: sent.error?.message || '发送失败' };
  }

  state.stats.proactive = (state.stats.proactive || 0) + 1;
  store.audit(state, {
    contact: contactLabel,
    action: 'proactive',
    reply: body,
    via,
    chars: body.length,
    guard: { level, hits },
    ...(layout.applied !== 'plain' ? { layout: layout.applied } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {})
  });
  store.save(state);

  return { ok: true, sent: true, contact: contactLabel, kind: resolved.kind, chars: body.length, guard: { level, hits } };
}
