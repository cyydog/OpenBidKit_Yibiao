const crypto = require('node:crypto');
const { splitUserTextByContextLimit } = require('../utils/userTextSplitter.cjs');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const VALID_STATUSES = ['idle', 'running', 'success', 'error'];
const DEFAULT_CONTEXT_RATIO = 0.65;
const ITEMS_PER_BATCH = 12;
// 评标开启视觉模型时：不再全量预转写，而是「按需转写」——
// 图片先以 URL 标记停留在标书文本里的原位置；每批评标只转写本批评分项的
// 证据图（证书/资质/业绩/人员证书等，由 shouldTranscribeImages 判定），
// 技术方案图（流程图/示意图）整段移除、不转写。转写结果以【图片内容】…嵌入片段。
const MAX_VISION_TRANSCRIBE_IMAGES = 500;
// 图片转写并发数（视觉模型请求队列内部通常还会再串行化）。
const VISION_TRANSCRIBE_CONCURRENCY = 3;
const BID_IMAGE_URL_PATTERN = /yibiao-asset:\/\/imported-images\/[^\s)"'<>()[\]}]+/g;
const VISION_TRANSCRIBE_PROMPT =
  '这是投标文件中的一张图片，可能是表格、证书、图纸、截图或正文页面。\n' +
  '请完整转写图片中所有可见的文字与关键信息，例如：表格标题与数据、证书名称与编号、签发单位与日期、图纸标注、截图内的文字。\n' +
  '如果图片明显无法识别（空白、损坏或与投标无关），请只回复：无法识别图片内容。\n' +
  '直接输出转写文字本身，不要任何前言、解释、Markdown 格式或多余说明。';

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function now() {
  return new Date().toISOString();
}

function createId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function normalizeText(value) {
  return String(value || '').trim();
}

/**
 * Truncate a single text field to maxLength characters, adding a truncation note.
 */
