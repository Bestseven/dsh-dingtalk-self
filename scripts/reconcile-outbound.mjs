#!/usr/bin/env node
/**
 * 出站对账：把插件台账（state.outbound）和钉钉侧真实消息对一遍，专治"这条到底是谁发的"。
 *
 * 为什么需要它：出站有 4 条正规入口（都写台账），但本机 `dws` CLI 仍可以直接发（不写台账）。
 * 钉钉回包里有一条 provenance 字段 `messageAiSendFlag`：
 *   · "DWS" —— 经 DWS CLI 发出（插件或人手动调 CLI 都算）
 *   · 空    —— 手机 / 网页 / 其它客户端发出
 * 于是「DWS 标记 + 台账里没有」= 高置信度的旁路发送；「台账有 + 钉钉里没有」= 发送没落地或 ID 对不上。
 *
 * 只读：不发送任何消息。
 *
 * 用法：
 *   node scripts/reconcile-outbound.mjs                  # 最近 24 小时
 *   node scripts/reconcile-outbound.mjs --hours 6
 *   node scripts/reconcile-outbound.mjs --json           # 机器可读
 * 退出码：0 = 全部对得上或有手机端消息；1 = 发现旁路或台账对不上；2 = 环境问题（读不到 state / dws）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDws } from '../lib/core/dws.js';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const hours = Math.max(1, Math.min(24 * 30, Number(option('hours', 24)) || 24));
const statePath = option('state', path.join(os.homedir(), '.dsh', 'data', 'dsh-dingtalk-self', 'state.json'));
const asJson = args.includes('--json');
const listOnly = args.includes('--list');

function fail(message) {
  if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  else console.error(`✖ ${message}`);
  process.exit(2);
}

let state;
try {
  state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
} catch (err) {
  fail(`读不到 state：${statePath}（${err.message}）`);
}

const sinceMs = Date.now() - hours * 3600 * 1000;
const ledger = (Array.isArray(state.outbound) ? state.outbound : [])
  .filter((entry) => (Date.parse(entry?.ts || '') || 0) >= sinceMs);

// --list：只看台账，不碰钉钉（"AI 今天替我发了什么"的最小视图）
if (listOnly) {
  const rows = ledger.slice().reverse();
  if (asJson) {
    console.log(JSON.stringify({ ok: true, windowHours: hours, count: rows.length, entries: rows }, null, 2));
    process.exit(0);
  }
  console.log(`出站台账 · 最近 ${hours} 小时 · ${rows.length} 条\n`);
  for (const entry of rows) {
    const at = new Date(entry.ts).toLocaleString('zh-CN');
    const mark = entry.ok ? '✔' : '✖';
    const body = String(entry.preview || entry.text || entry.reply || '').slice(0, 60);
    console.log(`${mark} ${at} · ${entry.intent}/${entry.via} · ${entry.contact} · ${entry.chars} 字 · ${body}`);
    if (!entry.ok) console.log(`    错误：${entry.error}`);
  }
  if (!rows.length) console.log('（台账为空：v0.14 之后发起的发送才会记录）');
  process.exit(0);
}

const dws = createDws({ dwsPath: process.env.DWS || 'dws' });
const me = await dws.whoAmI();
const selfUserId = String(me?.user?.userId || state.selfUserId || '').trim();

/** 台账里的会话键 → 查询参数。 */
function conversationOf(entry) {
  const target = entry?.target || {};
  if (target.chatId) return { key: `group:${target.chatId}`, contact: entry.contact, query: { chatId: target.chatId } };
  if (target.openDingTalkId) {
    return {
      key: `direct:${target.openDingTalkId}`,
      contact: entry.contact,
      query: { openDingTalkId: target.openDingTalkId }
    };
  }
  if (target.userId) return { key: `user:${target.userId}`, contact: entry.contact, query: { userId: target.userId } };
  return null;
}

const groups = new Map();
const unaddressable = [];
for (const entry of ledger) {
  const convo = conversationOf(entry);
  if (!convo) {
    unaddressable.push(entry);
    continue;
  }
  if (!groups.has(convo.key)) groups.set(convo.key, { ...convo, entries: [] });
  groups.get(convo.key).entries.push(entry);
}

