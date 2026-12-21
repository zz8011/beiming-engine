// 北冥仓库 · AI 生成内容标识（D11 + GB 45438—2025 通用合规底座）：
// 规范与证据等级区分：
//   - 【一手】TC260-PG-20257A（§6.1.1 / 附录 A：MP4 等容器扁平 7 键 `AIGC` 标签与 `-movflags +use_metadata_tags`）、
//     TC260-PG-20252A（§3–4：27 位服务提供者编码 + GB 32100—2015 第 18 位校验码，组织第 4 位取 `1` 而非 202511A 附录错印的 `0`）、
//     TC260-PG-202510A（纯音频节奏/语音提示）、TC260-PG-202511A、《人工智能生成合成内容标识办法》。
//   - 【转录/待 SAMR 正式 PDF 终核】GB 45438—2025 §5.3 / §5.4 / 附录 E（起始画面 >=2s / >=5% 边角、附录 E 包装格式及注 1 默认值）。
// Open-Core 边界：制作方编码/名称与显式开关全部参数化，严禁在公开仓写死任何具体企业名称或统一社会信用代码。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ffmpegBins } from './config.mjs';

export const EXPLICIT = Object.freeze({ visual: '含 AI 生成画面', voice: '配音为 AI 合成', music: '配乐含 AI 生成' });
export const LABELS = Object.freeze({ 1: '属于 AI 生成合成内容', 2: '可能为 AI 生成合成内容', 3: '疑似为 AI 生成合成内容' });
export const AIGC_FIELD_ORDER = Object.freeze(['Label', 'ContentProducer', 'ProduceID', 'ReservedCode1', 'ContentPropagator', 'PropagateID', 'ReservedCode2']);
const FIELD_ORDER = AIGC_FIELD_ORDER;
export const VIDEO_EDGE_POSITIONS = Object.freeze(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'top', 'bottom', 'left', 'right']);
export const AUDIO_POSITIONS = Object.freeze(['start', 'end', 'middle']);
export const AUDIO_RHYTHM_MORSE_AI = Object.freeze(['short', 'long', 'short', 'short']);
const USCC_CHARSET = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
const SINGLE_BYTE_RE = /^[\x21\x22\x23-\x5B\x5D-\x7E]*$/;
const AI_WORD_RE = /人工智能|(?<![A-Za-z0-9_])ai(?![A-Za-z0-9_])/i;
const SYNTH_WORD_RE = /(生成|合成)/;
const WINDOWS_RENAME_RETRY = new Set(['EPERM', 'EACCES', 'EBUSY']);

// kinds：['visual','voice','music'] 中的若干；tools：生成工具清单（写进人读说明，便于追溯）
export function implicitLabel({ producer, produceId, label = '1', kinds = ['visual'], tools = [] } = {}) {
  if (!producer || !produceId) throw new Error('implicitLabel 需要 producer（制作方）与 produceId（作品 id 与运行 id）');
  if (!Object.hasOwn(LABELS, label)) throw new Error(`Label 只能是 1 / 2 / 3，收到 ${label}`);
  const bad = kinds.filter(k => !Object.hasOwn(EXPLICIT, k));
  if (!kinds.length || bad.length) throw new Error(`kinds 只能取 ${Object.keys(EXPLICIT).join(' / ')}，收到 ${kinds.join(',') || '空'}`);
  const fields = { Label: String(label), ContentProducer: producer, ProduceID: produceId, ReservedCode1: '', ContentPropagator: '', PropagateID: '', ReservedCode2: '' };
  const statement = kinds.map(k => EXPLICIT[k]).join('；') + (tools.length ? `（生成工具：${tools.join('、')}）` : '');
  return `AIGC${JSON.stringify(fields, FIELD_ORDER)} ${statement}`;
}

export const ffmpegMetadataArgs = opts => ['-metadata', `comment=${implicitLabel(opts)}`];

