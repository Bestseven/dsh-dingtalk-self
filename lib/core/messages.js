/** 图片消息的认领与清洗：占位符不进 prompt，mediaId 单独交给下载器。 */

const IMAGE_TYPES = ['image', 'picture', 'photo', '图片', '图片消息'];
const PLACEHOLDER = /\[图片(?:消息)?\](?:[ \t]*\((?:mediaId=)?([^\r\n)]*)\))?/g;

function messageType(message) {
  return String(message.messageType || '').trim().toLowerCase();
}

/**
 * 从消息里认领图片：`[图片消息](mediaId=xxx)` / `[图片]` 都是线索。
 * 返回 [{ mediaId }]，没有 mediaId 的也要留着——它说明「对方确实发了图」，
 * 只是这条链路拿不到资源 id（旧消息、转发等），提示词据此如实说明。
 */
export function extractImages(message) {
  const text = typeof message.text === 'string' ? message.text : '';
  const found = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    const mediaId = String(m[1] || '').trim();
    if (mediaId) found.push({ mediaId });
    else found.push({ mediaId: '' });
  }
  const type = messageType(message);
  if (found.length === 0 && (IMAGE_TYPES.includes(type) || type.startsWith('image/'))) {
    found.push({ mediaId: '' });
  }
  // 同一张图在一条消息里只算一张
  const seen = new Set();
  return found.filter((img) => {
    const key = img.mediaId || `type:${type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 去掉图片占位后的正文：占位里的 mediaId 不交给模型。 */
export function stripImagePlaceholders(text) {
  return String(text || '').replace(PLACEHOLDER, '').trim();
}

/** 只有文字的入口：纯图片消息返回 null（旧行为，供不需要读图的路径复用）。 */
export function textOnlyMessage(message) {
  const type = messageType(message);
  if (IMAGE_TYPES.includes(type) || type.startsWith('image/')) return null;
  if (typeof message.text !== 'string') return null;
  const text = stripImagePlaceholders(message.text);
  if (!text) return null;
  return text === message.text ? message : { ...message, text };
}

/**
 * 进流水的统一入口。图片开关打开时，纯图片消息也保留（text 可能为空串），
 * 图片线索挂在 message.images 上，由下载器换成本机路径。
 */
export function ingestMessage(message, { images = false } = {}) {
  if (!images) return textOnlyMessage(message);
  // 缓冲过的消息正文已经剥干净，图片线索只剩 message.images 这一份
  const existing = Array.isArray(message.images) ? message.images : [];
  const refs = existing.length > 0 ? existing : extractImages(message);
  const text = typeof message.text === 'string' ? stripImagePlaceholders(message.text) : '';
  if (!text && refs.length === 0) return null;
  return { ...message, text, images: refs };
}
