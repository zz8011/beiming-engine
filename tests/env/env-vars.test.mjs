// 生产环境变量登记、env.vars 扫描范围（含 beiming/、.githooks/ 与 .rs）、build.sh 替代命令与 Windows sh 说明一致性测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEnvVars, checkSh } from '../../tools/env/lib/checks.mjs';
import { createContext, runRules, envReadsInText, scanEnvReads } from '../../tools/repo-check/rules/env/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const loadSpec = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/env/spec.json'), 'utf8'));
const loadDoc = () => fs.readFileSync(path.join(ROOT, 'docs/ENVIRONMENT.md'), 'utf8');

const PROD_BEIMING_VARS = [
  'BEIMING_DENY_READ_DIRS',
  'BEIMING_APP',
  'BEIMING_CORE_RENDER',
  'BEIMING_OIDN_LIB',
  'BEIMING_CORE_LADDER_ROOT',
  'BEIMING_CORE_TEST_PACKS',
  'BEIMING_CHASSIS_E2E',
  'BEIMING_CORE_BATCH',
  'BEIMING_CORE_FILM_DUMP',
  'BEIMING_MINIMAX_KEY',
  'BEIMING_SFX_CONFIG',
  'BEIMING_SFX_ROOT',
  'BEIMING_SFX_CACHE',
  'BEIMING_TEST_FILES',
  'BEIMING_TEST_ROOT',
  'BEIMING_TEST_GREP',
  'BEIMING_TEST_SKIP',
  'BEIMING_PRECOMMIT_ALLOW',
  'BEIMING_PRECOMMIT_GIT_TIMEOUT_MS',
];

test('checkEnvVars：已登记的生产 BEIMING_* 变量不再误报拼错、敏感值保持脱敏，真实拼错仍严格告警', () => {
  const spec = loadSpec();
  const sampleEnv = Object.fromEntries(PROD_BEIMING_VARS.map((k, i) => [k, `val-${i}`]));
  const ok = checkEnvVars(spec, sampleEnv);
  assert.deepEqual(ok.data.unknown, [], `不应把已读生产变量误报为拼错：${ok.data.unknown.join('、')}`);
  assert.equal(ok.status, 'info');
  assert.equal(ok.fix, null);
  for (const k of PROD_BEIMING_VARS) {
    assert.ok(ok.data.set.includes(k), `env.vars 应记录生效变量 ${k}`);
  }
  for (const secret of ['BEIMING_MINIMAX_KEY']) {
    assert.match(ok.found, new RegExp(`${secret}=（已隐藏）`), `${secret} 必须隐藏原值`);
    assert.doesNotMatch(ok.found, new RegExp(`${secret}=val-`), `${secret} 不得明文回显`);
  }

  const bad = checkEnvVars(spec, {
    BEIMING_MINIMAX_KY: 'x',
    BEIMING_CORE_BTCH: '4',
    BNE_NOT_EXIST: '1',
    RAEA_NOT_EXIST: '1',
  });
  assert.equal(bad.status, 'warn');
  assert.deepEqual(bad.data.unknown.sort(), ['BEIMING_CORE_BTCH', 'BEIMING_MINIMAX_KY', 'BNE_NOT_EXIST', 'RAEA_NOT_EXIST']);
  assert.match(bad.fix, /BEIMING_MINIMAX_KY（是不是 .*BEIMING_MINIMAX_KEY/);
  assert.match(bad.fix, /BEIMING_CORE_BTCH（是不是 .*BEIMING_CORE_BATCH/);
});

test('envReadsInText：覆盖 Rust 生产代码（排除 #[cfg(test)]）、JS 解构/内嵌 Python/常量索引、Python 常量与密钥表', () => {
  const rsSrc = `
    fn prod_a() { let _ = std::env::var_os("BEIMING_CORE_BATCH"); }
    #[cfg(test)]
    fn helper_only_for_test() { let _ = std::env::var("TEST_ONLY_HELPER_VAR"); }
    fn prod_b() {
      let _ = Self::from_vars(&|name| std::env::var(name).ok(), false);
      let _ = var("THREERT_UNIFORM_TABLES");
      let _ = num("THREERT_KERNEL_STRICT", 0);
      let _ = std::env::var_os("BEIMING_CORE_FILM_DUMP");
    }
    #[cfg(test)]
    mod tests {
      fn t() { let _ = std::env::var_os("BEIMING_TEST_BATCH_COLOR"); }
    }
  `;
  assert.deepEqual(
    [...envReadsInText(rsSrc, 'rs')].sort(),
    ['BEIMING_CORE_BATCH', 'BEIMING_CORE_FILM_DUMP', 'THREERT_KERNEL_STRICT', 'THREERT_UNIFORM_TABLES'],
  );

  const jsSrc = `
    const ALLOW_ENV = 'BEIMING_PRECOMMIT_ALLOW';
    const AUTH_ENV = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
    const { BEIMING_REVIEW_ENDPOINT: endpoint, BEIMING_REVIEW_CONCURRENCY: raw, other: IGNORED_LOCAL } = env;
    const x = process.env.SystemRoot;
    const y = env[ALLOW_ENV];
    const z = env?.CLAUDECODE;
    const ok = AUTH_ENV.some(k => process.env[k]);
    const PY = String.raw\`files = os.environ['BEIMING_TEST_FILES']\`;
  `;
  assert.deepEqual(
    [...envReadsInText(jsSrc, 'js')].sort(),
    [
      'ANTHROPIC_API_KEY',
      'BEIMING_PRECOMMIT_ALLOW',
      'BEIMING_REVIEW_CONCURRENCY',
      'BEIMING_REVIEW_ENDPOINT',
      'BEIMING_TEST_FILES',
      'CLAUDECODE',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ],
  );

  const pySrc = `
ENV_ROOT = 'BEIMING_SFX_ROOT'
class P:
    ENV = ('MINIMAX_API_KEY', 'BEIMING_MINIMAX_KEY')
    def key(self):
        return SEC.get_secret(self.SERVICE, self.ENV)
def f():
    return os.environ.get(ENV_ROOT)
`;
  assert.deepEqual(
    [...envReadsInText(pySrc, 'py')].sort(),
    ['BEIMING_MINIMAX_KEY', 'BEIMING_SFX_ROOT', 'MINIMAX_API_KEY'],
  );
});

