// tools/qa 的 projection 组：读多视角投射绘制的质检记录 projection.json，判溢色、接缝、覆盖、多视角复核；以及接进命令行与 report。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmp, cleanup, writeJson, qa, check } from './helpers.mjs';
import { runProjectionFromJson } from '../../tools/qa/checks/projection.mjs';
import { GEOMETRY_FORMAT } from '../../tools/qa/lib/geometry.mjs';

after(cleanup);

const dir = tmp();
let n = 0;
const profile = { projection: { maxBleedShare: 0.05, minCoverage: 0.88, minSeamEdges: 20, maxSeamContrast: 1.35, maxMae: 24, minSupport: 0.25 } };
const view = (v, carved) => ({ view: v, decision: 'accept', observed: 2304, carved, masked: 0, dropShare: carved / 2304, badParts: [] });

// 光晕场景：视角 1 有八分之一的观测是轮廓溢色
const R1 = () => ({ version: 1,
  gate: { decision: 'accept', outlierViews: [], views: [view(0, 0), view(1, 288)] },
  critic: { score: 99, verdict: 'pass', parts: {}, metrics: { coverage: 1, seamContrast: 1.1, seamEdges: 48 }, actions: [] },
  validation: null });
// 离群视角场景：部件 1 各视角对不上，表面没画满
const R2 = () => ({ version: 1,
  gate: { decision: 'accept', outlierViews: [], views: [view(0, 0), view(1, 0)] },
  critic: { score: 70, verdict: 'retry', parts: {}, metrics: { coverage: 0.8333333333333334, seamContrast: 1.6, seamEdges: 40 }, actions: [] },
  validation: { support: 0.917729, mae: 24.990483, lowBandMae: 25.046602, highBandMae: 0.148796, highBandCorrelation: 0.997525,
    parts: [{ part: 0, samples: 408, support: 0.973747, mae: 0.585937 }, { part: 1, samples: 384, support: 0.864865, mae: 50.920313 }] } });

const file = doc => writeJson(path.join(dir, `p${n++}.json`), doc);
const run = (doc, p = profile) => runProjectionFromJson({ projectionFile: file(doc), profile: p, root: dir });
const byId = r => Object.fromEntries(r.checks.map(c => [c.id.split('.')[1], c]));

test('R1：溢色超过上限的视角逐个列出；没有多视角复核时记为没执行', () => {
  const r = run(R1());
  assert.deepEqual(r.checks.map(c => c.id), ['projection.bleed', 'projection.seam', 'projection.coverage', 'projection.fidelity']);
  const c = byId(r);
  assert.equal(c.bleed.status, 'fail');
  assert.equal(c.bleed.value, 0.125);
  assert.deepEqual(c.bleed.evidence, { observed: 4608, carved: 288, views: 2, share: 0.0625 });
  assert.deepEqual(c.bleed.expected, { max: 0.05 });
  assert.deepEqual(c.bleed.findings.map(f => f.key), ['view-1']);
  assert.equal(c.bleed.findings[0].message, '视角 1 有 12.5% 的观测是轮廓溢色，超过 5.0%');
  assert.equal(c.seam.status, 'pass');
  assert.equal(c.coverage.status, 'pass');
  assert.equal(c.fidelity.status, 'warn');
  assert.deepEqual(c.fidelity.findings.map(f => f.key), ['not-run']);
  assert.equal(c.fidelity.evidence.notRun, true);
  assert.deepEqual(r.summary, { file: `p${n - 1}.json`, decision: 'accept', score: 99, verdict: 'pass' });
});

test('R2：接缝记注意、覆盖不够不通过、只有对不上的部件记注意', () => {
  const c = byId(run(R2()));
  assert.equal(c.bleed.status, 'pass');
  assert.equal(c.bleed.value, 0);
  assert.equal(c.seam.status, 'warn');
  assert.equal(c.seam.evidence.edges, 40);
  assert.equal(c.coverage.status, 'fail');
  assert.equal(c.coverage.value, 0.8333333333333334);
  assert.equal(c.coverage.findings[0].message, '已绘制表面 83.3%，低于 88%');
  assert.equal(c.fidelity.status, 'warn');
  assert.equal(c.fidelity.value, 24.990483);
  assert.deepEqual(c.fidelity.findings.map(f => f.key), ['part-1']);
  assert.equal(c.fidelity.findings[0].message, '部件 1 各视角平均差 50.9（0–255），超过 24');
});

test('接缝边太少时不判接缝', () => {
  const doc = R2();
  doc.critic.metrics.seamEdges = 10;
  assert.equal(byId(run(doc)).seam.status, 'pass');
});

