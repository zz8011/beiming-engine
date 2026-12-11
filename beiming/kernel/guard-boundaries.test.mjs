import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkArchitecture } from './guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function cleanGitEnv() {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) delete env[key];
  }
  return env;
}

function runGit(root, args, input) {
  const run = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: cleanGitEnv(),
    input,
    windowsHide: true,
  });
  assert.equal(run.status, 0, `git ${args.join(' ')} failed: ${run.stderr}`);
  return run.stdout.trim();
}

function writeFixtures(root, fixtures) {
  for (const [file, text] of Object.entries(fixtures)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

test('独立包保留通用架构检查，研究资料逐项扫描发版边界', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const research = 'packages/forma/research';
  const schema = `${research}/schemas/software.schema.json`;
  const script = 'packages/forma/module.mjs';
  const { $id } = JSON.parse(readFileSync(new URL(`../../${schema}`, import.meta.url), 'utf8'));
  writeFixtures(root, {
    [schema]: JSON.stringify({ $id }, null, 2),
    [`${research}/extra.json`]: JSON.stringify({ path: '/home/example/private' }),
    [script]: "import '../../engine/legacy.mjs'; loadRepoModule('legacy'); export const temp = (f) => `${f}.tmp`;",
    'engine/legacy.mjs': '',
    'packages/raea/local.py': 'raise ValueError()',
  });
  const check = () => checkArchitecture(root, { releaseOss: true, python: false });
  const { problems, scannedFiles } = check();
  assert.equal(scannedFiles, 2);
  assert.ok(!problems.some((p) => p.file === schema));
  for (const [file, rule] of [
    [`${research}/extra.json`, 'oss-host-path'],
    [script, 'no-legacy-import'],
    [script, 'no-dynamic-bypass'],
    [script, 'no-fixed-tmp'],
  ]) {
    assert.ok(problems.some((p) => p.file === file && p.rule === rule), `${file} ${rule}`);
  }
  writeFileSync(join(root, schema), JSON.stringify({ $id, host: $id }, null, 2));
  assert.ok(check().problems.some((p) => p.file === schema && p.rule === 'oss-private-ip' && /第 3 行/.test(p.message)));
});

test('Python 扫描前置跳过非发版包，同时保留独立包 Python 架构导入检查', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-py-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const formaPy = 'packages/forma/tool.py';
  const raeaPy = 'packages/raea/local.py';
  writeFixtures(root, {
    'engine/legacy.py': 'VALUE = 1\n',
    [formaPy]: 'from engine import legacy\n',
    [raeaPy]: 'from engine import legacy\n',
  });
  const result = checkArchitecture(root, { releaseOss: false });
  assert.equal(result.scannedFiles, 2);
  assert.ok(result.problems.some((p) => p.file === formaPy && p.rule === 'no-legacy-import'));
  assert.ok(!result.problems.some((p) => p.file === raeaPy));
});

