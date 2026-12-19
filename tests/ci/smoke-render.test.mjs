// tests/ci/smoke-render.mjs 的命令行约定（不真出片）：--help 与 --plan 没有副作用、参数错误 exit 2、环境不全时出片前就 exit 3，
// 以及画面与色彩判定的纯函数。真正的出片由 CI 的 smoke-render job 跑（本机复现见 tests/ci/README.md）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { notBlank, isBt709Tv, explainFailure, PHASES, DEFAULT_PARALLEL, DEFAULT_GOLDEN_JOBS, MAX_GOLDEN_JOBS, normalizeParallelArgv, buildExecutionUnits, runPhaseSchedule } from './smoke-render.mjs';
import { runNode, REPO } from './helpers.mjs';

const TOOL = path.join(REPO, 'tests/ci/smoke-render.mjs');
const smokeFilms = () => (fs.existsSync(path.join(REPO, 'films')) ? fs.readdirSync(path.join(REPO, 'films')).filter(d => d.startsWith('ci-smoke-')) : []);
const tmpOut = () => path.join(fs.realpathSync(os.tmpdir()), `bm-smoke-${process.pid}-${Math.random().toString(36).slice(2)}`);

test('--help 只打印用法、exit 0', async () => {
  const r = await runNode(TOOL, ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /用法：node tests\/ci\/smoke-render\.mjs/);
  assert.match(r.stdout, /b-render/);
  assert.match(r.stdout, /d-render/);
  assert.match(r.stdout, /--golden-jobs/);
});

test('参数错误 exit 2，信封里写明原因', async () => {
  const cases = [
    [['--only', 'x'], /不认识的阶段/],
    [['--size-a', '385x208'], /偶数/],
    [['--size-c', '8x8'], /≥16/],
    [['--golden', 'maybe'], /auto、compare、capture、off/],
    [['--nope'], /不认识的选项 --nope/],
  ];
  for (const [args, re] of cases) {
    const r = await runNode(TOOL, [...args, '--json']);
    assert.equal(r.code, 2, `${args.join(' ')}：${r.stderr}`);
    assert.match(r.json.error.code, /^usage\./);
    assert.match(r.json.error.message, re);
  }
  for (const mode of ['compare', 'capture']) {
    const nonSoftware = await runNode(TOOL, ['--golden', mode, '--json'], { env: { BEIMING_ANGLE: 'metal' } });
    assert.equal(nonSoftware.code, 2, `--golden ${mode} 非软件渲染无 --platform 应 exit 2`);
    assert.match(nonSoftware.json.error.message, /--platform/);
    assert.match(nonSoftware.json.error.message, /darwin-metal/);
  }
});

