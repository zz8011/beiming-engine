// 首页的英文默认版（README.md）与简体中文版（README.zh-CN.md）不能各说各的，且须兼容 GitHub 与 npmjs.com：
//   1. README.md 为英文默认并给出指向 README.zh-CN.md 的 GitHub 绝对链接，README.zh-CN.md 给出指向 README.md 的 GitHub 绝对链接，旧 README.en.md 已删除；
//   2. 代码块里的命令逐行相同（注释可以各用各的语言）；
//   3. 链接与图片指向同一组目标，且中英文 README 不含在 npmjs.com 404/破图的相对链接或相对图片路径；
//   4. 正文里出现的数字相同（131 部、96 条这类数量最容易只改一边）；
//   5. README.md、README.zh-CN.md 与 package.json 不含公司实体街道地址（保留 WonderX / 万有戏品牌、官网与联系邮箱）。
// 改了其中一版，另一版照着改；本测试报出的就是两边不一致或门禁违规的那几项。
//   node --test tests/governance/readme-bilingual.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { parse as parseYaml } from '../../core/foundation/yaml.mjs';
import { ZH_MIRROR_URL, validatePackManifest, validatePublishWorkspaceRoot } from '../../tools/ci/release-readme-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GATE_CLI = path.join(ROOT, 'tools/ci/release-readme-gate.mjs');
const findNpmCliJs = () => [process.env.npm_execpath, ...[path.dirname(process.execPath), path.dirname(fs.realpathSync(process.execPath))].flatMap(d => [
  path.join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(d, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
])].find(p => typeof p === 'string' && path.isAbsolute(p) && /(?:^|[\\/])npm-cli\.js$/i.test(p) && fs.existsSync(p));

const read = name => fs.readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const exists = name => fs.existsSync(new URL(`../../${name}`, import.meta.url));

const en = read('README.md');
const zh = read('README.zh-CN.md');
const pkgText = read('package.json');

const FENCE = /^```(\w*)\n([\s\S]*?)^```$/gm;
const EN_SWITCHER = 'English · [简体中文](https://github.com/zz8011/beiming-engine/blob/main/README.zh-CN.md)';
const ZH_SWITCHER = '[English](https://github.com/zz8011/beiming-engine/blob/main/README.md) · 简体中文';

// sh 块去掉 # 注释，js 块去掉 // 注释；其余语言的块（仓库地图）是说明文字，不比。
function commands(md) {
  const out = [];
  for (const [, lang, body] of md.matchAll(FENCE)) {
    const comment = lang === 'sh' ? /\s+#.*$/ : lang === 'js' ? /\s+\/\/.*$/ : null;
    if (!comment) continue;
    for (const line of body.split('\n')) {
      const code = line.replace(comment, '').trimEnd();
      if (code) out.push(code);
    }
  }
  return out;
}

// 两版互相指向对方的那个链接不算。
const SWITCHER_URLS = new Set([
  'https://github.com/zz8011/beiming-engine/blob/main/README.md',
  'https://github.com/zz8011/beiming-engine/blob/main/README.zh-CN.md',
]);
function targets(md) {
  const found = [...md.matchAll(/\]\(([^)\s]+)\)/g), ...md.matchAll(/(?:href|src|srcset)="([^"]+)"/g)].map(m => m[1]);
  return [...new Set(found)].filter(t => !SWITCHER_URLS.has(t)).sort();
}

// 2D、3D 是词不是数量，英文版会多写几处；紧跟汉字的数字是英文版里引用的中文原名（「86 式」），译名里已有一份。都先去掉再比。
const numbers = md => (md.replace(FENCE, '').replace(/\b\dD\b/g, '').match(/\d+(?:\.\d+)?/g) ?? []).sort();
const numbersEn = md => numbers(md.replace(/\d+\s*(?=[\u4e00-\u9fff])/g, ''));

const onlyIn = (a, b) => { const rest = [...b]; return a.filter(x => { const i = rest.indexOf(x); if (i < 0) return true; rest.splice(i, 1); return false; }); };
const diff = (a, b) => ({ 只在中文版: onlyIn(a, b), 只在英文版: onlyIn(b, a) });

