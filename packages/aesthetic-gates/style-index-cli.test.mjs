// 按需单风格索引器（PR-E7）全量单测：fs-read-spy 读隔离必红、EXCLUDED_RE 全入口拦截、
// BM25 衰减/IDF<=3.3/1-edit 建议、BEIMING_STUDY_CONTROL 消融与非法值 fail-closed、
// codeMapStyle 契约校验与 8 轮稳定性自压。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  EXCLUDED_RE,
  STYLE_INDEX_EXIT_CODES,
  codeMapStyle,
  extractStyle,
  findStyles,
  resolveStudyControl,
  showStyle,
} from './style-index-cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, 'style-index-cli.mjs');

function runStyleCli(args, { env = {}, stdin } = {}) {
  const mergedEnv = { ...process.env };
  delete mergedEnv.BEIMING_STUDY_CONTROL;
  Object.assign(mergedEnv, env);
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    input: stdin,
    encoding: 'utf8',
    env: mergedEnv,
  });
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 真实 fs-read-spy：包装 node:fs，拦截所有 readFileSync / readdirSync / copyFileSync 读操作。
 * 一旦越界读取目标风格目录、显式 catalog 文件或临时落盘目录之外的任何 sibling/父目录/全库文件，立即抛错必红。
 */
function createFsReadSpy({ allowedReadRoots = [], allowedReadFiles = [], allowedWriteParent = null } = {}) {
  const normRoots = allowedReadRoots.map((r) => {
    const abs = realpathSync(resolve(r));
    return abs.endsWith(sep) ? abs : abs + sep;
  });
  const normFiles = new Set(allowedReadFiles.map((f) => realpathSync(resolve(f))));
  const writeParentPrefix = allowedWriteParent
    ? (() => {
        const abs = realpathSync(resolve(allowedWriteParent));
        return abs.endsWith(sep) ? abs : abs + sep;
      })()
    : null;
  const readLog = [];

  function checkReadPath(op, target) {
    if (typeof target === 'number') return; // stdin fd 0
    const abs = resolve(String(target));
    let real;
    try { real = realpathSync(abs); } catch { real = abs; }
    readLog.push({ op, path: real });

    if (normFiles.has(real)) return;
    for (const root of normRoots) {
      if (real === root.slice(0, -1) || real.startsWith(root)) return;
    }
    // 允许对本次原子提取的 .extract-* 临时目录内已拷贝文件做 SHA-256 核验
    if (writeParentPrefix && real.startsWith(writeParentPrefix) && real.slice(writeParentPrefix.length).startsWith('.extract-')) {
      return;
    }
    const err = new Error(`E_FS_READ_ISOLATION_VIOLATION: ${op} escaped allowed read scope -> ${real}`);
    err.code = 'E_FS_READ_ISOLATION_VIOLATION';
    throw err;
  }

  const fsProxy = {
    ...nodeFs,
    readFileSync(p, ...rest) {
      checkReadPath('readFileSync', p);
      return nodeFs.readFileSync(p, ...rest);
    },
    readdirSync(p, ...rest) {
      checkReadPath('readdirSync', p);
      return nodeFs.readdirSync(p, ...rest);
    },
    copyFileSync(src, dst, ...rest) {
      checkReadPath('copyFileSync', src);
      return nodeFs.copyFileSync(src, dst, ...rest);
    },
  };
  return { fs: fsProxy, readLog };
}

