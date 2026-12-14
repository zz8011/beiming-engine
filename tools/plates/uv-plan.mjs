#!/usr/bin/env node
// 规划网格贴图布局，校验通过后写出普通数组和每个三角形的来源。
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeMesh } from '../../engine/form/bvh.js';
import { atlasMetrics, auditUvHealth, joinRectStrips, packMultiPageUv, repackWeightedUv,
  splitOversizedIslands, unwrapPreservingSeams } from '../../engine/form/uv.js';
import { CliError, defineCommand, isMain, repoRel, runCli, sha256 } from '../../core/foundation/cli.mjs';

function readInput(file) {
  try {
    const input = JSON.parse(readFileSync(file,'utf8')), mesh = makeMesh(input);
    for (const [name,valid] of [['weight',x => Number.isFinite(x) && x > 0],['seen',x => x === 0 || x === 1]]) {
      const values = input[name];
      if (values === undefined) continue;
      if (!Array.isArray(values) || values.length !== mesh.tris.length/3) throw new RangeError(name+' 长度不正确');
      if (!values.every(valid)) throw new RangeError(name+' 含有无效值');
    }
    return { mesh, weight: input.weight, seen: input.seen };
  } catch (err) {
    const reason = err.code ? '读取输入文件失败（'+err.code+'）' : err instanceof SyntaxError ? '输入文件不是有效的 JSON' : err.message;
    throw new CliError('usage.bad-input',reason,'检查输入文件、JSON 数组与三角形数量');
  }
}

function faceArea({ verts, tris }, t) {
  const p = k => verts.subarray(3*tris[3*t+k],3*tris[3*t+k]+3), [a,b,c] = [p(0),p(1),p(2)];
  const e = [b[0]-a[0],b[1]-a[1],b[2]-a[2]], f = [c[0]-a[0],c[1]-a[1],c[2]-a[2]];
  return Math.hypot(e[1]*f[2]-e[2]*f[1],e[2]*f[0]-e[0]*f[2],e[0]*f[1]-e[1]*f[0])/2;
}

// 切点坐标按双精度舍入，误差随坐标量级和周长增长，远离原点的细小面不能只按相对面积判。
function coverageTolerance({ verts, tris }, t, area) {
  const p = k => verts.subarray(3*tris[3*t+k],3*tris[3*t+k]+3), q = [p(0),p(1),p(2)];
  const reach = Math.max(...q.flatMap(v => [...v].map(Math.abs)));
  const perimeter = q.reduce((s,v,k) => s+Math.hypot(...v.map((x,i) => x-q[(k+1)%3][i])),0);
  return Math.max(1e-6*area,64*Number.EPSILON*reach*perimeter);
}

// 各步都保持面序，triSource 指回输入面；切块丢面或重复出面都会让某个原面的面积对不上。
export function checkCoverage(input, output, triSource) {
  const n = input.tris.length/3, sums = new Float64Array(n), counts = new Uint32Array(n);
  triSource.forEach((t,i) => { sums[t] += faceArea(output,i); counts[t]++; });
  const bad = [];
  sums.forEach((sum,t) => {
    const area = faceArea(input,t);
    if (!counts[t] || Math.abs(sum-area) > coverageTolerance(input,t,area)) bad.push(t);
  });
  if (!bad.length) return;
  const t = bad[0], area = faceArea(input,t);
  const what = !counts[t] ? '切块后没有对应的输出面' : area > 0 ? `切块后的面积为原面的 ${+(sums[t]/area).toPrecision(6)} 倍` : `面积为零，切块后的面积却为 ${+sums[t].toPrecision(6)}`;
  throw new CliError('contract.uv-coverage',`第 ${t} 个三角形${what}，共 ${bad.length} 个原面不守恒`,'检查该面的贴图坐标是否退化');
}

function plan({ mesh, weight, seen }, pages, mode) {
  const input = mesh, health = auditUvHealth(mesh);
  if (mode === 'never' && !health.healthy) throw new CliError('contract.uv-unhealthy',health.problems.join('，'),'使用 --unwrap auto 重展');
  let unwrap = null, weighted = null, strips, split, packed;
  try {
    if (mode === 'always' || (mode === 'auto' && !health.healthy)) {
      const r = unwrapPreservingSeams(mesh);
      unwrap = { islands: r.islands, preservedCharts: r.preservedCharts, unwrappedCharts: r.unwrappedCharts, preservedSurface: r.preservedSurface };
      mesh = r.mesh;
    }
    const joined = joinRectStrips(mesh);
    strips = { before: joined.before, islands: joined.islands };
    mesh = joined.mesh;
    if (weight !== undefined || seen !== undefined) {
      const r = repackWeightedUv(mesh,{ weight, seen });
      weighted = { islands: r.islands, gain: r.gain };
      mesh = r.mesh;
    }
    split = splitOversizedIslands(mesh,{ pages });
    packed = packMultiPageUv(split.mesh,{ pages, cls: split.triPiece });
  } catch (err) {
    if (err instanceof RangeError) throw new CliError('contract.uv-plan',err.message,'检查网格的几何尺寸与贴图坐标');
    throw err;
  }
  checkCoverage(input,packed.mesh,split.triSource);
  const metrics = atlasMetrics(packed.mesh);
  if (metrics.overlap || metrics.flipped || metrics.outOfRange)
    throw new CliError('contract.uv-layout',`布局验收发现重叠 ${metrics.overlap}、翻面 ${metrics.flipped}、越界 ${metrics.outOfRange}`,'检查输入面的朝向与接缝');
  const { grid, islands, gain, fill, fingerprint } = packed;
  return { mesh: packed.mesh, triSource: split.triSource, data: { health, unwrap, strips, weighted,
    split: { limit: split.limit, cut: split.cut, pieces: split.pieces }, pages, grid, islands, gain, fill: Array.from(fill), fingerprint, metrics } };
}

