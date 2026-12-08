#!/usr/bin/env node
/**
 * dsh-dingtalk-self 独立守护进程。
 *
 * 为什么要有它：插件形式意味着代码跑在 DSH 宿主进程里，改一行就得重启整个应用
 * （会话会断）。抓取/生成/确认这些真正的活跟宿主 UI 没有关系，搬到这里之后：
 *
 *   · 改逻辑 → `launchctl kickstart -k com.pkfare.dsh-dingtalk-runner`，1 秒
 *   · 只在改设置页/工具时才需要重启宿主
 *
 * 职责边界：
 *   · 本进程是 state.json 的**唯一写者**（插件检测到本进程存活后不再跑自己的循环）
 *   · 插件启动时把宿主才知道的信息（工作区路径、模型路由、dsh 路径）写进 runtime.json
 *   · 确认/急停走本进程的 HTTP（127.0.0.1:39217），插件与 Pulse 都打这里
 *
 * 用法：
 *   node bin/runner.mjs            常驻（launchd 用这个）
 *   node bin/runner.mjs --once     只跑一轮，打印结果（调试用）
 *   node bin/runner.mjs --status   打印当前状态
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { createStore } from '../lib/core/state.js';
import { runCycle } from '../lib/core/pipeline.js';
import { createDws, resolveDwsPath } from '../lib/core/dws.js';
import { contactKey, resolveStreamTarget } from '../lib/core/policy.js';
import { createEventStream } from '../lib/core/stream.js';
import { createHeadlessAgent } from '../lib/agents/headless.js';
import { advanceHealth, cycleFailed, emptyHealth } from '../lib/core/health.js';
import { notifyHealth, showNotification } from '../lib/core/notify.js';
import { renderToPng } from '../lib/core/render.js';
import { readCredentialEnv } from '../lib/core/credentials.js';
import { proactiveLimits, sendProactive } from '../lib/core/proactive.js';
import { guardLevelFor, isInRoster, noteSend, sendBudget } from '../lib/core/proactive.js';
import { guardReply } from '../lib/core/guard.js';
import { deliver, recentOutbound } from '../lib/core/outbound.js';
import { formatOutbound } from '../lib/core/format-outbound.js';
import {
  chatTargetKey, formatChatHistory, normalizeChatTarget, readIncomingChat, rememberChatMessage, searchChatDirectory,
} from '../lib/core/chat-inbox.js';
import { cleanupMedia, prepareImageMessages } from '../lib/core/media.js';
import { withDefaults } from '../lib/settings.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const VERSION = PKG.version;

const HOME = os.homedir();
const DIR = path.join(HOME, '.dsh', 'data', 'dsh-dingtalk-self');
const CONFIG_PATH = path.join(DIR, 'config.json');
const RUNTIME_PATH = path.join(DIR, 'runtime.json');
const HEARTBEAT_PATH = path.join(DIR, 'runner.json');
const HEARTBEAT_MS = 10_000;
const PORT = Number(process.env.DSH_DINGTALK_RUNNER_PORT || 39217);

const log = (...args) => console.log(new Date().toISOString(), ...args);
const warn = (...args) => console.error(new Date().toISOString(), ...args);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function loadConfig() {
  return withDefaults(readJson(CONFIG_PATH) || {});
}

function loadRuntime() {
  const raw = readJson(RUNTIME_PATH) || {};
  return {
    workspaces: raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {},
    model: raw.model || null,
    dshPath: raw.dshPath || '',
    at: raw.at || null
  };
}

function writeHeartbeat(extra = {}) {
  const payload = {
    ok: true,
    pid: process.pid,
    port: PORT,
    version: VERSION,
    startedAt: startedAt,
    heartbeatAt: new Date().toISOString(),
    ...extra
  };
  try {
    const tmp = `${HEARTBEAT_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 1));
    fs.renameSync(tmp, HEARTBEAT_PATH);
  } catch (err) {
    warn('写心跳失败：', err.message);
  }
}

const startedAt = new Date().toISOString();
const store = createStore(DIR);
const state0 = store.load();
const credentialCache = {};

let running = false;
let lastRunAt = 0;
let lastSummary = null;
let streamState = { ready: false, degraded: false, sources: [] };
const streamTimers = new Map();
let stream = null;
let lastStreamFullAt = 0;
let streamDownSince = 0;
let streamDownNotified = false;
let streamWasDown = false;
let lastStreamRestartAt = 0;
let catchupTimer = null;
let catchupRetries = 0;
let deferredTimer = null;
let deferredRuns = 0;
let retryTimer = null;
let retryAttempts = 0;
const deepKeys = new Set();

function cfgNow() {
  return loadConfig();
}

function dwsFor() {
  const cfg = cfgNow();
  return createDws({ dwsPath: resolveDwsPath(cfg.dwsPath || ''), profile: cfg.dwsProfile || '' });
}

function agentFor(contact, cfg, runtime) {
  const agentCfg = cfg.agent || {};
  return createHeadlessAgent({
    dshPath: cfg.dshCliPath || runtime.dshPath || '',
    profile: agentCfg.profile || 'headless',
    timeoutSeconds: agentCfg.timeoutSeconds || 120,
    cwd: runtime.workspaces[contact.workspaceId] || runtime.workspaces[String(contact.workspaceId)] || '',
    persona: agentCfg.persona,
    model: runtime.model,
    readOnly: agentCfg.readOnly !== false,
    credentialEnv: readCredentialEnv(path.join(HOME, '.dsh', '.credentials.yaml'), credentialCache),
    replyFormat: cfg.replyFormat === 'text' ? 'text' : 'markdown',
    attachments: cfg.attachments?.enabled === true,
    attachmentMaxCount: cfg.attachments?.maxCount ?? 2,
    renderImages: cfg.render?.enabled === true,
    renderMaxRows: cfg.render?.maxRows ?? 10
  });
}

function buildAdapters(cfg, runtime) {
  const dws = dwsFor();
  const wsCwd = (contact) => runtime.workspaces[contact.workspaceId] || '';
  return {
    async listMessages(contact, sinceMs) {
      const opts = {
        sinceMs,
        limit: cfg.limits?.maxFetchPerPoll ?? 50,
        timeZone: cfg.timeZone || 'Asia/Shanghai'
      };
      if (contact.chatId) return dws.listMentions(contact, opts);
      return dws.listMessages(contact, opts);
    },
    /**
     * 入站图片落盘：pipeline 已经把图片线索（mediaId）挑出来，
     * 这里换成本机路径交给生成器（mediaId 不进 prompt）。
     */
    async prepareImages(messages, contact) {
      const cfgImages = cfg.images || {};
      if (cfgImages.enabled !== true) return messages;
      return prepareImageMessages(messages, {
        download: (args) => dws.downloadMedia(args),
        dir: path.join(DIR, 'media'),
        chatId: contact?.chatId || '',
        maxCount: cfgImages.maxCount ?? 2,
        maxBytes: cfgImages.maxBytes ?? 10 * 1024 * 1024,
        keepDays: cfgImages.keepDays ?? 1
      });
    },
    async generate({ contact, messages, sessionId }) {
      const agent = agentFor(contact, cfg, runtime);
      const deep = deepKeys.has(contactKey(contact));
      const first = await agent.generate({ contact, messages, sessionId, deep, maxLookups: deep ? 20 : 8 });
      const text = String(first?.error || '');
      if (!first.ok && sessionId && /was recorded in|session .*not .*same/i.test(text)) {
        return agent.generate({ contact, messages, sessionId: '', deep, maxLookups: deep ? 20 : 8 });
      }
      return first;
    },
    async send(contact, text, idempotencyKey, via = 'auto') {
      // 代答的两条发送路径（auto 直发 / confirm 人工确认）也走统一台账。
      return deliver({
        store,
        intent: 'reply',
        via,
        contact: contact?.name || contact?.groupName || '未知收件人',
        kind: contact?.chatId ? 'group' : 'direct',
        target: contact,
        text,
        send: () => dws.sendMessage(contact, text, { aiTag: false, idempotencyKey })
      });
    },
    async sendFile(contact, filePath, idempotencyKey) {
      return dws.sendFile(contact, filePath, { aiTag: false, idempotencyKey });
    },
    attachmentScope(contact) {
      const roots = [wsCwd(contact), DIR, path.join(DIR, 'outbox')].filter(Boolean);
      return { roots: [...new Set(roots)], baseDir: wsCwd(contact) || DIR };
    },
    async renderSpec(spec) {
      return renderToPng(spec, {
        pythonPath: cfg.render?.pythonPath || '',
        outDir: path.join(DIR, 'outbox'),
        width: cfg.render?.width || 960
      });
    }
  };
}