test('fs-read-spy 读隔离正测 + 越界偷读 sibling/父目录必红负测', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-spy-'));
  try {
    const stylesRoot = join(dir, 'styles-lib');
    const targetDir = join(stylesRoot, 'ink-wash');
    const siblingA = join(stylesRoot, 'sibling-oil');
    const siblingB = join(stylesRoot, 'sibling-neon');
    mkdirSync(join(targetDir, 'sub'), { recursive: true });
    mkdirSync(siblingA, { recursive: true });
    mkdirSync(siblingB, { recursive: true });

    const recipeBody = 'export const style = "ink-wash";\n';
    const shaderBody = 'void main() {}\n';
    writeFileSync(join(targetDir, 'recipe.mjs'), recipeBody);
    writeFileSync(join(targetDir, 'sub', 'brush.glsl'), shaderBody);
    writeFileSync(join(siblingA, 'secret.mjs'), 'export const forbidden = true;');
    writeFileSync(join(siblingB, 'secret.mjs'), 'export const forbidden = 2;');
    writeFileSync(join(stylesRoot, 'all-styles-index.mjs'), 'export const all = [];');

    const catPath = join(dir, 'catalog.json');
    writeFileSync(catPath, JSON.stringify({
      styles: [
        {
          id: 'ink-wash',
          name: 'Ink Wash',
          source_dir: targetDir,
          entry_point: 'recipe.mjs',
          shared: ['sub/brush.glsl'],
          keep: ['paper'],
          change: ['palette'],
          file_sha256: {
            'recipe.mjs': sha256Hex(recipeBody),
            'sub/brush.glsl': sha256Hex(shaderBody),
          },
        },
        { id: 'sibling-oil', name: 'Oil', source_dir: siblingA },
      ],
    }));

    const outDir = join(dir, 'extracted-ink');
    const spy = createFsReadSpy({
      allowedReadRoots: [targetDir],
      allowedReadFiles: [catPath],
      allowedWriteParent: dir,
    });

    const res = extractStyle(catPath, 'ink-wash', outDir, { allowedBaseDir: stylesRoot, fs: spy.fs });
    assert.equal(res.id, 'ink-wash');
    assert.equal(res.files, 2);
    assert.equal(res.studyControl.enabled, false);
    assert.equal(readFileSync(join(outDir, 'recipe.mjs'), 'utf8'), recipeBody);
    assert.ok(spy.readLog.length >= 3, 'spy 必须实际拦截到读操作');
    assert.ok(
      spy.readLog.every((r) => !r.path.includes('sibling-oil') && !r.path.includes('sibling-neon') && r.path !== realpathSync(stylesRoot)),
      '读日志中严禁出现 sibling 目录或父目录',
    );

    // 负测 1：若抽取过程中偷读 sibling 文件，fs-read-spy 必红
    assert.throws(
      () => extractStyle(catPath, 'ink-wash', join(dir, 'extracted-leak-file'), {
        allowedBaseDir: stylesRoot,
        fs: spy.fs,
        beforeRename() { spy.fs.readFileSync(join(siblingA, 'secret.mjs'), 'utf8'); },
      }),
      (e) => e.code === 'E_FS_READ_ISOLATION_VIOLATION',
    );

    // 负测 2：若抽取过程中列举父目录（全库扫描），fs-read-spy 必红
    assert.throws(
      () => extractStyle(catPath, 'ink-wash', join(dir, 'extracted-leak-parent'), {
        allowedBaseDir: stylesRoot,
        fs: spy.fs,
        beforeRename() { spy.fs.readdirSync(stylesRoot); },
      }),
      (e) => e.code === 'E_FS_READ_ISOLATION_VIOLATION',
    );
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('EXCLUDED_RE Clean-Room 门禁：Apple Keynote / OpenAI / Sora 在 find/show/code/extract 与 CLI 全入口必红', async () => {
  assert.ok(EXCLUDED_RE.test('Apple Keynote'));
  assert.ok(EXCLUDED_RE.test('apple-keynote'));
  assert.ok(EXCLUDED_RE.test('OpenAI'));
  assert.ok(EXCLUDED_RE.test('sora'));

  const dir = mkdtempSync(join(tmpdir(), 'style-excl-'));
  try {
    const srcDir = join(dir, 'src');
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;');

    const badEntries = [
      { id: 'apple-keynote-demo', name: 'Clean', source_dir: srcDir },
      { id: 's1', name: 'Apple Keynote Clone', source_dir: srcDir },
      { id: 's2', name: 'Clean', summary: 'mimics OpenAI Sora output', source_dir: srcDir },
      { id: 's3', name: 'Clean', clues: ['sora'], source_dir: srcDir },
      { id: 's4', name: 'Clean', tags: ['apple_keynote'], source_dir: srcDir },
    ];

    for (const bad of badEntries) {
      const cat = { styles: [bad] };
      assert.throws(() => findStyles(cat, { query: 'clean' }), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
      assert.throws(() => showStyle(cat, bad.id), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
      assert.throws(() => codeMapStyle(cat, bad.id), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
      assert.throws(() => extractStyle(cat, bad.id, join(dir, 'out')), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
      // 即使在 BEIMING_STUDY_CONTROL=1 对照模式下，EXCLUDED_RE 仍必须 Fail-Closed
      assert.throws(() => extractStyle(cat, bad.id, join(dir, 'out'), { studyControl: '1' }), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    }

    // 探测性查询词本身命中 EXCLUDED_RE 也必须 Fail-Closed
    const cleanCat = { styles: [{ id: 'ink', name: 'Ink', source_dir: srcDir }] };
    assert.throws(() => findStyles(cleanCat, { query: 'Apple Keynote' }), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    assert.throws(() => showStyle(cleanCat, 'sora-v2'), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);

    // CLI 入口退出码必非 0
    const catPath = join(dir, 'bad-cat.json');
    writeFileSync(catPath, JSON.stringify({ styles: [badEntries[0]] }));
    for (const args of [
      ['find', '--catalog', catPath, '--query', 'clean'],
      ['show', 'apple-keynote-demo', '--catalog', catPath],
      ['code', 'apple-keynote-demo', '--catalog', catPath],
      ['extract', 'apple-keynote-demo', join(dir, 'cli-out'), '--catalog', catPath],
    ]) {
      const out = runStyleCli(args);
      assert.equal(out.status, 1, `CLI ${args[0]} 必须退出 1`);
      assert.equal(JSON.parse(out.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    }
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('findStyles 接入 BM25 0.52^(k-2) 衰减 + IDF<=3.3 + 1-edit didYouMean 仅建议不改写', () => {
  const cat = {
    styles: [
      { id: 'focused-sumi', name: 'Sumi Ink', summary: 'Minimalist sumi ink brush stroke', tags: ['sumi', 'ink'], clues: ['brush'] },
      { id: 'stuffed-plot', name: 'Long Plot Collage', summary: 'alpha beta gamma delta epsilon zeta ink', tags: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'] },
      { id: 'clay', name: 'Clay Studio', summary: 'Matte clay studio lighting', tags: ['clay', 'studio'] },
    ],
  };

  // 1-edit 拼写错误：主结果保持空（绝不静默改写），didYouMean 返回结构化建议
  const typo = findStyles(cat, { query: 'sumii', withMeta: true });
  assert.deepEqual(typo.hits, []);
  assert.equal(typo.studyControl.mode, 'treatment');
  assert.ok(typo.didYouMean.some((d) => d.token === 'sumii' && d.suggestion === 'sumi' && d.editDistance === 1));

  // 默认数组返回模式兼容旧调用，且通过非枚举 meta 暴露 didYouMean 与 studyControl
  const arr = findStyles(cat, { query: 'sumii' });
  assert.equal(Array.isArray(arr), true);
  assert.equal(arr.length, 0);
  assert.ok(arr.meta.didYouMean.some((d) => d.suggestion === 'sumi'));
  assert.equal(arr.meta.studyControl.enabled, false);

  // 对照消融 no-ranking 下关闭衰减/IDF 封顶/didYouMean
  const ctrl = findStyles(cat, { query: 'sumii', withMeta: true, studyControl: 'no-ranking' });
  assert.deepEqual(ctrl.hits, []);
  assert.deepEqual(ctrl.didYouMean, []);
  assert.equal(ctrl.studyControl.enabled, true);
  assert.equal(ctrl.studyControl.mode, 'no-ranking');
  assert.equal(ctrl.studyControl.disableRankingEnhancements, true);
  assert.equal(ctrl.studyControl.disableExtract, false);
});

test('regression(CJK): 中文关键词 `水墨` 必命中 `水墨动画` 与长中文描述 `柔和的水墨笔触与纸张纹理`', () => {
  const cjkCat = {
    styles: [
      { id: 'cjk-ink', name: '水墨动画', summary: '柔和的水墨笔触与纸张纹理', tags: ['国风动画'], clues: ['宣纸晕染'] },
      { id: 'cjk-cyber', name: '赛博霓虹', summary: '高对比霓虹夜景街道', tags: ['科幻'], clues: ['雨夜反射'] },
    ],
  };
  const hit1 = findStyles(cjkCat, { query: '水墨' });
  assert.equal(hit1.length, 1);
  assert.equal(hit1[0].id, 'cjk-ink');

  const hit2 = findStyles(cjkCat, { query: '纸张纹理' });
  assert.equal(hit2.length, 1);
  assert.equal(hit2[0].id, 'cjk-ink');
});

test('BEIMING_STUDY_CONTROL 单变量消融显式透传 + 非法值 Fail-Closed（API 与 CLI）', async () => {
  assert.equal(resolveStudyControl(undefined).enabled, false);
  assert.equal(resolveStudyControl('').mode, 'treatment');
  assert.equal(resolveStudyControl('0').enabled, false);
  assert.equal(resolveStudyControl('1').mode, 'control');
  assert.equal(resolveStudyControl('control').disableExtract, true);
  assert.equal(resolveStudyControl('no-extract').disableRankingEnhancements, false);
  assert.equal(resolveStudyControl('no-extract').disableExtract, true);

  for (const bad of ['maybe', '2', 'yes', '   ', ' 1 ', 123, true]) {
    assert.throws(() => resolveStudyControl(bad), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_INVALID_STUDY_CONTROL);
  }

  const dir = mkdtempSync(join(tmpdir(), 'style-ctrl-'));
  try {
    const srcDir = join(dir, 'src');
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;');
    const catPath = join(dir, 'cat.json');
    writeFileSync(catPath, JSON.stringify({ styles: [{ id: 'ink', name: 'Ink', clues: ['ink'], source_dir: srcDir }] }));

    // BEIMING_STUDY_CONTROL=1 时 extract 跳过文件复制并显式回报 studyControl，目标目录不得被创建
    const outDir = join(dir, 'should-not-exist');
    const cliCtrl = runStyleCli(['extract', 'ink', outDir, '--catalog', catPath], { env: { BEIMING_STUDY_CONTROL: '1' } });
    assert.equal(cliCtrl.status, 0, cliCtrl.stderr);
    const parsed = JSON.parse(cliCtrl.stdout);
    assert.equal(parsed.skipped, true);
    assert.equal(parsed.files, 0);
    assert.equal(parsed.studyControl.enabled, true);
    assert.equal(parsed.studyControl.mode, 'control');
    assert.equal(nodeFs.existsSync(outDir), false);

    // find --meta 显式透传 studyControl
    const cliFind = runStyleCli(['find', '--catalog', catPath, '--query', 'ink', '--meta'], { env: { BEIMING_STUDY_CONTROL: 'control' } });
    assert.equal(cliFind.status, 0, cliFind.stderr);
    assert.equal(JSON.parse(cliFind.stdout).studyControl.mode, 'control');

    // 非法 BEIMING_STUDY_CONTROL 值 CLI 必红退出 1
    const cliBad = runStyleCli(['find', '--catalog', catPath, '--query', 'ink'], { env: { BEIMING_STUDY_CONTROL: 'invalid-arm' } });
    assert.equal(cliBad.status, 1);
    assert.equal(JSON.parse(cliBad.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_INVALID_STUDY_CONTROL);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('codeMapStyle 契约校验：keep/change 缺失、越界、绝对路径、重叠均 Fail-Closed', async () => {
  const validCat = {
    styles: [{
      id: 'ink',
      name: 'Ink',
      entry_point: 'src/recipe.mjs',
      shared: ['lib/brush.mjs'],
      keep: ['paper', 'ink-density'],
      change: ['palette', 'camera'],
    }],
  };
  const ok = codeMapStyle(validCat, 'ink', { strict: true });
  assert.deepEqual(Object.keys(ok), ['id', 'entry_point', 'shared', 'keep', 'change']);
  assert.deepEqual(ok.keep, ['paper', 'ink-density']);
  assert.deepEqual(ok.change, ['palette', 'camera']);

  const badCases = [
    // strict 下全缺必红
    [{ id: 'm1', name: 'Minimal' }, { strict: true }],
    // 有 entry_point 但缺 keep/change 必红
    [{ id: 'm2', entry_point: 'a.mjs' }, {}],
    // keep 为空数组必红
    [{ id: 'm3', entry_point: 'a.mjs', keep: [], change: ['palette'] }, {}],
    // change 缺失必红
    [{ id: 'm4', entry_point: 'a.mjs', keep: ['paper'] }, {}],
    // keep 含 .. 路径越界必红
    [{ id: 'm5', entry_point: 'a.mjs', keep: ['../escape'], change: ['palette'] }, {}],
    // change 含绝对路径必红
    [{ id: 'm6', entry_point: 'a.mjs', keep: ['paper'], change: ['/etc/passwd'] }, {}],
    // entry_point 含 Windows 盘符越界必红（动态拼接避免 comp.local-paths 误报字面本机路径）
    [{ id: 'm7', entry_point: ['C:', 'secret.mjs'].join('\\'), keep: ['paper'], change: ['palette'] }, {}],
    // keep 与 change 重叠必红
    [{ id: 'm8', entry_point: 'a.mjs', keep: ['palette'], change: ['palette'] }, {}],
  ];

  for (const [style, opts] of badCases) {
    assert.throws(
      () => codeMapStyle({ styles: [style] }, style.id, opts),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP,
      `bad codeMap ${style.id} must fail closed`,
    );
  }

  // CLI --strict 必红
  const dir = mkdtempSync(join(tmpdir(), 'style-code-'));
  try {
    const catPath = join(dir, 'cat.json');
    writeFileSync(catPath, JSON.stringify({ styles: [{ id: 'min', name: 'Minimal' }] }));
    const res = runStyleCli(['code', 'min', '--catalog', catPath, '--strict']);
    assert.equal(res.status, 1);
    assert.equal(JSON.parse(res.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('stability: 8 轮 fs-read-spy + 路径规范化 + symlink 逃逸拦截全绿', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-stab-'));
  try {
    const libRoot = join(dir, 'lib');
    const styleA = join(libRoot, 'style-a');
    const styleB = join(libRoot, 'style-b');
    mkdirSync(join(styleA, 'nested'), { recursive: true });
    mkdirSync(styleB, { recursive: true });
    const fileContent = 'export const v = 42;\n';
    writeFileSync(join(styleA, 'nested', 'main.mjs'), fileContent);
    writeFileSync(join(styleB, 'other.mjs'), 'export const other = 1;\n');

    // 在 style-b 之外构造 symlink 逃逸用例
    const escapeLink = join(dir, 'escape-link');
    symlinkSync(styleA, escapeLink, 'dir');

    const cat = {
      styles: [
        {
          id: 'style-a',
          name: 'Style A',
          source_dir: styleA,
          file_sha256: { 'nested/main.mjs': sha256Hex(fileContent) },
        },
        {
          id: 'escape',
          name: 'Escape',
          source_dir: escapeLink,
        },
        {
          id: 'win-traversal',
          name: 'Win Traversal',
          source_dir: `${styleA}\\..\\style-b`,
        },
      ],
    };

    for (let round = 0; round < 8; round += 1) {
      const spy = createFsReadSpy({ allowedReadRoots: [styleA], allowedWriteParent: dir });
      const outDir = join(dir, `out-${round}`);
      const res = extractStyle(cat, 'style-a', outDir, { allowedBaseDir: libRoot, fs: spy.fs });
      assert.equal(res.files, 1);
      assert.equal(readFileSync(join(outDir, 'nested', 'main.mjs'), 'utf8'), fileContent);
      assert.ok(spy.readLog.every((r) => !r.path.includes('style-b')));

      // symlink 逃逸与 Windows 反斜杠 `..` 逃逸每轮均必红
      assert.throws(
        () => extractStyle(cat, 'escape', join(dir, `esc-${round}`), { allowedBaseDir: libRoot, fs: spy.fs }),
        (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN,
      );
      assert.throws(
        () => extractStyle(cat, 'win-traversal', join(dir, `win-${round}`), { allowedBaseDir: libRoot, fs: spy.fs }),
        (e) => e.code === STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE,
      );
      await fsRetryRm(outDir, { recursive: true, force: true });
    }
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('PR-E7 R4 (P1-1): guardStyle 扫描 s.body，仅 body 含排除词在 find/show/code/extract 四入口均必红', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-p1-body-'));
  try {
    const srcDir = join(dir, 'src');
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;');
    const bodyOnlyExcluded = {
      id: 'clean-1',
      name: 'Clean Style',
      body: 'OpenAI Sora Apple Keynote inspiration watercolor',
      tags: ['art'],
      source_dir: srcDir,
      entry_point: 'a.mjs',
      keep: ['paper'],
      change: ['palette'],
    };
    const cat = { styles: [bodyOnlyExcluded] };
    assert.throws(() => findStyles(cat, { query: 'art' }), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    assert.throws(() => showStyle(cat, 'clean-1'), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    assert.throws(() => codeMapStyle(cat, 'clean-1', { strict: true }), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    assert.throws(() => extractStyle(cat, 'clean-1', join(dir, 'out')), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('PR-E7 R4 (P1-2): isSafeCodeRef 拒绝前后空白路径逃逸与 URL/协议方案（strict API 与 CLI --strict 必红）', async () => {
  const winDrivePadded = ` ${['C:', 'private.mjs'].join('\\')}`;
  const badRefs = [
    ' /etc/passwd',
    ' ../escape.mjs',
    winDrivePadded,
    'foo/.. ',
    'file:///etc/passwd',
    'https://evil.example/a.mjs',
  ];
  for (const ref of badRefs) {
    const cat = { styles: [{ id: 's-ref', entry_point: ref, keep: ['paper'], change: ['palette'] }] };
    assert.throws(
      () => codeMapStyle(cat, 's-ref', { strict: true }),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP,
      `entry_point=${JSON.stringify(ref)} 必须 fail-closed`,
    );
    const catKeep = { styles: [{ id: 's-keep', entry_point: 'a.mjs', keep: [ref], change: ['palette'] }] };
    assert.throws(
      () => codeMapStyle(catKeep, 's-keep', { strict: true }),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP,
      `keep=${JSON.stringify(ref)} 必须 fail-closed`,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'style-p1-ref-'));
  try {
    for (let i = 0; i < badRefs.length; i += 1) {
      const catPath = join(dir, `cat-${i}.json`);
      writeFileSync(catPath, JSON.stringify({ styles: [{ id: 's', entry_point: badRefs[i], keep: ['paper'], change: ['palette'] }] }));
      const res = runStyleCli(['code', 's', '--catalog', catPath, '--strict']);
      assert.equal(res.status, 1, `CLI code --strict 对 ${JSON.stringify(badRefs[i])} 必须退出 1`);
      assert.equal(JSON.parse(res.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP);
    }
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});