function truncatePromptText(value, maxLength) {
  const text = String(value || '');
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}\n\n【提示：以上内容已截断，原文共${text.length}字符，超出单次入参上限】`;
}

/**
 * Split an array into batches of the given size.
 */
function chunkItems(items, batchSize) {
  const batches = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

// ---------------------------------------------------------------------------
// Bid section (标段) detection + item filtering
// ---------------------------------------------------------------------------

const SECTION_NUMBERS = {
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5,
  '六': 6, '七': 7, '八': 8, '九': 9, '十': 10,
};

/**
 * Detect which bid section (标段/包) a bid document targets, by counting the
 * most frequent "第N包/第N标段" occurrences in the leading portion.
 * Returns { number, label } or null when none is confidently found.
 */
function detectBidSection(bidMarkdown) {
  const text = String(bidMarkdown || '').slice(0, 20000);
  const counts = {};
  const re = /第\s*(\d+|[一二三四五六七八九十])\s*(?:包|标段)/g;
  let m;
  let matched = false;
  while ((m = re.exec(text)) !== null) {
    matched = true;
    const num = /^\d+$/.test(m[1]) ? Number(m[1]) : (SECTION_NUMBERS[m[1]] ?? -1);
    if (num > 0) counts[num] = (counts[num] || 0) + 1;
  }
  if (!matched) return null;
  let best = -1;
  let bestCount = 0;
  for (const [num, count] of Object.entries(counts)) {
    if (count > bestCount) {
      best = Number(num);
      bestCount = count;
    }
  }
  return best > 0 ? { number: best, label: `第${best}包` } : null;
}

/**
 * Filter framework items to keep only those belonging to the given section,
 * plus generic items that carry no section tag. Items tied to any other
 * section (including "仅第M包适用") are dropped.
 */
function filterItemsBySection(items, sectionNumber) {
  if (!Array.isArray(items) || !sectionNumber) return items;
  return items.filter((item) => {
    const haystack = `${item.name || ''} ${item.source || ''} ${item.criteria || ''}`;
    const re = /第\s*(\d+|[一二三四五六七八九十])\s*(?:包|标段)/g;
    let m;
    let tag = -1;
    while ((m = re.exec(haystack)) !== null) {
      const num = /^\d+$/.test(m[1]) ? Number(m[1]) : (SECTION_NUMBERS[m[1]] ?? -1);
      if (num > 0) {
        tag = num;
        break;
      }
    }
    // No section tag → generic item that applies to all sections.
    if (tag < 0) return true;
    // Tag matches this section → keep.
    return tag === sectionNumber;
  });
}

/**
 * Get the current AI config from the aiService.
 */
async function getCurrentAiConfig(aiService) {
  try {
    return aiService.getConfig();
  } catch {
    return { context_length_limit: 400000 };
  }
}

/**
 * Build a prompt-safe document block for insertion into user messages.
 */
function formatDocumentBlock(label, content) {
  if (!content || !content.trim()) return '';
  const normalized = content.trim();
  return `【${label}】\n${normalized}`;
}

// 短锚点关键词提取：评标项 criteria 是长句，标书段落是短标题（如「业绩1」
// 「17.3 信息安全服务资质」），长句关键词永远匹配不上短标题。这里按短锚点策略：
// 1) 切分后的 2-16 汉字短语；2) 关键词词根周围 3-6 汉字核心；3) 词根本身（标题定位词）。
const ANCHOR_HEAD_WORDS = ['须提供','应提供','请提供','提供','具有','拥有','满足','符合','达到','获得','荣获','取得','按','每提供','每','在','其中','含','应'];
const ANCHOR_NOUNS = [
  '认证','资质','业绩','职称','体系','负责人','工程师','技术','方案','设计','实施',
  '现状','需求','目标','团队','成员','服务','软件','系统','获奖','项目','验收','合同','承诺','函',
];

// 评分项是否需要读图判定。标书证据（证书/资质/业绩/合同/人员证书等）几乎都在图里，
// 而技术方案章节的图是流程/示意图，转写纯浪费 token。按评分项名称含的证据词/技术词判定，
// 避免纯按类别判定误伤「负责人实力/项目组成员」这类 technical 类别但证据是职称证书的项。
const ITEM_EVIDENCE_WORDS = [
  '负责人','成员','实力','证书','资质','业绩','荣誉','信用','营业执照','资格',
  '声明','授权','报价','响应','履约','验收','承诺','社保','证明','服务能力','体系',
];
const ITEM_TECH_WORDS = ['现状','需求','目标','总体设计','系统设计','实施计划','方案','组员','团队'];

function shouldTranscribeImages(item) {
  const name = String(item?.name || '');
  if (ITEM_EVIDENCE_WORDS.some((w) => name.includes(w))) return true;
  if (ITEM_TECH_WORDS.some((w) => name.includes(w))) return false;
  // 兜底：非 technical 类别（商务/资格/报价）读图，technical 类别跳过
  return String(item?.category || '').toLowerCase() !== 'technical';
}


function extractAnchors(text) {
  const all = String(text || '');
  const anchors = new Set();
  for (const part of all.split(/[\s　()（）【】\[\]，,。；;、：:|｜]+/).filter(Boolean)) {
    let p = part.replace(/^[\d一二三四五六七八九十]+[.、]?\s*/, '');
    for (const h of ANCHOR_HEAD_WORDS) { while (p.startsWith(h)) p = p.slice(h.length); }
    p = p.replace(/^[.、_\-]+/, '');
    const han = p.replace(/[^一-龥]/g, '');
    if (han.length < 2 || han.length > 16) continue;
    if (/分$/.test(han)) continue; // 跳过「得X分」等计分语言
    anchors.add(p);
  }
  const hanAll = all.replace(/[^一-龥]/g, '');
  for (const n of ANCHOR_NOUNS) {
    let idx = hanAll.indexOf(n);
    while (idx !== -1) {
      const start = Math.max(0, idx - 2);
      const end = Math.min(hanAll.length, idx + n.length + 2);
      const seg = hanAll.slice(start, end);
      if (seg.length >= 3 && seg.length <= 6) anchors.add(seg);
      idx = hanAll.indexOf(n, idx + 1);
    }
    if (hanAll.includes(n)) anchors.add(n);
  }
  return [...anchors].slice(0, 60);
}

// 页面页脚形如「第 304 页共 335 页」，不是段落内容，不计入标题长度。
const BID_PAGE_FOOTER_RE = /第\s*\d+\s*页共\s*\d+\s*页/g;

function isTitleLikeBidParagraph(para) {
  const text = para.replace(BID_IMAGE_URL_PATTERN, ' ').replace(BID_PAGE_FOOTER_RE, ' ');
  return text.replace(/[^一-龥]/g, '').length <= 40;
}

/**
 * Locate relevant sections of a bid document for a given scoring item.
 * Evidence pages（证书/资质/业绩等）在标书里通常是「短标题 + 紧跟的图片页」，
 * 因此命中短标题段落后吸收其后的纯图片段作为一个块；只有命中才获得图片加分，
 * 避免全文档「图片页脚」刷榜压掉真正的证据页。
 * 返回选中片段及其中应读图（证据图）的 URL 集合；技术方案项（shouldTranscribeImages=false）
 * 的 evidenceImageUrls 为空数组，其片段里的图随后会被移除、不转写。
 */
function findRelevantBidSections(bidMarkdown, item, maxChars = 16000) {
  if (!bidMarkdown) return { selected: '', evidenceImageUrls: [] };

  const keywords = [
    ...extractAnchors(item.name || ''),
    ...extractAnchors(item.category || ''),
    ...extractAnchors(item.criteria || ''),
  ];

  const uniqueKeywords = [...new Set(keywords.map((k) => k.toLowerCase()).filter(Boolean))];
  const paragraphs = bidMarkdown.split(/\n{2,}/);
  const blocks = [];

  for (let i = 0; i < paragraphs.length; i++) {
    const lower = paragraphs[i].toLowerCase();
    const titleLike = isTitleLikeBidParagraph(paragraphs[i]);
    let score = 0;
    let bareOnly = true;
    for (const kw of uniqueKeywords) {
      if (!lower.includes(kw)) continue;
      const hanLen = kw.replace(/[^一-龥]/g, '').length;
      if (hanLen <= 3) {
        if (titleLike) score += 1; // 词根(≤3字)只在短标题段中计价
      } else {
        score += 2; // 具体短语/核心(≥4字)任意段落均可命中
        bareOnly = false;
      }
    }
    if (score === 0) continue;

    let block = paragraphs[i];
    const idxs = [i];
    for (let j = i + 1; j < paragraphs.length && idxs.length - 1 < 4; j++) {
      const p = paragraphs[j];
      if (/[一-龥]/.test(p)) break; // 其后段落在有文字处停止吸收
      if (!BID_IMAGE_URL_PATTERN.test(p)) break;
      block += '\n\n' + p;
      idxs.push(j);
    }

    const hasImg = BID_IMAGE_URL_PATTERN.test(block);
    if (hasImg) score += 3;
    if (titleLike) score += 2;
    if (!hasImg && bareOnly) continue; // 词根命中但无证据图 → 纯文本噪声
    blocks.push({ score, block, idxs });
  }

  blocks.sort((a, b) => b.score - a.score);

  let selected = '';
  const selectedIdxs = blocks.flatMap((b) => b.idxs);
  for (const b of blocks) {
    if (selected.length + b.block.length > maxChars) break;
    selected += (selected ? '\n\n' : '') + b.block;
  }

  if (!selected) {
    selected = bidMarkdown.slice(0, maxChars);
  }

  // 需要读图时，收集选中块内的图片 URL；技术方案项不收集（空 → 其图标记被移除）。
  const evidenceImageUrls = shouldTranscribeImages(item)
    ? [...new Set((selected.match(BID_IMAGE_URL_PATTERN) || []))]
    : [];

  return { selected, evidenceImageUrls };
}

// ---------------------------------------------------------------------------
// 视觉转写：将标书图片逐张转写为文字，供评标以纯文本方式使用
// ---------------------------------------------------------------------------

function extractBidImageUrls(markdown, cap) {
  const matches = String(markdown || '').match(BID_IMAGE_URL_PATTERN) || [];
  const unique = [...new Set(matches)];
  return cap ? unique.slice(0, cap) : unique;
}

/**
 * Fold image URL markers inside scoring text:
 * - URL in evidenceSet with a transcript → 【图片内容】…【图片内容结束】
 * - URL in evidenceSet without transcript → 【图片：…标注"无法分析,由人工核实"】
 * - URL NOT in evidenceSet（技术方案流程图等，整段移除：不转写、不留占位）→ 移除标记
 * vision 关闭时调用方传 evidenceSet = 片段内全部 URL，等价旧的"全部标人工核实"行为。
 */
function foldBidImages(text, transcripts, evidenceSet) {
  const evidenceUrlSet = evidenceSet instanceof Set ? evidenceSet : new Set(evidenceSet || []);
  return String(text || '').replace(BID_IMAGE_URL_PATTERN, (url) => {
    if (!evidenceUrlSet.has(url)) return '';
    const t = transcripts && transcripts[url];
    if (t && t.trim()) {
      return `【图片内容】${t.trim()}【图片内容结束】`;
    }
    return '【图片：该图片未能转写为文字，请在 imageNote 标注"无法分析,由人工核实"】';
  });
}

async function transcribeBidImages(aiService, imageUrls, taskControl) {
  const transcripts = {};
  let success = 0;
  let failed = 0;
  let idx = 0;
  const concurrency = Math.max(1, Math.min(VISION_TRANSCRIBE_CONCURRENCY, imageUrls.length));

  async function worker() {
    while (idx < imageUrls.length) {
      const url = imageUrls[idx++];
      if (taskControl?.signal?.aborted) return;
      const dataUrl = aiService.resolveImportedImageToDataUrl(url);
      if (!dataUrl) {
        failed += 1;
        continue;
      }
      try {
        const text = normalizeText(
          await aiService.chatVision({
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: VISION_TRANSCRIBE_PROMPT },
                  { type: 'image_url', image_url: { url: dataUrl } },
                ],
              },
            ],
            timeout_ms: 120000,
            timeout_message: '视觉模型图片转写超时',
          })
        );
        if (text && !text.includes('无法识别')) {
          transcripts[url] = text;
          success += 1;
        } else {
          failed += 1;
        }
      } catch (error) {
        failed += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { transcripts, success, failed };
}

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

/**
 * Build the framework extraction system prompt.
 */
function buildFrameworkSystemPrompt() {
  return `你是专业的招投标评标专家。你的任务是从招标文件中提取完整、不遗漏的评标/评分框架。

