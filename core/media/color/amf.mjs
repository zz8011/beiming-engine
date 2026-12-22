// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// ACES Metadata File (AMF v2.0) 确定性 XML 子集解析与结构/摘要校验器（防 XXE/DTD 注入）。
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { ColorError } from './view-chain.mjs';

export const AMF_NAMESPACE_V2 = 'urn:ampas:aces:amf:v2.0';
export const AMF_VERSION = '2.0';
export const INPUT_COLOR_SPACES = Object.freeze(['display-srgb-8bit', 'scene-linear-exr', 'camera-log']);
export const OUTPUT_COLOR_SPACES = Object.freeze(['bt709', 'display-p3']);
export const FORBIDDEN_LOG_IDTS = Object.freeze([
  'acescct', 'acescc', 'slog', 'slog2', 'slog3', 'logc', 'logc3', 'logc4',
  'vlog', 'redlogfilm', 'log3g10', 'clog', 'clog2', 'clog3', 'davinci-intermediate',
  'flog', 'flog2', 'dlog', 'nlog', 'bmd-film', 'camera-log', 'log',
]);
export const OUTPUT_CICP_PROFILES = Object.freeze({
  bt709: Object.freeze({ colorPrimaries: 'bt709', colorTrc: 'bt709', colorspace: 'bt709', colorRange: 'tv' }),
  'display-p3': Object.freeze({ colorPrimaries: 'smpte432', colorTrc: 'iec61966-2-1', colorspace: 'bt709', colorRange: 'tv' }),
});
const FORBIDDEN_LOG_IDT_SET = new Set(FORBIDDEN_LOG_IDTS);
const FORBIDDEN_LOG_IDT_RE = /(?:^|[-_.\s])(?:acescct?|s-?log\d*|logc\d*|v-?log|c-?log\d*|f-?log\d*|d-?log|n-?log|log3g10|redlogfilm|davinci[-_]?intermediate|camera[-_]?log|log)(?:$|[-_.\s])/i;
const VALID_DISPLAY_SRGB_IDTS = new Set(['iec61966-2-1', 'srgb-inverse-eotf', 'bt709-inverse-eotf']);
const VALID_SCENE_LINEAR_IDTS = new Set(['linear-passthrough', 'acescg-to-linear-bt709', 'scene-linear-passthrough']);
const VALID_CAMERA_LOG_IDTS = new Set(['acescct', 'slog3', 'logc3']);

/** 判断 IDT 标识是否属于 Log->Linear 变换（防 8-bit 展示编码误标为相机 Log 假线性化）。 */
export function isLogToLinearIdt(idt) {
  if (typeof idt !== 'string') return false;
  const norm = idt.trim().toLowerCase();
  return Boolean(norm) && (FORBIDDEN_LOG_IDT_SET.has(norm) || FORBIDDEN_LOG_IDT_RE.test(norm));
}

/** 校验输入色彩空间、位深与 IDT 的一致性；严禁 display-srgb-8bit 或 <=8bit 素材绑定 Log IDT。 */
export function validateInputColorClassification({ inputColorSpace, idt, bitDepth = 8 } = {}) {
  const space = typeof inputColorSpace === 'string' ? inputColorSpace.trim().toLowerCase() : '';
  const normIdt = typeof idt === 'string' ? idt.trim().toLowerCase() : '';
  if (!INPUT_COLOR_SPACES.includes(space)) {
    throw new ColorError('amf.invalid-input', `不支持的 inputColorSpace：${String(inputColorSpace)}`);
  }
  if (!Number.isInteger(bitDepth) || bitDepth < 1 || bitDepth > 32) {
    throw new ColorError('amf.invalid-input', `bitDepth 须为 1..32 整数，收到 ${String(bitDepth)}`);
  }
  if (!normIdt) throw new ColorError('amf.invalid-input', 'idt 必须是非空字符串');
  if (space === 'display-srgb-8bit') {
    if (isLogToLinearIdt(normIdt)) {
      throw new ColorError('amf.false-linearization', `禁止对 display-srgb-8bit 输入使用 Log IDT：${normIdt}`);
    }
    if (!VALID_DISPLAY_SRGB_IDTS.has(normIdt)) {
      throw new ColorError('amf.invalid-input', `display-srgb-8bit 仅允许展示逆 EOTF IDT，收到 ${normIdt}`);
    }
  } else if (space === 'scene-linear-exr') {
    if (bitDepth < 16 || !VALID_SCENE_LINEAR_IDTS.has(normIdt)) {
      throw new ColorError('amf.false-linearization', `scene-linear-exr 须 >=16bit 且使用线性 passthrough IDT，收到 ${bitDepth}bit/${normIdt}`);
    }
  } else if (space === 'camera-log') {
    if (bitDepth < 10) {
      throw new ColorError('amf.false-linearization', `禁止对 ${bitDepth}bit 输入套用 camera-log IDT：${normIdt}`);
    }
    if (!VALID_CAMERA_LOG_IDTS.has(normIdt)) {
      throw new ColorError('amf.invalid-input', `camera-log IDT 不在允许集合内：${normIdt}`);
    }
  }
  return Object.freeze({ ok: true, inputColorSpace: space, idt: normIdt, bitDepth });
}
const MAX_XML_BYTES = 2 * 1024 * 1024;
const PREDEFINED_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9._:-]*$/;
const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-fA-F]{64})$/;
const FORBIDDEN_DECL_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;