function groupTargets(cfg) {
  return (cfg.groups || []).map((g) => ({
    name: `群「${g.name}」`,
    groupName: g.name,
    chatId: g.chatId,
    workspaceId: g.workspaceId,
    autoReply: g.autoReply === true
  }));
}

const groupTitles = new Map();

/** 未知群的群名：先用进程内缓存，再问一次 dws；拿不到就用会话 id 兜底。 */
async function resolveGroupTitle(chatId) {
  if (groupTitles.has(chatId)) return groupTitles.get(chatId);
  try {
    const info = await dwsFor().getConversationInfo(chatId);
    if (info?.ok && info.title) {
      groupTitles.set(chatId, info.title);
      return info.title;
    }
  } catch { /* 拿不到名字不影响处理 */ }
  return '';
}

/** 名单外的群：用默认工作区 + 群名，拼一个和名单群同构的目标。 */
async function buildAdhocGroup(cfg, chatId) {
  const id = String(chatId || '');
  if (!id) return null;
  const known = (cfg.groups || []).find((g) => String(g.chatId || '') === id);
  const title = known?.name || (await resolveGroupTitle(id));
  const workspaceId = known?.workspaceId
    || cfg.groupDefaultWorkspaceId
    || (cfg.groups || [])[0]?.workspaceId
    || (cfg.contacts || [])[0]?.workspaceId
    || '';
  const name = title || `会话${id.slice(-8)}`;
  return { name: `群「${name}」`, groupName: name, chatId: id, workspaceId, autoReply: false };
}

/**
 * 确认/丢弃/深挖的目标解析：先认名单，再认 state 里已经生成的草稿。
 * groupScope=all 时名单外的群只存在于草稿里，chatId 也不在配置里：
 * 新草稿直接带 chatId，旧草稿没存就按群名回查一次。
 */
