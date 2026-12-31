// E1 增量编译正确性与保守失效（Fail-Closed）负向/正向回归单测
// SHIFT_LEFT_GUARD: 覆盖 WonderX A05 ripple+12f 全局时间 t 静默脏缓存雷，以及其余 7 类依赖变更与缓存元数据损坏负样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sha256Hex } from '../../engine/core/hash.js';
import {
  auditShotSourceClock,
  filmIncrementalDigest,
  planIncrementalInvalidation,
  resolveShotDependencies,
  retimeShot,
  shotLayerSignatures,
  shotSignature,
} from '../../engine/production/timeline.js';
import { validateFilm } from '../../engine/production/film.js';
import { isCachedFrameValid, lookup, store } from '../../tools/film/lib/cache.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { REPO, minimalFilm } from './helpers.mjs';

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));

test('负测 1：WonderX 首镜 ripple 延长 12 帧后 act05_tsunami 读取全局 t（camX 0.574233 → 0.803902）100% 触发签名失效', () => {
  const wonderx = readJson(path.join(REPO, 'films', 'wonderx', 'film.json'));
  const act05Src = fs.readFileSync(path.join(REPO, 'films', 'wonderx', 'scenes', 'act05_tsunami.js'), 'utf8');

  // 1) 源码静态审计必须检出 act05_tsunami.js 读取全局时间 t
  const audit = auditShotSourceClock(act05Src);
  assert.equal(audit.usesGlobalTime, true, 'act05_tsunami.js 必须被检出读取全局时间 t');
  assert.ok(audit.reasons.length > 0);

  // 2) 复现首镜 A01 延长 12 帧（720 → 732），复算 A05 中点 camX 公式（pointer=[0.5,0.5]）
  const beforeA05 = wonderx.shots.find(s => s.id === 'A05');
  const retimed = retimeShot(wonderx, 'A01', { out: 732 }, { mode: 'ripple' }).film;
  const afterA05 = retimed.shots.find(s => s.id === 'A05');

  const midTBefore = ((beforeA05.in + beforeA05.out) / 2) / wonderx.output.fps;
  const midTAfter = ((afterA05.in + afterA05.out) / 2) / retimed.output.fps;
  assert.equal(midTBefore, 144);
  assert.equal(midTAfter, 144.5);

  const camXBefore = Math.sin(midTBefore * 0.22) * 2.2;
  const camXAfter = Math.sin(midTAfter * 0.22) * 2.2;
  assert.equal(camXBefore.toFixed(6), '0.574233');
  assert.equal(camXAfter.toFixed(6), '0.803902');

  // 3) 现网 film.json：A05 及所有未声明纯局部的下游镜头必须 100% 失效（0 次静默脏缓存命中）
  assert.notEqual(shotSignature(retimed, 'A05'), shotSignature(wonderx, 'A05'));
  const plan = planIncrementalInvalidation(wonderx, retimed);
  assert.equal(plan.reusedShots.length, 0, '未声明纯局部时钟的下游镜头不得在 ripple 后复用');
  assert.ok(plan.fullRebuildShots.includes('A05'));

  // 4) 即使有人误把 A05 标为 clock: local，只要传入真实源码上下文，静态审计仍强制 Fail-Closed 失效
  const mislabeledBefore = structuredClone(wonderx);
  const mislabeledAfter = structuredClone(retimed);
  mislabeledBefore.shots.find(s => s.id === 'A05').dependencies = { clock: 'local', randomStream: 'local' };
  mislabeledAfter.shots.find(s => s.id === 'A05').dependencies = { clock: 'local', randomStream: 'local' };
  const ctx = { shotSources: { A05: act05Src } };
  assert.equal(resolveShotDependencies(mislabeledBefore, 'A05', ctx).clock, 'global');
  assert.notEqual(shotSignature(mislabeledAfter, 'A05', ctx), shotSignature(mislabeledBefore, 'A05', ctx));
});

test('负测 2：未声明依赖的镜头默认 Fail-Closed（ripple 必失效），仅显式 local 且无耦合才允许平移复用', () => {
  const base = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 120 },
    shots: [{ id: 'S1', in: 0, out: 48 }, { id: 'S2', in: 48, out: 120 }],
  });
  const shifted = retimeShot(base, 'S1', { out: 60 }, { mode: 'ripple' }).film;
  assert.equal(resolveShotDependencies(base, 'S2').clock, 'global');
  assert.notEqual(shotSignature(shifted, 'S2'), shotSignature(base, 'S2'));

  // 显式声明 local 后，S2 可安全平移复用，S1 因时长变长仍失效
  const explicit = structuredClone(base);
  explicit.shots[1].dependencies = { clock: 'local', randomStream: 'local' };
  const explicitShifted = retimeShot(explicit, 'S1', { out: 60 }, { mode: 'ripple' }).film;
  assert.equal(shotSignature(explicitShifted, 'S2'), shotSignature(explicit, 'S2'));
  assert.notEqual(shotSignature(explicitShifted, 'S1'), shotSignature(explicit, 'S1'));
  assert.deepEqual(validateFilm(explicit, { checkFiles: false }).diagnostics.filter(d => d.level === 'error'), []);
});

