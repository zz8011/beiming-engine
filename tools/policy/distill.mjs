import { readFileSync, writeFileSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { CliError, defineCommand, runCli, isMain } from '../../core/foundation/cli.mjs';
import { evalInt8Mlp, encodePolicyTable, decodePolicyTable, formatPolicyTables } from '../../engine/form/policy-mlp.js';
import { processSeed } from './hull-worker.mjs';
import { trainMlp, forwardFp, quantizeMlp } from './train-mlp.mjs';

const dims = [16, 32, 16, 1];
const defaultTarget = fileURLToPath(new URL('../../engine/form/policy-mlp.js', import.meta.url));

const entryLine = /^ {2}([a-z][A-Za-z0-9]*): Object\.freeze\(\{ dims: \[([\d, ]+)\], weights: '([A-Za-z0-9+/=]*)', range: '([A-Za-z0-9+/=]*)' \}\),$/;

// 目标文件只当文本读，不装载执行；区间必须逐字节是运行库生成的格式，写回才不会删掉别的代码。
function parseTables(section) {
  const tables = {};
  for (const line of section.split(/\r?\n/).slice(2, -3)) {
    const m = entryLine.exec(line);
    if (!m || Object.hasOwn(tables, m[1])) return null;
    tables[m[1]] = { dims: m[2].split(', ').map(Number), weights: m[3], range: m[4] };
  }
  try { return formatPolicyTables(tables) === section.replaceAll('\r\n', '\n') ? tables : null; } catch { return null; }
}

function readTarget(path) {
  const raw = readFileSync(path), source = raw.toString('utf8');
  // 解码有损的文件写回会改坏区间外的字节。
  if (!Buffer.from(source).equals(raw)) throw new CliError('contract.policy-encoding', '目标文件不是合法的 UTF-8，拒绝写回', { hint: '先把文件转成 UTF-8' });
  const start = '// === POLICY_WEIGHTS_START ===', end = '// === POLICY_WEIGHTS_END ===';
  const lo = source.indexOf(start), hi = source.indexOf(end);
  const endLine = source.slice(hi + end.length).match(/^\r?\n/);
  if (lo < 0 || hi <= lo || lo !== source.lastIndexOf(start) || hi !== source.lastIndexOf(end)
    || (lo > 0 && source[lo - 1] !== '\n') || !/^\r?\n/.test(source.slice(lo + start.length))
    || source[hi - 1] !== '\n' || !endLine) {
    throw new CliError('contract.policy-markers', '目标文件里找不到唯一的权重标记区间');
  }
  const stop = hi + end.length + endLine[0].length;
  const tables = parseTables(source.slice(lo, stop));
  if (!tables || /^(?:export\s+)?(?:const|let|var|class|function\*?)\s+POLICY_TABLES\b/m.test(source.slice(0, lo) + source.slice(stop))) {
    throw new CliError('contract.policy-section', '权重标记区间里不是蒸馏命令生成的权重表，或区间外另有 POLICY_TABLES 声明，拒绝写回',
      { hint: '把区间恢复成只含权重表的原样，别的代码挪到区间外' });
  }
  return { raw, source, lo, end: stop, tables };
}

export function writeTable(target, entry) {
  const { raw, source, lo, end, tables } = readTarget(target);
  const section = formatPolicyTables({ ...tables, hull: entry });
  // 同目录暂写后替换，写盘失败时保留原有权重。
  const temp = mkdtempSync(join(dirname(target), '.policy-write-'));
  try {
    const staged = join(temp, 'table');
    writeFileSync(staged, source.slice(0, lo) + section + source.slice(end), { mode: statSync(target).mode });
    if (!readFileSync(target).equals(raw)) throw new CliError('busy.policy-target', '目标文件在蒸馏期间发生变化');
    renameSync(staged, target);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function collect(from, count, jobs, table) {
  const seeds = Array.from({ length: count }, (_, i) => from + i);
  if (jobs === 1) return seeds.map(seed => processSeed(seed, table));
  const workers = [];
  try {
    const batches = Array.from({ length: jobs }, () => []);
    seeds.forEach((seed, i) => batches[i % jobs].push(seed));
    const chunks = await Promise.all(batches.map(batch => new Promise((done, fail) => {
      const worker = new Worker(new URL('./hull-worker.mjs', import.meta.url), { workerData: { seeds: batch, table } });
      workers.push(worker);
      worker.once('message', done);
      worker.once('error', fail);
      worker.once('exit', code => fail(new CliError('failure.policy-worker', '子线程在返回结果前退出，退出码 ' + code)));
    })));
    return chunks.flat().sort((a, b) => a.seed - b.seed);
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
}

function trainingRows(shapes) {
  const rows = { x: [], y: [], group: [] };
  let count = 0;
  for (const shape of shapes) for (const { features, targets } of shape.groups) {
    for (let i = 0; i < features.length; i++) {
      rows.x.push(features[i]);
      rows.y.push(targets[i]);
      rows.group.push(count);
    }
    count++;
  }
  return { rows, count };
}

function recallAt(shapes, score) {
  const hits = { 1: 0, 4: 0, 8: 0 };
  let count = 0;
  for (const shape of shapes) for (const { features, targets } of shape.groups) {
    const best = Math.max(...targets);
    if (best < 1e-4) continue;
    count++;
    const ranked = features.map((x, i) => ({ i, s: score(x) })).sort((a, b) => b.s - a.s || a.i - b.i);
    for (const k of [1, 4, 8]) {
      if (ranked.slice(0, k).some(({ i }) => targets[i] >= 0.9 * best)) hits[k]++;
    }
  }
  for (const k of [1, 4, 8]) hits[k] = count ? hits[k] / count : 0;
  return hits;
}

function geometryMetrics(shapes) {
  const rings = shapes.filter(s => s.seed % 4 === 1);
  const mean = (list, key) => list.length ? list.reduce((sum, s) => sum + s[key], 0) / list.length : null;
  return { off: mean(shapes, 'off'), on: mean(shapes, 'on'), ringOff: mean(rings, 'off'), ringOn: mean(rings, 'on') };
}

async function distill({ args, opts, log, out }) {
  if (args.policy !== 'hull') throw new CliError('usage.unknown-policy', '目前只能蒸馏 hull');
  const target = resolve(opts.target);
  readTarget(target);
  const start = performance.now();
  const train = [opts['train-from'], opts['train-count']], val = [opts['val-from'], opts['val-count']];
  const { rows, count } = trainingRows(await collect(...train, opts.jobs));
  if (!rows.x.length) throw new CliError('contract.policy-no-data', '训练造型没有产生任何样本');
  log.info('训练样本 ' + rows.x.length + ' 行，' + count + ' 组');
  const validation = await collect(...val, opts.jobs);
  log.info('留出造型 ' + validation.length + ' 个，开始全批训练');
  const { fp } = trainMlp({ dims, rows, epochs: opts.epochs, seed: opts.seed });
  const entry = encodePolicyTable(quantizeMlp(fp, dims, rows.x)), table = decodePolicyTable(entry);
  const recall = { fp: recallAt(validation, x => forwardFp(fp, dims, x)), int8: recallAt(validation, x => evalInt8Mlp(table, x)[0]) };
  const shapes = await collect(...val, opts.jobs, table);
  const concavity = geometryMetrics(shapes);
  const rawWorst = shapes.reduce((max, s) => Math.max(max, s.raw), -Infinity);
  const gates = [];
  const gate = (name, value, limit, ok) => gates.push({ name, value, limit, ok });
  gate('recall8', recall.int8[8], 0.85, recall.int8[8] >= 0.85);
  const drift = Math.abs(recall.fp[8] - recall.int8[8]);
  gate('quantDrift', drift, 0.03, drift <= 0.03);
  const ratio = concavity.on / concavity.off;
  const ring = concavity.ringOff === null ? null : concavity.ringOn / concavity.ringOff;
  gate('meanConcavity', ratio, 0.6, ratio <= 0.6);
  gate('ringConcavity', ring, 0.5, ring === null || ring <= 0.5);
  gate('rawWorst', rawWorst, 0.2, rawWorst <= 0.2);
  const safe = shapes.every(s => s.neverWorse);
  gate('neverWorse', safe, true, safe);
  const data = { policy: 'hull', dims, bytes: table.bytes, seeds: { train, val }, epochs: opts.epochs,
    rows: rows.x.length, groups: count, recall, concavity, rawWorst, gates, table: entry, written: false };
  const failed = gates.filter(g => !g.ok);
  if (failed.length) throw new CliError('contract.policy-gate', '蒸馏结果没有通过验收：' + failed.map(g => g.name).join('、'), { data });
  writeTable(target, entry);
  data.written = true;
  log.info('蒸馏与验收耗时 ' + ((performance.now() - start) / 1000).toFixed(3) + ' 秒');
  out('已写入凸包策略，权重段 ' + table.bytes + ' 字节');
  return { data };
}

const command = defineCommand({
  name: 'policy-distill', summary: '用精确两步切分蒸馏凸包候选排序策略',
  usage: ['node tools/policy/distill.mjs hull [选项]'],
  positionals: [{ name: 'policy', describe: '策略名 hull' }],
  options: {
    seed: { type: 'integer', default: 517, describe: '网络初始化种子' },
    'train-from': { type: 'integer', min: 0, default: 10000, describe: '训练造型起始种子' },
    'train-count': { type: 'integer', min: 0, default: 160, describe: '训练造型数' },
    'val-from': { type: 'integer', min: 0, default: 20000, describe: '留出造型起始种子' },
    'val-count': { type: 'integer', min: 1, default: 64, describe: '留出造型数' },
    epochs: { type: 'integer', min: 1, default: 300, describe: '全批训练轮数' },
    jobs: { type: 'integer', min: 1, default: Math.min(8, availableParallelism()), describe: '几何采样线程数' },
    target: { type: 'string', default: defaultTarget, describe: '要更新权重区间的模块' },
  },
  run: distill,
});
if (isMain(import.meta.url)) runCli(command);