async function resolveDraftTarget(cfg, contact, entry) {
  const named = (cfg.contacts || []).find((c) => c.name === contact)
    || groupTargets(cfg).find((g) => g.name === contact || g.groupName === contact);
  if (named) return { target: named, key: contactKey(named), adhoc: false };
  if (!entry) return null;
  const name = String(entry.contact || contact);
  const groupName = String(entry.groupName || name.replace(/^群「/, '').replace(/」$/, ''));
  const target = {
    name,
    groupName,
    chatId: String(entry.chatId || ''),
    workspaceId: '',
    autoReply: false
  };
  if (!target.chatId && groupName) {
    const res = await dwsFor().resolveGroup(groupName).catch(() => null);
    const list = res?.ok ? res.candidates || [] : [];
    const hit = list.find((g) => String(g.name || '') === groupName) || (list.length === 1 ? list[0] : null);
    if (hit?.chatId) target.chatId = hit.chatId;
  }
  return { target, key: String(entry.key || contactKey(target)), adhoc: true };
}

/** 跑一轮；only 用于订阅事件只跑命中的那个会话。 */
async function runOneCycle(reason = 'auto', only = null) {
  if (running) return { ok: false, error: '上一轮还在跑' };
  const cfg = cfgNow();
  if (!cfg.enabled) return { ok: false, error: '插件未启用' };
  if (store.isPaused()) return { ok: false, error: '已急停' };

  let contacts = cfg.contacts || [];
  let groups = groupTargets(cfg);
  const adhoc = only?.type === 'group-adhoc';
  if (only?.type === 'dm') {
    contacts = contacts.filter((c) => contactKey(c) === only.key);
    groups = [];
  } else if (only?.type === 'group') {
    groups = groups.filter((g) => contactKey(g) === only.key);
    contacts = [];
  } else if (adhoc) {
    contacts = [];
    groups = [];
  }
  if (!adhoc && contacts.length === 0 && groups.length === 0) {
    return { ok: false, error: `没匹配到目标：${only?.key || '（空名单）'}` };
  }

  running = true;
  lastRunAt = Date.now();
  const at = new Date(lastRunAt).toISOString();
  try {
    const state = store.load();
    const runtime = loadRuntime();
    const adapters = buildAdapters(cfg, runtime);
    const logger = { info: log, warn, error: warn };
    const now = lastRunAt;

    if (adhoc) {
      const target = await buildAdhocGroup(cfg, only.chatId);
      if (!target) return { ok: false, error: `群信息拿不到：${only.chatId}` };
      groups = [target];
    }

    // 全群扫描已经把消息抓回来了：直接喂给 pipeline，别再按 15 分钟窗口重抓一次
    if (Array.isArray(only?.messages) && only.messages.length > 0) {
      adapters.listMessages = async () => ({ ok: true, messages: only.messages });
    }

    const emptySummary = () => ({
      skippedReason: null, contacts: 0, fetched: 0, fresh: 0,
      drafts: [], confirms: [], sent: [], blocked: [], deferred: [], skipped: [], errors: []
    });
    // 每轮顺手清掉过期的入站图片（没有新图时 prepareImages 不会被调用，不能只靠它清）
    try {
      cleanupMedia(path.join(DIR, 'media'), { keepDays: cfg.images?.keepDays ?? 1 });
    } catch { /* 清理失败不影响本轮 */ }

    // 群事件只跑群：别把整份私聊名单也拉一遍，也别让"名单为空"污染 skippedReason
    const summary = contacts.length > 0
      ? await runCycle({ config: { ...cfg, contacts }, state, store, adapters, now, logger })
      : emptySummary();
    let merged = summary;
    if (groups.length > 0) {
      const groupSummary = await runCycle({
        config: { ...cfg, mode: cfg.groupMode || 'confirm', contacts: groups },
        state, store, adapters, now, logger
      });
      merged = {
        ...summary,
        contacts: summary.contacts + groupSummary.contacts,
        fetched: summary.fetched + groupSummary.fetched,
        fresh: summary.fresh + groupSummary.fresh,
        drafts: [...summary.drafts, ...groupSummary.drafts],
        confirms: [...summary.confirms, ...groupSummary.confirms],
        sent: [...summary.sent, ...groupSummary.sent],
        blocked: [...summary.blocked, ...groupSummary.blocked],
        deferred: [...summary.deferred, ...groupSummary.deferred],
        skipped: [...summary.skipped, ...groupSummary.skipped],
        errors: [...summary.errors, ...groupSummary.errors],
        skippedReason: summary.skippedReason || groupSummary.skippedReason
      };
    }

    // 模型说"查不到、需要深挖"：不产出草稿，转成待你授权的项
    for (const [key, entry] of Object.entries(state.confirm || {})) {
      const matches = String(entry?.reply || '').match(/\[\[ESCALATE:\s*([^\]]*)\]\]/);
      if (!matches) continue;
      const reason = matches[1].trim() || '需要更多资料';
      state.escalations = state.escalations || {};
      state.escalations[key] = {
        key,
        contact: entry.contact,
        reason,
        messages: entry.messages || [],
        createdAt: new Date().toISOString()
      };
      delete state.confirm[key];
      state.stats.drafts = Math.max(0, Number(state.stats.drafts || 0) - 1);
      store.audit(state, { contact: entry.contact, action: 'escalate', reason });
      log(`[escalate] ${entry.contact}：${reason}`);
    }

    const { health, alert } = advanceHealth(state.health || emptyHealth(), {
      failed: cycleFailed(merged),
      now
    });
    state.health = health;
    if (alert) {
      const message = notifyHealth(alert, health, logger);
      store.audit(state, {
        contact: '插件',
        action: alert === 'outage' ? 'alert' : 'recovered',
        stage: 'health',
        error: message
      });
    }

    const compact = {
      at,
      reason,
      skippedReason: merged.skippedReason || null,
      contacts: merged.contacts,
      fetched: merged.fetched,
      fresh: merged.fresh,
      drafts: merged.drafts.length,
      confirms: merged.confirms.length,
      sent: merged.sent.length,
      blocked: merged.blocked.length,
      skipped: merged.skipped.length,
      deferred: merged.deferred.length,
      errors: merged.errors.length,
      consecutiveFailures: health.consecutiveFailures,
      backoffUntil: health.backoffUntil || 0
    };
    state.lastCycle = compact;
    store.save(state);
    lastSummary = merged;
    // 没有定时轮询之后，这两类「等下一轮」必须有人接着跑，否则会一直悬着：
    // 合并窗口把消息留在 pending、生成失败把 pending 留着重试。
    if (merged.deferred.length > 0) scheduleDeferredRun();
    else deferredRuns = 0;
    scheduleGenerateRetry(merged);
    // 全群模式：完整一轮结束后再扫一次所有群的 @我（只有一次跨群调用）
    if (!only && cfg.groupScope === 'all') scheduleGroupDiscovery(1_500);
    log('一轮完成：', JSON.stringify(compact));
    return { ok: true, cycle: compact };
  } catch (err) {
    warn('周期异常：', err.message);
    return { ok: false, error: err.message };
  } finally {
    running = false;
  }
}

