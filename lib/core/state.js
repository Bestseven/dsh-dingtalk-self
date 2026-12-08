import fs from 'node:fs';
import path from 'node:path';
import { mergeChatInbox } from './chat-inbox.js';

const SEEN_TTL_MS = 7 * 24 * 3600 * 1000;
const AUDIT_KEEP = 500;
/** 发送历史（频控/防重依据）保留条数，与 proactive.js 的判据保持一致。 */
const RECENT_SENDS_KEEP = 200;
/** 统一出站台账保留条数。 */
export const OUTBOUND_KEEP = 500;

/**
 * 出站台账合并：四条通道都会写这条台账，而 runner 的补扫轮次可能持有旧快照，
 * 写盘时同样要按 ts + intent + contact 去重后并回来（与审计同一类问题）。
 */
export function mergeOutbound(before = [], current = []) {
  const seen = new Set();
  const out = [];
  for (const item of [...before, ...current]) {
    if (!item || !item.ts) continue;
    const key = `${item.ts}|${item.intent || ''}|${item.contact || ''}|${item.ok ? 'ok' : 'err'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.sort((a, b) => String(a.ts).localeCompare(String(b.ts))).slice(-OUTBOUND_KEEP);
}

/**
 * 发送历史合并：与审计同理，一轮补扫持有快照期间发生的主动发送不能因为整份写回而丢，
 * 否则频控与防重会被绕过。按 ts + key 去重后取并集。
 */
export function mergeRecentSends(before = [], current = []) {
  const seen = new Set();
  const out = [];
  for (const item of [...before, ...current]) {
    const ts = Number(item?.ts);
    if (!item || !Number.isFinite(ts)) continue;
    const key = `${ts}|${item.key || item.contact || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.sort((a, b) => Number(a.ts) - Number(b.ts)).slice(-RECENT_SENDS_KEEP);
}

export function emptyState() {
  return {
    version: 1,
    cursors: {},
    lastFetchAt: {},
    lastGroupFetchAt: null,
    seen: {},
    sessions: {},
    simSessions: {},
    pending: {},
    confirm: {},
    sent: {},
    audit: [],
    outbound: [],
    chatInbox: [],
    stats: {
      drafts: 0, sent: 0, skipped: 0, blocked: 0, errors: 0,
      proactive: 0, proactiveErrors: 0, outbound: 0, outboundErrors: 0
    },
    updatedAt: null
  };
}

/**
 * 状态存储。
 *
 * 目录不可写时**降级为内存存储**，而不是让插件挂载失败：
 * 只读 home、沙箱、权限不对的环境都很常见，挂载失败会让轮询/护栏全部失效，
 * 比"重启后丢游标"严重得多。
 */
export function createStore(stateDir) {
  let degraded = false;
  let memory = null;
  let memoryPaused = false;

  try {
    fs.mkdirSync(stateDir, { recursive: true });
  } catch {
    degraded = true;
  }

  const statePath = path.join(stateDir, 'state.json');
  const pausePath = path.join(stateDir, 'PAUSE');

  function load() {
    if (degraded) return memory ?? emptyState();
    if (!fs.existsSync(statePath)) return emptyState();
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return { ...emptyState(), ...parsed };
    } catch {
      const backup = `${statePath}.corrupt-${Date.now()}`;
      try { fs.renameSync(statePath, backup); } catch { /* ignore */ }
      return emptyState();
    }
  }

  /**
   * 审计与计数合并：抓取/生成一轮可能持有 state 快照几分钟，结束时整份写回，
   * 会把期间其它写者（主动发送、人工确认）追加的审计和计数覆盖掉（2026-11-09 实测：
   * 一次主动发送的审计在 runner 启动补扫结束时消失）。这里在写盘前把磁盘上的
   * 审计条目并回来，计数取两者最大值（计数只增不减），其余字段仍以本次 state 为准。
   */
  function mergeAuditAndStats(state) {
    if (degraded) return;
    let disk = null;
    try {
      disk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch {
      return;
    }
    if (!disk || typeof disk !== 'object') return;

    const keyOf = (entry) => [
      entry?.ts,
      entry?.contact,
      entry?.action,
      entry?.stage,
      String(entry?.reply || '').slice(0, 40),
      entry?.error ? String(entry.error).slice(0, 40) : ''
    ].join('|');
    const merged = Array.isArray(disk.audit) ? disk.audit.slice() : [];
    const known = new Set(merged.map(keyOf));
    for (const entry of Array.isArray(state.audit) ? state.audit : []) {
      const key = keyOf(entry);
      if (known.has(key)) continue;
      known.add(key);
      merged.push(entry);
    }
    merged.sort((a, b) => String(a?.ts || '').localeCompare(String(b?.ts || '')));
    state.audit = merged.slice(-AUDIT_KEEP);
    state.chatInbox = mergeChatInbox(
      Array.isArray(disk.chatInbox) ? disk.chatInbox : [], Array.isArray(state.chatInbox) ? state.chatInbox : []
    );
    state.recentSends = mergeRecentSends(
      Array.isArray(disk.recentSends) ? disk.recentSends : [], Array.isArray(state.recentSends) ? state.recentSends : []
    );
    state.outbound = mergeOutbound(
      Array.isArray(disk.outbound) ? disk.outbound : [], Array.isArray(state.outbound) ? state.outbound : []
    );

    const diskStats = disk.stats && typeof disk.stats === 'object' ? disk.stats : {};
    const stats = state.stats && typeof state.stats === 'object' ? state.stats : {};
    for (const [name, value] of Object.entries(diskStats)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const current = Number(stats[name]);
      stats[name] = Number.isFinite(current) ? Math.max(current, value) : value;
    }
    state.stats = stats;
  }

  function save(state) {
    state.updatedAt = new Date().toISOString();
    const seenCutoff = Date.now() - SEEN_TTL_MS;
    for (const [id, ts] of Object.entries(state.seen)) {
      if (typeof ts === 'number' && ts < seenCutoff) delete state.seen[id];
    }
    const hourCutoff = Date.now() - 2 * 3600 * 1000;
    for (const [key, list] of Object.entries(state.sent)) {
      state.sent[key] = (list || []).filter((t) => t >= hourCutoff);
    }
    if (state.audit.length > AUDIT_KEEP) state.audit = state.audit.slice(-AUDIT_KEEP);
    mergeAuditAndStats(state);

    if (degraded) { memory = state; return state.updatedAt; }

    try {
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, statePath);
    } catch {
      degraded = true;
      memory = state;
    }
    return state.updatedAt;
  }

  function audit(state, entry) {
    state.audit.push({ ts: new Date().toISOString(), ...entry });
  }

  function isPaused() {
    if (degraded) return memoryPaused;
    try { return fs.existsSync(pausePath); } catch { return memoryPaused; }
  }

  function setPaused(paused) {
    memoryPaused = paused === true;
    if (degraded) return;
    try {
      if (paused) fs.writeFileSync(pausePath, `paused at ${new Date().toISOString()}\n`);
      else if (fs.existsSync(pausePath)) fs.rmSync(pausePath);
    } catch {
      degraded = true;
    }
  }

  return {
    statePath,
    pausePath,
    load,
    save,
    audit,
    isPaused,
    setPaused,
    get degraded() { return degraded; }
  };
}