function writePlan(input, out, { mesh, triSource, data }, force) {
  const body = {};
  for (const key of ['verts','tris','uvs','colors','triMat','triPart','partNames']) {
    if (mesh[key] !== undefined) body[key] = Array.from(mesh[key]);
  }
  const text = JSON.stringify({ ...body, triSource: Array.from(triSource), pages: data.pages, grid: data.grid, fingerprint: data.fingerprint })+'\n';
  // 先按文件系统语义解析原样的输出目录，符号链接后的 .. 不能被字符串拼接提前消掉。
  mkdirSync(out,{ recursive: true });
  const file = join(realpathSync.native(out),'uv-plan.json');
  // 目标就是输入本身时，覆盖会丢掉输入里的权重等字段，传了 --force 也拒绝。
  let target = null;
  try { target = statSync(file,{ bigint: true }); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const source = statSync(input,{ bigint: true });
  if (target && target.dev === source.dev && target.ino === source.ino)
    throw new CliError('usage.out-is-input','输出的 uv-plan.json 就是输入文件','更换输出目录，或给输入文件改名');
  let tmp, fd;
  for (let i = 0; fd === undefined; i++) {
    tmp = file+'.'+process.pid+'.'+i+'.tmp';
    try { fd = openSync(tmp,'wx'); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  try {
    try { writeFileSync(fd,text); } finally { closeSync(fd); }
    if (force) { renameSync(tmp,file); }
    else {
      // 硬链接原子占用目标名，并发的另一个规划也无法覆盖已有文件。
      try { linkSync(tmp,file); } catch (err) {
        if (err.code === 'EEXIST') throw new CliError('usage.out-exists','uv-plan.json 已存在','更换输出目录，或使用 --force');
        throw err;
      }
    }
  } finally {
    rmSync(tmp,{ force: true });
  }
  return { path: repoRel(resolve(import.meta.dirname,'../..'),file), sha256: sha256(text), kind: 'file' };
}

export const command = defineCommand({
  name: 'plates:uv-plan',
  summary: '体检网格贴图坐标，保缝重展、拼接条带并生成分页布局',
  usage: ['node tools/plates/uv-plan.mjs <网格.json> --out <目录> [--pages 1|4|16] [--unwrap auto|always|never] [--dry-run] [--force] [--json]'],
  positionals: [{ name: 'input', label: '<网格.json>', describe: '含顶点与三角形的网格 JSON' }],
  options: {
    out: { type: 'string', arg: '<目录>', describe: '写入 uv-plan.json 的目录' },
    pages: { type: 'string', arg: '<1|4|16>', default: '1', describe: '贴图页数，默认 1' },
    unwrap: { type: 'string', arg: '<模式>', default: 'auto', describe: 'auto 按体检重展，always 总是重展，never 要求输入健康' },
    'dry-run': { type: 'boolean', describe: '执行完整规划与验收，仅报告结果' },
    force: { type: 'boolean', describe: '替换已有的 uv-plan.json' },
  },
  exitCodes: { 0: '成功', 1: '运行失败', 2: '用法错误', 4: '布局或验收未通过' },
  run(ctx) {
    const o = ctx.opts;
    if (!['1','4','16'].includes(o.pages)) throw new CliError('usage.bad-pages','页数只能是 1、4 或 16','使用 --pages 1、4 或 16');
    if (!['auto','always','never'].includes(o.unwrap)) throw new CliError('usage.bad-unwrap','无效的重展模式','使用 --unwrap auto、always 或 never');
    if (!o['dry-run'] && !o.out) throw new CliError('usage.missing-out','缺少输出目录','指定 --out <目录> 或 --dry-run');
    const result = plan(readInput(ctx.args.input),Number(o.pages),o.unwrap), { data } = result;
    const outputs = [];
    if (!o['dry-run']) {
      try { outputs.push(writePlan(ctx.args.input,o.out,result,o.force)); } catch (err) {
        if (err instanceof CliError || !err.code) throw err;
        throw new CliError('failure.io','写入 uv-plan.json 失败（'+err.code+'）','检查输出目录的权限、文件系统与可用空间');
      }
    }
    ctx.out('输入体检：'+(data.health.healthy ? '健康' : data.health.problems.join('，')));
    ctx.out(`布局：${data.islands} 片，${data.pages} 页`);
    ctx.out('指纹：'+data.fingerprint);
    ctx.out(outputs.length ? '已写入 '+outputs[0].path : '试算完成');
    return { data, outputs };
  },
});

if (isMain(import.meta.url)) await runCli(command);
