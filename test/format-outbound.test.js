/**
 * 出站排版：短文字不动、长文字结构化、可重入、不丢内容。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { FORMAT_DEFAULTS, formatOutbound, splitSentences, wrapClauses } from '../lib/core/format-outbound.js';

const SHORT = '好的，我来合版。';
const MID = '这个我确认下再回你，另外那个工单我已经转给值班同学了，今天下班前应该有结论';
const REPORT = `@Vera Yang

有 T2 日志的是 SQ，搜索和验价都跑通了。

样本是 SIN–LAX 往返（SQ12 / SQ11），验价沿用本次搜索的 Economy Value（FF41SGL）报价，没有换品牌；本次只到验价，未下单。

供应有回包：AA、EK、QF（CERT 直连分别 200 / 33 / 100 条品牌报价，和 12-07 一致）

无返回：MH 报 42683 ERROR IN REDIRECTION；AC 报 401 POS not supported

没有权限：EY、TG（不在 M7DD 的 NDC 授权名单，44 家未授权名单里都有）

需要哪家的原始报文我可以单独贴，T2 日志目前只有 SQ 这一组。`;
const ENUMS = '结论先给你：三家都跑通了。具体是：1）SQ 搜索和验价都通过，报价沿用了 Economy Value，没有换品牌；2）AA 有回包但条数少，只有 200 条；3）MH 直接报错 42683，属于对方重定向问题；4）AC 报 401 POS not supported，需要确认授权。';
const WALL = '我看了下 T2 的日志，搜索和验价都跑通了，样本是 SIN-LAX 往返（SQ12/SQ11），验价沿用 Economy Value 报价没有换品牌，本次只到验价没有下单，另外 AA/EK/QF 有回包但 MH 报 42683 错误、AC 报 401 not supported，EY 和 TG 不在授权名单里所以没权限，需要哪家原始报文我可以单独贴。';

test('短消息：一个字都不改', () => {
  const out = formatOutbound(SHORT);
  assert.equal(out.applied, 'plain');
  assert.equal(out.text, SHORT);
  assert.equal(formatOutbound('').applied, 'empty');
});

test('中等长度：只归一空行，不加粗、不造分点', () => {
  const input = `这个需求我看了下，主要是把选座的门票和行李的单价分开算，避免行前涨价的时候两边对不上。\n\n\n\n另外供应那边要确认一下 Amadeus 的报价里有没有包含税费，别最后出票才发现差了几十块。`;
  const out = formatOutbound(input);
  assert.equal(out.applied, 'soft');
  assert.ok(!out.text.includes('**'), '中等长度不加粗');
  assert.ok(!out.text.includes('- '), '中等长度不造分点');
  assert.ok(!/\n{3,}/.test(out.text), '连续空行压到最多一行');
});

test('长报告：@提及保留在首行，首句结论加粗，并列段落转分点', () => {
  const out = formatOutbound(REPORT);
  assert.equal(out.applied, 'structured');
  assert.ok(out.text.startsWith('@Vera Yang\n\n'), '@提及不能被挪走或加粗');
  assert.ok(out.text.includes('**有 T2 日志的是 SQ，搜索和验价都跑通了。**'), '首句结论要加粗');
  assert.ok(out.text.includes('- **供应有回包**：AA、EK、QF'), '标签段落转成分点并保留标签');
  assert.ok(out.text.includes('- **无返回**：MH 报 42683'), '其余并列项同样转分点');
  assert.ok(out.text.includes('- **没有权限**：EY、TG'));
});

test('行内枚举（1）2）3））拆成分点，引导句留作结论', () => {
  const out = formatOutbound(ENUMS);
  assert.equal(out.applied, 'structured');
  assert.ok(out.text.includes('**结论先给你：三家都跑通了。**'));
  assert.ok(out.text.includes('具体是：'), '引导词保留并补冒号');
  for (const piece of ['SQ 搜索和验价都通过', 'AA 有回包但条数少', 'MH 直接报错 42683', 'AC 报 401 POS not supported']) {
    assert.ok(out.text.includes(`- ${piece}`), `应转成单独分点：${piece}`);
  }
});

test('整面墙的长句：按逗号保守折行，首段当结论', () => {
  const out = formatOutbound(WALL);
  assert.equal(out.applied, 'structured');
  const paragraphs = out.text.split('\n\n');
  assert.ok(paragraphs.length >= 3, '长墙要切成多段');
  assert.ok(paragraphs[0].startsWith('**') && paragraphs[0].endsWith('**'), '首段加粗作结论');
  for (const paragraph of paragraphs) {
    const plain = paragraph.replace(/\*\*/g, '');
    assert.ok(plain.length <= 90, `每段不宜过长：${plain.length}`);
  }
});

test('纯文本渠道：不加粗，分点用 •', () => {
  const out = formatOutbound(ENUMS, { mode: 'text' });
  assert.ok(!out.text.includes('**'), '纯文本不能出现 Markdown 记号');
  assert.ok(out.text.includes('• SQ 搜索和验价都通过'), '纯文本用 • 分点');
});

test('可重入：格式化两次结果一致', () => {
  for (const [name, input] of Object.entries({ REPORT, ENUMS, WALL, MID, SHORT })) {
    const once = formatOutbound(input).text;
    const twice = formatOutbound(once).text;
    assert.equal(twice, once, `${name} 应幂等`);
    const textTwice = formatOutbound(formatOutbound(input, { mode: 'text' }).text, { mode: 'text' }).text;
    assert.equal(textTwice, formatOutbound(input, { mode: 'text' }).text, `${name} 纯文本应幂等`);
  }
});

test('不丢内容：原文里的关键事实与链接都要在', () => {
  const input = `${REPORT}\n\n日志在这里：http://kibana.t2-new.pkfare.io/app/r/s/U4Ixt`;
  const out = formatOutbound(input).text;
  for (const token of ['SQ12 / SQ11', 'FF41SGL', '42683', '401 POS not supported', '44 家', 'http://kibana.t2-new.pkfare.io/app/r/s/U4Ixt']) {
    assert.ok(out.includes(token), `不能丢：${token}`);
  }
  const countClauses = (text) => (text.match(/[，,；;。]/g) || []).length;
  assert.ok(countClauses(out) <= countClauses(input), '只允许删掉折行处的多余逗号，不能新增分句');
});

test('关闭开关后原样返回', () => {
  const out = formatOutbound(WALL, { enabled: false });
  assert.equal(out.applied, 'plain');
  assert.equal(out.text, WALL.replace(/\n{3,}/g, '\n\n').trim());
});

test('工具函数：splitSentences / wrapClauses', () => {
  assert.deepEqual(splitSentences('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？']);
  assert.deepEqual(wrapClauses('短句，不折。'), ['短句，不折。']);
  const pieces = wrapClauses('一，二，三，四，五，六，七，八，九，十，十一，十二，十三，十四', { maxLineChars: 10 });
  assert.ok(pieces.length > 1, '超长逗号串要折成多段');
  assert.ok(pieces.slice(0, -1).every((p) => !/[，,]$/.test(p)), '非末段去掉尾逗号');
});

test('默认阈值可覆盖', () => {
  assert.equal(FORMAT_DEFAULTS.longChars, 180);
  assert.equal(FORMAT_DEFAULTS.softChars, 60);
  assert.equal(formatOutbound(MID, { longChars: 20 }).applied, 'structured', '阈值调低后中等长度也应结构化');
});