export function parseImplicitLabel(comment) {
  const problems = [];
  if (comment == null || comment === '') return { ok: false, label: null, fields: null, statement: '', problems: ['成片没有 comment 元数据（隐式标识缺失）'] };
  const at = comment.indexOf('AIGC{');
  if (at < 0) return { ok: false, label: null, fields: null, statement: comment, problems: ['comment 里没有 AIGC{…} 隐式标识'] };
  // 取与开头大括号配对的 JSON（字符串里的括号不算）
  let depth = 0, inStr = false, end = -1;
  for (let i = at + 4; i < comment.length; i++) {
    const c = comment[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { end = i; break; }
  }
  if (end < 0) return { ok: false, label: null, fields: null, statement: '', problems: ['AIGC{…} 没有闭合'] };
  let fields;
  try { fields = JSON.parse(comment.slice(at + 4, end + 1)); } catch (e) { return { ok: false, label: null, fields: null, statement: '', problems: [`AIGC{…} 不是合法 JSON：${e.message}`] }; }
  const label = fields && typeof fields.Label === 'string' ? fields.Label : null;
  // 用 hasOwn：Label 为 "constructor" 这类原型属性名时下标取值为真，会被误判合法
  if (!Object.hasOwn(LABELS, label)) problems.push(`Label 应为 "1"、"2" 或 "3"，现在是 ${JSON.stringify(fields && fields.Label)}`);
  for (const k of ['ContentProducer', 'ProduceID']) if (!fields || typeof fields[k] !== 'string' || !fields[k].trim()) problems.push(`缺 ${k}`);
  const statement = comment.slice(end + 1).trim();
  if (!Object.values(EXPLICIT).some(s => statement.includes(s))) problems.push(`AIGC{…} 后面要跟一句人读说明（${Object.values(EXPLICIT).join(' / ')}）`);
  return { ok: problems.length === 0, label, fields, statement, problems };
}

function toFfmpegMediaPath(file) {
  const abs = path.resolve(file);
  // POSIX 上绝对路径已避免前导 `-` 被当作选项；含 `:` 时加 `file:` 防止被解析为协议前缀。
  if (process.platform === 'win32') return abs;
  return abs.includes(':') ? `file:${abs}` : abs;
}

// ── 唯一权威容器标签探测：检查全部大小写变体的 AIGC / comment 键，禁止 .find 早停漏检 ──
export function inspectAigcTags(tags, { strictSingleByte = false, requireProviderCode = false, allowLegacyComment = false } = {}) {
  const safeTags = tags && typeof tags === 'object' && !Array.isArray(tags) ? tags : {};
  const aigcKeys = Object.keys(safeTags).filter(k => k.toLowerCase() === 'aigc');
  const commentKeys = Object.keys(safeTags).filter(k => k.toLowerCase() === 'comment');
  const commentEntries = commentKeys.map(k => ({ key: k, value: safeTags[k] == null ? null : String(safeTags[k]) }));
  const aigcCommentEntries = commentEntries.filter(e => typeof e.value === 'string' && e.value.includes('AIGC{'));
  const aigcCommentKeys = aigcCommentEntries.map(e => e.key);
  const legacyAigcComment = aigcCommentKeys.length > 0;
  const duplicateAigcKeys = aigcKeys.length > 1 ? aigcKeys : [];
  const duplicateCommentKeys = commentKeys.length > 1 ? commentKeys : [];
  const comment = commentEntries.length === 1 ? commentEntries[0].value : (aigcCommentEntries[0]?.value ?? commentEntries[0]?.value ?? null);
  const base = { tagValue: null, fields: null, label: null, statement: '', comment, tags: safeTags, aigcKeys, commentKeys, aigcCommentKeys, legacyAigcComment, duplicateAigcKeys, duplicateCommentKeys, warnings: [] };
  const problems = [];
  if (duplicateAigcKeys.length) return { ...base, ok: false, mode: 'duplicate-aigc', problems: [`发现重复的 AIGC 标签键：${duplicateAigcKeys.join('、')}`] };
  if (aigcKeys.length === 1) {
    if (legacyAigcComment) problems.push(`检测到旧版 comment=AIGC{…} 残留字段（${aigcCommentKeys.join('、')}）`);
    const tagValue = typeof safeTags[aigcKeys[0]] === 'string' ? safeTags[aigcKeys[0]] : null;
    const parsed = parseAigcTagJson(tagValue, { strictSingleByte, requireProviderCode });
    if (!parsed.ok) problems.push(...parsed.problems);
    return { ...base, ok: problems.length === 0 && parsed.ok, mode: 'gb45438-tag', tagValue, fields: parsed.fields, label: parsed.fields?.Label ?? null, warnings: parsed.warnings, problems };
  }
  if (allowLegacyComment) {
    if (duplicateCommentKeys.length) return { ...base, ok: false, mode: 'duplicate-comment', problems: [`发现重复的 comment 标签键：${duplicateCommentKeys.join('、')}`] };
    const parsed = parseImplicitLabel(comment);
    return { ...base, ok: parsed.ok, mode: 'legacy-comment', fields: parsed.fields, label: parsed.label, statement: parsed.statement, problems: parsed.problems };
  }
  problems.push('缺少 format.tags.AIGC 标签');
  if (legacyAigcComment) problems.push(`检测到旧版 comment=AIGC{…} 残留字段（${aigcCommentKeys.join('、')}）`);
  return { ...base, ok: false, mode: 'missing', problems };
}

export function readMp4Comment(file, { ffprobe = ffmpegBins().ffprobe } = {}) {
  const absFile = path.resolve(file);
  if (!fs.existsSync(absFile)) return { comment: null, error: { code: 'missing', message: `文件不存在：${file}` } };
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', toFfmpegMediaPath(absFile)], { encoding: 'utf8', timeout: 30000 });
  if (r.error && r.error.code === 'ENOENT') return { comment: null, error: { code: 'env', message: `找不到 ffprobe（${ffprobe}）` } };
  if (r.error && r.error.code === 'ETIMEDOUT') return { comment: null, error: { code: 'timeout', message: `ffprobe 超过 30 秒没有返回：${file}` } };
  if (r.status !== 0) return { comment: null, error: { code: 'probe', message: `ffprobe 读不了 ${file}：${(r.stderr || '').trim().split('\n')[0]}` } };
  try {
    const inspected = inspectAigcTags((JSON.parse(r.stdout).format || {}).tags || {}, { allowLegacyComment: true });
    if (inspected.duplicateCommentKeys.length) return { comment: null, error: { code: 'probe', message: `发现重复的 comment 标签键：${inspected.duplicateCommentKeys.join('、')}` } };
    return { comment: inspected.comment, error: null };
  } catch (e) { return { comment: null, error: { code: 'probe', message: `ffprobe 输出看不懂：${e.message}` } }; }
}

// ── C2PA：只看块结构，不解析清单内容 ──
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function hasC2pa(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    for (let p = 8; p + 8 <= buf.length;) {
      const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8);
      if (type === 'caBX') return 'png';
      if (type === 'IEND') break;
      p += 12 + len;
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let p = 2; p + 4 <= buf.length;) {
      if (buf[p] !== 0xff) break;
      const marker = buf[p + 1];
      if (marker === 0xda || marker === 0xd9) break;          // 图像数据开始或结束：后面不会再有 APP 段
      const len = buf.readUInt16BE(p + 2);
      if (marker === 0xeb) {                                    // APP11：JUMBF 盒子里带 c2pa 标签
        const seg = buf.subarray(p + 4, Math.min(buf.length, p + 2 + len));
        if (seg.includes('jumb') && seg.includes('c2pa')) return 'jpeg';
      }
      p += 2 + len;
    }
    return null;
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    for (let p = 12; p + 8 <= buf.length;) {
      const type = buf.toString('latin1', p, p + 4), len = buf.readUInt32LE(p + 4);
      if (type === 'C2PA') return 'webp';
      p += 8 + len + (len & 1);
    }
  }
  return null;
}