test('版本不对、档位缺键都是错误，不兜底', () => {
  assert.throws(() => run({ ...R1(), version: 2 }), /projection\.json 的版本不是 1/);
  assert.throws(() => run({ version: 1 }), { exitCode: 2, message: /projection\.json 缺 gate\.views 或 critic\.metrics/ });
  const { maxMae, ...rest } = profile.projection;
  assert.equal(maxMae, 24);
  assert.throws(() => run(R1(), { projection: rest }), /档位缺 projection\.maxMae/);
  assert.throws(() => runProjectionFromJson({ projectionFile: path.join(dir, 'missing.json'), profile }), /projection\.json 读不出来/);
});

test('每个阈值：刚好等于算通过，略超才记', () => {
  const at = (edit, id) => { const doc = R2(); doc.critic.metrics = { coverage: 1, seamContrast: 1, seamEdges: 40 }; doc.validation.parts[1].mae = 1; edit(doc); return byId(run(doc))[id]; };
  // 溢色：100 / 2000 正好是 0.05
  assert.equal(at(d => { d.gate.views[1] = { ...view(1, 100), observed: 2000 }; }, 'bleed').status, 'pass');
  assert.deepEqual(at(d => { d.gate.views[1] = { ...view(1, 101), observed: 2000 }; }, 'bleed').findings.map(f => f.key), ['view-1']);
  assert.equal(at(d => { d.critic.metrics.coverage = 0.88; }, 'coverage').status, 'pass');
  assert.equal(at(d => { d.critic.metrics.coverage = 0.8799; }, 'coverage').status, 'fail');
  assert.equal(at(d => { d.critic.metrics.seamContrast = 1.35; d.critic.metrics.seamEdges = 20; }, 'seam').status, 'pass');
  assert.equal(at(d => { d.critic.metrics.seamContrast = 1.36; d.critic.metrics.seamEdges = 20; }, 'seam').status, 'warn');
  assert.equal(at(d => { d.critic.metrics.seamContrast = 9; d.critic.metrics.seamEdges = 19; }, 'seam').status, 'pass');
  assert.equal(at(d => { d.validation.parts[1].mae = 24; }, 'fidelity').status, 'pass');
  assert.deepEqual(at(d => { d.validation.parts[1].mae = 24.01; }, 'fidelity').findings.map(f => f.key), ['part-1']);
  assert.equal(at(d => { d.validation.support = 0.25; }, 'fidelity').status, 'pass');
  const low = at(d => { d.validation.support = 0.2499; }, 'fidelity');
  assert.deepEqual(low.findings.map(f => f.key), ['support']);
  assert.equal(low.findings[0].message, '能互相对上的采样只有 25.0%，低于 25%');
});

test('溢色逐视角判：三个视角里一个超限，合起来不超限也不通过；值取最差的视角', () => {
  const doc = R1();
  doc.gate.views = [view(0, 0), view(1, 0), view(2, 288)];
  const c = byId(run(doc)).bleed;
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.findings.map(f => f.key), ['view-2']);
  assert.equal(c.value, 0.125);
  assert.equal(c.evidence.share, 288 / 6912);
  assert.ok(c.evidence.share < profile.projection.maxBleedShare);
});

test('没有采样的部件不判平均差（写成 JSON 是 null），有采样的照判', () => {
  const doc = R2();
  doc.critic.metrics = { coverage: 1, seamContrast: 1, seamEdges: 40 };
  doc.validation.parts = [{ part: 0, samples: 0, support: 0, mae: null }, { part: 1, samples: 0, support: 0, mae: 200 }, { part: 2, samples: 5, support: 1, mae: 3 }];
  assert.equal(byId(run(doc)).fidelity.status, 'pass');
  delete doc.validation.parts;
  assert.equal(byId(run(doc)).fidelity.status, 'pass');
});

