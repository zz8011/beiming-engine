// tools/qa 的 sweep 组：逐帧凸包相交、帧区间、contact 声明、旋转缩放姿态、粗筛；以及 layer-a / sweep 接进命令行与 report。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, cleanup, writeJson, qa, check, clip, haveFfmpeg, TEST_PROFILES } from './helpers.mjs';
import { readGeometry, GEOMETRY_FORMAT } from '../../tools/qa/lib/geometry.mjs';
import { runSweep } from '../../tools/qa/checks/sweep.mjs';
import { validateReport } from '../../tools/qa/lib/report.mjs';

after(cleanup);

function box(cx, cy, cz, sx, sy, sz) {
  const verts = [];
  for (let i = 0; i < 8; i++) verts.push(cx + (i & 1 ? sx : -sx) / 2, cy + (i & 2 ? sy : -sy) / 2, cz + (i & 4 ? sz : -sz) / 2);
  return { verts, tris: [0,2,1, 1,2,3, 4,5,6, 5,7,6, 0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 2,4,6, 1,3,5, 3,7,5] };
}
const unit = () => box(0, 0, 0, 1, 1, 1);
const pose = (x, y, z, angleY = 0, s = 1) => [x, y, z, 0, Math.sin(angleY / 2), 0, Math.cos(angleY / 2), s];

const dir = tmp();
let n = 0;
const docOf = (props, frameCount) => ({ format: GEOMETRY_FORMAT, ...(frameCount ? { frameCount } : {}), props });
const sweep = (props, frameCount) => runSweep({ geometry: readGeometry(writeJson(path.join(dir, `s${n++}.json`), docOf(props, frameCount))) }).checks[0];

// 盒子 B 沿 x 匀速穿过静止的盒子 A：两者都是 1 米见方，|x| < 1 时内部重叠
const X0 = -5.05, V = 0.3, N = 41;
const mover = () => ({ name: 'cart', mesh: unit(), frames: Array.from({ length: N }, (_, f) => pose(X0 + V * f, 0, 0)).flat() });

test('一个静止一个穿过：发现的帧区间等于按公式算出的首尾帧', () => {
  const hit = Array.from({ length: N }, (_, f) => f).filter(f => Math.abs(X0 + V * f) < 1);
  const c = sweep([{ name: 'rock', mesh: unit() }, mover()], N);
  assert.equal(c.id, 'sweep.hull-clearance');
  assert.equal(c.status, 'warn');
  assert.equal(c.findings.length, 1);
  assert.deepEqual(c.findings[0].frames, [hit[0], hit.at(-1) + 1]);
  assert.deepEqual(c.findings[0].frames, [14, 21]);
  assert.equal(c.findings[0].target, 'rock × cart');
  assert.match(c.findings[0].message, /rock 和 cart 的凸包在第 14–20 帧相交（共 7 帧）/);
});

test('声明了 contact（单向写、双向生效）就不报', () => {
  const c = sweep([{ name: 'rock', mesh: unit() }, { ...mover(), contact: ['rock'] }], N);
  assert.equal(c.status, 'pass');
  assert.equal(c.evidence.pairs, 0);
  assert.equal(c.evidence.contactPairs, 1);
});

test('旋转与缩放：平移时擦边而过，转 45° 或放大 1.3 倍后才碰到', () => {
  // 盒子 B 中心在 x=1.1：不转时最近面在 0.6，离 A 的 0.5 还有 0.1；转 45° 后棱角伸到 1.1−0.707；放大 1.3 倍后近面在 0.45
  const frames = [pose(1.1, 0, 0), pose(1.1, 0, 0, Math.PI / 4), pose(1.1, 0, 0, 0, 1.3), pose(1.1, 0, 0)].flat();
  const c = sweep([{ name: 'rock', mesh: unit() }, { name: 'door', mesh: unit(), frames }], 4);
  assert.equal(c.findings.length, 1);
  assert.deepEqual(c.findings[0].frames, [1, 3]);
});

test('两个都静止的道具只判一次', () => {
  const c = sweep([{ name: 'a', mesh: unit() }, { name: 'b', mesh: box(0.5, 0, 0, 1, 1, 1) }], 12);
  assert.equal(c.evidence.coarseTests, 1);
  assert.equal(c.evidence.exactTests, 1);
  assert.deepEqual(c.findings[0].frames, [0, 12]);
});