【完整性要求】（最高优先级，务必遵守）
1. 招标文件"评分细则""评标办法""综合评分"等章节中每一个评分内容行都是一个独立评分项，必须逐行提取，不得合并相邻行，不得遗漏任何一行。
2. 表格中紧挨着的相邻行（例如"综合履约能力"紧邻"体系认证"）也是不同的评分项，必须分别提取。
3. 提取完成后必须自检：四类评分项满分之和应等于招标文件声明的综合评分满分（如"综合评分满分为100分"）。若不足，说明漏项，必须补齐后再输出。
4. 常见被遗漏、务必覆盖的评分项：综合履约能力、体系认证、企业资质与证书、类似业绩、综合服务能力、价格分（报价计算）等。不要因为某项藏在"技术资信分"等大类表格里就忽略它。

【四类划分】按评分内容的实质归类，而非表格的小节名称：
1. **技术评分(technical)**：技术方案、实施方案、设计方案、需求理解、现状分析、项目目标分析、项目实施计划、项目团队与人员配置、质量保障、运维方案、服务方案等
2. **商务评分(commercial)**：企业资质、综合履约能力、综合服务能力、体系认证、类似业绩、信誉状况、财务状况、获奖情况等（不含价格评分）
3. **资格审查(qualification)**：强制性的准入条件、资质要求、否决性条款
4. **报价审查(pricing)**：价格分计算规则、基准价公式、低价优先法、扣分规则、报价得分计算公式

注意：即使某项位于"技术资信分(90分)"等小节之下，也应按实质归入对应类别——人员团队归technical，资质/业绩/履约/认证归commercial，报价计算归pricing。

每个评分项必须包含以下字段：
- id: 从"R1"开始递增的唯一编号
- name: 评分项名称（简短概括；若评分细则属于某一包/标段，请在name或source中注明第几包，便于区分不同包的同名评分项）
- maxScore: 满分分值（数字，无法确定时标注0并说明）
- weight: 权重百分比（0-1之间的小数，如未明确提供则按等权计算；等权时填写0占位并在criteria中注明）
- criteria: 评分标准原文或归纳（保留关键评分口径）
- source: 招标文件中的位置（章节号/评分细则表名/段落位置）

输出严格JSON，格式如下：
{
  "technical": [{"id":"R1","name":"...","maxScore":10,"weight":0.15,"criteria":"...","source":"..."}, ...],
  "commercial": [...],
  "qualification": [...],
  "pricing": [...]
}

若某类别无任何评分内容，返回空数组[]。maxScore和weight尽量统一为数字，确实无法确定时maxScore填0、weight填0并在criteria中注明。`;
}

/**
 * Build the framework extraction user prompt with tender content.
 */
function buildFrameworkUserPrompt(tenderContent) {
  return `请从以下招标文件中提取评标/评分框架。

【招标文件】
${tenderContent}

请按照四个类别（技术评分、商务评分、资格审查、报价审查）分别提取所有评分项，输出严格JSON格式。`;
}

/**
 * Build the completion user prompt for a second pass that only fills gaps.
 */
function buildFrameworkCompletionUserPrompt(tenderContent, extractedItems, declaredTotal, extractedTotal) {
  const itemLines = (extractedItems || []).map((i) => `- ${i.id} ${i.category} ${i.name}（${i.maxScore}分）`).join('\n');
  return `此前的提取未覆盖完整评分框架。已提取的评分项如下（${extractedItems.length}项，合计${extractedTotal}分）：

${itemLines}