// 逐块读文件头，跳过图像数据，几 MB 的底板也只读几十 KB。
export function fileHasC2pa(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const read = (pos, n) => { const b = Buffer.alloc(Math.max(0, Math.min(n, size - pos))); fs.readSync(fd, b, 0, b.length, pos); return b; };
    const head = read(0, 16);
    if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIG)) {
      for (let p = 8; p + 8 <= size;) {
        const h = read(p, 8);
        const len = h.readUInt32BE(0), type = h.toString('latin1', 4, 8);
        if (type === 'caBX') return 'png';
        if (type === 'IEND') break;
        p += 12 + len;
      }
      return null;
    }
    // JPEG 与 WebP 的元数据段都在文件前部：读前 4 MB 足够（C2PA 清单通常几十 KB）
    return hasC2pa(read(0, 4 * 1024 * 1024));
  } finally { fs.closeSync(fd); }
}

// 底板清单的来源链：清单级的生成记录 + 逐张的 C2PA 或来源记录。
export const RECORD_KEYS = ['生成', '来源', 'aigc', 'provenance'];
export function platesProvenance(manifest, dir) {
  const record = RECORD_KEYS.find(k => manifest && manifest[k] != null && manifest[k] !== '') || null;
  const aigc = manifest && typeof manifest.aigc === 'object' ? manifest.aigc : null;
  const contains = aigc && typeof aigc.contains === 'boolean' ? aigc.contains : true;   // 没写就按「含 AI 生成」从严
  const plates = (Array.isArray(manifest && manifest.plates) ? manifest.plates : []).filter(p => p && p.file).map(p => {
    const file = path.join(dir, p.file);
    return { file: p.file, exists: fs.existsSync(file), c2pa: fs.existsSync(file) ? fileHasC2pa(file) : null, record: RECORD_KEYS.find(k => p[k] != null && p[k] !== '') || null };
  });
  return { record, contains, plates };
}

// ── 入口文档的措辞：AI 生成的底板不能写成「手绘」「代码逐帧绘制」──
const CLAIM = /手绘(?:的)?底板|底板[^。\n]{0,24}?(?:由代码|代码)逐帧绘制/g;
const QUALIFIER = /AI|AIGC|生成|Midjourney|GPT Image|Qwen/;
export function docClaims(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (QUALIFIER.test(line)) return;
    CLAIM.lastIndex = 0;
    for (let m; (m = CLAIM.exec(line));) out.push({ line: i + 1, phrase: m[0] });
  });
  return out;
}

