// D 路线片名字形（engine/pathtrace/title.mjs）：画成灰度图、字体缺字先停、打进场景包后作品工厂函数拿得到。
// 用随仓库的 fonts/NotoSansSC-var.woff2（58 个字）当离线字体；缺可选依赖 @napi-rs/canvas 时跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTitleFont, packTitle, renderTitle, titleText } from '../../engine/pathtrace/title.mjs';
import { loadCanvas } from '../../engine/offscreen/canvas.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FONT = path.join(ROOT, 'fonts/NotoSansSC-var.woff2');
let skip = false;
try { await loadCanvas(); } catch { skip = '缺可选依赖 @napi-rs/canvas'; }

const inkIn = (m, x0, x1) => {
  for (let y = 0; y < m.height; y++) for (let x = Math.floor(x0); x < Math.ceil(x1); x++) if (m.alpha[y * m.width + x] > 128) return true;
  return false;
};

test('片名里连着的空白当一个空格，全角空格照留，首尾空白去掉，组合字符合成一个字，看不见的零宽字符去掉', () => {
  assert.equal(titleText('  北冥\t 2026 \n 晨 '), '北冥 2026 晨');
  assert.equal(titleText('\u3000北冥\u3000光追 \u3000'), '北冥\u3000光追', '中文片名常用全角空格隔开两截，A、C 路线也照样留一个字宽');
  assert.equal(titleText('Cafe\u0301'), 'Café');
  assert.equal(titleText('\u200b北\u200b冥\u00ad光\u2060追\ufe0f \ufeff'), '北冥光追', '从网页、飞书复制来的片名常夹着这些');
  assert.equal(titleText(undefined), '');
});

test('字体里没有的字逐个列出来，空格不算；字体文件读不了时说清是哪个文件', () => {
  assert.doesNotThrow(() => checkTitleFont('品牌 短片\u3000·2026', FONT), '这款字体没有全角空格');
  assert.throws(() => checkTitleFont('品牌 冥·2026 冥渡', FONT),
    e => e.exitCode === 4 && e.code === 'contract.missing-glyphs' && /「冥」U\+51A5、「渡」U\+6E21/.test(e.message));
  assert.throws(() => checkTitleFont('品牌', path.join(ROOT, 'fonts/no-such.ttf')),
    e => e.exitCode === 3 && /no-such\.ttf/.test(e.message) && !e.message.includes(ROOT));
});

test('片名画成一张灰度图：四边留空不切笔画，每个字有自己的一段列，空格不占字', { skip }, async () => {
  const m = await renderTitle({ text: '品牌 短片·2026', file: FONT, weight: 400, em: 64 });
  assert.equal(m.text, '品牌 短片·2026');
  assert.equal(m.em, 64);
  assert.equal(m.alpha.length, m.width * m.height);
  for (let x = 0; x < m.width; x++) assert.equal(m.alpha[x] + m.alpha[(m.height - 1) * m.width + x], 0, `第 ${x} 列顶到了上下边`);
  for (let y = 0; y < m.height; y++) assert.equal(m.alpha[y * m.width] + m.alpha[y * m.width + m.width - 1], 0, `第 ${y} 行顶到了左右边`);
  assert.equal(m.cells.map(c => c.ch).join(''), '品牌短片·2026');
  for (const c of m.cells) assert.ok(inkIn(m, c.x0, c.x1), `「${c.ch}」那一段里没有笔画`);
  for (let i = 1; i < m.cells.length; i++) assert.ok(m.cells[i].x0 >= m.cells[i - 1].x1 - 0.01, '每个字的列依次排开');
});

test('全角空格占一个字宽；字体里没有全角空格（西文字体常这样）就画成普通空格，不留方块', { skip }, async () => {
  const gap = async (space, file) => { const { cells: [a, b] } = await renderTitle({ text: `万${space}七`, file, em: 100 }); return b.x0 - a.x1; };
  const brush = path.join(ROOT, 'routes/c-style/fonts/mashanzheng-00.woff2');
  assert.ok(await gap('\u3000', brush) > 90, `${await gap('\u3000', brush)}`);
  assert.ok(await gap(' ', brush) < 50);
  const [full, half] = await Promise.all(['品牌\u3000短片', '品牌 短片'].map(text => renderTitle({ text, file: FONT, em: 64 })));
  assert.deepEqual([full.cells, full.alpha], [half.cells, half.alpha]);
});

test('字体把相邻两个字挤近时（「41」、「》：」），每个字的列仍然对准自己的笔画', { skip }, async () => {
  const m = await renderTitle({ text: '41', file: path.join(ROOT, 'fonts/Barlow-500.woff2'), weight: 400, em: 200 });
  let x = m.width - 1;
  while (!inkIn(m, x, x + 1)) x--;         // 从右往左：先过掉右边留的空，再走完「1」的笔画
  while (inkIn(m, x, x + 1)) x--;
  assert.ok(m.cells[1].x0 <= x + 1, `「1」的笔画从第 ${x + 1} 列开始，它那一段却从 ${m.cells[1].x0} 开始`);
});

test('一行片名里同一个数字只有一种写法：跟在字母后面和跟在汉字后面一样高，不随机器的语言设置变', { skip }, async () => {
  const m = await renderTitle({ text: '奇2 k2', file: FONT, weight: 600, em: 260 });
  const rows = c => Array.from({ length: m.height }, (_, y) => y).filter(y => m.alpha.subarray(y * m.width + Math.ceil(c.x0) + 2, y * m.width + Math.floor(c.x1) - 2).some(v => v > 128)).length;
  const [hanzi, latin] = m.cells.filter(c => c.ch === '2').map(rows);
  assert.equal(latin, hanzi);
});

test('太长的片名整行缩小到给定宽度以内，一个字也不丢', { skip }, async () => {
  const text = '品牌短片概念样片远航洋淞口醒钟镜眼识别分发未已提送';
  const m = await renderTitle({ text, file: FONT, weight: 400, em: 64, maxWidth: 480 });
  assert.ok(m.width <= 480 && m.width > 440, `宽 ${m.width}`);
  assert.ok(m.em < 64);
  assert.equal(m.cells.map(c => c.ch).join(''), text);
});

test('画字之前先查缺字，不拿系统字体顶替', { skip }, async () => {
  await assert.rejects(renderTitle({ text: '北冥', file: FONT, weight: 400, em: 64 }), e => e.code === 'contract.missing-glyphs' && /「北」U\+5317、「冥」U\+51A5/.test(e.message));
});

test('启动数据里一个像素写成一个可打印字符，64 级灰', { skip }, async () => {
  const m = await renderTitle({ text: '短片', file: FONT, weight: 400, em: 32 });
  const p = packTitle(m);
  assert.deepEqual([p.text, p.width, p.height, p.em], ['短片', m.width, m.height, m.em]);
  assert.equal(p.data.length, m.width * m.height);
  assert.match(p.data, /^[0-o]+$/);
  assert.equal(p.data.charCodeAt(0), 48);
  assert.ok(p.data.includes('o'), '笔画中间应当是满格');
});
