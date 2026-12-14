// 独立合成编码工作进程（beiming/comp/worker.mjs）与双轨编码围栏/亲和门禁测试。
// 纯逻辑与隔离安全性测试（母版围栏、执行能力门禁、亲和护栏、路径穿越拒收、ArtifactRef 校验、--serve 容错/限行/EPIPE）
// 在无 FFmpeg 环境下全部运行；真实出片与 deliverSpec 对拍在缺少 FFmpeg 时按外部工具依赖跳过。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeExr } from '../../core/comp/exr.mjs';
import { eventsTable } from '../kernel/eval/index.mjs';
import { deliverSpec } from '../observe/index.mjs';
import {
  CompError, DEFAULT_MAX_WAN_BYTES, MASTER_ENCODER_FAMILIES, WORKER_PATH, assertSafeSegment, checkLocalityGuard, deliver, executeCompJob,
  reapWorkerTree, reapWorkerTreeSync, resolveArtifactRef, resolveEncoderProfile, resolveExecutionEncoder, runCompWorkerJob, runCompWorkerJobSync, tools, verifyDeliveryBundle,
} from './index.mjs';
// 错误码是否在仓库错误码表登记过（errors.json）
const isRegistered = (code) => JSON.parse(readFileSync(new URL('../kernel/contracts/errors/errors.json', import.meta.url), 'utf8')).codes.some((c) => c.code === code);

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCK_MIN = JSON.parse(readFileSync(join(HERE, '../kernel/contracts/lock/examples/minimal.json'), 'utf8'));
const SHAPER = Object.freeze({ minEv: -10, maxEv: 6.5, mid: 0.18 });
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const shaFile = (p) => sha(readFileSync(p));
const isCode = (code) => (err) => err instanceof CompError && err.code === code;

let HAS_FFMPEG = false;
try {
  const bin = tools();
  HAS_FFMPEG = spawnSync(bin.ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }).status === 0
    && spawnSync(bin.ffprobe, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }).status === 0;
} catch (e) { if (e?.code !== 'env.ffmpeg-missing') throw e; }
const NEED_FFMPEG = { skip: !HAS_FFMPEG && '环境缺少 ffmpeg / ffprobe' };