// ── GB 32100—2015 统一社会信用代码 & TC260-PG-20252A 27 位服务提供者编码【一手】──
export function validateUscc(uscc) {
  const problems = [];
  if (typeof uscc !== 'string' || uscc.length !== 18) return { ok: false, uscc: uscc ?? null, problems: ['USCC 必须是 18 位字符串'] };
  if (!/^[0-9A-HJ-NPQRTUWXY]{18}$/.test(uscc)) return { ok: false, uscc, problems: ['USCC 字符集非法（GB 32100—2015 不含 I/O/Z/S/V 或小写字母）'] };
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += USCC_CHARSET.indexOf(uscc[i]) * USCC_WEIGHTS[i];
  const expected = USCC_CHARSET[(31 - (sum % 31)) % 31];
  if (uscc[17] !== expected) problems.push(`USCC 第 18 位校验码错误：收到 ${uscc[17]}，应为 ${expected}`);
  return { ok: problems.length === 0, uscc, expectedCheck: expected, problems };
}

export function validateServiceProviderCode(code) {
  const problems = [];
  if (typeof code !== 'string' || !/^[0-9A-Z]{27}$/.test(code)) {
    return { ok: false, code: code ?? null, entityType: null, bindingMethod: null, entityCode: null, serviceExt: null, problems: ['服务提供者编码必须为 27 位大写字母或数字'] };
  }
  const prefix = code.slice(0, 2);
  const entityType = code[2];
  const bindingMethod = code[3];
  const entityCode = code.slice(4, 22);
  const serviceExt = code.slice(22, 27);
  if (prefix !== '00') problems.push(`位 1–2 必须固定为 "00"，收到 "${prefix}"`);
  if (entityType !== '1' && entityType !== '2') problems.push(`位 3 主体类型必须为 "1"（组织）或 "2"（个人），收到 "${entityType}"`);
  if (entityType === '1') {
    if (bindingMethod !== '1') {
      const hint = bindingMethod === '0' ? '（注意：TC260-PG-202511A 附录错印为 0，须严格按 TC260-PG-20252A 取 1）' : '';
      problems.push(`组织位 4 绑定方式必须为 "1"，收到 "${bindingMethod}"${hint}`);
    }
    const u = validateUscc(entityCode);
    if (!u.ok) problems.push(...u.problems);
  } else if (entityType === '2' && !['1', '2', '3', '4'].includes(bindingMethod)) {
    problems.push(`个人位 4 绑定方式必须为 1/2/3/4，收到 "${bindingMethod}"`);
  }
  if (serviceExt !== '00000' && !/^[12][0-9A-Z]{4}$/.test(serviceExt)) {
    problems.push(`位 23–27 服务扩展码非法：${serviceExt}（非 00000 时位 23 须为 1 或 2）`);
  }
  return { ok: problems.length === 0, code, entityType, bindingMethod, entityCode, serviceExt, problems };
}

export function buildServiceProviderCode({ entityType = '1', bindingMethod, entityCode, serviceExt = '00000' } = {}) {
  const et = String(entityType);
  const bm = bindingMethod == null ? (et === '1' ? '1' : '') : String(bindingMethod);
  const ec = typeof entityCode === 'string' ? entityCode : '';
  const ext = typeof serviceExt === 'string' ? serviceExt : String(serviceExt);
  const code = `00${et}${bm}${ec}${ext}`;
  const res = validateServiceProviderCode(code);
  if (!res.ok) throw new Error(`buildServiceProviderCode 参数非法：${res.problems.join('；')}`);
  return code;
}

// ── TC260-PG-20257A §6.1.1 & 附录 A【一手】扁平 7 键 AIGC JSON + 附录 E 包装【转录】──
function checkSingleByteFields(fields, strictSingleByte) {
  const warnings = [], problems = [];
  for (const key of AIGC_FIELD_ORDER) {
    const val = fields[key];
    if (typeof val !== 'string' || val === '') continue;
    if (!SINGLE_BYTE_RE.test(val)) {
      const msg = `${key} 含非单字节可打印 ASCII 字符（TC260-PG-20257A 建议 0x21/0x23..0x5B/0x5D..0x7E 及 \\"）`;
      if (strictSingleByte) problems.push(msg);
      else warnings.push(msg);
    }
  }
  return { warnings, problems };
}