function matchStreamTarget(hints, kind) {
  const cfg = cfgNow();
  return resolveStreamTarget({
    kind,
    hints,
    groups: groupTargets(cfg),
    contacts: cfg.contacts || [],
    groupScope: cfg.groupScope === 'all' ? 'all' : 'list'
  });
}

function scheduleStreamRun(target, attempts = 0) {
  const cfg = cfgNow();
  const key = target?.key || '*';
  if (key === '*' && Date.now() - lastStreamFullAt < 60_000) return;
  const existing = streamTimers.get(key);
  if (existing) clearTimeout(existing);
  const delay = Math.max(0, (cfg.mergeWindowSeconds || 0) * 1000);
  const timer = setTimeout(async () => {
    streamTimers.delete(key);
    if (key === '*') lastStreamFullAt = Date.now();
    const result = await runOneCycle('stream', target).catch((err) => ({ ok: false, error: err.message }));
    // 事件撞上正在跑的一轮（比如全群补抓）：稍后补跑，别把这条事件丢了
    if (!result.ok && /上一轮/.test(result.error || '') && attempts < 3) {
      setTimeout(() => scheduleStreamRun(target, attempts + 1), 15_000).unref?.();
    }
  }, delay);
  timer.unref?.();
  streamTimers.set(key, timer);
}

async function recordInboxEvent(event, cfg) {
  if (cfg.chatInboxEnabled !== true || !cfg.enabled || store.isPaused()) return;
  const message = readIncomingChat(event, cfg);
  if (!message) return;
  if (message.target.kind === 'group') {
    const id = message.target.chatId;
    message.target.name = groupTargets(cfg).find((group) => group.chatId === id)?.groupName
      || await resolveGroupTitle(id) || `群聊 · ${id.slice(-6)}`;
  }
  if (!store.isPaused()) rememberChatMessage(store, message);
}

function startStream() {
  const cfg = cfgNow();
  if (cfg.streamEnabled === false) {
    log('订阅已关闭：不再自动收消息（只保留手动检查）');
    return;
  }
  stream = createEventStream({
    dwsPath: resolveDwsPath(cfg.dwsPath || ''),
    profile: cfg.dwsProfile || '',
    logger: (msg) => log(msg),
    onState: (state) => {
      const previous = new Map((streamState.sources || []).map((s) => [s.kind, s]));
      streamState = state;
      writeHeartbeat({ stream: streamState });

      // 整体断过（进程重启 / 断网）再回到 ready：断档期间的事件不会补推，补一轮。
      if (!state.ready) {
        streamWasDown = true;
      } else if (streamWasDown) {
        streamWasDown = false;
        scheduleCatchup('stream-recovered');
      }

      // 单个订阅真断过（degraded/reconnecting）再回到 connected：补一轮。
      // idle→connected 是 dws 的正常空闲重连，不触发，避免变回"每 15 分钟全量抓一遍"。
      for (const source of state.sources || []) {
        const before = previous.get(source.kind) || {};
        const transportNow = source.transport?.state || '';
        const transportBefore = before.transport?.state || '';
        if (transportNow === 'connected' && (transportBefore === 'degraded' || transportBefore === 'reconnecting')) {
          scheduleCatchup('stream-recovered');
          break;
        }
      }
    },
    onEvent: ({ kind, hints, raw }) => {
      const cfg = cfgNow();
      void recordInboxEvent({ kind, raw }, cfg).catch((err) => warn('[inbox] 记录入站失败', err));
      const target = matchStreamTarget(hints, kind);
      if (target) {
        log(`[stream] ${kind} → ${target.type}:${target.key} (conv=${hints.conversationId || '-'} sender=${hints.senderId || '-'})`);
      } else if (hints.conversationId || hints.senderId) {
        // AI 代答名单只影响生成，不影响 Pulse 记录这条来信。
        return;
      } else {
        // 连字段都认不出：打原始事件，同时跑一次全量兜底
        let dump = '';
        try {
          dump = JSON.stringify(raw).slice(0, 1500);
        } catch {
          dump = String(raw).slice(0, 1500);
        }
        log(`[stream-raw] ${kind} 未匹配到会话 conv=${hints.conversationId || '-'} sender=${hints.senderId || '-'} raw=${dump}`);
      }
      scheduleStreamRun(target);
    }
  });
  stream.start();
  log('订阅已启动');
}

