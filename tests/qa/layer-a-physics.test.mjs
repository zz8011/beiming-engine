// tools/qa 的 layer-a 组：几何记录读取校验，以及悬空大件、自相交、稳定性、表面起伏四项。造型全部用公式现场造。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, cleanup, writeJson } from './helpers.mjs';
import { readGeometry, GEOMETRY_FORMAT } from '../../tools/qa/lib/geometry.mjs';
import { runLayerA, PANEL_RMS_WARN_DEG } from '../../tools/qa/checks/layer-a.mjs';
import { QaError, EXIT } from '../../tools/qa/lib/cli-kit.mjs';

after(cleanup);

// 外向的轴对齐盒子：中心、尺寸
function box(cx, cy, cz, sx, sy, sz) {
  const verts = [];
  for (let i = 0; i < 8; i++) verts.push(cx + (i & 1 ? sx : -sx) / 2, cy + (i & 2 ? sy : -sy) / 2, cz + (i & 4 ? sz : -sz) / 2);
  return { verts, tris: [0,2,1, 1,2,3, 4,5,6, 5,7,6, 0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 2,4,6, 1,3,5, 3,7,5] };
}
function merge(...meshes) {
  const verts = [], tris = [];
  for (const m of meshes) { const o = verts.length / 3; verts.push(...m.verts); tris.push(...m.tris.map(i => i + o)); }
  return { verts, tris };
}
// 底面 0.2 米见方、高 2 米、顶面向 +x 偏出 1 米的斜塔（闭合）
function leaningTower() {
  const m = box(0, 1, 0, 0.2, 2, 0.2);
  for (let i = 0; i < m.verts.length; i += 3) m.verts[i] += m.verts[i + 1] / 2;
  return m;
}
function icosphere(level) {
  const t = (1 + Math.sqrt(5)) / 2, verts = [];
  const unit = (x, y, z) => { const l = Math.hypot(x, y, z); verts.push(x / l, y / l, z / l); return verts.length / 3 - 1; };
  for (const p of [[-1,t,0],[1,t,0],[-1,-t,0],[1,-t,0],[0,-1,t],[0,1,t],[0,-1,-t],[0,1,-t],[t,0,-1],[t,0,1],[-t,0,-1],[-t,0,1]]) unit(...p);
  let tris = [0,11,5, 0,5,1, 0,1,7, 0,7,10, 0,10,11, 1,5,9, 5,11,4, 11,10,2, 10,7,6, 7,1,8,
    3,9,4, 3,4,2, 3,2,6, 3,6,8, 3,8,9, 4,9,5, 2,4,11, 6,2,10, 8,6,7, 9,8,1];
  for (let s = 0; s < level; s++) {
    const mids = new Map(), next = [], n = verts.length / 3;
    const mid = (a, b) => {
      const k = Math.min(a, b) * n + Math.max(a, b);
      if (!mids.has(k)) mids.set(k, unit(verts[3*a] + verts[3*b], verts[3*a+1] + verts[3*b+1], verts[3*a+2] + verts[3*b+2]));
      return mids.get(k);
    };
    for (let h = 0; h < tris.length; h += 3) {
      const [a, b, c] = tris.slice(h, h + 3), ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    tris = next;
  }
  return { verts, tris };
}
function rippled(level) {
  const m = icosphere(level), p = m.verts;
  for (let a = 0; a < p.length; a += 3) {
    const s = 1 + 0.03 * Math.sin(10 * p[a]) * Math.sin(10 * p[a + 1]) * Math.sin(10 * p[a + 2]);
    for (let k = a; k < a + 3; k++) p[k] *= s;
  }
  return m;
}
// 一块连着的网格：z=0 的方片与 x=0 的方片十字交叉，由一个三角形把两片连成一块
function crossedSheets() {
  const verts = [-1,-1,0, 1,-1,0, 1,1,0, -1,1,0,  0,-1,-1, 0,1,-1, 0,1,1, 0,-1,1];
  return { verts, tris: [0,1,2, 0,2,3, 4,5,6, 4,6,7, 3,5,4] };
}

const dir = tmp();
let n = 0;
function geo(props, extra = {}) {
  return readGeometry(writeJson(path.join(dir, `g${n++}.json`), { format: GEOMETRY_FORMAT, props, ...extra }));
}
const run = (props, extra) => {
  const r = runLayerA({ geometry: geo(props, extra) });
  return Object.fromEntries(r.checks.map(c => [c.id, c]));
};

test('干净的盒子：layer-a 四项全过', () => {
  const c = run([{ name: 'crate', mesh: box(0, 0.5, 0, 1, 1, 1), standing: true, material: 'wood' }]);
  assert.deepEqual(Object.keys(c), ['layer-a.contact-islands', 'layer-a.self-intersection', 'layer-a.stability', 'layer-a.surface-hygiene']);
  for (const k of Object.values(c)) assert.equal(k.status, 'pass', `${k.id}: ${k.message}`);
  assert.equal(c['layer-a.stability'].evidence.props[0].stable, true);
  assert.equal(c['layer-a.stability'].evidence.props[0].density, 700);
});

test('悬空大件：两个不相连的盒子拼成一个道具 → contact-islands 不通过，写道具名与间隙', () => {
  const c = run([{ name: 'lantern', mesh: merge(box(0, 0, 0, 1, 1, 1), box(1.5, 0, 0, 1, 1, 1)) }])['layer-a.contact-islands'];
  assert.equal(c.status, 'fail');
  assert.equal(c.findings[0].target, 'lantern');
  assert.match(c.findings[0].message, /lantern.*1 个大件悬空.*0\.5 米/);
  assert.equal(c.findings[0].detail.minGap, 0.5);
});

// 绕 z 轴（axis='z'）或 x 轴转 angle 后平移到 (cx, cy, cz)
function turned(m, axis, angle, cx, cy, cz) {
  const c = Math.cos(angle), s = Math.sin(angle), verts = [];
  for (let i = 0; i < m.verts.length; i += 3) {
    const [x, y, z] = m.verts.slice(i, i + 3);
    if (axis === 'z') verts.push(c * x - s * y + cx, s * x + c * y + cy, z + cz);
    else verts.push(x + cx, c * y - s * z + cy, s * y + c * z + cz);
  }
  return { verts, tris: m.tris };
}

test('正交叠放的两根木梁（长 4 米、截面 1 米见方，接触面贴合、各自独立顶点）：算接触，不是悬空', () => {
  const c = run([{ name: 'beams', mesh: merge(box(0, 0.5, 0, 4, 1, 1), box(0, 1.5, 0, 1, 1, 4)) }])['layer-a.contact-islands'];
  assert.equal(c.status, 'pass', JSON.stringify(c.findings));
  assert.equal(c.evidence.props[0].macro, 0);
  assert.equal(c.evidence.props[0].contactIslands, 1);
});

test('棱对棱接触（两个转了 45° 的方块，只在两条棱的中点相碰）：算接触', () => {
  const h = Math.SQRT1_2;
  const c = run([{ name: 'ridges', mesh: merge(turned(box(0, 0, 0, 1, 1, 1), 'z', Math.PI / 4, 0, 0, 0), turned(box(0, 0, 0, 1, 1, 1), 'x', Math.PI / 4, 0, 2 * h, 0)) }])['layer-a.contact-islands'];
  assert.equal(c.status, 'pass', JSON.stringify(c.findings));
});

test('对照：上面那根木梁抬高 0.1 米，确实悬空 → contact-islands 仍不通过', () => {
  const c = run([{ name: 'beams', mesh: merge(box(0, 0.5, 0, 4, 1, 1), box(0, 1.6, 0, 1, 1, 4)) }])['layer-a.contact-islands'];
  assert.equal(c.status, 'fail');
  assert.match(c.findings[0].message, /beams 有 1 个大件悬空/);
  assert.equal(c.evidence.props[0].contactIslands, 2);
});

test('自相交：同一块网格里两片互相穿过 → self-intersection 不通过；分开的两块互相穿插只记证据', () => {
  const within = run([{ name: 'fan', mesh: crossedSheets() }])['layer-a.self-intersection'];
  assert.equal(within.status, 'fail');
  assert.match(within.findings[0].message, /fan.*对三角形互相穿过/);
  assert.ok(within.evidence.props[0].within > 0);

  const crossing = run([{ name: 'pair', mesh: merge(box(0, 0, 0, 1, 1, 1), box(0.5, 0.2, 0.1, 1, 1, 1)) }]);
  assert.equal(crossing['layer-a.self-intersection'].status, 'pass');
  assert.ok(crossing['layer-a.self-intersection'].evidence.props[0].cross > 0);
  assert.equal(crossing['layer-a.contact-islands'].status, 'pass', '互相穿插的两块算接触，不是悬空');
});

test('稳定性：standing 的斜塔记注意（写余量与倾覆角），不 standing 的同一个斜塔不报', () => {
  const s = run([{ name: 'tower', mesh: leaningTower(), standing: true }])['layer-a.stability'];
  assert.equal(s.status, 'warn');
  assert.match(s.findings[0].message, /tower 站不稳.*米，倾覆角 -?\d/);
  assert.ok(s.findings[0].detail.margin < 0);
  const quiet = run([{ name: 'tower', mesh: leaningTower() }])['layer-a.stability'];
  assert.equal(quiet.status, 'pass');
  assert.equal(quiet.value, '没有立在地上的道具');
});

test('稳定性：按第 0 帧的姿态判定（放平的盒子稳，第 0 帧转 45° 立在棱上就不稳）', () => {
  const a = Math.PI / 8, frames = [0, 0, 0, 0, 0, Math.sin(a), Math.cos(a), 1, 0, 0, 0, 0, 0, 0, 1, 1];
  const flat = run([{ name: 'crate', mesh: box(0, 0.5, 0, 1, 1, 1), standing: true }])['layer-a.stability'];
  assert.equal(flat.status, 'pass');
  const onEdge = run([{ name: 'crate', mesh: box(0, 0.5, 0, 1, 1, 1), standing: true, frames }], { frameCount: 2 })['layer-a.stability'];
  assert.equal(onEdge.status, 'warn');
  assert.deepEqual(onEdge.findings[0].frames, [0, 1]);
});

test('不闭合的 standing 网格：stability 记注意说明原因，整组不抛错', () => {
  const open = box(0, 0.5, 0, 1, 1, 1);
  open.tris = open.tris.slice(0, 30);
  const c = run([{ name: 'tray', mesh: open, standing: true }]);
  assert.equal(c['layer-a.stability'].status, 'warn');
  assert.match(c['layer-a.stability'].findings[0].message, /tray 的稳定性算不了/);
  assert.equal(c['layer-a.stability'].evidence.props[0].error.length > 0, true);
});

test(`表面起伏：波纹球超过 ${PANEL_RMS_WARN_DEG}° 记注意，光滑球不报`, () => {
  const bumpy = run([{ name: 'bumpy', mesh: rippled(4) }])['layer-a.surface-hygiene'];
  assert.equal(bumpy.status, 'warn');
  assert.match(bumpy.findings[0].message, /bumpy.*4\.9\d*°，阈值 4°/);
  const smooth = run([{ name: 'smooth', mesh: icosphere(4) }])['layer-a.surface-hygiene'];
  assert.equal(smooth.status, 'pass');
  assert.ok(smooth.evidence.props[0].panelRmsDeg < PANEL_RMS_WARN_DEG);
});

test('同样的记录跑两次结果完全一致', () => {
  const props = [{ name: 'tower', mesh: leaningTower(), standing: true }, { name: 'lantern', mesh: merge(box(0, 0, 0, 1, 1, 1), box(1.5, 0, 0, 1, 1, 1)) }];
  const g = geo(props);
  assert.deepStrictEqual(runLayerA({ geometry: g }), runLayerA({ geometry: geo(props) }));
});

test('记录不合规：逐条抛用法错误，报错写清哪个道具的哪个字段', () => {
  const ok = { name: 'a', mesh: box(0, 0, 0, 1, 1, 1) };
  const cases = [
    [{ format: 'beiming.qa.geometry/0', props: [ok] }, /format 应该是「beiming\.qa\.geometry\/1」/],
    [{ format: GEOMETRY_FORMAT, props: [] }, /props 应该是至少有一个道具/],
    [{ format: GEOMETRY_FORMAT, ground: 'low', props: [ok] }, /ground.*有限数/],
    [{ format: GEOMETRY_FORMAT, props: [{ mesh: ok.mesh }] }, /props\[0\] 的 name 必填/],
    [{ format: GEOMETRY_FORMAT, props: [ok, ok] }, /道具「a」重名/],
    [{ format: GEOMETRY_FORMAT, props: [{ name: 'b' }] }, /道具「b」的 mesh 必填/],
    [{ format: GEOMETRY_FORMAT, props: [{ name: 'c', mesh: { verts: [0, 0, 0], tris: [0, 1, 2] } }] }, /道具「c」的 mesh 不对：tris 顶点索引越界/],
    [{ format: GEOMETRY_FORMAT, props: [{ ...ok, frames: [0, 0, 0, 0, 0, 0, 1, 1] }] }, /frameCount 必填/],
    [{ format: GEOMETRY_FORMAT, frameCount: 0, props: [ok] }, /frameCount 应该是正整数/],
    [{ format: GEOMETRY_FORMAT, frameCount: 2, props: [{ ...ok, frames: [0, 0, 0, 0, 0, 0, 1, 1] }] }, /道具「a」的 frames 长度应该是 8 × frameCount = 16，收到 8/],
    [{ format: GEOMETRY_FORMAT, frameCount: 1, props: [{ ...ok, frames: [0, 0, null, 0, 0, 0, 1, 1] }] }, /道具「a」的 frames 第 0 帧含有非有限数/],
    [{ format: GEOMETRY_FORMAT, frameCount: 1, props: [{ ...ok, frames: [0, 0, 0, 0, 0, 0, 2, 1] }] }, /第 0 帧四元数长度是 2\.0000，应该是单位四元数/],
    [{ format: GEOMETRY_FORMAT, frameCount: 1, props: [{ ...ok, frames: [0, 0, 0, 0, 0, 0, 1, 0] }] }, /第 0 帧缩放应该大于 0/],
    [{ format: GEOMETRY_FORMAT, props: [{ ...ok, standing: 'yes' }] }, /道具「a」的 standing 应该是 true 或 false/],
    [{ format: GEOMETRY_FORMAT, props: [{ ...ok, contact: ['ghost'] }] }, /道具「a」的 contact 里有不存在的道具名「ghost」/],
    [{ format: GEOMETRY_FORMAT, ground: null, props: [ok] }, /ground.*有限数/],
    [{ format: GEOMETRY_FORMAT, frameCount: null, props: [ok] }, /frameCount 应该是正整数，收到「null」/],
    [{ format: { toString: null }, props: [ok] }, /format 应该是「beiming\.qa\.geometry\/1」，收到「\{"toString":null\}」/],
  ];
  for (const [doc, re] of cases) {
    const file = writeJson(path.join(dir, `bad${n++}.json`), doc);
    assert.throws(() => readGeometry(file), e => e instanceof QaError && e.exitCode === EXIT.USAGE && e.code === 'usage.bad-geometry' && re.test(e.message), String(re));
  }
  const fc = writeJson(path.join(dir, `bad${n++}.json`), { format: GEOMETRY_FORMAT, frameCount: 12, props: [ok] });
  assert.throws(() => readGeometry(fc, { filmFrameCount: 48 }), /frameCount 是 12，作品描述的帧数是 48/);
  const notJson = path.join(dir, 'broken.json');
  fs.writeFileSync(notJson, '{');
  assert.throws(() => readGeometry(notJson), /不是合法 JSON/);
});
