// 字体链路：node --test tests/style/fonts.test.mjs
// 不联网。码位与 unicode-range、清单解析与缺字、锁定清单校验、缓存核对、解释器缺 fontTools 时的退出码、subset.mjs 的用法错误与 --check 过期判定；
// 真正的子集化要装了 fontTools、brotli 的 Python（beiming setup，或设 BEIMING_PYTHON）和字体缓存（node tools/fonts/fetch.mjs，
// 或设 BEIMING_FONT_CACHE），没有就跳过并写明原因。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codepointsOf, missingChars, unicodeRange, parseFontsManifest, GlyphError } from '../../engine/style/fonts.js';
import { validateLock, loadLock, cacheStatus, cacheDir, findFontPython } from '../../tools/fonts/lock.mjs';
import { plan, readFilm, checkExisting } from '../../tools/fonts/subset.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SUBSET = path.join(ROOT, 'tools/fonts/subset.mjs');
const run = (args, env = {}) => spawnSync(process.execPath, [SUBSET, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const tmpFilm = (film) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fonts-'));
  fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(film));
  return d;
};
const FILM = {
  schemaVersion: 2, id: 'tst', title: '晨渡', route: 'a',
  fonts: [{ family: 'BM Title', source: 'ma-shan-zheng' }, { family: 'BM Text', source: 'noto-sans-sc', weight: 400 }],
  texts: [{ id: 'title', text: '晨渡', font: 'BM Title' }, { id: 'sub', text: '北冥风格 · 概念短片', font: 'BM Text' }],
};

test('码位：去重、NFC、去掉控制字符；unicode-range 合并相邻码位', () => {
  assert.deepEqual(codepointsOf('晨晨渡\n'), [0x6668, 0x6e21]);
  assert.deepEqual(codepointsOf('é'), [0xe9], 'NFC：e + 组合重音 = é');
  assert.equal(unicodeRange(new Set([0x41, 0x42, 0x43, 0x45, 0x6668])), 'U+0041-43, U+0045, U+6668');
});

test('清单解析与缺字：缺的字逐个列出', () => {
  const M = parseFontsManifest({ schemaVersion: 1, fonts: [{ family: 'BM Title', file: 'a.woff2', chars: '北冥' }] });
  assert.deepEqual(missingChars(M.fonts[0], '北冥你好'), ['你', '好']);
  assert.deepEqual(missingChars(M.fonts[0], '北冥\n'), []);
  assert.throws(() => parseFontsManifest({ schemaVersion: 2, fonts: [] }), GlyphError);
  assert.throws(() => parseFontsManifest({ schemaVersion: 1, fonts: [{ family: 'x' }] }), /缺 family \/ file \/ chars/);
});

