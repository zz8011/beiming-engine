import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import * as jobs from './index.mjs';
import { withFileLock } from './ledger.mjs';

const api = new URL('./index.mjs', import.meta.url).href;
const zeroTiers = { fable: 0, opus: 0, sonnet: 0, haiku: 0, other: 0 };
const baseRow = { jobId: 'j-1', kind: 'draft', rev: 0, status: 'succeeded', wallMs: 10, renderedFrames: 2, deliveredFrames: 0, diskBytes: 7 };

function tempDir(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `bm-a15-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 一个已发布修订 0 的最小工作区，外加接好执行器的队列。
function queueFixture(t, handlers) {
  const workspace = jobs.openWorkspace(tempDir(t, 'queue'));
  const film = { format: 'film/3.0', id: 'demo', output: { size: [16, 16], fps: '24', frames: 1 },
    shots: [{ id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'build-script', entry: 'shots/s01.mjs', colorRef: 'scene' }],
    style: { view: { scene: 'linear', display: 'srgb' } }, predicates: { base: [] }, delivery: { master: 'test' } };
  writeFileSync(workspace.resolve('film.json'), JSON.stringify(film));
  writeFileSync(workspace.resolve('shots/s01.mjs'), 'initial');
  const snapshot = workspace.commitRevision(0);
  return { workspace, snapshot, queue: jobs.loadQueue(workspace.root, { handlers }) };
}

test('A15-1 作业账本单行六维字段与从帧元数据 renderMs 累加显卡秒', () => {
  assert.equal(typeof jobs.appendJobLedger, 'function', '缺少 appendJobLedger 导出');
  assert.equal(typeof jobs.readJobLedger, 'function', '缺少 readJobLedger 导出');
  assert.equal(typeof jobs.summarizeJobLedger, 'function', '缺少 summarizeJobLedger 导出');
  assert.equal(typeof jobs.quoteFromDraft, 'function', '缺少 quoteFromDraft 导出');
  assert.equal(typeof jobs.measureDiskBytes, 'function', '缺少 measureDiskBytes 导出');

  const dir = mkdtempSync(join(tmpdir(), 'bm-a15-one-'));
  try {
    writeFileSync(join(dir, 'frame-0.bin'), Buffer.alloc(4096, 1));
    writeFileSync(join(dir, 'frame-1.bin'), Buffer.alloc(2048, 2));
    const disk = jobs.measureDiskBytes(dir);
    assert.equal(disk, 6144);

    const ledgerPath = join(dir, 'ledger.jsonl');
    const row = jobs.appendJobLedger(ledgerPath, {
      jobId: 'j-1',
      kind: 'deliver',
      rev: 3,
      status: 'succeeded',
      wallMs: 12450,
      frameMetas: [{ timing: { renderMs: 1250 } }, { timing: { renderMs: 1750 } }],
      tokensByTier: { opus: 42000, sonnet: 18000, fable: 5000 },
      renderedFrames: 180,
      deliveredFrames: 300,
      workspaceDir: dir,
    });

    assert.deepEqual([row.format, row.seq, row.jobId, row.attempt, row.gpuKnown], ['job-ledger/0.1', 1, 'j-1', 1, true]);
    assert.equal(row.gpuSeconds, 3);
    assert.deepEqual(row.tokensByTier, { fable: 5000, opus: 42000, sonnet: 18000, haiku: 0, other: 0 });
    assert.equal(row.totalTokens, 65000);
    assert.equal(row.renderedFrames, 180);
    assert.equal(row.deliveredFrames, 300);
    assert.ok(row.diskBytes >= 6144);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A15-2 渲染前按草稿帧实测耗时报价 quoteFromDraft', () => {
  // 草稿 960x540, 16 spp, 渲了 3 帧共 4.5 秒（每帧 1.5s）
  // 终渲 1920x1080（面积 ×4）, 32 spp（采样 ×2）, 共 180 帧 => 1.5 * 4 * 2 * 180 = 2160 秒
  const quote = jobs.quoteFromDraft({
    draftFrames: 3,
    draftGpuSeconds: 4.5,
    draftWallMs: 5100,
    draftSize: [960, 540],
    draftSamples: 16,
    targetFrames: 180,
    targetSize: [1920, 1080],
    targetSamples: 32,
  });
  assert.ok(Math.abs(quote.estimatedGpuSeconds - 2160) < 1e-6);
  assert.ok(quote.estimatedWallMs >= 2160 * 1000);
  assert.equal(quote.areaScale, 4);
  assert.equal(quote.sampleScale, 2);
});

test('A15-3 连续 20 次重复作业记账与汇总对账误差 <= 1%', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-a15-twenty-'));
  try {
    const ledgerPath = join(dir, 'ledger.jsonl');
    let truthWall = 0;
    let truthGpu = 0;
    let truthTok = 0;
    let truthRendered = 0;
    let truthDelivered = 0;

    for (let i = 1; i <= 20; i++) {
      const wallMs = 40000 + i * 317;
      const frameMetas = Array.from({ length: 10 }, (_, k) => ({ timing: { renderMs: 210.5 + i * 3.2 + k } }));
      const gpuSec = frameMetas.reduce((s, m) => s + m.timing.renderMs, 0) / 1000;
      const opus = 300000 + i * 1500;
      const sonnet = 120000 + i * 800;
      const fable = 8500 + i * 100;
      const renderedFrames = 300;
      const deliveredFrames = i % 5 === 0 ? 0 : 300;

      truthWall += wallMs;
      truthGpu += gpuSec;
      truthTok += opus + sonnet + fable;
      truthRendered += renderedFrames;
      truthDelivered += deliveredFrames;

      jobs.appendJobLedger(ledgerPath, {
        jobId: `j-${i}`,
        kind: 'delegate',
        rev: 2,
        status: deliveredFrames ? 'succeeded' : 'failed',
        wallMs,
        frameMetas,
        tokensByTier: { opus, sonnet, fable },
        renderedFrames,
        deliveredFrames,
        diskBytes: 8_000_000 + i * 1024,
      });
    }

    const rows = jobs.readJobLedger(ledgerPath);
    assert.equal(rows.length, 20);
    const sum = jobs.summarizeJobLedger(rows);
    assert.equal(sum.count, 20);
    assert.equal(sum.succeeded, 16);
    assert.ok(Math.abs(sum.wallMs - truthWall) / truthWall <= 0.01);
    assert.ok(Math.abs(sum.gpuSeconds - truthGpu) / truthGpu <= 0.01, `gpu diff: ${sum.gpuSeconds} vs ${truthGpu}`);
    assert.ok(Math.abs(sum.totalTokens - truthTok) / truthTok <= 0.01);
    assert.equal(sum.renderedFrames, truthRendered);
    assert.equal(sum.deliveredFrames, truthDelivered);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A15-4 显式值优先、磁盘统计不跟符号链接、坏入参与坏行一律报错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-a15-edge-'));
  try {
    mkdirSync(join(dir, 'ws/frames'), { recursive: true });
    writeFileSync(join(dir, 'ws/frames/a.bin'), Buffer.alloc(1000));
    writeFileSync(join(dir, 'ws/b.bin'), Buffer.alloc(24));
    writeFileSync(join(dir, 'outside.bin'), Buffer.alloc(5000));
    symlinkSync(join(dir, 'outside.bin'), join(dir, 'ws/file-link'));
    symlinkSync(join(dir, 'ws'), join(dir, 'ws/frames/loop'));
    assert.equal(jobs.measureDiskBytes(join(dir, 'ws')), 1024);
    assert.equal(jobs.measureDiskBytes(join(dir, 'missing')), 0);

    const ledgerPath = join(dir, 'nested/ledger.jsonl');
    const base = { jobId: 'j-1', kind: 'draft', rev: 0, status: 'stopped', wallMs: 10, renderedFrames: 2, deliveredFrames: 0, diskBytes: 7 };
    // 显式 gpuSeconds 与 diskBytes 压过帧元数据与目录实测，不相加。
    const explicit = jobs.appendJobLedger(ledgerPath, { ...base, gpuSeconds: 9.5, frameMetas: [{ timing: { renderMs: 1000 } }], workspaceDir: join(dir, 'ws') });
    assert.equal(explicit.gpuSeconds, 9.5);
    assert.equal(explicit.diskBytes, 7);
    const measured = jobs.appendJobLedger(ledgerPath, { ...base, jobId: 'j-2', status: 'canceled', diskBytes: undefined, workspaceDir: join(dir, 'ws') });
    assert.deepEqual([explicit.gpuKnown, measured.gpuKnown], [true, false]);
    assert.deepEqual([measured.seq, measured.gpuSeconds, measured.diskBytes, measured.totalTokens], [2, 0, 1024, 0]);

    const bad = [
      { jobId: 'J 1' },
      { kind: '' },
      { status: 'running' },
      { rev: -1 },
      { wallMs: Number.NaN },
      { gpuSeconds: -1 },
      { frameMetas: [{ timing: {} }] },
      { tokensByTier: { gpt: 1 } },
      { tokensByTier: { opus: 1.5 } },
      { renderedFrames: '2' },
      { deliveredFrames: -1 },
      { diskBytes: undefined },
    ];
    for (const patch of bad) assert.throws(() => jobs.appendJobLedger(ledgerPath, { ...base, ...patch }), JSON.stringify(patch));

    // 被拒的行一行都没落盘；汇总可以直接传路径，磁盘取峰值。
    const sum = jobs.summarizeJobLedger(ledgerPath);
    assert.deepEqual(
      [sum.count, sum.succeeded, sum.failed, sum.stopped, sum.canceled, sum.gpuSeconds, sum.maxDiskBytes],
      [2, 0, 0, 1, 1, 9.5, 1024],
    );
    assert.deepEqual(jobs.readJobLedger(join(dir, 'none.jsonl')), []);
    assert.equal(jobs.summarizeJobLedger([]).count, 0);

    appendFileSync(ledgerPath, '{"seq":3,"job":\n');
    assert.throws(() => jobs.readJobLedger(ledgerPath), /第 3 行损坏/);
    assert.throws(() => jobs.appendJobLedger(ledgerPath, base), /第 3 行损坏/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A15-5 一万行累计不漂移，报价拒绝非正数与坏画幅', () => {
  const rows = Array.from({ length: 10000 }, () => ({
    status: 'succeeded', wallMs: 100.1, gpuSeconds: 0.1, tokensByTier: { fable: 0, opus: 1, sonnet: 0, haiku: 0, other: 0 },
    totalTokens: 1, renderedFrames: 1, deliveredFrames: 1, diskBytes: 1,
  }));
  const sum = jobs.summarizeJobLedger(rows);
  assert.ok(Math.abs(sum.gpuSeconds - 1000) / 1000 < 1e-9, `gpu: ${sum.gpuSeconds}`);
  assert.ok(Math.abs(sum.wallMs - 1001000) / 1001000 < 1e-9, `wall: ${sum.wallMs}`);
  assert.equal(sum.tokensByTier.opus, 10000);

  const good = { draftFrames: 2, draftGpuSeconds: 3, draftWallMs: 2000, draftSize: [960, 540], draftSamples: 16, targetFrames: 2, targetSize: [960, 540], targetSamples: 16 };
  // 多卡并行时墙钟可以小于显卡秒，报价保留这个比例。
  assert.deepEqual(jobs.quoteFromDraft(good), { areaScale: 1, sampleScale: 1, perFrameGpuSeconds: 1.5, estimatedGpuSeconds: 3, estimatedWallMs: 2000 });
  for (const patch of [{ draftFrames: 0 }, { draftGpuSeconds: 0 }, { draftWallMs: -1 }, { draftSamples: 0 }, { targetFrames: Number.NaN }, { targetSamples: '32' }, { draftSize: [960] }, { targetSize: [1920, 0] }]) {
    assert.throws(() => jobs.quoteFromDraft({ ...good, ...patch }), JSON.stringify(patch));
  }
});

test('A15-6 队列终态自动结算：20 个真实作业各落一行六维账，对账误差 <= 1%，账本不进快照', async t => {
  const blob = 4096; // 字节
  const costOf = i => ({
    wallMs: 400 + i * 31,
    frameMetas: [{ timing: { renderMs: 120.5 + i } }, { timing: { renderMs: 80 } }],
    tokensByTier: { opus: 1000 + i, haiku: 7 },
    renderedFrames: 2,
    deliveredFrames: i % 5 === 0 ? 0 : 2,
  });
  const { workspace, snapshot, queue } = queueFixture(t, {
    draft: async ({ job, intermediateDir, step }) => {
      writeFileSync(join(intermediateDir, 'frames.bin'), Buffer.alloc(blob));
      await step('render', () => {});
      const cost = costOf(job.payload.i);
      // 失败的作业同样花了钱：成本挂在抛出的错误上。
      if (job.payload.i % 5 === 0) throw Object.assign(new Error('渲染失败'), { cost });
      return { cost };
    },
  });
  const truth = { wallMs: 0, gpuSeconds: 0, tokens: 0, rendered: 0, delivered: 0 };
  for (let i = 1; i <= 20; i += 1) {
    const job = queue.enqueue({ kind: 'draft', rev: 0, payload: { i } });
    const done = await queue.runJob(job.id);
    assert.equal(done.status, i % 5 === 0 ? 'failed' : 'succeeded');
    assert.equal(done.events.at(-1).ledgerError, undefined);
    const cost = costOf(i);
    truth.wallMs += cost.wallMs;
    truth.gpuSeconds += (cost.frameMetas[0].timing.renderMs + 80) / 1000;
    truth.tokens += cost.tokensByTier.opus + 7;
    truth.rendered += 2;
    truth.delivered += cost.deliveredFrames;
  }

  assert.equal(queue.ledgerFile(), workspace.resolve('jobs/ledger.jsonl'));
  const rows = queue.readLedger();
  assert.equal(rows.length, 20);
  rows.forEach((row, index) => {
    const cost = costOf(index + 1);
    assert.deepEqual({ ...row, diskBytes: 0 }, {
      format: 'job-ledger/0.1', seq: index + 1, instance: queue.getJob(`job-${index + 1}`).instance, jobId: `job-${index + 1}`, attempt: 1, kind: 'draft', handler: 'draft', rev: 0,
      status: (index + 1) % 5 === 0 ? 'failed' : 'succeeded', wallMs: cost.wallMs,
      gpuSeconds: (cost.frameMetas[0].timing.renderMs + 80) / 1000, gpuKnown: true,
      tokensByTier: { ...zeroTiers, ...cost.tokensByTier }, totalTokens: cost.tokensByTier.opus + 7,
      renderedFrames: 2, deliveredFrames: cost.deliveredFrames, diskBytes: 0,
    });
    // 磁盘在清理中间产物之前采样，所以算得进已经被清掉的那 4096 字节。
    assert.ok(row.diskBytes >= blob + 'initial'.length, `diskBytes: ${row.diskBytes}`);
    assert.equal(existsSync(workspace.intermediateDir(row.jobId)), false);
  });

  const sum = queue.summarizeLedger();
  assert.deepEqual([sum.count, sum.succeeded, sum.failed, sum.gpuUnknownRows], [20, 16, 4, 0]);
  const within = (actual, expected) => Math.abs(actual - expected) / expected <= 0.01;
  assert.ok(within(sum.wallMs, truth.wallMs) && within(sum.gpuSeconds, truth.gpuSeconds), JSON.stringify(sum));
  assert.deepEqual([sum.wallMs, sum.totalTokens, sum.tokensByTier.haiku, sum.renderedFrames, sum.deliveredFrames],
    [truth.wallMs, truth.tokens, 140, truth.rendered, truth.delivered]);
  assert.equal(sum.maxDiskBytes, Math.max(...rows.map(row => row.diskBytes)));

  // 账本在 jobs/ 下，不属于作品输入：同一修订再发布一次，快照哈希不变。
  assert.deepEqual(workspace.commitRevision(0), snapshot);
  assert.deepEqual(queue.listJobs().length, 20);
});

test('A15-7 未回报成本标 gpuKnown:false，replay 记新轮次，重复结算幂等，按草稿实测报价，记账失败不扣住作业', async t => {
  const { queue } = queueFixture(t, {
    draft: async ({ job }) => {
      await new Promise(resolve => setTimeout(resolve, 20)); // 毫秒
      return job.payload ?? 'ok';
    },
  });
  queue.enqueue({ id: 'plain', kind: 'draft', rev: 0 });
  await queue.runJob('plain');
  let rows = queue.readLedger();
  assert.deepEqual([rows[0].gpuSeconds, rows[0].gpuKnown, rows[0].totalTokens, rows[0].renderedFrames], [0, false, 0, 0]);
  assert.ok(rows[0].wallMs >= 15 && rows[0].wallMs < 5000, `wallMs: ${rows[0].wallMs}`);
  assert.ok(rows[0].diskBytes > 0);
  assert.equal(queue.summarizeLedger().gpuUnknownRows, 1);

  // replay 是新的一轮实际执行，记新行；同一 (jobId, attempt) 的结算再来一次不记。
  assert.equal((await queue.replay('plain')).attempt, 2);
  rows = queue.readLedger();
  assert.deepEqual(rows.map(row => [row.seq, row.jobId, row.attempt]), [[1, 'plain', 1], [2, 'plain', 2]]);
  assert.deepEqual(jobs.appendJobLedger(queue.ledgerFile(), { ...rows[1], wallMs: 999999 }), rows[1]);
  assert.equal(queue.readLedger().length, 2);

  // 排队中取消也是终态：记一行零成本。
  queue.enqueue({ id: 'never', kind: 'draft', rev: 0 });
  await queue.cancelJob('never');
  const canceled = queue.readLedger().at(-1);
  assert.deepEqual([canceled.jobId, canceled.status, canceled.wallMs, canceled.gpuKnown], ['never', 'canceled', 0, false]);

  // 草稿跑完，账本里就有它的实测；终渲前拿它报价：帧数 2 → 3，墙钟 1000 → 1500。
  queue.enqueue({ id: 'draft-1', kind: 'draft', rev: 0, payload: { cost: { wallMs: 1000, gpuSeconds: 3, renderedFrames: 2 } } });
  await queue.runJob('draft-1');
  const target = { draftSize: [960, 540], draftSamples: 16, targetFrames: 3, targetSize: [960, 540], targetSamples: 16 };
  const quote = queue.quoteJobFromDraft({ draftJobId: 'draft-1', ...target });
  assert.deepEqual([quote.estimatedWallMs, quote.estimatedGpuSeconds], [1500, 4.5]);
  assert.throws(() => queue.quoteJobFromDraft({ draftJobId: 'plain', ...target }), /实测/);
  assert.throws(() => queue.quoteJobFromDraft({ draftJobId: 'missing', ...target }), /实测/);
  const explicit = { draftFrames: 2, draftGpuSeconds: 3, draftWallMs: 1000, ...target };
  assert.deepEqual(queue.quoteJobFromDraft(explicit), jobs.quoteFromDraft(explicit));

  // 执行器回报了坏成本，或者账本本身坏了：作业照常到终态，终态事件带 ledgerError，不静默。
  for (const cost of [{ tokensByTier: 100 }, 5, { gpuSeconds: -1 }]) {
    const job = queue.enqueue({ kind: 'draft', rev: 0, payload: { cost } });
    const done = await queue.runJob(job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(typeof done.events.at(-1).ledgerError, 'string', JSON.stringify(cost));
  }
  const before = queue.readLedger().length;
  assert.equal(before, 4);
  appendFileSync(queue.ledgerFile(), 'null\n');
  queue.enqueue({ id: 'after', kind: 'draft', rev: 0 });
  const after = await queue.runJob('after');
  assert.equal(after.status, 'succeeded');
  assert.match(after.events.at(-1).ledgerError, /第 5 行损坏/);
  assert.match(queue.getJob('after').events.at(-1).ledgerError, /第 5 行损坏/);
});

test('A15-8 末行缺换行照样安全追加，坏行按物理行号报错，合法 JSON 的坏记录读入即拒', t => {
  const file = join(tempDir(t, 'strict'), 'ledger.jsonl');
  const first = jobs.appendJobLedger(file, baseRow);
  const good = JSON.stringify(first);
  writeFileSync(file, good); // 一行完整 JSON，末尾没有换行
  assert.deepEqual(jobs.readJobLedger(file), [first]);
  const second = jobs.appendJobLedger(file, { ...baseRow, jobId: 'j-2' });
  assert.equal(second.seq, 2);
  assert.equal(readFileSync(file, 'utf8'), `${good}\n${JSON.stringify(second)}\n`);
  assert.deepEqual(jobs.readJobLedger(file), [first, second]);

  // 空行跳过但占行号：有效行、空行、坏行，坏的是物理第 3 行。
  writeFileSync(file, `${good}\n\n{"seq":3,\n`);
  assert.throws(() => jobs.readJobLedger(file), /第 3 行损坏/);
  writeFileSync(file, `${good}\r\n  \n\n${JSON.stringify(second)}\n`);
  assert.deepEqual(jobs.readJobLedger(file), [first, second]);

  const drop = (row, key) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));
  const badRows = [
    null, [], 7, 'x', true, {},
    { ...first, wallMs: '1200' },
    { ...first, gpuSeconds: null },
    { ...first, renderedFrames: 1.5 },
    { ...first, diskBytes: -1 },
    { ...first, status: 'running' },
    { ...first, format: 'job-ledger/9' },
    { ...first, seq: 0 },
    { ...first, jobId: 'J 1' },
    { ...first, attempt: 0 },
    { ...first, kind: '' },
    { ...first, rev: -1 },
    { ...first, gpuKnown: 'yes' },
    { ...first, tokensByTier: 100 },
    { ...first, tokensByTier: drop(first.tokensByTier, 'haiku') },
    { ...first, tokensByTier: { ...first.tokensByTier, gpt: 1 } },
    { ...first, tokensByTier: { ...first.tokensByTier, opus: '1' } },
    { ...first, totalTokens: 5 },
    drop(first, 'totalTokens'), drop(first, 'attempt'), drop(first, 'deliveredFrames'), drop(first, 'gpuKnown'),
  ];
  for (const bad of badRows) {
    const text = `${good}\n\n${JSON.stringify(bad)}\n`;
    writeFileSync(file, text);
    const label = JSON.stringify(bad);
    assert.throws(() => jobs.readJobLedger(file), /第 3 行损坏/, label);
    assert.throws(() => jobs.summarizeJobLedger(file), /第 3 行损坏/, label);
    // 账本坏着的时候不往上追加，免得把坏账越埋越深。
    assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, jobId: 'j-9' }), /第 3 行损坏/, label);
    assert.equal(readFileSync(file, 'utf8'), text, label);
  }

  // 汇总直接收行数组时同样校验，不让字符串拼接或 NaN 混进总数。
  assert.throws(() => jobs.summarizeJobLedger([first, { ...first, wallMs: '1200' }]), /第 2 条.*wallMs/);
  assert.throws(() => jobs.summarizeJobLedger([null]), /第 1 条/);
  assert.throws(() => jobs.summarizeJobLedger([drop(first, 'totalTokens')]), /totalTokens/);
});

test('A15-9 旧 API 账本兼容读取：作业行映射成六维，请求流水行跳过，默认严格模式拒绝', t => {
  const file = join(tempDir(t, 'legacy'), 'film.ledger.jsonl');
  const modern = jobs.appendJobLedger(join(tempDir(t, 'modern'), 'ledger.jsonl'), { ...baseRow, gpuSeconds: 2, tokensByTier: { opus: 5 } });
  const lines = [
    // beiming/api/server.mjs 的请求流水行
    { seq: 1, step: 'render', ok: true, wallMs: 12, gpuSeconds: 0, tokens: 600, modelTokens: 0, frames: 0 },
    // beiming/api/work.mjs 的作业终态行
    { seq: 2, step: 'job.render', job: 'job-1', rev: 3, status: 'failed', ok: false, wallMs: 1200, gpuSeconds: 1.25, tokens: 0, modelTokens: 90, frames: 4 },
    // 同一个文件里的钩子行：带作业号但不是终态
    { seq: 3, step: 'harvest-hook', job: 'job-1', rev: 3, ok: true, wallMs: 0, gpuSeconds: 0, tokens: 0, modelTokens: 0, frames: 0 },
    { kind: 'request', wallMs: 5 },
    { kind: 'job', jobId: 'job-2', status: 'succeeded', wallMs: 800, tokens: 30, frames: 2, diskBytes: 4096 },
    modern,
  ];
  writeFileSync(file, lines.map(line => `${JSON.stringify(line)}\n`).join(''));

  assert.throws(() => jobs.readJobLedger(file), /第 1 行损坏.*job-ledger\/0\.1/);
  assert.throws(() => jobs.summarizeJobLedger(file), /第 1 行损坏/);

  const rows = jobs.readJobLedger(file, { allowLegacyApiRows: true });
  assert.deepEqual(rows, [
    { legacyApiRow: true, seq: 2, jobId: 'job-1', attempt: 1, kind: 'render', rev: 3, status: 'failed', wallMs: 1200, gpuSeconds: 1.25, gpuKnown: true,
      tokensByTier: { ...zeroTiers, other: 90 }, totalTokens: 90, renderedFrames: 4, deliveredFrames: 0, diskBytes: 0 },
    { legacyApiRow: true, jobId: 'job-2', attempt: 1, kind: 'job', status: 'succeeded', wallMs: 800, gpuSeconds: 0, gpuKnown: false,
      tokensByTier: { ...zeroTiers, other: 30 }, totalTokens: 30, renderedFrames: 2, deliveredFrames: 0, diskBytes: 4096 },
    modern,
  ]);
  const sum = jobs.summarizeJobLedger(file, { allowLegacyApiRows: true });
  assert.deepEqual(
    [sum.count, sum.legacyRows, sum.gpuUnknownRows, sum.succeeded, sum.failed, sum.wallMs, sum.gpuSeconds, sum.totalTokens, sum.tokensByTier.other, sum.tokensByTier.opus, sum.renderedFrames, sum.maxDiskBytes],
    [3, 2, 1, 2, 1, 2010, 3.25, 125, 120, 5, 8, 4096],
  );
  assert.deepEqual(jobs.normalizeLedgerEntry(lines[0], { allowLegacyApiRows: true }), null);
  assert.deepEqual(jobs.normalizeLedgerEntry(modern), modern);
  assert.throws(() => jobs.normalizeLedgerEntry(lines[1]), /job-ledger\/0\.1/);

  // 兼容模式不等于放水：旧作业行里的坏值、认不出的行，一样带物理行号拒绝。
  for (const bad of [{ ...lines[1], wallMs: '1200' }, { ...lines[1], modelTokens: 1.5 }, { ...lines[1], status: 'running' }, { ...lines[1], job: '' }, { foo: 1 }, null]) {
    writeFileSync(file, `${JSON.stringify(lines[0])}\n${JSON.stringify(bad)}\n`);
    assert.throws(() => jobs.readJobLedger(file, { allowLegacyApiRows: true }), /第 2 行损坏/, JSON.stringify(bad));
  }
});

test('A15-10 同一 (jobId, attempt) 的结算重放不重复计费，新轮次照常记', t => {
  const file = join(tempDir(t, 'idem'), 'ledger.jsonl');
  const entries = Array.from({ length: 20 }, (_, index) => ({
    ...baseRow, jobId: `j-${index + 1}`, wallMs: 500 + index, tokensByTier: { sonnet: 150 + index }, gpuSeconds: 0.1,
  }));
  const written = entries.map(entry => jobs.appendJobLedger(file, entry));
  const before = jobs.summarizeJobLedger(file);

  assert.deepEqual(jobs.appendJobLedger(file, entries[19]), written[19]);
  assert.deepEqual(jobs.appendJobLedger(file, { ...entries[19], attempt: 1 }), written[19]);
  assert.equal(jobs.readJobLedger(file).length, 20);
  assert.deepEqual(jobs.summarizeJobLedger(file), before); // 累计成本误差 0%

  const retry = jobs.appendJobLedger(file, { ...entries[19], attempt: 2 });
  assert.deepEqual([retry.seq, retry.jobId, retry.attempt], [21, 'j-20', 2]);
  assert.equal(jobs.summarizeJobLedger(file).wallMs, before.wallMs + 519);
  for (const attempt of [0, -1, 1.5, '1', null, 2 ** 53]) {
    assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, jobId: 'j-99', attempt }), JSON.stringify(attempt));
  }
  assert.equal(jobs.readJobLedger(file).length, 21);
});

test('A15-11 tokensByTier 必须是对象且各档与合计都是安全整数；M04 拒绝 2**53，M14 haiku 不丢', t => {
  const file = join(tempDir(t, 'tokens'), 'ledger.jsonl');
  const max = Number.MAX_SAFE_INTEGER;
  for (const tokensByTier of [100, null, [], 'opus', { sonnet: null }, { sonnet: Number.NaN }, { sonnet: undefined }, { opus: 2 ** 53 }, { opus: -1 }]) {
    assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, tokensByTier }), JSON.stringify(tokensByTier) ?? 'undefined');
  }
  // 三档各自合法，合计 9007199254740993 超出安全整数：不能悄悄记成 ...992。
  assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, tokensByTier: { fable: max, opus: 1, sonnet: 1 } }), RangeError);
  // M04：计数必须是安全整数，2**53 不行。
  for (const patch of [{ rev: 2 ** 53 }, { renderedFrames: 2 ** 53 }, { deliveredFrames: 2 ** 53 }, { diskBytes: 2 ** 53 }]) {
    assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, ...patch }), RangeError, JSON.stringify(patch));
  }
  assert.equal(existsSync(file), false); // 被拒的一行都没落盘

  // M14：haiku 档在行里、汇总里都在。
  const row = jobs.appendJobLedger(file, { ...baseRow, tokensByTier: { haiku: 7 } });
  assert.deepEqual([row.tokensByTier.haiku, row.totalTokens], [7, 7]);
  const sum = jobs.summarizeJobLedger(file);
  assert.equal(sum.tokensByTier.haiku, 7);
  assert.equal(sum.totalTokens, 7);
  assert.deepEqual(jobs.appendJobLedger(file, { ...baseRow, jobId: 'j-2', tokensByTier: { fable: max } }).totalTokens, max);
  // 单行都合法，累计超出安全整数时汇总也报错，不给不精确的总数。
  assert.throws(() => jobs.summarizeJobLedger(file), RangeError);
});

test('A15-12 跨进程并发追加：4 个进程各 30 笔得到 120 个连续唯一 seq，陈旧锁自动清理，活锁超时报错', { timeout: 60000 }, async t => {
  const file = join(tempDir(t, 'lock'), 'ledger.jsonl');
  // 上一个持锁进程已经退出，留下的锁不该把后来的人卡死。
  writeFileSync(`${file}.lock`, `${spawnSync(process.execPath, ['-e', '']).pid}\n`);
  const script = `
    import { appendJobLedger } from ${JSON.stringify(api)};
    const [file, name] = process.argv.slice(1);
    for (let i = 0; i < 30; i += 1) {
      appendJobLedger(file, { jobId: name + '-' + i, kind: 'draft', status: 'succeeded', wallMs: 1, renderedFrames: 1, deliveredFrames: 1, diskBytes: 1 });
    }
  `;
  const exits = await Promise.all(['a', 'b', 'c', 'd'].map(async name => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, file, name], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'exit');
    return [code, stderr];
  }));
  assert.deepEqual(exits, [[0, ''], [0, ''], [0, ''], [0, '']]);
  const rows = jobs.readJobLedger(file);
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 120 }, (_, index) => index + 1));
  assert.equal(new Set(rows.map(row => row.jobId)).size, 120);
  assert.equal(existsSync(`${file}.lock`), false);

  // 活着的进程持锁：等到超时就报错，不硬闯。
  writeFileSync(`${file}.lock`, `${process.pid}\n`);
  assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, jobId: 'late' }, { lockTimeoutMs: 60 }), /账本锁/);
  assert.equal(existsSync(`${file}.lock`), true);
  rmSync(`${file}.lock`);
  assert.equal(jobs.readJobLedger(file).length, 120);
});

test('R1 工作区顶层 cache/ 不入账，素材目录下的 cache/ 仍入账', t => {
  const dir = tempDir(t, 'cache-cost');
  const ws = join(dir, 'ws');
  for (const sub of ['cache/final', 'shots/cache']) mkdirSync(join(ws, sub), { recursive: true });
  writeFileSync(join(ws, 'cache/final/a.frame'), Buffer.alloc(4096));
  writeFileSync(join(ws, 'shots/cache/input'), '12345');
  writeFileSync(join(ws, 'film.json'), '{}');
  assert.equal(jobs.measureDiskBytes(ws), 7);
  const row = jobs.appendJobLedger(join(dir, 'ledger.jsonl'), { ...baseRow, diskBytes: undefined, workspaceDir: ws });
  assert.equal(row.diskBytes, 7);
});

test('R1 顶层 Cache/ 是 cache/ 的大小写别名才排除，独立目录仍入账', t => {
  const root = tempDir(t, 'cache-case');
  mkdirSync(join(root, 'Cache'));
  writeFileSync(join(root, 'Cache/input'), '12345');
  const expected = existsSync(join(root, 'cache/input')) ? 0 : 5;
  assert.equal(jobs.measureDiskBytes(root), expected);
  mkdirSync(join(root, 'cache'), { recursive: true });
  writeFileSync(join(root, 'cache/shared'), '678');
  assert.equal(jobs.measureDiskBytes(root), expected);
});

test('R1 等锁的头 15 ms 不碰 .break 或读 PID，短持锁者可直接交接', t => {
  const file = join(tempDir(t, 'grace'), 'job.json');
  const lock = `${file}.lock`;
  writeFileSync(lock, `${process.pid}\n`);
  let elapsed = 0;
  const probes = [];
  const waits = [];
  t.mock.method(performance, 'now', () => elapsed);
  for (const [method, target] of [['writeFileSync', `${lock}.break`], ['readFileSync', lock]]) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      if (args[0] === target) probes.push([method, elapsed]);
      return original(...args);
    });
  }
  t.mock.method(Atomics, 'wait', (_array, _index, _value, ms) => {
    waits.push(ms);
    elapsed += ms;
    rmSync(lock, { force: true });
  });
  assert.equal(withFileLock(file, () => 'ok'), 'ok');
  assert.equal(waits[0], 15);
  assert.deepEqual(probes.filter(([, at]) => at < 15), []);
});

// 只干扰指定锁路径的一次系统调用，后续创建、读 PID、删除和新一轮加锁都走真实文件系统。
for (const [method, target, code] of [
  ['linkSync', 'lock', 'ENOENT'], ['linkSync', 'lock', 'EPERM'], ['linkSync', 'lock', 'EBUSY'],
  ['writeFileSync', 'break', 'EACCES'], ['readFileSync', 'stale', 'EBUSY'],
  ['rmSync', 'stale', 'EPERM'], ['rmSync', 'break', 'EBUSY'], ['rmSync', 'lock', 'EPERM'],
]) {
  test(`R1 ${method}(${target}) 短暂 ${code} 后正常取锁并清理`, t => {
    const file = join(tempDir(t, 'pending'), 'ledger.jsonl');
    const lock = `${file}.lock`;
    if (target !== 'lock') writeFileSync(lock, `${spawnSync(process.execPath, ['-e', '']).pid}\n`);
    const original = fs[method];
    let injected = false;
    t.mock.method(fs, method, (...args) => {
      const path = args[method === 'linkSync' ? 1 : 0];
      if (!injected && path === (target === 'break' ? `${lock}.break` : lock)) {
        injected = true;
        throw Object.assign(new Error('delete pending'), { code });
      }
      return original(...args);
    });
    const row = jobs.appendJobLedger(file, baseRow);
    assert.equal(injected, true);
    assert.deepEqual(jobs.readJobLedger(file), [row]);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(`${lock}.break`), false);
  });
}

for (const code of ['EBUSY', 'ENOTEMPTY']) {
  test(`R1 发布硬链接后删除暂存遇 ${code}，不会把自己的锁误判为活锁`, t => {
    const dir = tempDir(t, 'published');
    const file = join(dir, 'job.json');
    let injected = false;
    t.mock.method(fs, 'rmSync', (path, options) => {
      if (!injected && options?.recursive && existsSync(`${file}.lock`)) {
        injected = true;
        throw Object.assign(new Error('暂存清理失败'), { code });
      }
      return rmSync(path, options);
    });
    let entered = 0;
    withFileLock(file, () => { entered++; }, 100);
    assert.equal(injected, true);
    assert.equal(entered, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('R1 主锁 ENOTEMPTY 不重试、不递归删除', t => {
  const file = join(tempDir(t, 'lock-dir'), 'job.json');
  const lock = `${file}.lock`;
  let attempts = 0;
  t.mock.method(fs, 'rmSync', (path, options) => {
    if (path === lock) {
      attempts++;
      assert.ok(!options?.recursive);
      throw Object.assign(new Error('不是普通锁文件'), { code: 'ENOTEMPTY' });
    }
    return rmSync(path, options);
  });
  assert.throws(() => withFileLock(file, () => {}), { code: 'ENOTEMPTY' });
  assert.equal(attempts, 1);
});

test('R9 锁文件内容是「进程号 UUID」：已退出进程留下的新格式锁照常清掉，活进程的照常等到超时', t => {
  const file = join(tempDir(t, 'payload'), 'job.json');
  const lock = `${file}.lock`;
  const uuid = '123e4567-e89b-42d3-a456-426614174000';
  writeFileSync(lock, `${spawnSync(process.execPath, ['-e', '']).pid} ${uuid}\n`);
  const held = withFileLock(file, () => readFileSync(lock, 'utf8'), 2000);
  assert.match(held, new RegExp(`^${process.pid} [0-9a-f-]{36}\\n$`));
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, `${process.pid} ${uuid}\n`);
  assert.throws(() => withFileLock(file, assert.fail, 60), { code: 'ETIMEDOUT' });
  assert.equal(readFileSync(lock, 'utf8'), `${process.pid} ${uuid}\n`, '别人的锁超时后原样留着');
});

test('R11 读账途中账本目录被轮换：认回持锁的那一代重读，序号接着那一代的账往下排，不写进原路径上的新目录', t => {
  const dir = join(tempDir(t, 'reread'), 'jobs');
  const retired = `${dir}-old`;
  const file = join(dir, 'ledger.jsonl');
  jobs.appendJobLedger(file, baseRow);
  const realRead = fs.readFileSync;
  let rotated = false;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (!rotated && target === file) {
      rotated = true;
      fs.renameSync(dir, retired);
      mkdirSync(dir);
    }
    return realRead(target, ...rest);
  });
  assert.equal(jobs.appendJobLedger(file, { ...baseRow, jobId: 'j-2' }).seq, 2);
  assert.equal(rotated, true);
  assert.deepEqual(jobs.readJobLedger(join(retired, 'ledger.jsonl')).map(row => row.seq), [1, 2]);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(fs.readdirSync(retired), ['ledger.jsonl']);
});

test('R11 回调抛错、放锁又失败：报回调的错；留下的锁按登记的凭据在下一次取锁时回收', t => {
  const file = join(tempDir(t, 'orphan'), 'job.json');
  const lock = `${file}.lock`;
  const boom = new Error('回调失败');
  const stuck = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === lock) throw Object.assign(new Error('删不掉'), { code: 'ENOTEMPTY' });
    return rmSync(target, options);
  });
  assert.throws(() => withFileLock(file, () => { throw boom; }), error => error === boom);
  stuck.mock.restore();
  assert.equal(existsSync(lock), true);
  assert.equal(withFileLock(file, () => 'ok', 200), 'ok');
  assert.equal(existsSync(lock), false);
});

test('R1 等锁时父目录消失，立即报 ENOENT，不把缺目录变成竞争超时', t => {
  const parent = join(tempDir(t, 'parent'), 'jobs');
  const file = join(parent, 'ledger.jsonl');
  assert.throws(() => withFileLock(file, assert.fail), { code: 'ENOENT' });
  assert.equal(jobs.appendJobLedger(file, baseRow).seq, 1); // 首次追加仍会创建父目录
  writeFileSync(`${file}.lock`, `${process.pid}\n`);
  let waits = 0;
  t.mock.method(Atomics, 'wait', () => {
    assert.equal(++waits, 1, '父目录消失后不再退避');
    rmSync(parent, { recursive: true });
  });
  assert.throws(() => withFileLock(file, assert.fail), { code: 'ENOENT' });
  assert.equal(waits, 1);
  assert.equal(existsSync(parent), false);
});

test('A15-13 报价只收正安全整数的帧数、画幅与采样，溢出报错；M12 1.5 倍缩放 1000 ms 精确报 1500 ms', () => {
  const good = { draftFrames: 2, draftGpuSeconds: 3, draftWallMs: 1000, draftSize: [960, 540], draftSamples: 16, targetFrames: 3, targetSize: [960, 540], targetSamples: 16 };
  const quote = jobs.quoteFromDraft(good);
  assert.equal(quote.estimatedWallMs, 1500);
  assert.equal(quote.estimatedGpuSeconds, 4.5);
  assert.equal(jobs.quoteFromDraft({ ...good, draftWallMs: 999 }).estimatedWallMs, 1498.5);

  const bad = [
    { draftFrames: 0.5 }, { targetFrames: 1.5 }, { draftFrames: 2 ** 53 }, { draftSamples: 1.5 }, { targetSamples: 0.25 },
    { draftSize: [960.5, 540] }, { targetSize: [1e200, 1e200] }, { targetSize: [1920, 1080, 3] }, { targetSize: '1920x1080' },
    { draftGpuSeconds: Number.POSITIVE_INFINITY }, { draftWallMs: '1000' },
    // 入参各自有限，乘出来的报价溢出成 Infinity。
    { draftGpuSeconds: Number.MAX_VALUE }, { draftWallMs: Number.MAX_VALUE },
  ];
  for (const patch of bad) assert.throws(() => jobs.quoteFromDraft({ ...good, ...patch }), JSON.stringify(patch));
  assert.throws(() => jobs.quoteFromDraft({ ...good, targetSize: [1e200, 1e200] }), RangeError);
  assert.throws(() => jobs.quoteFromDraft({ ...good, draftWallMs: Number.MAX_VALUE }), RangeError);
});

test('A15-14 非普通成本容器被拒，成功和失败都在终态记录原因', async t => {
  const file = join(tempDir(t, 'container'), 'ledger.jsonl');
  const tiers = new Map([['opus', 1200]]);
  assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, tokensByTier: tiers }), /tokensByTier/);
  assert.equal(existsSync(file), false);
  assert.equal(jobs.appendJobLedger(file, { ...baseRow, tokensByTier: Object.assign(Object.create(null), { opus: 1200 }) }).totalTokens, 1200);
});

test('A15-15 执行器的非法 cost 不落账，显式 undefined 与省略 cost 等价', async t => {
  const costs = [null, 123, new Map(), { tokensByTier: new Map([['opus', 1200]]) }, undefined];
  const { queue } = queueFixture(t, { draft: ({ job }) => {
    const cost = costs[job.payload.index];
    if (job.payload.fail) throw Object.assign(new Error('作业失败'), { cost });
    return { value: 7, cost };
  } });
  for (const [index, cost] of costs.entries()) {
    for (const fail of [false, true]) {
      const { id } = queue.enqueue({ kind: 'draft', rev: 0, payload: { index, fail } });
      const done = await queue.runJob(id);
      assert.equal(done.status, fail ? 'failed' : 'succeeded');
      if (!fail) assert.equal(done.result.value, 7);
      const event = queue.getJob(id).events.at(-1);
      if (cost === undefined) assert.equal(event.ledgerError, undefined);
      else assert.match(event.ledgerError ?? '', /cost|tokensByTier/);
      assert.equal(queue.readLedger().filter(row => row.jobId === id).length, cost === undefined ? 1 : 0);
    }
  }
});

test('A15-16 序号已满时重试可读回原行，新键被拒且原文件逐字节不变', t => {
  const file = join(tempDir(t, 'seq'), 'ledger.jsonl');
  const last = { ...jobs.appendJobLedger(file, baseRow), seq: Number.MAX_SAFE_INTEGER };
  const bytes = Buffer.from(JSON.stringify(last));
  writeFileSync(file, bytes);
  assert.deepEqual(jobs.appendJobLedger(file, baseRow), last);
  assert.throws(() => jobs.appendJobLedger(file, { ...baseRow, attempt: 2 }), RangeError);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(jobs.readJobLedger(file), [last]);
});

// 在子进程里截住终态 job.json 的原子替换，保留进程退出时真实的作业文件和账本。
function crashAtTerminalSave(workspace, queue, position) {
  const { id } = queue.enqueue({ kind: 'draft', rev: 0 });
  const script = `
    import fs from 'node:fs';
    import { loadQueue } from ${JSON.stringify(api)};
    const [dir, id, position] = process.argv.slice(1);
    const queue = loadQueue(dir, { handlers: { draft: () => ({ cost: { wallMs: 17, tokensByTier: { opus: 1200 } } }) } });
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (dst !== queue.jobFile(id) || JSON.parse(fs.readFileSync(src)).status !== 'succeeded') return rename(src, dst);
      if (position === 'after') rename(src, dst);
      process.exit(42);
    };
    await queue.runJob(id);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, workspace.root, id, position], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 42, child.error?.message ?? child.stderr);
  return id;
}