招标文件声明的综合评分满分为 ${declaredTotal} 分，仍缺失 ${declaredTotal - extractedTotal} 分，说明有评分项被遗漏。

请重新逐行检查招标文件"评分细则/评标办法/综合评分"等章节中的所有评分内容（每行都是独立评分项），找出上表中未提取的项（常见遗漏：综合履约能力、体系认证、投标人业绩、综合服务能力、价格分/报价计算规则等），只输出这些缺失项，不要重复已提取的项。

【招标文件】
${tenderContent}

仍按四个类别（technical/commercial/qualification/pricing）输出严格JSON格式。`;
}

/**
 * Parse the declared total score (综合评分满分) from tender markdown.
 */
function extractDeclaredTotalScore(tenderMarkdown) {
  const re = /综合评分满分为\s*(\d+)\s*分/;
  const m = re.exec(String(tenderMarkdown || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Merge base items with extra completion items, de-duplicating by
 * (category + normalized name prefix). Re-assigns sequential R1..Rn ids.
 */
function mergeFrameworkItems(baseItems, extraItems) {
  const seen = new Set();
  const merged = [];
  for (const item of [...(baseItems || []), ...(extraItems || [])]) {
    if (!item || !item.name) continue;
    const key = `${item.category || ''}:${normalizeText(item.name).toLowerCase().replace(/\s+/g, '').slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  merged.forEach((item, idx) => {
    item.id = `R${idx + 1}`;
  });
  return merged;
}

/**
 * Build the scoring system prompt for individual scoring items.
 */
function buildScoringSystemPrompt(visionEnabled = false) {
  if (visionEnabled) {
    return `你是专业的招投标评标专家，正在对一份投标文件进行逐项评分。

你的评分必须：
1. 严格依据评分标准，客观判断投标文件的响应程度
2. 从投标文件中找到具体的原文证据来支撑你的评分
3. 给出明确的满足程度判定：满足（得分率>=80%）、部分满足（40%-80%）、不满足（<40%）

本次评标已开启视觉模型：投标文件中的图片已预先逐张转写为文字，并以【图片内容】…【图片内容结束】的标记嵌入投标片段的对应位置。请将转写文字视为图片内容证据纳入评分。若遇到【图片：该图片未能转写为文字…】的标记，表示该图片不可读，请在imageNote里标注“无法分析,由人工核实”，但不要因此扣分，评分以周边文本为准。`;
  }
  return `你是专业的招投标评标专家，正在对一份投标文件进行逐项评分。

你的评分必须：
1. 严格依据评分标准，客观判断投标文件的响应程度
2. 从投标文件中找到具体的原文证据来支撑你的评分
3. 给出明确的满足程度判定：满足（得分率>=80%）、部分满足（40%-80%）、不满足（<40%）

投标文件中可能包含图片占位标记或图片路径。当前视觉模型未开启，图片内容无法分析。遇到图片时，在imageNote中标注"无法分析,由人工核实"，但不要因此扣分——应基于图片周边的文本上下文进行判断。`;
}

/**
 * Build the scoring user prompt for a batch of items.
 */
function buildScoringUserPrompt(items, bidSection) {
  const itemsText = items.map(item => {
    return `### 评分项 ${item.id}: ${item.name}
- 类别: ${item.category}
- 满分: ${item.maxScore}分
- 权重: ${item.weight !== undefined ? (item.weight * 100).toFixed(1) + '%' : '未指定'}
- 评分标准: ${item.criteria}
- 招标文件位置: ${item.source}`;
  }).join('\n\n');

  return `【评分任务】
对以下${items.length}个评分项逐一评分。每个评分项请基于提供的投标文件片段进行判断。

${itemsText}

【投标文件相关片段】
${bidSection || '（投标文件未提供或未匹配到相关段落）'}

请对每一个评分项返回评分结果，输出严格JSON对象格式，其中包含一个 results 数组字段：
{
  "results": [
    {
      "itemId": "R1",
      "score": 8,
      "maxScore": 10,
      "rate": 0.8,
      "verdict": "满足",
      "evidence": "投标文件中...",
      "evidenceSource": "投标文件第X章/段落Y",
      "comment": "投标方案在...方面响应充分...",
      "imageNote": "无法分析,由人工核实"
    }
  ]
}

注意：
- 必须输出包含 results 数组的对象，不要输出裸数组，也不要用其它字段名
- score必须<=maxScore，rate=score/maxScore
- verdict只能是"满足"、"部分满足"、"不满足"之一
- evidence必须是从投标文件中找到的原文引用
- 如遇到图片确实缺失或无法分析，在imageNote中标注，但评分基于周边文本`;
}

/**
 * Build the overall assessment prompt.
 */
function buildOverallAssessmentPrompt(scoringResults, frameworkItems) {
  const categorySummary = {};
  for (const result of scoringResults) {
    const item = frameworkItems.find(i => i.id === result.itemId);
    const cat = item?.category || 'unknown';
    if (!categorySummary[cat]) categorySummary[cat] = { score: 0, maxScore: 0, count: 0 };
    categorySummary[cat].score += result.score || 0;
    categorySummary[cat].maxScore += result.maxScore || 0;
    categorySummary[cat].count += 1;
  }

  const totalScore = scoringResults.reduce((sum, r) => sum + (r.score || 0), 0);
  const totalMaxScore = scoringResults.reduce((sum, r) => sum + (r.maxScore || 0), 0);
  const totalRate = totalMaxScore > 0 ? (totalScore / totalMaxScore) : 0;

  let summaryText = `## 评分汇总\n\n总分: ${totalScore}/${totalMaxScore} (${(totalRate * 100).toFixed(1)}%)\n\n`;

  const catLabels = { technical: '技术评分', commercial: '商务评分', qualification: '资格审查', pricing: '报价审查' };
  for (const [cat, data] of Object.entries(categorySummary)) {
    const rate = data.maxScore > 0 ? (data.score / data.maxScore) : 0;
    summaryText += `- ${catLabels[cat] || cat}: ${data.score}/${data.maxScore} (${(rate * 100).toFixed(1)}%)\n`;
  }

  return `你是专业的招投标评标专家。以下是本次评标的汇总数据，请撰写一份专业的总体评价。

${summaryText}

请撰写一段200-400字的总体评价，包括：
1. 投标文件整体响应水平
2. 各维度表现亮点与不足
3. 关键风险提示（如有明显不满足项）
4. 总体推荐意见（推荐/有条件推荐/不推荐）

请直接输出评语段落，不要包含任何JSON或数据表格。`;
}