/**
 * 断档补一轮：只在启动/订阅恢复后触发，没有定时器，不是轮询。
 * 抓取本身会按每个会话的 lastFetchAt 回看，见 pipeline.js。
 */
function scheduleCatchup(reason) {
  if (catchupTimer) return;
  // 刚跑过一轮（启动/事件/手动）就不用重复抓
  if (Date.now() - lastRunAt < 60_000) return;
  const delay = Math.max(3_000, (cfgNow().mergeWindowSeconds || 0) * 1000);
  catchupTimer = setTimeout(async () => {
    catchupTimer = null;
    const result = await runOneCycle(reason).catch((err) => ({ ok: false, error: err.message }));
    if (result.ok) {
      catchupRetries = 0;
    } else if (/上一轮/.test(result.error || '') && catchupRetries < 3) {
      // 补抓撞上正在跑的一轮：等它结束再试，最多 3 次
      catchupRetries += 1;
      setTimeout(() => scheduleCatchup(reason), 30_000).unref?.();
    }
  }, delay);
  catchupTimer.unref?.();
}

function restartStream() {
  try { stream?.stop?.(); } catch { /* 旧连接可能已经死了 */ }
  stream = null;
  streamState = { ready: false, degraded: false, sources: [] };
  writeHeartbeat({ stream: streamState });
  startStream();
}

/**
 * 合并窗口把消息留在 pending：窗口过去后再跑一次。
 * 没有定时轮询之后，这一步没人做就会「收到了但永远不发」。
 */
function scheduleDeferredRun() {
  if (deferredTimer) return;
  if (deferredRuns >= 3) return; // 兜底：窗口反复判定不通过时不要再空转
  deferredRuns += 1;
  const delay = Math.max(3_000, (cfgNow().mergeWindowSeconds || 0) * 1000 + 1_000);
  deferredTimer = setTimeout(() => {
    deferredTimer = null;
    runOneCycle('merge-window').catch((err) => warn('合并窗口补跑失败：', err.message));
  }, delay);
  deferredTimer.unref?.();
}

/** 生成失败（模型超时等）：消息还在 pending，退避重试，最多 3 次。 */
function scheduleGenerateRetry(summary) {
  const failed = (summary.errors || []).some((e) => e.stage === 'generate' || e.stage === 'unexpected');
  if (!failed) {
    retryAttempts = 0;
    return;
  }
  if (retryTimer || retryAttempts >= 3) return;
  retryAttempts += 1;
  const delay = 60_000 * retryAttempts;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    runOneCycle('retry').catch((err) => warn('生成重试失败：', err.message));
  }, delay);
  retryTimer.unref?.();
  warn(`[retry] 生成失败，${Math.round(delay / 1000)}s 后重试（第 ${retryAttempts} 次）`);
}

let discoveryTimer = null;

/**
 * 全群 @我 的发现窗口：从上次全群扫描继续，断档（重启/断流）按 maxBackfill 封顶。
 * 第一次没有记录时只看 initialLookback，避免把几天前的 @我 翻出来生成过期草稿。
 */
function groupDiscoverySince(state, cfg, now) {
  const anchor = Number(state.lastGroupFetchAt) || (now - (cfg.initialLookbackSeconds || 900) * 1000);
  const overlap = Math.max(0, (cfg.overlapSeconds || 0) * 1000);
  const floor = now - (cfg.maxBackfillSeconds || 86400) * 1000;
  return Math.max(anchor - overlap, floor);
}

/**
 * 全群 @我 扫描：一次跨群 list-mentions，把命中的群逐个走正常代答流程。
 * 只做一次调用，群里 @我 的概率很低，不需要按会话轮询。
 */
async function discoverAllGroupMentions(reason = 'discover') {
  const cfg = cfgNow();
  if (cfg.groupScope !== 'all' || cfg.enabled === false || store.isPaused()) {
    return { ok: false, error: '未启用全群模式' };
  }
  if (running) {
    scheduleGroupDiscovery(30_000);
    return { ok: false, error: '上一轮还在跑' };
  }
  const now = Date.now();
  const state = store.load();
  const sinceMs = groupDiscoverySince(state, cfg, now);
  const res = await dwsFor().listMentions({}, {
    sinceMs,
    limit: 100,
    timeZone: cfg.timeZone || 'Asia/Shanghai',
    now
  });
  if (!res.ok) {
    warn('全群 @我 发现失败：', res.error?.message);
    return { ok: false, error: res.error?.message };
  }
  const byChat = new Map();
  for (const message of res.messages) {
    const chatId = String(message.chatId || '');
    if (!chatId) continue;
    if (!byChat.has(chatId)) byChat.set(chatId, []);
    byChat.get(chatId).push(message);
  }
  if (byChat.size > 0) log(`[discover] 全群 @我：${byChat.size} 个会话有你`);
  let failed = 0;
  for (const [chatId, messages] of byChat) {
    const result = await runOneCycle(reason, {
      type: 'group-adhoc', chatId, key: `g-${chatId.slice(-8)}`, messages
    });
    if (!result.ok) failed += 1;
  }
  // 有群没处理成功就不推进窗口，否则那几条消息会被下一次扫描跳过
  const latest = store.load();
  if (failed === 0) latest.lastGroupFetchAt = now;
  store.save(latest);
  if (failed > 0) scheduleGroupDiscovery(60_000);
  return { ok: failed === 0, groups: byChat.size, failed };
}