for (const entry of ['before', 'readLedger', 'summarizeLedger', 'reconcileLedger', 'replay']) {
  test(`A15-17 终态存盘边界崩溃后恢复（${entry}）`, async t => {
    const { workspace, queue } = queueFixture(t, { draft: () => ({ cost: { wallMs: 23 } }) });
    const beforeSave = entry === 'before';
    const id = crashAtTerminalSave(workspace, queue, beforeSave ? 'before' : 'after');
    assert.equal(queue.getJob(id).status, beforeSave ? 'running' : 'succeeded');
    assert.deepEqual(jobs.readJobLedger(queue.ledgerFile()), []);
    const retry = beforeSave || entry === 'replay';
    if (retry) await queue.replay(id);
    else if (entry === 'summarizeLedger') assert.equal(queue.summarizeLedger().wallMs, 17);
    else queue[entry]();
    const rows = jobs.readJobLedger(queue.ledgerFile());
    const history = queue.getJob(id).events.filter(event => ['succeeded', 'stopped'].includes(event.type));
    const expected = [[1, beforeSave ? 'stopped' : 'succeeded']];
    if (retry) expected.push([2, 'succeeded']);
    assert.deepEqual(history.map(event => [event.attempt, event.type]), expected);
    assert.deepEqual(rows.map(row => [row.attempt, row.status]), expected);
    assert.deepEqual([rows[0].wallMs, rows[0].tokensByTier.opus, rows[0].gpuKnown], beforeSave ? [0, 0, false] : [17, 1200, false]);
    assert.deepEqual(queue.readLedger(), rows);
  });
}

