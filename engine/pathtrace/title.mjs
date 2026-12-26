// 北冥引擎 · 片名字形贴图（D 路线 · 北冥光追，决定 D13）
//
// 职责：用给定的字体文件把一行片名画成灰度图。打包时（bundle.mjs）随启动数据送进场景，作品工厂函数从 title 参数拿到；
// 质检（tools/qa/checks/texts.mjs）用同一个函数画参考形状，核对成片上真有这行字。只在 Node 里跑，画字要可选依赖
// @napi-rs/canvas。字体文件由调用方给：engine/ 不找字体缓存、不联网。
//
// 导出接口：
//   titleText(raw)                                       画面上实际要画的字：连着的空白当一个空格（全角空格照留），去掉首尾空白和看不见的零宽字符，组合字符合成一个字
//   checkTitleFont(text, file)                           字体里缺字抛 contract.missing-glyphs（退出码 4），文件读不了抛 env.title-font（3）；都有就返回字体里的全部字符编码
//   renderTitle({ text, file, weight?, em, maxWidth? })  -> Promise<{ text, width, height, em, cells, alpha }>
//                                                        alpha 一像素一字节；cells 是每个字（空格除外）占的列；超过 maxWidth 整行缩小
//   packTitle(mask)                                      -> 启动数据里的写法：一个像素一个可打印字符（'0' + 灰度 / 4），index.js 负责解开
//                                                        （QuickJS 里不保证有 atob / TextDecoder）
//   OLD_PLATE                                            旧模版的牌子没有字、去哪补：检查和质检的提示共用这一句
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
/* global Buffer */

import fs from 'node:fs';
import path from 'node:path';
import { CliError, sha256 } from '../../core/foundation/cli.mjs';
import { parseFont } from '../../core/foundation/font.mjs';
import { loadCanvas, registerSkiaFont } from '../offscreen/canvas.mjs';

export const OLD_PLATE = '2.2.2 及更早的模版建的作品，牌子上本来就没有字：照 routes/d-pathtrace/README.md「给旧作品补片名」补上';

export const titleText = raw => String(raw ?? '').normalize('NFC').replace(/[\p{Cf}\p{Variation_Selector}]/gu, '').replace(/[^\S\u3000]+/gu, ' ').trim();

export function checkTitleFont(text, file) {
  let cps;
  try { cps = parseFont(fs.readFileSync(file)).cps; } catch (cause) {
    throw new CliError('env.title-font', `读不了片名字体 ${path.basename(file)}（${cause.code || cause.message}）`, { hint: '重新取一次字体：beiming fonts fetch', cause });
  }
  const miss = [...new Set(text)].filter(ch => ch.trim() && !cps.has(ch.codePointAt(0)));
  if (miss.length) {
    throw new CliError('contract.missing-glyphs',
      `片名字体 ${path.basename(file)} 没有这几个字：${miss.map(ch => `「${ch}」U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join('、')}`,
      '改片名（毛笔字体没有「·」，写「•」），或在 film.json 的 fonts 里换一款有这些字的字体（可选的见 fonts/fonts.lock.json）');
  }
  return cps;
}

export async function renderTitle({ text, file, weight = 400, em, maxWidth = Infinity }) {
  if (!checkTitleFont(text, file).has(0x3000)) text = text.replaceAll('\u3000', ' ');   // 西文字体常没有全角空格，照画会留一个方块
  const { createCanvas } = await loadCanvas();
  const family = `BM Title ${sha256(path.resolve(file)).slice(0, 8)}`;   // 每个字体文件一个字族名，两款字体不会互相顶替
  if (!await registerSkiaFont(file, family)) throw new CliError('env.title-font', `画布认不出片名字体 ${path.basename(file)}`, '重新取一次字体：beiming fonts fetch');

  const ruler = createCanvas(8, 8).getContext('2d');
  ruler.lang = 'zh-CN';   // 字体给同一个字备了几种写法（日文、繁体的字形，字母后面矮一点的数字）；不写明就随机器的语言设置变。A、C 路线的网页也写明中文
  const layout = size => {
    ruler.font = `${weight} ${size}px "${family}"`;
    const m = ruler.measureText(text);
    const left = Math.ceil(m.actualBoundingBoxLeft) + 2, right = Math.ceil(m.actualBoundingBoxRight) + 2;
    // 上下至少留一整行的高度：片名有没有 g、y、p 的尾巴，基线都在同一个位置
    const up = Math.max(Math.round(size * 1.03), Math.ceil(m.actualBoundingBoxAscent) + 2);
    const down = Math.max(Math.round(size * 0.26), Math.ceil(m.actualBoundingBoxDescent) + 2);
    return { size, left, up, width: left + right, height: up + down };
  };
  let box = layout(em);
  if (box.width > maxWidth) box = layout(Math.max(1, Math.floor((em * maxWidth) / box.width)));

  const g = createCanvas(box.width, box.height).getContext('2d');
  g.font = ruler.font;
  g.lang = ruler.lang;
  g.fillStyle = '#fff';
  g.fillText(text, box.left, box.up);
  const rgba = g.getImageData(0, 0, box.width, box.height).data;
  const alpha = Uint8Array.from({ length: box.width * box.height }, (_, i) => rgba[4 * i + 3]);

  // 左边按这个字自己的宽度倒推：字体会把「》：」「AV」这样相邻的两个字挤近，从左往右累加就和笔画错开了
  const width = s => ruler.measureText(s).width;
  const cells = [...new Intl.Segmenter().segment(text)].filter(({ segment }) => segment.trim()).map(({ segment: ch, index }) => {
    const x1 = box.left + width(text.slice(0, index + ch.length));
    return { ch, x0: x1 - width(ch), x1 };
  });
  return { text, width: box.width, height: box.height, em: box.size, cells, alpha };
}

export const packTitle = ({ text, width, height, em, alpha }) => ({
  text, width, height, em,
  data: Buffer.from(alpha.map(v => 48 + (v >> 2))).toString('latin1'),
});
