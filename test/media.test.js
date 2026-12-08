import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanupMedia, prepareImageMessages, sniffImageExt } from '../lib/core/media.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(8)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(4)]);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-media-'));
}

test('按文件头识别图片格式（扩展名不可信）', () => {
  assert.equal(sniffImageExt(PNG), '.png');
  assert.equal(sniffImageExt(JPEG), '.jpg');
  assert.equal(sniffImageExt(GIF), '.gif');
  assert.equal(sniffImageExt(WEBP), '.webp');
  assert.equal(sniffImageExt(Buffer.from('not an image at all')), '');
  assert.equal(sniffImageExt(Buffer.alloc(4)), '');
});

test('下载后按真实格式改名：read_image 不会被扩展名卡住', async () => {
  const dir = tmpDir();
  const download = async ({ output }) => {
    fs.writeFileSync(output, PNG);
    return { ok: true, path: output };
  };
  const out = await prepareImageMessages(
    [{ messageId: 'm1', openMessageId: 'om1', text: '', images: [{ mediaId: '$a' }] }],
    { download, dir, chatId: 'cid-1', maxCount: 2 }
  );
  const img = out[0].images[0];
  assert.match(img.localPath, /\.png$/);
  assert.ok(fs.existsSync(img.localPath));
  assert.equal(fs.existsSync(img.localPath.replace(/\.png$/, '.bin')), false);
  assert.equal(img.error, undefined);
});

test('超过张数上限的图不下，标原因而不是整轮失败', async () => {
  const dir = tmpDir();
  let calls = 0;
  const download = async ({ output }) => { calls += 1; fs.writeFileSync(output, PNG); return { ok: true, path: output }; };
  const out = await prepareImageMessages(
    [
      { messageId: 'm1', images: [{ mediaId: '$1' }] },
      { messageId: 'm2', images: [{ mediaId: '$2' }] },
      { messageId: 'm3', images: [{ mediaId: '$3' }] }
    ],
    { download, dir, chatId: 'cid', maxCount: 2 }
  );
  assert.equal(calls, 2);
  assert.ok(out[0].images[0].localPath);
  assert.ok(out[1].images[0].localPath);
  assert.match(out[2].images[0].error, /上限/);
});

test('下载失败、mediaId 缺失、非图片内容都只标记不抛错', async () => {
  const dir = tmpDir();
  const download = async ({ output, mediaId }) => {
    if (mediaId === '$bad') return { ok: false, error: { message: 'download-media 退出码 1' } };
    if (mediaId === '$html') { fs.writeFileSync(output, 'not really an image'); return { ok: true, path: output }; }
    fs.writeFileSync(output, JPEG);
    return { ok: true, path: output };
  };
  const out = await prepareImageMessages(
    [
      { messageId: 'a', images: [{ mediaId: '$bad' }] },
      { messageId: 'b', images: [{ mediaId: '' }] },
      { messageId: 'c', images: [{ mediaId: '$html' }] },
      { messageId: 'd', images: [{ mediaId: '$ok' }] },
      { messageId: 'e', text: '纯文字消息' }
    ],
    { download, dir, chatId: 'cid', maxCount: 5 }
  );
  assert.match(out[0].images[0].error, /download-media/);
  assert.match(out[1].images[0].error, /mediaId/);
  assert.match(out[2].images[0].error, /图片格式/);
  assert.match(out[3].images[0].localPath, /\.jpg$/);
  assert.equal(out[4].images, undefined);
  assert.equal(out[4].text, '纯文字消息');
});

test('单张超限直接删掉，不留在状态目录', async () => {
  const dir = tmpDir();
  const download = async ({ output }) => { fs.writeFileSync(output, Buffer.concat([PNG, Buffer.alloc(2048)])); return { ok: true, path: output }; };
  const out = await prepareImageMessages(
    [{ messageId: 'big', images: [{ mediaId: '$big' }] }],
    { download, dir, chatId: 'cid', maxCount: 1, maxBytes: 1024 }
  );
  assert.match(out[0].images[0].error, /MB|KB|超过/);
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('已落盘的图重试时不再下载；过期文件被清理', async () => {
  const dir = tmpDir();
  const existing = path.join(dir, 'existing.png');
  fs.writeFileSync(existing, PNG);
  const old = path.join(dir, 'old.png');
  fs.writeFileSync(old, PNG);
  fs.utimesSync(old, new Date(Date.now() - 5 * 86400000), new Date(Date.now() - 5 * 86400000));
  let calls = 0;
  const download = async () => { calls += 1; return { ok: false, error: { message: '不该再下' } }; };
  const out = await prepareImageMessages(
    [{ messageId: 'm', images: [{ mediaId: '$a', localPath: existing }] }],
    { download, dir, chatId: 'cid', keepDays: 1 }
  );
  assert.equal(calls, 0);
  assert.equal(out[0].images[0].localPath, existing);
  assert.equal(fs.existsSync(old), false);

  const removed = cleanupMedia(dir, { keepDays: 0 });
  assert.equal(removed, 0, 'keepDays=0 表示不清理');
});
