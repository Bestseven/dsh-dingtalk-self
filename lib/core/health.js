/**
 * 抓取健康度：连续失败判定、指数退避、恢复检测。
 *
 * 背景：2026-11-03 13:48 → 11-05 09:33 本机 DNS（172.16.0.251 单点）不可达，
 * 插件每轮 44 个会话全部抓取失败、累计 341 次错误，**全程静默**——状态页只是把
 * 错误数 +1，没人知道它已经两天没干活。
 *
 * 这里只做三件纯计算，不碰 IO，方便单测：
 *   1. 判定这一轮算不算失败（按失败占比，不是"有一条错就报"）
 *   2. 连续失败到阈值后给出退避截止时间（指数增长，上限 10 分钟）
 *   3. 在"故障→阈值"和"故障→恢复"两个拐点各返回一次告警事件（不刷屏）
 */

/** 连续失败多少轮才算"真的坏了"（单点抖动/一次超时不报警）。 */
export const FAILURE_THRESHOLD = 3;
/** 退避基数：第 3 轮失败后 1 分钟，之后翻倍。 */
export const BACKOFF_BASE_MS = 60_000;
/** 退避上限：再糟也是 10 分钟一轮，避免恢复后迟迟不动。 */
export const BACKOFF_MAX_MS = 600_000;
/** 失败占比达到一半即视为本轮不可用。 */
export const FAILED_RATIO = 0.5;

export function emptyHealth() {
  return {
    consecutiveFailures: 0,
    lastSuccessAt: null,
    outageNotified: false,
    backoffUntil: 0,
    lastAlertAt: null
  };
}

/**
 * 这一轮是否"整体不可用"。
 * 只看占比：44 个会话里挂 2 个是正常抖动，挂一半以上就该算故障。
 */
export function cycleFailed(summary) {
  const contacts = Number(summary?.contacts) || 0;
  const errors = Array.isArray(summary?.errors) ? summary.errors.length : 0;
  if (contacts <= 0 || errors <= 0) return false;
  return errors >= Math.max(1, Math.ceil(contacts * FAILED_RATIO));
}

/**
 * 推进一步健康状态。
 * @returns {{health: object, alert: null|'outage'|'recovered'}}
 *   alert 只在跨越阈值、以及从故障恢复时各返回一次。
 */
export function advanceHealth(prev, { failed, now }) {
  const health = { ...emptyHealth(), ...(prev && typeof prev === 'object' ? prev : {}) };
  const at = Number(now) || Date.now();
  let alert = null;

  if (failed) {
    health.consecutiveFailures = (Number(health.consecutiveFailures) || 0) + 1;
    if (health.consecutiveFailures >= FAILURE_THRESHOLD) {
      const exp = Math.min(health.consecutiveFailures - FAILURE_THRESHOLD, 10);
      health.backoffUntil = at + Math.min(BACKOFF_BASE_MS * 2 ** exp, BACKOFF_MAX_MS);
      if (!health.outageNotified) {
        health.outageNotified = true;
        health.lastAlertAt = at;
        alert = 'outage';
      }
    }
    return { health, alert };
  }

  if (health.outageNotified) alert = 'recovered';
  health.consecutiveFailures = 0;
  health.outageNotified = false;
  health.backoffUntil = 0;
  health.lastSuccessAt = at;
  return { health, alert };
}

/** 退避期是否还要等（tick 里用；手动"立即检查一次"不该被拦）。 */
export function inBackoff(health, now) {
  const until = Number(health?.backoffUntil) || 0;
  return until > 0 && (Number(now) || Date.now()) < until;
}