test('--plan：列出每段的命令，不建作品、不建输出目录', async () => {
  const out = tmpOut(), before = smokeFilms();
  const r = await runNode(TOOL, ['--plan', '--out', out, '--json'], { env: { BEIMING_ANGLE: 'swiftshader', R3D_BIN: '', BEIMING_PT_BIN: '' } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.phases.map(p => p.id), ['a', 'c', 'b', 'b-render', 'd-render', 'beiming', 'golden']);
  assert.match(r.json.phases[0].commands.join('\n'), /node tools\/new-film\.mjs a ci-smoke-a-[0-9a-f]{6}/);
  assert.match(r.json.phases[3].commands[0], /跳过：没有设 R3D_BIN/);
  assert.match(r.json.phases[4].commands[0], /跳过：软件渲染模式/);
  assert.match(r.json.phases[6].commands[0], /tests\/golden\/(darwin|linux|win)-swiftshader\/manifest\.json/);
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(smokeFilms(), before);
  const gpu = await runNode(TOOL, ['--plan', '--only', 'golden', '--json'], { env: { BEIMING_ANGLE: 'metal' } });
  assert.match(gpu.json.phases[0].commands[0], /跳过：不是软件渲染/);
  const linux = await runNode(TOOL, ['--plan', '--only', 'golden', '--platform', 'linux-swiftshader', '--json'], { env: { BEIMING_ANGLE: 'swiftshader' } });
  assert.equal(linux.code, 0, linux.stderr);
  assert.equal(linux.json.goldenJobs, DEFAULT_GOLDEN_JOBS);
  assert.match(linux.json.phases[0].commands[0], /tests\/golden\/linux-swiftshader\/manifest\.json 存在：node tools\/baseline\/golden\.mjs compare --set ci --platform linux-swiftshader --jobs 2/);
  const linux4 = await runNode(TOOL, ['--plan', '--only', 'golden', '--golden-jobs', '4', '--platform', 'linux-swiftshader', '--json'], { env: { BEIMING_ANGLE: 'swiftshader' } });
  assert.equal(linux4.code, 0, linux4.stderr);
  assert.equal(linux4.json.goldenJobs, 4);
  assert.match(linux4.json.phases[0].commands[0], /node tools\/baseline\/golden\.mjs compare --set ci --platform linux-swiftshader --jobs 4/);
});

test('golden 阶段（I2）：缺失跳过、显式 capture、已有清单走 compare，且破损/候选/悬空链接均 fail-closed', async () => {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-smoke-i2-')));
  try {
    const toolDir = path.join(sandbox, 'tools/baseline');
    fs.mkdirSync(toolDir, { recursive: true });
    const logFile = path.join(sandbox, 'golden-calls.log');
    // 桩 golden.mjs：按真实 golden.mjs 的协议区分 candidate/approved/破损清单，并记录每次调用
    fs.writeFileSync(path.join(toolDir, 'golden.mjs'), [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const args = process.argv.slice(2);',
      "if (args.includes('--help')) { process.stdout.write('--platform --frame-timeout --jobs\\n'); process.exit(0); }",
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');`,
      "const pi = args.indexOf('--platform');",
      "const pk = pi >= 0 ? args[pi + 1] : 'linux-swiftshader';",
      "const mf = path.join(process.cwd(), 'tests/golden', pk, 'manifest.json');",
      "if (args[0] === 'capture') {",
      '  let existing = null;',
      "  try { existing = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { existing = null; }",
      "  if (existing?.sets?.ci && existing.sets.ci.status !== 'candidate') {",
      "    process.stdout.write(JSON.stringify({ ok: true, exitCode: 0, warnings: ['ci：' + pk + ' 已有经审批的基线，capture 不覆盖'], data: [{ set: 'ci', candidate: false }] }) + '\\n');",
      '    process.exit(0);',
      '  }',
      '  fs.mkdirSync(path.dirname(mf), { recursive: true });',
      "  fs.writeFileSync(mf, JSON.stringify({ platformKey: pk, sets: { ci: { status: 'candidate' } } }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ ok: true, exitCode: 0, warnings: [], data: [{ set: 'ci', candidate: true }] }) + '\\n');",
      '  process.exit(0);',
      '}',
      "if (args[0] === 'compare') {",
      '  let doc;',
      "  try { doc = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (e) {",
      "    process.stdout.write(JSON.stringify({ ok: false, exitCode: 4, error: { code: 'contract.bad-manifest', message: '清单读不出来：' + e.message, hint: '用 git checkout 还原' } }) + '\\n');",
      '    process.exit(4);',
      '  }',
      "  if (doc?.sets?.ci?.status === 'candidate') {",
      "    process.stdout.write(JSON.stringify({ ok: false, exitCode: 3, error: { code: 'env.no-baseline', message: '只有待审批的候选', hint: '先用 golden approve 转正' } }) + '\\n');",
      '    process.exit(3);',
      '  }',
      "  if (doc?.sets?.ci?.mismatch) {",
      "    process.stdout.write(JSON.stringify({ ok: false, exitCode: 4, error: { code: 'contract.golden-mismatch', message: '与基线不一致', hint: '走基线更新' } }) + '\\n');",
      '    process.exit(4);',
      '  }',
      "  process.stdout.write(JSON.stringify({ ok: true, exitCode: 0, data: [] }) + '\\n');",
      '  process.exit(0);',
      '}',
      'process.exit(99);',
    ].join('\n') + '\n');

    const env = { BEIMING_ANGLE: 'swiftshader' };
    const mfPath = path.join(sandbox, 'tests/golden/linux-swiftshader/manifest.json');

    // --golden off：--plan 与实际运行都不包含 golden 阶段
    const planOff = await runNode(TOOL, ['--plan', '--only', 'golden', '--golden', 'off', '--root', sandbox, '--platform', 'linux-swiftshader', '--json'], { env });
    assert.equal(planOff.code, 0, planOff.stderr);
    assert.deepEqual(planOff.json.phases, []);
    const runOff = await runNode(TOOL, ['--only', 'golden', '--golden', 'off', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-off'), '--json'], { env });
    assert.equal(runOff.code, 0, runOff.stderr);
    assert.deepEqual(runOff.json.phases, []);

    const planMiss = await runNode(TOOL, ['--plan', '--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--json'], { env });
    assert.equal(planMiss.code, 0, planMiss.stderr);
    assert.match(planMiss.json.phases[0].commands[0], /跳过：缺少 tests\/golden\/linux-swiftshader\/manifest\.json/);

    const planCap = await runNode(TOOL, ['--plan', '--only', 'golden', '--golden', 'capture', '--golden-jobs', '4', '--root', sandbox, '--platform', 'linux-swiftshader', '--json'], { env });
    assert.equal(planCap.code, 0, planCap.stderr);
    assert.equal(planCap.json.goldenJobs, 4);
    assert.match(planCap.json.phases[0].commands[0], /node tools\/baseline\/golden\.mjs capture --set ci --platform linux-swiftshader --jobs 4/);

    // 1. 清单缺失 + auto（默认）：直接跳过，不调用 golden.mjs，也不写出 manifest.json
    const autoMiss = await runNode(TOOL, ['--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-auto-missing'), '--json'], { env });
    assert.equal(autoMiss.code, 0, autoMiss.stderr);
    assert.equal(autoMiss.json.phases[0].status, 'skip');
    assert.equal(autoMiss.json.phases[0].details.mode, 'skip');
    assert.match(autoMiss.json.phases[0].reason, /缺少 tests\/golden\/linux-swiftshader\/manifest\.json/);
    assert.match(autoMiss.json.phases[0].reason, /--golden capture/);
    assert.equal(fs.existsSync(logFile), false, 'auto 缺失清单时不得触发 golden.mjs 采集');
    assert.equal(fs.existsSync(mfPath), false);

    // 2. 清单缺失 + --golden compare：仍然以 exit 4（GOLDEN_MISSING）严格失败
    const cmpMiss = await runNode(TOOL, ['--only', 'golden', '--golden', 'compare', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-cmp-miss'), '--json'], { env });
    assert.equal(cmpMiss.code, 4, cmpMiss.stderr);
    assert.match(cmpMiss.json.phases[0].reason, /没有 tests\/golden\/linux-swiftshader\/manifest\.json/);
    assert.equal(fs.existsSync(logFile), false);

    // 3. 清单缺失 + 显式 --golden capture：正常执行采集并复制到 golden-capture
    const outCap = path.join(sandbox, 'out-cap');
    const cap = await runNode(TOOL, ['--only', 'golden', '--golden', 'capture', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', outCap, '--json'], { env });
    assert.equal(cap.code, 0, cap.stderr);
    assert.equal(cap.json.phases[0].status, 'warn');
    assert.equal(cap.json.phases[0].details.mode, 'capture');
    assert.equal(fs.existsSync(path.join(outCap, 'golden-capture/tests/golden/linux-swiftshader/manifest.json')), true);

    // 4. 清单存在但仍为 candidate + auto：必须 fail-closed 返回 exit 3，不跳过、不误报「像素有变化」
    const autoCand = await runNode(TOOL, ['--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-cand'), '--json'], { env });
    assert.equal(autoCand.code, 3, autoCand.stderr);
    assert.equal(autoCand.json.phases[0].status, 'fail');
    assert.match(autoCand.json.phases[0].reason, /只有待审批的候选/);
    assert.match(autoCand.json.phases[0].reason, /golden approve/);
    assert.doesNotMatch(autoCand.json.phases[0].reason, /像素有变化/);

    // 5. 清单破损（非 JSON）+ auto：必须 fail-closed 返回 exit 4，不误报「像素有变化」
    fs.writeFileSync(mfPath, '{broken json');
    const autoBad = await runNode(TOOL, ['--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-bad'), '--json'], { env });
    assert.equal(autoBad.code, 4, autoBad.stderr);
    assert.equal(autoBad.json.phases[0].status, 'fail');
    assert.match(autoBad.json.phases[0].reason, /清单读不出来/);
    assert.doesNotMatch(autoBad.json.phases[0].reason, /像素有变化/);

    // 6. 像素不一致（contract.golden-mismatch）+ auto：返回 exit 4 并保留「像素有变化」指引
    fs.writeFileSync(mfPath, JSON.stringify({ platformKey: 'linux-swiftshader', sets: { ci: { mismatch: true } } }) + '\n');
    const autoDiff = await runNode(TOOL, ['--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-diff'), '--json'], { env });
    assert.equal(autoDiff.code, 4, autoDiff.stderr);
    assert.match(autoDiff.json.phases[0].reason, /像素有变化/);

    // 7. 清单已转正 + auto（默认）：切到 compare 且通过，默认透传 --jobs 2；显式 --golden-jobs 4 透传 --jobs 4
    fs.writeFileSync(mfPath, JSON.stringify({ platformKey: 'linux-swiftshader', sets: { ci: { approval: { by: 'tester' } } } }) + '\n');
    const autoHit = await runNode(TOOL, ['--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-auto-hit'), '--json'], { env });
    assert.equal(autoHit.code, 0, autoHit.stderr);
    assert.equal(autoHit.json.phases[0].status, 'pass');
    assert.equal(autoHit.json.phases[0].details.mode, 'compare');
    assert.equal(autoHit.json.goldenJobs, 2);

    const autoHit4 = await runNode(TOOL, ['--only', 'golden', '--golden-jobs', '4', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-auto-hit4'), '--json'], { env });
    assert.equal(autoHit4.code, 0, autoHit4.stderr);
    assert.equal(autoHit4.json.phases[0].status, 'pass');
    assert.equal(autoHit4.json.goldenJobs, 4);

    // 8. 已有已审批基线再跑 --golden capture --golden-jobs 4：透传 --jobs 4 且不得拷贝旧清单
    const outCapExisting = path.join(sandbox, 'out-cap-existing');
    const capExisting = await runNode(TOOL, ['--only', 'golden', '--golden', 'capture', '--golden-jobs', '4', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', outCapExisting, '--json'], { env });
    assert.equal(capExisting.code, 0, capExisting.stderr);
    assert.equal(capExisting.json.phases[0].status, 'warn');
    assert.match(capExisting.json.phases[0].reason, /未写出新的待审批候选/);
    assert.match(capExisting.json.phases[0].reason, /golden update/);
    assert.equal(fs.existsSync(path.join(outCapExisting, 'golden-capture')), false);

    // 9. 悬空符号链接 + auto：视为路径存在并交 compare fail-closed，不得静默跳过
    fs.rmSync(mfPath, { force: true });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(sandbox, 'missing-target.json'), mfPath);
      symlinkCreated = true;
    } catch (e) {
      if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
    }
    if (symlinkCreated) {
      const autoDangling = await runNode(TOOL, ['--only', 'golden', '--root', sandbox, '--platform', 'linux-swiftshader', '--out', path.join(sandbox, 'out-dangling'), '--json'], { env });
      assert.equal(autoDangling.code, 4, autoDangling.stderr);
      assert.equal(autoDangling.json.phases[0].status, 'fail');
      assert.equal(autoDangling.json.phases[0].details.mode, 'compare');
    }

    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(calls[0][0], 'capture');
    assert.equal(calls[0][calls[0].indexOf('--jobs') + 1], '2');
    assert.equal(calls[1][0], 'compare');
    assert.equal(calls[1][calls[1].indexOf('--jobs') + 1], '2');
    assert.ok(calls.some(c => c[0] === 'compare' && c[c.indexOf('--jobs') + 1] === '4'), 'compare 须透传 --golden-jobs 4 为 --jobs 4');
    assert.ok(calls.some(c => c[0] === 'capture' && c[c.indexOf('--jobs') + 1] === '4'), 'capture 须透传 --golden-jobs 4 为 --jobs 4');
    assert.equal(calls[calls.length - 1][0], symlinkCreated ? 'compare' : 'capture');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('--golden-jobs：默认 2、仅接受 1..16 整数；0 / 负数 / 超上界 17 / 小数 / 非数字 / 缺值均 Fail-Closed 退出 2', async () => {
  assert.equal(DEFAULT_GOLDEN_JOBS, 2);
  assert.equal(MAX_GOLDEN_JOBS, 16);
  for (const ok of [1, 16]) {
    const r = await runNode(TOOL, ['--golden-jobs', String(ok), '--plan', '--only', 'golden', '--json'], { env: { BEIMING_ANGLE: 'swiftshader' } });
    assert.equal(r.code, 0, `--golden-jobs ${ok} 应放行：${r.stderr}`);
    assert.equal(r.json.goldenJobs, ok);
  }
  for (const bad of [['--golden-jobs', '0'], ['--golden-jobs', '-1'], ['--golden-jobs', '17'], ['--golden-jobs', '999'], ['--golden-jobs=17'], ['--golden-jobs', 'abc'], ['--golden-jobs', '1.5'], ['--golden-jobs=0'], ['--golden-jobs']]) {
    const r = await runNode(TOOL, [...bad, '--plan', '--only', 'golden', '--json']);
    assert.equal(r.code, 2, `${bad.join(' ')} 应 exit 2：${r.stderr}`);
    assert.match(r.json.error.code, /^usage\./);
  }
});

test('环境不全：出片前就 exit 3，列出哪一段缺什么，不留临时作品', async () => {
  const out = tmpOut(), before = smokeFilms();
  const r = await runNode(TOOL, ['--only', 'a', '--python', path.join(out, 'no-python'), '--out', out, '--json']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.error.code, 'ENV_MISSING');
  assert.match(r.json.error.message, /a 需要 python/);
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(smokeFilms(), before);
});

test('notBlank：黑屏、纯色判为空，正常画面不判空', () => {
  assert.equal(notBlank({ ymin: 0, ylow: 0, yavg: 0, yhigh: 0, ymax: 0 }), false);
  assert.equal(notBlank({ ymin: 120, ylow: 128, yavg: 128, yhigh: 130, ymax: 140 }), false);
  assert.equal(notBlank({ ymin: 16, ylow: 95, yavg: 140, yhigh: 188, ymax: 255 }), true);
  assert.equal(notBlank({ ymin: null, ylow: null, yavg: null, yhigh: null, ymax: null }), false);
});

test('isBt709Tv：四项标注齐全且是有限范围才算', () => {
  assert.equal(isBt709Tv({ range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' }), true);
  assert.equal(isBt709Tv({ range: 'pc', space: 'bt709', primaries: 'bt709', transfer: 'bt709' }), false);
  assert.equal(isBt709Tv({ range: 'tv', space: 'bt470bg', primaries: null, transfer: null }), false);
  assert.equal(isBt709Tv(null), false);
});

test('explainFailure：从子命令输出里挑出根因那一行', () => {
  const out = [
    '▶ 4/7 逐帧', '渲染失败： 第 2 段第 36 帧（t=1.5000s）render 出错：page.evaluate: Error: 故意改坏的 render',
    'node:internal/errors:985', '  const err = new Error(message);', '        ^', 'Error: Command failed: node engine/render/video.mjs …',
    '    at genericNodeError (node:internal/errors:985:15)', '  status: 1,', '}', 'Node.js v24.13.1',
  ].join('\n');
  assert.equal(explainFailure(out), '渲染失败： 第 2 段第 36 帧（t=1.5000s）render 出错：page.evaluate: Error: 故意改坏的 render');
  assert.equal(explainFailure('x\n    at f (a.js:1:1)\nTypeError: boom\nNode.js v24.13.1'), 'TypeError: boom');
  assert.equal(explainFailure('a\nb\nc\nd'), 'b / c / d');
});

test('--parallel / -j：支持默认并发 2、显式数值与串行退路 1，非法值 exit 2', async () => {
  assert.equal(DEFAULT_PARALLEL, 2);
  assert.deepEqual(normalizeParallelArgv(['--parallel', '--plan']), ['--parallel', '2', '--plan']);
  assert.deepEqual(normalizeParallelArgv(['-j', '--json']), ['-j', '2', '--json']);
  assert.deepEqual(normalizeParallelArgv(['--parallel', '1']), ['--parallel', '1']);
  assert.deepEqual(normalizeParallelArgv(['--parallel', '-1']), ['--parallel', '-1']);
  assert.deepEqual(normalizeParallelArgv(['--', '--parallel']), ['--', '--parallel']);
  // 带值选项后的 -j / --parallel / -- 属于前驱选项的值，不得误判为独立 flag 或截断后续展开
  assert.deepEqual(normalizeParallelArgv(['--out', '-j', '--plan']), ['--out', '-j', '--plan']);
  assert.deepEqual(normalizeParallelArgv(['--out', '--parallel', '--plan']), ['--out', '--parallel', '--plan']);
  assert.deepEqual(normalizeParallelArgv(['--only', '-j', '--parallel', '--plan']), ['--only', '-j', '--parallel', '2', '--plan']);
  assert.deepEqual(normalizeParallelArgv(['--out=-j', '--parallel', '--plan']), ['--out=-j', '--parallel', '2', '--plan']);
  assert.deepEqual(normalizeParallelArgv(['--out', '--', '--parallel']), ['--out', '--', '--parallel', '2']);

  const outDashJ = await runNode(TOOL, ['--out', '-j', '--plan', '--json'], { env: { BEIMING_ANGLE: 'swiftshader' } });
  assert.equal(outDashJ.code, 0, `--out -j 不应被误展开为多余位置参数：${outDashJ.stderr}`);
  assert.equal(outDashJ.json.parallel, 2);
  const onlyDashJ = await runNode(TOOL, ['--only', '-j', '--plan', '--json'], { env: { BEIMING_ANGLE: 'swiftshader' } });
  assert.equal(onlyDashJ.code, 2);
  assert.match(onlyDashJ.json.error.message, /不认识的阶段「-j」/);

  const help = await runNode(TOOL, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--parallel, -j/);

  for (const [args, want] of [
    [['--plan', '--json'], 2],
    [['--plan', '--parallel', '--json'], 2],
    [['--plan', '--parallel', '2', '--json'], 2],
    [['--plan', '--parallel=3', '--json'], 3],
    [['--plan', '-j', '1', '--json'], 1],
  ]) {
    const r = await runNode(TOOL, args, { env: { BEIMING_ANGLE: 'swiftshader' } });
    assert.equal(r.code, 0, `${args.join(' ')}：${r.stderr}`);
    assert.equal(r.json.parallel, want, `${args.join(' ')} 并发度不符`);
    assert.deepEqual(r.json.phases.map(p => p.id), PHASES, `${args.join(' ')} 阶段输出必须保持规范序`);
  }

  for (const bad of [['--parallel', '0'], ['--parallel', '-1'], ['--parallel', 'abc'], ['--parallel=0'], ['-j', '0']]) {
    const r = await runNode(TOOL, [...bad, '--plan', '--json']);
    assert.equal(r.code, 2, `${bad.join(' ')} 应 exit 2`);
    assert.match(r.json.error.code, /^usage\./);
  }
});

test('runPhaseSchedule：真并发不超过上限、严格保 b -> b-render 顺序、规范 PHASES 序输出且单阶段失败隔离不吞错', async () => {
  // 1) buildExecutionUnits：b 与 b-render 同在时编入同一串行链；缺其一时各自成单元素单元；parallel=1 保原序
  const unitsPar = buildExecutionUnits(PHASES, { parallel: 2 });
  assert.ok(unitsPar.some(u => u.length === 2 && u[0] === 'b' && u[1] === 'b-render'), 'b 与 b-render 必须编在同一串行单元');
  assert.deepEqual(unitsPar.flat().sort(), [...PHASES].sort());
  assert.deepEqual(buildExecutionUnits(['b-render', 'beiming'], { parallel: 2 }).map(u => u.join(',')).sort(), ['b-render', 'beiming']);
  assert.deepEqual(buildExecutionUnits(PHASES, { parallel: 1 }), [['a'], ['c'], ['b', 'b-render'], ['d-render'], ['beiming'], ['golden']]);

  // 2) 握手屏障验证真并发（零墙钟上界断言）：首批进入的 2 个独立阶段互相放行，且最大并发数恰为 2、b 一定先于 b-render 完成
  let active = 0;
  let maxActive = 0;
  const started = [];
  const finished = [];
  let releasePair;
  const bothEntered = new Promise(r => { releasePair = r; });
  let enteredCount = 0;

  const out = await runPhaseSchedule(PHASES, async id => {
    active++;
    if (active > maxActive) maxActive = active;
    started.push(id);
    if (enteredCount < 2) {
      enteredCount++;
      if (enteredCount === 2) releasePair();
      else await bothEntered;
    } else {
      await Promise.resolve();
    }
    if (id === 'b-render') {
      assert.ok(finished.includes('b'), 'b-render 启动与完成必须在 b 完成之后');
    }
    finished.push(id);
    active--;
    return { id, status: 'pass' };
  }, { parallel: 2 });

  assert.equal(maxActive, 2, 'parallel=2 时独立阶段必须真正并发且不超过并发上限 2');
  assert.ok(finished.indexOf('b') < started.indexOf('b-render'), 'b 必须在 b-render 启动前完成');
  assert.deepEqual(out.map(p => p.id), PHASES, '返回结果必须严格按规范 PHASES 顺序排列');

  // 3) 高并发（parallel=4）下同样严格保 b -> b-render 顺序
  const events4 = [];
  const out4 = await runPhaseSchedule(['b', 'b-render', 'a', 'c', 'beiming'], async id => {
    events4.push(`start:${id}`);
    await Promise.resolve();
    events4.push(`end:${id}`);
    return { id };
  }, { parallel: 4 });
  assert.ok(events4.indexOf('end:b') < events4.indexOf('start:b-render'), 'parallel=4 下 b 仍必须在 b-render 启动前完成');
  assert.deepEqual(out4.map(p => p.id), ['b', 'b-render', 'a', 'c', 'beiming']);

  // 4) 单阶段失败隔离：其他阶段照常完成，且错误绝不被吞掉
  const ran = [];
  await assert.rejects(
    runPhaseSchedule(['a', 'c', 'beiming'], async id => {
      ran.push(id);
      await Promise.resolve();
      if (id === 'c') throw new Error('phase-c-boom');
      return { id, status: 'pass' };
    }, { parallel: 2 }),
    /phase-c-boom/,
  );
  assert.deepEqual(ran.sort(), ['a', 'beiming', 'c'], '单阶段抛错不得中断其余独立阶段完成');
});