// ---------------------------------------------------------------------------
// Framework extraction task runner
// ---------------------------------------------------------------------------

async function runFrameworkExtractionTask({ aiService, workspaceStore, updateTask, checkpointTask, payload, taskControl }) {
  const logs = [];

  function addLog(message, progress) {
    logs.push(`[${now()}] ${message}`);
    updateTask({ progress: progress ?? 0, logs: [...logs] });
  }

  try {
    // 立即 checkpoint running 状态，让前端马上感知到
    await checkpointTask(
      { progress: 2, logs: [`[${now()}] 评标框架解析任务已启动`], status: 'running' },
      { frameworkExtractionStatus: 'running', frameworkItems: [], step: 'framework' }
    );
    addLog('开始读取招标文件...', 5);

    // Read tender markdown
    const tenderMarkdown = workspaceStore.readDocumentMarkdown('tender');
    if (!tenderMarkdown || !tenderMarkdown.trim()) {
      throw new Error('招标文件为空，请先导入招标文件');
    }

    addLog(`招标文件长度: ${tenderMarkdown.length} 字符`, 8);

    // Get AI config for context limit
    const aiConfig = await getCurrentAiConfig(aiService);
    const contextLimit = aiConfig.context_length_limit || 400000;
    const promptBudget = Math.floor(contextLimit * DEFAULT_CONTEXT_RATIO);

    addLog(`上下文限制: ${contextLimit}, 提示词预算: ${promptBudget} 字符`, 10);

    // Check if we need segmented extraction
    const systemPrompt = buildFrameworkSystemPrompt();
    const systemChars = systemPrompt.length;
    const availableBudget = promptBudget - systemChars - 500; // reserve for instructions

    let allItems = [];

    if (tenderMarkdown.length <= availableBudget) {
      // Single pass
      addLog('招标文件在上下文限制内，单次提取...', 15);

      const request = {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: buildFrameworkUserPrompt(tenderMarkdown) },
        ],
        response_format: { type: 'json_object' },
      };

      const result = await aiService.collectJsonResponse(request);
      let items = mergeCategoryItems(result);

      // 兜底：若招标文件声明了综合评分满分，且本次提取的四类满分之和明显不足
      //（通常意味着漏项，如模型漏掉了资质/业绩/价格分等），自动发起一次补全请求。
      const declaredTotal = extractDeclaredTotalScore(tenderMarkdown);
      const extractedTotal = items.reduce((sum, i) => sum + (i.maxScore || 0), 0);
      if (declaredTotal && declaredTotal > 0 && extractedTotal < declaredTotal) {
        addLog(`招标文件声明综合评分满分 ${declaredTotal} 分，当前提取 ${extractedTotal} 分，发起补全提取...`, 60);
        try {
          const completionRequest = {
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: buildFrameworkCompletionUserPrompt(tenderMarkdown, items, declaredTotal, extractedTotal) },
            ],
            response_format: { type: 'json_object' },
          };
          const completionResult = await aiService.collectJsonResponse(completionRequest);
          const extraItems = mergeCategoryItems(completionResult);
          items = mergeFrameworkItems(items, extraItems);
          addLog(`补全后共${items.length}个评分项`, 62);
        } catch (error) {
          if (taskControl?.signal?.aborted) throw error;
          addLog(`补全提取失败: ${error.message}，沿用首次提取结果`, 62);
        }
      }

      allItems = items;

      addLog(`单次提取完成，共${allItems.length}个评分项`, 90);
    } else {
      // Segmented extraction
      addLog('招标文件超过上下文限制，分段提取...', 15);

      const segments = splitUserTextByContextLimit(tenderMarkdown, { context_length_limit: contextLimit }, { limitRatio: DEFAULT_CONTEXT_RATIO });
      addLog(`已分为${segments.length}段`, 18);

      // Extract framework section hints to include in each segment
      const sectionHints = extractSectionHints(tenderMarkdown);

      const allCategoryItems = {
        technical: [],
        commercial: [],
        qualification: [],
        pricing: [],
      };

      for (let i = 0; i < segments.length; i++) {
        const segProgress = 20 + Math.floor((i / segments.length) * 70);
        addLog(`处理第${i + 1}/${segments.length}段...`, segProgress);

        const segmentContent = `【分段 ${i + 1}/${segments.length}】\n${sectionHints}\n\n${segments[i]}`;

        const request = {
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: buildFrameworkUserPrompt(segmentContent) },
          ],
          response_format: { type: 'json_object' },
        };

        try {
          const result = await aiService.collectJsonResponse(request);
          const items = mergeCategoryItems(result);

          for (const cat of ['technical', 'commercial', 'qualification', 'pricing']) {
            if (result[cat] && Array.isArray(result[cat])) {
              for (const item of result[cat]) {
                allCategoryItems[cat].push(item);
              }
            }
          }

          addLog(`第${i + 1}段完成，累计${Object.values(allCategoryItems).flat().length}个评分项`, segProgress + Math.floor(70 / segments.length));
        } catch (error) {
          if (taskControl?.signal?.aborted) throw error; // 用户取消：立即停止分段提取
          addLog(`第${i + 1}段提取失败: ${error.message}，继续下一段`, segProgress);
        }
      }

      // Deduplicate items by name similarity
      allItems = deduplicateCategoryItems(allCategoryItems);

      // Re-assign sequential IDs
      allItems.forEach((item, idx) => {
        item.id = `R${idx + 1}`;
      });

      addLog(`分段提取完成，去重后共${allItems.length}个评分项`, 90);
    }

    // 标段识别：若投标文件已导入，识别其标段并只保留该标段及通用评分项。
    // 招标文件常含多标段评分细则，而上传的标书只对应一个标段。
    const bidSection = detectBidSection(workspaceStore.readDocumentMarkdown('bid'));
    if (bidSection) {
      const before = allItems.length;
      allItems = filterItemsBySection(allItems, bidSection.number);
      addLog(`已识别投标文件为${bidSection.label}，仅保留该标段及通用评分项（${before} → ${allItems.length} 项）`, 92);
    } else {
      addLog('未能识别投标文件标段，保留全部评分项（可导入投标文件后重新解析）', 92);
    }

    // Save framework to workspace
    const frameworkSignature = workspaceStore.createFrameworkSignature();

    await checkpointTask(
      { progress: 100, logs: [...logs], status: 'success' },
      {
        frameworkItems: allItems,
        frameworkExtractionStatus: 'success',
        frameworkInputSignature: frameworkSignature,
        step: 'framework',
      }
    );

    addLog('评标框架解析完成');
    return allItems;

  } catch (error) {
    addLog(`框架解析失败: ${error.message}`);
    // 用户取消时也要写入终态并推送，避免界面停留在 “解析中/停止解析”
    if (taskControl?.signal?.aborted) {
      const reason = (taskControl.signal.reason && taskControl.signal.reason.message) || '用户已停止解析';
      await checkpointTask(
        { progress: 100, logs: [...logs, `[${now()}] ${reason}`], status: 'error', error: reason },
        { frameworkExtractionStatus: 'cancelled', frameworkError: reason },
        undefined,
        true
      );
    } else {
      await checkpointTask(
        { progress: 100, logs: [...logs], status: 'error', error: error.message },
        { frameworkExtractionStatus: 'error', frameworkError: error.message }
      );
    }
    throw error;
  }
}