test('字体锁定清单：仓库里的清单合格；反例逐条报出（含禁用的 cdn.statically.io）', () => {
  const lock = loadLock();
  assert.deepEqual(validateLock(lock), []);
  for (const f of lock.fonts) {
    assert.equal(f.license, 'OFL-1.1');
    for (const u of f.urls) assert.doesNotMatch(u, /^https?:\/\/(?:[^/?#]*\.)?cdn\.statically\.io(?::\d+)?(?:[/?#]|$)/i, `${f.id} 不得再使用不可靠镜像 cdn.statically.io`);
  }
  const bad = structuredClone(lock);
  bad.fonts[0].sha256 = 'abc';
  bad.fonts[1].license = 'Apache-2.0';
  bad.fonts[2].urls = ['http://example.com/x.ttf'];
  bad.fonts[3].urls = ['https://cdn.statically.io/gh/notofonts/noto-cjk@main/x.otf'];
  bad.fonts.push({ ...bad.fonts[4] });
  const p = validateLock(bad).join('\n');
  assert.match(p, /sha256/);
  assert.match(p, /只收 OFL-1\.1/);
  assert.match(p, /https/);
  assert.match(p, /cdn\.statically\.io/);
  assert.match(p, /重复/);
});

test('解释器：--python 当作 BEIMING_PYTHON；指向坏解释器时退出码 3（env.*），不悄悄换别的', async () => {
  await assert.rejects(findFontPython({ python: path.join(os.tmpdir(), 'no-such-python-p12') }), e => e.exitCode === 3 && /^env\./.test(e.code));
  const d = tmpFilm(FILM);
  try {
    const lock = loadLock(), cache = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fcache-'));
    try {
      // 缓存里没有原始字体：退出码 3，提示先跑 fetch
      const r = run([d, '--cache', cache, '--json']);
      assert.equal(r.status, 3);
      const env = JSON.parse(r.stdout);
      assert.equal(env.error.code, 'env.font-source-missing');
      assert.match(env.error.hint, /beiming fonts fetch --only /);
      assert.ok(!r.stdout.includes(cache), 'subset 缺缓存字体报错不得泄露本机绝对路径');
      assert.ok(!r.stderr.includes(cache), 'subset stderr 缺缓存字体报错不得泄露本机绝对路径');
      assert.match(env.error.message, /<--cache>/);
      assert.equal(cacheStatus(lock, cache).every(s => s.state === 'missing'), true);

      // 缓存里的字体哈希不符：同样通过 cacheLabel 隐藏仓库外绝对路径（--cache 与 BEIMING_FONT_CACHE 两种写法）
      const srcFont = lock.fonts.find(f => f.id === 'ma-shan-zheng');
      fs.writeFileSync(path.join(cache, srcFont.file), 'corrupt-font-bytes');
      const rBad = run([d, '--cache', cache, '--json']);
      assert.equal(rBad.status, 4);
      const envBad = JSON.parse(rBad.stdout);
      assert.equal(envBad.error.code, 'contract.font-source-sha256');
      assert.ok(!rBad.stdout.includes(cache), 'subset 哈希不符信封不得泄露本机绝对路径');
      assert.ok(!rBad.stderr.includes(cache), 'subset 哈希不符 stderr 不得泄露本机绝对路径');
      assert.match(envBad.error.message, /<--cache>/);

      const rEnv = run([d, '--json'], { BEIMING_FONT_CACHE: cache });
      assert.equal(rEnv.status, 4);
      assert.ok(!rEnv.stdout.includes(cache));
      assert.match(JSON.parse(rEnv.stdout).error.message, /\$BEIMING_FONT_CACHE/);
    } finally { fs.rmSync(cache, { recursive: true, force: true }); }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('lock.mjs rel() 复用 repoRel：仓库根返回 "."、"..foo" 不误判越界', async () => {
  const { rel } = await import('../../tools/fonts/lock.mjs');
  assert.equal(rel(ROOT), '.');
  assert.equal(rel(path.join(ROOT, '..foo')), '..foo');
  assert.equal(rel(path.join(ROOT, '..foo', 'a.ttf')), '..foo/a.ttf');
});

test('fetch.mjs --check：缓存缺文件退出 3、哈希不对退出 4；信封里不写本机绝对路径', () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fcache-'));
  const fetch = a => spawnSync(process.execPath, [path.join(ROOT, 'tools/fonts/fetch.mjs'), ...a], { encoding: 'utf8', env: { ...process.env, BEIMING_FONT_CACHE: cache } });
  try {
    let r = fetch(['--check', '--only', 'barlow-light', '--json']);
    assert.equal(r.status, 3);
    fs.writeFileSync(path.join(cache, 'Barlow-Light.ttf'), 'not a font');
    r = fetch(['--check', '--only', 'barlow-light', '--json']);
    assert.equal(r.status, 4);
    const env = JSON.parse(r.stdout);
    assert.equal(env.error.code, 'contract.font-sha256');
    assert.equal(env.data.cache, '$BEIMING_FONT_CACHE');
    assert.ok(!r.stdout.includes(cache), 'stdout 的信封里没有缓存目录的绝对路径');
    assert.equal(fetch(['--only', 'no-such-font']).status, 4, '不认识的字体 id 是契约错误');
  } finally { fs.rmSync(cache, { recursive: true, force: true }); }
});

test('subset.mjs：--help 无副作用退出 0；用法错误退出 2；film.json 不合格退出 4', () => {
  const h = run(['--help']);
  assert.equal(h.status, 0); assert.match(h.stdout, /用法/);
  assert.equal(run([]).status, 2);
  assert.equal(run(['a', 'b']).status, 2);
  assert.equal(run(['x', '--nope']).status, 2);
  const d = tmpFilm({ ...FILM, texts: [{ id: 'title', text: '{{TITLE}}', font: 'BM Title' }] });
  try {
    const r = run([d, '--json']);
    assert.equal(r.status, 4);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false); assert.equal(j.exitCode, 4); assert.match(j.error.message, /占位符/);
    assert.ok(!fs.existsSync(path.join(d, 'fonts')), '失败时不写任何文件');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
  const d2 = tmpFilm({ ...FILM, texts: [{ id: 't', text: '晨', font: '没声明的字族' }] });
  try { assert.equal(run([d2]).status, 4); } finally { fs.rmSync(d2, { recursive: true, force: true }); }
});

test('subset.mjs --check：清单缺字、文件被改都判过期（退出码 4），并指出是哪个字', () => {
  const lock = loadLock(), src = lock.fonts.find(f => f.id === 'ma-shan-zheng');
  const d = tmpFilm({ ...FILM, fonts: [FILM.fonts[0]], texts: [FILM.texts[0]] });
  try {
    fs.mkdirSync(path.join(d, 'fonts'));
    const woff = Buffer.from('不是真的字体，只用来算哈希');
    fs.writeFileSync(path.join(d, 'fonts', 'bm-title-400.woff2'), woff);
    fs.writeFileSync(path.join(d, 'fonts', path.basename(src.licenseFile)), 'OFL 许可全文（测试用）\n');
    const manifest = chars => ({ schemaVersion: 1, fonts: [{ family: 'BM Title', file: 'bm-title-400.woff2', weight: '400', chars, sha256: crypto.createHash('sha256').update(woff).digest('hex'), source: { id: src.id, sha256: src.sha256 } }] });
    fs.writeFileSync(path.join(d, 'fonts', 'fonts.json'), JSON.stringify(manifest('晨渡')));
    assert.equal(run([d, '--check']).status, 0, '覆盖全部文字时 --check 通过');
    fs.writeFileSync(path.join(d, 'fonts', 'fonts.json'), JSON.stringify(manifest('晨')));
    const r = run([d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, /缺\s*「渡」/);
    fs.writeFileSync(path.join(d, 'fonts', 'fonts.json'), JSON.stringify(manifest('晨渡')));
    fs.writeFileSync(path.join(d, 'fonts', 'bm-title-400.woff2'), 'changed');
    assert.match(JSON.parse(run([d, '--check', '--json']).stdout).error.message, /sha256 不一致/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('subset.mjs --check：缺许可全文与清单路径越界（../ 穿越、绝对路径、软链逃逸）都判过期，且不读取目录外的文件', () => {
  const lock = loadLock(), src = lock.fonts.find(f => f.id === 'ma-shan-zheng');
  const lic = path.basename(src.licenseFile);
  const woff = Buffer.from('不是真的字体，只用来算哈希');
  const sha = crypto.createHash('sha256').update(woff).digest('hex');
  const mk = () => {
    const d = tmpFilm({ ...FILM, fonts: [FILM.fonts[0]], texts: [FILM.texts[0]] });
    fs.mkdirSync(path.join(d, 'fonts'));
    fs.writeFileSync(path.join(d, 'fonts', 'bm-title-400.woff2'), woff);
    fs.writeFileSync(path.join(d, 'fonts', lic), 'OFL 许可全文（测试用）\n');
    const manifest = file => ({ schemaVersion: 1, fonts: [{ family: 'BM Title', file, weight: '400', chars: '晨渡', sha256: sha, source: { id: src.id, sha256: src.sha256 } }] });
    fs.writeFileSync(path.join(d, 'fonts', 'fonts.json'), JSON.stringify(manifest('bm-title-400.woff2')));
    return { d, manifest };
  };
  const stale = d => JSON.parse(run([d, '--check', '--json']).stdout).error.message;

  // 基线：许可与文件都在位时通过
  const base = mk();
  try { assert.equal(run([base.d, '--check']).status, 0, '许可全文在位时 --check 通过'); }
  finally { fs.rmSync(base.d, { recursive: true, force: true }); }

  // (a) 缺 OFL 许可全文
  const noLic = mk();
  try {
    fs.rmSync(path.join(noLic.d, 'fonts', lic));
    const r = run([noLic.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, new RegExp(`缺许可全文 ${lic}`));
  } finally { fs.rmSync(noLic.d, { recursive: true, force: true }); }

  // (b) `../` 穿越：清单指向作品目录外，判过期且不去读那个文件
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fonts-outside-'));
  const esc = mk();
  try {
    const target = path.join(outside, 'escaped.woff2');
    fs.writeFileSync(target, woff);
    fs.writeFileSync(path.join(esc.d, 'fonts', 'fonts.json'), JSON.stringify(esc.manifest(`../${path.basename(outside)}/escaped.woff2`)));
    const r = run([esc.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, /越出字体目录/);
    assert.doesNotMatch(JSON.parse(r.stdout).error.message, /sha256 不一致/, '越界文件不得被读取核对');
  } finally { fs.rmSync(esc.d, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }

  // (c) 绝对路径指向目录外同样越界
  const abs = mk();
  const absOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fonts-absout-'));
  try {
    const target = path.join(absOut, 'escaped.woff2');
    fs.writeFileSync(target, woff);
    fs.writeFileSync(path.join(abs.d, 'fonts', 'fonts.json'), JSON.stringify(abs.manifest(target)));
    const r = run([abs.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, /越出字体目录/);
  } finally { fs.rmSync(abs.d, { recursive: true, force: true }); fs.rmSync(absOut, { recursive: true, force: true }); }

  // (d) 软链逃逸：目录内的名字，真实目标在目录外
  const link = mk();
  const linkOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fonts-linkout-'));
  try {
    fs.writeFileSync(path.join(linkOut, 'real.woff2'), woff);
    fs.rmSync(path.join(link.d, 'fonts', 'bm-title-400.woff2'));
    fs.symlinkSync(path.join(linkOut, 'real.woff2'), path.join(link.d, 'fonts', 'bm-title-400.woff2'));
    const r = run([link.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, /越出字体目录/);
  } finally { fs.rmSync(link.d, { recursive: true, force: true }); fs.rmSync(linkOut, { recursive: true, force: true }); }

  // (e) 清单里与本次无关的条目越界同样要报（不因字族不在 film.json 里就放过）
  const extra = mk();
  try {
    const M = JSON.parse(fs.readFileSync(path.join(extra.d, 'fonts', 'fonts.json'), 'utf8'));
    M.fonts.push({ family: '别的字族', file: '../../etc/passwd', weight: '400', chars: '', sha256: 'x', source: { id: src.id, sha256: src.sha256 } });
    fs.writeFileSync(path.join(extra.d, 'fonts', 'fonts.json'), JSON.stringify(M));
    const r = run([extra.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(stale(extra.d), /别的字族.*越出字体目录/);
  } finally { fs.rmSync(extra.d, { recursive: true, force: true }); }
});

test('subset.mjs --check：许可全文必须是字体目录内的普通文件（软链逃逸、同名目录都判过期），清单里非字符串的 file 判过期而不是抛 TypeError', () => {
  const lock = loadLock(), src = lock.fonts.find(f => f.id === 'ma-shan-zheng');
  const lic = path.basename(src.licenseFile);
  const woff = Buffer.from('不是真的字体，只用来算哈希');
  const sha = crypto.createHash('sha256').update(woff).digest('hex');
  const mk = () => {
    const d = tmpFilm({ ...FILM, fonts: [FILM.fonts[0]], texts: [FILM.texts[0]] });
    fs.mkdirSync(path.join(d, 'fonts'));
    fs.writeFileSync(path.join(d, 'fonts', 'bm-title-400.woff2'), woff);
    fs.writeFileSync(path.join(d, 'fonts', lic), 'OFL 许可全文（测试用）\n');
    const manifest = file => ({ schemaVersion: 1, fonts: [{ family: 'BM Title', file, weight: '400', chars: '晨渡', sha256: sha, source: { id: src.id, sha256: src.sha256 } }] });
    fs.writeFileSync(path.join(d, 'fonts', 'fonts.json'), JSON.stringify(manifest('bm-title-400.woff2')));
    return { d, manifest };
  };
  const staleOf = d => checkExisting(path.join(d, 'fonts'), plan(lock, readFilm(d).fam));

  // 基线：许可与文件都在位时通过
  const base = mk();
  try {
    assert.equal(run([base.d, '--check']).status, 0, '许可全文在位时 --check 通过');
    assert.deepEqual(staleOf(base.d), []);
  } finally { fs.rmSync(base.d, { recursive: true, force: true }); }

  // (a) OFL-*.txt 是指向目录外的软链：existsSync 为真也不算数，必须判过期
  const link = mk();
  const linkOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fonts-liclink-'));
  try {
    fs.writeFileSync(path.join(linkOut, 'real-license.txt'), 'OFL 许可全文（目录外）\n');
    fs.rmSync(path.join(link.d, 'fonts', lic));
    fs.symlinkSync(path.join(linkOut, 'real-license.txt'), path.join(link.d, 'fonts', lic));
    assert.equal(fs.existsSync(path.join(link.d, 'fonts', lic)), true, '前置条件：软链目标存在，旧的 existsSync 校验会放过它');
    assert.ok(staleOf(link.d).some(s => s.includes(`缺许可全文 ${lic}`)), 'checkExisting() 须判许可全文过期');
    const r = run([link.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, new RegExp(`缺许可全文 ${lic}`));
  } finally { fs.rmSync(link.d, { recursive: true, force: true }); fs.rmSync(linkOut, { recursive: true, force: true }); }

  // (b) OFL-*.txt 是同名目录：存在但不是普通文件，同样判过期
  const asDir = mk();
  try {
    fs.rmSync(path.join(asDir.d, 'fonts', lic));
    fs.mkdirSync(path.join(asDir.d, 'fonts', lic));
    assert.ok(staleOf(asDir.d).some(s => s.includes(`缺许可全文 ${lic}`)), 'checkExisting() 须判许可全文过期');
    const r = run([asDir.d, '--check', '--json']);
    assert.equal(r.status, 4);
    assert.match(JSON.parse(r.stdout).error.message, new RegExp(`缺许可全文 ${lic}`));
  } finally { fs.rmSync(asDir.d, { recursive: true, force: true }); }

  // (c) 清单里 file 是非字符串真值（123）：判过期并退出 4，绝不因 path.resolve 抛未捕获的 TypeError 退 1
  const nonString = mk();
  try {
    fs.writeFileSync(path.join(nonString.d, 'fonts', 'fonts.json'), JSON.stringify(nonString.manifest(123)));
    const stale = staleOf(nonString.d);
    assert.ok(stale.some(s => s.includes('file 不是非空字符串')), `checkExisting() 须判过期，实际：${JSON.stringify(stale)}`);
    const r = run([nonString.d, '--check', '--json']);
    assert.equal(r.status, 4, `非字符串 file 必须退出 4（实际 ${r.status}，stderr：${r.stderr}）`);
    assert.equal(JSON.parse(r.stdout).error.code, 'contract.subset-stale');
    assert.doesNotMatch(r.stderr ?? '', /TypeError/, '不得抛未捕获的 TypeError');
  } finally { fs.rmSync(nonString.d, { recursive: true, force: true }); }
});

test('真正子集化：缺字立即失败；成功时子集覆盖全部文字、两次结果逐字节相同（需要 fontTools 与字体缓存）', async t => {
  const lock = loadLock(), dir = cacheDir(lock);
  const ready = cacheStatus(lock, dir, ['ma-shan-zheng', 'noto-sans-sc']).every(s => s.state === 'ok');
  let py;
  try { py = await findFontPython(); } catch { py = null; }
  if (!ready || !py) return t.skip(`跳过：${!ready ? `字体缓存 ${dir} 不全（先跑 node tools/fonts/fetch.mjs，或设 BEIMING_FONT_CACHE）` : ''}${!py ? '没有装了 fontTools 与 brotli 的 Python（beiming setup，或设 BEIMING_PYTHON）' : ''}`);
  const env = {};
  const d = tmpFilm(FILM);
  try {
    const r = run([d, '--json'], env);
    assert.equal(r.status, 0, r.stderr);
    const first = JSON.parse(r.stdout).outputs.map(o => o.sha256);
    const M = JSON.parse(fs.readFileSync(path.join(d, 'fonts', 'fonts.json'), 'utf8'));
    assert.equal(M.fonts.length, 2);
    assert.deepEqual(M.coverage.map(c => [c.text, c.covered === c.chars]), [['title', true], ['sub', true]], '覆盖率报告逐条文字');
    assert.deepEqual(JSON.parse(run([d, '--json'], env).stdout).outputs.map(o => o.sha256), first, '同样的输入，子集与清单逐字节相同');
    assert.deepEqual(missingChars(parseFontsManifest(M).fonts[0], '晨渡'), []);
    assert.ok(fs.existsSync(path.join(d, 'fonts', 'OFL-mashanzheng.txt')), '许可全文随子集复制');
    assert.equal(run([d, '--check'], env).status, 0);
    // 片名字体（马善政）没有的字：缺字立即失败、列出该字
    const film2 = { ...FILM, texts: [{ id: 'title', text: '晨𠀀', font: 'BM Title' }] };
    fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(film2));
    const r2 = run([d, '--json'], env);
    assert.equal(r2.status, 4);
    assert.match(JSON.parse(r2.stdout).error.message, /缺字.*𠀀/);
    assert.equal(JSON.parse(r2.stdout).error.code, 'contract.missing-glyphs');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('readFilm：声明了但没有字用到的字族不生成（空字体浏览器加载不了，页面会打不开）；写了 extra 的照样生成', async () => {
  const one = tmpFilm({ ...FILM, texts: FILM.texts.slice(0, 1) });
  const extra = tmpFilm({ ...FILM, texts: FILM.texts.slice(0, 1), fonts: [FILM.fonts[0], { ...FILM.fonts[1], extra: '0123' }] });
  try {
    const { fam, unused } = readFilm(one);
    assert.deepEqual([fam.map(f => f.family), unused], [['BM Title'], ['BM Text']]);
    assert.deepEqual(readFilm(extra).fam.map(f => f.family), ['BM Title', 'BM Text']);
  } finally { for (const d of [one, extra]) await fsRetryRm(d, { recursive: true, force: true }); }
});

test('plan：字族 slug 撞名时加短哈希避免覆写，现有 ASCII 字族文件名不变', () => {
  const lock = loadLock();
  // 正常不撞名的 ASCII 字族文件名保持原样
  const dAscii = tmpFilm(FILM);
  try {
    const items = plan(lock, readFilm(dAscii).fam);
    assert.deepEqual(items.map(it => it.file), ['bm-title-400.woff2', 'bm-text-400.woff2']);
  } finally { fs.rmSync(dAscii, { recursive: true, force: true }); }

  // 两个全中文字族同字重：不能都退化成 font-400.woff2
  const zhFilm = {
    schemaVersion: 2, id: 'zh-collide', title: '测试', route: 'a',
    fonts: [
      { family: '标题', source: 'ma-shan-zheng' },
      { family: '正文', source: 'noto-sans-sc', weight: 400 },
    ],
    texts: [
      { id: 't1', text: '晨', font: '标题' },
      { id: 't2', text: '北', font: '正文' },
    ],
  };
  const dZh = tmpFilm(zhFilm);
  const dZhRev = tmpFilm({ ...zhFilm, fonts: [...zhFilm.fonts].reverse() });
  try {
    const items = plan(lock, readFilm(dZh).fam);
    assert.notEqual(items[0].file, items[1].file, '撞名字族必须分配不同文件名');
    for (const it of items) assert.match(it.file, /^font-[0-9a-f]{8}-400\.woff2$/);
    // 顺序无关：调换声明顺序后各自文件名不变
    const rev = plan(lock, readFilm(dZhRev).fam);
    const byFamily = list => Object.fromEntries(list.map(it => [it.family, it.file]));
    assert.deepEqual(byFamily(rev), byFamily(items));
  } finally {
    fs.rmSync(dZh, { recursive: true, force: true });
    fs.rmSync(dZhRev, { recursive: true, force: true });
  }

  // ASCII 符号不同但 slug 相同的字族同样区分文件名
  const dSameSlug = tmpFilm({
    schemaVersion: 2, id: 'slug-collide', title: '测试', route: 'a',
    fonts: [
      { family: 'BM Title', source: 'ma-shan-zheng' },
      { family: 'BM-Title', source: 'noto-sans-sc', weight: 400 },
    ],
    texts: [
      { id: 't1', text: '晨', font: 'BM Title' },
      { id: 't2', text: '北', font: 'BM-Title' },
    ],
  });
  try {
    const items = plan(lock, readFilm(dSameSlug).fam);
    assert.notEqual(items[0].file, items[1].file);
    for (const it of items) assert.match(it.file, /^bm-title-[0-9a-f]{8}-400\.woff2$/);
  } finally { fs.rmSync(dSameSlug, { recursive: true, force: true }); }
});

function withMockSubsetEnv(fn) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-subset-mock-'));
  try {
    const woffA = fs.readFileSync(path.join(ROOT, 'films/chendu/fonts/bm-title-400.woff2'));
    const woffB = fs.readFileSync(path.join(ROOT, 'films/chendu/fonts/bm-text-500.woff2'));
    const shaOf = b => crypto.createHash('sha256').update(b).digest('hex');
    const cache = path.join(work, 'cache');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, 'MockA.woff2'), woffA);
    fs.writeFileSync(path.join(cache, 'MockB.woff2'), woffB);

    const mockLock = {
      schema: 'beiming.fonts-lock/1',
      cacheDir: '.cache/fonts',
      fonts: [
        {
          id: 'mock-a', family: 'Mock A', style: 'Regular', weight: 400, variable: false, version: '1.0',
          license: 'OFL-1.1', licenseFile: 'fonts/licenses/OFL-mashanzheng.txt',
          copyright: 'Copyright Test', reservedFontNames: [],
          file: 'MockA.woff2', bytes: woffA.length, sha256: shaOf(woffA),
          urls: ['https://example.invalid/MockA.woff2'],
        },
        {
          id: 'mock-b', family: 'Mock B', style: 'Regular', weight: 400, variable: false, version: '1.0',
          license: 'OFL-1.1', licenseFile: 'fonts/licenses/OFL-notosanssc.txt',
          copyright: 'Copyright Test', reservedFontNames: [],
          file: 'MockB.woff2', bytes: woffB.length, sha256: shaOf(woffB),
          urls: ['https://example.invalid/MockB.woff2'],
        },
      ],
    };

    // 临时测试桩：仅在子进程内替换 fonts.lock.json 读取，并提供离线 fontTools 桩包与可选 rename 故障注入
    const preload = path.join(work, 'preload.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const target = path.resolve(process.env.BM_TEST_LOCK_TARGET);',
      'const payload = process.env.BM_TEST_LOCK_JSON;',
      'const failRename = process.env.BM_TEST_FAIL_RENAME_TARGET;',
      'const orig = fs.readFileSync;',
      'fs.readFileSync = function readFileSyncPatched(p, ...rest) {',
      "  if (typeof p === 'string' && path.resolve(p) === target) {",
      '    return rest[0] ? payload : Buffer.from(payload, "utf8");',
      '  }',
      '  return orig.call(this, p, ...rest);',
      '};',
      'const origRename = fs.renameSync;',
      'fs.renameSync = function renameSyncPatched(src, dst) {',
      "  if (failRename && typeof dst === 'string' && path.resolve(dst) === path.resolve(failRename)) {",
      "    const e = new Error('EBUSY: injected manifest rename failure'); e.code = 'EBUSY'; throw e;",
      '  }',
      '  return origRename.call(this, src, dst);',
      '};',
    ].join('\n'));

    const pyPkg = path.join(work, 'pypkg');
    fs.mkdirSync(path.join(pyPkg, 'fontTools/subset'), { recursive: true });
    fs.mkdirSync(path.join(pyPkg, 'fontTools/varLib/instancer'), { recursive: true });
    fs.writeFileSync(path.join(pyPkg, 'brotli.py'), '# test stub\n');
    fs.writeFileSync(path.join(pyPkg, 'fontTools/__init__.py'), 'version = "0.0-test"\n');
    fs.writeFileSync(path.join(pyPkg, 'fontTools/varLib/__init__.py'), '');
    fs.writeFileSync(path.join(pyPkg, 'fontTools/varLib/instancer/__init__.py'), '');
    fs.writeFileSync(path.join(pyPkg, 'fontTools/subset/__init__.py'), '');
    fs.writeFileSync(path.join(pyPkg, 'fontTools/subset/__main__.py'), [
      'import os, shutil, sys',
      'src = sys.argv[1]',
      'txt = out = None',
      'for a in sys.argv[2:]:',
      '    if a.startswith("--text-file="): txt = a.split("=", 1)[1]',
      '    elif a.startswith("--output-file="): out = a.split("=", 1)[1]',
      'fail_char = os.environ.get("BM_TEST_FAIL_CHAR", "")',
      'if fail_char and txt and fail_char in open(txt, encoding="utf-8").read():',
      '    sys.stderr.write("mock subset failure\\n")',
      '    sys.exit(1)',
      'shutil.copyfile(src, out)',
    ].join('\n'));

    const runMock = (args, extraEnv = {}) => spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preload).href, SUBSET, ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PYTHONPATH: process.env.PYTHONPATH ? `${pyPkg}${path.delimiter}${process.env.PYTHONPATH}` : pyPkg,
          BM_TEST_LOCK_TARGET: path.join(ROOT, 'fonts/fonts.lock.json'),
          BM_TEST_LOCK_JSON: JSON.stringify(mockLock),
          ...extraEnv,
        },
      },
    );
    return fn({ cache, runMock });
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

test('subset.mjs：字族 slug 撞名端到端不互相覆写且 --check 通过', () => {
  withMockSubsetEnv(({ cache, runMock }) => {
    const dZh = tmpFilm({
      schemaVersion: 2, id: 'zh-e2e', title: '测试', route: 'a',
      fonts: [{ family: '标题', source: 'mock-a' }, { family: '正文', source: 'mock-b' }],
      texts: [{ id: 't1', text: '晨', font: '标题' }, { id: 't2', text: '北', font: '正文' }],
    });
    try {
      const r = runMock([dZh, '--cache', cache, '--json']);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      const M = JSON.parse(fs.readFileSync(path.join(dZh, 'fonts/fonts.json'), 'utf8'));
      assert.equal(M.fonts.length, 2);
      assert.notEqual(M.fonts[0].file, M.fonts[1].file);
      const chk = runMock([dZh, '--check', '--json']);
      assert.equal(chk.status, 0, chk.stderr || chk.stdout);
    } finally { fs.rmSync(dZh, { recursive: true, force: true }); }
  });
});

test('subset.mjs：循环中途失败原子回滚，不覆写已有目标文件也不留半成品', () => {
  withMockSubsetEnv(({ cache, runMock }) => {
    // 1. 已有目标目录：第 2 个字族失败时，第 1 个目标文件与旧清单均不得被改写
    const dAtom = tmpFilm({
      schemaVersion: 2, id: 'atom-e2e', title: '测试', route: 'a',
      fonts: [{ family: 'BM Title', source: 'mock-a' }, { family: 'BM Text', source: 'mock-b' }],
      texts: [{ id: 't1', text: '晨', font: 'BM Title' }, { id: 't2', text: '北', font: 'BM Text' }],
    });
    try {
      const outDir = path.join(dAtom, 'fonts');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'bm-title-400.woff2'), 'OLD-TITLE-SENTINEL');
      fs.writeFileSync(path.join(outDir, 'fonts.json'), '{"sentinel":true}\n');
      const r = runMock([dAtom, '--cache', cache, '--json'], { BM_TEST_FAIL_CHAR: '北' });
      assert.equal(r.status, 1, r.stdout);
      assert.equal(fs.readFileSync(path.join(outDir, 'bm-title-400.woff2'), 'utf8'), 'OLD-TITLE-SENTINEL', '第 2 个字族失败时不得覆写第 1 个目标文件');
      assert.equal(fs.readFileSync(path.join(outDir, 'fonts.json'), 'utf8'), '{"sentinel":true}\n', '失败时旧清单保持完整');
      assert.equal(fs.readdirSync(outDir).some(n => n.startsWith('.subset-')), false, '失败时清理临时目录');
    } finally { fs.rmSync(dAtom, { recursive: true, force: true }); }

    // 2. 首次生成中途失败：不留半成品 .woff2 也不留空 fonts/ 目录
    const dFresh = tmpFilm({
      schemaVersion: 2, id: 'fresh-fail', title: '测试', route: 'a',
      fonts: [{ family: 'BM Title', source: 'mock-a' }, { family: 'BM Text', source: 'mock-b' }],
      texts: [{ id: 't1', text: '晨', font: 'BM Title' }, { id: 't2', text: '北', font: 'BM Text' }],
    });
    try {
      const r = runMock([dFresh, '--cache', cache, '--json'], { BM_TEST_FAIL_CHAR: '北' });
      assert.equal(r.status, 1, r.stdout);
      assert.equal(fs.existsSync(path.join(dFresh, 'fonts/bm-title-400.woff2')), false, '中途失败不得留下半成品子集文件');
      assert.equal(fs.existsSync(path.join(dFresh, 'fonts')), false, '首次生成失败不得留下空 fonts 目录');
    } finally { fs.rmSync(dFresh, { recursive: true, force: true }); }
  });
});

test('subset.mjs：新子集带内容短哈希文件名；替换 fonts.json 失败时旧清单与旧子集完整可用，成功后再清理旧文件', () => {
  withMockSubsetEnv(({ cache, runMock }) => {
    const filmV1 = {
      schemaVersion: 2, id: 'atomic-swap', title: '测试', route: 'a',
      fonts: [{ family: 'BM Title', source: 'mock-a' }],
      texts: [{ id: 't1', text: '晨', font: 'BM Title' }],
    };
    const filmV2 = {
      schemaVersion: 2, id: 'atomic-swap', title: '测试', route: 'a',
      fonts: [{ family: 'BM Title', source: 'mock-b' }],
      texts: [{ id: 't1', text: '北', font: 'BM Title' }],
    };
    const d = tmpFilm(filmV1);
    try {
      const outDir = path.join(d, 'fonts');
      const manifestPath = path.join(outDir, 'fonts.json');

      // 1. 先构造一版旧命名（无内容哈希）的可用子集，再切换同名字族但注入 fonts.json 替换失败
      const rInit = runMock([d, '--cache', cache, '--json']);
      assert.equal(rInit.status, 0, rInit.stderr || rInit.stdout);
      const m1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const hashedFileV1 = m1.fonts[0].file;
      assert.match(hashedFileV1, /^bm-title-400\.[0-9a-f]{8}\.woff2$/, '新生成的子集应带 8 位内容哈希');
      const bytesV1 = fs.readFileSync(path.join(outDir, hashedFileV1));

      // 同时模拟历史旧命名 bm-title-400.woff2 的在用目录
      const legacyFile = 'bm-title-400.woff2';
      fs.renameSync(path.join(outDir, hashedFileV1), path.join(outDir, legacyFile));
      m1.fonts[0].file = legacyFile;
      fs.writeFileSync(manifestPath, JSON.stringify(m1, null, 2) + '\n');
      const legacyManifestRaw = fs.readFileSync(manifestPath, 'utf8');
      assert.equal(runMock([d, '--check', '--json']).status, 0, '旧命名子集升级前应通过 --check');

      fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(filmV2));
      const rFailLegacy = runMock([d, '--cache', cache, '--json'], { BM_TEST_FAIL_RENAME_TARGET: manifestPath });
      assert.equal(rFailLegacy.status, 1, 'fonts.json 替换失败时应返回非零退出码');
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), legacyManifestRaw, '替换失败时旧 fonts.json 不得被改动');
      assert.deepEqual(fs.readFileSync(path.join(outDir, legacyFile)), bytesV1, '替换失败时旧子集文件不得被新字节覆盖');
      assert.deepEqual(fs.readdirSync(outDir).filter(n => n.endsWith('.woff2')), [legacyFile], '失败后不得残留未引用的新子集文件');
      assert.equal(fs.readdirSync(outDir).some(n => n.startsWith('.subset-')), false, '失败后不得残留临时目录');
      fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(filmV1));
      assert.equal(runMock([d, '--check', '--json']).status, 0, '失败后上一版清单与子集必须仍能通过 --check');

      // 2. 放开故障并正常升级到 V2：生成带新内容哈希的新文件，并清理旧的 legacyFile
      fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(filmV2));
      const rOkV2 = runMock([d, '--cache', cache, '--json']);
      assert.equal(rOkV2.status, 0, rOkV2.stderr || rOkV2.stdout);
      const m2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const hashedFileV2 = m2.fonts[0].file;
      assert.match(hashedFileV2, /^bm-title-400\.[0-9a-f]{8}\.woff2$/);
      assert.notEqual(hashedFileV2, hashedFileV1);
      assert.equal(fs.existsSync(path.join(outDir, legacyFile)), false, '清单切换成功后应清理不再被引用的旧子集');
      assert.deepEqual(fs.readdirSync(outDir).filter(n => n.endsWith('.woff2')), [hashedFileV2]);
      assert.equal(runMock([d, '--check', '--json']).status, 0, '升级后 --check 应通过');

      // 3. 在已带内容哈希的 V2 基础上再切回 V1 且再次注入 fonts.json 替换失败：V2 必须完整保留
      const manifestV2Raw = fs.readFileSync(manifestPath, 'utf8');
      const bytesV2 = fs.readFileSync(path.join(outDir, hashedFileV2));
      fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(filmV1));
      const rFailV2 = runMock([d, '--cache', cache, '--json'], { BM_TEST_FAIL_RENAME_TARGET: manifestPath });
      assert.equal(rFailV2.status, 1);
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestV2Raw);
      assert.deepEqual(fs.readFileSync(path.join(outDir, hashedFileV2)), bytesV2);
      assert.deepEqual(fs.readdirSync(outDir).filter(n => n.endsWith('.woff2')), [hashedFileV2]);
      fs.writeFileSync(path.join(d, 'film.json'), JSON.stringify(filmV2));
      assert.equal(runMock([d, '--check', '--json']).status, 0, 'V2 失败后旧清单与旧子集仍完整可用');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

test('fetch.mjs：缓存缺失时回退备用镜像并校验 SHA-256；哈希篡改、截断与全源失败均 fail-closed 且不留半成品', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-fetch-mock-'));
  try {
    const validBytes = Buffer.from('mock-valid-font-payload-bytes-0123456789');
    const validSha = crypto.createHash('sha256').update(validBytes).digest('hex');
    const primaryUrl = 'https://primary.invalid/MockFetch.otf';
    const fallbackUrl = 'https://fallback.invalid/MockFetch.otf';
    const mockLock = {
      schema: 'beiming.fonts-lock/1',
      cacheDir: '.cache/fonts',
      fonts: [{
        id: 'mock-fetch', family: 'Mock Fetch', style: 'Regular', weight: 400, variable: false, version: '1.0',
        license: 'OFL-1.1', licenseFile: 'fonts/licenses/OFL-noto-cjk.txt',
        copyright: 'Copyright Test', reservedFontNames: [],
        file: 'MockFetch.otf', bytes: validBytes.length, sha256: validSha,
        urls: [primaryUrl, fallbackUrl],
      }],
    };
    const preload = path.join(work, 'fetch-preload.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const target = path.resolve(process.env.BM_TEST_LOCK_TARGET);',
      'const payload = process.env.BM_TEST_LOCK_JSON;',
      'const callsFile = process.env.BM_TEST_FETCH_CALLS;',
      'const modes = JSON.parse(process.env.BM_TEST_FETCH_MODES);',
      'const valid = Buffer.from(process.env.BM_TEST_VALID_B64, "base64");',
      'const origRead = fs.readFileSync;',
      'fs.readFileSync = function readFileSyncPatched(p, ...rest) {',
      '  if (typeof p === "string" && path.resolve(p) === target) return rest[0] ? payload : Buffer.from(payload, "utf8");',
      '  return origRead.call(this, p, ...rest);',
      '};',
      'globalThis.fetch = async (url) => {',
      '  fs.appendFileSync(callsFile, `${url}\\n`);',
      '  const mode = modes[String(url)] || "socket";',
      '  if (mode === "socket") {',
      '    const err = new TypeError("fetch failed");',
      '    err.cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });',
      '    throw err;',
      '  }',
      '  if (mode === "tampered") { const b = Buffer.from(valid); b[0] ^= 0xff; return new Response(b, { status: 200 }); }',
      '  if (mode === "truncated") return new Response(valid.subarray(0, valid.length - 5), { status: 200 });',
      '  return new Response(valid, { status: 200 });',
      '};',
    ].join('\n'));

    const runCase = (name, modes, seed = null) => {
      const cache = path.join(work, `cache-${name}`);
      const callsFile = path.join(work, `calls-${name}.log`);
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(callsFile, '');
      if (seed !== null) fs.writeFileSync(path.join(cache, 'MockFetch.otf'), seed);
      const r = spawnSync(
        process.execPath,
        ['--import', pathToFileURL(preload).href, path.join(ROOT, 'tools/fonts/fetch.mjs'), '--only', 'mock-fetch', '--cache', cache, '--json'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            BM_TEST_LOCK_TARGET: path.join(ROOT, 'fonts/fonts.lock.json'),
            BM_TEST_LOCK_JSON: JSON.stringify(mockLock),
            BM_TEST_FETCH_CALLS: callsFile,
            BM_TEST_FETCH_MODES: JSON.stringify(modes),
            BM_TEST_VALID_B64: validBytes.toString('base64'),
          },
        },
      );
      const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean);
      const outFile = path.join(cache, 'MockFetch.otf');
      const parts = fs.readdirSync(cache).filter(n => n.includes('.part-'));
      return { r, calls, outFile, parts };
    };

    // 1) 缓存缺失 + 主源 UND_ERR_SOCKET → 按顺序回退备用镜像一次成功，无盲目重试
    const c1 = runCase('fallback', { [primaryUrl]: 'socket', [fallbackUrl]: 'valid' });
    assert.equal(c1.r.status, 0, c1.r.stdout + c1.r.stderr);
    assert.deepEqual(c1.calls, [primaryUrl, fallbackUrl]);
    assert.deepEqual(fs.readFileSync(c1.outFile), validBytes);
    assert.deepEqual(c1.parts, []);

    // 2) 暖缓存命中：零网络请求
    const c2 = runCase('warm', { [primaryUrl]: 'socket', [fallbackUrl]: 'socket' }, validBytes);
    assert.equal(c2.r.status, 0, c2.r.stdout + c2.r.stderr);
    assert.deepEqual(c2.calls, []);

    // 3) 哈希篡改（同字节长度）：fail-closed 退出 4，不落盘、不留 .part
    const c3 = runCase('tampered', { [primaryUrl]: 'tampered', [fallbackUrl]: 'tampered' });
    assert.equal(c3.r.status, 4, c3.r.stdout + c3.r.stderr);
    assert.equal(JSON.parse(c3.r.stdout).error.code, 'contract.font-sha256');
    assert.equal(fs.existsSync(c3.outFile), false);
    assert.deepEqual(c3.parts, []);

    // 4) 内容截断（字节数不足）：fail-closed 退出 4，不落盘、不留 .part
    const c4 = runCase('truncated', { [primaryUrl]: 'truncated', [fallbackUrl]: 'truncated' });
    assert.equal(c4.r.status, 4, c4.r.stdout + c4.r.stderr);
    assert.equal(JSON.parse(c4.r.stdout).error.code, 'contract.font-sha256');
    assert.equal(fs.existsSync(c4.outFile), false);
    assert.deepEqual(c4.parts, []);

    // 5) 缓存损坏时删掉并重拉，备用镜像校验通过后落盘
    const c5 = runCase('corrupt-cache', { [primaryUrl]: 'socket', [fallbackUrl]: 'valid' }, Buffer.from('corrupt'));
    assert.equal(c5.r.status, 0, c5.r.stdout + c5.r.stderr);
    assert.deepEqual(c5.calls, [primaryUrl, fallbackUrl]);
    assert.deepEqual(fs.readFileSync(c5.outFile), validBytes);

    // 6) 全部镜像网络断开：退出 3，不落盘、不留 .part
    const c6 = runCase('all-socket', { [primaryUrl]: 'socket', [fallbackUrl]: 'socket' });
    assert.equal(c6.r.status, 3, c6.r.stdout + c6.r.stderr);
    assert.equal(JSON.parse(c6.r.stdout).error.code, 'env.font-download');
    assert.equal(fs.existsSync(c6.outFile), false);
    assert.deepEqual(c6.parts, []);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