test('release-oss 拦截 core 与 packages 发版路径中的 packages/raea 字面量引用，放行同前缀目录', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-raea-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const badCore = 'core/backends/leak.mjs';
  const badAudio = 'packages/audio/leak.mjs';
  const badFile = 'core/backends/leak-file.mjs';
  const badWin = 'core/backends/leak-win.mjs';
  const badYaml = 'core/backends/leak.yaml';
  const badYamlComma = 'core/backends/leak-comma.yaml';
  const badYamlColon = 'core/backends/leak-colon.yaml';
  const compactFlow = 'core/backends/compact.yaml';
  const bareComma = 'core/backends/comma.yaml';
  const safeYaml = 'core/backends/siblings.yaml';
  const safeSibling = 'core/backends/raea-tools-ref.mjs';
  const cleanCore = 'core/kernel/clean.mjs';
  const raeaPath = ['packages', 'raea'].join('/');
  const references = {
    'core/backends/list.yaml': `sources: [${raeaPath},artist's-assets]`,
    'core/backends/map.yaml': `sources: {a: ${raeaPath},b:"x"}`,
    'core/backends/call.mjs': `run(${raeaPath},k="v")`,
    'core/backends/paths.yaml': `sources: "${raeaPath},packages/audio"`,
    'core/backends/relative.yaml': `sources: "${raeaPath},../other"`,
    'core/backends/query.mjs': `import("${raeaPath}?raw")`,
    'core/backends/fragment.yaml': `source: ${raeaPath}#readme`,
    'core/backends/angle.yaml': `<${raeaPath}>`,
    'core/backends/tag.yaml': `${raeaPath}</code>`,
  };
  writeFixtures(root, {
    ...references,
    [cleanCore]: 'export const ok = 1;\n',
    [badCore]: `export const dir = '${raeaPath}';\n`,
    [badAudio]: `export const src = '${raeaPath}/src';\n`,
    [badFile]: `export const mod = '${raeaPath}/x.mjs';\n`,
    [badWin]: `export const win = '${raeaPath}\\\\x.mjs';\n`,
    [badYaml]: `sources: [${raeaPath}]\n`,
    [badYamlComma]: `sources: [${raeaPath}, packages/audio]\n`,
    [compactFlow]: `sources: [${raeaPath},packages/audio]\n`,
    [bareComma]: `sources: ${raeaPath},\n`,
    [safeYaml]: ['模型/file', '+tools/file', ',tools/file'].map((suffix) => `- "${raeaPath}${suffix}"`).join('\n'),
    [badYamlColon]: `${raeaPath}: enabled\n`,
    [safeSibling]: `export const tools = '${raeaPath}-tools';\nexport const toolFile = '${raeaPath}-tools/x.mjs';\nexport const v2 = '${raeaPath}_v2';\nexport const n2 = '${raeaPath}2';\nexport const size = "./${raeaPath},tools/file".length;\n`,
    'packages/raea/internal.mjs': `export const selfDir = '${raeaPath}';\n`,
  });
  const result = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(result.problems.some((p) => p.file === badCore && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badAudio && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badFile && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badWin && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badYaml && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badYamlComma && p.rule === 'oss-fsl-boundary'));
  assert.ok(result.problems.some((p) => p.file === badYamlColon && p.rule === 'oss-fsl-boundary'));
  for (const file of [compactFlow, bareComma, ...Object.keys(references)]) assert.ok(result.problems.some((p) => p.file === file && p.rule === 'oss-fsl-boundary'), file);
  assert.ok(!result.problems.some((p) => p.file === safeYaml));
  assert.ok(!result.problems.some((p) => p.file === safeSibling));
  assert.ok(!result.problems.some((p) => p.file === cleanCore));
  assert.ok(!result.problems.some((p) => p.file === 'packages/raea/internal.mjs'));
});

