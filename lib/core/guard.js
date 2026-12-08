/**
 * 出站护栏：回复要发到钉钉，最危险的不是改代码，而是把工作区里的
 * 代码片段、绝对路径、内网地址读出来发给同事。这里只做「减法」。
 *
 * 三档模式（mode），代答与主动发送共用同一套检测，只是处置方式不同：
 *   strict —— agent 写的正文：命中即改写成占位符，清理后为空则整条拦下（默认，行为与旧版一致）
 *   mark   —— 人写的正文（设置页 / Pulse 面板）：一个字符都不改，只回报命中项，
 *             由面板提示人自己决定（人看着自己写的字点发送，不该被静默改写）
 *   off    —— 不做任何检测与改写
 *
 * 禁用词（blockedWords）是显式红线：任何模式下都整条拦下。
 */

const CODE_FENCE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]{1,200}`/g;
const ABS_PATH = /(?:\/Users\/|\/home\/|\/var\/|\/private\/|[A-Za-z]:\\|\/Applications\/)[^\s'"`）)，,。]+/g;
const INTERNAL_URL = /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|[^\s/]*\.local|[^\s/]*\.internal)(?::\d+)?[^\s'"`）)，,。]*/gi;

const MODES = new Set(['strict', 'mark', 'off']);

/** 有状态的 /g 正则不能直接 .test()，统一重置 lastIndex。 */
function hit(re, text) {
  re.lastIndex = 0;
  return re.test(text);
}

/**
 * 只检测、不改写：返回命中类别，供审计与面板提示。
 * @returns {string[]} 'code' | 'path' | 'internal-url' | 'blocked-word'
 */
export function detectGuardHits(text, options = {}) {
  const opts = {
    enabled: true,
    stripCodeBlocks: true,
    redactPaths: true,
    redactInternalUrls: true,
    blockedWords: [],
    ...options
  };
  const hits = [];
  const out = String(text ?? '');
  if (!opts.enabled || !out) return hits;
  if (opts.stripCodeBlocks) {
    (CODE_FENCE.lastIndex = 0, INLINE_CODE.lastIndex = 0);
    if (hit(CODE_FENCE, out) || hit(INLINE_CODE, out)) hits.push('code');
  }
  if (opts.redactPaths && hit(ABS_PATH, out)) hits.push('path');
  if (opts.redactInternalUrls && hit(INTERNAL_URL, out)) hits.push('internal-url');
  if ((opts.blockedWords || []).some((w) => w && out.includes(w))) hits.push('blocked-word');
  return hits;
}

export function guardReply(text, options = {}) {
  const opts = {
    enabled: true,
    stripCodeBlocks: true,
    redactPaths: true,
    redactInternalUrls: true,
    blockedWords: [],
    maxChars: 300,
    mode: 'strict',
    ...options
  };
  const mode = MODES.has(opts.mode) ? opts.mode : 'strict';
  const hits = detectGuardHits(text, opts);

  let out = String(text ?? '').trim();
  if (!out) return { ok: false, reason: '回复为空', text: '', mode, hits };

  const blocked = (opts.blockedWords || []).filter((w) => w && out.includes(w));
  if (blocked.length) {
    return { ok: false, reason: `命中禁用词：${blocked.join('、')}`, text: '', mode, hits };
  }

  // mark / off：不改写、不截断，只回报。
  if (mode !== 'strict') {
    return { ok: true, text: out, truncated: false, mode, hits };
  }

  if (opts.enabled && opts.stripCodeBlocks) {
    // 先删成对的围栏，再删未闭合的（模型常把结尾围栏吃掉）
    out = out.replace(CODE_FENCE, '');
    out = out.replace(/```[\s\S]*$/g, '');
    out = out.replace(INLINE_CODE, '');
  }
  if (opts.enabled && opts.redactPaths) {
    out = out.replace(ABS_PATH, '[路径]');
  }
  if (opts.enabled && opts.redactInternalUrls) {
    out = out.replace(INTERNAL_URL, '[链接]');
  }

  // 清理替换后的残渣
  out = out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[\s,，。;；:：]+|[\s,，;；:：]+$/g, '')
    .trim();

  if (!out) {
    return { ok: false, reason: '清理后无有效内容（原文可能全是代码或路径）', text: '', mode, hits };
  }

  const max = Math.max(20, Number(opts.maxChars) || 300);
  let truncated = false;
  if (out.length > max) {
    out = out.slice(0, max - 1).trimEnd() + '…';
    truncated = true;
  }

  return { ok: true, text: out, truncated, mode, hits };
}