function scheduleGroupDiscovery(delayMs = 1_500) {
  if (discoveryTimer) return;
  discoveryTimer = setTimeout(() => {
    discoveryTimer = null;
    discoverAllGroupMentions('discover').catch((err) => warn('全群 @我 发现异常：', err.message));
  }, delayMs);
  discoveryTimer.unref?.();
}

const WATCHDOG_INTERVAL_MS = 15_000;
const STREAM_RESTART_AFTER_MS = 2 * 60_000;
const STREAM_RESTART_MIN_MS = 2 * 60_000;
const STREAM_RESTART_MAX_MS = 30 * 60_000;
const STREAM_ALERT_AFTER_MS = 10 * 60_000;
let streamRestartGapMs = STREAM_RESTART_MIN_MS;

/**
 * 纯订阅模式：没有任何定时抓取。看门狗只负责「订阅死了要知道、要自己拉起来」。
 * 不轮询意味着断流期间的事件不会补推 —— 所以必须喊人，不能悄悄失效。
 */
function startWatchdog() {
  const timer = setInterval(() => {
    const cfg = cfgNow();
    if (cfg.streamEnabled === false) return;
    if (streamState.ready) {
      streamDownSince = 0;
      streamRestartGapMs = STREAM_RESTART_MIN_MS;
      if (streamDownNotified) {
        streamDownNotified = false;
        log('[stream] 订阅已恢复');
        showNotification('钉钉代答', '订阅已恢复，新消息会继续代答');
      }
      return;
    }
    if (!streamDownSince) streamDownSince = Date.now();
    const downMs = Date.now() - streamDownSince;
    if (downMs >= STREAM_RESTART_AFTER_MS && Date.now() - lastStreamRestartAt >= streamRestartGapMs) {
      lastStreamRestartAt = Date.now();
      streamRestartGapMs = Math.min(STREAM_RESTART_MAX_MS, streamRestartGapMs * 2);
      warn(`[stream] 已 ${Math.round(downMs / 1000)}s 未就绪，重启订阅（下次最快 ${Math.round(streamRestartGapMs / 60_000)} 分钟）`);
      restartStream();
    }
    if (downMs >= STREAM_ALERT_AFTER_MS && !streamDownNotified) {
      streamDownNotified = true;
      warn('[stream] 订阅断开超过 10 分钟，期间不会自动回复');
      showNotification('钉钉代答', '订阅连接已断开，期间不会自动回复；正在后台重试');
    }
  }, WATCHDOG_INTERVAL_MS);
  timer.unref?.();
}

// ---------- HTTP ----------
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 256 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

let inboxIdentity = null;
let inboxIdentityAt = 0;
const sendingChat = new Set();

async function inboxSelfIds(dws, cfg) {
  if (Date.now() - inboxIdentityAt > 300_000 || !inboxIdentity) {
    const identity = await dws.whoAmI();
    if (identity.ok) {
      inboxIdentity = identity.user;
      inboxIdentityAt = Date.now();
    }
  }
  return [cfg.selfUserId, inboxIdentity?.openDingTalkId, inboxIdentity?.userId];
}

