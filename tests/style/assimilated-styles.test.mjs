import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STYLES_DIR = path.join(ROOT, 'routes/directing/craft/styles');
const CATALOG_PATH = path.join(STYLES_DIR, 'catalog.json');

const EXPECTED_NAMES = [
  '流水线图解', '包豪斯几何', '彩铅科普插画', '搞笑历史卡通', '蜡笔立体世界',
  '雷达扫描纪录片', '双重曝光', '萤火光点', '扁平尺度漫游', '流场风线',
  '金箔彩绘', '线稿剖面图解', '说明书插画', '平板速写讲解', '黑白漫画分格',
  '立体地图解说', '马克笔白纸速写', '霓虹灯管', '1-bit 点阵', '示波器数学',
  '笔式绘图仪', '小人模拟实验', '波普艺术', '分色机械图解', '胶片直刻',
  '安检 X 光', '剪影律动', '视觉笔记', '表格动画', '火柴人讲解',
  '文字闪切', '热成像', '复古版画拼贴',
];

// 禁止与外部上游 33 式目录名 1:1 撞名，确保标识符层面源码级脱敏
const FORBIDDEN_UPSTREAM_SLUGS = new Set([
  'assembly-line-diagram', 'bauhaus-shapes', 'colored-pencil', 'comic-history',
  'crayon-world', 'dark-documentary', 'double-exposure', 'firefly-pointillism',
  'flat-space-explainer', 'flow-field', 'gilded-illumination', 'hardcore-info',
  'instruction-manual', 'ipad-sketch', 'tablet-sketch', 'manga-panels',
  'map-explainer', 'marker-paper', 'neon-tubes', 'one-bit-dither',
  'oscilloscope-math', 'pen-plotter', 'pip-simulation', 'pop-art',
  'precise-mechanism', 'scratch-film', 'security-xray', 'silhouette-rhythm',
  'sketchnote', 'spreadsheet', 'stick-explainer', 'text-flash-cuts',
  'thermal-camera', 'vintage-collage',
]);

// 全目录（含目录 JSON 与全部 7 篇手册全文）严格零泄露禁词表
const STRICT_FORBIDDEN = [
  /lemo\s?lab/i,
  /\blemo\b/i,
  /lemomo/i,
  /opuscar/i,
  /secondfirst/i,
  /\b2nd1st\b/i,
  /sy[\s_-]?style/i,
  /sy[\s_-]?100/i,
  /xiaoxiong/i,
  /肖雄/,
  /shinyobjectz/i,
  /\bipad\b/i,
  /\bexcel\b/i,
  /\bikea\b/i,
  /\baxidraw\b/i,
  /\bflir\b/i,
  /\brapiscan\b/i,
  /\bkurzgesagt\b/i,
  /\bmonogatari\b/i,
  /\bclawd\b/i,
  /\bclaude\b/i,
  /\borbi\b/i,
  /\bpips?\b/i,
  /麻薯/,
  /顶卷小簇毛/,
  /储物柜墙/,
  /\b1975\b/,
  /flash cards/i,
  /56\s*步/,
  /0\.52\s*混入/,
  /2016\s*版/,
  /make\.js/i,
  /setup\.sh/i,
  /core\/render/i,
  /readcheck\.mjs/i,
  /#[0-9a-fA-F]{6}\b/,
  /\/(?:Users|home)\//,
  /\/private\/tmp\//,
];