export function buildAigcFields(opts = {}) {
  const {
    label = '1',
    contentProducer,
    produceId,
    reservedCode1 = '',
    contentPropagator,
    propagateId,
    reservedCode2 = '',
    strictSingleByte = false,
    requireProviderCode = false,
  } = opts;
  if (typeof label !== 'string' || !Object.hasOwn(LABELS, label)) throw new Error(`Label 必须是 "1"、"2" 或 "3"，收到 ${JSON.stringify(label)}`);
  if (typeof contentProducer !== 'string' || !contentProducer.trim()) throw new Error('buildAigcFields 必须显式传入 contentProducer（公开仓不提供默认企业标识）');
  if (typeof produceId !== 'string' || !produceId.trim()) throw new Error('buildAigcFields 必须显式传入 produceId');
  const fields = {
    Label: label,
    ContentProducer: contentProducer,
    ProduceID: produceId,
    ReservedCode1: reservedCode1,
    // 附录 E 注 1【转录/待 SAMR 正式 PDF 终核】：首次写入默认传播方等于制作方
    ContentPropagator: contentPropagator === undefined ? contentProducer : contentPropagator,
    PropagateID: propagateId === undefined ? produceId : propagateId,
    ReservedCode2: reservedCode2,
  };
  for (const key of AIGC_FIELD_ORDER) {
    if (typeof fields[key] !== 'string') throw new Error(`${key} 必须是字符串`);
  }
  if (requireProviderCode) {
    const pCheck = validateServiceProviderCode(fields.ContentProducer);
    if (!pCheck.ok) throw new Error(`ContentProducer 服务提供者编码非法：${pCheck.problems.join('；')}`);
    if (fields.ContentPropagator !== '') {
      const propCheck = validateServiceProviderCode(fields.ContentPropagator);
      if (!propCheck.ok) throw new Error(`ContentPropagator 服务提供者编码非法：${propCheck.problems.join('；')}`);
    }
  }
  const sb = checkSingleByteFields(fields, strictSingleByte);
  if (sb.problems.length) throw new Error(sb.problems.join('；'));
  return fields;
}

export const formatAigcTagJson = opts => JSON.stringify(buildAigcFields(opts), AIGC_FIELD_ORDER);
export const formatAppendixEJson = opts => JSON.stringify({ AIGC: buildAigcFields(opts) });

export function parseAigcTagJson(raw, { strictSingleByte = false, requireProviderCode = false } = {}) {
  const problems = [], warnings = [];
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, fields: null, warnings, problems: ['AIGC 标签为空或非字符串'] };
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { return { ok: false, fields: null, warnings, problems: [`AIGC 标签不是合法 JSON：${e.message}`] }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, fields: null, warnings, problems: ['AIGC 标签必须是 JSON 对象'] };
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'AIGC' && obj.AIGC && typeof obj.AIGC === 'object') {
    return { ok: false, fields: null, warnings, problems: ['容器 AIGC 标签须为 7 键扁平 JSON，不得外层再套 {"AIGC":...}'] };
  }
  const missing = AIGC_FIELD_ORDER.filter(k => !Object.hasOwn(obj, k));
  const extra = keys.filter(k => !AIGC_FIELD_ORDER.includes(k));
  if (missing.length) problems.push(`AIGC 标签缺字段：${missing.join('、')}`);
  if (extra.length) problems.push(`AIGC 标签含多余字段：${extra.join('、')}`);
  for (const k of AIGC_FIELD_ORDER) {
    if (Object.hasOwn(obj, k) && typeof obj[k] !== 'string') problems.push(`${k} 必须是字符串`);
  }
  if (typeof obj.Label === 'string' && !Object.hasOwn(LABELS, obj.Label)) {
    problems.push(`Label 只能是 "1"、"2" 或 "3"，收到 ${JSON.stringify(obj.Label)}`);
  }
  for (const k of ['ContentProducer', 'ProduceID']) {
    if (typeof obj[k] === 'string' && !obj[k].trim()) problems.push(`${k} 不能为空`);
  }
  if (requireProviderCode) {
    if (typeof obj.ContentProducer === 'string' && obj.ContentProducer.trim()) {
      const pCheck = validateServiceProviderCode(obj.ContentProducer);
      if (!pCheck.ok) problems.push(`ContentProducer: ${pCheck.problems.join('；')}`);
    }
    if (typeof obj.ContentPropagator === 'string' && obj.ContentPropagator !== '') {
      const propCheck = validateServiceProviderCode(obj.ContentPropagator);
      if (!propCheck.ok) problems.push(`ContentPropagator: ${propCheck.problems.join('；')}`);
    }
  }
  const sb = checkSingleByteFields(obj, strictSingleByte);
  warnings.push(...sb.warnings);
  problems.push(...sb.problems);
  const fields = problems.length === 0 ? Object.fromEntries(AIGC_FIELD_ORDER.map(k => [k, obj[k]])) : null;
  return { ok: problems.length === 0, fields, warnings, problems };
}

