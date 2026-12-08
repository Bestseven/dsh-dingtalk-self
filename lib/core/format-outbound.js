/**
 * 出站排版：**长文字必须结构化**，短文字保持聊天口吻。
 *
 * 为什么需要：钉钉里一条糊成大段的文字没人读得下去；但把"好的，我来合版"也排版成
 * 小标题+分点，又立刻不像本人。所以这里按长度分档，只对长文字动手：
 *
 *   plain      (< softChars)      原样返回，一个字都不改
 *   soft       (softChars..long)  只做段落间距与列表行归一，不造结构、不加粗
 *   structured (>= longChars，或已有 3 条以上并列项)
 *              1) 首句当结论并加粗（markdown 档）
 *              2) 并列内容转成 `- ` 分点，每点一行
 *              3) "标签：内容" 的连续段落自动转成分点
 *              4) 段落之间补空行（钉钉单换行不保证断行）
 *
 * 三条硬约束：不删内容、不改链接、可重入（同一段文字格式化两次结果一致）。
 * 表格不做（钉钉 Markdown 不支持），标题最多三级。
 */

export const FORMAT_DEFAULTS = {
  enabled: true,
  /** 低于这个长度原样发，保持聊天口吻。 */
  softChars: 60,
  /** 达到这个长度就强制结构化。 */
  longChars: 180,
  /** 结论行的最大长度，超过就只取第一句。 */
  leadMaxChars: 70,
  /** 并列项至少几条才当作列表处理。 */
  minBullets: 3,
  /** 句子数达到这个量级也算「长文字」，即使没到 longChars。 */
  minSentences: 4
};

const LIST_ITEM = /^[ \t]*(?:[-*+•·]|\d+[.)]|\d+、)[ \t]+/;
const HEADING = /^[ \t]*#{1,6}[ \t]+/;
const LABEL_PARA = /^([^\n：:]{1,12})[：:][ \t]*([\s\S]+)$/;
const SENTENCE_END = /(?<=[。！？；!?;])/;
const MENTION_LINE = /^(?:<@[^>]+>|@\S+)/;

function normalize(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/[ \t]{3,}/g, '  ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function paragraphsOf(text) {
  return text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
}

/** 按句号切句（保留标点），用于取结论行和拆长段。 */
export function splitSentences(text) {
  return String(text ?? '')
    .split(/\n+/)
    .flatMap((line) => line.split(SENTENCE_END))
    .map((s) => s.trim())
    .filter(Boolean);
}

function isListItem(line) {
  return LIST_ITEM.test(line);
}

function listItemsOf(paragraph) {
  return paragraph.split('\n').filter((line) => isListItem(line)).length;
}

/** 行内枚举的识别：`1）` `2.` `(3)` `1、` 都算，至少出现 minBullets 次。 */
const ENUM_MARK = /(?:^|[\s：:，,；;。、])(?:\d+[.)、）]|[（(]\d+[)）])/g;

export function countInlineEnumerations(text) {
  ENUM_MARK.lastIndex = 0;
  const matches = String(text ?? '').match(ENUM_MARK) || [];
  return matches.length;
}

/** 一段里挤了 "1）… 2）… 3）…" 这种行内枚举时拆成多行分点。 */
function explodeInlineEnumeration(paragraph, minBullets, bullet = '- ') {
  if (paragraph.includes('\n')) return paragraph;
  if (countInlineEnumerations(paragraph) < minBullets) return paragraph;
  const parts = paragraph
    .split(/(?=(?:^|[\s：:，,；;。、])(?:\d+[.)、）]|[（(]\d+[)）]))/)
    .map((part) => part.trim().replace(/^[\s：:，,；;。、]+/, '').trim())
    .filter(Boolean);
  if (parts.length < minBullets) return paragraph;
  const isMarker = (part) => /^(?:\d+[.)、）]|[（(]\d+[)）])/.test(part);
  const prefix = isMarker(parts[0]) ? '' : parts.shift();
  const bullets = parts
    .map((part) => `${bullet}${part.replace(/^(?:\d+[.)、）]|[（(]\d+[)）])[ \t]*/, '').trim()}`)
    .join('\n');
  return prefix ? `${prefix}\n\n${bullets}` : bullets;
}

/** 中文长句里没有标点分段时，按逗号/分号保守折行（只换行、不加字）。 */
export function wrapClauses(paragraph, { maxLineChars = 70, minClauses = 3 } = {}) {
  const clauses = String(paragraph).split(/(?<=[，,；;。])/).map((s) => s.trim()).filter(Boolean);
  if (clauses.length < minClauses) return [paragraph];
  const pieces = [];
  let current = '';
  for (const clause of clauses) {
    if (!current) current = clause;
    else if ((current + clause).length <= maxLineChars) current += clause;
    else { pieces.push(current); current = clause; }
  }
  if (current) pieces.push(current);
  if (pieces.length <= 1) return [paragraph];
  return pieces.map((piece, index) => (index === pieces.length - 1
    ? piece
    : piece.replace(/[，,]$/, '')));
}

/** 已经排版过的文字不重复加工（保证可重入）。 */
function alreadyStructured(source, paragraphs, opts, mode) {
  const hasBlankLines = source.includes('\n\n');
  if (!hasBlankLines) return false;
  // 允许首块是 @提及 行，结论在第二块
  const leadBlock = paragraphs.find((p) => !MENTION_LINE.test(p)) || '';
  const boldLead = mode === 'markdown' && /^\*\*[^*\n]+\*\*/.test(leadBlock);
  const shortParagraphs = paragraphs.length >= 2 && paragraphs.every((p) => p.length <= opts.softChars);
  return boldLead || shortParagraphs;
}