test('负测 3：共享资产（模型/贴图/字体）变更 100% 触发依赖镜头失效', () => {
  const film = minimalFilm({
    assets: ['model:hero@v1', 'plate:sky_dawn'],
    shots: [{ id: 'S1', in: 0, out: 96, dependencies: { clock: 'local', randomStream: 'local', sharedAssets: ['model:hero@v1'] } }],
  });
  const ctx1 = { assetHashes: { 'model:hero@v1': 'sha256:aaa111' } };
  const ctx2 = { assetHashes: { 'model:hero@v1': 'sha256:bbb222' } };
  assert.notEqual(shotSignature(film, 'S1', ctx1), shotSignature(film, 'S1', ctx2));
  assert.notEqual(shotLayerSignatures(film, 'S1', { fontsDigest: 'f1' }).composite, shotLayerSignatures(film, 'S1', { fontsDigest: 'f2' }).composite);
});

test('负测 4：前序状态 / 粒子初态 / sequential / continuous 镜头在上游变更时 100% 级联失效', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 96 },
    shots: [
      { id: 'S1', in: 0, out: 48, note: 'particle init v1', dependencies: { clock: 'local', randomStream: 'local' } },
      { id: 'S2', in: 48, out: 96, evaluation: 'sequential', dependencies: { clock: 'local', randomStream: 'local' } },
    ],
  });
  const mutated = structuredClone(film);
  mutated.shots[0].note = 'particle init v2';
  // 即使 S2 标了 clock: local，但 evaluation=sequential 强制依赖前序状态，S1 改则 S2 必失效
  assert.equal(resolveShotDependencies(film, 'S2').priorState, true);
  assert.equal(resolveShotDependencies(film, 'S2').clock, 'global');
  assert.notEqual(shotSignature(mutated, 'S2'), shotSignature(film, 'S2'));

  // continuous 转场同理
  const cont = structuredClone(film);
  cont.shots[1].evaluation = 'absolute';
  cont.shots[1].transition = 'continuous';
  const contMut = structuredClone(cont);
  contMut.shots[0].note = 'camera end state changed';
  assert.notEqual(shotSignature(contMut, 'S2'), shotSignature(cont, 'S2'));
});

test('负测 5：音频节拍 / 包络变更与随机流 seed 变更 100% 触发失效', () => {
  const film = minimalFilm({
    tempo: [{ id: 'main', t0: 0, t1: 4, bpm: 120, meter: '4/4' }],
    shots: [{ id: 'S1', in: 0, out: 96, seed: 42, dependencies: { clock: 'local', randomStream: 'local', audio: true } }],
  });
  const tempoChanged = structuredClone(film);
  tempoChanged.tempo[0].bpm = 128;
  assert.notEqual(shotSignature(tempoChanged, 'S1'), shotSignature(film, 'S1'));
  assert.notEqual(shotSignature(film, 'S1', { audioDigest: 'env-v1' }), shotSignature(film, 'S1', { audioDigest: 'env-v2' }));

  const seedChanged = structuredClone(film);
  seedChanged.shots[0].seed = 99;
  assert.notEqual(shotSignature(seedChanged, 'S1'), shotSignature(film, 'S1'));
});

test('负测 6：全局参数（曝光/配色/画风）变更 100% 触发失效', () => {
  const film = minimalFilm({
    globalParams: { exposure: 1.0, palette: 'dark-stage' },
    shots: [{ id: 'S1', in: 0, out: 96, dependencies: { clock: 'local', randomStream: 'local' } }],
  });
  const expChanged = structuredClone(film);
  expChanged.globalParams.exposure = 1.25;
  assert.notEqual(shotSignature(expChanged, 'S1'), shotSignature(film, 'S1'));
  assert.notEqual(shotSignature(film, 'S1', { globalParams: { exposure: 1.0 } }), shotSignature(film, 'S1', { globalParams: { exposure: 1.3 } }));
});

