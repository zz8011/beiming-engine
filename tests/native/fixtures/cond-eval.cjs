// 端到端测试用的替身外置整备工具：测试在输入目录里写一个名为 eval 的文件加载它，
// 适配器以「node eval --in <输入> --out <输出> …」调用。读输入 GLB 的第 0 个网格第 0 个图元，
// 走纯 JS 整备链后写成 GLB，stdout 打一行 {"ok":true,"tris":<面数>}。
const { join } = require('node:path');
const { readFileSync, writeFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

const root = join(__dirname, '..', '..', '..');
const load = p => import(pathToFileURL(join(root, p)).href);
const args = process.argv.slice(2);
const after = flag => args[args.indexOf(flag) + 1];

(async () => {
  const [{ conditionMesh, meshToGlb }, { parseGlb, readAccessor }, { makeMesh }] = await Promise.all([
    load('tools/eval/stress.mjs'), load('engine/native/bridge/quantize.mjs'), load('engine/form/bvh.js')]);
  const { json, bin } = parseGlb(readFileSync(after('--in')));
  const prim = json.meshes[0].primitives[0];
  const mesh = conditionMesh(makeMesh({ verts: readAccessor(json, bin, prim.attributes.POSITION), tris: readAccessor(json, bin, prim.indices) }));
  writeFileSync(after('--out'), meshToGlb(mesh));
  console.log(JSON.stringify({ ok: true, tris: mesh.tris.length / 3 }));
})().catch(e => { console.error(e.message); process.exitCode = 1; });
