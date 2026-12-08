import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatDingTalkTime, formatIsoWithOffset } from './time.js';

const MAX_BUFFER = 32 * 1024 * 1024;

function run(dwsPath, profile, args, { timeoutMs = 60_000, input } = {}) {
  const full = profile ? ['--profile', profile, ...args] : args;
  return new Promise((resolve) => {
    const child = execFile(dwsPath, full, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        let details;
        if (input !== undefined) {
          try { details = JSON.parse(stdout || stderr)?.error; } catch { /* non-JSON / unknown delivery */ }
        }
        return resolve({
          ok: false,
          error: {
            command: `${dwsPath} ${full.join(' ')}`, code: err.code,
            message: String(details?.message || stderr || err.message || '').trim().slice(0, 1500),
            ...(details?.execution_started === false ? { notSent: true } : {})
          }
        });
      }
      const text = (stdout || '').trim();
      if (!text) return resolve({ ok: false, error: { message: 'dws 返回空输出' } });
      try {
        return resolve({ ok: true, json: JSON.parse(text) });
      } catch {
        const start = text.search(/[[{]/);
        if (start >= 0) {
          try { return resolve({ ok: true, json: JSON.parse(text.slice(start)) }); } catch { /* fallthrough */ }
        }
        return resolve({ ok: false, error: { message: `dws 输出不是 JSON：${text.slice(0, 300)}` } });
      }
    });
    if (input !== undefined) {
      child.stdin?.on('error', () => {}); // The CLI can reject the request before reading stdin.
      child.stdin?.end(input);
    }
  });
}

function isGroupTarget(contact) {
  return Boolean(contact && (contact.chatId || contact.conversationId));
}

function groupId(contact) {
  return String(contact?.chatId || contact?.conversationId || '');
}

/**
 * 宿主 App 从 Finder 启动时 PATH 往往只有 /usr/bin:/bin，找不到 ~/.local/bin 里的 dws。
 * 这里按「显式配置 → DWS_CLI → 常见安装位置 → PATH」解析成绝对路径。
 */
export function resolveDwsPath(explicit = '') {
  const candidates = [];
  if (explicit && explicit !== 'dws') candidates.push(explicit);
  if (process.env.DWS_CLI) candidates.push(process.env.DWS_CLI);
  candidates.push(
    path.join(os.homedir(), '.local', 'bin', 'dws'),
    '/opt/homebrew/bin/dws',
    '/usr/local/bin/dws'
  );
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* 继续找下一个 */ }
  }
  return explicit || 'dws';
}