test('33 式同化风格目录完整、标识符脱敏、锚点有效且引擎路径真实存在', () => {
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  assert.equal(catalog.schema, 'beiming.assimilated-styles/1');
  assert.equal(catalog.count, 33);
  assert.equal(catalog.styles.length, 33);

  const ids = new Set();
  const names = new Set();
  const familyCounts = new Map();

  for (const s of catalog.styles) {
    assert.match(s.id, /^bm\/[a-z0-9-]+$/);
    const slug = s.id.slice('bm/'.length);
    assert.equal(FORBIDDEN_UPSTREAM_SLUGS.has(slug), false, `风格 ID 撞用上游目录名: ${s.id}`);
    assert.equal(FORBIDDEN_UPSTREAM_SLUGS.has(s.anchor), false, `锚点撞用上游目录名: ${s.anchor}`);
    assert.ok(!ids.has(s.id), `重复风格 ID: ${s.id}`);
    ids.add(s.id);
    names.add(s.name);
    familyCounts.set(s.family, (familyCounts.get(s.family) || 0) + 1);

    const docPath = path.join(STYLES_DIR, s.doc);
    assert.ok(fs.existsSync(docPath), `缺少分册文档: ${s.doc}`);
    const docText = fs.readFileSync(docPath, 'utf8');
    assert.ok(docText.includes(`<a id="${s.anchor}"></a>`), `${s.doc} 缺少锚点 ${s.anchor}`);
    assert.ok(docText.includes(s.name), `${s.doc} 缺少风格名 ${s.name}`);
    assert.ok(docText.includes(`\`${s.id}\``), `${s.doc} 缺少编号 ${s.id}`);

    assert.ok(Array.isArray(s.engineModules) && s.engineModules.length > 0, `${s.id} 缺少 engineModules`);
    for (const mod of s.engineModules) {
      assert.ok(fs.existsSync(path.join(ROOT, mod)), `${s.id} 引用了不存在的模块: ${mod}`);
    }
  }

  for (const want of EXPECTED_NAMES) {
    assert.ok(names.has(want), `目录缺少要求同化的风格: ${want}`);
  }

  for (const fam of catalog.families) {
    assert.equal(familyCounts.get(fam.id), fam.count, `家族 ${fam.id} 计数不一致`);
    assert.ok(fs.existsSync(path.join(STYLES_DIR, fam.doc)), `缺少家族文档 ${fam.doc}`);
  }
});

test('EXP-PR16-P2-2：站点风格数据不含指向已剥离仓内风格卡的死 cardPath', () => {
  const siteDataPath = path.join(ROOT, 'site/data/assimilated-styles.json');
  const films = JSON.parse(fs.readFileSync(siteDataPath, 'utf8'));
  assert.ok(Array.isArray(films) && films.length === 33, `站点风格数据应仍是 33 条，实际 ${films?.length}`);

  for (const film of films) {
    assert.ok(film.id && film.styleId && film.docPath, `${film.id} 缺少必要字段`);
    // tools/build-showcase.py 会把 cardPath 拼成 {REPO}/tree/main/{cardPath} 的 sourceUrl；
    // 仓内 beiming/cards/*/craft-style-* 已在 PR #16 剥离，留着就是 GitHub 404 死链。
    if (film.cardPath === undefined) continue;
    assert.equal(
      /^beiming\/cards\//.test(film.cardPath),
      false,
      `${film.id} 的 cardPath 指向已剥离的仓内风格卡目录: ${film.cardPath}`,
    );
    assert.ok(
      fs.existsSync(path.join(ROOT, film.cardPath)),
      `${film.id} 的 cardPath 在仓内不存在: ${film.cardPath}`,
    );
  }
});

test('同化风格目录与全部七册全文零上游标识、零色值常量、零样片残余且出处合规', () => {
  const rawJson = fs.readFileSync(CATALOG_PATH, 'utf8');
  for (const pat of STRICT_FORBIDDEN) {
    assert.equal(pat.test(rawJson), false, `catalog.json 命中脱敏禁词 ${pat}`);
  }

  const mdFiles = fs.readdirSync(STYLES_DIR).filter(f => f.endsWith('.md')).sort();
  assert.equal(mdFiles.length, 7);

  for (const f of mdFiles) {
    const text = fs.readFileSync(path.join(STYLES_DIR, f), 'utf8');
    assert.ok(/^## 出处与许可$/m.test(text), `${f} 缺少「## 出处与许可」节`);
    for (const pat of STRICT_FORBIDDEN) {
      assert.equal(pat.test(text), false, `${f} 命中脱敏禁词 ${pat}`);
    }
  }
});
