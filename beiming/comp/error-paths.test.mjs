// comp 出错路径与原子性回归测试：覆盖外部程序启动/超时/非零退出、长滤镜图落盘清理、
// escapeFilterValue 真实 ffmpeg 往返校验、同步 encode/sink/deliver 半截失败零残留与确定性源码检查。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eventsTable } from '../kernel/eval/index.mjs';
import {
  CompError, deliver, encode, escapeFilterValue, openEncoderSink, openFileSink,
  readWav, runTool, spillFilter, tools,
} from './index.mjs';
import { startPipe } from './sink.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MINIMAL_FILM = JSON.parse(readFileSync(join(HERE, '../kernel/contracts/film/examples/minimal.json'), 'utf8'));
const LOCK_MIN = JSON.parse(readFileSync(join(HERE, '../kernel/contracts/lock/examples/minimal.json'), 'utf8'));
const LOCK_FULL = JSON.parse(readFileSync(join(HERE, '../kernel/contracts/lock/examples/check-full.json'), 'utf8')).lock;
const SHAPER = Object.freeze({ minEv: -10, maxEv: 6.5, mid: 0.18 });

let HAS_FFMPEG = false;
try {
  const bin = tools();
  HAS_FFMPEG = spawnSync(bin.ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }).status === 0
    && spawnSync(bin.ffprobe, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }).status === 0;
} catch { HAS_FFMPEG = false; }
const NEED_FFMPEG = { skip: !HAS_FFMPEG && '环境缺少 ffmpeg / ffprobe' };

function makeTempDir(t, prefix = 'comp-err-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listFilterSpills() {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('beiming-filter-'));
}

function isCompError(code) {
  return (err) => err instanceof CompError && err.code === code;
}