for (const [name, references, expected] of [
  ['引号内的仓库路径列表', [
    'packages/raea,core/kernel', 'packages/raea,docs/rights', 'packages/raea,beiming/kernel',
    'packages/raea,engine/render', 'packages/raea,routes/a-webgl', 'packages/raea,tests/native',
    'packages/raea,tools/file', 'packages/raea,assets/new', 'packages/raea, packages/audio', 'packages/raea , docs/rights',
    'core/kernel,packages/raea,docs/rights', 'packages/raea-ext/dir (1)/a+b.mjs,packages/raea/a b.mjs',
    'packages/raea/a b.mjs', 'packages/raea,../other', 'packages/raea,/other',
    'packages/raea,tools/shared (1).mjs', 'packages/raea (local)/a+b.mjs',
  ], true],
  ['引号内的同前缀兄弟路径', [
    'packages/raea-plus/foo bar (1).mjs', 'packages/raea-ext/dir (1)/a+b.mjs',
    'packages/raea,local/dir (1)/a+b.mjs',
    './packages/raea,local/图 像+1.mjs', 'packages/raea,local/a (b).mjs,docs/rights',
    'packages/raea,tools/sibling (1)+.mjs',
    'packages/raea,tools/sibling (1)+.mjs,docs/rights', 'packages/raea,tools/foo,bar.mjs',
  ], false],
]) {
  test(`release-oss ${name}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'beiming-quoted-paths-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const directory of ['core', 'docs', 'beiming', 'engine', 'routes', 'tests', 'tools', 'assets']) {
      mkdirSync(join(root, directory));
    }
    writeFixtures(root, {
      'packages/raea,tools/sibling (1)+.mjs': '',
      'packages/raea,tools/foo,bar.mjs': '',
      'packages/raea,tools/shared (1).mjs': '',
      'tools/shared (1).mjs': '',
    });
    const fixtures = Object.fromEntries(references.map((value, index) => [
      `core/kernel/ref-${index}.yaml`, `---\nsource: "${value}"\n`,
    ]));
    writeFixtures(root, fixtures);
    const { problems } = checkArchitecture(root, { releaseOss: true, python: false });
    const findings = problems.filter((problem) => problem.rule === 'oss-fsl-boundary');
    assert.deepEqual(findings.map(({ file }) => fixtures[file]).sort(), expected ? Object.values(fixtures).sort() : []);
    for (const finding of findings) assert.match(finding.message, /第 2 行/);
  });
}

test('P2-4 回归：release-oss 拦截引号内 ,tools/../... 相对路径穿越（dotdot traversal regression）', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-dotdot-traversal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raeaPath = ['packages', 'raea'].join('/');
  writeFixtures(root, {
    'tools/keep.mjs': '',
    'packages/raea/foo.mjs': '',
    'packages/raea,tools/sibling (1)+.mjs': '',
    'packages/raea,tools/sub/keep.mjs': '',
  });
  const cases = {
    'core/kernel/dotdot-dual.yaml': `---\nsource: "${raeaPath},tools/../${raeaPath}/foo.mjs"\n`,
    'core/kernel/dotdot-escape-raea.yaml': `---\nsource: "${raeaPath},tools/../raea/foo.mjs"\n`,
    'core/kernel/dotdot-escape-sibling.yaml': `---\nsource: "${raeaPath},tools/../raea,tools/sibling (1)+.mjs"\n`,
    'core/kernel/dotdot-sub-sibling.yaml': `---\nsource: "${raeaPath},tools/sub/../sibling (1)+.mjs"\n`,
    'core/kernel/dotdot-win.yaml': `---\nsource: '${raeaPath},tools\\..\\raea\\foo.mjs'\n`,
  };
  writeFixtures(root, cases);
  const { problems } = checkArchitecture(root, { releaseOss: true, python: false });
  const findings = problems.filter((p) => p.rule === 'oss-fsl-boundary');
  assert.deepEqual(findings.map((p) => p.file).sort(), Object.keys(cases).sort());
  for (const finding of findings) assert.match(finding.message, /第 2 行/);
});

test('researchCitation 兼容紧凑与带空白 JSON 且仍拦截多余内网域名或 FSL 引用', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-citation-compact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const research = 'packages/forma/research';
  const softwareSchema = `${research}/schemas/software.schema.json`;
  const papersSchema = `${research}/schemas/papers.schema.json`;
  const ragScript = `${research}/rag/build_rag.py`;
  const softwareId = JSON.parse(readFileSync(new URL(`../../${softwareSchema}`, import.meta.url), 'utf8')).$id;
  const papersId = JSON.parse(readFileSync(new URL(`../../${papersSchema}`, import.meta.url), 'utf8')).$id;
  const fslId = `${'FSL'}-1.1-MIT`;

  writeFixtures(root, {
    [softwareSchema]: JSON.stringify({ $id: softwareId }),
    [papersSchema]: JSON.stringify({ $id: papersId }),
    [ragScript]: `META = {"license":"${fslId}"}\n`,
  });
  const clean = checkArchitecture(root, { releaseOss: true, python: false });
  const ossProblems = clean.problems.filter((p) => p.rule.startsWith('oss-'));
  assert.deepEqual(ossProblems, []);

  // 紧凑 JSON 中新增第二个内网域名字段必须报 oss-private-ip 并标出第 1 行
  writeFileSync(join(root, softwareSchema), JSON.stringify({ $id: softwareId, host: softwareId }));
  const dupHost = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(dupHost.problems.some((p) => p.file === softwareSchema && p.rule === 'oss-private-ip' && /第 1 行/.test(p.message)));

  // 紧凑 Python 字典中出现第二处 FSL 引用必须报 oss-fsl-boundary 并标出第 2 行
  writeFileSync(join(root, softwareSchema), JSON.stringify({ $id: softwareId }));
  writeFileSync(join(root, ragScript), `META = {"license":"${fslId}"}\nEXTRA = "${fslId}"\n`);
  const dupFsl = checkArchitecture(root, { releaseOss: true, python: false });
  assert.ok(dupFsl.problems.some((p) => p.file === ragScript && p.rule === 'oss-fsl-boundary' && /第 2 行/.test(p.message)));
});

test('P1-1 回归：Fail-Closed 拦截非逗号分隔符、URL/命令串与注释内伪引号吞并', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-p1-1-fail-closed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raeaPath = ['packages', 'raea'].join('/');
  const cases = {
    'core/kernel/colon-core.mjs': `export const x = "${raeaPath}:core/kernel";\n`,
    'core/kernel/colon-abs.mjs': `export const x = "${raeaPath}:/usr/bin";\n`,
    'core/kernel/colon-other.mjs': `export const x = "${raeaPath}:local/foo";\n`,
    'core/kernel/semi-core.mjs': `export const x = "${raeaPath};core/kernel";\n`,
    'core/kernel/semi-other.mjs': `export const x = "${raeaPath};local/foo";\n`,
    'core/kernel/space-core.mjs': `export const x = "${raeaPath} core/kernel";\n`,
    'core/kernel/tab-core.mjs': `export const x = "${raeaPath}\tcore/kernel";\n`,
    'core/kernel/shell-and.mjs': `export const x = "${raeaPath} && node tools/run.mjs";\n`,
    'core/kernel/shell-flag.mjs': `export const x = "${raeaPath} --out dist/out";\n`,
    'core/kernel/template-cmd.mjs': `export const x = \`${raeaPath} --check core/kernel\`;\n`,
    'core/kernel/paren.mjs': `export const x = "${raeaPath})foo/bar";\n`,
    'core/kernel/bracket.mjs': `export const x = "${raeaPath}]foo/bar";\n`,
    'core/kernel/brace.mjs': `export const x = "${raeaPath}}foo/bar";\n`,
    'core/kernel/gt.mjs': `export const x = "${raeaPath}>foo/bar";\n`,
    'core/kernel/squote.mjs': `export const x = "${raeaPath}'foo/bar";\n`,
    'core/kernel/dquote.mjs': `export const x = '${raeaPath}"foo/bar';\n`,
    'core/kernel/bquote.mjs': `export const x = "${raeaPath}\`foo/bar";\n`,
    'core/kernel/comma-https.mjs': `export const x = "${raeaPath},https://example.com";\n`,
    'core/kernel/comma-http.mjs': `export const x = "${raeaPath},http://example.com/a";\n`,
    'core/kernel/comma-file-url.mjs': `export const x = "${raeaPath},file:///tmp/a";\n`,
    'core/kernel/comma-double-slash.mjs': `export const x = "${raeaPath},foo//bar";\n`,
    'core/kernel/comma-trailing-slash.mjs': `export const x = "${raeaPath},foo/";\n`,
    'core/kernel/comma-semi-tail.mjs': `export const x = "${raeaPath},foo/bar;core/kernel";\n`,
    'core/kernel/comment-line.mjs': `// don't,${raeaPath},foo/bar'\nexport const ok = 1;\n`,
    'core/kernel/comment-block.mjs': `/* don't,${raeaPath},foo/bar' */\nexport const ok = 1;\n`,
    'core/kernel/comment-yaml.yaml': `# don't,${raeaPath},foo/bar'\nok: true\n`,
    'core/kernel/comment-py.py': `# don't,${raeaPath},foo/bar'\nOK = 1\n`,
    'core/kernel/unquoted-apostrophe.yaml': `note: don't,${raeaPath},foo/bar'\n`,
  };
  writeFixtures(root, cases);
  const { problems } = checkArchitecture(root, { releaseOss: true, python: false });
  const findings = problems.filter((p) => p.rule === 'oss-fsl-boundary');
  assert.deepEqual(findings.map((p) => p.file).sort(), Object.keys(cases).sort());
  for (const finding of findings) assert.match(finding.message, /第 1 行/);
});