test('静止记录省略 frameCount 时沿用作品帧数：两个全程重叠的静止道具报整段 [0, 48)', () => {
  const file = writeJson(path.join(dir, `s${n++}.json`), docOf([{ name: 'a', mesh: unit() }, { name: 'b', mesh: box(0.5, 0, 0, 1, 1, 1) }]));
  const c = runSweep({ geometry: readGeometry(file, { filmFrameCount: 48 }) }).checks[0];
  assert.deepEqual(c.findings[0].frames, [0, 48]);
  assert.equal(c.evidence.frameCount, 48);
});

test('64 个道具分散成格子、各自原地小幅移动：零发现，粗筛挡掉全部精确判定', () => {
  const F = 97, props = [];
  for (let i = 0; i < 64; i++) {
    const cx = (i % 8) * 10, cz = Math.floor(i / 8) * 10;
    props.push({ name: `p${i}`, mesh: unit(), frames: Array.from({ length: F }, (_, f) => pose(cx + 0.1 * Math.cos(f / 7), 0, cz + 0.1 * Math.sin(f / 7), f / 30)).flat() });
  }
  const c = sweep(props, F);
  assert.equal(c.status, 'pass');
  assert.equal(c.findings.length, 0);
  assert.equal(c.evidence.pairs, 64 * 63 / 2);
  assert.equal(c.evidence.coarseTests, 64 * 63 / 2 * F);
  assert.equal(c.evidence.exactTests, 0);
});

test('扁平的道具求不出凸包：记注意，不让整组崩', () => {
  const sheet = { verts: [0,0,0, 1,0,0, 1,0,1, 0,0,1], tris: [0,1,2, 0,2,3] };
  const c = sweep([{ name: 'rock', mesh: unit() }, { name: 'paper', mesh: sheet }]);
  assert.equal(c.status, 'warn');
  assert.deepEqual(c.evidence.noHull, ['paper']);
});

// ── 命令行 ──
function runDirWith(geometry) {
  const run = path.join(dir, `run${n++}`);
  fs.mkdirSync(path.join(run, 'work'), { recursive: true });
  fs.writeFileSync(path.join(run, 'master.mp4'), 'not a real video');
  if (geometry) writeJson(path.join(run, 'work/geometry.json'), geometry);
  return run;
}
const OLD = 'delivery,visual,texts,plates,projection,sync';

test('子命令 layer-a / sweep：--geometry 或 --run-dir 读记录，不需要成片与 FFmpeg；没有记录是用法错误', () => {
  const file = writeJson(path.join(dir, 'cli.json'), docOf([{ name: 'rock', mesh: unit() }, mover()], N));
  const a = qa(['layer-a', '--geometry', file]);
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual(a.env.result.checks.map(c => c.id), ['layer-a.contact-islands', 'layer-a.self-intersection', 'layer-a.stability', 'layer-a.surface-hygiene']);
  assert.equal(a.env.result.env.ffmpeg, null);
  const s = qa(['sweep', '--run-dir', runDirWith(docOf([{ name: 'rock', mesh: unit() }, mover()], N))]);
  assert.equal(s.code, 0, '扫掠是软项，只记注意');
  assert.deepEqual(check(s.env, 'sweep.hull-clearance').findings[0].frames, [14, 21]);
  for (const sub of ['layer-a', 'sweep']) {
    const r = qa([sub, '--run-dir', runDirWith(null)]);
    assert.equal(r.code, 2);
    assert.match(r.env.error.message, /作品没有几何记录 work\/geometry\.json/);
  }
  const one = qa(['sweep', '--geometry', writeJson(path.join(dir, 'one.json'), docOf([{ name: 'rock', mesh: unit() }]))]);
  assert.equal(one.code, 2);
  const broken = qa(['layer-a', '--geometry', writeJson(path.join(dir, 'broken.json'), { format: 'x', props: [] })]);
  assert.equal(broken.code, 2);
  assert.match(broken.env.error.message, /几何记录不合规：format/);
});