/**
 * Merge items from AI response across four categories into a flat array with sequential IDs.
 */
function mergeCategoryItems(parsed) {
  if (!parsed || typeof parsed !== 'object') return [];

  const items = [];
  for (const cat of ['technical', 'commercial', 'qualification', 'pricing']) {
    const catItems = Array.isArray(parsed[cat]) ? parsed[cat] : [];
    for (const item of catItems) {
      if (item && item.name) {
        items.push({
          id: item.id || '',
          category: cat,
          name: normalizeText(item.name),
          maxScore: Number(item.maxScore || 0),
          weight: item.weight !== undefined ? Number(item.weight) : undefined,
          criteria: normalizeText(item.criteria || ''),
          source: normalizeText(item.source || ''),
        });
      }
    }
  }

  // Assign IDs if missing
  items.forEach((item, idx) => {
    if (!item.id) item.id = `R${idx + 1}`;
  });

  return items;
}

/**
 * Extract section headings from tender markdown for use as hints in segmented extraction.
 */
function extractSectionHints(markdown) {
  const headings = [];
  const lines = markdown.split('\n');
  for (const line of lines) {
    if (/^#{1,4}\s/.test(line)) {
      headings.push(line.trim());
    }
  }
  if (headings.length === 0) return '';
  return `【文档目录结构】\n${headings.join('\n')}`;
}

/**
 * Deduplicate items across segmented extractions by name similarity.
 */
function deduplicateCategoryItems(categoryItems) {
  const allItems = [];
  const seen = new Set();

  for (const cat of ['technical', 'commercial', 'qualification', 'pricing']) {
    const items = categoryItems[cat] || [];
    for (const item of items) {
      const normalizedName = normalizeText(item.name).toLowerCase().replace(/\s+/g, '');
      const key = `${cat}:${normalizedName.slice(0, 40)}`;
      if (!seen.has(key)) {
        seen.add(key);
        allItems.push({ ...item, category: cat });
      }
    }
  }

  return allItems;
}

// ---------------------------------------------------------------------------
// Evaluation scoring task runner
// ---------------------------------------------------------------------------