async function handleInboxApi(route, req, res) {
  const host = req.headers.host || '';
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '请使用 POST' });
  if (!/^(127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host) || req.headers.origin || req.headers['sec-fetch-site'] === 'cross-site') {
    return sendJson(res, 403, { ok: false, error: '此接口仅供本机 Pulse 使用' });
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return sendJson(res, 415, { ok: false, error: '请提交 JSON' });
  }
  const cfg = cfgNow();
  const body = await readBody(req);
  const respond = (status, value) => sendJson(res, status, value);
  if (cfg.chatInboxEnabled !== true) return respond(503, { ok: false, error: 'Pulse 聊天收件箱未开启' });
  const dws = dwsFor();

  if (route === '/chat/search') {
    const query = typeof body?.query === 'string' ? body.query.trim() : '';
    if (!query || query.length > 64 || !['direct', 'group'].includes(body?.kind)) {
      return respond(400, { ok: false, error: '请输入 1–64 个字的联系人或群名' });
    }
    const result = await searchChatDirectory(dws, store.load(), query, body.kind);
    return respond(result.ok ? 200 : 502, result);
  }

  const target = normalizeChatTarget(body?.target);
  if (!target) return respond(400, { ok: false, error: '请从搜索结果选择收件人' });
  if (route === '/chat/history') {
    const [found, selfIds] = await Promise.all([dws.listMessages(target, { limit: 30 }), inboxSelfIds(dws, cfg)]);
    if (!found.ok) return respond(502, { ok: false, error: '读取钉钉会话失败；已收到的消息仍然可见' });
    return respond(200, { ok: true, messages: formatChatHistory(found.messages, target, selfIds, cfg.timeZone), partial: found.partial });
  }

  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
  const limits = proactiveLimits(cfg);
  if (!limits.enabled) return respond(403, { ok: false, error: '主动发送已关闭' });
  if (!text || text.length > limits.maxChars || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    return respond(400, { ok: false, error: `请填写 1–${limits.maxChars} 字的正文并确认收件人` });
  }

  // v0.13：这条通道也是出站口子（Pulse 能点、agent 也能 curl），与主动发送共用同一套门禁。
  if (store.isPaused()) {
    return respond(423, { ok: false, error: '已急停：所有钉钉出站（含主动发送）都已暂停' });
  }
  if (target.kind === 'direct' && !limits.allowOutsideRoster && !isInRoster(cfg, target)) {
    return respond(403, {
      ok: false,
      error: `「${target.name}」不在代答名单里；请先把 TA 加入代答名单，或在设置里打开 proactive.allowOutsideRoster`
    });
  }
  const budget = sendBudget(store, cfg);
  if (!budget.ok) return respond(429, { ok: false, error: budget.error });
  const guardLevel = guardLevelFor('pulse', limits, cfg);
  let bodyText = text;
  let guardHits = [];
  if (guardLevel !== 'off') {
    const guarded = guardReply(text, { ...cfg.guard, maxChars: limits.maxChars, mode: guardLevel });
    if (!guarded.ok) {
      return respond(400, { ok: false, error: `出站护栏拦下了这条消息：${guarded.reason}` });
    }
    bodyText = guarded.text;
    guardHits = guarded.hits || [];
  }
  // 长文字结构化；聊天收件箱发的是纯文本，用 • 分点
  const laidOut = formatOutbound(bodyText, { mode: 'text', ...(cfg.format || {}) });
  bodyText = laidOut.text;

  const localId = `pulse:${requestId}`;
  const previous = (store.load().chatInbox || []).find((message) => message.requestId === requestId);
  if (previous) return chatTargetKey(previous.target) === chatTargetKey(target) && previous.text === text
    ? respond(200, { ok: true, message: previous }) : respond(409, { ok: false, error: '该发送请求已使用' });
  if (sendingChat.has(requestId)) return respond(409, { ok: false, unknown: true, error: '这条消息仍在等待钉钉回执' });

  sendingChat.add(requestId);
  try {
    const sent = await deliver({
      store,
      intent: 'proactive',
      via: 'pulse',
      contact: target.name,
      kind: target.kind,
      target,
      text: bodyText,
      guard: { level: guardLevel, hits: guardHits },
      send: () => dws.sendChatText(target, bodyText, localId),
      mutate: (state) => noteSend(state, {
        ts: Date.now(), key: `pulse:${requestId}`, contact: target.name, via: 'pulse-chat'
      })
    });
    if (!sent.ok) {
      const knownFailure = sent.error?.notSent === true;
      warn(`[inbox] 发送${knownFailure ? '被拒绝' : '未能确认'} request=${requestId} code=${sent.error?.code ?? 'unknown'}`);
      return respond(502, { ok: false, unknown: !knownFailure,
        error: knownFailure ? sent.error.message : '无法确认这条消息是否送达，请先到钉钉核对，不要重复发送' });
    }
    const receipt = sent.json?.receipt || sent.json?.result || sent.json;
    const deliveredId = receipt?.openMessageId || receipt?.open_message_id || receipt?.messageId || receipt?.message_id;
    const message = { id: deliveredId || localId, requestId, target, text: bodyText, direction: 'out', atMs: Date.now() };
    const state = store.load();
    (state.chatInbox ||= []).push(message);
    state.stats.proactive = (state.stats.proactive || 0) + 1;
    store.audit(state, {
      contact: target.name,
      action: 'proactive',
      stage: 'pulse-chat',
      via: 'pulse',
      reply: bodyText,
      chars: bodyText.length,
      guard: { level: guardLevel, hits: guardHits }
    });
    store.save(state);
    return respond(200, { ok: true, message });
  } finally {
    sendingChat.delete(requestId);
  }
}