test('report：运行目录带 work/geometry.json 时两组都执行，悬空大件让 report 退出 4；记录不合规是用法错误', () => {
  const run = runDirWith(docOf([{ name: 'lantern', mesh: { verts: [...unit().verts, ...box(1.5, 0, 0, 1, 1, 1).verts], tris: [...unit().tris, ...unit().tris.map(i => i + 8)] } }, mover()], N));
  const r = qa(['report', path.join(run, 'master.mp4'), '--skip', OLD, '--no-sheet', '--out', path.join(run, 'qa')]);
  assert.equal(r.code, 4, r.stderr);
  assert.deepEqual(r.env.result.groups, ['layer-a', 'sweep']);
  assert.deepEqual(r.env.result.skipped, []);
  assert.deepEqual(r.env.result.summary.hardFailures, ['layer-a.contact-islands']);
  assert.deepEqual(validateReport(JSON.parse(fs.readFileSync(path.join(run, 'qa/report.json'), 'utf8'))), { ok: true, errors: [] });
  writeJson(path.join(run, 'work/geometry.json'), { format: GEOMETRY_FORMAT, props: [{ name: 'x' }] });
  const bad = qa(['report', path.join(run, 'master.mp4'), '--skip', OLD, '--no-sheet', '--out', path.join(run, 'qa')]);
  assert.equal(bad.code, 2);
});

test('report：其余组全跳过、又没有几何记录时一项都没查，是用法错误，不写报告；错误里写明各组没执行的理由', () => {
  const run = runDirWith(null);
  const r = qa(['report', path.join(run, 'master.mp4'), '--skip', OLD, '--no-sheet', '--out', path.join(run, 'qa')]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.env.error.message, /没有执行任何检查.*layer-a（作品没有几何记录 work\/geometry\.json）.*sweep（作品没有几何记录 work\/geometry\.json）/);
  assert.ok(!fs.existsSync(path.join(run, 'qa')), '不写出校验通不过的空报告');
});

test('输出文件就是几何记录本身时按用法错误退出，一个文件都不写（layer-a、sweep、report）', () => {
  const doc = docOf([{ name: 'rock', mesh: unit() }, mover()], N);
  for (const [sub, name] of [['layer-a', 'layer-a.json'], ['sweep', 'sweep.json']]) {
    const work = path.join(dir, `same${n++}`);
    fs.mkdirSync(work);
    const file = writeJson(path.join(work, name), doc);
    const before = fs.readFileSync(file, 'utf8');
    const r = qa([sub, '--geometry', `./${name}`, '--out', '.'], { cwd: work });
    assert.equal(r.code, 2, `${sub}：${r.stderr}`);
    assert.match(r.env.error.message, /会覆盖几何记录/);
    assert.equal(fs.readFileSync(file, 'utf8'), before, `${sub} 不能改动几何记录`);
    assert.deepEqual(fs.readdirSync(work), [name]);
  }
  const run = runDirWith(null);
  fs.mkdirSync(path.join(run, 'qa'));
  const file = writeJson(path.join(run, 'qa', 'report.json'), doc);
  const before = fs.readFileSync(file, 'utf8');
  const r = qa(['report', path.join(run, 'master.mp4'), '--skip', OLD, '--no-sheet', '--geometry', file, '--out', path.join(run, 'qa')]);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.join(run, 'qa')), ['report.json']);
});

// 同一个文件的另一个名字：硬链接在所有卷上都有；只差大小写的名字只在不区分大小写的卷上是同一个文件
const caseFolds = (() => {
  fs.writeFileSync(path.join(dir, 'CaseProbe'), '');
  return fs.existsSync(path.join(dir, 'caseprobe'));
})();