test('A15-19 补回更早轮次后，报价仍采用最新成功轮次的实测', async t => {
  const { queue } = queueFixture(t, { draft: ({ job }) => ({ cost: { renderedFrames: 1, wallMs: job.attempt * 10, gpuSeconds: job.attempt } }) });
  const { id } = queue.enqueue({ kind: 'draft', rev: 0 });
  await queue.runJob(id);
  await queue.replay(id);
  const [, second] = queue.readLedger();
  writeFileSync(queue.ledgerFile(), `${JSON.stringify(second)}\n`);
  const quote = queue.quoteJobFromDraft({ draftJobId: id, draftSize: [1, 1], targetSize: [1, 1], draftSamples: 1, targetSamples: 1, targetFrames: 1 });
  assert.deepEqual([quote.estimatedGpuSeconds, quote.estimatedWallMs], [2, 20]);
});

test('A15-20 首轮追加失败写诊断时，另一进程的重放保留两轮历史', { timeout: 15000 }, async t => {
  const { workspace, queue } = queueFixture(t, { draft: () => '重放完成' });
  const { id } = queue.enqueue({ kind: 'draft', rev: 0 });
  const script = `
    import fs from 'node:fs';
    import { loadQueue } from ${JSON.stringify(api)};
    const [dir, id] = process.argv.slice(1);
    const queue = loadQueue(dir, { handlers: { draft: () => '首轮完成' } });
    fs.appendFileSync = () => { throw new Error('追加失败'); };
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (dst === queue.jobFile(id) && JSON.parse(fs.readFileSync(src)).events.at(-1).ledgerError) {
        fs.writeSync(1, '保存诊断');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
      }
      return rename(src, dst);
    };
    await queue.runJob(id);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, workspace.root, id], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const exit = once(child, 'exit');
  await once(child.stdout, 'data');
  await queue.replay(id);
  assert.deepEqual(await exit, [0, null]);
  const job = queue.getJob(id);
  assert.deepEqual([job.attempt, job.result], [2, '重放完成']);
  assert.match(job.events.find(event => event.type === 'succeeded').ledgerError, /追加失败/);
  assert.deepEqual(queue.readLedger().map(row => row.attempt), [1, 2]);
});

test('A15-21 坏账不挡作业重放，严格读取报错，修复后补齐两轮', async t => {
  const { queue } = queueFixture(t, { draft: () => '完成' });
  const { id } = queue.enqueue({ kind: 'draft', rev: 0 });
  await queue.runJob(id);
  const file = queue.ledgerFile();
  const original = readFileSync(file);
  writeFileSync(file, '{bad\n');
  const job = await queue.replay(id);
  assert.deepEqual([job.status, job.attempt, job.result], ['succeeded', 2, '完成']);
  assert.match(queue.getJob(id).events.at(-1).ledgerError, /第 1 行损坏/);
  for (const read of [queue.readLedger, queue.summarizeLedger, queue.reconcileLedger]) assert.throws(() => read(), /第 1 行损坏/);
  assert.equal(readFileSync(file, 'utf8'), '{bad\n');
  writeFileSync(file, original);
  assert.deepEqual(queue.readLedger().map(row => row.attempt), [1, 2]);
});

test('A15-18 M21 四个子进程同时结算同一轮，只记 10 ms', { timeout: 20000 }, async t => {
  const file = join(tempDir(t, 'same-key'), 'ledger.jsonl');
  const script = `
    import { appendJobLedger } from ${JSON.stringify(api)};
    process.send('ready');
    process.once('message', () => {
      appendJobLedger(process.argv[1], ${JSON.stringify(baseRow)});
      process.disconnect();
    });
  `;
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, ['--input-type=module', '-e', script, file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => children.forEach(child => child.kill()));
  const exits = children.map(child => once(child, 'exit'));
  await Promise.all(children.map(child => once(child, 'message')));
  children.forEach(child => child.send('start'));
  assert.deepEqual(await Promise.all(exits), children.map(() => [0, null]));
  const rows = jobs.readJobLedger(file);
  assert.equal(rows.length, 1);
  assert.equal(jobs.summarizeJobLedger(rows).wallMs, 10);
});

test('A15-22 陈旧次级锁 .lock.break 保持失败关闭不破互斥；固定交错下同一 (jobId, attempt) 最多一方持锁且只落一行', t => {
  const file = join(tempDir(t, 'break-mutex'), 'ledger.jsonl');
  const lock = `${file}.lock`;
  const breaker = `${lock}.break`;
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const settlement = { ...baseRow, jobId: 'j-dup', attempt: 1, wallMs: 42, tokensByTier: { opus: 300 } };

  // 1) 已有陈旧 .lock.break 时失败关闭：两个等待方都不得按路径删掉 .lock.break，超时报错、不写账
  writeFileSync(lock, `${deadPid} dead-lock\n`);
  writeFileSync(breaker, `${deadPid} dead-break\n`);
  let rmBreakerByWaiter = 0;
  const realRm = fs.rmSync;
  const rmSpy = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === breaker) rmBreakerByWaiter += 1;
    return realRm(target, options);
  });
  assert.throws(() => jobs.appendJobLedger(file, settlement, { lockTimeoutMs: 60 }), { code: 'ETIMEDOUT' });
  assert.throws(() => jobs.appendJobLedger(file, settlement, { lockTimeoutMs: 60 }), { code: 'ETIMEDOUT' });
  rmSpy.mock.restore();
  assert.equal(rmBreakerByWaiter, 0, '未持有 .lock.break 的等待方不得按路径删除 .lock.break');
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(breaker), true);
  assert.deepEqual(jobs.readJobLedger(file), []);
  rmSync(breaker);

  // 2) 固定交错回归：A 刚拿到 .lock.break 读完陈旧主锁尚未删旧主锁时，B 切入争抢；
  //    随后 A 删旧主锁、拿到新主锁、通过查重即将追加时，B 再次切入。
  //    断言任何时刻最多一方持锁，且同一 (jobId, attempt) 只落一行、不重复计费。
  let activeHolders = 0;
  let maxHolders = 0;
  let interleavedAtBreak = false;
  let interleavedAtAppend = false;
  let bErrorAtBreak = null;
  let bErrorAtAppend = null;
  const realRead = fs.readFileSync;
  const realAppend = fs.appendFileSync;
  const realLink = fs.linkSync;
  const realRm2 = fs.rmSync;

  t.mock.method(fs, 'linkSync', (src, dst) => {
    const out = realLink(src, dst);
    if (dst === lock) {
      activeHolders += 1;
      maxHolders = Math.max(maxHolders, activeHolders);
    }
    return out;
  });
  t.mock.method(fs, 'rmSync', (target, options) => {
    const out = realRm2(target, options);
    if (target === lock && activeHolders > 0) activeHolders -= 1;
    return out;
  });
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    const data = realRead(target, ...rest);
    if (!interleavedAtBreak && target === lock && existsSync(breaker)) {
      interleavedAtBreak = true;
      try {
        jobs.appendJobLedger(file, settlement, { lockTimeoutMs: 50 });
      } catch (error) {
        bErrorAtBreak = error;
      }
      assert.equal(existsSync(breaker), true, 'A 持有 .lock.break 期间，B 不得删掉 A 的 .lock.break');
    }
    return data;
  });
  t.mock.method(fs, 'appendFileSync', (target, ...rest) => {
    if (!interleavedAtAppend && target === file) {
      interleavedAtAppend = true;
      try {
        jobs.appendJobLedger(file, settlement, { lockTimeoutMs: 50 });
      } catch (error) {
        bErrorAtAppend = error;
      }
      assert.equal(existsSync(lock), true, 'A 通过查重准备落盘时，B 不得删掉 A 的新主锁');
    }
    return realAppend(target, ...rest);
  });

  const first = jobs.appendJobLedger(file, settlement, { lockTimeoutMs: 500 });
  assert.equal(interleavedAtBreak, true);
  assert.equal(interleavedAtAppend, true);
  assert.equal(bErrorAtBreak?.code, 'ETIMEDOUT');
  assert.equal(bErrorAtAppend?.code, 'ETIMEDOUT');

  // A 释锁后 B 正常重放同一 (jobId, attempt)：命中查重返回同一行，不重复计费
  const second = jobs.appendJobLedger(file, settlement, { lockTimeoutMs: 500 });
  assert.deepEqual(second, first);
  assert.equal(maxHolders, 1, '任意时刻最多只能有一方持锁');
  const rows = jobs.readJobLedger(file);
  assert.equal(rows.length, 1);
  const sum = jobs.summarizeJobLedger(file);
  assert.deepEqual([sum.count, sum.wallMs, sum.totalTokens], [1, 42, 300]);
});

test('A15-23 活锁持有期间不每轮重复抢 .lock.break 读 .lock，避免句柄争用', t => {
  const file = join(tempDir(t, 'throttle-probe'), 'ledger.jsonl');
  const lock = `${file}.lock`;
  const breaker = `${lock}.break`;
  writeFileSync(lock, `${process.pid} live-holder\n`);
  let breakWrites = 0;
  let breakFlushes = 0;
  let lockReads = 0;
  const realWrite = fs.writeFileSync;
  const realRead = fs.readFileSync;
  t.mock.method(fs, 'writeFileSync', (...args) => {
    if (args[0] === breaker) {
      breakWrites += 1;
      if (args[2]?.flush) breakFlushes += 1;
    }
    return realWrite(...args);
  });
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (args[0] === lock) lockReads += 1;
    return realRead(...args);
  });
  assert.throws(() => withFileLock(file, assert.fail, 220), { code: 'ETIMEDOUT' });
  assert.equal(breakWrites, 1, `220 ms 内同一把活锁只应探测一次，实际建 .break ${breakWrites} 次`);
  assert.equal(lockReads, 1, `220 ms 内同一把活锁只应读一次 PID，实际读 .lock ${lockReads} 次`);
  assert.equal(breakFlushes, 0, '建 .break 不得刷盘');
  rmSync(lock);
});

test('A15-23b 短超时（320 ms）下持锁者在首查后退出，仍可在截止前复查清理陈旧锁', t => {
  const file = join(tempDir(t, 'short-recheck'), 'ledger.jsonl');
  const lock = `${file}.lock`;
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lock, `${process.pid} live-then-dead\n`);
  let elapsed = 0;
  let switched = false;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Atomics, 'wait', (_array, _index, _value, ms) => {
    elapsed += ms;
    if (!switched && elapsed >= 100) {
      switched = true;
      // 模拟持锁进程在第 100 ms 退出（保持同一锁文件节点不变）
      const st = fs.statSync(lock);
      writeFileSync(lock, `${deadPid} live-then-dead\n`);
      fs.utimesSync(lock, st.atime, st.mtime);
    }
  });
  let entered = 0;
  withFileLock(file, () => { entered += 1; }, 320);
  assert.equal(entered, 1);
  assert.equal(switched, true);
  assert.ok(elapsed < 320, `应在 320 ms 内复查并取锁，实际 ${elapsed} ms`);
  assert.equal(existsSync(lock), false);
});

test('A15-24 慢刷盘下 4 进程并发追加：拿锁不刷盘，行不丢不重，各进程都写完', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-a15-slow-flush-'));
  const file = join(dir, 'ledger.jsonl');
  const children = [];
  // 先收掉还活着的子进程再删目录
  t.after(async () => {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
      child.kill();
      return once(child, 'exit');
    }));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  // 账本追加刷盘慢 25 ms，制造持续的锁竞争。每次建锁都要写的锁文件（暂存目录里的 pending，硬链接成 .lock）上的刷盘只计次，必须为 0：
  // 以前每次建锁都刷，竞争下会饿死等待者。探测陈旧锁时建的 .break 在这里走不到，由 A15-23 核对。
  // 不拿等了多久作判据：这把锁不保证先来后到，机器越慢每次持锁越久，等得久是正常的；
  // 生产里队列结算等锁超时，结算先存在作业记录里，经队列读账、汇总时补行（A15-20）。连抢时先让出由 A15-24b 确定性地核对
  const script = `
    import fs from 'node:fs';
    const sab = new Int32Array(new SharedArrayBuffer(4));
    const origWrite = fs.writeFileSync;
    const origAppend = fs.appendFileSync;
    const origOpen = fs.openSync;
    let inAppend = false;
    const counts = { appendFlushes: 0, lockFlushes: 0 };
    const onLockPath = p => typeof p === 'string' && /\\.lock|[\\\\/]\\.write-/.test(p);
    const lockFds = new Set();
    fs.writeFileSync = (p, data, opts) => {
      if (opts && opts.flush && onLockPath(p)) counts.lockFlushes += 1;
      return origWrite(p, data, opts);
    };
    fs.openSync = (p, ...rest) => {
      const fd = origOpen(p, ...rest);
      if (onLockPath(p)) lockFds.add(fd); else lockFds.delete(fd);
      return fd;
    };
    for (const name of ['fsyncSync', 'fdatasyncSync']) {
      const orig = fs[name];
      fs[name] = fd => {
        if (lockFds.has(fd)) counts.lockFlushes += 1;
        return orig(fd);
      };
    }
    fs.appendFileSync = (p, data, opts) => {
      if (opts && opts.flush) {
        counts.appendFlushes += 1;
        Atomics.wait(sab, 0, 0, 25);
      }
      inAppend = true;
      try {
        return origAppend(p, data, opts);
      } finally {
        inAppend = false;
      }
    };
    const { appendJobLedger } = await import(${JSON.stringify(api)});
    const [target, name] = process.argv.slice(1);
    process.send('ready');
    process.once('message', () => {
      for (let i = 0; i < 15; i += 1) {
        appendJobLedger(target, { jobId: name + '-' + i, kind: 'draft', status: 'succeeded', wallMs: 1, renderedFrames: 1, deliveredFrames: 1, diskBytes: 1 });
      }
      process.stdout.write(JSON.stringify(counts));
      process.disconnect();
    });
  `;
  for (const name of ['a', 'b', 'c', 'd']) {
    children.push(spawn(process.execPath, ['--input-type=module', '-e', script, file, name], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
  }
  const results = children.map(child => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    // close 在输出流都关上之后才来，读到的输出是完整的
    return once(child, 'close').then(([code]) => [code, stderr, stdout]);
  });
  // 四个进程都加载好了再一起开始，竞争程度不随启动先后变；有进程在就绪前就退出，立即带上它的输出报错
  await Promise.all(children.map((child, index) => Promise.race([
    once(child, 'message'),
    results[index].then(result => { throw new Error(`子进程在就绪前退出：${JSON.stringify(result)}`); }),
  ])));
  children.forEach(child => child.send('start'));
  const done = { appendFlushes: 15, lockFlushes: 0 };
  // 每项：退出码、错误输出、带刷盘的账本追加次数与拿锁路径上的刷盘次数
  assert.deepEqual((await Promise.all(results)).map(([code, stderr, stdout]) => [code, stderr, stdout && JSON.parse(stdout)]),
    children.map(() => [0, '', done]));
  const rows = jobs.readJobLedger(file);
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 60 }, (_, index) => index + 1));
  assert.equal(new Set(rows.map(row => row.jobId)).size, 60);
});

test('A15-24b 刚在竞争中放了锁的进程紧接着再取同一把锁：先让出一段再试，不紧接着连抢', t => {
  const file = join(tempDir(t, 'reacquire-yield'), 'ledger.jsonl');
  const lock = `${file}.lock`;
  // 另一方持着锁（活着的进程号），第一次取锁要等；它在第 30 ms 放锁后本进程取得，放锁时记作「在竞争中取得」
  writeFileSync(lock, `${process.pid} other-holder\n`);
  let clock = 0;
  const events = [];
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(Atomics, 'wait', (_array, _index, _value, ms) => {
    events.push({ type: 'wait', ms, lockHeld: existsSync(lock) });
    clock += ms;
    if (clock >= 30 && existsSync(lock) && readFileSync(lock, 'utf8').includes('other-holder')) rmSync(lock);
    return 'timed-out';
  });
  const realLink = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === lock) events.push({ type: 'link' });
    return realLink(from, to);
  });
  withFileLock(file, () => {}, 2000);
  const firstCall = events.length;
  assert.ok(events.some(event => event.type === 'wait' && event.lockHeld), '第一次取锁应当等过另一方');
  clock += 1;
  withFileLock(file, () => {}, 2000);
  const secondCall = events.slice(firstCall);
  const linkAt = secondCall.findIndex(event => event.type === 'link');
  const yielded = secondCall.slice(0, Math.max(0, linkAt)).filter(event => event.type === 'wait' && !event.lockHeld).reduce((sum, event) => sum + event.ms, 0);
  assert.ok(linkAt > 0 && yielded >= 20, `锁空着也应先累计让出至少 20 ms 再去建锁，留给别的等待者；实际 ${JSON.stringify(secondCall)}`);
});

test('进程审计安全落地：严防符号链接越权写审计文件、严禁放进沙箱工作区', (t) => {
  const base = tempDir(t, 'proc-audit-sec');
  const wsDir = join(base, 'ws');
  const outsideDir = join(base, 'outside');
  const hostAuditDir = join(base, 'host-audit');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(hostAuditDir, { recursive: true });

  const sampleRecord = {
    jobId: 'job-sec-1',
    attempt: 1,
    processes: [{ pid: 1234, file: 'core-render', args: ['--host', 'offscreen'], in: 0, out: 2 }],
  };

  // 1. 审计目录落在沙箱工作区内或与工作区重叠：一律拒收
  assert.throws(
    () => jobs.appendProcessAudit(join(wsDir, 'audit'), sampleRecord, { workspaceDir: wsDir }),
    (err) => err?.code === 'contract.bad-path',
  );
  assert.throws(
    () => jobs.appendProcessAudit(wsDir, sampleRecord, { workspaceDir: wsDir }),
    (err) => err?.code === 'contract.bad-path',
  );
  assert.throws(
    () => jobs.appendProcessAudit(base, sampleRecord, { workspaceDir: wsDir }),
    (err) => err?.code === 'contract.bad-path',
  );

  // 2. 符号链接防线：审计目录本身是软链、父目录含软链、目标审计文件是软链全部拒收，绝不写穿到外部目录
  if (process.platform !== 'win32') {
    const linkDir = join(base, 'link-audit');
    symlinkSync(outsideDir, linkDir);
    assert.throws(
      () => jobs.appendProcessAudit(linkDir, sampleRecord, { workspaceDir: wsDir }),
      (err) => err?.code === 'contract.bad-path',
    );
    assert.throws(
      () => jobs.appendProcessAudit(join(linkDir, 'nested'), sampleRecord, { workspaceDir: wsDir }),
      (err) => err?.code === 'contract.bad-path',
    );

    const targetOutside = join(outsideDir, 'stolen.jsonl');
    writeFileSync(targetOutside, 'ORIGINAL\n');
    symlinkSync(targetOutside, join(hostAuditDir, 'job-sec-1.process-audit.jsonl'));
    assert.throws(
      () => jobs.appendProcessAudit(hostAuditDir, sampleRecord, { workspaceDir: wsDir }),
      (err) => err?.code === 'contract.bad-path',
    );
    assert.equal(readFileSync(targetOutside, 'utf8'), 'ORIGINAL\n', '软链指向的外部文件绝不能被追加');
    assert.throws(
      () => jobs.readProcessAudit(hostAuditDir, { jobId: 'job-sec-1', attempt: 1, workspaceDir: wsDir }),
      (err) => err?.code === 'contract.bad-path',
    );
  }

  // 3. 合法宿主独占目录写入并按 (jobId, attempt) 严格读回
  const cleanDir = join(base, 'clean-host-audit');
  jobs.appendProcessAudit(cleanDir, sampleRecord, { workspaceDir: wsDir });
  const loaded = jobs.readProcessAudit(cleanDir, { jobId: 'job-sec-1', attempt: 1, workspaceDir: wsDir });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].jobId, 'job-sec-1');
  assert.equal(loaded[0].attempt, 1);
  assert.equal(loaded[0].file, 'core-render');
});

test('进程审计多步汇总不占成本账本、成本零丢失、跨 attempt 严禁借用与 ENOSPC 可重试补盘', async (t) => {
  const base = tempDir(t, 'proc-audit-queue');
  const hostAuditDir = join(base, 'host-audit');
  const ws = jobs.openWorkspace(join(base, 'ws'));
  const film = {
    format: 'film/3.0', id: 'demo', output: { size: [16, 16], fps: '24', frames: 4 },
    shots: [{ id: 's01', in: 0, out: 4, source: 'core', host: 'offscreen', mode: 'build-script', entry: 'shots/s01.mjs', colorRef: 'scene' }],
    style: { view: { scene: 'linear', display: 'srgb' } }, predicates: { base: [] }, delivery: { master: 'test' },
  };
  writeFileSync(ws.resolve('film.json'), JSON.stringify(film));
  writeFileSync(ws.resolve('shots/s01.mjs'), 'export const ok = true;\n');
  ws.commitRevision(0);

  let runCount = 0;
  const queue = jobs.loadQueue(ws.root, {
    processAuditDir: hostAuditDir,
    handlers: {
      draft: async ({ step, recordProcessAudit }) => {
        runCount += 1;
        // 同一轮次两个独立渲染步骤，均须汇总保留、不互相覆盖，且绝不提前占坑成本账本
        await step('render:core-a', () => {
          recordProcessAudit({ pid: 3100 + runCount, command: ['node', '/app/beiming/sources/core/render.mjs'], renderer: 'core', step: 'render:core-a', in: 0, out: 2 });
        });
        await step('render:core-b', () => {
          recordProcessAudit({ pid: 3200 + runCount, command: ['node', '/app/beiming/sources/core/render.mjs'], renderer: 'core', step: 'render:core-b', in: 2, out: 4 });
        });
        return {
          ok: true,
          cost: {
            gpuSeconds: 12.5 * runCount,
            tokensByTier: { opus: 5000 * runCount },
            renderedFrames: 4,
            deliveredFrames: 4,
          },
        };
      },
    },
  });

  // 队列不允许把 processAuditDir 设在工作区内部
  assert.throws(
    () => jobs.loadQueue(ws.root, { processAuditDir: join(ws.root, 'jobs', 'audit') }),
    (err) => err?.code === 'contract.bad-path',
  );

  // 第 1 轮：多步审计 + 真实成本结算
  const job = queue.enqueue({ id: 'multi-step', kind: 'draft', rev: 0 });
  const done1 = await queue.runJob(job.id);
  assert.equal(done1.status, 'succeeded');

  const ledgerRows = queue.reconcileLedger();
  assert.equal(ledgerRows.length, 1);
  assert.equal(ledgerRows[0].gpuSeconds, 12.5, '多步进程审计绝不能提前写零成本行占坑');
  assert.equal(ledgerRows[0].totalTokens, 5000);
  assert.equal(ledgerRows[0].renderedFrames, 4);

  const audit1 = queue.readJobProcessAudit(job.id, 1);
  assert.equal(audit1.length, 2, '同一轮次两步进程审计必须全部保留，不得丢第二步');
  assert.deepEqual(audit1.map((p) => p.step), ['render:core-a', 'render:core-b']);
  assert.ok(audit1.every((p) => p.jobId === job.id && p.attempt === 1));

  // 省略 attempt 必须报错；查询未跑的第 2 轮必须为空（绝不借用第 1 轮）
  assert.throws(() => jobs.readProcessAudit(hostAuditDir, { jobId: job.id, workspaceDir: ws.root }), (err) => err?.code === 'usage.bad-argument');
  assert.deepEqual(queue.readJobProcessAudit(job.id, 2), []);

  // 第 2 轮（重放）期间模拟 ENOSPC 写盘失败：作业与成本结算照常完成，待盘恢复后 reconcileProcessAudit 补盘成功
  const origOpenSync = fs.openSync;
  let failEnospc = true;
  t.mock.method(fs, 'openSync', (target, ...rest) => {
    if (failEnospc && typeof target === 'string' && target.endsWith('.process-audit.jsonl')) {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }
    return origOpenSync(target, ...rest);
  });

  const done2 = await queue.replay(job.id);
  assert.equal(done2.status, 'succeeded');
  const end2 = done2.events.find((e) => e.attempt === 2 && e.type === 'succeeded');
  assert.equal(end2.processAuditPending, true);
  assert.match(end2.processAuditError ?? '', /no space left/);

  const summaryAfterEnospc = queue.summarizeLedger();
  assert.equal(summaryAfterEnospc.count, 2);
  assert.equal(summaryAfterEnospc.gpuSeconds, 37.5, '审计 ENOSPC 绝不影响队列成本结算');

  // 恢复磁盘后补盘，第 2 轮两步记录完整可读且与第 1 轮互不混淆
  failEnospc = false;
  const rec = queue.reconcileProcessAudit();
  assert.equal(rec.flushed, 1);
  assert.equal(rec.pending, 0);
  const audit2 = queue.readJobProcessAudit(job.id, 2);
  assert.equal(audit2.length, 2);
  assert.ok(audit2.every((p) => p.attempt === 2 && p.pid >= 3102));
});

test('进程审计边界加固：大小写未建子目录重叠拒收、预检 EIO 可重试、异源 (jobId, attempt, instance) 拒收不静默覆盖', async (t) => {
  const base = tempDir(t, 'proc-audit-harden');
  const wsDir = join(base, 'CaseWorktree');
  const hostAuditDir = join(base, 'host-audit');
  mkdirSync(join(wsDir, 'sub'), { recursive: true });
  mkdirSync(hostAuditDir, { recursive: true });

  const baseRecord = {
    jobId: 'current',
    attempt: 2,
    instance: '1-a1b2c3d4',
    processes: [{ pid: 4100, file: 'core-render', args: ['--host', 'offscreen'], in: 0, out: 2, status: 'succeeded', code: 0 }],
  };

  // 1. 大小写不敏感平台（darwin/win32）下，未创建子目录的大小写变体路径不得绕过工作区重叠校验，且不得先建目录
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const upperSub = join(base, 'CASEWORKTREE', 'sub', 'new-audit-subdir');
    assert.throws(
      () => jobs.resolveHostAuditPath(upperSub, 'current', { workspaceDir: wsDir, createDir: true }),
      (err) => err?.code === 'contract.bad-path',
    );
    assert.equal(existsSync(join(wsDir, 'sub', 'new-audit-subdir')), false, '重叠路径被拒前不得提前创建子目录');
  }

  // 2. tryAppendProcessAudit 路径预检阶段 lstatSync 报 EIO 时返回可重试状态，而非直接抛出
  const origLstat = fs.lstatSync;
  let injectedEio = false;
  const lstatMock = t.mock.method(fs, 'lstatSync', (target, ...rest) => {
    if (!injectedEio && typeof target === 'string' && target.endsWith('current.process-audit.jsonl')) {
      injectedEio = true;
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    }
    return origLstat(target, ...rest);
  });
  const eioRes = jobs.tryAppendProcessAudit(hostAuditDir, baseRecord, { workspaceDir: wsDir });
  lstatMock.mock.restore();
  assert.equal(injectedEio, true);
  assert.equal(eioRes.ok, false);
  assert.equal(eioRes.retryable, true);
  assert.equal(eioRes.code, 'EIO');
  assert.equal(eioRes.pendingRecord?.jobId, 'current');
  assert.equal(eioRes.pendingRecord?.attempt, 2);

  // 安全违例 contract.bad-path 仍必须直接抛出
  assert.throws(
    () => jobs.tryAppendProcessAudit(join(wsDir, 'sub'), baseRecord, { workspaceDir: wsDir }),
    (err) => err?.code === 'contract.bad-path',
  );

  // 3. prepareProcessAuditRecord 拒绝异源 jobId / attempt / instance，绝不静默改写
  assert.throws(
    () => jobs.prepareProcessAuditRecord({ ...baseRecord, processes: [{ pid: 4101, file: 'core-render', jobId: 'other-job' }] }),
    (err) => err?.code === 'contract.bad-value',
  );
  assert.throws(
    () => jobs.prepareProcessAuditRecord({ ...baseRecord, processes: [{ pid: 4101, file: 'core-render', attempt: 1 }] }),
    (err) => err?.code === 'contract.bad-value',
  );
  assert.throws(
    () => jobs.prepareProcessAuditRecord({ ...baseRecord, processes: [{ pid: 4101, file: 'core-render', instance: '2-deadbeef' }] }),
    (err) => err?.code === 'contract.bad-value',
  );

  // 4. 队列 recordProcessAudit 同样拒绝异源 jobId / attempt
  const ws = jobs.openWorkspace(join(base, 'q-ws'));
  writeFileSync(ws.resolve('film.json'), JSON.stringify({
    format: 'film/3.0', id: 'demo', output: { size: [16, 16], fps: '24', frames: 1 },
    shots: [{ id: 's01', in: 0, out: 1, source: 'core', host: 'offscreen', mode: 'build-script', entry: 'shots/s01.mjs', colorRef: 'scene' }],
    style: { view: { scene: 'linear', display: 'srgb' } }, predicates: { base: [] }, delivery: { master: 'test' },
  }));
  writeFileSync(ws.resolve('shots/s01.mjs'), 'export const ok = true;\n');
  ws.commitRevision(0);
  const queue = jobs.loadQueue(ws.root, {
    processAuditDir: hostAuditDir,
    handlers: {
      draft: ({ recordProcessAudit }) => {
        recordProcessAudit({ pid: 4102, file: 'core-render', jobId: 'wrong-job', attempt: 1 });
        return { ok: true };
      },
    },
  });
  const queued = queue.enqueue({ id: 'right-job', kind: 'draft', rev: 0 });
  const failed = await queue.runJob(queued.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /不符/);
});