function startHttp() {
  const server = http.createServer(async (req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && url === '/health') {
      return sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: VERSION,
        startedAt,
        stream: streamState,
        chatInboxEnabled: cfgNow().chatInboxEnabled === true,
        lastCycle: store.load().lastCycle || null
      });
    }
    // 统一出站台账（runner 是 state 的唯一写者，直接读内存目录：Pulse / 排查脚本都打这里）
    if (req.method === 'GET' && url === '/outbound') {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const state = store.load();
      return sendJson(res, 200, {
        ok: true,
        entries: recentOutbound(state, {
          since: urlObj.searchParams.get('since') || 0,
          limit: Number(urlObj.searchParams.get('limit') || 50)
        }),
        stats: {
          outbound: Number(state.stats?.outbound) || 0,
          outboundErrors: Number(state.stats?.outboundErrors) || 0,
          sent: Number(state.stats?.sent) || 0,
          proactive: Number(state.stats?.proactive) || 0,
          proactiveErrors: Number(state.stats?.proactiveErrors) || 0
        }
      });
    }
    if (['/chat/search', '/chat/history', '/chat/send'].includes(url)) {
      try { return await handleInboxApi(url, req, res); }
      catch (err) {
        warn('[inbox] 请求执行失败', err);
        const sending = url === '/chat/send';
        return sendJson(res, 500, { ok: false, unknown: sending,
          error: sending ? '无法确认发送结果，请先在钉钉核对' : '钉钉服务暂时不可用' });
      }
    }
    if (req.method === 'POST' && url === '/confirm') {
      const body = await readBody(req);
      const contact = String(body.contact || '');
      const action = body.action === 'discard' ? 'discard' : 'send';
      const text = typeof body.text === 'string' ? body.text : undefined;
      if (!contact) return sendJson(res, 400, { ok: false, error: '缺少 contact' });
      const cfg = cfgNow();
      const state = store.load();
      const entry = Object.values(state.confirm || {}).find((e) => String(e?.contact || '') === contact);
      const resolved = await resolveDraftTarget(cfg, contact, entry);
      if (!resolved) return sendJson(res, 404, { ok: false, error: `没找到联系人/群：${contact}` });

      const { target, key } = resolved;
      try {
        let result;
        if (action === 'send') {
          const { confirmAndSend } = await import('../lib/core/pipeline.js');
          result = await confirmAndSend({ state, store, adapters: buildAdapters(cfg, loadRuntime()), key, contact: target, text });
        } else {
          const { discardConfirm } = await import('../lib/core/pipeline.js');
          result = discardConfirm({ state, store, key });
        }
        store.save(state);
        return sendJson(res, 200, result.ok ? { ok: true, edited: Boolean(text) } : { ok: false, error: result.error });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url === '/send') {
      // 主动发送：设置页「主动发送」卡片 / agent 工具 dingtalk_self_send 都打这里。
      // 发送与 state 写入都在本进程，保持「state.json 唯一写者」不变。
      const body = await readBody(req);
      const cfg = cfgNow();
      try {
        const result = await sendProactive({ config: cfg, dws: dwsFor(), store, payload: body });
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url === '/escalate') {
      const body = await readBody(req);
      const contactName = String(body.contact || '');
      const cfg = cfgNow();
      const state = store.load();
      const escEntry = Object.values(state.escalations || {}).find((e) => String(e?.contact || '') === contactName);
      const resolved = await resolveDraftTarget(cfg, contactName, escEntry);
      if (!resolved) return sendJson(res, 404, { ok: false, error: `没找到联系人/群：${contactName}` });
      const { target, key, adhoc } = resolved;
      const esc = (state.escalations || {})[key];
      if (!esc) return sendJson(res, 400, { ok: false, error: '没有待授权的深挖项' });
      if (adhoc && !target.chatId) {
        return sendJson(res, 400, { ok: false, error: '名单外的群解析不到会话 ID，无法继续深挖' });
      }

      // 把原消息放回 pending，复用整套生成/护栏/确认流程，只是这次给足预算
      state.pending = state.pending || {};
      state.pending[key] = (esc.messages || []).map((m, i) => ({
        messageId: m.messageId || `esc-${Date.now()}-${i}`,
        text: m.text,
        createTime: m.createTime || Date.now(),
        senderId: m.senderId || '',
        senderOpenId: m.senderOpenId || '',
        senderName: m.senderName || ''
      }));
      delete state.escalations[key];
      store.save(state);

      deepKeys.add(key);
      try {
        const result = await runOneCycle('escalate', adhoc
          ? { type: 'group-adhoc', chatId: target.chatId, key }
          : { type: target.chatId ? 'group' : 'dm', key });
        return sendJson(res, 200, result.ok ? { ok: true, cycle: result.cycle } : { ok: false, error: result.error });
      } finally {
        deepKeys.delete(key);
      }
    }
    if (req.method === 'POST' && url === '/pause') {
      const body = await readBody(req);
      store.setPaused(body.paused === true);
      return sendJson(res, 200, { ok: true, paused: store.isPaused() });
    }
    if (req.method === 'POST' && url === '/cycle') {
      const result = await runOneCycle('manual');
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { ok: false, error: `未知端点：${req.method} ${url}` });
  });
  server.listen(PORT, '127.0.0.1', () => log(`HTTP 就绪：http://127.0.0.1:${PORT}`));
  return server;
}

// ---------- 单实例 ----------
function alreadyRunning() {
  const hb = readJson(HEARTBEAT_PATH);
  if (!hb || hb.pid === process.pid) return false;
  try {
    process.kill(hb.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--status')) {
    const hb = readJson(HEARTBEAT_PATH);
    console.log(JSON.stringify({ heartbeat: hb, lastCycle: store.load().lastCycle }, null, 2));
    return;
  }
  if (args.includes('--once')) {
    const result = await runOneCycle('manual');
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (alreadyRunning()) {
    warn('已有 runner 在跑，退出');
    process.exit(0);
  }

  startHttp();
  writeHeartbeat({ stream: streamState });
  startStream();
  startWatchdog();

  const beat = setInterval(() => writeHeartbeat({ stream: streamState }), HEARTBEAT_MS);
  beat.unref?.();

  const shutdown = () => {
    log('收到退出信号，清理中');
    try { stream?.stop?.(); } catch { /* ignore */ }
    for (const t of streamTimers.values()) clearTimeout(t);
    writeHeartbeat({ ok: false, stoppedAt: new Date().toISOString() });
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  log(`runner 启动：v${VERSION} pid=${process.pid} port=${PORT}`);
  // 启动先跑一轮，别等兜底间隔
  runOneCycle('startup').catch((err) => warn('启动轮失败：', err.message));
}

main().catch((err) => {
  warn('runner 启动失败：', err);
  process.exit(1);
});