/** 连续 "标签：内容" 段落 → 分点（只在同一「块」里、标签都很短时才转）。 */
function labelParagraphsToBullets(paragraphs, minBullets, bullet = '- ') {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length >= minBullets) {
      out.push(run.map((p) => (bullet === '- '
        ? `- **${p.label}**：${p.rest}`
        : `• ${p.label}：${p.rest}`)).join('\n'));
    } else {
      out.push(...run.map((p) => `${p.label}：${p.rest}`));
    }
    run = [];
  };
  for (const paragraph of paragraphs) {
    if (paragraph.includes('\n')) {
      flush();
      out.push(paragraph);
      continue;
    }
    const match = paragraph.match(LABEL_PARA);
    if (match) {
      run.push({ label: match[1].trim(), rest: match[2].trim() });
    } else {
      flush();
      out.push(paragraph);
    }
  }
  flush();
  return out;
}

function ensureBlankLinesAroundLists(blocks) {
  // 列表块前后各补一个空行：钉钉里紧贴段落的列表渲染不稳
  return blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n');
}

function boldLead(paragraph, maxChars, mode) {
  const sentences = splitSentences(paragraph);
  if (sentences.length === 0) return paragraph;
  let lead = sentences[0];
  let rest = paragraph.slice(paragraph.indexOf(lead) + lead.length).trim();
  if (lead.length > maxChars) {
    // 首句太长就只取到第一个逗号，避免把整段加粗
    const cut = lead.search(/[，,]/);
    if (cut > 12) {
      rest = `${lead.slice(cut + 1).trim()}${rest ? ` ${rest}` : ''}`;
      lead = lead.slice(0, cut + 1).replace(/[，,]$/, '');
    }
  }
  if (rest) {
    // 结论后面的短引导词补个冒号（"具体是" → "具体是："），只动第一行、不加字
    const [firstLine, ...others] = rest.split('\n');
    const needsColon = firstLine.trim().length > 0 && firstLine.trim().length <= 12
      && !/[。！？；：，,]$/.test(firstLine.trim());
    if (needsColon) rest = [`${firstLine.trim()}：`, ...others].join('\n');
  }
  if (mode === 'markdown' && !/^\*\*.+\*\*$/.test(lead)) {
    return { lead: `**${lead}**`, rest };
  }
  return { lead, rest };
}

/**
 * @param {string} text
 * @param {object} [options]
 * @param {'markdown'|'text'} [options.mode] 渠道：markdown 才加粗
 * @returns {{ text: string, applied: 'empty'|'plain'|'soft'|'structured', reason?: string }}
 */
export function formatOutbound(text, options = {}) {
  const opts = { ...FORMAT_DEFAULTS, ...options };
  const mode = options.mode === 'text' ? 'text' : 'markdown';
  const bullet = mode === 'text' ? '• ' : '- ';
  const source = normalize(text);
  if (!source) return { text: '', applied: 'empty' };
  if (opts.enabled === false) return { text: source, applied: 'plain', reason: 'disabled' };

  const bulletCount = listItemsOf(source);
  const looksStructured = bulletCount >= opts.minBullets;
  const sentenceCount = splitSentences(source).length;
  const commaClauses = (source.match(/[，,]/g) || []).length;
  const isLong = source.length >= opts.longChars
    // 以下三条都要求已经超过 softChars，避免把几句寒暄当成"长文字"
    || (source.length >= opts.softChars && sentenceCount >= opts.minSentences)
    || (source.length >= opts.softChars && countInlineEnumerations(source) >= opts.minBullets)
    // 中文长句常常一个句号到底：长度过线且逗号分句很碎，也算「长文字」
    || (source.length >= 120 && commaClauses >= 5);

  if (!isLong && !looksStructured && source.length < opts.softChars) {
    return { text: source, applied: 'plain', reason: 'short' };
  }

  const paragraphs = paragraphsOf(source);
  if (!isLong && !looksStructured) {
    return { text: ensureBlankLinesAroundLists(paragraphs), applied: 'soft' };
  }

  if (alreadyStructured(source, paragraphs, opts, mode)) {
    return { text: source, applied: 'structured', reason: 'already' };
  }

  // 先把行内枚举拆成分点；再把"没有结构的长段"按逗号保守折行
  let blocks = paragraphs.flatMap((paragraph) => {
    const exploded = explodeInlineEnumeration(paragraph, opts.minBullets, bullet);
    if (exploded !== paragraph) return [exploded];
    // 只有"一整面墙"的长段才折行：够长且逗号分句很碎
    if (paragraph.length >= 120 && !isListItem(paragraph.split('\n')[0])) {
      return wrapClauses(paragraph, { maxLineChars: opts.softChars + 10, minClauses: 4 });
    }
    return [paragraph];
  });
  blocks = labelParagraphsToBullets(blocks, opts.minBullets, bullet);

  // 首块（可能是 @提及 行）不当结论；结论取后面的第一段
  const head = [];
  let leadIndex = 0;
  while (leadIndex < blocks.length && MENTION_LINE.test(blocks[leadIndex])) {
    head.push(blocks[leadIndex].replace(HEADING, ''));
    leadIndex += 1;
  }

  const body = blocks.slice(leadIndex);
  if (body.length > 0) {
    const first = body[0];
    if (!isListItem(first.split('\n')[0])) {
      const { lead, rest } = boldLead(first, opts.leadMaxChars, mode);
      body[0] = [lead, rest].filter(Boolean).join('\n\n');
    }
  }

  const normalizedBody = body.map((block) => {
    const lines = block.split('\n').map((line) => {
      if (mode === 'markdown') return line.replace(HEADING, '### ');
      return line.replace(HEADING, '');
    });
    return lines.join('\n');
  });

  const out = ensureBlankLinesAroundLists([...head, ...normalizedBody]);
  return { text: out, applied: 'structured' };
}
