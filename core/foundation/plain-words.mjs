// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 北冥引擎 · 去掉空话以后还剩什么字（纯函数）。「高级大气有质感」剥完一个字不剩，就是没有任何能照着核对的内容。
// 导演规格的条目（core/kernel/creative-gate.mjs）与作品的需求、镜头说明（engine/production/brief.js）共用这一份词表。
const FLAVOR = ['高级', '电影', '大气', '质感', '好看', '洋气', '酷', '美', '时尚', '国际', '调性', '档次', '震撼', '吸睛', '冲击力', '高端', '精致', '舒适', '氛围', '漂亮', '画面',
  'premium', 'cinematic', 'highend', 'nice', 'good', 'cool', 'elegant', 'classy', 'aesthetic', 'beautiful', 'stunning', 'impactful', 'sleek', 'polished', 'trendy', 'modern', 'stylish'];
const DEGREE = ['非常', '比较', '更加', '特别', '极其', '很', '超', '太', '更', '最'];
const WORDS = [...FLAVOR, ...DEGREE].sort((a, b) => b.length - a.length);   // 先剥长词，免得「极其」只被剥掉一半

/** 去掉空白标点、空泛形容词、程度词和「的 / 感 / 式 / 有 / 和」一类连接字以后剩下的字；空串表示整句都是空话。 */
export function plainWords(text) {
  let rest = String(text).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  for (const word of WORDS) rest = rest.replaceAll(word, '');
  return rest.replace(/[的感式有和与及]/g, '').replace(/^(?:looks?|feels?|seems?)+/, '');
}