export function createDws({ dwsPath = 'dws', profile = '', runner } = {}) {
  const resolved = runner ? dwsPath : resolveDwsPath(dwsPath);
  // runner 仅用于测试：直接拿到最终 argv，返回 { ok, json }
  const call = runner
    ? (args, opts) => runner(profile ? ['--profile', profile, ...args] : args, opts)
    : (args, opts) => run(resolved, profile, args, opts);

  return {
    async authStatus() {
      const res = await call(['auth', 'status', '-f', 'json']);
      if (!res.ok) return res;
      return { ok: true, authenticated: res.json?.authenticated === true, raw: res.json };
    },

    async whoAmI() {
      const res = await call(['contact', 'user', 'get-self', '-f', 'json']);
      if (!res.ok) return res;
      const entry = res.json?.result?.[0]?.orgEmployeeModel;
      return { ok: true, user: pickUser(entry || res.json) };
    },

    async resolveContact(keyword) {
      const res = await call(['contact', 'user', 'search', '--query', keyword, '-f', 'json']);
      if (!res.ok) return res;
      const list = pickArray(res.json).map(pickUser).filter((u) => u.userId || u.openDingTalkId);
      return { ok: true, candidates: list };
    },

    /** 按群名搜群（设置页绑定群用）。 */
    async resolveGroup(keyword) {
      const res = await call(['chat', 'search', '--query', keyword, '-f', 'json']);
      if (!res.ok) return res;
      const list = pickArray(res.json).map(pickGroup).filter((g) => g.chatId);
      return { ok: true, candidates: list };
    },

    async searchChatGroups(keyword) {
      const res = await call(['chat', '+chat-search', `--query=${keyword}`, '--page-size=40', '-f', 'json']);
      if (!res.ok || !Array.isArray(res.json?.chats)) return { ok: false };
      return {
        ok: true, partial: res.json.partial === true || res.json.hasMore === true,
        candidates: res.json.chats.map(pickGroup).filter((g) => g.chatId)
      };
    },

    // Explicitly plain text: the markdown sender may try to upload inline local images.
    async sendChatText(target, text, idempotencyKey) {
      const address = target.chatId ? `--group=${target.chatId}`
        : target.openDingTalkId ? `--open-dingtalk-id=${target.openDingTalkId}` : `--user=${target.userId}`;
      const res = await call([
        'chat', '+messages-send', '--as', 'user', address, '--text', '-', '--body-stdin',
        '--idempotency-key', idempotencyKey, '--wait-delivery', '-y', '-f', 'json',
      ], { input: text, timeoutMs: 65_000 });
      if (!res.ok) return res;
      if (res.json?.success === false || res.json?.ok === false || res.json?.error) return { ok: false, error: {} };
      return res;
    },

    async listMessages(contact, { sinceMs, limit = 50, timeZone = 'Asia/Shanghai' } = {}) {
      const args = ['chat', 'message', 'list', '-f', 'json'];
      if (isGroupTarget(contact)) args.push('--conversation-id', groupId(contact));
      else if (contact.openDingTalkId) args.push('--open-dingtalk-id', contact.openDingTalkId);
      else args.push('--user', contact.userId);
      if (sinceMs) args.push('--time', formatDingTalkTime(sinceMs, timeZone), '--direction', 'newer');
      args.push('--limit', String(limit));
      const res = await call(args);
      if (!res.ok) return res;
      if (res.json?.success === false) return { ok: false, error: { message: res.json.errorMsg || '无法读取该会话' } };
      return { ok: true, messages: extractMessages(res.json).map(normalizeMessage), partial: res.json?.partial === true };
    },

    /**
     * 群里 @我 的消息（跨群或指定群）。
     * 返回的每条消息带 chatId / chatTitle / senderName，供群代答使用。
     */
    async listMentions(contact, { sinceMs, limit = 50, timeZone = 'Asia/Shanghai', now = Date.now() } = {}) {
      const args = ['chat', 'message', 'list-mentions', '-f', 'json'];
      if (isGroupTarget(contact)) args.push('--conversation-id', groupId(contact));
      if (sinceMs) args.push('--start', formatIsoWithOffset(sinceMs, timeZone));
      args.push('--end', formatIsoWithOffset(now, timeZone));
      args.push('--limit', String(limit));
      const res = await call(args);
      if (!res.ok) return res;
      return { ok: true, messages: extractMentions(res.json).map(normalizeMessage) };
    },

    /** 群/单聊会话信息：all 模式下发现未知群时用来取群名。 */
    async getConversationInfo(chatId) {
      const args = ['chat', '+conversation-info', '--group', String(chatId), '-f', 'json'];
      const res = await call(args);
      if (!res.ok) return res;
      const info = res.json?.result?.conversationInfo || {};
      return { ok: true, title: String(info.title || ''), memberCount: Number(info.memberCount) || 0 };
    },

    /** 发本地文件 / 图片：钉钉里显示为可下载附件（不是内联图）。 */
    async sendFile(contact, filePath, { aiTag = false, idempotencyKey = '' } = {}) {      const args = ['chat', 'message', 'send', '-f', 'json', '--msg-type', 'file', '--file', filePath];
      appendTarget(args, contact);
      args.push(`--ai-tag=${aiTag ? 'true' : 'false'}`);
      if (idempotencyKey) args.push('--idempotency-key', idempotencyKey);
      const res = await call(args);
      if (!res.ok) return res;
      if (res.json?.success === false) {
        return { ok: false, error: { message: JSON.stringify(res.json).slice(0, 800) } };
      }
      return { ok: true, json: res.json };
    },

    /**
     * 下载消息里的图片（mediaId 换文件）。只对图片/视频/语音的 mediaId 有效，
     * 钉盘 fileId 不走这里。落盘后扩展名可能不对，调用方要按文件头重命名。
     */
    async downloadMedia({ chatId, messageId, mediaId, output }) {
      const args = [
        'chat', 'message', 'download-media', '-f', 'json',
        '--type', 'mediaId',
        '--resource-id', String(mediaId),
        '--message-id', String(messageId),
        '--open-conversation-id', String(chatId),
        '--output', String(output)
      ];
      const res = await call(args);
      if (!res.ok) return res;
      if (res.json?.success === false) {
        return { ok: false, error: { message: JSON.stringify(res.json).slice(0, 600) } };
      }
      return { ok: true, path: String(res.json?.output || output), json: res.json };
    },

    async sendMessage(contact, text, { aiTag = false, title = '', idempotencyKey = '' } = {}) {
      const args = ['chat', 'message', 'send', '-f', 'json'];
      let content = String(text ?? '');
      // 群里回谁就 @ 谁：dws 要求正文里带 <@openDingTalkId> 占位符
      if (isGroupTarget(contact) && contact.atOpenDingTalkId && !content.includes('<@')) {
        content = `<@${contact.atOpenDingTalkId}> ${content}`;
      }
      appendTarget(args, contact);
      args.push('--content', content);
      if (title) args.push('--title', title);
      // 关键：不加这个，消息会带「AI 发送」角标
      args.push(`--ai-tag=${aiTag ? 'true' : 'false'}`);
      if (idempotencyKey) args.push('--idempotency-key', idempotencyKey);
      const res = await call(args);
      if (!res.ok) return res;
      if (res.json?.success === false) {
        return { ok: false, error: { message: JSON.stringify(res.json).slice(0, 800) } };
      }
      return { ok: true, json: res.json };
    }
  };
}