function decodeCodePoint(cp) {
  const valid = cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) && (cp >= 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d);
  if (!valid) throw new ColorError('amf.malformed-xml', `XML 数值字符引用超出合法 Unicode 范围：${cp}`);
  return String.fromCodePoint(cp);
}

function decodeEntities(raw) {
  return raw.replace(/&([^;\s]+);?|(&)/g, (match, name, bare) => {
    if (bare || !match.endsWith(';')) throw new ColorError('amf.malformed-xml', `XML 包含未闭合实体引用：${match}`);
    if (PREDEFINED_ENTITIES.has(name)) return PREDEFINED_ENTITIES.get(name);
    if (/^#\d+$/.test(name)) return decodeCodePoint(Number.parseInt(name.slice(1), 10));
    if (/^#x[0-9a-fA-F]+$/.test(name)) return decodeCodePoint(Number.parseInt(name.slice(2), 16));
    throw new ColorError('amf.xxe-rejected', `拒绝自定义/外部实体引用：&${name};`);
  });
}

function parseAttributes(attrText) {
  const attrs = Object.create(null);
  let i = 0;
  while (i < attrText.length) {
    while (i < attrText.length && /\s/.test(attrText[i])) i++;
    if (i >= attrText.length) break;
    const eq = attrText.indexOf('=', i);
    if (eq < 0) throw new ColorError('amf.malformed-xml', `属性缺少 =：${attrText.slice(i)}`);
    const name = attrText.slice(i, eq).trim();
    if (!NAME_RE.test(name) || Object.hasOwn(attrs, name)) throw new ColorError('amf.malformed-xml', `非法或重复属性：${name}`);
    i = eq + 1;
    while (i < attrText.length && /\s/.test(attrText[i])) i++;
    const quote = attrText[i];
    const endQuote = (quote === '"' || quote === "'") ? attrText.indexOf(quote, i + 1) : -1;
    if (endQuote < 0) throw new ColorError('amf.malformed-xml', `属性值引号缺失或未闭合：${name}`);
    attrs[name] = decodeEntities(attrText.slice(i + 1, endQuote));
    i = endQuote + 1;
  }
  return attrs;
}

function parseStrictXml(xml) {
  if (typeof xml !== 'string' || !xml.trim() || Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES || xml.includes('\0')) {
    throw new ColorError('amf.malformed-xml', 'AMF XML 必须是非空字符串、不含空字节且不超过 2 MiB');
  }
  const src = xml.replace(/^\uFEFF/, '');
  if (FORBIDDEN_DECL_RE.test(src)) throw new ColorError('amf.xxe-rejected', '拒绝包含 DOCTYPE/ENTITY/DTD 声明的 XML');
  let pos = 0, root = null;
  const stack = [];
  while (pos < src.length) {
    const lt = src.indexOf('<', pos);
    const chunk = lt < 0 ? src.slice(pos) : src.slice(pos, lt);
    if (chunk) {
      const decoded = decodeEntities(chunk);
      if (stack.length > 0) stack[stack.length - 1].text += decoded;
      else if (decoded.trim()) throw new ColorError('amf.malformed-xml', 'XML 根元素外存在非法文本');
    }
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0 || src.slice(lt + 4, end).includes('--')) throw new ColorError('amf.malformed-xml', 'XML 注释畸形');
      pos = end + 3; continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0 || stack.length === 0) throw new ColorError('amf.malformed-xml', 'CDATA 段落畸形');
      stack[stack.length - 1].text += src.slice(lt + 9, end);
      pos = end + 3; continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end < 0) throw new ColorError('amf.malformed-xml', 'XML 处理指令未闭合');
      if (!/^xml(?:\s|$)/.test(src.slice(lt + 2, end)) || lt !== 0 || root) {
        throw new ColorError('amf.xxe-rejected', '仅允许文档起始处的标准 <?xml ...?> 声明');
      }
      pos = end + 2; continue;
    }
    if (src.startsWith('<!', lt)) throw new ColorError('amf.xxe-rejected', '拒绝未知的 DTD/标记声明');
    const gt = src.indexOf('>', lt + 1);
    if (gt < 0) throw new ColorError('amf.malformed-xml', 'XML 标签未闭合');
    const body = src.slice(lt + 1, gt);
    if (body.startsWith('/')) {
      const top = stack.pop();
      if (!top || top.tag !== body.slice(1).trim()) {
        throw new ColorError('amf.malformed-xml', `结束标签不匹配：期望 ${top?.tag ?? '无'}，收到 ${body.slice(1).trim()}`);
      }
    } else {
      const selfClose = body.endsWith('/');
      const inner = selfClose ? body.slice(0, -1) : body;
      const ws = inner.search(/\s/);
      const tag = (ws < 0 ? inner : inner.slice(0, ws)).trim();
      if (!NAME_RE.test(tag)) throw new ColorError('amf.malformed-xml', `非法标签名：${tag}`);
      const node = { tag, attrs: ws < 0 ? Object.create(null) : parseAttributes(inner.slice(ws + 1)), children: [], text: '' };
      if (stack.length > 0) stack[stack.length - 1].children.push(node);
      else if (root) throw new ColorError('amf.malformed-xml', 'XML 只能有一个根元素');
      else root = node;
      if (!selfClose) stack.push(node);
    }
    pos = gt + 1;
  }
  if (stack.length > 0 || !root) throw new ColorError('amf.malformed-xml', 'XML 缺少根元素或存在未闭合标签');
  return root;
}