const ZH_STRUCTURED_ADDRESS_RE =
  /(?:[\u4e00-\u9fff]{2,6}(?:省|市|自治区))?[\u4e00-\u9fff]{1,6}(?:区|县)(?:[\u4e00-\u9fff]{1,8}(?:镇|乡|街道|园区|新区|开发区))?(?:[\u4e00-\u9fffA-Za-z0-9]{1,16}(?:路|街|大道|巷|弄|园|社区|大厦|中心|广场)|\d+\s*号)|[\u4e00-\u9fff]{2,10}(?:路|街|大道|巷|弄)\s*\d+\s*号(?:[\u4e00-\u9fffA-Za-z0-9\s]{0,20}(?:栋|座|幢|号楼|单元|室|层|园|社区|大厦|中心|广场))?/;

const EN_STRUCTURED_ADDRESS_RE =
  /(?:(?:Building|Bldg|Suite|Ste|Unit|Room|Floor|Fl)\.?\s+[A-Za-z0-9-]+(?:\s*,\s*[A-Za-z0-9\s.'-]{2,50})*,\s*(?:No\.?\s*)?\d+\s+[A-Za-z][A-Za-z\s.'-]{1,30}\s+(?:Road|Rd|Street|St|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Parkway|Pkwy)\b|(?:No\.?\s*)?\b\d{1,5}\s+[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3}\s+(?:Road|Rd|Street|St|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Parkway|Pkwy)\b|\b(?:Building|Bldg|Suite|Ste|Unit)\s+[A-Z0-9-]+\s*,\s*[A-Z][A-Za-z0-9\s.'-]{1,50}\s+(?:Park|Community|Center|Centre|Plaza|Tower|Mansion)\b)/;

const FOOTER_BRAND_ALLOWLIST = new Set([
  'WonderX · 万有戏（上海）文化科技有限公司',
  '万有戏（上海）文化科技有限公司 · WonderX',
]);
const FOOTER_CONTACT_ALLOWLIST = new Set([
  '<a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a>',
]);
const FOOTER_TAGLINE_ALLOWLIST = new Set([
  'Every story finds its listener.',
  '万物有戏，各有知音',
]);

function assertEnglishDefaultReadme(md) {
  assert.ok(md.includes(EN_SWITCHER), `README.md 顶部必须包含绝对中文切换栏：${EN_SWITCHER}`);
  assert.match(md, /^## What It Is$/m, 'README.md 必须为英文默认正文（含 ## What It Is）');
  assert.doesNotMatch(md, /^## 这是什么$/m, 'README.md 不得回退为中文默认正文');
}

function assertChineseMirrorReadme(md) {
  assert.ok(md.includes(ZH_SWITCHER), `README.zh-CN.md 顶部必须包含绝对英文切换栏：${ZH_SWITCHER}`);
  assert.match(md, /^## 这是什么$/m, 'README.zh-CN.md 必须为简体中文正文（含 ## 这是什么）');
}

function assertAbsoluteNpmUrls(md, label) {
  const withoutFences = md.replace(FENCE, '');
  const urls = [
    ...[...withoutFences.matchAll(/\]\(([^)\s]+)\)/g)].map(m => m[1]),
    ...[...withoutFences.matchAll(/(?:href|src|srcset)="([^"]+)"/g)].map(m => m[1]),
  ];
  const relative = urls.filter(u => !/^(?:https?:\/\/|mailto:|#)/i.test(u));
  assert.deepEqual(relative, [], `${label} 包含在 npmjs.com 会 404/破图的相对链接或图片路径：${relative.join(', ')}`);
}

function assertNoStreetAddress(text, label) {
  assert.doesNotMatch(text, ZH_STRUCTURED_ADDRESS_RE, `${label} 不得包含公司实体街道地址`);
  assert.doesNotMatch(text, EN_STRUCTURED_ADDRESS_RE, `${label} 不得包含公司实体街道地址`);
}

function assertFooterAllowlist(md, label) {
  const withoutFences = md.replace(FENCE, '');
  const subMatches = [...withoutFences.matchAll(/<sub>([\s\S]*?)<\/sub>/gi)];
  const footerMatches = subMatches.filter(m => /WonderX|万有戏|wonderx\.video/i.test(m[1]));
  assert.equal(footerMatches.length, 1, `${label} 必须有且仅有 1 个 WonderX 页脚 <sub>...</sub>`);
  assert.equal(subMatches.at(-1)?.[1], footerMatches[0][1], `${label} WonderX 页脚 <sub> 必须位于所有 <sub> 之末`);
  const lines = footerMatches[0][1].trim().split(/<br\s*\/?>/i).map(line => line.trim()).filter(Boolean);
  assert.equal(lines.length, 3, `${label} 页脚 <sub>...</sub> 只能包含品牌、联系方式、标语 3 行，实际 ${lines.length} 行`);
  assert.ok(FOOTER_BRAND_ALLOWLIST.has(lines[0]), `${label} 页脚第 1 行不在品牌白名单内：${lines[0]}`);
  assert.ok(FOOTER_CONTACT_ALLOWLIST.has(lines[1]), `${label} 页脚第 2 行不在联系方式白名单内：${lines[1]}`);
  assert.ok(FOOTER_TAGLINE_ALLOWLIST.has(lines[2]), `${label} 页脚第 3 行不在标语白名单内：${lines[2]}`);
}

test('首页为英文默认并保留 GitHub 绝对双语切换链接，旧 README.en.md 已删除', () => {
  assert.equal(exists('README.en.md'), false, '旧 README.en.md 必须删除');
  assertEnglishDefaultReadme(en);
  assertChineseMirrorReadme(zh);
});

test('中英文首页的所有图片与链接均为绝对地址（兼容 GitHub 与 npmjs.com）', () => {
  assertAbsoluteNpmUrls(en, 'README.md');
  assertAbsoluteNpmUrls(zh, 'README.zh-CN.md');
});

test('README.md、README.zh-CN.md 与 package.json 不含公司街道地址，且保留 WonderX 品牌与联系方式', () => {
  assertNoStreetAddress(en, 'README.md');
  assertNoStreetAddress(zh, 'README.zh-CN.md');
  assertNoStreetAddress(pkgText, 'package.json');
  assertFooterAllowlist(en, 'README.md');
  assertFooterAllowlist(zh, 'README.zh-CN.md');
});

test('负测：回退中文默认、缺绝对链接、出现相对图片/链接、残留合成街道地址或页脚越界时门禁必红', () => {
  assert.throws(() => assertEnglishDefaultReadme(zh), /英文默认|绝对中文切换栏/);
  assert.throws(() => assertEnglishDefaultReadme('English · [简体中文](README.zh-CN.md)\n## What It Is\n'), /绝对中文切换栏/);
  assert.throws(() => assertAbsoluteNpmUrls('<img src="docs/brand/kun-emblem-dark.svg" />', 'bad-img'), /相对链接或图片路径/);
  assert.throws(() => assertAbsoluteNpmUrls('[MIT](LICENSE)', 'bad-link'), /相对链接或图片路径/);
  assert.throws(() => assertNoStreetAddress('上海市某某区示例镇虚拟路999号示例园Z栋', 'bad-zh-addr'), /公司实体街道地址/);
  assert.throws(() => assertNoStreetAddress('Building Z, Example Park, No. 999 Demo Road, Sample District, Shanghai', 'bad-en-addr'), /公司实体街道地址/);
  assert.throws(
    () => assertFooterAllowlist(
      '<sub>WonderX · 万有戏（上海）文化科技有限公司<br><a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a><br>Every story finds its listener.<br>上海市某某区示例镇虚拟路999号示例园Z栋</sub>',
      'bad-footer-extra-line',
    ),
    /页脚 <sub>\.\.\.<\/sub> 只能包含品牌、联系方式、标语 3 行/,
  );
  assert.throws(
    () => assertFooterAllowlist(
      '<sub>WonderX · 万有戏（上海）文化科技有限公司 · 虚拟路999号<br><a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a><br>Every story finds its listener.</sub>',
      'bad-footer-inline-addr',
    ),
    /页脚第 1 行不在品牌白名单内/,
  );
  assert.doesNotThrow(() => assertNoStreetAddress('万有戏（上海）文化科技有限公司 · Shanghai', 'broad-region-ok'));
});

test('两版首页代码块里的命令逐行相同', () => {
  assert.deepEqual(diff(commands(zh), commands(en)), { 只在中文版: [], 只在英文版: [] });
});

test('两版首页的链接与图片指向同一组目标', () => {
  assert.deepEqual(diff(targets(zh), targets(en)), { 只在中文版: [], 只在英文版: [] });
});

test('两版首页正文里的数字相同', () => {
  assert.deepEqual(diff(numbers(zh), numbersEn(en)), { 只在中文版: [], 只在英文版: [] });
});

const isolatedNpmEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'node_options')), NODE_PATH: '' });
const runGateCli = (args, cwd = ROOT) => {
  const res = spawnSync(process.execPath, [GATE_CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: isolatedNpmEnv() });
  assert.ok(!res.error, `release-readme-gate.mjs 执行失败：${res.error?.message ?? res.error}`);
  return res;
};

test('release.yml：dry-run 与 publish-release 均具备非默认根级 README 隔离、trap 回滚与 fail-closed 断言', () => {
  const doc = parseYaml(read('.github/workflows/release.yml'), { strict: true, uniqueKeys: true });
  let jobsChecked = 0;
  for (const jobName of ['release-dry-run', 'publish-release']) {
    const steps = doc.jobs?.[jobName]?.steps ?? [];
    const packStep = steps.find(s => typeof s.run === 'string' && s.run.includes('npm pack --json'));
    const smokeStep = steps.find(s => typeof s.run === 'string' && s.run.includes('smoke-packed-packages.mjs --install'));
    assert.ok(packStep && smokeStep, `${jobName} 缺少打包或冒烟步骤`);
    for (const [label, step] of [['pack', packStep], ['smoke', smokeStep]]) {
      assert.match(step.run, /trap restore_readme EXIT/, `${jobName} ${label} 必须用 trap restore_readme EXIT`);
      assert.match(step.run, /for f in README\*[\s\S]*"\$f" != "README\.md"/, `${jobName} ${label} 必须剥离除 README.md 外的根级 README*`);
      assert.match(step.run, /node tools\/ci\/release-readme-gate\.mjs check-root/, `${jobName} ${label} 必须运行 check-root`);
    }
    assert.match(packStep.run, /node tools\/ci\/release-readme-gate\.mjs check-pack out\/release\/pack\.json/, `${jobName} 必须运行 check-pack`);
    jobsChecked += 1;
  }
  const pubStep = (doc.jobs['publish-release']?.steps ?? []).find(s => typeof s.run === 'string' && s.run.includes('npm publish --provenance'));
  assert.ok(pubStep, 'publish-release 缺少 npm publish --provenance 步骤');
  assert.match(pubStep.run, /trap restore_release EXIT/, 'npm publish 步骤必须注册 trap restore_release EXIT');
  assert.match(pubStep.run, /git checkout -- package\.json/, 'npm publish trap 必须恢复 package.json');
  assert.ok(pubStep.run.indexOf('release-readme-gate.mjs check-root') < pubStep.run.indexOf('npm publish --provenance'), 'check-root 必须早于 npm publish');
  assert.equal(jobsChecked, 2);
  console.log(`[sample-count] release_readme_isolation_jobs=${jobsChecked}`);
});

test('沙箱正/负向回归：多语言根 README 未剥离必红拦截，剥离后 npm pack --json 稳定选定 README.md', async () => {
  const npmCli = findNpmCliJs();
  assert.ok(npmCli, '必须解析出随 Node 捆绑的 npm-cli.js');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-readme-gate-')));
  let samples = 0;
  try {
    const pkgDir = path.join(tmp, 'pkg'), packJsonPath = path.join(tmp, 'pack.json');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'readme-gate-sandbox', version: '1.0.0', files: ['index.js'] }));
    fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export const ok = true;\n');
    const enBody = `# Demo\n\nEnglish · [简体中文](${ZH_MIRROR_URL})\n\n## What It Is\n`;
    const runPack = () => {
      const r = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: pkgDir, encoding: 'utf8', timeout: 60_000, env: isolatedNpmEnv() });
      assert.ok(!r.error && r.status === 0, `沙箱 npm pack 失败：${r.stderr || r.error?.message}`);
      fs.writeFileSync(packJsonPath, r.stdout);
      return r.stdout;
    };
    const assertRootFails = (re) => { assert.throws(() => validatePublishWorkspaceRoot(pkgDir), re); assert.notEqual(runGateCli(['check-root', '--root', pkgDir]).status, 0); };
    const assertPackFails = (raw, re) => { assert.throws(() => validatePackManifest(raw), re); assert.notEqual(runGateCli(['check-pack', packJsonPath]).status, 0); };
    // 负样本 1：未剥离 README.zh-CN.md / README.ja.md 时，check-pack 与 check-root 双必红
    fs.writeFileSync(path.join(pkgDir, 'README.md'), enBody);
    fs.writeFileSync(path.join(pkgDir, 'README.zh-CN.md'), '# 示例\n\n## 这是什么\n');
    fs.writeFileSync(path.join(pkgDir, 'README.ja.md'), '# デモ\n');
    assertPackFails(runPack(), /README\.md/); assertRootFails(/README\.md/); samples += 1;
    // 负样本 2：README.md 误为中文默认或缺失中文绝对链接时必红
    fs.unlinkSync(path.join(pkgDir, 'README.zh-CN.md')); fs.unlinkSync(path.join(pkgDir, 'README.ja.md'));
    fs.writeFileSync(path.join(pkgDir, 'README.md'), '# 中文误占默认\n\n## 这是什么\n');
    assertRootFails(/绝对链接|中文默认/); samples += 1;
    // 负样本 3-4：缺 README.md 时双必红；空 pack.json 或 npm 11 {data} 含多余 README 时必红
    fs.unlinkSync(path.join(pkgDir, 'README.md'));
    assertRootFails(/README\.md/); assertPackFails(runPack(), /README\.md/);
    fs.writeFileSync(packJsonPath, '[]'); assertPackFails('[]', /有效的 filename \/ files/);
    assert.throws(() => validatePackManifest({ data: { filename: 'x.tgz', files: [{ path: './README.md' }, { path: 'README.zh-CN.md' }] } }), /README\.md/);
    samples += 2;
    // 正样本 1：仅留英文默认 README.md 后，check-root 与 npm pack --json + check-pack 稳定全绿（含 npm 11 {data} 信封）
    fs.writeFileSync(path.join(pkgDir, 'README.md'), enBody);
    assert.deepEqual(validatePublishWorkspaceRoot(pkgDir).rootReadmeFiles, ['README.md']);
    assert.equal(runGateCli(['check-root', '--root', pkgDir]).status, 0);
    assert.deepEqual(validatePackManifest(runPack()).rootReadmes, ['README.md']);
    assert.equal(runGateCli(['check-pack', packJsonPath]).status, 0);
    assert.deepEqual(validatePackManifest({ data: { filename: 'x.tgz', files: [{ path: 'README.md' }, { path: 'routes/README.zh-CN.md' }] } }).rootReadmes, ['README.md']);
    samples += 1;
    // 正样本 2（POSIX bash）：模拟 release.yml trap 在中途失败时原子恢复多语言 README，零残留 stash 目录
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(pkgDir, 'README.zh-CN.md'), '# 示例\n'); fs.writeFileSync(path.join(pkgDir, 'README.ja.md'), '# デモ\n');
      const stashParent = path.join(tmp, 'runner-temp'); fs.mkdirSync(stashParent, { recursive: true });
      const script = [
        'set -euo pipefail', `stash=$(mktemp -d "${stashParent}/bm-readme-stash.XXXXXX")`,
        'restore_readme() { local rc=$?; set +e; for f in "$stash"/*; do [ -e "$f" ] || [ -L "$f" ] || continue; mv -f -- "$f" "./${f##*/}" || rc=1; done; rmdir "$stash" 2>/dev/null || rm -rf "$stash"; exit "$rc"; }',
        'trap restore_readme EXIT; shopt -s nullglob nocaseglob',
        'for f in README*; do if [ "$f" != "README.md" ] && { [ -f "$f" ] || [ -L "$f" ]; }; then mv -- "$f" "$stash/$f"; fi; done',
        `shopt -u nocaseglob; node "${GATE_CLI}" check-root; exit 42`,
      ].join('\n');
      const bashRes = spawnSync('bash', ['-c', script], { cwd: pkgDir, encoding: 'utf8', timeout: 30_000, env: isolatedNpmEnv() });
      assert.equal(bashRes.status, 42, `模拟失败应保留退出码 42，实际 ${bashRes.status}：${bashRes.stderr}`);
      assert.equal(fs.existsSync(path.join(pkgDir, 'README.md')) && fs.existsSync(path.join(pkgDir, 'README.zh-CN.md')) && fs.existsSync(path.join(pkgDir, 'README.ja.md')), true);
      assert.deepEqual(fs.readdirSync(stashParent), []); samples += 1;
    }
    assert.ok(samples >= 5, `沙箱样本分母不得为 0，实际=${samples}`);
    console.log(`[sample-count] readme_gate_sandbox_samples=${samples}`);
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});