function writeIdentityCube(path) {
  writeFileSync(path, 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n');
}

function makeTinyPngFrames(dir, count) {
  mkdirSync(dir, { recursive: true });
  const pattern = join(dir, 'f.%04d.png');
  runTool(tools().ffmpeg, [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=gray:s=32x16:r=24', '-frames:v', String(count),
    '-pix_fmt', 'rgb24', '-start_number', '0', pattern,
  ], { what: '生成测试帧' });
  return pattern;
}

function makeDisplayDelivery(root, framesCount = 4) {
  const film = structuredClone(MINIMAL_FILM);
  film.output = { size: [32, 16], fps: '24/1', frames: framesCount };
  film.shots = [{ ...film.shots[0], id: 's01', in: 0, out: framesCount, colorRef: 'display' }];
  delete film.audio;
  film.events = [];
  film.delivery = { master: 'h264-crf14-bt709', web: true, contact: true };
  const lock = structuredClone(LOCK_MIN);
  lock.templates['delivery-web'] = LOCK_FULL.templates['delivery-web'];
  const pattern = makeTinyPngFrames(join(root, 'frames'), framesCount);
  return {
    film,
    events: eventsTable(film),
    lock,
    frames: { s01: { pattern } },
    view: {},
  };
}

describe('1. 外部程序出错路径（spawn 失败 / ENOENT / 超时 / 非零退出）', () => {
  test('runTool：ENOENT、不可执行文件与非法可执行文件路径均抛 env.ffmpeg-missing', (t) => {
    const dir = makeTempDir(t);
    const missing = join(dir, 'no-such-binary');
    assert.throws(() => runTool(missing, []), isCompError('env.ffmpeg-missing'));

    if (process.platform !== 'win32') {
      const noExec = join(dir, 'not-executable');
      writeFileSync(noExec, '#!/bin/sh\nexit 0\n');
      chmodSync(noExec, 0o644);
      assert.throws(() => runTool(noExec, []), isCompError('env.ffmpeg-missing'));
    }

    assert.throws(() => runTool('', []), isCompError('env.ffmpeg-missing'));
    assert.throws(() => runTool('bad\0bin', []), isCompError('env.ffmpeg-missing'));
  });

  test('runTool：超时抛 timeout.ffmpeg，非零退出与信号终止抛 failure.ffmpeg', () => {
    assert.throws(
      () => runTool(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 40 }), // wall-clock: expect-timeout：子进程常驻 5 秒，必超时，冷启动再慢也是同一结局
      isCompError('timeout.ffmpeg'),
    );
    assert.throws(
      () => runTool(process.execPath, ['-e', 'console.error("fail-msg"); process.exit(7)']),
      (err) => isCompError('failure.ffmpeg')(err) && /退出码 7/.test(err.message) && /fail-msg/.test(err.message),
    );
    // Windows 没有信号终止：进程自杀后只有退出码，报错里不会出现信号名
    assert.throws(
      () => runTool(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")']),
      (err) => isCompError('failure.ffmpeg')(err) && (process.platform === 'win32' || /SIGTERM/.test(err.message)),
    );
  });

  test('startPipe / openEncoderSink：同步 spawn 失败抛 env.ffmpeg-missing，已中止 controller 立即拒启动不挂起', async (t) => {
    const dir = makeTempDir(t);
    for (const badBin of ['', 'bad\0bin']) {
      assert.throws(
        () => openEncoderSink({ path: join(dir, 'out.mp4'), bin: badBin, args: [] }),
        isCompError('env.ffmpeg-missing'),
      );
      assert.throws(
        () => startPipe(badBin, [], 'read', new globalThis.AbortController(), 500),
        isCompError('env.ffmpeg-missing'),
      );
    }

    const controller = new globalThis.AbortController();
    const reason = new CompError('failure.ffmpeg', '前置已中止');
    controller.abort(reason);
    assert.throws(
      () => startPipe(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], 'read', controller, 500),
      (err) => err === reason,
    );
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('2. 超长滤镜图（> 8192 字符）落盘与临时文件清理', () => {
  test('spillFilter：8192 字符内联、8193 字符落盘、非字符串对象也不残留临时目录', () => {
    const atLimit = `[0:v]${' '.repeat(8192 - 12)}null[o]`;
    assert.equal(atLimit.length, 8192);
    const inline = spillFilter(['-filter_complex', atLimit]);
    assert.equal(inline.args[0], '-filter_complex');
    inline.cleanup();

    const overLimit = `[0:v]${' '.repeat(8193 - 12)}null[o]`;
    assert.equal(overLimit.length, 8193);
    const spilled = spillFilter(['-filter_complex', overLimit]);
    assert.equal(spilled.args[0], '-/filter_complex');
    const file = spilled.args[1];
    assert.equal(readFileSync(file, 'utf8'), overLimit);
    spilled.cleanup();
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(dirname(file)), false);

    // 对象带长 toString：正常转成字符串落盘并可清理，不因 writeFileSync 类型异常泄漏目录
    const before = new Set(listFilterSpills());
    const wrapped = spillFilter(['-filter_complex', { toString: () => overLimit }]);
    assert.equal(wrapped.args[0], '-/filter_complex');
    assert.equal(readFileSync(wrapped.args[1], 'utf8'), overLimit);
    wrapped.cleanup();
    const leaked = listFilterSpills().filter((n) => !before.has(n));
    assert.deepEqual(leaked, []);
  });

  test('runTool：长滤镜图在成功与各类失败（ENOENT / 同步异常 / 超时 / 非零退出）后均零残留', (t) => {
    const dir = makeTempDir(t);
    const longFilter = `[0:v]${' '.repeat(9000)}null[o]`;
    const before = new Set(listFilterSpills());

    // 1. ENOENT
    assert.throws(
      () => runTool(join(dir, 'missing-bin'), ['-filter_complex', longFilter]),
      isCompError('env.ffmpeg-missing'),
    );
    // 2. 同步 spawn 异常
    assert.throws(
      () => runTool('bad\0bin', ['-filter_complex', longFilter]),
      isCompError('env.ffmpeg-missing'),
    );
    // 3. 超时
    assert.throws(
      () => runTool(process.execPath, ['-e', 'setTimeout(() => {}, 5000)', '--', '-filter_complex', longFilter], { timeoutMs: 40 }), // wall-clock: expect-timeout：子进程常驻 5 秒，必超时，冷启动再慢也是同一结局
      isCompError('timeout.ffmpeg'),
    );
    // 4. 非零退出
    assert.throws(
      () => runTool(process.execPath, ['-e', 'process.exit(3)', '--', '-filter_complex', longFilter]),
      isCompError('failure.ffmpeg'),
    );
    // 5. 成功（若有真实 ffmpeg）
    if (HAS_FFMPEG) {
      const res = runTool(tools().ffmpeg, [
        '-hide_banner', '-nostdin', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=8x8:d=0.04',
        '-filter_complex', longFilter, '-map', '[o]', '-frames:v', '1', '-f', 'null', '-',
      ]);
      assert.ok(Buffer.isBuffer(res.stdout));
    }

    const leaked = listFilterSpills().filter((n) => !before.has(n));
    assert.deepEqual(leaked, []);
  });

  test('startPipe / openEncoderSink：长滤镜图在 ENOENT / 超时 / 非零退出 / 同步失败后均零残留', async (t) => {
    const dir = makeTempDir(t);
    const longFilter = `[0:v]${' '.repeat(9000)}null[o]`;
    const before = new Set(listFilterSpills());

    // ENOENT
    const s1 = openEncoderSink({ path: join(dir, 'a.mp4'), bin: join(dir, 'missing'), args: ['-filter_complex', longFilter], timeoutMs: 500 });
    await assert.rejects(s1.finish(), isCompError('env.ffmpeg-missing'));

    // 超时
    const s2 = openEncoderSink({
      path: join(dir, 'b.mp4'), bin: process.execPath,
      args: ['-e', 'process.stdin.resume(); setTimeout(() => {}, 5000)', '--', '-filter_complex', longFilter],
      timeoutMs: 50, // wall-clock: expect-timeout：子进程常驻 5 秒，必超时，冷启动再慢也是同一结局
    });
    await assert.rejects(s2.finish(), isCompError('timeout.ffmpeg'));

    // 非零退出
    const s3 = openEncoderSink({
      path: join(dir, 'c.mp4'), bin: process.execPath,
      args: ['-e', 'process.exit(2)', '--', '-filter_complex', longFilter],
      timeoutMs: 1000,
    });
    await assert.rejects(s3.finish(), isCompError('failure.ffmpeg'));

    // 同步 spawn 失败
    assert.throws(
      () => openEncoderSink({ path: join(dir, 'd.mp4'), bin: 'bad\0bin', args: ['-filter_complex', longFilter] }),
      isCompError('env.ffmpeg-missing'),
    );

    const leaked = listFilterSpills().filter((n) => !before.has(n));
    assert.deepEqual(leaked, []);
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('3. escapeFilterValue 特殊字符转义与真实 ffmpeg 验证', () => {
  test('纯函数转义：空格、冒号、逗号、单/双引号、反斜杠、方括号、分号、等号', () => {
    assert.equal(escapeFilterValue('plain/path.cube'), 'plain/path.cube');
    assert.equal(escapeFilterValue('a:b'), 'a\\\\:b');
    assert.equal(escapeFilterValue("it's"), "it\\\\\\'s");
    assert.equal(escapeFilterValue('x,y[z];w'), 'x\\,y\\[z\\]\\;w');
    assert.equal(escapeFilterValue('a\\b'), 'a\\\\\\\\b');
    assert.equal(escapeFilterValue('say"hi"'), 'say"hi"');
    assert.equal(escapeFilterValue(' lead '), '\\\\\\ lead\\\\\\ ');
    assert.equal(escapeFilterValue('a=b'), 'a\\\\=b');
  });

  test('真实 ffmpeg 往返校验：metadata 选项值逐字节原样读回（含前导/尾随空格、冒号、逗号、单/双引号、反斜杠、方括号、分号）', NEED_FFMPEG, () => {
    const cases = [
      'plain/path.cube',
      'a b c',
      ' leading',
      'trailing ',
      '  both spaces  ',
      ' ',
      'a:b:c',
      'a,b,c',
      "it's 'quoted'",
      'say "hi"',
      '"quoted"',
      'a\\b\\\\c',
      'a[0][1]',
      'a;b;c',
      'a=b=c',
      ' a:b,c\'d"e\\f[g];h=i ',
    ];
    for (const raw of cases) {
      const esc = escapeFilterValue(raw);
      for (const graph of [
        `[0:v]metadata=mode=add:key=k:value=${esc}:direct=1,metadata=mode=print:file=-[o]`,
        `[0:v]metadata=mode=add:key=k:value=${esc},metadata=mode=print:file=-[o]`,
      ]) {
        const { stdout } = runTool(tools().ffmpeg, [
          '-hide_banner', '-nostdin', '-v', 'error',
          '-f', 'lavfi', '-i', 'color=c=red:s=8x8:d=0.04',
          '-filter_complex', graph, '-map', '[o]', '-frames:v', '1', '-f', 'null', '-',
        ], { what: `metadata 往返 ${JSON.stringify(raw)}` });
        const line = stdout.toString('utf8').split(/\r?\n/).find((l) => l.startsWith('k='));
        assert.equal(line?.slice(2), raw, `ffmpeg 未原样读回 ${JSON.stringify(raw)}（转义串=${JSON.stringify(esc)}）`);
      }
    }
  });

  test('真实 ffmpeg lut3d 读取含空格（含首空格）、冒号、逗号、单/双引号、反斜杠、方括号、分号的路径', NEED_FFMPEG, (t) => {
    const dir = makeTempDir(t);
    const names = process.platform === 'win32'
      ? [' lead.cube', "a,b'c [d];e=f.cube"]
      : [' lead.cube', ' a:b,c\'d"e\\f[g];h=i.cube'];
    for (const name of names) {
      writeIdentityCube(join(dir, name));
      const esc = escapeFilterValue(name);
      for (const graph of [
        `[0:v]lut3d=file=${esc}:interp=tetrahedral[o]`,
        `[0:v]lut3d=${esc}[o]`,
      ]) {
        runTool(tools().ffmpeg, [
          '-hide_banner', '-nostdin', '-v', 'error',
          '-f', 'lavfi', '-i', 'color=c=red:s=8x8:d=0.04',
          '-filter_complex', graph, '-map', '[o]', '-frames:v', '1', '-f', 'null', '-',
        ], { cwd: dir, what: `lut3d 加载 ${name}` });
      }
    }
  });
});

describe('4. 写入与交付路径原子性及半截失败零残留', () => {
  test('同步 encode() 超时或失败时不留半截 MP4 且不破坏已有成品', NEED_FFMPEG, (t) => {
    const dir = makeTempDir(t);
    const out1 = join(dir, 'master.mp4');
    const out2 = join(dir, 'web.mp4');
    const slowGraph = {
      size: [320, 180], fps: { num: 30, den: 1 }, frames: 300, label: 'v',
      inputs: [['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=10']],
      filter: '[0:v]null[v]',
    };

    // 首次编码超时：目标目录零残留
    assert.throws(
      () => encode({ graph: slowGraph, outputs: [{ preset: 'h264-crf14-bt709', path: out1 }, { preset: 'web', path: out2 }], timeoutMs: 60 }),
      isCompError('timeout.ffmpeg'),
    );
    assert.deepEqual(readdirSync(dir), []);

    // 目标已有旧成品时超时：旧成品原样保留，不留半截与临时目录
    writeFileSync(out1, 'keep-master');
    writeFileSync(out2, 'keep-web');
    assert.throws(
      () => encode({ graph: slowGraph, outputs: [{ preset: 'h264-crf14-bt709', path: out1 }, { preset: 'web', path: out2 }], timeoutMs: 60 }),
      isCompError('timeout.ffmpeg'),
    );
    assert.deepEqual(readdirSync(dir).sort(), ['master.mp4', 'web.mp4']);
    assert.equal(readFileSync(out1, 'utf8'), 'keep-master');
    assert.equal(readFileSync(out2, 'utf8'), 'keep-web');

    // 目标路径是目录时在编码前拒收
    const dirTarget = join(dir, 'as-dir');
    mkdirSync(dirTarget);
    assert.throws(
      () => encode({ graph: slowGraph, outputs: [{ preset: 'web', path: dirTarget }] }),
      isCompError('usage.bad-argument'),
    );
  });

  // 这两条在起 FFmpeg 之前就拒收，不需要 FFmpeg
  test('encode() 不覆盖只读的旧成品，也不把末尾带分隔符的路径当文件覆盖', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
    const dir = makeTempDir(t);
    const out = join(dir, 'master.mp4');
    const graph = { size: [16, 16], fps: { num: 24, den: 1 }, frames: 1, label: 'v', inputs: [['-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=0.05']], filter: '[0:v]null[v]' };
    writeFileSync(out, 'keep-master');
    chmodSync(out, 0o444);
    assert.throws(() => encode({ graph, outputs: [{ preset: 'web', path: out }] }), isCompError('failure.ffmpeg'));
    assert.equal(readFileSync(out, 'utf8'), 'keep-master');
    assert.equal(statSync(out).mode & 0o777, 0o444);
    chmodSync(out, 0o644);
    assert.throws(() => encode({ graph, outputs: [{ preset: 'web', path: `${out}/` }] }), isCompError('usage.bad-argument'));
    assert.equal(readFileSync(out, 'utf8'), 'keep-master');
    assert.deepEqual(readdirSync(dir), ['master.mp4']);
  });

  test('encode() 暂存阶段文件系统错误映射为 failure.ffmpeg 并保留原始 cause', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
    const dir = makeTempDir(t);
    const graph = { size: [16, 16], fps: { num: 24, den: 1 }, frames: 1, label: 'v', inputs: [['-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=0.05']], filter: '[0:v]null[v]' };

    // 1) 输出目录只读导致建暂存目录报 EACCES
    const roDir = join(dir, 'readonly-dir');
    mkdirSync(roDir);
    chmodSync(roDir, 0o555);
    try {
      assert.throws(
        () => encode({ graph, outputs: [{ preset: 'web', path: join(roDir, 'out.mp4') }] }),
        (err) => isCompError('failure.ffmpeg')(err) && err.cause instanceof Error && err.cause.code === 'EACCES',
      );
    } finally {
      chmodSync(roDir, 0o755);
    }

    // 2) 输出目录无遍历权限导致 lstat 报 EACCES
    const noExecDir = join(dir, 'no-exec-dir');
    mkdirSync(noExecDir);
    chmodSync(noExecDir, 0o000);
    try {
      assert.throws(
        () => encode({ graph, outputs: [{ preset: 'web', path: join(noExecDir, 'out.mp4') }] }),
        (err) => isCompError('failure.ffmpeg')(err) && err.cause instanceof Error && err.cause.code === 'EACCES',
      );
    } finally {
      chmodSync(noExecDir, 0o755);
    }

    // 3) 父路径是普通文件导致 lstat 报 ENOTDIR
    const fileAsParent = join(dir, 'not-a-dir');
    writeFileSync(fileAsParent, 'x');
    assert.throws(
      () => encode({ graph, outputs: [{ preset: 'web', path: join(fileAsParent, 'out.mp4') }] }),
      (err) => isCompError('failure.ffmpeg')(err) && err.cause instanceof Error && err.cause.code === 'ENOTDIR',
    );
  });

  test('encode() 落盘阶段文件系统错误映射为 failure.ffmpeg 并保留原始 cause，同时保持 timeout.ffmpeg 与 usage.bad-argument 不变', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
    const dir = makeTempDir(t);
    const graph = { size: [16, 16], fps: { num: 24, den: 1 }, frames: 1, label: 'v', inputs: [['-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=0.05']], filter: '[0:v]null[v]' };
    const prevFfmpeg = process.env.FFMPEG;

    const makeFakeFfmpeg = (name, jsBody) => {
      const jsPath = join(dir, `${name}.mjs`);
      const shPath = join(dir, `${name}.sh`);
      writeFileSync(jsPath, jsBody);
      writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
      chmodSync(shPath, 0o755);
      return shPath;
    };

    try {
      // 1) 落盘改名遇到目标被并发建为目录 → EISDIR 映射为 failure.ffmpeg 并保留 cause，暂存目录无残留
      const eisdirDir = join(dir, 'eisdir-case');
      mkdirSync(eisdirDir);
      const eisdirTarget = join(eisdirDir, 'out.mp4');
      process.env.FFMPEG = makeFakeFfmpeg(
        'fake-eisdir',
        `import { mkdirSync, writeFileSync } from 'node:fs';\nwriteFileSync(process.argv.at(-1), 'stub-mp4');\nmkdirSync(${JSON.stringify(eisdirTarget)});\n`,
      );
      assert.throws(
        () => encode({ graph, outputs: [{ preset: 'web', path: eisdirTarget }] }),
        (err) => isCompError('failure.ffmpeg')(err) && err.cause instanceof Error && err.cause.code === 'EISDIR',
      );
      assert.deepEqual(readdirSync(eisdirDir), ['out.mp4']);

      // 2) 落盘改名遇到输出目录变为只读 → EACCES 映射为 failure.ffmpeg 并保留 cause（清理失败不得掩盖）
      const eaccesDir = join(dir, 'eacces-case');
      mkdirSync(eaccesDir);
      const eaccesTarget = join(eaccesDir, 'out.mp4');
      process.env.FFMPEG = makeFakeFfmpeg(
        'fake-eacces',
        `import { chmodSync, writeFileSync } from 'node:fs';\nwriteFileSync(process.argv.at(-1), 'stub-mp4');\nchmodSync(${JSON.stringify(eaccesDir)}, 0o555);\n`,
      );
      try {
        assert.throws(
          () => encode({ graph, outputs: [{ preset: 'web', path: eaccesTarget }] }),
          (err) => isCompError('failure.ffmpeg')(err) && err.cause instanceof Error && err.cause.code === 'EACCES',
        );
      } finally {
        chmodSync(eaccesDir, 0o755);
      }

      // 3) 超时仍为 timeout.ffmpeg，参数错误仍为 usage.bad-argument
      process.env.FFMPEG = makeFakeFfmpeg('fake-timeout', 'setTimeout(() => {}, 5000);\n');
      assert.throws(
        () => encode({ graph, outputs: [{ preset: 'web', path: join(dir, 'timeout.mp4') }], timeoutMs: 40 }),
        isCompError('timeout.ffmpeg'),
      );
      assert.throws(
        () => encode({ graph, outputs: [{ preset: 'web', path: '' }] }),
        isCompError('usage.bad-argument'),
      );
      assert.throws(
        () => encode({ graph, outputs: [{ preset: 'web', path: join(dir, 'bad-timeout.mp4') }], timeoutMs: 0 }),
        isCompError('usage.bad-argument'),
      );
    } finally {
      if (prevFfmpeg === undefined) delete process.env.FFMPEG;
      else process.env.FFMPEG = prevFfmpeg;
    }
  });

  test('deliver()：outDir 是普通文件或 view.lutPath 缺失时均抛 usage.bad-argument 且零残留', NEED_FFMPEG, (t) => {
    const root = makeTempDir(t);
    const base = makeDisplayDelivery(root, 4);

    // outDir 已存在且是普通文件
    const fileTarget = join(root, 'not-a-dir');
    writeFileSync(fileTarget, 'keep-file');
    assert.throws(
      () => deliver({ ...base, outDir: fileTarget }),
      (err) => isCompError('usage.bad-argument')(err) && /不是目录/.test(err.message),
    );
    assert.equal(readFileSync(fileTarget, 'utf8'), 'keep-file');
    assert.equal(readdirSync(root).some((n) => n.startsWith('.beiming-')), false);

    // scene 镜头 view.lutPath 不存在
    const sceneFilm = structuredClone(base.film);
    sceneFilm.shots[0].colorRef = 'scene';
    const outMissingLut = join(root, 'out-missing-lut');
    assert.throws(
      () => deliver({
        ...base,
        film: sceneFilm,
        events: eventsTable(sceneFilm),
        view: { lutPath: join(root, 'no-such.cube'), shaper: SHAPER },
        outDir: outMissingLut,
      }),
      (err) => isCompError('usage.bad-argument')(err) && /查找表/.test(err.message),
    );
    assert.equal(existsSync(outMissingLut), false);
  });

  test('deliver()：发布前目标目录被并发写入占用时拒绝覆盖、清理暂存目录且保留并发文件', NEED_FFMPEG, async (t) => {
    const root = makeTempDir(t);
    const base = makeDisplayDelivery(root, 4);
    const outDir = join(root, 'race-out');
    mkdirSync(outDir);
    let injected = false;

    await assert.rejects(
      deliver({
        ...base,
        outDir,
        sinkFactory: (spec) => {
          const sink = openEncoderSink(spec);
          return {
            ...sink,
            async finish() {
              await sink.finish();
              if (!injected) {
                injected = true;
                writeFileSync(join(outDir, 'concurrent.txt'), 'from-peer');
              }
            },
          };
        },
      }),
      (err) => isCompError('usage.bad-argument')(err) && /交付输出目录/.test(err.message),
    );
    assert.deepEqual(readdirSync(outDir), ['concurrent.txt']);
    assert.equal(readFileSync(join(outDir, 'concurrent.txt'), 'utf8'), 'from-peer');
    assert.equal(readdirSync(root).some((n) => n.startsWith('.beiming-')), false);
  });

  test('deliver()：双输出中第二路编码端 finish 失败时不留半份交付包与临时目录', NEED_FFMPEG, async (t) => {
    const root = makeTempDir(t);
    const base = makeDisplayDelivery(root, 4);
    const outDir = join(root, 'half-fail');

    await assert.rejects(
      deliver({
        ...base,
        outDir,
        sinkFactory: (spec) => {
          const sink = openEncoderSink(spec);
          if (spec.preset !== 'web') return sink;
          return {
            ...sink,
            async finish() {
              await sink.abort();
              throw new CompError('failure.ffmpeg', '第二路收尾失败');
            },
          };
        },
      }),
      isCompError('failure.ffmpeg'),
    );
    assert.equal(existsSync(outDir), false);
    assert.equal(readdirSync(root).some((n) => n.startsWith('.beiming-')), false);
  });

  test('openFileSink：目标为目录或写入中途 abort 时不留临时文件且保护已有文件', async (t) => {
    const dir = makeTempDir(t);
    const existing = join(dir, 'keep.yuv');
    writeFileSync(existing, 'old-bytes');
    const s1 = openFileSink({ path: existing });
    await s1.write(Buffer.from('new-partial'));
    await s1.abort();
    assert.equal(readFileSync(existing, 'utf8'), 'old-bytes');
    assert.deepEqual(readdirSync(dir), ['keep.yuv']);

    const dirTarget = join(dir, 'sub');
    mkdirSync(dirTarget);
    const s2 = openFileSink({ path: dirTarget });
    await s2.write(Buffer.from('data'));
    await assert.rejects(s2.finish(), isCompError('failure.ffmpeg'));
    assert.deepEqual(readdirSync(dir).sort(), ['keep.yuv', 'sub']);
  });

  test('readWav：截断的 fmt 段抛 usage.bad-argument 而非 RangeError', () => {
    const truncatedFmt = Buffer.from('RIFF\x14\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00', 'latin1');
    assert.throws(() => readWav(truncatedFmt), isCompError('usage.bad-argument'));
    const truncatedExt = Buffer.alloc(32);
    truncatedExt.write('RIFF', 0, 'latin1');
    truncatedExt.writeUInt32LE(24, 4);
    truncatedExt.write('WAVEfmt ', 8, 'latin1');
    truncatedExt.writeUInt32LE(40, 16);
    truncatedExt.writeUInt16LE(0xfffe, 20);
    assert.throws(() => readWav(truncatedExt), isCompError('usage.bad-argument'));
  });

  test('确定性约束：beiming/comp/（除 lut/ 外）生产源码不含墙钟读取或无种子随机', () => {
    const forbidden = /\b(?:Date\.now|performance\.now|new\s+Date|Math\.random)\b/;
    const files = readdirSync(HERE).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
    const hits = [];
    for (const file of files) {
      const src = readFileSync(join(HERE, file), 'utf8');
      const m = forbidden.exec(src);
      if (m) hits.push(`${file}: ${m[0]}`);
    }
    assert.deepEqual(hits, []);
  });
});
