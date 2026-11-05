/**
 * 故障/恢复通知：只做"喊人"这一件事。
 *
 * 走 macOS 系统通知（osascript），不依赖任何外部服务与网络——
 * 恰恰是网络出问题时才有用。非 macOS 平台只写日志。
 *
 * 失败必须安静：通知发不出去不能影响轮询。
 */

import { spawn } from 'node:child_process';

function fmtTime(ms) {
  if (!ms) return '未知';
  try {
    return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** AppleScript 字符串字面量：JSON.stringify 产出的双引号转义在这里正好合法。 */
function asString(text) {
  return JSON.stringify(String(text ?? ''));
}

export function showNotification(title, body) {
  if (process.platform !== 'darwin') return false;
  try {
    const script = `display notification ${asString(body)} with title ${asString(title)}`;
    const child = spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' });
    child.on('error', () => { /* 没通知权限/无图形会话：忽略 */ });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const TITLE = '钉钉代答';

/**
 * 在健康状态拐点上发一次通知。
 * @param {'outage'|'recovered'} kind
 * @param {object} health
 * @param {{warn: Function, info: Function}} logger
 */
export function notifyHealth(kind, health, logger = {}) {
  const warn = typeof logger.warn === 'function' ? logger.warn : () => {};
  const info = typeof logger.info === 'function' ? logger.info : () => {};

  if (kind === 'outage') {
    const body = `抓取已连续失败 ${health.consecutiveFailures} 轮，后面会退避重试。最后成功：${fmtTime(health.lastSuccessAt)}`;
    warn(`[health] ${body}`);
    showNotification(TITLE, body);
    return body;
  }

  const body = `抓取已恢复（最后成功 ${fmtTime(health.lastSuccessAt)}）`;
  info(`[health] ${body}`);
  showNotification(TITLE, body);
  return body;
}
