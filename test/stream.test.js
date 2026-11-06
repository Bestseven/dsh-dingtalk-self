/**
 * 订阅层单测：只要保证「事件认得出来、能启动/停止、挂了会重连」这三件事，
 * 具体字段名等真实消息到了再补。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const { extractHints, classifyLine, parseTransport, streamArgs, createEventStream } = await import('../lib/core/stream.js');

test('extractHints：扁平字段', () => {
  const h = extractHints({
    conversationId: 'cidABC',
    senderOpenDingTalkId: 'DXMSG1',
    msgId: 'msg1',
    text: { content: '在吗' }
  });
  assert.equal(h.conversationId, 'cidABC');
  assert.equal(h.senderId, 'DXMSG1');
  assert.equal(h.messageId, 'msg1');
  assert.equal(h.text, '在吗');
});

test('extractHints：data 里再包一层 JSON 字符串', () => {
  const raw = { eventType: 'IM', data: JSON.stringify({ chatId: 'cid2', senderId: 'u2', content: '出票失败了吗' }) };
  const h = extractHints(raw);
  assert.equal(h.conversationId, 'cid2');
  assert.equal(h.senderId, 'u2');
  assert.equal(h.text, '出票失败了吗');
});

test('extractHints：dws --flatten 的真实字段名（conversation_id / sender_open_dingtalk_id / content）', () => {
  const h = extractHints({
    conversation_id: 'cidREAL==',
    message_id: 'msgREAL==',
    content: '这个需求今天能提测吗',
    sender: '李星月',
    sender_open_dingtalk_id: 'DXMSGCwfAd7CjFyL96dz0B13E8NGiS14VW',
    create_time: '2026-11-05 15:20:00'
  });
  assert.equal(h.conversationId, 'cidREAL==');
  assert.equal(h.messageId, 'msgREAL==');
  assert.equal(h.senderId, 'DXMSGCwfAd7CjFyL96dz0B13E8NGiS14VW');
  assert.equal(h.text, '这个需求今天能提测吗');
});

test('extractHints：transport 信封 {data:"{json}"} 也能拆开', () => {
  const h = extractHints({
    event_type: 'user_im_message_receive_o2o_all',
    data: JSON.stringify({
      conversation_id: 'cidX',
      content: '在吗',
      sender_open_dingtalk_id: 'DXMSGX'
    })
  });
  assert.equal(h.conversationId, 'cidX');
  assert.equal(h.senderId, 'DXMSGX');
  assert.equal(h.text, '在吗');
});

test('extractHints：认不出来的结构返回空，不抛错', () => {
  assert.deepEqual(extractHints({ foo: 'bar' }), { conversationId: '', senderId: '', text: '', messageId: '' });
  assert.deepEqual(extractHints(null), { conversationId: '', senderId: '', text: '', messageId: '' });
  assert.deepEqual(extractHints('not json'), { conversationId: '', senderId: '', text: '', messageId: '' });
});

test('classifyLine：ready 标记与事件 JSON 要分开', () => {
  const ready = classifyLine('[event] ready event_key=user_im_message_receive_o2o_all bus_pid=1');
  assert.equal(ready.type, 'log');
  assert.equal(ready.ready, true);

  const evt = classifyLine('{"conversationId":"cid1","text":"hi"}');
  assert.equal(evt.type, 'json');

  assert.equal(classifyLine('   ').type, 'empty');
});

test('streamArgs：监听全部单聊 / @我，ndjson 输出', () => {
  const args = streamArgs('all-direct');
  assert.deepEqual(args.slice(0, 4), ['event', '+listen-im', '--kind', 'all-direct']);
  assert.ok(args.includes('ndjson'));
  assert.ok(args.includes('-y'));
  assert.deepEqual(streamArgs('at-me', { profile: 'corp:user' }).slice(0, 2), ['--profile', 'corp:user']);
});

function fakeSpawn() {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    children.push(child);
    return child;
  };
  return { spawn, children };
}

test('createEventStream：收到事件转成 hints 回调，ready 后 onState 反映出来', async () => {
  const { spawn, children } = fakeSpawn();
  const events = [];
  const states = [];
  const stream = createEventStream({
    dwsPath: 'dws',
    spawn,
    kinds: ['all-direct'],
    onEvent: (evt) => events.push(evt),
    onState: (s) => states.push(s)
  });

  stream.start();
  assert.equal(children.length, 1);

  children[0].stdout.emit('data', '[event] ready event_key=user_im_message_receive_o2o_all\n');
  children[0].stdout.emit(
    'data',
    '{"conversationId":"cidX","senderId":"uX","text":"你好"}\n'
  );

  assert.equal(stream.state().ready, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].hints.conversationId, 'cidX');
  assert.equal(events[0].hints.text, '你好');
  assert.ok(states.some((s) => s.ready));
});

test('createEventStream：ready 标记出现在 stderr 上也要认（dws 实测走 stderr）', () => {
  const { spawn, children } = fakeSpawn();
  const stream = createEventStream({ dwsPath: 'dws', spawn, kinds: ['at-me'] });
  stream.start();
  children[0].stdout.emit('data', '');
  children[0].stderr.emit('data', '[event] ready event_key=user_im_message_receive_at bus_pid=1\n');
  children[0].stderr.emit('data', '[event] transport {"observed":true,"state":"connected"}\n');
  assert.equal(stream.state().ready, true);
});

test('createEventStream：进程退出会在退避后重启', async () => {
  const { spawn, children } = fakeSpawn();
  const stream = createEventStream({
    dwsPath: 'dws',
    spawn,
    kinds: ['at-me'],
    restartDelayMs: 5
  });
  stream.start();
  assert.equal(children.length, 1);

  children[0].emit('exit', 1, null);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(children.length, 2, '退出后应该重新拉起来');
  assert.equal(stream.state().sources[0].restarts, 1);
});

test('createEventStream：stop 之后不再重启', async () => {
  const { spawn, children } = fakeSpawn();
  const stream = createEventStream({ dwsPath: 'dws', spawn, kinds: ['at-me'], restartDelayMs: 5 });
  stream.start();
  stream.stop();
  assert.equal(children[0].killed, true);
  children[0].emit('exit', 0, null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(children.length, 1, '主动停止后不应该再拉起');
});

test('parseTransport：解析 dws 的传输层状态行', () => {
  const t = parseTransport('[event] transport {"observed":true,"state":"degraded","source":"inferred","reconnect_count":12}');
  assert.equal(t.state, 'degraded');
  assert.equal(t.reconnectCount, 12);
  assert.equal(parseTransport('[event] ready event_key=user_im_message_receive_at'), null);
  assert.equal(parseTransport('随便一行日志'), null);
});

test('createEventStream：transport degraded 时 ready 置 false，重连后恢复', () => {
  const { spawn, children } = fakeSpawn();
  const stream = createEventStream({ dwsPath: 'dws', spawn, kinds: ['all-direct'] });
  stream.start();
  children[0].stdout.emit('data', '[event] ready event_key=user_im_message_receive_o2o_all\n');
  assert.equal(stream.state().ready, true);

  children[0].stdout.emit(
    'data',
    '[event] transport {"observed":true,"state":"degraded","source":"inferred","reconnect_count":12}\n'
  );
  assert.equal(stream.state().ready, false, 'dws 自己说 degraded 时不能还显示 ready');
  assert.equal(stream.state().sources[0].transport.state, 'degraded');

  children[0].stdout.emit(
    'data',
    '[event] transport {"observed":true,"state":"connected","source":"inferred","reconnect_count":12}\n'
  );
  assert.equal(stream.state().ready, true);
  assert.equal(stream.state().sources[0].transport.state, 'connected');
});

test('createEventStream：事件到达后 lastEventAt 出现在快照里', () => {
  const { spawn, children } = fakeSpawn();
  const stream = createEventStream({ dwsPath: 'dws', spawn, kinds: ['all-direct'] });
  stream.start();
  children[0].stdout.emit('data', '[event] ready event_key=x\n');
  children[0].stdout.emit('data', '{"conversationId":"cidX","text":"在吗"}\n');
  assert.ok(stream.state().sources[0].lastEventAt > 0);
});

test('createEventStream：stderr 上的 transport 状态也要认', () => {
  const { spawn, children } = fakeSpawn();
  const stream = createEventStream({ dwsPath: 'dws', spawn, kinds: ['at-me'] });
  stream.start();
  children[0].stderr.emit('data', '[event] ready event_key=user_im_message_receive_at\n');
  assert.equal(stream.state().ready, true);

  children[0].stderr.emit(
    'data',
    '[event] transport {"observed":true,"state":"degraded","source":"inferred","reconnect_count":12}\n'
  );
  assert.equal(stream.state().ready, false);
  assert.equal(stream.state().sources[0].transport.state, 'degraded');
});
