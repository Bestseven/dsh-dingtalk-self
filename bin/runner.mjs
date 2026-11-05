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
import { contactKey } from '../lib/core/policy.js';
import { createEventStream } from '../lib/core/stream.js';
import { createHeadlessAgent } from '../lib/agents/headless.js';
import { advanceHealth, cycleFailed, emptyHealth, inBackoff } from '../lib/core/health.js';
import { notifyHealth } from '../lib/core/notify.js';
import { renderToPng } from '../lib/core/render.js';
import { readCredentialEnv } from '../lib/core/credentials.js';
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
    async send(contact, text, idempotencyKey) {
      return dws.sendMessage(contact, text, { aiTag: false, idempotencyKey });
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

/** 跑一轮；only 用于订阅事件只跑命中的那个会话。 */
async function runOneCycle(reason = 'auto', only = null) {
  if (running) return { ok: false, error: '上一轮还在跑' };
  const cfg = cfgNow();
  if (!cfg.enabled) return { ok: false, error: '插件未启用' };
  if (store.isPaused()) return { ok: false, error: '已急停' };

  let contacts = cfg.contacts || [];
  let groups = groupTargets(cfg);
  if (only && only.key) {
    if (only.type === 'group') groups = groups.filter((g) => contactKey(g) === only.key);
    else contacts = contacts.filter((c) => contactKey(c) === only.key);
    if (contacts.length === 0 && groups.length === 0) {
      return { ok: false, error: `没匹配到目标：${only.key}` };
    }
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

    const summary = await runCycle({ config: { ...cfg, contacts }, state, store, adapters, now, logger });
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
    log('一轮完成：', JSON.stringify(compact));
    return { ok: true, cycle: compact };
  } catch (err) {
    warn('周期异常：', err.message);
    return { ok: false, error: err.message };
  } finally {
    running = false;
  }
}

function matchStreamTarget(hints) {
  const cfg = cfgNow();
  const conv = String(hints?.conversationId || '');
  const sender = String(hints?.senderId || '');
  const group = groupTargets(cfg).find((g) => conv && String(g.chatId || '') === conv);
  if (group) return { type: 'group', key: contactKey(group) };
  const dm = (cfg.contacts || []).find(
    (c) =>
      (sender && (String(c.openDingTalkId || '') === sender || String(c.userId || '') === sender)) ||
      (conv && (String(c.openDingTalkId || '') === conv || String(c.userId || '') === conv))
  );
  if (dm) return { type: 'dm', key: contactKey(dm) };
  return null;
}

function scheduleStreamRun(target) {
  const cfg = cfgNow();
  const key = target?.key || '*';
  if (key === '*' && Date.now() - lastStreamFullAt < 60_000) return;
  const existing = streamTimers.get(key);
  if (existing) clearTimeout(existing);
  const delay = Math.max(0, (cfg.mergeWindowSeconds || 0) * 1000);
  const timer = setTimeout(() => {
    streamTimers.delete(key);
    if (key === '*') lastStreamFullAt = Date.now();
    runOneCycle('stream', target).catch((err) => warn('订阅触发失败：', err.message));
  }, delay);
  timer.unref?.();
  streamTimers.set(key, timer);
}

function startStream() {
  const cfg = cfgNow();
  if (cfg.streamEnabled === false) {
    log('订阅已关闭，纯轮询');
    return;
  }
  stream = createEventStream({
    dwsPath: resolveDwsPath(cfg.dwsPath || ''),
    profile: cfg.dwsProfile || '',
    logger: (msg) => log(msg),
    onState: (state) => {
      streamState = state;
      writeHeartbeat({ stream: streamState });
    },
    onEvent: ({ kind, hints, raw }) => {
      const target = matchStreamTarget(hints);
      if (target) {
        log(`[stream] ${kind} → ${target.type}:${target.key} (conv=${hints.conversationId || '-'} sender=${hints.senderId || '-'})`);
      } else if (hints.conversationId || hints.senderId) {
        // 解析成功但不在监控名单里（机器人通知、非名单联系人）：忽略，不触发全量兜底
        log(`[stream-skip] ${kind} 不在监控名单 conv=${hints.conversationId || '-'} sender=${hints.senderId || '-'}`);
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

function startTicker() {
  const timer = setInterval(async () => {
    const cfg = cfgNow();
    if (!cfg.enabled || running) return;
    if (store.isPaused()) return;
    const pollSeconds = streamState.ready ? (cfg.streamFallbackSeconds ?? 180) : (cfg.pollIntervalSeconds || 60);
    if (Date.now() - lastRunAt < Math.max(10, pollSeconds) * 1000) return;
    if (inBackoff({ backoffUntil: store.load().health?.backoffUntil || 0 }, Date.now())) return;
    await runOneCycle('auto');
  }, 5_000);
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
        lastCycle: store.load().lastCycle || null
      });
    }
    if (req.method === 'POST' && url === '/confirm') {
      const body = await readBody(req);
      const contact = String(body.contact || '');
      const action = body.action === 'discard' ? 'discard' : 'send';
      const text = typeof body.text === 'string' ? body.text : undefined;
      if (!contact) return sendJson(res, 400, { ok: false, error: '缺少 contact' });
      const cfg = cfgNow();
      const target =
        (cfg.contacts || []).find((c) => c.name === contact) ||
        groupTargets(cfg).find((g) => g.name === contact || g.groupName === contact);
      if (!target) return sendJson(res, 404, { ok: false, error: `没找到联系人/群：${contact}` });

      const key = contactKey(target);
      const state = store.load();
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
    if (req.method === 'POST' && url === '/escalate') {
      const body = await readBody(req);
      const contactName = String(body.contact || '');
      const cfg = cfgNow();
      const state = store.load();
      const target =
        (cfg.contacts || []).find((c) => c.name === contactName) ||
        groupTargets(cfg).find((g) => g.name === contactName || g.groupName === contactName);
      if (!target) return sendJson(res, 404, { ok: false, error: `没找到联系人/群：${contactName}` });
      const key = contactKey(target);
      const esc = (state.escalations || {})[key];
      if (!esc) return sendJson(res, 400, { ok: false, error: '没有待授权的深挖项' });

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
        const result = await runOneCycle('escalate', { type: target.chatId ? 'group' : 'dm', key });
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
  startTicker();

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