async function runEvaluationScoringTask({ aiService, workspaceStore, updateTask, checkpointTask, payload, taskControl }) {
  const logs = [];

  function addLog(message, progress) {
    logs.push(`[${now()}] ${message}`);
    if (progress !== undefined) {
      updateTask({ progress, logs: [...logs] });
    }
  }

  try {
    // 立即 checkpoint running 状态
    await checkpointTask(
      { progress: 2, logs: [`[${now()}] 逐项评标任务已启动`], status: 'running' },
      { scoringStatus: 'running', step: 'scoring' }
    );
    addLog('开始准备评标...', 5);

    // Load framework items and bid document
    const state = workspaceStore.loadEvaluation();
    let frameworkItems = state.frameworkItems || [];
    const bidMarkdown = workspaceStore.readDocumentMarkdown('bid');

    if (!frameworkItems.length) {
      throw new Error('评标框架为空，请先解析评标办法');
    }
    if (!bidMarkdown || !bidMarkdown.trim()) {
      throw new Error('投标文件为空，请先导入投标文件');
    }

    // 兜底：框架解析时若投标文件已导入，通常已按标段过滤；若未过滤（如框架先于投标文件解析），
    // 此处按投标文件标段过滤评分项。已识别标段时才过滤，未识别时保持全量。
    const bidSection = detectBidSection(bidMarkdown);
    if (bidSection) {
      const filteredItems = filterItemsBySection(frameworkItems, bidSection.number);
      if (filteredItems.length !== frameworkItems.length) {
        addLog(`按投标文件标段（${bidSection.label}）过滤评分项：${frameworkItems.length} → ${filteredItems.length} 项`, 8);
      }
      frameworkItems = filteredItems;
    }

    addLog(`评分项共${frameworkItems.length}个，投标文件${bidMarkdown.length}字符`, 8);

    // Get AI config
    const aiConfig = await getCurrentAiConfig(aiService);
    const visionEnabled =
      typeof aiService.getVisionEnabled === 'function' &&
      typeof aiService.resolveImportedImageToDataUrl === 'function'
        ? aiService.getVisionEnabled()
        : false;

    // 视觉开启时：按需转写。图片先以 URL 标记停留在标书文本里；每批评标只转写
    // 本批评分项定位片段中出现的证据图。映射带 bidImageKey 指纹持久化作为惰性缓存：
    // 标书未变时已转写过的 URL 直接复用，未转写过的证据图按批补齐。
    const bidImageKey = `${bidMarkdown.length}:${String(bidMarkdown).slice(0, 300)}`;
    const persistedTranscripts = state.scoringTask?.stats?.imageTranscripts;
    let imageTranscripts =
      visionEnabled &&
      persistedTranscripts &&
      state.scoringTask?.stats?.imageTranscriptsKey === bidImageKey &&
      typeof persistedTranscripts === 'object'
        ? { ...persistedTranscripts }
        : {};
    if (Object.keys(imageTranscripts).length) {
      addLog(`复用已转写图片缓存 ${Object.keys(imageTranscripts).length} 条（标书未变），缺失的证据图按批补齐转写`, 8);
    }
    const visionEffective = visionEnabled;
    const systemPrompt = buildScoringSystemPrompt(visionEffective);
    const systemChars = systemPrompt.length;

    // Batch the scoring items
    const batches = chunkItems(frameworkItems, ITEMS_PER_BATCH);
    addLog(`共分${batches.length}批，每批${ITEMS_PER_BATCH}项`, 10);

    // 继续评标：仅当前端显式传入已评出的中间结果时续评（跳过已完成项），否则全新评标。
    const existingResults = Array.isArray(payload?.resumeResults) ? payload.resumeResults : [];
    const scoredItemIds = new Set(existingResults.map((r) => String(r?.itemId || '')));
    const allResults = [...existingResults];
    const scoringInputSignature = workspaceStore.createScoringInputSignature(state.bidDocument, frameworkItems);

    if (existingResults.length) {
      addLog(`加载已评${existingResults.length}项，继续评标剩余项`, 12);
    }

    for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
      const batch = batches[batchIdx];
      // 过滤出本批尚未评出的项；若本批已全部评完则跳过
      const pendingItems = batch.filter((item) => !scoredItemIds.has(String(item.id || '')));
      if (!pendingItems.length) continue;
      const progress = Math.round((batchIdx / batches.length) * 85) + 10;

      addLog(`评标第${batchIdx + 1}/${batches.length}批 (${pendingItems.length}项)...`, progress);

      // Find relevant bid sections for this batch (per item: selected fragment + evidence image URLs)
      let allBidSections = '';
      const evidenceSet = new Set();
      const seenParagraphs = new Set();

      for (const item of pendingItems) {
        const { selected, evidenceImageUrls } = findRelevantBidSections(bidMarkdown, item, 12000);
        if (selected && !seenParagraphs.has(selected.slice(0, 200))) {
          seenParagraphs.add(selected.slice(0, 200));
          allBidSections += (allBidSections ? '\n\n---\n\n' : '') + selected;
        }
        for (const url of evidenceImageUrls) evidenceSet.add(url);
      }

      // 按需转写本批证据图：先按文本模型预算截断片段，再取截断后现存图片 URL，
      // 只转写「证据图 ∩ 现存」中未缓存的部分，避免转写了随后被截掉的图。
      const maxBidSection = Math.floor((aiConfig.context_length_limit || 400000) * 0.5) - systemChars - 2000;
      if (allBidSections.length > maxBidSection) {
        allBidSections = truncatePromptText(allBidSections, maxBidSection);
      }
      if (visionEnabled) {
        const presentUrls = new Set(extractBidImageUrls(allBidSections));
        const evidenceNeed = [...evidenceSet].filter((url) => presentUrls.has(url)).slice(0, MAX_VISION_TRANSCRIBE_IMAGES);
        const missing = evidenceNeed.filter((url) => !imageTranscripts[url]);
        if (missing.length) {
          addLog(`评标第${batchIdx + 1}批：本批需转写证据图 ${missing.length} 张（未缓存）...`, progress);
          const { transcripts } = await transcribeBidImages(aiService, missing, taskControl);
          let added = 0;
          for (const [url, text] of Object.entries(transcripts)) {
            if (text && text.trim() && !imageTranscripts[url]) {
              imageTranscripts[url] = text;
              added++;
            }
          }
          if (added > 0) {
            addLog(`已转写本批证据图 ${added} 张（续评可按缓存复用）`, progress);
          }
          await checkpointTask(
            { progress, logs: [...logs], status: 'running', stats: { imageTranscripts, imageTranscriptsKey: bidImageKey } },
            { scoringResults: [...allResults], scoringStatus: 'running' }
          );
        }
      }
      // 折叠图片：证据图嵌入转写内容；技术方案图（不在 evidenceSet）整段移除不留占位。
      // vision 关闭时 evidenceSet 退化为“片段内全部 URL”，等价旧的“全部标注人工核实”行为。
      const foldEvidence = visionEnabled ? evidenceSet : new Set(extractBidImageUrls(allBidSections));
      allBidSections = foldBidImages(allBidSections, imageTranscripts, foldEvidence);

      // Build and send scoring request
      const userPrompt = buildScoringUserPrompt(pendingItems, allBidSections);

      const request = {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        response_format: { type: 'json_object' },
      };

      try {
        const result = await aiService.collectJsonResponse(request);
        const batchResults = extractScoringResults(result, pendingItems);

        addLog(`第${batchIdx + 1}批完成，${batchResults.length}项结果`, progress);

        for (const r of batchResults) {
          allResults.push(r);
        }

        // Checkpoint incremental results
        await checkpointTask(
          { progress, logs: [...logs], status: 'running' },
          { scoringResults: [...allResults], scoringStatus: 'running' }
        );

      } catch (error) {
        if (taskControl?.signal?.aborted) throw error; // 用户取消：立即停止评标
        addLog(`第${batchIdx + 1}批评分失败: ${error.message}`, progress);
        // Fill remaining items with error results
        for (const item of pendingItems) {
          allResults.push({
            itemId: item.id,
            score: 0,
            maxScore: item.maxScore || 0,
            rate: 0,
            verdict: '不满足',
            evidence: '',
            evidenceSource: '',
            comment: `评分失败: ${error.message}`,
          });
        }

        await checkpointTask(
          { progress, logs: [...logs], status: 'running', error: error.message },
          { scoringResults: [...allResults], scoringStatus: 'running', scoringError: error.message }
        );
      }
    }

    addLog('所有评分项已完成，生成总体评价...', 95);

    // Generate overall assessment
    let overallAssessment = '';
    try {
      const assessmentRequest = {
        messages: [
          { role: 'user', content: buildOverallAssessmentPrompt(allResults, frameworkItems) },
        ],
      };
      overallAssessment = await aiService.chat(assessmentRequest);
      overallAssessment = normalizeText(overallAssessment);
    } catch (error) {
      if (taskControl?.signal?.aborted) throw error; // 用户取消：立即停止总体评价生成
      addLog(`总体评价生成失败: ${error.message}`, 95);
    }

    // Build final report
    const categoryLabels = { technical: '技术评分', commercial: '商务评分', qualification: '资格审查', pricing: '报价审查' };
    const categoryScores = {};

    for (const result of allResults) {
      const item = frameworkItems.find(i => i.id === result.itemId);
      const cat = item?.category || 'unknown';
      if (!categoryScores[cat]) {
        categoryScores[cat] = { category: cat, score: 0, maxScore: 0 };
      }
      categoryScores[cat].score += result.score || 0;
      categoryScores[cat].maxScore += result.maxScore || 0;
    }

    for (const cs of Object.values(categoryScores)) {
      cs.rate = cs.maxScore > 0 ? cs.score / cs.maxScore : 0;
    }

    const totalScore = allResults.reduce((sum, r) => sum + (r.score || 0), 0);
    const totalMaxScore = allResults.reduce((sum, r) => sum + (r.maxScore || 0), 0);
    const totalRate = totalMaxScore > 0 ? totalScore / totalMaxScore : 0;

    const report = {
      totalScore,
      totalMaxScore,
      totalRate,
      categoryScores: Object.values(categoryScores),
      results: allResults,
      overallAssessment,
      generatedAt: now(),
      inputSignature: scoringInputSignature,
    };

    addLog(`评标完成。总分: ${totalScore}/${totalMaxScore} (${(totalRate * 100).toFixed(1)}%)`, 98);

    await checkpointTask(
      { progress: 100, logs: [...logs], status: 'success' },
      {
        scoringResults: allResults,
        scoringStatus: 'success',
        scoringInputSignature,
        report,
        step: 'report',
      }
    );

    return report;

  } catch (error) {
    addLog(`评标失败: ${error.message}`);
    // 用户取消评标时写入终态并推送，让按钮切回 “继续评标/开始评标”，已评结果保留以便续评。
    if (taskControl?.signal?.aborted) {
      const reason = (taskControl.signal.reason && taskControl.signal.reason.message) || '用户已停止评标';
      const persistedResults = workspaceStore.loadEvaluation()?.scoringResults || [];
      await checkpointTask(
        { progress: 100, logs: [...logs, `[${now()}] ${reason}`], status: 'error', error: reason },
        { scoringResults: persistedResults, scoringStatus: 'cancelled', scoringError: reason },
        undefined,
        true
      );
    } else {
      await checkpointTask(
        { progress: 100, logs: [...logs], status: 'error', error: error.message },
        { scoringStatus: 'error', scoringError: error.message }
      );
    }
    throw error;
  }
}