export function parseAppendixEJson(raw, opts = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, fields: null, warnings: [], problems: ['附录 E JSON 为空或非字符串'] };
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { return { ok: false, fields: null, warnings: [], problems: [`附录 E JSON 非法：${e.message}`] }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, fields: null, warnings: [], problems: ['附录 E JSON 必须是对象'] };
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== 'AIGC' || !obj.AIGC || typeof obj.AIGC !== 'object' || Array.isArray(obj.AIGC)) {
    return { ok: false, fields: null, warnings: [], problems: ['附录 E 格式必须为顶层仅含 "AIGC" 对象的 JSON'] };
  }
  return parseAigcTagJson(JSON.stringify(obj.AIGC), opts);
}

// ── FFmpeg MP4/MOV/M4A 无损写入与强制 fail-closed 读回校验【一手】──
export function ffmpegAigcTagArgs(opts, { movflags = '+use_metadata_tags+faststart', stripLegacyComment = false } = {}) {
  if (typeof movflags !== 'string' || !/(?:^|[+,])use_metadata_tags(?:$|[+,])/.test(movflags)) {
    throw new Error('MP4/MOV/M4A 写入 AIGC 标签必须在 -movflags 中包含 use_metadata_tags，否则 FFmpeg 会静默丢弃字段');
  }
  const tagJson = formatAigcTagJson(opts);
  const args = ['-movflags', movflags, '-metadata', `AIGC=${tagJson}`];
  if (stripLegacyComment) args.push('-metadata', 'comment=');
  return args;
}

export function readAigcMetadata(file, { ffprobe = ffmpegBins().ffprobe, timeoutMs = 30000, strictSingleByte = false, requireProviderCode = false, allowLegacyComment = false } = {}) {
  const empty = (code, message) => ({
    ok: false, mode: null, tagValue: null, fields: null, label: null, statement: '', comment: null, tags: null,
    aigcKeys: [], commentKeys: [], aigcCommentKeys: [], legacyAigcComment: false, duplicateAigcKeys: [], duplicateCommentKeys: [],
    warnings: [], problems: [message], error: { code, message },
  });
  if (typeof file !== 'string' || !file.trim()) return empty('missing', '文件路径不能为空');
  const absFile = path.resolve(file);
  let stat;
  try { stat = fs.statSync(absFile); } catch { return empty('missing', `文件不存在：${file}`); }
  if (!stat.isFile()) return empty('invalid', `路径不是普通文件：${file}`);
  if (typeof ffprobe !== 'string' || !ffprobe.trim()) return empty('env', 'ffprobe 路径无效');
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', toFfmpegMediaPath(absFile)], { encoding: 'utf8', timeout: timeoutMs });
  if (r.error && r.error.code === 'ENOENT') return empty('env', `找不到 ffprobe（${ffprobe}）`);
  if (r.error && r.error.code === 'ETIMEDOUT') return empty('timeout', `ffprobe 超过 ${timeoutMs}ms 未返回：${file}`);
  if (r.error) return empty('env', `ffprobe 执行失败：${r.error.message}`);
  if (r.status !== 0) return empty('probe', `ffprobe 读不了 ${file}：${(r.stderr || '').trim().split('\n')[0] || `exit ${r.status}`}`);
  let tags;
  try { tags = JSON.parse(r.stdout).format?.tags || {}; } catch (e) { return empty('probe', `ffprobe 输出无法解析：${e.message}`); }
  return { ...inspectAigcTags(tags, { strictSingleByte, requireProviderCode, allowLegacyComment }), error: null };
}

function renameWithRetrySync(src, dest) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(src, dest); return; } catch (err) {
      if (process.platform === 'win32' && WINDOWS_RENAME_RETRY.has(err.code) && i < 6) continue;
      throw err;
    }
  }
}