const children = (node, tag) => node.children.filter((c) => c.tag === tag);
const requireSingle = (node, tag, label) => {
  const list = children(node, tag);
  if (list.length !== 1) throw new ColorError('amf.missing-element', `AMF v2.0 必须包含且仅包含一个 ${label}（实测 ${list.length}）`);
  return list[0];
};
const requireText = (node, tag, label) => {
  const text = requireSingle(node, tag, label).text.trim();
  if (!text) throw new ColorError('amf.missing-element', `AMF v2.0 缺少必填字段或内容为空：${label}`);
  return text;
};
const normalizeDigest = (value, label) => {
  const match = SHA256_HEX_RE.exec(String(value).trim());
  if (!match) throw new ColorError('amf.invalid-digest', `${label} 不是合法的 SHA-256 十六进制摘要`);
  return match[1].toLowerCase();
};

/** 计算规范化 AMF v2.0 管线 SHA-256 摘要（注入防篡改字段绑定）。 */
export function computeAmfPipelineDigest({ clipId, inputTransformId, outputTransformId, lookTransformIds = [] }) {
  return createHash('sha256').update(JSON.stringify([`amf:v${AMF_VERSION}`, clipId, inputTransformId, outputTransformId, lookTransformIds]), 'utf8').digest('hex');
}

