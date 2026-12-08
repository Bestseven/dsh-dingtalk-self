/**
 * 把对方发来的图片落盘，交给生成侧用 read_image 读。
 *
 * 为什么要落盘而不是把图塞进 prompt：headless 子进程只吃一段文本，
 * 图片只能以「本机文件 + read_image 工具」的形式进去（和用户在 DSH 里发图同一条链路）。
 * mediaId 是能力凭证，只在本模块内部用于下载，不写进 prompt、不写进审计。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 按文件头判断真实格式：dws 下载回来不保证扩展名对，而 read_image 会校验。 */
export function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return '.gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  return '';
}

function fileNameFor(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 12);
  return `${Date.now().toString(36)}-${hash}`;
}

/** 清掉过期的图片，别让状态目录无限长。 */
export function cleanupMedia(dir, { keepDays = 1, now = Date.now() } = {}) {
  const ttl = Math.max(0, Number(keepDays) || 0) * 24 * 3600 * 1000;
  if (!ttl) return 0;
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > ttl) {
        fs.unlinkSync(file);
        removed += 1;
      }
    } catch {
      /* 单个文件清不掉不影响本轮 */
    }
  }
  return removed;
}

function existingImage(localPath) {
  if (!localPath) return false;
  try {
    return fs.statSync(localPath).size > 0;
  } catch {
    return false;
  }
}

/** 下载一张图并规整成 read_image 认的扩展名。返回 { ok, localPath } 或 { ok:false, error }。 */
async function fetchOne({ ref, message, chatId, download, dir, maxBytes }) {
  const target = path.join(dir, `${fileNameFor(ref.mediaId || message.messageId)}.bin`);
  let res;
  try {
    res = await download({
      chatId: ref.chatId || message.chatId || chatId,
      messageId: ref.messageId || message.openMessageId || message.messageId,
      mediaId: ref.mediaId,
      output: target
    });
  } catch (err) {
    return { ok: false, error: `下载异常：${err.message}` };
  }
  if (!res?.ok) return { ok: false, error: res?.error?.message || '下载失败' };

  const saved = res.path || target;
  let stat;
  try {
    stat = fs.statSync(saved);
  } catch {
    return { ok: false, error: '下载文件不存在' };
  }
  if (maxBytes > 0 && stat.size > maxBytes) {
    try { fs.unlinkSync(saved); } catch { /* ignore */ }
    return { ok: false, error: `图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB` };
  }
  let ext = '';
  try {
    const fd = fs.openSync(saved, 'r');
    const head = Buffer.alloc(32);
    fs.readSync(fd, head, 0, 32, 0);
    fs.closeSync(fd);
    ext = sniffImageExt(head);
  } catch {
    /* ignore */
  }
  if (!ext) {
    try { fs.unlinkSync(saved); } catch { /* ignore */ }
    return { ok: false, error: '不是可识别的图片格式' };
  }
  const wanted = saved.replace(/\.bin$/i, ext);
  if (wanted !== saved) {
    try {
      fs.renameSync(saved, wanted);
    } catch {
      /* 改名失败就按原路径交给 read_image，会在读取时报错 */
    }
  }
  return { ok: true, localPath: wanted, bytes: stat.size };
}

/**
 * 给本轮消息补上本机图片路径。
 * 返回新数组（不改原件）：每条消息的 images 里多出 localPath 或 error。
 * 任何异常都不抛出——图片读不到最多是这一轮少看一张图，不能整轮失败。
 */
export async function prepareImageMessages(messages, options = {}) {
  const {
    download,
    dir,
    chatId = '',
    maxCount = 2,
    maxBytes = 10 * 1024 * 1024,
    keepDays = 1,
    now = Date.now()
  } = options;
  if (typeof download !== 'function' || !dir) return messages;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return messages;
  }
  cleanupMedia(dir, { keepDays, now });

  let remaining = Math.max(0, Number(maxCount) || 0);
  const out = [];
  for (const message of messages) {
    const refs = Array.isArray(message?.images) ? message.images : [];
    if (refs.length === 0) {
      out.push(message);
      continue;
    }
    const images = [];
    for (const ref of refs) {
      if (existingImage(ref.localPath)) {
        images.push(ref);
        continue;
      }
      if (!ref.mediaId) {
        images.push({ ...ref, error: '这条消息拿不到 mediaId' });
        continue;
      }
      if (remaining <= 0) {
        images.push({ ...ref, error: '超出本轮图片张数上限' });
        continue;
      }
      remaining -= 1;
      const got = await fetchOne({ ref, message, chatId, download, dir, maxBytes });
      images.push(got.ok ? { ...ref, localPath: got.localPath, bytes: got.bytes } : { ...ref, error: got.error });
    }
    out.push({ ...message, images });
  }
  return out;
}