test('P1-2 回归：Git 仓模式严格基于同一跟踪快照，未跟踪文件/目录/symlink 与 120000 跟踪 symlink 不翻转门禁', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-p1-2-git-snapshot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raeaPath = ['packages', 'raea'].join('/');
  runGit(root, ['init', '-q']);
  writeFixtures(root, {
    'core/kernel/allow-sibling.yaml': `---\nsource: "${raeaPath},tools/sibling (1)+.mjs"\n`,
    'core/kernel/allow-nonroot.yaml': `---\nsource: "${raeaPath},untrackeddir/file.mjs"\n`,
    'core/kernel/block-missing.yaml': `---\nsource: "${raeaPath},tools/untracked.mjs"\n`,
    'core/kernel/block-link.yaml': `---\nsource: "${raeaPath},tools/linked.mjs"\n`,
    'packages/raea,tools/sibling (1)+.mjs': '',
    'tools/real.mjs': '',
  });
  runGit(root, ['add', '.']);
  runGit(root, [
    '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@users.noreply.github.com',
    '-c', 'commit.gpgsign=false',
    '-c', 'tag.gpgsign=false',
    'commit', '-qm', 'base',
  ]);
  const baseTree = runGit(root, ['write-tree']);
  const scanFindings = () => checkArchitecture(root, { releaseOss: true, python: false }).problems
    .filter((p) => p.rule === 'oss-fsl-boundary')
    .map((p) => p.file)
    .sort();
  const expected = ['core/kernel/block-link.yaml', 'core/kernel/block-missing.yaml'];
  assert.deepEqual(scanFindings(), expected);

  // 1) 工作区新增未跟踪同名文件：git write-tree 未变，不得把 allow-sibling 翻转为违规
  writeFixtures(root, { 'tools/sibling (1)+.mjs': '' });
  assert.equal(runGit(root, ['write-tree']), baseTree);
  assert.deepEqual(scanFindings(), expected);

  // 2) 工作区新增未跟踪顶层目录：git write-tree 未变，不得把 allow-nonroot 翻转为违规
  writeFixtures(root, { 'untrackeddir/item.mjs': '' });
  assert.equal(runGit(root, ['write-tree']), baseTree);
  assert.deepEqual(scanFindings(), expected);

  // 3) 工作区新增未跟踪兄弟文件：git write-tree 未变，不得把 block-missing 静默放行
  writeFixtures(root, { 'packages/raea,tools/untracked.mjs': '' });
  assert.equal(runGit(root, ['write-tree']), baseTree);
  assert.deepEqual(scanFindings(), expected);

  // 4) 工作区新增未跟踪 symlink 指向真实文件：git write-tree 未变，不得把 block-link 静默放行
  symlinkSync(join(root, 'tools/real.mjs'), join(root, 'packages/raea,tools/linked.mjs'));
  assert.equal(runGit(root, ['write-tree']), baseTree);
  assert.deepEqual(scanFindings(), expected);

  // 5) 即使将 symlink 以 mode 120000 纳入 Git 跟踪，模式校验仍必须排除之，block-link 继续拦截
  const linkBlob = runGit(root, ['hash-object', '-w', '--stdin'], '../../tools/real.mjs');
  runGit(root, ['update-index', '--add', '--cacheinfo', `120000,${linkBlob},packages/raea,tools/linked.mjs`]);
  assert.match(runGit(root, ['ls-files', '-s', '--', 'packages/raea,tools/linked.mjs']), /^120000 /);
  assert.deepEqual(scanFindings(), expected);
});