export function writeAigcTag(inputFile, outputFile, opts = {}) {
  const {
    ffmpeg = ffmpegBins().ffmpeg,
    ffprobe = ffmpegBins().ffprobe,
    movflags = '+use_metadata_tags+faststart',
    stripLegacyComment = true,
    timeoutMs = 60000,
    strictSingleByte = false,
    requireProviderCode = false,
  } = opts;
  const fail = (code, message, extra = {}) => ({ ok: false, samplesChecked: 0, fields: null, tagValue: null, warnings: [], problems: [message], error: { code, message }, ...extra });
  if (typeof inputFile !== 'string' || !inputFile.trim() || typeof outputFile !== 'string' || !outputFile.trim()) return fail('usage', 'inputFile 与 outputFile 必须是非空路径');
  let expectedJson, expectedFields;
  try {
    expectedFields = buildAigcFields(opts);
    expectedJson = JSON.stringify(expectedFields, AIGC_FIELD_ORDER);
  } catch (e) { return fail('validation', e.message); }
  let tagArgs;
  try { tagArgs = ffmpegAigcTagArgs(opts, { movflags, stripLegacyComment: false }); } catch (e) { return fail('validation', e.message); }

  // 写入前强制探测输入与 ffprobe 环境（缺 ffprobe/缺输入/损坏文件一律 fail-closed，不触碰输出）
  const absIn = path.resolve(inputFile);
  const pre = readAigcMetadata(absIn, { ffprobe, timeoutMs: Math.min(timeoutMs, 30000) });
  if (pre.error) return fail(pre.error.code, pre.error.message);
  if (stripLegacyComment && pre.legacyAigcComment) {
    for (const key of pre.aigcCommentKeys) tagArgs.push('-metadata', `${key}=`);
  }

  const absOut = path.resolve(outputFile);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const ext = path.extname(absOut) || '.mp4';
  // 不用 atomic-fs.mjs：避免把非出片模块拉进 golden 像素闭环（tests/ci/ci-plan.test.mjs 守卫）
  const tmp = `${absOut}.${process.pid}-${process.hrtime.bigint().toString(36)}-${randomBytes(6).toString('hex')}.tmp${ext}`;
  try {
    const ffArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', toFfmpegMediaPath(absIn), '-map', '0', '-map_metadata', '0', '-c', 'copy', ...tagArgs, toFfmpegMediaPath(tmp)];
    const r = spawnSync(ffmpeg, ffArgs, { encoding: 'utf8', timeout: timeoutMs });
    if (r.error && r.error.code === 'ENOENT') return fail('env', `找不到 ffmpeg（${ffmpeg}）`);
    if (r.error && r.error.code === 'ETIMEDOUT') return fail('timeout', `ffmpeg 超过 ${timeoutMs}ms 未返回`);
    if (r.error) return fail('env', `ffmpeg 执行失败：${r.error.message}`);
    if (r.status !== 0) return fail('ffmpeg', `ffmpeg 写入失败（exit ${r.status}）：${(r.stderr || '').trim().split('\n')[0] || '未知错误'}`);

    const readback = readAigcMetadata(tmp, { ffprobe, timeoutMs: Math.min(timeoutMs, 30000), strictSingleByte, requireProviderCode });
    if (readback.error) return fail(readback.error.code, `写后读回校验失败：${readback.error.message}`);
    if (!readback.ok || readback.tagValue !== expectedJson) {
      const reasons = [...readback.problems];
      if (readback.tagValue !== expectedJson) reasons.push('读回的 AIGC 标签值与写入值不一致');
      return fail('readback', reasons.join('；'), { problems: reasons });
    }
    renameWithRetrySync(tmp, absOut);
    return { ok: true, samplesChecked: 1, outputFile: absOut, tagValue: readback.tagValue, fields: readback.fields, warnings: readback.warnings, problems: [], error: null };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ── 视频显式标识校验（移至起始画面；GB 45438—2025 §5.3/§5.4【转录/待 SAMR 正式 PDF 终核】）──
export function validateVideoExplicitLabel(spec = {}) {
  const {
    enabled = true,
    allowDisabled = true,
    referenceOnly = false,
    text = '',
    startSec = 0,
    durationSec,
    videoDurationSec,
    position,
    width,
    height,
    fontHeightPx,
  } = spec;
  const problems = [], warnings = [];
  if (enabled === false) {
    if (!allowDisabled) return { ok: false, skipped: false, disabledByConfig: true, problems: ['当前严格策略禁止关闭视频显式标识'], warnings, metrics: null };
    return { ok: true, skipped: true, disabledByConfig: true, problems: [], warnings: ['显式标识已由调用方参数关闭（仅限法定免标通道，须保留隐式标识）'], metrics: null };
  }
  if (referenceOnly === true) problems.push('仅外部参考提示（如 UI 角标）不合规，必须具备视频起始画面显式标识');
  if (typeof text !== 'string' || !AI_WORD_RE.test(text) || !SYNTH_WORD_RE.test(text)) {
    problems.push('显式标识文字须同时包含人工智能要素（人工智能/AI）与生成合成要素（生成/合成）');
  }
  if (typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec !== 0) {
    problems.push(`视频显式标识必须位于起始画面（startSec === 0），收到 ${JSON.stringify(startSec)}（禁止仅放片尾）`);
  }
  if (videoDurationSec !== undefined) {
    if (typeof videoDurationSec !== 'number' || !Number.isFinite(videoDurationSec) || videoDurationSec <= 0) {
      problems.push(`videoDurationSec 非法：${JSON.stringify(videoDurationSec)}`);
    } else if (videoDurationSec < 2) {
      problems.push(`视频总时长 ${videoDurationSec}s < 2s，不得静默截断为 <2s 宣称合规`);
    }
  }
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec < 2) {
    problems.push(`视频显式标识持续时长必须 >= 2s，收到 ${JSON.stringify(durationSec)}`);
  }
  if (typeof position !== 'string' || !VIDEO_EDGE_POSITIONS.includes(position)) {
    problems.push(`显式标识位置必须是画面边或角（${VIDEO_EDGE_POSITIONS.join('/')}），收到 ${JSON.stringify(position)}`);
  }
  let minFontHeightPx = null;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    problems.push(`视频宽高必须是正数，收到 ${JSON.stringify({ width, height })}`);
  } else {
    minFontHeightPx = Math.ceil(Math.min(width, height) * 0.05);
    if (typeof fontHeightPx !== 'number' || !Number.isFinite(fontHeightPx) || fontHeightPx < minFontHeightPx) {
      problems.push(`文字高度须 >= ${minFontHeightPx}px（短边 5%），收到 ${JSON.stringify(fontHeightPx)}`);
    }
  }
  return { ok: problems.length === 0, skipped: false, disabledByConfig: false, problems, warnings, metrics: { minFontHeightPx } };
}