test('输出文件是几何记录的硬链接、或就是 --film 给的作品描述时，同样按用法错误退出、不动原文件', () => {
  const doc = docOf([{ name: 'rock', mesh: unit() }, mover()], N);
  const linked = path.join(dir, `same${n++}`);
  fs.mkdirSync(linked);
  const geo = writeJson(path.join(linked, 'geo.json'), doc), before = fs.readFileSync(geo, 'utf8');
  fs.linkSync(geo, path.join(linked, 'layer-a.json'));
  const a = qa(['layer-a', '--geometry', './geo.json', '--out', '.'], { cwd: linked });
  assert.equal(a.code, 2, a.stderr);
  assert.match(a.env.error.message, /会覆盖几何记录/);
  assert.equal(fs.readFileSync(path.join(linked, 'layer-a.json'), 'utf8'), before);

  const work = path.join(dir, `same${n++}`);
  fs.mkdirSync(work);
  writeJson(path.join(work, 'geometry.json'), doc);
  const film = writeJson(path.join(work, 'layer-a.json'), {
    schemaVersion: 2, id: 'qa-same-file', title: '同名夹具', route: 'a',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: N },
    shots: [{ id: 'S1', in: 0, out: N }], aigc: { contains: false },
  });
  const kept = fs.readFileSync(film, 'utf8');
  const b = qa(['layer-a', '--film', './layer-a.json', '--geometry', './geometry.json', '--out', '.'], { cwd: work });
  assert.equal(b.code, 2, b.stderr);
  assert.match(b.env.error.message, /会覆盖作品描述/);
  assert.equal(fs.readFileSync(film, 'utf8'), kept);
  assert.deepEqual(fs.readdirSync(work).sort(), ['geometry.json', 'layer-a.json']);
});

test('输出文件名与几何记录只差大小写时，在不区分大小写的卷上也不覆盖', { skip: !caseFolds && '这个卷区分大小写，两个名字是两个文件' }, () => {
  const work = path.join(dir, `same${n++}`);
  fs.mkdirSync(work);
  const geo = writeJson(path.join(work, 'LAYER-A.JSON'), docOf([{ name: 'rock', mesh: unit() }, mover()], N)), before = fs.readFileSync(geo, 'utf8');
  const r = qa(['layer-a', '--geometry', './LAYER-A.JSON', '--out', '.'], { cwd: work });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.env.error.message, /会覆盖几何记录/);
  assert.equal(fs.readFileSync(geo, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(work), ['LAYER-A.JSON']);
});

test('运行目录的几何记录是断开的链接时按记录不合规报出，不当成没有记录', { skip: process.platform === 'win32' && '建符号链接要管理员权限' }, () => {
  const run = runDirWith(null);
  fs.symlinkSync(path.join(run, 'moved-away.json'), path.join(run, 'work/geometry.json'));
  for (const args of [['layer-a', '--run-dir', run], ['sweep', '--run-dir', run], ['report', path.join(run, 'master.mp4'), '--skip', OLD, '--no-sheet', '--out', path.join(run, 'qa')]]) {
    const r = qa(args);
    assert.equal(r.code, 2, `${args[0]}：${r.stderr}`);
    assert.equal(r.env.error.code, 'usage.bad-geometry', args[0]);
  }
});

test('report：没有几何记录时，其余检查组的结果与跳过两组时完全一样', { skip: haveFfmpeg ? false : '没有 FFmpeg ≥ 7（D09），跳过' }, () => {
  const run = runDirWith(null);
  clip(path.join(run, 'master.mp4'), { size: '640x360', dur: 1 });
  const base = ['report', path.join(run, 'master.mp4'), '--profiles-file', TEST_PROFILES, '--no-sheet', '--out', path.join(run, 'qa')];
  const all = qa(base), without = qa([...base, '--skip', 'layer-a,sweep']);
  assert.equal(all.code, without.code);
  assert.ok(all.env.result.groups.includes('delivery') && all.env.result.checks.length > 10, '其余检查组照常执行');
  const strip = rep => ({ ...rep, generatedAt: null, skipped: rep.skipped.filter(s => !['layer-a', 'sweep'].includes(s.group)) });
  const keep = ({ checks, groups, summary, ok }) => ({ checks, groups, summary, ok });
  assert.deepEqual(keep(strip(all.env.result)), keep(strip(without.env.result)));
  assert.deepEqual(all.env.result.skipped.filter(s => ['layer-a', 'sweep'].includes(s.group)).map(s => s.group), ['layer-a', 'sweep']);
  assert.ok(!all.env.result.checks.some(c => ['layer-a', 'sweep'].includes(c.group)));
});
