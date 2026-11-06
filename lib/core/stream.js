/**
 * `dws event +listen-im` 长连接消费者。
 *
 * 为什么要有它：轮询是「每 30 秒把 46 个会话挨个问一遍」，私聊/@我本来是小概率事件，
 * 99% 的轮询都是白问，而且发现延迟 = 轮询间隔。改成推送后延迟是秒级。
 *
 * 设计要点：
 *   · 流只当「触发器」，不负责搬运消息正文：收到事件 → 判断是哪个会话 → 立刻跑一轮
 *     针对该会话的 runCycle（复用现有拉取/去重/生成/确认逻辑，避免第二套解析）。
 *   · 事件字段没有权威文档（实测只到 ready，没收到过真实消息），所以解析必须宽容：
 *     在任意层级找 conversationId / senderId / text 等候选键，找不到就退回全量轮询。
 *   · 单条连接挂了自动重启；连续失败超过上限就标记 degraded，由调度层回退轮询。
 */

import { spawn as nodeSpawn } from 'node:child_process';

const DEFAULT_RESTART_DELAY_MS = 3_000;
const DEFAULT_MAX_RESTARTS = 6;
const MAX_BUFFER_CHARS = 4 * 1024 * 1024;

const CONV_KEYS = ['openConversationId', 'conversationId', 'chatId', 'cid', 'conversation_id'];
const SENDER_KEYS = [
  // 真实字段（dws event schema --flatten 实测）：sender_open_dingtalk_id
  'sender_open_dingtalk_id',
  'senderOpenDingTalkId',
  'sender_user_id',
  'senderId',
  'senderStaffId',
  'openDingTalkId',
  'userId',
  'sender_id'
];
const TEXT_KEYS = ['text', 'content', 'msgContent', 'message', 'body'];
const MSG_ID_KEYS = ['msgId', 'messageId', 'message_id', 'id'];

function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k.toLowerCase()] = v;
  return out;
}

/**
 * 在任意嵌套层级里找第一个命中的候选键。
 * 真实事件可能是 { data: "{json}" } 也可能是扁平字段，这里都覆盖。
 */
export function extractHints(raw, depth = 0) {
  const hints = { conversationId: '', senderId: '', text: '', messageId: '' };
  if (!raw || depth > 5) return hints;

  let obj = raw;
  if (typeof obj === 'string') {
    const s = obj.trim();
    if (!s.startsWith('{') && !s.startsWith('[')) return hints;
    try {
      obj = JSON.parse(s);
    } catch {
      return hints;
    }
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const h = extractHints(item, depth + 1);
      if (h.conversationId || h.senderId || h.text) return h;
    }
    return hints;
  }
  if (typeof obj !== 'object' || obj === null) return hints;

  const flat = lowerKeys(obj);
  // 值可能是字符串、数字，也可能是 { content: '...' } 这种包一层的对象
  const deepString = (value, level) => {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (!value || typeof value !== 'object' || level > 3) return '';
    for (const inner of Object.values(value)) {
      const found = deepString(inner, level + 1);
      if (found) return found;
    }
    return '';
  };
  const pick = (keys) => {
    for (const k of keys) {
      const v = flat[k.toLowerCase()];
      const found = deepString(v, 0);
      if (found) return found;
    }
    return '';
  };

  hints.conversationId = pick(CONV_KEYS);
  hints.senderId = pick(SENDER_KEYS);
  hints.messageId = pick(MSG_ID_KEYS);
  hints.text = pick(TEXT_KEYS);

  if (hints.conversationId || hints.senderId || hints.text) return hints;

  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') {
      const nested = extractHints(value, depth + 1);
      if (nested.conversationId || nested.senderId || nested.text) return nested;
    } else if (typeof value === 'string' && value.trim().startsWith('{')) {
      const nested = extractHints(value, depth + 1);
      if (nested.conversationId || nested.senderId || nested.text) return nested;
    }
  }
  return hints;
}