/** 确定性校验 ACES Metadata File (AMF v2.0) XML 文档：拦 XXE/DTD、畸形标签、缺必填项及摘要不一致。 */
export function validateAmfXml(xml, { expectedDigest, requireDigest = false } = {}) {
  const root = parseStrictXml(xml);
  if (root.tag !== 'aces:acesMetadataFile') throw new ColorError('amf.invalid-root', `根元素必须为 aces:acesMetadataFile，收到 ${root.tag}`);
  if (root.attrs['xmlns:aces'] !== AMF_NAMESPACE_V2) throw new ColorError('amf.invalid-namespace', `xmlns:aces 必须为 ${AMF_NAMESPACE_V2}`);
  if (root.attrs.version !== AMF_VERSION) throw new ColorError('amf.invalid-version', `AMF version 必须为 ${AMF_VERSION}，收到 ${String(root.attrs.version)}`);

  const clipId = requireText(requireSingle(root, 'aces:clipId', 'aces:clipId'), 'aces:clipName', 'aces:clipId/aces:clipName');
  const pipelineEl = requireSingle(root, 'aces:pipeline', 'aces:pipeline');
  const inputTransformId = requireText(requireSingle(pipelineEl, 'aces:inputTransform', 'aces:pipeline/aces:inputTransform'), 'aces:transformId', 'aces:inputTransform/aces:transformId');
  const outputEl = requireSingle(pipelineEl, 'aces:outputTransform', 'aces:pipeline/aces:outputTransform');
  const directOutNodes = children(outputEl, 'aces:transformId');
  const rrtNodes = children(outputEl, 'aces:referenceRenderingTransform');
  const odtNodes = children(outputEl, 'aces:outputDeviceTransform');
  if (directOutNodes.length > 0 && (rrtNodes.length > 0 || odtNodes.length > 0)) {
    throw new ColorError('amf.conflict-element', 'aces:outputTransform 不得同时包含 aces:transformId 与 RRT/ODT 定义');
  }
  let outputTransformId;
  if (directOutNodes.length > 0) {
    outputTransformId = requireText(outputEl, 'aces:transformId', 'aces:outputTransform/aces:transformId');
  } else {
    const rrt = requireSingle(outputEl, 'aces:referenceRenderingTransform', 'aces:outputTransform/aces:referenceRenderingTransform');
    const odt = requireSingle(outputEl, 'aces:outputDeviceTransform', 'aces:outputTransform/aces:outputDeviceTransform');
    outputTransformId = `${requireText(rrt, 'aces:transformId', 'RRT/aces:transformId')}+${requireText(odt, 'aces:transformId', 'ODT/aces:transformId')}`;
  }
  const lookTransformIds = children(pipelineEl, 'aces:lookTransform').map((el, i) => requireText(el, 'aces:transformId', `aces:lookTransform[${i}]/aces:transformId`));
  const computedDigest = computeAmfPipelineDigest({ clipId, inputTransformId, outputTransformId, lookTransformIds });
  let embeddedDigest = null; // 仅校验文档级 digest/hash（子变换 hash 指向外部 CTL 文件字节）
  for (const node of [...children(root, 'aces:digest'), ...children(root, 'aces:hash'), ...children(pipelineEl, 'aces:digest'), ...children(pipelineEl, 'aces:hash')]) {
    const algo = (node.attrs.algorithm ?? 'sha256').toLowerCase();
    if (algo !== 'sha256') throw new ColorError('amf.invalid-digest', `仅支持 sha256 摘要算法，收到 ${algo}`);
    const hex = normalizeDigest(node.text, node.tag);
    if (hex !== computedDigest) throw new ColorError('amf.digest-mismatch', `${node.tag} 摘要不一致：${hex} !== ${computedDigest}`);
    embeddedDigest = hex;
  }
  if (expectedDigest !== undefined && normalizeDigest(expectedDigest, 'expectedDigest') !== computedDigest) throw new ColorError('amf.digest-mismatch', 'expectedDigest 与规范化管线哈希不一致');
  if (requireDigest && !embeddedDigest) throw new ColorError('amf.missing-digest', 'AMF v2.0 缺少 required digest');
  return Object.freeze({ ok: true, version: AMF_VERSION, namespace: AMF_NAMESPACE_V2, clipId, pipeline: Object.freeze({ inputTransformId, outputTransformId, lookTransformIds: Object.freeze(lookTransformIds) }), embeddedDigest, computedDigest });
}