test('env.vars 规则：扫描范围覆盖 beiming/、.githooks/ 与 .rs，拦住未登记变量且本仓零报错零告警', async () => {
  const reads = scanEnvReads(createContext(ROOT));
  for (const [name, expectedFile] of [
    ['BEIMING_CORE_BATCH', 'beiming/sources/core/path/src/gpu.rs'],
    ['BEIMING_CORE_FILM_DUMP', 'beiming/sources/core/path/src/gpu.rs'],
    ['THREERT_UNIFORM_TABLES', 'beiming/sources/core/path/src/gpu.rs'],
    ['BEIMING_MINIMAX_KEY', 'engine/audio/voice/providers.py'],
    ['MINIMAX_API_KEY', 'engine/audio/voice/providers.py'],
    ['BEIMING_SFX_ROOT', 'engine/audio/sfx_library.py'],
    ['BEIMING_TEST_FILES', 'tools/run-tests.mjs'],
    ['BEIMING_PRECOMMIT_ALLOW', '.githooks/pre-commit.mjs'],
  ]) {
    assert.ok(reads.get(name)?.has(expectedFile), `scanEnvReads 应识别 ${expectedFile} 读取的 ${name}`);
  }
  for (const testOnly of ['BEIMING_TEST_BATCH_COLOR', 'THREERT_SKIN_GLB', 'B8_HOST_SECRET', 'BM_A13_HOST_TOKEN']) {
    assert.equal(reads.has(testOnly), false, `不应把测试专用变量 ${testOnly} 当成生产读取`);
  }

  // 合成上下文验证：在 beiming/ 与 .rs 中新读未登记变量必须被 env.vars 报 error
  const specText = fs.readFileSync(path.join(ROOT, 'tools/env/spec.json'), 'utf8');
  const docText = loadDoc();
  const fakeFiles = new Map([
    ['tools/env/spec.json', specText],
    ['docs/ENVIRONMENT.md', docText],
    ['beiming/api/fake-new.mjs', 'export const v = process.env.BEIMING_UNREGISTERED_JS_VAR;'],
    ['beiming/sources/core/path/src/fake.rs', 'pub fn f() { let _ = std::env::var("BEIMING_UNREGISTERED_RS_VAR"); }'],
  ]);
  const mockCtx = {
    root: ROOT,
    staged: false,
    tracked: () => [...fakeFiles.keys()],
    read: rel => (fakeFiles.has(rel) ? fakeFiles.get(rel) : null),
    exists: rel => fakeFiles.has(rel),
    git: () => '',
  };
  const mockRes = await runRules(mockCtx, { only: ['env.vars'] });
  const mockErrors = mockRes[0].findings.filter(f => f.level === 'error').map(f => f.message);
  assert.ok(mockErrors.some(m => m.includes('BEIMING_UNREGISTERED_JS_VAR')), `应拦住 beiming/ 里的未登记 JS 变量：${mockErrors.join('；')}`);
  assert.ok(mockErrors.some(m => m.includes('BEIMING_UNREGISTERED_RS_VAR')), `应拦住 .rs 里的未登记 Rust 变量：${mockErrors.join('；')}`);

  const liveRes = await runRules(createContext(ROOT), { only: ['env.vars'] });
  assert.deepEqual(liveRes[0].findings, [], liveRes[0].findings.map(f => `${f.level}: ${f.message}`).join('\n'));
});

