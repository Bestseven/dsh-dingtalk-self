import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../lib/index.js';
import { withDefaults, DEFAULTS, schemaAvailable } from '../lib/settings.js';

// apply() 会往 $DSH_HOME/data/dsh-dingtalk-self 写启动心跳；
// 测试必须隔离，否则 boot.log 里会混进测试进程的 pid，污染现场诊断。
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dingtalk-self-test-'));

test('插件导出符合 Cordis 插件契约', () => {
  assert.equal(typeof plugin.name, 'string');
  assert.ok(plugin.name.length > 0);
  assert.ok(Array.isArray(plugin.inject));
  assert.equal(typeof plugin.apply, 'function');
});

test('apply() 在最小宿主环境下不抛异常', () => {
  const effects = [];
  const ctx = {
    inject: (_deps, cb) => { try { cb({ get: () => undefined }); } catch { /* 宿主服务缺失属正常 */ } },
    on: () => {},
    get: () => undefined,
    effect: (factory) => { const dispose = factory(); effects.push(dispose); return dispose; }
  };
  assert.doesNotThrow(() => plugin.apply(ctx, { enabled: false }));
  // apply 期间的定时器要被清理，避免测试进程挂住
  for (const dispose of effects) {
    if (typeof dispose === 'function') dispose();
  }
});

test('withDefaults 补齐嵌套默认值', () => {
  const cfg = withDefaults({ mode: 'auto', limits: { maxReplyChars: 100 } });
  assert.equal(cfg.mode, 'auto');
  assert.equal(cfg.limits.maxReplyChars, 100);
  assert.equal(cfg.limits.maxRepliesPerHour, DEFAULTS.limits.maxRepliesPerHour);
  assert.equal(cfg.guard.enabled, true);
  assert.deepEqual(cfg.contacts, []);
});

test('withDefaults 对非法 contacts 兜底为空数组', () => {
  assert.deepEqual(withDefaults({ contacts: 'oops' }).contacts, []);
});

test('schema 解析：可用时是 schemastery 对象，不可用时退回纯对象默认值', async () => {
  const { schemaStatus, Config } = await import('../lib/settings.js');
  const status = schemaStatus();
  assert.equal(typeof schemaAvailable, 'boolean');
  if (schemaAvailable) {
    // 链接安装（workspace 里没有 node_modules）时应当从 profile 目录解析到
    assert.ok(status.source === 'bare' || typeof status.source === 'string');
    assert.equal(typeof Config, 'function');
    assert.equal(typeof Config.toString, 'function');
    assert.ok(JSON.stringify(Config).includes('contacts'), 'schema 应当能序列化成 JSON Schema');
  } else {
    assert.equal(Config, DEFAULTS);
  }
  assert.equal(DEFAULTS.mode, 'draft');
  assert.equal(DEFAULTS.enabled, false);
});

test('工具 render 必须返回内容块数组（v4 tool/result 要求）', () => {
  const registered = [];
  const tools = { register: (def) => { registered.push(def); } };
  const ctx = {
    inject: (_deps, cb) => { try { cb({ get: () => tools }); } catch { /* 宿主服务缺失属正常 */ } },
    on: () => {},
    get: () => undefined,
    effect: () => {}
  };
  plugin.apply(ctx, { enabled: false });

  const names = registered.filter((def) => def && typeof def.name === 'string' && def.name.startsWith('dingtalk_self_'));
  assert.deepEqual(
    names.map((def) => def.name).sort(),
    ['dingtalk_self_config', 'dingtalk_self_confirm', 'dingtalk_self_pause', 'dingtalk_self_send', 'dingtalk_self_status']
  );
  for (const def of names) {
    const content = def.output.render({}, 'hello');
    assert.ok(Array.isArray(content), `${def.name}.render 必须返回数组`);
    assert.equal(content.length, 1, `${def.name}.render 应当只有一个文本块`);
    assert.equal(content[0].type, 'text');
    assert.equal(content[0].text, 'hello');
  }
});

test('config 工具能写入（registerTools 必须拿到 saveConfig）', async () => {
  const registered = [];
  const tools = { register: (def) => { registered.push(def); } };
  const ctx = {
    inject: (_deps, cb) => { try { cb({ get: () => tools }); } catch { /* 宿主服务缺失属正常 */ } },
    on: () => {},
    get: () => undefined,
    effect: () => {}
  };
  plugin.apply(ctx, { enabled: false });

  const def = registered.find((item) => item && item.name === 'dingtalk_self_config');
  assert.ok(def, '应当注册 dingtalk_self_config');

  const raw = await def.execute({
    action: 'write',
    patch: { contacts: [{ name: '测试联系人', openDingTalkId: 'open-test', workspaceId: 'w-test' }] }
  });
  const saved = JSON.parse(raw);
  assert.equal(saved.ok, true, `config 写入失败：${raw}`);
  assert.equal(saved.source, 'file');
});
