// 北冥 QA · 几何记录：作品出片前写进运行目录的 work/geometry.json，给 layer-a、sweep 两组检查用。
// 只看几何，不看画面。形状（format 必须是 beiming.qa.geometry/1）：
//   { format, ground?: 米（缺省 0）, frameCount?: 正整数（有道具带 frames 时必填，有作品描述时须等于作品帧数）,
//     props: [{ name, mesh: { verts, tris, triPart?, partNames? }, standing?, material?, contact?: [道具名], frames?: [x,y,z, qx,qy,qz,qw, s, …] }] }
// frames 每帧 8 个数：位置、单位四元数、等比缩放；没有 frames 的道具静止，网格坐标就是世界坐标。
//
//   readGeometry(file, { filmFrameCount }) → { file, ground, frameCount, props: [{ name, mesh, standing, material, contact, frames }] }
//     记录省略 frameCount 时返回的 frameCount 沿用 filmFrameCount（都没有为 null）
//   poseVerts(verts, frames, f) → 第 f 帧变到世界坐标的顶点（Float64Array）；frames 为 null 时原样返回
// 记录不合规一律抛用法错误（exit 2，错误码 usage.bad-geometry，出片编排靠它与参数不匹配区分开），报错写清是哪个道具的哪个字段、应该是什么。
import fs from 'node:fs';
import { makeMesh } from '../../../engine/form/bvh.js';
import { usageError } from './cli-kit.mjs';

export const GEOMETRY_FORMAT = 'beiming.qa.geometry/1';
const HINT = '照 docs/quality/QA-GATE.md 第 4.7 节的形状改几何记录';
const bad = msg => usageError(`几何记录不合规：${msg}`, HINT, 'usage.bad-geometry');
// 报错里回显收到的值：记录来自 JSON，非字符串一律按 JSON 写，避免对象的 toString 被改掉时拼报错本身抛错
const show = v => (typeof v === 'string' ? v : JSON.stringify(v));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function readGeometry(file, { filmFrameCount = null } = {}) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw bad(`${file} 读不出来或不是合法 JSON：${e.message}`); }
  if (!isObj(doc)) throw bad('顶层应该是一个对象');
  if (doc.format !== GEOMETRY_FORMAT) throw bad(`format 应该是「${GEOMETRY_FORMAT}」，收到「${show(doc.format)}」`);
  const ground = doc.ground === undefined ? 0 : doc.ground;
  if (typeof ground !== 'number' || !Number.isFinite(ground)) throw bad('ground（地面高度，米）应该是有限数');
  if (!Array.isArray(doc.props) || !doc.props.length) throw bad('props 应该是至少有一个道具的数组');
  const anyFrames = doc.props.some(p => isObj(p) && p.frames !== undefined);
  const frameCount = doc.frameCount === undefined ? null : doc.frameCount;
  if (doc.frameCount !== undefined && !(Number.isInteger(frameCount) && frameCount > 0)) throw bad(`frameCount 应该是正整数，收到「${show(doc.frameCount)}」`);
  if (anyFrames && frameCount === null) throw bad('有道具带 frames 时 frameCount 必填（正整数）');
  if (frameCount !== null && filmFrameCount !== null && frameCount !== filmFrameCount) throw bad(`frameCount 是 ${frameCount}，作品描述的帧数是 ${filmFrameCount}，两者应该相等`);

  const names = new Set();
  const props = doc.props.map((p, i) => {
    if (!isObj(p)) throw bad(`props[${i}] 应该是对象`);
    if (typeof p.name !== 'string' || !p.name) throw bad(`props[${i}] 的 name 必填（非空字符串）`);
    const who = `道具「${p.name}」`;
    if (names.has(p.name)) throw bad(`${who}重名，name 应该互不重复`);
    names.add(p.name);
    if (!isObj(p.mesh)) throw bad(`${who}的 mesh 必填（含 verts、tris 的对象）`);
    let mesh;
    try { mesh = makeMesh(p.mesh); } catch (e) { throw bad(`${who}的 mesh 不对：${e.message}`); }
    if (!mesh.tris.length) throw bad(`${who}的 mesh.tris 应该至少有一个三角形`);
    if (p.standing !== undefined && typeof p.standing !== 'boolean') throw bad(`${who}的 standing 应该是 true 或 false`);
    if (p.material !== undefined && typeof p.material !== 'string') throw bad(`${who}的 material 应该是字符串`);
    if (p.contact !== undefined && !(Array.isArray(p.contact) && p.contact.every(n => typeof n === 'string'))) throw bad(`${who}的 contact 应该是道具名数组`);
    let frames = null;
    if (p.frames !== undefined) {
      if (!Array.isArray(p.frames) || p.frames.length !== 8 * frameCount) throw bad(`${who}的 frames 长度应该是 8 × frameCount = ${8 * frameCount}，收到 ${Array.isArray(p.frames) ? p.frames.length : '非数组'}`);
      frames = new Float64Array(p.frames.length);
      for (let f = 0; f < frameCount; f++) {
        const k = 8 * f, row = p.frames.slice(k, k + 8);
        if (!row.every(x => typeof x === 'number' && Number.isFinite(x))) throw bad(`${who}的 frames 第 ${f} 帧含有非有限数`);
        const qn = Math.hypot(row[3], row[4], row[5], row[6]);
        if (Math.abs(qn - 1) > 1e-3) throw bad(`${who}的 frames 第 ${f} 帧四元数长度是 ${qn.toFixed(4)}，应该是单位四元数`);
        if (!(row[7] > 0)) throw bad(`${who}的 frames 第 ${f} 帧缩放应该大于 0，收到 ${row[7]}`);
        frames.set([row[0], row[1], row[2], row[3] / qn, row[4] / qn, row[5] / qn, row[6] / qn, row[7]], k);
      }
    }
    return { name: p.name, mesh, standing: p.standing ?? false, material: p.material ?? null, contact: p.contact ?? [], frames };
  });
  for (const p of props) for (const n of p.contact) {
    if (!names.has(n)) throw bad(`道具「${p.name}」的 contact 里有不存在的道具名「${n}」`);
    if (n === p.name) throw bad(`道具「${p.name}」的 contact 不应该写自己`);
  }
  return { file, ground, frameCount: frameCount ?? filmFrameCount, props };
}

// p' = s · R(q) · p + t
export function poseVerts(verts, frames, f) {
  if (!frames) return verts;
  const k = 8 * f, [tx, ty, tz, x, y, z, w, s] = frames.subarray(k, k + 8);
  const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - z * w), r02 = 2 * (x * z + y * w);
  const r10 = 2 * (x * y + z * w), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - x * w);
  const r20 = 2 * (x * z - y * w), r21 = 2 * (y * z + x * w), r22 = 1 - 2 * (x * x + y * y);
  const out = new Float64Array(verts.length);
  for (let i = 0; i < verts.length; i += 3) {
    const a = verts[i], b = verts[i + 1], c = verts[i + 2];
    out[i] = s * (r00 * a + r01 * b + r02 * c) + tx;
    out[i + 1] = s * (r10 * a + r11 * b + r12 * c) + ty;
    out[i + 2] = s * (r20 * a + r21 * b + r22 * c) + tz;
  }
  return out;
}