test('负测 7：损坏/残缺缓存元数据、同字节内容篡改、路径穿越与 0 字节残帧 100% Fail-Closed 拒绝命中', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-e1-cache-'));
  try {
    const outRoot = path.join(tmp, 'out');
    const runDir = path.join(tmp, 'run1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'video.mp4'), 'FRAME-DATA-V1');
    const key = 'key-abc-123';
    store(outRoot, 'video', key, runDir, ['video.mp4'], { ok: true }, 'run-1');

    // 正常命中
    assert.ok(lookup(outRoot, 'video', key));
    // 跨 step 残留污染不可命中
    assert.equal(lookup(outRoot, 'mux', key), null);

    const cacheDir = path.join(outRoot, 'cache', 'video', key);
    const manifestPath = path.join(cacheDir, 'manifest.json');
    const origManifest = fs.readFileSync(manifestPath, 'utf8');

    // 1) 同字节内容损坏（sha256 不一致）→ 拒绝命中
    fs.writeFileSync(path.join(cacheDir, 'video.mp4'), 'CORRUPT-DATA!');
    assert.equal(lookup(outRoot, 'video', key), null);
    fs.writeFileSync(path.join(cacheDir, 'video.mp4'), 'FRAME-DATA-V1');
    assert.ok(lookup(outRoot, 'video', key));

    // 2) 路径穿越 manifest → 拒绝命中
    const badPath = JSON.parse(origManifest);
    badPath.files[0].rel = '../escape.mp4';
    fs.writeFileSync(manifestPath, JSON.stringify(badPath));
    assert.equal(lookup(outRoot, 'video', key), null);

    // 3) 损坏 JSON manifest → 拒绝命中
    fs.writeFileSync(manifestPath, '{truncated-json');
    assert.equal(lookup(outRoot, 'video', key), null);

    // 4) 0 字节残缺静帧 → isCachedFrameValid 拒绝命中
    const zeroFrame = path.join(tmp, 'f000000.jpg');
    fs.writeFileSync(zeroFrame, '');
    assert.equal(isCachedFrameValid(zeroFrame), false);
    fs.writeFileSync(zeroFrame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.equal(isCachedFrameValid(zeroFrame), true);
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

test('正测 8：局部文字/价格/字幕修改在 overlayIsolated=true 时仅失效 overlay 层，base 层保持逐位一致；未隔离时保守全失效', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 96 },
    shots: [
      { id: 'S1', in: 0, out: 48, prices: { sku: '¥1999' }, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: true } },
      { id: 'S2', in: 48, out: 96, prices: { sku: '¥2999' }, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: false } },
    ],
  });
  const edited = structuredClone(film);
  edited.shots[0].prices.sku = '¥1799';
  edited.shots[1].prices.sku = '¥2799';

  const s1Before = shotLayerSignatures(film, 'S1');
  const s1After = shotLayerSignatures(edited, 'S1');
  assert.equal(s1After.base, s1Before.base, '隔离叠加层改价格时 base 签名必须保持不变');
  assert.notEqual(s1After.overlay, s1Before.overlay, 'overlay 签名必须失效');
  assert.notEqual(s1After.composite, s1Before.composite, 'composite 签名必须失效');

  const s2Before = shotLayerSignatures(film, 'S2');
  const s2After = shotLayerSignatures(edited, 'S2');
  assert.notEqual(s2After.base, s2Before.base, '未隔离叠加层改价格时 base 必须保守失效');

  const plan = planIncrementalInvalidation(film, edited);
  assert.deepEqual(plan.overlayOnlyShots, ['S1']);
  assert.deepEqual(plan.fullRebuildShots, ['S2']);
  assert.equal(filmIncrementalDigest(film).length, 2);
});

test('负测 9：前序声明写错（镜头 id 不存在、类型不对）按依赖全部前序镜头算，不因看不懂的声明漏掉级联失效', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 144 },
    shots: [
      { id: 'S1', in: 0, out: 48 },
      { id: 'S2', in: 48, out: 96, dependencies: { priorState: ['S1'] } },
      { id: 'S3', in: 96, out: 144, dependencies: { priorState: ['S9'] } },
    ],
  });
  assert.deepEqual(resolveShotDependencies(film, 'S2').priorShots, ['S1']);
  assert.deepEqual(resolveShotDependencies(film, 'S3').priorShots, ['S1', 'S2'], '镜头 id 不存在时退回依赖全部前序镜头');
  assert.deepEqual(resolveShotDependencies(film, 'S1').priorShots, []);
  for (const bad of ['true', 1, {}]) {
    film.shots[1].dependencies.priorState = bad;
    assert.deepEqual(resolveShotDependencies(film, 'S2').priorShots, ['S1'], `priorState 写成 ${JSON.stringify(bad)}`);
  }
  film.shots[1].dependencies.priorState = false;
  assert.deepEqual(resolveShotDependencies(film, 'S2').priorShots, [], '显式写 false 才是不依赖');
  const mutated = structuredClone(film);
  mutated.shots[0].note = '画面变了';
  assert.notEqual(shotSignature(mutated, 'S3'), shotSignature(film, 'S3'), 'S3 写错的 priorState 仍要跟着 S1 失效');
});

