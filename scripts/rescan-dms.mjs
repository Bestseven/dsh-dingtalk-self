#!/usr/bin/env node
/**
 * 重扫所有单聊会话，把还没在监控名单里的同事补进插件配置。
 *
 * 为什么需要它：插件配置是**显式名单**（没有通配符），新同事、漏掉的会话都得手工加，
 * 而每个联系人都要先拿到对端 openDingTalkId 才能收发。手工查 40 多个会话不现实，
 * 所以把这个动作脚本化。
 *
 *   node scripts/rescan-dms.mjs                 # 只看差异，不写文件
 *   node scripts/rescan-dms.mjs --apply         # 写进 config.json（自动备份）
 *   node scripts/rescan-dms.mjs --apply --workspace <workspaceId>
 *
 * 依赖本机已登录的 dws（`dws auth login`）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CONFIG = path.join(DSH_HOME, 'data', 'dsh-dingtalk-self', 'config.json');
const DWS = process.env.DWS_PATH || 'dws';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const workspaceArg = valueOf('--workspace') || '';

function valueOf(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] || '' : '';
}

/** 跑 dws 并解析 JSON；`+chat-list` 分页失败时仍会带已读页退出，所以退一步用 stdout。 */
function dws(argv) {
  try {
    return JSON.parse(execFileSync(DWS, argv, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  } catch (err) {
    try {
      return JSON.parse(String(err.stdout || ''));
    } catch {
      throw new Error(`dws ${argv.slice(0, 3).join(' ')} 失败：${err.message}`);
    }
  }
}

/** 我自己的 openDingTalkId：auth status 给 userId，再用通讯录反查。 */
function resolveSelfId() {
  const auth = dws(['auth', 'status', '-f', 'json']);
  const userId = auth.user_id || '';
  const name = auth.user_name || '';
  if (!userId && !name) return '';
  const found = dws(['contact', 'user', 'search', '--query', name || userId, '-f', 'json']).result || [];
  const hit = found.find((u) => (userId && u.userId === userId) || (name && u.name === name));
  return hit?.openDingTalkId || '';
}

function listDirectChats() {
  const data = dws(['chat', '+chat-list', '--types', 'p2p', '--page-all', '--page-limit', '10', '--page-size', '100', '-f', 'json']);
  return Array.isArray(data.chats) ? data.chats : [];
}

/** 单聊里除我之外的那个人的 openDingTalkId。 */
function peerOf(chat, selfId) {
  const cid = chat.openConversationId;
  if (!cid) return '';
  const messages = dws(['chat', 'message', 'list', '--conversation-id', cid, '--limit', '8', '-f', 'json']).messages || [];
  for (const m of messages) {
    const id = m.senderOpenDingTalkId || m.senderId || '';
    if (id && id !== selfId) return id;
  }
  return '';
}

function main() {
  if (!fs.existsSync(CONFIG)) throw new Error(`找不到配置文件：${CONFIG}`);
  const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const contacts = Array.isArray(config.contacts) ? config.contacts : [];
  const workspace = workspaceArg || contacts.find((c) => c.workspaceId)?.workspaceId || '';
  if (apply && !workspace) throw new Error('没有可用的 workspaceId：用 --workspace 指定一个');

  const selfId = resolveSelfId();
  if (!selfId) console.warn('警告：没解析出自己的 openDingTalkId，可能把"自己"当成联系人加进去');

  const known = new Set(contacts.map((c) => c.name));
  const chats = listDirectChats();
  console.log(`单聊会话 ${chats.length} 个，当前名单 ${contacts.length} 人`);

  const added = [];
  for (const chat of chats) {
    const name = String(chat.name || '').trim();
    if (!name || known.has(name)) continue;
    process.stdout.write(`  ${name} … `);
    const id = peerOf(chat, selfId);
    if (!id) {
      console.log('跳过（拿不到对端 openDingTalkId）');
      continue;
    }
    console.log(`ok ${id}`);
    added.push({ name, openDingTalkId: id, workspaceId: workspace, autoReply: false });
    known.add(name);
  }

  if (added.length === 0) {
    console.log('没有需要新增的会话。');
    return;
  }
  console.log(`\n新增 ${added.length} 人：`);
  for (const a of added) console.log(`  + ${a.name}`);

  if (!apply) {
    console.log('\n（演练模式，未写文件；加 --apply 落盘）');
    return;
  }

  const backup = `${CONFIG}.bak-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
  fs.copyFileSync(CONFIG, backup);
  config.contacts = contacts.concat(added);
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
  console.log(`\n已写入 ${CONFIG}（备份 ${path.basename(backup)}），名单 ${config.contacts.length} 人。`);
  console.log('配置按 mtime 热加载，下一轮轮询即生效。');
}

main();