test('build.sh 替代命令：spec.json 与 docs/ENVIRONMENT.md 指向真实可运行的 npm run beiming:build / films/beiming-10s', () => {
  const spec = loadSpec();
  const doc = loadDoc();
  const entry = spec.shEntrypoints.find(e => e.path === 'build.sh');
  assert.ok(entry, 'spec.json 应有 build.sh 条目');
  assert.doesNotMatch(entry.replacement, /tools\/film\/cli\.mjs build \./, 'spec.json 不得把作品目录写成根目录 .');
  assert.match(entry.replacement, /npm run beiming:build/, 'spec.json 应指向 npm run beiming:build');
  assert.match(entry.replacement, /films\/beiming-10s/, 'spec.json 应指向 films/beiming-10s');

  assert.doesNotMatch(doc, /tools\/film\/cli\.mjs build \./, 'docs/ENVIRONMENT.md 不得把作品目录写成根目录 .');
  const sec = /^## sh 入口盘点\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(doc);
  assert.ok(sec, 'docs/ENVIRONMENT.md 应有「## sh 入口盘点」');
  assert.match(sec[1], /npm run beiming:build/);
  assert.match(sec[1], /films\/beiming-10s/);
  assert.equal(fs.existsSync(path.join(ROOT, 'film.json')), false, '仓库根目录没有 film.json');
  assert.equal(fs.existsSync(path.join(ROOT, 'films/beiming-10s/film.json')), true, 'films/beiming-10s/film.json 应存在');
});

test('Windows sh 依赖与文档一致性：Node 封装与 audio/build.py 已默认生效，不要求改 PATH，缺 sh 时预检仍严格拦截', () => {
  const spec = loadSpec();
  const doc = loadDoc();

  // docs/ENVIRONMENT.md 前后一致，不再自相矛盾
  const winSec = /^## 安装：Windows[\s\S]*?(?=^## )/m.exec(doc);
  assert.ok(winSec, '应有「## 安装：Windows」小节');
  assert.doesNotMatch(winSec[0], /A 的 `build\.sh`/, 'A 模版的 build.sh 已删除，Windows 安装节不得再声称存在');
  assert.doesNotMatch(winSec[0], /都要用 sh 调用 `engine\/render\/mux\.sh`/, 'engine/render/build.mjs 与 native.mjs 已不再经 sh 调 mux.sh');
  assert.doesNotMatch(winSec[0], /还要把 \*\*`Git\\bin`\*\* 加进 PATH/, '不再要求手动把 Git\\bin 加进 PATH');
  assert.match(winSec[0], /engine\/render\/lib\/mux\.mjs/);
  assert.match(winSec[0], /audio\/build\.py/);

  // spec.json 的 mux.sh 调用方与代码一致
  const muxEntry = spec.shEntrypoints.find(e => e.path === 'engine/render/mux.sh');
  assert.ok(muxEntry, 'spec.json 应有 engine/render/mux.sh 条目');
  for (const outdated of ['engine/render/build.mjs', 'engine/render/native.mjs', 'audio/check.py']) {
    assert.equal(muxEntry.spawnedBy.includes(outdated), false, `mux.sh 的 spawnedBy 不应再列出已切到 Node 封装的 ${outdated}`);
  }

  // checkSh：Windows 装有 Git for Windows 时经 findSh 自动找到即通过，不再误报要改 PATH；真缺 sh 时仍严格判 fail 且 required=true
  const gitSh = 'C:\\Program Files\\Git\\bin\\sh.exe';
  const winGit = checkSh(spec, ROOT, { ProgramFiles: 'C:\\Program Files' }, {
    platform: 'win32',
    whichFn: () => null,
    exists: p => p === gitSh,
  });
  assert.equal(winGit.status, 'pass', `找到 Git for Windows 的 sh.exe 时不应再告警改 PATH：${winGit.fix}`);
  assert.equal(winGit.fix, null);
  assert.doesNotMatch(winGit.title, /出片封装仍要用/);

  const noSh = checkSh(spec, ROOT, {}, {
    platform: 'win32',
    whichFn: () => null,
    exists: () => false,
  });
  assert.equal(noSh.status, 'fail');
  assert.equal(noSh.required, true);
  assert.ok(noSh.fix && noSh.fix.length > 0);
});

test('checkEnvVars：THREERT_ 开头的拼错会被报出，已登记的 THREERT_* 不报', () => {
  const spec = loadSpec();
  const registered = spec.envVars.map(v => v.name).filter(n => n.startsWith('THREERT_'));
  assert.ok(registered.includes('THREERT_HWRT'), 'spec.json 应登记 THREERT_HWRT');
  const ok = checkEnvVars(spec, Object.fromEntries(registered.map(k => [k, '1'])));
  assert.deepEqual(ok.data.unknown, []);
  const bad = checkEnvVars(spec, { THREERT_HWTR: '1' });
  assert.deepEqual(bad.data.unknown, ['THREERT_HWTR']);
  assert.equal(bad.status, 'warn');
  assert.match(bad.fix, /THREERT_HWTR（是不是 THREERT_HWRT/);
  assert.match(loadDoc(), /`THREERT_` 开头/, 'docs/ENVIRONMENT.md 要写明 THREERT_ 前缀也会提示');
});