function appendTarget(args, contact) {
  if (isGroupTarget(contact)) {
    args.push('--conversation-id', groupId(contact));
    if (contact.atOpenDingTalkId) args.push('--at-open-dingtalk-ids', contact.atOpenDingTalkId);
  } else if (contact.openDingTalkId) {
    args.push('--open-dingtalk-id', contact.openDingTalkId);
  } else {
    args.push('--user', contact.userId);
  }
}

function pickArray(json) {
  if (Array.isArray(json)) return json;
  for (const key of ['result', 'data', 'list', 'items', 'users', 'records']) {
    const v = json?.[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      for (const k2 of ['list', 'items', 'users', 'groups', 'records', 'result']) {
        if (Array.isArray(v[k2])) return v[k2];
      }
    }
  }
  return [];
}

export function pickUser(obj) {
  const o = obj || {};
  const flat = { ...o };
  for (const key of ['user', 'info', 'data', 'profile']) {
    if (o[key] && typeof o[key] === 'object') Object.assign(flat, o[key]);
  }
  const userId = flat.userid ?? flat.userId ?? flat.user_id ?? flat.staffId ?? flat.staff_id ?? '';
  const openDingTalkId = flat.openDingTalkId ?? flat.open_dingtalk_id ?? flat.openDingTalkID ?? '';
  const name = flat.name ?? flat.nick ?? flat.nickname ?? flat.userName ?? flat.orgUserName ?? '';
  return { userId: String(userId || ''), openDingTalkId: String(openDingTalkId || ''), name: String(name || '') };
}

export function pickGroup(obj) {
  const o = obj || {};
  const flat = { ...o };
  for (const key of ['group', 'info', 'data', 'conversation']) {
    if (o[key] && typeof o[key] === 'object') Object.assign(flat, o[key]);
  }
  const chatId = flat.openConversationId ?? flat.conversationId ?? flat.chatId ?? flat.openConvId ?? '';
  const name = flat.title ?? flat.name ?? flat.groupName ?? flat.conversationTitle ?? '';
  return { chatId: String(chatId || ''), name: String(name || '') };
}