test('正测 10：顺序镜头链的签名是线性的——每镜只带前序的定长摘要，体积随镜头数线性增长（嵌完整签名会逐镜翻倍、算不完）', { timeout: 60_000 }, () => {
  const chain = n => minimalFilm({
    output: { ...minimalFilm().output, frameCount: 10 * n },
    shots: Array.from({ length: n }, (_, i) => ({ id: `S${i + 1}`, in: 10 * i, out: 10 * (i + 1), evaluation: 'sequential', note: '粒子承接上一镜的结束状态'.repeat(4), prices: { sku: `¥${1000 + i}` }, dependencies: { overlayIsolated: true } })),
  });
  const digestText = n => JSON.stringify(filmIncrementalDigest(chain(n)));
  const n20 = digestText(20).length, n60 = digestText(60).length;
  // 每镜一条定长记录（id + 三个 64 位十六进制摘要）；修前 12 镜约 10.6 MB、逐镜翻倍
  assert.ok(n20 < 20 * 300, `20 镜的整片摘要 ${n20} 字节，超出线性上限`);
  assert.ok(Math.abs(n60 / n20 - 3) < 0.3, `镜头数 ×3 摘要应 ×3，实际 ${(n60 / n20).toFixed(2)}`);
  const last = shotLayerSignatures(chain(20), 'S20');
  assert.ok(last.baseRaw.length < 20 * 150, `第 20 镜的签名原文 ${last.baseRaw.length} 字节，前序应只剩定长摘要`);
  assert.match(last.baseRaw, /"priorDigests":\[\["S1","[0-9a-f]{64}"\],\["S2","[0-9a-f]{64}"\]/);
  // 修前的实现在这里逐镜翻倍，200 镜算不完，由上面的 timeout 判红
  assert.equal(filmIncrementalDigest(chain(200)).length, 200);
  // 耗时线性的确定性证据（不读墙钟）：一次整片摘要里每个镜头的签名只构建一次。把 note 换成计数 getter，修前第 1 镜会被重建约 2^19 次
  const counted = chain(20);
  let reads = 0;
  for (const s of counted.shots) Object.defineProperty(s, 'note', { enumerable: true, get() { reads++; return '粒子初态'; } });
  assert.equal(filmIncrementalDigest(counted).length, 20);
  assert.ok(reads <= 20 * 8, `20 镜的整片摘要读了 ${reads} 次镜头字段，每个镜头应只构建一次`);

  // 线性化不丢传递性：改第 1 镜的画面，后面每一镜的 base 都失效
  const before = filmIncrementalDigest(chain(20));
  const edited = chain(20);
  edited.shots[0].note = '粒子初态变了';
  const after = filmIncrementalDigest(edited);
  assert.notEqual(after[0].base, before[0].base);
  assert.deepEqual(after.filter((s, i) => s.base !== before[i].base).map(s => s.id), Array.from({ length: 20 }, (_, i) => `S${i + 1}`));
  // 只改中间一镜的叠加层：它自己只换 overlay，后面依赖它的镜头 base 不动
  const overlayEdit = chain(20);
  overlayEdit.shots[9].prices.sku = '¥1799';
  const overlayAfter = filmIncrementalDigest(overlayEdit);
  assert.notEqual(overlayAfter[9].overlay, before[9].overlay);
  assert.equal(overlayAfter[9].base, before[9].base);
  assert.deepEqual(overlayAfter.filter((s, i) => i !== 9 && s.base !== before[i].base), []);
});

test('正测 11：缓存签名用的浏览器安全 SHA-256（engine/core/hash.js）与 node:crypto 逐位相同：FIPS 180-4 向量、UTF-8、跨块边界与长文本', () => {
  const ref = s => createHash('sha256').update(s).digest('hex');
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  // 55 / 56 / 63 / 64 / 65 / 119 / 120：填充与第二个块开始的边界
  const samples = ['北冥引擎 · 镜头缓存签名 😀', '\ud800 孤代理', ...[1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_000].map(n => `北冥${n}`.repeat(Math.ceil(n / 4)).slice(0, n))];
  for (const s of samples) assert.equal(sha256Hex(s), ref(s), `长度 ${s.length}`);
  // 分层签名确实由它算出
  const film = minimalFilm({ shots: [{ id: 'S1', in: 0, out: 48, prices: { sku: '¥1999' }, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: true } }] });
  const sig = shotLayerSignatures(film, 'S1');
  assert.equal(sig.base, ref(sig.baseRaw));
  assert.equal(sig.overlay, ref(sig.overlayRaw));
  assert.equal(sig.composite, ref(`${sig.base}|${sig.overlay}|1920x1080@24`));
});