function makeCube(n = 5) {
  const lines = ['TITLE "identity-test"', `LUT_3D_SIZE ${n}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        lines.push(`${(r / (n - 1)).toFixed(6)} ${(g / (n - 1)).toFixed(6)} ${(b / (n - 1)).toFixed(6)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function makeFrames(dir, count, [w, h], ext = 'exr') {
  mkdirSync(dir, { recursive: true });
  const pattern = join(dir, `l%04d.${ext}`);
  const pixFmt = ext === 'exr' ? 'gbrpf32le' : 'rgb24';
  const res = spawnSync(
    tools().ffmpeg,
    ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=24:d=${count / 24}`,
      '-frames:v', String(count), '-pix_fmt', pixFmt, '-start_number', '0', pattern],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(res.status, 0, `生成 ${ext} 夹具失败：${res.stderr}`);
  const files = Array.from({ length: count }, (_, i) => join(dir, `l${String(i).padStart(4, '0')}.${ext}`));
  for (const f of files) assert.ok(existsSync(f), `缺少帧文件 ${f}`);
  return { pattern, files };
}

function makeStubFrames(dir, count, ext = 'exr') {
  mkdirSync(dir, { recursive: true });
  const files = Array.from({ length: count }, (_, i) => {
    const p = join(dir, `l${String(i).padStart(4, '0')}.${ext}`);
    writeFileSync(p, `stub-frame-${ext}-${i}\n`);
    return p;
  });
  return { pattern: join(dir, `l%04d.${ext}`), files };
}

let root, exrInfo, pngInfo, lutPath, lutSha, lockPath, film, lock, events, casRoot, casRefs;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'beiming-comp-worker-test-'));
  exrInfo = HAS_FFMPEG ? makeFrames(join(root, 'frames'), 4, [64, 32], 'exr') : makeStubFrames(join(root, 'frames'), 4, 'exr');
  pngInfo = HAS_FFMPEG ? makeFrames(join(root, 'png-frames'), 4, [64, 32], 'png') : makeStubFrames(join(root, 'png-frames'), 4, 'png');
  lutPath = join(root, 'agx.cube');
  writeFileSync(lutPath, makeCube(5));
  lutSha = shaFile(lutPath);

  film = {
    format: 'film/3.0',
    id: 'f_worker',
    seed: 7,
    output: { size: [64, 32], fps: '24/1', frames: 4 },
    shots: [{ id: 's01', in: 0, out: 4, seed: 11, source: 'blender', host: 'cycles', mode: 'cards-data', colorRef: 'scene' }],
    style: { view: { scene: 'agx-mhc', display: 'srgb' } },
    predicates: { base: ['floor@1'] },
    delivery: { master: 'h264-crf14-bt709', web: true, contact: true },
  };
  events = eventsTable(film);
  lock = {
    ...structuredClone(LOCK_MIN),
    film: film.id,
    rev: 1,
    view: { 'agx-mhc': `sha256:${lutSha}` },
    seeds: { film: 7, s01: 11 },
    shots: { s01: { shutterSamples: 1 } },
  };
  lockPath = join(root, 'film.lock');
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  casRoot = join(root, 'cas');
  const putCas = (srcPath, mime, localityGroup = 'studio-a') => {
    const bytes = readFileSync(srcPath);
    const hex = sha(bytes);
    const dst = join(casRoot, 'sha256', hex.slice(0, 2), hex);
    mkdirSync(join(casRoot, 'sha256', hex.slice(0, 2)), { recursive: true });
    writeFileSync(dst, bytes);
    return { uri: `cas://sha256/${hex}`, bytes: bytes.length, mime, localityGroup };
  };
  casRefs = {
    lock: putCas(lockPath, 'application/json'),
    lut: putCas(lutPath, 'text/plain'),
    frames: exrInfo.files.map((f) => putCas(f, 'image/x-exr')),
    pngFrames: pngInfo.files.map((f) => putCas(f, 'image/png')),
  };
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function fileRef(p, mime, localityGroup = 'studio-a') {
  const st = statSync(p);
  return { uri: pathToFileURL(p).href, bytes: st.size, mime, localityGroup, localPath: p };
}

function makeJob(outDir, overrides = {}) {
  const locGroup = overrides.locality?.group ?? 'studio-a';
  const base = {
    format: 'comp-job/0.1',
    jobId: 'job-test-1',
    deliveryTier: 'master',
    encoder: { family: 'ffmpeg-cpu' },
    locality: { group: locGroup, hardAffinity: true, maxWanBytes: DEFAULT_MAX_WAN_BYTES },
    inputs: {
      film,
      events,
      lock: fileRef(lockPath, 'application/json', locGroup),
      frames: {
        s01: {
          kind: 'exr',
          transfer: 'linear',
          start: 0,
          pattern: exrInfo.pattern,
          artifacts: exrInfo.files.map((f) => fileRef(f, 'image/x-exr', locGroup)),
        },
      },
      view: { lut: fileRef(lutPath, 'text/plain', locGroup), shaper: SHAPER },
    },
    output: { outDir },
    timeoutMs: 120000,
  };
  return {
    ...base,
    ...overrides,
    encoder: overrides.encoder ?? base.encoder,
    locality: overrides.locality ? { ...base.locality, ...overrides.locality } : base.locality,
    inputs: overrides.inputs ? { ...base.inputs, ...overrides.inputs } : base.inputs,
    output: overrides.output ? { ...base.output, ...overrides.output } : base.output,
  };
}

describe('双轨编码 Profile、执行能力门禁与错误码登记（无 FFmpeg 依赖）', () => {
  test('errors.json 正式登记 failure.comp-worker 与两条契约错误码', () => {
    assert.equal(isRegistered('failure.comp-worker'), true);
    assert.equal(isRegistered('contract.proxy-profile-forbidden-for-master'), true);
    assert.equal(isRegistered('contract.locality-wan-budget-exceeded'), true);
  });

  test('母版围栏拦截 vpu-proxy 及白名单外编码族；未接入硬件后端显式报 contract.unsupported-option 绝不静默回退 CPU', () => {
    for (const family of MASTER_ENCODER_FAMILIES) {
      const p = resolveEncoderProfile({ deliveryTier: 'master', encoder: { family } });
      assert.equal(p.deliveryTier, 'master');
      assert.equal(p.family, family);
      assert.equal(p.compTier, 'final');
      if (family === 'ffmpeg-cpu') {
        const ex = resolveExecutionEncoder(p);
        assert.equal(ex.mode, 'deliver');
        assert.equal(ex.effectiveEncoder.codec, 'libx264');
      } else {
        assert.throws(() => resolveExecutionEncoder(p), isCode('contract.unsupported-option'));
      }
    }
    assert.throws(
      () => resolveEncoderProfile({ deliveryTier: 'master', encoder: { family: 'vpu-proxy' } }),
      isCode('contract.proxy-profile-forbidden-for-master'),
    );
    assert.throws(
      () => resolveEncoderProfile({ deliveryTier: 'master', encoder: { family: 'unverified-vpu' } }),
      isCode('contract.proxy-profile-forbidden-for-master'),
    );
    assert.throws(
      () => resolveEncoderProfile({ deliveryTier: 'master', encoder: { family: 'ffmpeg-cpu', hwEncoder: 'h264_nvenc' } }),
      isCode('contract.proxy-profile-forbidden-for-master'),
    );

    // 非母版档位：vpu-proxy 未显式指定 preview + 合法 hwEncoder 时必须 fail-closed，拒绝静默回退 libx264
    for (const deliveryTier of ['preview', 'proxy', 'social']) {
      const pNoHw = resolveEncoderProfile({ deliveryTier, encoder: { family: 'vpu-proxy' } });
      assert.equal(pNoHw.isProxy, true);
      assert.throws(() => resolveExecutionEncoder(pNoHw), isCode('contract.unsupported-option'));

      const pWrongPreset = resolveEncoderProfile({ deliveryTier, encoder: { family: 'vpu-proxy', hwEncoder: 'h264_nvenc' } });
      assert.throws(() => resolveExecutionEncoder(pWrongPreset), isCode('contract.unsupported-option'));

      const pValidHw = resolveEncoderProfile({ deliveryTier, encoder: { family: 'vpu-proxy', preset: 'preview', hwEncoder: 'h264_nvenc' } });
      const ex = resolveExecutionEncoder(pValidHw);
      assert.equal(ex.mode, 'preview');
      assert.equal(ex.hwEncoder, 'h264_nvenc');
      assert.equal(ex.effectiveEncoder.codec, 'h264_nvenc');
      assert.equal(ex.effectiveEncoder.family, 'vpu-proxy');
    }

    // 硬件族与 hwEncoder 不匹配（如 nvenc-verified 配 h264_amf）同样拒收
    const pMismatch = resolveEncoderProfile({ deliveryTier: 'preview', encoder: { family: 'nvenc-verified', preset: 'preview', hwEncoder: 'h264_amf' } });
    assert.throws(() => resolveExecutionEncoder(pMismatch), isCode('contract.unsupported-option'));
    assert.throws(
      () => resolveEncoderProfile({ deliveryTier: 'proxy', encoder: { family: 'unknown-codec' } }),
      isCode('usage.bad-argument'),
    );
  });

  test('母版围栏与未接入硬件族均在启动 FFmpeg 之前 fail-closed 拦截', () => {
    const prev = process.env.FFMPEG;
    process.env.FFMPEG = join(root, 'does-not-exist-ffmpeg');
    try {
      assert.throws(
        () => executeCompJob(makeJob(join(root, 'never-master-vpu'), { deliveryTier: 'master', encoder: { family: 'vpu-proxy' } }), { localityGroup: 'studio-a' }),
        isCode('contract.proxy-profile-forbidden-for-master'),
      );
      assert.throws(
        () => executeCompJob(makeJob(join(root, 'never-master-nvenc'), { deliveryTier: 'master', encoder: { family: 'nvenc-verified' } }), { localityGroup: 'studio-a' }),
        isCode('contract.unsupported-option'),
      );
      assert.equal(existsSync(join(root, 'never-master-vpu')), false);
      assert.equal(existsSync(join(root, 'never-master-nvenc')), false);
    } finally {
      if (prev === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = prev;
    }
  });
});

describe('亲和分组、WAN 预算与安全边界负向单测（无 FFmpeg 依赖）', () => {
  test('亲和分组裁剪空白、拦截非法 bytes 与跨亲和域未声明字节数的裸 pattern / overlay / chainDir', () => {
    const trimmed = checkLocalityGuard(makeJob(join(root, 'loc-trim'), { locality: { group: '  studio-a  ' } }), { workerLocalityGroup: 'studio-a' });
    assert.equal(trimmed.sameLocality, true);
    assert.equal(trimmed.jobLocalityGroup, 'studio-a');

    // 超 512 MiB 同亲和域放行，跨亲和域硬亲和拒收
    const hugeJob = makeJob(join(root, 'loc-unused'), {
      locality: { group: 'studio-a', hardAffinity: true, maxWanBytes: DEFAULT_MAX_WAN_BYTES },
      inputs: {
        ...makeJob(join(root, 'loc-unused')).inputs,
        lock: { uri: `cas://sha256/${'1'.repeat(64)}`, bytes: DEFAULT_MAX_WAN_BYTES + 4096, localityGroup: 'studio-a' },
      },
    });
    assert.equal(checkLocalityGuard(hugeJob, { workerLocalityGroup: 'studio-a' }).sameLocality, true);
    assert.throws(() => checkLocalityGuard(hugeJob, { workerLocalityGroup: 'studio-b' }), isCode('contract.locality-wan-budget-exceeded'));

    // 非法 bytes（NaN / 负数 / 小数 / 超安全整数）严禁静默归零
    for (const badBytes of [Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const badJob = makeJob(join(root, 'loc-bad-bytes'));
      badJob.inputs.lock = { uri: `cas://sha256/${'1'.repeat(64)}`, bytes: badBytes };
      assert.throws(() => checkLocalityGuard(badJob, { workerLocalityGroup: 'studio-b' }), isCode('usage.bad-argument'));
    }

    // 跨亲和域硬亲和下，裸 pattern / 裸 overlay.pattern / 裸 chainDir 均直接拒收
    const barePatternJob = makeJob(join(root, 'loc-bare-pattern'));
    barePatternJob.inputs.frames.s01 = { kind: 'exr', transfer: 'linear', pattern: exrInfo.pattern };
    assert.equal(checkLocalityGuard(barePatternJob, { workerLocalityGroup: 'studio-a' }).sameLocality, true);
    assert.throws(() => checkLocalityGuard(barePatternJob, { workerLocalityGroup: 'studio-b' }), isCode('contract.locality-wan-budget-exceeded'));

    const bareOverlayJob = makeJob(join(root, 'loc-bare-overlay'));
    bareOverlayJob.inputs.frames.s01.overlay = { kind: 'png', pattern: pngInfo.pattern };
    assert.throws(() => checkLocalityGuard(bareOverlayJob, { workerLocalityGroup: 'studio-b' }), isCode('contract.locality-wan-budget-exceeded'));

    const bareChainJob = makeJob(join(root, 'loc-bare-chain'));
    bareChainJob.inputs.view = { chainDir: join(root, 'fake-chain') };
    assert.throws(() => checkLocalityGuard(bareChainJob, { workerLocalityGroup: 'studio-b' }), isCode('contract.locality-wan-budget-exceeded'));
  });

  test('路径穿越与非法单段名拒收：覆盖 lut.name、chainArtifacts[].name、inputs.frames 额外/穿越键与保留设备名', () => {
    for (const badSeg of ['', '.', '..', '../evil.cube', 'a/b.cube', 'a\\b.cube', 'C:evil', 'a\0b', 'evil.', 'evil ', 'CON', 'nul.cube', 'LPT1']) {
      assert.throws(() => assertSafeSegment(badSeg, 'test'), isCode('usage.bad-argument'));
    }

    const sentinelOutside = join(root, 'sentinel-never-written.cube');
    const lutTravJob = makeJob(join(root, 'trav-lut-out'), {
      inputs: {
        ...makeJob(join(root, 'trav-lut-out')).inputs,
        view: { lut: { ...casRefs.lut, name: '../sentinel-never-written.cube' }, shaper: SHAPER },
      },
      output: { outDir: join(root, 'trav-lut-out'), casRoot },
    });
    assert.throws(() => executeCompJob(lutTravJob, { localityGroup: 'studio-a' }), isCode('usage.bad-argument'));
    assert.equal(existsSync(sentinelOutside), false);

    const chainTravJob = makeJob(join(root, 'trav-chain-out'), {
      inputs: {
        ...makeJob(join(root, 'trav-chain-out')).inputs,
        view: { chainArtifacts: [{ ...casRefs.lut, name: '../escape-chain.json' }] },
      },
      output: { outDir: join(root, 'trav-chain-out'), casRoot },
    });
    assert.throws(() => executeCompJob(chainTravJob, { localityGroup: 'studio-a' }), isCode('usage.bad-argument'));

    const extraFrameJob = makeJob(join(root, 'extra-frame-out'));
    extraFrameJob.inputs.frames.s99 = { kind: 'exr', transfer: 'linear', pattern: exrInfo.pattern };
    assert.throws(() => executeCompJob(extraFrameJob, { localityGroup: 'studio-a' }), isCode('usage.bad-argument'));

    const travFrameJob = makeJob(join(root, 'trav-frame-out'));
    travFrameJob.inputs.frames['../escape'] = { kind: 'exr', transfer: 'linear', pattern: exrInfo.pattern };
    assert.throws(() => executeCompJob(travFrameJob, { localityGroup: 'studio-a' }), isCode('usage.bad-argument'));
  });

  test('ArtifactRef 校验：支持 localPath / file:// / cas://，拦截 UNC 主机、uri 格式错误与 localPath/uri 不一致', () => {
    const rLocal = resolveArtifactRef({ ...fileRef(lutPath, 'text/plain'), sha256: lutSha });
    assert.equal(rLocal.path, lutPath);
    assert.equal(rLocal.bytes, statSync(lutPath).size);

    const rFileUri = resolveArtifactRef({ uri: pathToFileURL(lutPath).href, bytes: statSync(lutPath).size });
    assert.equal(rFileUri.path, lutPath);

    const rCas = resolveArtifactRef(casRefs.lut, { casRoot });
    assert.equal(rCas.bytes, statSync(lutPath).size);
    assert.equal(rCas.sha256, lutSha);

    // 字节数 / sha256 篡改
    assert.throws(() => resolveArtifactRef({ ...fileRef(lutPath, 'text/plain'), bytes: statSync(lutPath).size + 1 }), isCode('contract.delivery-mismatch'));
    assert.throws(() => resolveArtifactRef({ ...fileRef(lutPath, 'text/plain'), sha256: '0'.repeat(64) }), isCode('contract.delivery-mismatch'));

    // 即使提供 localPath，也强制校验 uri 格式与一致性，并拦截 Windows UNC 远端主机 URI
    assert.throws(() => resolveArtifactRef({ uri: 'http://example.com/lut.cube', bytes: statSync(lutPath).size, localPath: lutPath }), isCode('usage.bad-argument'));
    assert.throws(() => resolveArtifactRef({ uri: 'file://remote-host/share/lut.cube', bytes: statSync(lutPath).size }), isCode('usage.bad-argument'));
    assert.throws(() => resolveArtifactRef({ uri: 'file://remote-host/share/lut.cube', bytes: statSync(lutPath).size, localPath: lutPath }), isCode('usage.bad-argument'));
    assert.throws(
      () => resolveArtifactRef({ uri: pathToFileURL(lockPath).href, bytes: statSync(lutPath).size, localPath: lutPath }),
      isCode('usage.bad-argument'),
    );
  });

  test('CLI 门禁退出码 4、--serve 坏请求/超长行/EPIPE 容错与 runCompWorkerJob 序列化异常临时目录清理（无 FFmpeg 依赖）', async () => {
    // 1) CLI 门禁退出码 4（母版 vpu-proxy / 未接入 nvenc-verified / 跨亲和域）
    for (const [tag, jobObj, loc, expectCode] of [
      ['vpu', makeJob(join(root, 'cli-bad-vpu'), { deliveryTier: 'master', encoder: { family: 'vpu-proxy' } }), 'studio-a', 'contract.proxy-profile-forbidden-for-master'],
      ['nvenc', makeJob(join(root, 'cli-bad-nvenc'), { deliveryTier: 'master', encoder: { family: 'nvenc-verified' } }), 'studio-a', 'contract.unsupported-option'],
      ['loc', makeJob(join(root, 'cli-bad-loc'), { locality: { group: 'studio-a', hardAffinity: true, maxWanBytes: 32 } }), 'studio-b', 'contract.locality-wan-budget-exceeded'],
    ]) {
      const mPath = join(root, `cli-${tag}.json`), oPath = join(root, `cli-${tag}-out.json`);
      writeFileSync(mPath, JSON.stringify(jobObj));
      const r = spawnSync(process.execPath, [WORKER_PATH, '--job', mPath, '--out', oPath, '--locality', loc], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
      assert.equal(r.status, 4, `${tag}: ${r.stderr}`);
      const payload = JSON.parse(readFileSync(oPath, 'utf8'));
      assert.deepEqual([payload.ok, payload.error.code], [false, expectCode]);
    }

    // 2) --serve 单行上限与容错：超限行丢弃并报错，后续合法/门禁请求照常响应且进程不崩
    const child = spawn(process.execPath, [WORKER_PATH, '--serve', '--locality', 'studio-a', '--max-line-bytes', '256'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const lines = [];
    let waiter = null;
    rl.on('line', (l) => { if (waiter) { const fn = waiter; waiter = null; fn(JSON.parse(l)); } else lines.push(JSON.parse(l)); });
    const nextLine = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => { waiter = r; }));
    try {
      child.stdin.write('{bad-json\n');
      const r0 = await nextLine();
      assert.deepEqual([r0.id, r0.ok, r0.error.code], [null, false, 'usage.bad-argument']);

      child.stdin.write(`{"id":"oversize","pad":"${'x'.repeat(1024)}"}\n`);
      const rBig = await nextLine();
      assert.equal(rBig.ok, false);
      assert.equal(rBig.error.code, 'usage.bad-argument');
      assert.match(rBig.error.message, /最大字节限制/);

      child.stdin.write(`${JSON.stringify({ id: 'after-big', job: { format: 'comp-job/0.1', deliveryTier: 'master', encoder: { family: 'vpu-proxy' } } })}\n`);
      const rAfter = await nextLine();
      assert.deepEqual([rAfter.id, rAfter.ok, rAfter.error.code], ['after-big', false, 'contract.proxy-profile-forbidden-for-master']);

      child.stdin.end();
      assert.equal(await new Promise((r) => child.once('close', r)), 0);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }

    // 3) --serve EPIPE 防护：上游销毁 stdout 后安静退出且 stderr 无未捕获异常
    const epipeChild = spawn(process.execPath, [WORKER_PATH, '--serve'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let epipeErr = '';
    epipeChild.stderr.on('data', (c) => { epipeErr += c.toString('utf8'); });
    epipeChild.stdout.destroy();
    epipeChild.stdin.write('{bad\n');
    epipeChild.stdin.end();
    const epipeCode = await new Promise((r) => epipeChild.once('close', r));
    assert.equal(epipeCode, 0, `EPIPE 后应安静退出 0，实际 ${epipeCode}，stderr=${epipeErr}`);
    assert.equal(epipeErr.includes('Unhandled'), false, epipeErr);

    // 4) runCompWorkerJob 序列化失败时清理临时目录
    const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('beiming-comp-worker-')));
    const circular = {};
    circular.self = circular;
    await assert.rejects(runCompWorkerJob(circular), TypeError);
    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith('beiming-comp-worker-') && !beforeTmp.has(n));
    assert.deepEqual(leaked, [], `序列化失败不应泄漏临时目录：${leaked.join(', ')}`);
  });

  test('[R2-2] preview 模式校验色彩锁、拒收未支持音轨且失败不留空目录（无 FFmpeg 依赖）', () => {
    // 1) 错误 LUT 哈希 -> contract.delivery-mismatch，且目标目录不留空目录
    const wrongLutLock = { ...structuredClone(lock), view: { 'agx-mhc': `sha256:${'0'.repeat(64)}` } };
    const badLutOut = join(root, 'preview-bad-lut-out');
    assert.throws(
      () => executeCompJob(makeJob(badLutOut, {
        deliveryTier: 'preview',
        encoder: { family: 'ffmpeg-cpu', preset: 'preview' },
        inputs: { ...makeJob(badLutOut).inputs, lock: wrongLutLock },
      }), { localityGroup: 'studio-a' }),
      isCode('contract.delivery-mismatch'),
    );
    assert.equal(existsSync(badLutOut), false, 'LUT 哈希不符失败后不得留空目录');

    // 2) 锁声明 viewChain 但缺 view.chainDir -> usage.bad-argument，且不留空目录
    const chainLock = {
      ...structuredClone(lock),
      viewChain: { 'agx-mhc': [{ file: '00-step.json', sha256: '1'.repeat(64) }] },
    };
    delete chainLock.view;
    const missingChainOut = join(root, 'preview-missing-chain-out');
    assert.throws(
      () => executeCompJob(makeJob(missingChainOut, {
        deliveryTier: 'preview',
        encoder: { family: 'ffmpeg-cpu', preset: 'preview' },
        inputs: { ...makeJob(missingChainOut).inputs, lock: chainLock, view: { shaper: SHAPER } },
      }), { localityGroup: 'studio-a' }),
      isCode('usage.bad-argument'),
    );
    assert.equal(existsSync(missingChainOut), false, '缺少 chainDir 失败后不得留空目录');

    // 3) 带音轨（audio.mode !== none 或 tracks）-> contract.unsupported-option，绝不静默出无声片且不留空目录
    const audioFilm = { ...structuredClone(film), audio: { mode: 'script' } };
    const audioLock = {
      ...structuredClone(lock),
      cards: {
        ...structuredClone(lock.cards),
        'audio.master': { version: '1.0.0', impl: ['comp'], sha256: 'a'.repeat(64), from: 'audio', verified: { level: 'measured', host: 'ffmpeg', source: 'locked-build', gpu: 'none' } },
      },
    };
    const previewAudioOut = join(root, 'preview-audio-out');
    assert.throws(
      () => executeCompJob(makeJob(previewAudioOut, {
        deliveryTier: 'preview',
        encoder: { family: 'ffmpeg-cpu', preset: 'preview' },
        inputs: { ...makeJob(previewAudioOut).inputs, film: audioFilm, events: eventsTable(audioFilm), lock: audioLock },
      }), { localityGroup: 'studio-a' }),
      isCode('contract.unsupported-option'),
    );
    assert.equal(existsSync(previewAudioOut), false, '带音轨 preview 拒收后不得留空目录');
  });
});

describe('FFmpeg 端到端出片、deliverSpec 对拍、PNG 推断与多镜头默认事件表', () => {
  test('display 预览使用独立的 sRGB 表，并保留同名可选场景 LUT', NEED_FFMPEG, () => {
    const grayPath = join(root, 'gray.exr');
    const gray = new Float32Array(64 * 32).fill(0.5);
    writeFileSync(grayPath, writeExr({ width: 64, height: 32, channels: { R: gray, G: gray, B: gray } }));
    const previewFilm = structuredClone(film);
    previewFilm.shots[0].colorRef = 'display';
    const outDir = join(root, 'preview-gray');
    const job = makeJob(outDir, {
      deliveryTier: 'preview', encoder: { family: 'ffmpeg-cpu', preset: 'preview' }, output: { casRoot },
      inputs: { film: previewFilm, view: { lut: { ...casRefs.lut, name: 'srgb-4096.cube' } },
        frames: { s01: { kind: 'exr', transfer: 'linear', artifacts: Array(4).fill(fileRef(grayPath, 'image/x-exr')) } } },
    });
    executeCompJob(job, { localityGroup: 'studio-a' });
    const frame = spawnSync(tools().ffmpeg, ['-v', 'error', '-i', join(outDir, 'preview.mp4'),
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { timeout: 15000 });
    assert.equal(frame.status, 0, String(frame.stderr));
    assert.deepEqual(frame.stdout, Buffer.alloc(gray.length * 3, 188));

    previewFilm.output.frames += 4;
    previewFilm.shots.push({ ...film.shots[0], id: 's02', in: 4, out: 8 });
    job.inputs.lock = { ...lock, seeds: { ...lock.seeds, s02: 11 }, shots: { ...lock.shots, s02: lock.shots.s01 } };
    job.inputs.events = eventsTable(previewFilm);
    job.inputs.frames.s02 = job.inputs.frames.s01;
    job.inputs.view.shaper = SHAPER;
    job.output.outDir = join(root, 'preview-gray-and-scene');
    executeCompJob(job, { localityGroup: 'studio-a' });
  });

  test('CLI / CAS 零拷贝 / runCompWorkerJobSync 与直接 deliver() 逐位对拍，返回真实 effectiveEncoder', NEED_FFMPEG, async () => {
    const directDir = join(root, 'direct-deliver');
    const direct = deliver({
      film, events, lock: lockPath,
      frames: { s01: { pattern: exrInfo.pattern, start: 0, kind: 'exr', transfer: 'linear' } },
      view: { lutPath, shaper: SHAPER },
      outDir: directDir, tier: 'final',
    });
    const directSpec = await deliverSpec(join(direct.dir, 'master.mp4'));
    assert.equal(directSpec.metric, 'metric:deliverSpec');
    assert.equal(directSpec.value.color_space, 'bt709');

    // 1) CLI 单次模式
    const cliDir = join(root, 'cli-deliver');
    const manifestPath = join(root, 'cli-job.json'), resultPath = join(root, 'cli-result.json');
    writeFileSync(manifestPath, JSON.stringify(makeJob(cliDir), null, 2));
    const run = spawnSync(process.execPath, [WORKER_PATH, '--job', manifestPath, '--out', resultPath, '--locality', 'studio-a'], {
      encoding: 'utf8', windowsHide: true, timeout: 120000,
    });
    assert.equal(run.status, 0, `CLI 执行失败：${run.stderr}`);
    const out = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(out.ok, true);
    assert.notEqual(out.result.workerPid, process.pid);
    assert.equal(out.result.effectiveEncoder.codec, 'libx264');
    assert.equal(out.result.effectiveEncoder.family, 'ffmpeg-cpu');
    assert.equal(Object.keys(verifyDeliveryBundle(cliDir).files).length, 6);
    assert.equal(out.result.files['master.mp4'].sha256, direct.files['master.mp4'].sha256);
    const cliSpec = await deliverSpec(join(cliDir, 'master.mp4'));
    assert.deepEqual(cliSpec.value, directSpec.value);

    // 2) CAS 零拷贝（无 localPath、无 pattern，仅 cas://sha256 + casRoot）
    const casDir = join(root, 'cas-deliver');
    const casJob = {
      format: 'comp-job/0.1',
      deliveryTier: 'master',
      encoder: { family: 'ffmpeg-cpu' },
      locality: { group: 'studio-a', hardAffinity: true },
      inputs: {
        film, events, lock: casRefs.lock,
        frames: { s01: { kind: 'exr', transfer: 'linear', start: 0, artifacts: casRefs.frames } },
        view: { lut: casRefs.lut, shaper: SHAPER },
      },
      output: { outDir: casDir, casRoot },
    };
    const casRes = await runCompWorkerJob(casJob, { localityGroup: 'studio-a' });
    assert.notEqual(casRes.workerPid, process.pid);
    assert.equal(Object.keys(verifyDeliveryBundle(casDir).files).length, 6);
    assert.equal(casRes.files['master.mp4'].sha256, direct.files['master.mp4'].sha256);

    // 3) 同步入口逐位一致
    const syncDir = join(root, 'sync-deliver');
    const syncRes = runCompWorkerJobSync(makeJob(syncDir), { localityGroup: 'studio-a' });
    assert.notEqual(syncRes.workerPid, process.pid);
    assert.equal(syncRes.files['master.mp4'].sha256, direct.files['master.mp4'].sha256);
  });

  test('P2-1/P2-2：省略 kind 时从 PNG artifact mime 推断扩展名；多镜头省略 inputs.events 自动派生合法切点事件表', NEED_FFMPEG, async () => {
    // 1) PNG 序列省略 kind 与 pattern，仅靠 CAS artifacts 的 mime: image/png 推断
    const pngFilm = {
      ...structuredClone(film),
      id: 'f_png_infer',
      shots: [{ id: 's01', in: 0, out: 4, seed: 11, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display' }],
    };
    const pngLock = {
      ...structuredClone(lock),
      film: pngFilm.id,
      sources: { three: { host: 'page', version: '0.187.0', image: `sha256:${'b'.repeat(64)}` } },
    };
    const pngOut = join(root, 'png-infer-out');
    const pngJob = {
      format: 'comp-job/0.1',
      deliveryTier: 'master',
      encoder: { family: 'ffmpeg-cpu' },
      locality: { group: 'studio-a', hardAffinity: true },
      inputs: {
        film: pngFilm,
        lock: pngLock,
        frames: { s01: { start: 0, artifacts: casRefs.pngFrames } },
      },
      output: { outDir: pngOut, casRoot },
    };
    const pngRes = await runCompWorkerJob(pngJob, { localityGroup: 'studio-a' });
    assert.equal(Object.keys(verifyDeliveryBundle(pngOut).files).length, 6);
    assert.equal(pngRes.effectiveEncoder.codec, 'libx264');

    // 2) 多镜头（带硬切点）省略 inputs.events -> 自动经 eventsTable 派生合法切点事件表，不再报 EV5
    const multiFilm = {
      ...structuredClone(film),
      id: 'f_multishot',
      shots: [
        { id: 's01', in: 0, out: 2, seed: 11, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display' },
        { id: 's02', in: 2, out: 4, seed: 22, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display' },
      ],
      transitions: [{ id: 't01', at: 2, type: 'cut' }],
    };
    const multiLock = {
      ...structuredClone(pngLock),
      film: multiFilm.id,
      seeds: { film: 7, s01: 11, s02: 22 },
      shots: { s01: { shutterSamples: 1 }, s02: { shutterSamples: 1 } },
    };
    const multiOut = join(root, 'multishot-out');
    const multiJob = {
      format: 'comp-job/0.1',
      deliveryTier: 'master',
      encoder: { family: 'ffmpeg-cpu' },
      locality: { group: 'studio-a', hardAffinity: true },
      inputs: {
        film: multiFilm,
        lock: multiLock,
        frames: {
          s01: { kind: 'png', transfer: 'srgb', start: 0, artifacts: casRefs.pngFrames.slice(0, 2) },
          s02: { kind: 'png', transfer: 'srgb', start: 0, artifacts: casRefs.pngFrames.slice(2, 4) },
        },
      },
      output: { outDir: multiOut, casRoot },
    };
    const multiRes = await runCompWorkerJob(multiJob, { localityGroup: 'studio-a' });
    assert.equal(Object.keys(verifyDeliveryBundle(multiOut).files).length, 6);
    const multiSpec = await deliverSpec(join(multiOut, 'master.mp4'));
    assert.equal(multiSpec.value.frames, 4);
    assert.equal(multiRes.effectiveEncoder.codec, 'libx264');

    // 3) [R2-3] s01（带 CAS overlay）与 s01-overlay（带 CAS 帧）同片共存：frames/ 与 overlays/ 命名空间隔离不碰撞
    const coFilm = {
      ...structuredClone(film),
      id: 'f_overlay_ns',
      shots: [
        { id: 's01', in: 0, out: 2, seed: 11, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display' },
        { id: 's01-overlay', in: 2, out: 4, seed: 22, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display' },
      ],
      transitions: [{ id: 't01', at: 2, type: 'cut' }],
    };
    const coLock = {
      ...structuredClone(pngLock),
      film: coFilm.id,
      seeds: { film: 7, s01: 11, 's01-overlay': 22 },
      shots: { s01: { shutterSamples: 1 }, 's01-overlay': { shutterSamples: 1 } },
    };
    const coOut = join(root, 'overlay-ns-out');
    const coJob = {
      format: 'comp-job/0.1',
      deliveryTier: 'master',
      encoder: { family: 'ffmpeg-cpu' },
      locality: { group: 'studio-a', hardAffinity: true },
      inputs: {
        film: coFilm,
        lock: coLock,
        frames: {
          s01: {
            kind: 'png', transfer: 'srgb', start: 0, artifacts: casRefs.pngFrames.slice(0, 2),
            overlay: { kind: 'png', start: 0, opacity: 0.5, artifacts: casRefs.pngFrames.slice(0, 2) },
          },
          's01-overlay': { kind: 'png', transfer: 'srgb', start: 0, artifacts: casRefs.pngFrames.slice(2, 4) },
        },
      },
      output: { outDir: coOut, casRoot },
    };
    const coRes = await runCompWorkerJob(coJob, { localityGroup: 'studio-a' });
    assert.equal(Object.keys(verifyDeliveryBundle(coOut).files).length, 6);
    assert.equal(coRes.effectiveEncoder.codec, 'libx264');
  });

  test('--serve 常驻模式：端到端完成母版交付与非母版 preview 预设编码', NEED_FFMPEG, async () => {
    const child = spawn(process.execPath, [WORKER_PATH, '--serve', '--locality', 'studio-a'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const lines = [];
    let waiter = null;
    rl.on('line', (l) => { if (waiter) { const fn = waiter; waiter = null; fn(JSON.parse(l)); } else lines.push(JSON.parse(l)); });
    const nextLine = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => { waiter = r; }));
    try {
      const masterOut = join(root, 'serve-master');
      child.stdin.write(`${JSON.stringify({ id: 'm1', job: makeJob(masterOut) })}\n`);
      const r1 = await nextLine();
      assert.equal(r1.id, 'm1');
      assert.equal(r1.ok, true, JSON.stringify(r1));
      assert.equal(r1.result.workerPid, child.pid);
      assert.equal(r1.result.effectiveEncoder.codec, 'libx264');
      assert.equal(Object.keys(verifyDeliveryBundle(masterOut).files).length, 6);

      const previewOut = join(root, 'serve-preview');
      child.stdin.write(`${JSON.stringify({
        id: 'p1',
        job: makeJob(previewOut, { deliveryTier: 'preview', encoder: { family: 'ffmpeg-cpu', preset: 'preview' } }),
      })}\n`);
      const r2 = await nextLine();
      assert.equal(r2.id, 'p1');
      assert.equal(r2.ok, true, JSON.stringify(r2));
      assert.equal(r2.result.effectiveEncoder.preset, 'preview');
      assert.ok(existsSync(join(previewOut, 'preview.mp4')));

      child.stdin.end();
      assert.equal(await new Promise((r) => child.once('close', r)), 0);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
});

// ── EXP-PR18-P2-1(a)：POSIX 进程树清理回归（PR #18 删 script-audio 时连带删掉了这组唯一覆盖） ──
describe('EXP-PR18-P2-1(a)：POSIX 进程树清理（子进程 + 孙进程无孤儿残留）', () => {
  const POSIX_ONLY = { skip: process.platform === 'win32' && 'Windows 走 taskkill /T，进程组语义不同' };

  const readProcStat = (pid) => {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (end === -1) return null;
    const parts = stat.slice(end + 1).trimStart().split(/\s+/);
    return { state: parts[0], pgrp: Number(parts[2]) };
  };
  const alive = (pid) => {
    try { process.kill(pid, 0); }
    catch (e) { return e?.code === 'EPERM'; }
    if (process.platform !== 'linux') return true;
    try {
      const info = readProcStat(pid);
      return info ? info.state !== 'Z' : true;
    } catch (e) {
      return e?.code !== 'ENOENT' && e?.code !== 'ESRCH';
    }
  };
  const groupAlive = (pgid) => {
    try { process.kill(-pgid, 0); }
    catch (e) { return e?.code === 'EPERM'; }
    if (process.platform !== 'linux') return true;
    try {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const info = readProcStat(entry);
          if (info && info.pgrp === pgid && info.state !== 'Z') return true;
        } catch (e) {
          if (e?.code === 'ENOENT' || e?.code === 'ESRCH' || e?.code === 'EACCES' || e?.code === 'EPERM') continue;
          return true;
        }
      }
      return false;
    } catch { return true; }
  };
  const waitFor = async (predicate, what, timeoutMs = 10000) => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`等待超时：${what}`);
  };

  /** 起一棵脱离进程组的树：父 -> 子（孙进程），两个 PID 写进 pidFile。 */
  function spawnTree(dir, { ignoreTerm = false } = {}) {
    const pidFile = join(dir, `tree-${Math.random().toString(36).slice(2)}.pids`);
    const script = join(dir, `tree-${Math.random().toString(36).slice(2)}.mjs`);
    writeFileSync(script, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      ignoreTerm ? "process.on('SIGTERM', () => {});" : '',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'writeFileSync(process.env.PID_FILE, `${process.pid} ${child.pid}`);',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const proc = spawn(process.execPath, [script], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PID_FILE: pidFile },
    });
    proc.unref();
    return { pid: proc.pid, pidFile };
  }
  const readPids = (pidFile) => readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);

  test('reapWorkerTree 杀掉子进程与孙进程，进程组清空不留孤儿', POSIX_ONLY, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beiming-reap-'));
    try {
      const { pid, pidFile } = spawnTree(dir);
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().split(/\s+/).length === 2, '树就绪');
      const [parent, grand] = readPids(pidFile);
      assert.equal(parent, pid);
      assert.ok(alive(grand), '孙进程应已启动');
      await reapWorkerTree(pid, 250);
      assert.equal(alive(parent), false, '子进程必须被杀掉');
      assert.equal(alive(grand), false, '孙进程必须被杀掉');
      assert.equal(groupAlive(pid), false, '整个进程组不得残留');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('reapWorkerTreeSync 同样清空整棵进程树', POSIX_ONLY, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beiming-reap-sync-'));
    try {
      const { pid, pidFile } = spawnTree(dir);
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().split(/\s+/).length === 2, '树就绪');
      const [parent, grand] = readPids(pidFile);
      // 同步清理本身不能 await；清完再让事件循环转一下，好让本进程回收已退出的子进程（否则 kill(pid, 0) 仍会命中僵尸）。
      reapWorkerTreeSync(pid, 200);
      await waitFor(() => !alive(parent), '子进程退出并被回收');
      assert.equal(alive(grand), false, '孙进程必须被杀掉');
      assert.equal(groupAlive(pid), false, '整个进程组不得残留');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('忽略 SIGTERM 的进程树在宽限期后被 SIGKILL 兜底', POSIX_ONLY, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beiming-reap-hard-'));
    try {
      const { pid, pidFile } = spawnTree(dir, { ignoreTerm: true });
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().split(/\s+/).length === 2, '树就绪');
      const [parent, grand] = readPids(pidFile);
      await reapWorkerTree(pid, 100);
      assert.equal(alive(parent), false, 'SIGTERM 无效时必须升级 SIGKILL');
      assert.equal(alive(grand), false, '孙进程同样要被 SIGKILL');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('非法 pid（0 / 1 / 负数 / 非整数）一律空操作，绝不误杀自己或 init', POSIX_ONLY, async () => {
    for (const pid of [0, 1, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      await reapWorkerTree(pid, 10);
      reapWorkerTreeSync(pid, 10);
    }
    assert.equal(alive(process.pid), true, '当前进程不得被误杀');
  });

  test('AbortSignal 取消：runCompWorkerJob 拒绝并清掉 worker 进程组，不泄漏临时目录', POSIX_ONLY, async () => {
    // 已取消的 signal 直接拒绝，不启动子进程。
    const pre = AbortSignal.abort(new CompError('failure.comp-worker', '合成作业已取消'));
    await assert.rejects(runCompWorkerJob(makeJob(join(root, 'abort-pre')), { localityGroup: 'studio-a', signal: pre }), isCode('failure.comp-worker'));

    const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('beiming-comp-worker-')));
    const controller = new AbortController();
    let spawnedPid = null;
    const promise = runCompWorkerJob(makeJob(join(root, 'abort-mid')), {
      localityGroup: 'studio-a', signal: controller.signal,
      onSpawn: (pid) => { spawnedPid = pid; controller.abort(new CompError('failure.comp-worker', '合成作业已取消')); },
    });
    await assert.rejects(promise, isCode('failure.comp-worker'));
    assert.ok(Number.isSafeInteger(spawnedPid), 'onSpawn 应拿到 worker pid');
    await waitFor(() => groupAlive(spawnedPid) === false, 'worker 进程组清空');
    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith('beiming-comp-worker-') && !before.has(n));
    assert.deepEqual(leaked, [], `取消后不得泄漏临时目录：${leaked.join(', ')}`);
  });

  test('顶层 await 取消：worker 卡在外部工具时，AbortSignal 与同步超时都要连同孙进程一起清空', {
    skip: (process.platform === 'win32' && 'Windows 走 taskkill /T 且不支持直接拉起 shebang 脚本') || (!HAS_FFMPEG && '环境缺少 ffmpeg / ffprobe'),
  }, async () => {
    // 用挂起的假 ffmpeg / ffprobe 让 worker 停在一层外部调用上，并让假 ffmpeg 自己再起一个孙进程。
    const dir = mkdtempSync(join(tmpdir(), 'beiming-hang-'));
    const body = join(dir, 'hang-body.mjs');
    const stub = join(dir, 'hang.sh');
    const pidFile = join(dir, 'stub.pids');
    writeFileSync(body, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'writeFileSync(process.env.STUB_PID_FILE, `${process.pid} ${child.pid}`);',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    // runTool 直传可执行文件、不经 shell，所以要一个带 shebang 的可执行包装。
    writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${body}" "$@"\n`);
    chmodSync(stub, 0o755);
    const previous = { ffmpeg: process.env.FFMPEG, ffprobe: process.env.FFPROBE };
    process.env.FFMPEG = stub;
    process.env.FFPROBE = stub;
    process.env.STUB_PID_FILE = pidFile;
    try {
      // 1) 异步：AbortSignal 取消，worker + 假 ffmpeg + 孙进程全部清空。
      const controller = new AbortController();
      const pending = runCompWorkerJob(makeJob(join(root, 'hang-async')), {
        localityGroup: 'studio-a', signal: controller.signal,
      });
      await waitFor(() => existsSync(pidFile), '假 ffmpeg 启动并写出 pid');
      const [stubPid, stubGrand] = readPids(pidFile);
      controller.abort(new CompError('failure.comp-worker', '合成作业已取消'));
      await assert.rejects(pending, isCode('failure.comp-worker'));
      await waitFor(() => !alive(stubPid) && !alive(stubGrand), '假 ffmpeg 与孙进程清空');

      // 2) 同步：超时后 reapWorkerTreeSync 清空整棵树，并抛 timeout.ffmpeg。
      rmSync(pidFile, { force: true });
      assert.throws(
        () => runCompWorkerJobSync(makeJob(join(root, 'hang-sync')), { localityGroup: 'studio-a', timeoutMs: 1500 }),
        isCode('timeout.ffmpeg'),
      );
      assert.equal(existsSync(pidFile), true, '同步路径同样应走到假 ffmpeg');
      const [syncStub, syncGrand] = readPids(pidFile);
      assert.equal(alive(syncStub), false, '同步超时后假 ffmpeg 必须被清掉');
      assert.equal(alive(syncGrand), false, '同步超时后孙进程必须被清掉');
    } finally {
      if (previous.ffmpeg === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = previous.ffmpeg;
      if (previous.ffprobe === undefined) delete process.env.FFPROBE; else process.env.FFPROBE = previous.ffprobe;
      delete process.env.STUB_PID_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