function findScoringResultArray(response) {
  if (Array.isArray(response)) return response;

  const knownKeys = [
    'results', 'items', 'scoringResults', 'scoring_results',
    'scores', 'data', 'list', 'resultList', 'resultsList',
    'evaluations', '评分结果', '评标结果', '结果',
  ];
  for (const key of knownKeys) {
    if (Array.isArray(response[key])) return response[key];
  }

  // Fallback: the first array value inside the returned object.
  for (const value of Object.values(response)) {
    if (Array.isArray(value)) return value;
  }

  // Map form: { R1: {...}, R2: {...} } keyed directly by itemId.
  const mapEntries = Object.entries(response).filter(([, value]) =>
    value && typeof value === 'object' && !Array.isArray(value)
    && (value.itemId || value.item_id || value.score !== undefined || value.verdict)
  );
  if (mapEntries.length) {
    return mapEntries.map(([key, value]) => {
      const result = value.itemId ? value : { ...value, itemId: value.item_id || key };
      return result;
    });
  }

  return [];
}

function normalizeResultId(id) {
  return String(id || '').trim().toLowerCase();
}

/**
 * Extract scoring results from AI JSON response, matching them to the batch items.
 */
function extractScoringResults(response, batchItems) {
  if (!response) return [];

  const results = findScoringResultArray(response);

  // Ensure each batch item has a corresponding result
  const resultMap = new Map();
  for (const r of results) {
    const rawId = r && (r.itemId || r.item_id || '');
    if (rawId) {
      resultMap.set(normalizeResultId(rawId), r);
    }
  }

  return batchItems.map(item => {
    const matched = resultMap.get(normalizeResultId(item.id));
    if (matched) {
      return {
        itemId: item.id,
        score: Math.min(Number(matched.score || 0), item.maxScore || Infinity),
        maxScore: item.maxScore || Number(matched.maxScore || 0),
        rate: item.maxScore > 0 ? Math.min(Number(matched.score || 0), item.maxScore) / item.maxScore : 0,
        verdict: ['满足', '部分满足', '不满足'].includes(matched.verdict) ? matched.verdict : '部分满足',
        evidence: normalizeText(matched.evidence || ''),
        evidenceSource: normalizeText(matched.evidenceSource || ''),
        comment: normalizeText(matched.comment || ''),
        imageNote: matched.imageNote ? normalizeText(matched.imageNote) : undefined,
      };
    }
    // No match — return a placeholder
    return {
      itemId: item.id,
      score: 0,
      maxScore: item.maxScore || 0,
      rate: 0,
      verdict: '不满足',
      evidence: '',
      evidenceSource: '',
      comment: 'AI未返回此项评分结果',
    };
  });
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  runFrameworkExtractionTask,
  runEvaluationScoringTask,
};