const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const matches = (entry, message) => {
  if (entry.messageId && message.messageId && entry.messageId === message.messageId) return true;
  const a = normalize(entry.preview || entry.text || entry.reply || '');
  const b = normalize(message.text);
  if (!a || !b) return false;
  return a === b || b.startsWith(a.slice(0, 40)) || a.startsWith(b.slice(0, 40));
};

const report = [];
for (const convo of groups.values()) {
  const options = { sinceMs, limit: 200 };
  const listed = await dws.listMessages(convo.query, options);
  if (!listed.ok) {
    report.push({ conversation: convo.key, contact: convo.contact, error: listed.error?.message || '读取失败' });
    continue;
  }

  const outgoing = (listed.messages || []).filter((message) => String(message.text || '').trim());
  // 优先用钉钉的 provenance 标记；老数据没有标记时退回"发送人 == 我"
  const byFlag = outgoing.filter((message) => message.aiSendFlag === 'DWS');
  const viaDws = byFlag.length > 0
    ? byFlag
    : outgoing.filter((message) => selfUserId && String(message.senderOpenId || message.senderId || '') === selfUserId);

  const used = new Set();
  const matched = [];
  const ledgerOnly = [];
  for (const entry of convo.entries) {
    const index = viaDws.findIndex((message, i) => !used.has(i) && matches(entry, message));
    if (index >= 0) {
      used.add(index);
      matched.push({ entry, message: viaDws[index] });
      continue;
    }
    ledgerOnly.push(entry);
  }
  const bypass = viaDws.filter((_message, index) => !used.has(index));
  report.push({
    conversation: convo.key,
    contact: convo.contact,
    ledger: convo.entries.length,
    dwsFlagged: viaDws.length,
    matched: matched.length,
    ledgerOnly: ledgerOnly.length,
    bypass: bypass.length,
    bypassSamples: bypass.slice(0, 3).map((m) => ({ at: m.createTime, text: String(m.text || '').slice(0, 60) })),
    ledgerOnlySamples: ledgerOnly.slice(0, 3).map((e) => ({ at: e.ts, text: String(e.preview || e.text || e.reply || '').slice(0, 60) }))
  });
}

const totals = report.reduce((acc, row) => {
  acc.ledger += row.ledger || 0;
  acc.matched += row.matched || 0;
  acc.ledgerOnly += row.ledgerOnly || 0;
  acc.bypass += row.bypass || 0;
  return acc;
}, { ledger: ledger.length, matched: 0, ledgerOnly: 0, bypass: 0 });

const ok = totals.ledgerOnly === 0 && totals.bypass === 0 && unaddressable.length === 0;

if (asJson) {
  console.log(JSON.stringify({ ok, windowHours: hours, since: new Date(sinceMs).toISOString(), totals, report, unaddressable }, null, 2));
} else {
  console.log(`出站对账 · 最近 ${hours} 小时 · 台账 ${ledger.length} 条 · ${new Date(sinceMs).toLocaleString('zh-CN')} 起\n`);
  for (const row of report) {
    if (row.error) {
      console.log(`✖ ${row.contact}（${row.conversation}）读取失败：${row.error}`);
      continue;
    }
    const flag = row.bypass > 0 ? '⚠️ 旁路' : row.ledgerOnly > 0 ? '⚠️ 台账未落地' : '✔';
    console.log(`${flag} ${row.contact}（${row.conversation}）台账 ${row.ledger} / 钉钉 DWS 标记 ${row.dwsFlagged} / 对上 ${row.matched} / 台账多 ${row.ledgerOnly} / 旁路 ${row.bypass}`);
    for (const sample of row.bypassSamples) console.log(`    旁路样本 ${sample.at}：${sample.text}`);
    for (const sample of row.ledgerOnlySamples) console.log(`    台账多出 ${sample.at}：${sample.text}`);
  }
  if (unaddressable.length) {
    console.log(`\n另有 ${unaddressable.length} 条台账没记会话 ID（老版本写入），无法对账。`);
  }
  console.log(`\n合计：对上 ${totals.matched} / 台账多 ${totals.ledgerOnly} / 旁路 ${totals.bypass}`);
  console.log(ok ? '结论：全部可对账。' : '结论：存在旁路或未落地的发送，见上。');
}

process.exit(ok ? 0 : 1);