/** 把一行 stdout 分类：ready 标记 / 事件 JSON / 其它日志。 */
export function classifyLine(line) {
  const text = String(line || '').trim();
  if (!text) return { type: 'empty' };
  // '[event] ready ...' 也是 '[' 开头，必须排在 JSON 分支前面
  if (text.startsWith('[event]')) {
    return { type: 'log', text, ready: /\bready\b/.test(text), connected: /connected/.test(text) };
  }
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      return { type: 'json', value: JSON.parse(text) };
    } catch {
      return { type: 'log', text };
    }
  }
  return { type: 'log', text };
}

/**
 * `[event] transport {"state":"connected","reconnect_count":12}` → 传输层真实状态。
 * dws 自己会重连，这条是唯一能区分「流活着但没消息」和「流已经挂了」的信号。
 */
export function parseTransport(line) {
  const text = String(line || '').trim();
  const match = /^\[event\]\s+transport\s+(\{.*\})$/.exec(text);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    if (!value || typeof value !== 'object') return null;
    return {
      state: String(value.state || ''),
      reconnectCount: Number(value.reconnect_count) || 0
    };
  } catch {
    return null;
  }
}


export function streamArgs(kind, { profile = '' } = {}) {
  const args = ['event', '+listen-im', '--kind', kind, '--duration', '0', '-f', 'ndjson', '-y'];
  return profile ? ['--profile', profile, ...args] : args;
}

/**
 * @param {object} opts
 * @param {string} opts.dwsPath
 * @param {(evt: {kind: string, hints: object, raw: unknown}) => void} opts.onEvent
 * @param {(state: object) => void} [opts.onState]
 * @param {(msg: string) => void} [opts.logger]
 */