// ── 纯音频显式标识校验（GB 45438—2025 §5.3【转录】+ TC260-PG-202510A【一手】）──
function normalizeRhythmSequence(seq) {
  if (Array.isArray(seq)) return seq.map(s => String(s).trim().toLowerCase());
  if (typeof seq === 'string') {
    const trimmed = seq.trim();
    if (/^[.-]+$/.test(trimmed)) return [...trimmed].map(ch => (ch === '.' ? 'short' : 'long'));
    return trimmed.split(/[\s,/-]+/).filter(Boolean).map(s => s.toLowerCase());
  }
  return null;
}

export function validateAudioExplicitLabel(spec = {}) {
  const {
    enabled = true,
    allowDisabled = true,
    form,
    position = 'start',
    text = '',
    speechRateCpm,
    strictRate = false,
    sequence,
    aigcTag,
    strictSingleByte = false,
    requireProviderCode = false,
  } = spec;
  const problems = [], warnings = [];
  let metadata = null;
  if (aigcTag !== undefined) {
    const parsed = parseAigcTagJson(aigcTag, { strictSingleByte, requireProviderCode });
    metadata = parsed;
    warnings.push(...parsed.warnings);
    if (!parsed.ok) problems.push(...parsed.problems);
  }
  if (enabled === false) {
    if (!allowDisabled) {
      problems.unshift('当前严格策略禁止关闭纯音频显式标识');
      return { ok: false, form: form ?? null, position, skipped: false, disabledByConfig: true, metadata, problems, warnings };
    }
    warnings.unshift('显式标识已由调用方参数关闭（仅限法定免标通道，须保留隐式标识）');
    return { ok: problems.length === 0, form: form ?? null, position, skipped: true, disabledByConfig: true, metadata, problems, warnings };
  }
  if (!AUDIO_POSITIONS.includes(position)) problems.push(`音频显式标识位置须为 ${AUDIO_POSITIONS.join('/')}，收到 ${JSON.stringify(position)}`);
  if (form === 'voice') {
    if (typeof text !== 'string' || !AI_WORD_RE.test(text) || !SYNTH_WORD_RE.test(text)) {
      problems.push('语音提示文本须同时包含人工智能要素（人工智能/AI）与生成合成要素（生成/合成）');
    }
    if (speechRateCpm !== undefined) {
      if (typeof speechRateCpm !== 'number' || !Number.isFinite(speechRateCpm) || speechRateCpm <= 0) {
        problems.push(`speechRateCpm 必须是正数，收到 ${JSON.stringify(speechRateCpm)}`);
      } else if (speechRateCpm < 120 || speechRateCpm > 160) {
        const msg = `语音语速 ${speechRateCpm} 字/分超出正常建议范围 120–160 字/分`;
        if (strictRate) problems.push(msg);
        else warnings.push(msg);
      }
    }
  } else if (form === 'rhythm') {
    const norm = normalizeRhythmSequence(sequence);
    const matches = Array.isArray(norm) && norm.length === AUDIO_RHYTHM_MORSE_AI.length && norm.every((v, i) => v === AUDIO_RHYTHM_MORSE_AI[i]);
    if (!matches) problems.push(`节奏提示序列须匹配「短长短短」摩斯码 AI（${AUDIO_RHYTHM_MORSE_AI.join('-')}），收到 ${JSON.stringify(sequence)}`);
  } else {
    problems.push(`音频显式标识形式须为 "voice" 或 "rhythm"，收到 ${JSON.stringify(form)}`);
  }
  return { ok: problems.length === 0, form: form ?? null, position, skipped: false, disabledByConfig: false, metadata, problems, warnings };
}