test('记录里判定要用的数缺失、不是数或不合理时按用法错误退出，不判通过', () => {
  const bad = [
    [d => { delete d.critic.metrics.coverage; }, /critic\.metrics\.coverage/],
    [d => { d.critic.metrics.coverage = 'abc'; }, /critic\.metrics\.coverage/],
    [d => { d.critic.metrics.coverage = 5; }, /critic\.metrics\.coverage/],
    [d => { d.critic.metrics.coverage = -0.1; }, /critic\.metrics\.coverage/],
    [d => { d.critic.metrics = {}; }, /critic\.metrics\.coverage/],
    [d => { d.critic.metrics.seamContrast = null; }, /critic\.metrics\.seamContrast/],
    [d => { d.critic.metrics.seamEdges = 1.5; }, /critic\.metrics\.seamEdges/],
    [d => { d.gate.views = []; }, /至少要有一个视角/],
    [d => { d.gate.views[1] = null; }, /gate\.views\[1\]\.view/],
    [d => { d.gate.views[0].view = 'a'; }, /gate\.views\[0\]\.view/],
    [d => { d.gate.views[1].view = 0; }, /视角编号有重复/],
    [d => { d.gate.views[0] = { view: 0, observed: 0, carved: 500 }; }, /gate\.views\[0\] 的 observed \/ carved/],
    [d => { d.gate.views[0].carved = -1; }, /gate\.views\[0\] 的 observed \/ carved/],
    [d => { delete d.gate.views[1].carved; }, /gate\.views\[1\] 的 observed \/ carved/],
    [d => { d.gate.views[1].observed = '2304'; }, /gate\.views\[1\] 的 observed \/ carved/],
    [d => { d.validation = 'ok'; }, /validation\.support/],
    [d => { delete d.validation.support; }, /validation\.support/],
    [d => { d.validation.support = 1.2; }, /validation\.support/],
    [d => { d.validation.parts = {}; }, /validation\.parts/],
    [d => { d.validation.parts[0] = null; }, /validation\.parts\[0\] 的 part \/ samples/],
    [d => { d.validation.parts[1].samples = -3; }, /validation\.parts\[1\] 的 part \/ samples/],
    [d => { d.validation.parts[1].mae = 'big'; }, /validation\.parts\[1\]\.mae/],
    [d => { d.validation.parts[1].mae = null; }, /validation\.parts\[1\]\.mae/],
  ];
  for (const [edit, message] of bad) {
    const doc = R2();
    edit(doc);
    assert.throws(() => run(doc), { exitCode: 2, message }, String(edit));
  }
});

test('档位阈值不是数时按用法错误退出（写成字符串或 null 会让比较恒为假、硬门失效）', () => {
  for (const [key, value] of [['minCoverage', 'abc'], ['minCoverage', null], ['maxBleedShare', '0.05'], ['maxMae', NaN], ['minSeamEdges', {}]]) {
    assert.throws(() => run(R2(), { projection: { ...profile.projection, [key]: value } }),
      { exitCode: 2, message: new RegExp(`档位的 projection\\.${key} 要是数`) }, `${key}=${String(value)}`);
  }
});