export function createEventStream(opts = {}) {
  const {
    dwsPath = 'dws',
    profile = '',
    kinds = ['all-direct', 'at-me'],
    onEvent,
    onState,
    logger = () => {},
    spawn = nodeSpawn,
    restartDelayMs = DEFAULT_RESTART_DELAY_MS,
    maxRestarts = DEFAULT_MAX_RESTARTS
  } = opts;

  let stopped = false;
  let lastEmitAt = 0;
  const sources = kinds.map((kind) => ({
    kind,
    state: 'idle',
    restarts: 0,
    lastEventAt: null,
    transport: null,
    proc: null,
    buffer: ''
  }));

  function snapshot() {
    const ready = sources.some((s) => s.state === 'ready');
    const dead = sources.every((s) => s.state === 'degraded');
    return {
      ready,
      degraded: dead,
      sources: sources.map((s) => ({
        kind: s.kind,
        state: s.state,
        restarts: s.restarts,
        lastEventAt: s.lastEventAt,
        transport: s.transport
          ? { state: s.transport.state, reconnectCount: s.transport.reconnectCount, at: s.transport.at }
          : null
      }))
    };
  }

  function emitState() {
    lastEmitAt = Date.now();
    try {
      onState?.(snapshot());
    } catch (err) {
      logger(`stream 状态回调异常：${err?.message || err}`);
    }
  }

  /** 事件频繁时别每条都写心跳；5 秒一次足够看清「今天有没有在收消息」。 */
  function emitStateThrottled() {
    if (Date.now() - lastEmitAt < 5_000) return;
    emitState();
  }

  function handleLine(source, line) {
    const parsed = classifyLine(line);
    if (parsed.type === 'empty') return;
    if (parsed.type === 'log') {
      const transport = parseTransport(parsed.text);
      if (transport) {
        const previousState = source.transport?.state || '';
        source.transport = { ...transport, at: Date.now() };
        let changed = previousState !== transport.state;
        if (transport.state === 'degraded') {
          if (source.state !== 'degraded') {
            source.state = 'degraded';
            logger(`stream ${source.kind} transport degraded`);
            changed = true;
          }
        } else if (transport.state === 'connected' && source.state !== 'ready') {
          // dws 自己重连成功：及时把 ready 置回来，调度层才能停下来
          source.state = 'ready';
          changed = true;
        }
        // reconnecting/idle 也要上报，runner 才能判断「刚才是真断过、现在回来了」
        if (changed) emitState();
        return;
      }
      if (parsed.ready && source.state !== 'ready') {
        source.state = 'ready';
        logger(`stream ${source.kind} ready`);
        emitState();
      }
      return;
    }
    // JSON：可能是事件，也可能是 CLI 的状态对象
    const hints = extractHints(parsed.value);
    if (!hints.conversationId && !hints.senderId && !hints.text) {
      if (parsed.value && parsed.value.state === 'connected') {
        source.state = 'ready';
        emitState();
      }
      return;
    }
    source.lastEventAt = Date.now();
    source.restarts = 0;
    if (source.state !== 'ready') {
      source.state = 'ready';
      emitState();
    } else {
      emitStateThrottled();
    }
    try {
      onEvent?.({ kind: source.kind, hints, raw: parsed.value });
    } catch (err) {
      logger(`stream 事件处理异常：${err?.message || err}`);
    }
  }

  function start(source) {
    if (stopped) return;
    let child;
    try {
      child = spawn(dwsPath, streamArgs(source.kind, { profile }), {
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      logger(`stream ${source.kind} 启动失败：${err?.message || err}`);
      source.state = 'degraded';
      emitState();
      return;
    }
    source.proc = child;
    source.state = 'starting';
    source.buffer = '';
    emitState();

    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      source.buffer += chunk;
      if (source.buffer.length > MAX_BUFFER_CHARS) source.buffer = source.buffer.slice(-512 * 1024);
      let idx;
      while ((idx = source.buffer.indexOf('\n')) >= 0) {
        const line = source.buffer.slice(0, idx);
        source.buffer = source.buffer.slice(idx + 1);
        handleLine(source, line);
      }
    });
    // dws 的 [event] ready / connected 标记走 stderr，事件正文走 stdout；
    // 两边都按同一套规则解析，避免 ready 永远置不上。
    let errBuffer = '';
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => {
      errBuffer += chunk;
      let idx;
      while ((idx = errBuffer.indexOf('\n')) >= 0) {
        const line = errBuffer.slice(0, idx);
        errBuffer = errBuffer.slice(idx + 1);
        if (!line.trim()) continue;
        const parsed = classifyLine(line);
        // transport 状态行也在 stderr（实测），必须一起交给 handleLine，否则永远读不到 degraded
        if (parsed.type === 'json' || parsed.ready || parseTransport(line)) handleLine(source, line);
        else logger(`stream ${source.kind}: ${line.trim().slice(0, 240)}`);
      }
    });

    const scheduleRestart = (why) => {
      if (stopped) return;
      source.proc = null;
      source.restarts += 1;
      if (source.restarts > maxRestarts) {
        source.state = 'degraded';
        logger(`stream ${source.kind} 连续失败 ${source.restarts} 次，回退轮询：${why}`);
        emitState();
        return;
      }
      source.state = 'restarting';
      emitState();
      const delay = restartDelayMs * Math.min(4, source.restarts);
      const timer = setTimeout(() => start(source), delay);
      timer.unref?.();
    };

    child.on?.('error', (err) => scheduleRestart(err?.message || 'spawn error'));
    child.on?.('exit', (code, signal) => {
      if (stopped) return;
      scheduleRestart(signal ? `signal ${signal}` : `exit ${code}`);
    });
  }

  return {
    start() {
      stopped = false;
      for (const source of sources) start(source);
    },
    stop() {
      stopped = true;
      for (const source of sources) {
        try {
          source.proc?.kill?.('SIGTERM');
        } catch { /* 进程可能已退出 */ }
        source.proc = null;
        source.state = 'stopped';
      }
      emitState();
    },
    state: snapshot
  };
}