export function extractMessages(json) {
  for (const c of [json?.messages, json?.result?.messages, json?.data?.messages]) {
    if (Array.isArray(c)) return c;
  }
  return pickArray(json).filter((x) => x && typeof x === 'object' && (x.messageId || x.openMessageId || x.text));
}

/**
 * list-mentions 的返回结构在版本间变过：可能是扁平的 message 数组，
 * 也可能是 [{openConversationId, title, messages: [...]}] 的会话分组。
 * 这里统一摊平成 message 数组，并把会话信息挂到每条消息上。
 */
export function extractMentions(json) {
  const out = [];
  const roots = [json?.result, json?.data?.result, json?.data, json?.result?.conversationMessagesList, json?.messages];
  const seen = new Set();

  const push = (msg, ctx) => {
    if (!msg || typeof msg !== 'object') return;
    if (!(msg.messageId || msg.openMessageId || msg.text || msg.content || msg.msgContent)) return;
    const id = String(msg.messageId ?? msg.openMessageId ?? msg.id ?? '');
    const key = id || `${ctx.chatId}:${JSON.stringify(msg).slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...msg, __chatId: msg.openConversationId || msg.conversationId || ctx.chatId || '', __chatTitle: ctx.title || '' });
  };

  const walk = (node, ctx = {}, depth = 0) => {
    if (depth > 4 || node == null) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, ctx, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const chatId = String(node.openConversationId ?? node.conversationId ?? node.chatId ?? ctx.chatId ?? '');
    const title = String(node.title ?? node.conversationTitle ?? node.groupName ?? node.chatName ?? ctx.title ?? '');
    const next = { chatId, title };
    if (Array.isArray(node.messages)) {
      for (const m of node.messages) push(m, next);
      return;
    }
    if (node.messageId || node.openMessageId || node.msgContent || node.text) {
      push(node, next);
      return;
    }
    for (const key of ['list', 'items', 'result', 'data', 'messages', 'conversationMessagesList']) {
      if (node[key]) walk(node[key], next, depth + 1);
    }
  };

  for (const root of roots) walk(root);
  return out;
}

export function normalizeMessage(raw) {
  const chatId = String(raw.__chatId || raw.openConversationId || raw.conversationId || raw.chatId || '');
  return {
    messageId: String(raw.messageId ?? raw.openMessageId ?? raw.id ?? ''),
    text: typeof raw.text === 'string' ? raw.text : (typeof raw.content === 'string' ? raw.content : (typeof raw.msgContent === 'string' ? raw.msgContent : '')),
    senderId: String(raw.senderOpenDingTalkId ?? raw.senderId ?? raw.sender_id ?? raw.senderOpenId ?? raw.openDingTalkId ?? ''),
    senderOpenId: String(raw.senderOpenDingTalkId ?? raw.senderOpenId ?? raw.senderId ?? ''),
    senderName: String(raw.senderName ?? raw.senderNick ?? raw.nick ?? raw.senderNickName ?? raw.sender ?? ''),
    // 下载图片要用 openMessageId（和 messageId 在部分会话里不是同一个值）
    openMessageId: String(raw.openMessageId ?? raw.messageId ?? raw.id ?? ''),
    createTime: raw.createTime ?? raw.create_time ?? raw.sendTime ?? raw.timestamp ?? null,
    messageType: raw.messageType ?? raw.msgType ?? raw.type ?? '',
    sendType: String(raw.sendType ?? raw.send_type ?? ''),
    // 发送来源标记：'DWS' = 经 DWS CLI 发出（插件或手动调 CLI），空 = 手机/网页/其它客户端
    aiSendFlag: String(raw.messageAiSendFlag ?? raw.message_ai_send_flag ?? ''),
    chatId,
    chatTitle: String(raw.__chatTitle || raw.conversationTitle || raw.chatName || '')
  };
}