test('命令行：输出文件就是读进来的投射质检记录时按用法错误退出，原文件不动', () => {
  const runDir = path.join(dir, `run${n++}`), work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const record = writeJson(path.join(work, 'projection.json'), R1()), before = fs.readFileSync(record, 'utf8');
  const a = qa(['projection', '--run-dir', runDir, '--out', work]);
  assert.equal(a.code, 2, a.stderr);
  assert.match(a.env.error.message, /会覆盖投射质检记录/);
  assert.equal(fs.readFileSync(record, 'utf8'), before);
  const b = qa(['projection', '--projection', record, '--out', work]);
  assert.equal(b.code, 2, b.stderr);
  assert.equal(fs.readFileSync(record, 'utf8'), before);

  // 同一个文件的另一个名字：硬链接
  const linked = path.join(dir, `same${n++}`);
  fs.mkdirSync(linked);
  const named = writeJson(path.join(linked, 'record.json'), R1());
  fs.linkSync(named, path.join(linked, 'projection.json'));
  const c = qa(['projection', '--projection', './record.json', '--out', '.'], { cwd: linked });
  assert.equal(c.code, 2, c.stderr);
  assert.match(c.env.error.message, /会覆盖投射质检记录/);
  assert.equal(fs.readFileSync(path.join(linked, 'projection.json'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(linked).sort(), ['projection.json', 'record.json']);

  // 别的输入文件一样守着：档位表
  const prof = path.join(dir, `same${n++}`);
  fs.mkdirSync(prof);
  writeJson(path.join(prof, 'record.json'), R1());
  fs.copyFileSync(path.join(ROOT, 'engine/production/profiles.json'), path.join(prof, 'projection.json'));
  const table = fs.readFileSync(path.join(prof, 'projection.json'), 'utf8');
  const d = qa(['projection', '--projection', './record.json', '--profiles-file', './projection.json', '--out', '.'], { cwd: prof });
  assert.equal(d.code, 2, d.stderr);
  assert.match(d.env.error.message, /会覆盖档位表/);
  assert.equal(fs.readFileSync(path.join(prof, 'projection.json'), 'utf8'), table);

  // 点了名、但所属的组被跳过没真读的记录也守着
  const skipDir = path.join(dir, `run${n++}`), sk = path.join(skipDir, 'sk');
  fs.mkdirSync(path.join(skipDir, 'work'), { recursive: true });
  fs.mkdirSync(sk);
  fs.writeFileSync(path.join(skipDir, 'master.mp4'), 'not a real video');
  const cube = { verts: [], tris: [0,2,1, 1,2,3, 4,5,6, 5,7,6, 0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 2,4,6, 1,3,5, 3,7,5] };
  for (let i = 0; i < 8; i++) cube.verts.push(i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5, i & 4 ? 0.5 : -0.5);
  writeJson(path.join(skipDir, 'work/geometry.json'), { format: GEOMETRY_FORMAT, props: [{ name: 'rock', mesh: cube }] });
  const picked = writeJson(path.join(sk, 'report.json'), R1());
  const e = qa(['report', path.join(skipDir, 'master.mp4'), '--skip', 'delivery,visual,texts,plates,projection,sync,sweep', '--no-sheet', '--projection', picked, '--out', sk]);
  assert.equal(e.code, 2, e.stderr);
  assert.match(e.env.error.message, /会覆盖--projection 给的文件/);
  assert.equal(fs.readFileSync(picked, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(sk), ['report.json']);

  // 换个目录就照常写报告，记录不动
  const out = path.join(runDir, 'qa');
  const ok = qa(['projection', '--run-dir', runDir, '--out', out]);
  assert.equal(ok.code, 4, ok.stderr);
  assert.deepEqual(fs.readdirSync(out), ['projection.json']);
  assert.equal(fs.readFileSync(record, 'utf8'), before);
});

test('运行目录的 work/projection.json 是断开的链接时算记录不合规，不悄悄跳过这一组', { skip: process.platform === 'win32' && '建符号链接要额外权限' }, () => {
  const runDir = path.join(dir, `run${n++}`);
  fs.mkdirSync(path.join(runDir, 'work'), { recursive: true });
  fs.symlinkSync(path.join(runDir, 'gone.json'), path.join(runDir, 'work/projection.json'));
  const sub = qa(['projection', '--run-dir', runDir]);
  assert.equal(sub.code, 2, sub.stderr);
  assert.match(sub.env.error.message, /projection\.json 读不出来/);
  fs.writeFileSync(path.join(runDir, 'master.mp4'), 'not a real video');
  const report = qa(['report', path.join(runDir, 'master.mp4'), '--skip', 'delivery,visual,texts,plates,sync,layer-a,sweep', '--no-sheet', '--out', path.join(runDir, 'qa')]);
  assert.equal(report.code, 2, report.stderr);
  assert.match(report.env.error.message, /projection\.json 读不出来/);
});

test('命令行：projection 子命令读记录不需要 FFmpeg，硬门不通过退出 4；没有记录是用法错误', () => {
  const r = qa(['projection', '--projection', file(R2())]);
  assert.equal(r.code, 4, r.stderr);
  assert.deepEqual(r.env.result.checks.map(c => c.id), ['projection.bleed', 'projection.seam', 'projection.coverage', 'projection.fidelity']);
  assert.equal(check(r.env, 'projection.coverage').status, 'fail');
  assert.equal(r.env.result.env.ffmpeg, null);
  const empty = path.join(dir, `run${n++}`);
  fs.mkdirSync(path.join(empty, 'work'), { recursive: true });
  const none = qa(['projection', '--run-dir', empty]);
  assert.equal(none.code, 2);
  assert.match(none.env.error.message, /没有投射质检记录/);
});

test('report：运行目录没有 work/projection.json 时这一组记进 skipped；有就执行', () => {
  const runDir = path.join(dir, `run${n++}`);
  fs.mkdirSync(path.join(runDir, 'work'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'master.mp4'), 'not a real video');
  const unit = { verts: [], tris: [0,2,1, 1,2,3, 4,5,6, 5,7,6, 0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 2,4,6, 1,3,5, 3,7,5] };
  for (let i = 0; i < 8; i++) unit.verts.push(i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5, i & 4 ? 0.5 : -0.5);
  writeJson(path.join(runDir, 'work/geometry.json'), { format: GEOMETRY_FORMAT, props: [{ name: 'rock', mesh: unit }] });
  const args = ['report', path.join(runDir, 'master.mp4'), '--skip', 'delivery,visual,texts,plates,sync,sweep', '--no-sheet', '--out', path.join(runDir, 'qa')];
  const without = qa(args);
  assert.equal(without.code, 0, without.stderr);
  assert.deepEqual(without.env.result.skipped.map(s => s.group), ['projection']);
  assert.match(without.env.result.skipped[0].reason, /没有投射质检记录/);
  writeJson(path.join(runDir, 'work/projection.json'), R1());
  const withRecord = qa(args);
  assert.equal(withRecord.code, 4, withRecord.stderr);
  assert.deepEqual(withRecord.env.result.skipped, []);
  assert.deepEqual(withRecord.env.result.summary.hardFailures, ['projection.bleed']);
});