test('P1-2 回归：非 Git 夹具回退路径用 lstatSync 拒绝叶节点与中间段 symlink 放行', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'beiming-p1-2-nogit-symlink-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raeaPath = ['packages', 'raea'].join('/');
  writeFixtures(root, {
    'tools/real.mjs': '',
    'docs/guide.md': '',
    'other/real.mjs': '',
    'packages/raea,tools/real-sibling.mjs': '',
    'core/kernel/allow-real.yaml': `---\nsource: "${raeaPath},tools/real-sibling.mjs"\n`,
    'core/kernel/block-leaf-link.yaml': `---\nsource: "${raeaPath},tools/leaf-link.mjs"\n`,
    'core/kernel/block-dir-link.yaml': `---\nsource: "${raeaPath},docs/real.mjs"\n`,
  });
  symlinkSync(join(root, 'tools/real.mjs'), join(root, 'packages/raea,tools/leaf-link.mjs'));
  symlinkSync(join(root, 'other'), join(root, 'packages/raea,docs'), process.platform === 'win32' ? 'junction' : 'dir');
  const { problems } = checkArchitecture(root, { releaseOss: true, python: false });
  const findings = problems.filter((p) => p.rule === 'oss-fsl-boundary').map((p) => p.file).sort();
  assert.deepEqual(findings, ['core/kernel/block-dir-link.yaml', 'core/kernel/block-leaf-link.yaml']);
});

test('真实仓库 packages/forma 与 core 在 release-oss 下零违规', () => {
  const result = checkArchitecture(REPO_ROOT, { releaseOss: true });
  assert.equal(result.ok, true, JSON.stringify(result.problems, null, 2));
  assert.ok(result.scannedFiles > 0, '真实仓库扫描文件数应大于 0');
});
