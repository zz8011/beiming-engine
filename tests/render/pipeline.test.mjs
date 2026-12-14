// 渲染器 v2 · 成功路径（R2 运行记录与档位、R3 编码链）：真的启动无头 Chrome 与 FFmpeg，在临时目录或临时“迷你仓库”里出片，不碰本仓库。
//   - 帧准确：测试片把帧号画成左上角的二进制色块，解码后逐帧读回——不丢帧、不重复、末帧在；--frames 只出区间；--workers 不改成片
//   - 色彩：色卡按有限范围 BT.709 编码并写明三项标记，按标记解码后每个色块与原 sRGB 值相差不超过 2 级
//   - 运行记录（附录 C8）：设备、图形后端、软件渲染与否、输出规格、逐帧哈希；status 只写 running（stage=rendered），QA 之后才是 passed
//   - 运行目录（附录 C4）：不写 --out 时出到 films/<名>/out/<运行号>/master.mp4，更新 out/latest 指针；AIGC 隐式标识写进成片
//   - still --frame N 与 video 第 N 帧是同一张图（截图哈希相同）；--texts 读回文字报告并核对形状
//   - 封装（lib/mux.mjs）：帧率 / 帧数不符退出码 4、画面能拷贝就拷贝、响度 −14±0.5 LUFS、真峰值 ≤ −1.0 dBTP、无声片
// 没装 FFmpeg 或浏览器时整组跳过。
//   node --test tests/render/pipeline.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { run, skip, tmp, segs, FIX, posix, probe, frames, framemd5, miniRepo } from './helpers.mjs';
import { parseImplicitLabel } from '../../core/foundation/aigc.mjs';
import { concatChunks } from '../../engine/render/lib/chunks.mjs';
import { rgbToBt709Yuv420, bt709Yuv420ToRgb } from '../../engine/render/lib/yuv.mjs';
import { defaultStateFile, ensureDaemon, requestDaemon, CAPTURE_PROTOCOL } from '../../engine/render/daemon.mjs';

const PAGE = `${FIX}/page`;
const json = r => { try { return JSON.parse(r.stdout); } catch { throw new Error(`stdout 不是一个 JSON 对象：\n${r.stdout}\n${r.log}`); } };
const sha = f => createHash('sha256').update(readFileSync(f)).digest('hex');

/** 解码成 8 位灰度，读左上角 8 个 8×8 色块（白 = 1）得到每帧画的帧号 */
function frameNumbers(file, w = 64, h = 64) {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 28 });
  const n = buf.length / (w * h), out = [];
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) if (buf[i * w * h + 4 * w + b * 8 + 4] > 128) v |= 1 << b;
    out.push(v);
  }
  return out;
}

test('video.mjs：帧准确、色彩标记、运行记录（附录 C8）、--frames 只出区间、--workers 不改成片', { skip, timeout: 240000 }, async t => {
  const dir = tmp();
  try {
    const out = join(dir, 'v.mp4');
    const r = await run('engine/render/video.mjs', [PAGE, '--size', '64x64', '--workers', '3', '--out', out, '--json', '--progress', 'none']);
    assert.equal(r.code, 0, r.log);
    const env = json(r);
    assert.equal(env.ok, true);
    assert.equal(env.outputs[0].kind, 'video');
    assert.equal(env.outputs[0].sha256, sha(out));
    assert.equal(env.data.frames, 24);
    await t.test('帧号逐帧读回：0…23，不丢不重，末帧在', () => {
      assert.deepEqual(frameNumbers(out), Array.from({ length: 24 }, (_, i) => i));
    });
    await t.test('yuv420p、有限范围、BT.709 三项标记', () => {
      const info = probe(out, 'stream=pix_fmt,color_range,color_space,color_primaries,color_transfer,codec_name');
      for (const want of ['codec_name=h264', 'pix_fmt=yuv420p', 'color_range=tv', 'color_space=bt709', 'color_primaries=bt709', 'color_transfer=bt709']) assert.ok(info.includes(want), info);
    });
    await t.test('运行记录：实测设备与后端、输出规格、逐帧哈希；渲染器不写 passed', () => {
      const rec = JSON.parse(readFileSync(`${out}.run.json`, 'utf8'));
      assert.equal(rec.schemaVersion, 1);
      assert.equal(rec.status, 'running');
      assert.equal(rec.stage, 'rendered');
      assert.equal(typeof rec.actualDevice, 'string');
      assert.ok(rec.actualDevice.length > 0);
      assert.match(rec.actualGraphicsBackend, /^ANGLE /);
      assert.equal(typeof rec.softwareFallback, 'boolean');
      assert.match(rec.actualEncoder, /libx264/);
      assert.deepEqual([rec.output.frames, rec.output.width, rec.output.height, rec.output.fps], [24, 64, 64, 24]);
      assert.equal(rec.output.sha256, sha(out));
      assert.equal(rec.output.pixFmt, 'yuv420p');
      assert.deepEqual(rec.output.color, { range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' });
      assert.equal(rec.frameHashes.values.length, 24);
      assert.ok(rec.frameHashes.values.every(h => /^[0-9a-f]{16}$/.test(h)));
      assert.equal(rec.technicalAcceptance.status, 'not-run');
      assert.equal(rec.creativeAcceptance.status, 'not-reviewed');
      for (const k of ['node', 'playwright', 'browser', 'ffmpeg']) assert.ok(rec.tools[k], `tools.${k}`);
      assert.ok(Array.isArray(rec.argv));
      assert.ok(rec.timing.totalSeconds > 0);
      // 显卡秒（口径见 engine/render/lib/usage.mjs）：24 帧都是这一轮渲的
      assert.equal(rec.usage.renderedFrames, 24);
      assert.ok(rec.usage.gpuSeconds > 0, JSON.stringify(rec.usage));
    });
    await t.test('--frames 5:13 只出 8 帧，内容就是第 5–12 帧', async () => {
      const o = join(dir, 'part.mp4');
      const p = await run('engine/render/video.mjs', [PAGE, '--size', '64x64', '--frames', '5:13', '--out', o, '--progress', 'none']);
      assert.equal(p.code, 0, p.log);
      assert.deepEqual(frameNumbers(o), [5, 6, 7, 8, 9, 10, 11, 12]);
      assert.equal(JSON.parse(readFileSync(`${o}.run.json`, 'utf8')).output.frames, 8);
    });
    await t.test('--workers 1 与 3 的成片逐帧相同（块的边界与路数无关）', async () => {
      const o = join(dir, 'w1.mp4');
      const p = await run('engine/render/video.mjs', [PAGE, '--size', '64x64', '--workers', '1', '--out', o, '--progress', 'none']);
      assert.equal(p.code, 0, p.log);
      assert.deepEqual(framemd5(o), framemd5(out));
    });
    await t.test('still --frame N 与 video 第 N 帧是同一张图（无损截图哈希相同）', async () => {
      const s = await run('engine/render/still.mjs', [PAGE, '--frame', '0,7,23', '--size', '64x64', '--out', join(dir, 'st'), '--json']);
      assert.equal(s.code, 0, s.log);
      const values = JSON.parse(readFileSync(`${out}.run.json`, 'utf8')).frameHashes.values;
      for (const n of [0, 7, 23]) assert.equal(sha(join(dir, 'st', `f${String(n).padStart(6, '0')}.png`)).slice(0, 16), values[n], `第 ${n} 帧`);
    });
    assert.deepEqual(segs(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('色卡：有限范围 BT.709 全链路，按标记解码后每个色块与原值相差不超过 2 级', { skip, timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'c.mp4');
    const r = await run('engine/render/video.mjs', [`${FIX}/colorchart`, '--size', '128x64', '--out', out, '--progress', 'none']);
    assert.equal(r.code, 0, r.log);
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-vf',
      'scale=in_range=limited:in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
    const patches = [[16, 16, 16], [128, 128, 128], [235, 235, 235], [255, 255, 255], [224, 172, 140], [96, 160, 220], [40, 92, 64], [200, 60, 40]];
    let worst = 0;
    patches.forEach((want, i) => {
      for (let y = 6; y < 26; y++) for (let x = 6; x < 26; x++) {
        const px = (Math.floor(i / 4) * 32 + y) * 128 + (i % 4) * 32 + x;
        for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(rgb[px * 3 + c] - want[c]));
      }
    });
    assert.ok(worst <= 2, `色块最大误差 ${worst} 级`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('运行目录（附录 C4）：不写 --out 时出到 films/<名>/out/<运行号>/master.mp4，更新 latest 指针；film.json 声明 AIGC 时成片带隐式标识', { skip, timeout: 180000 }, async () => {
  const m = miniRepo('page', 'demo');
  try {
    const git = (...a) => execFileSync('git', ['-C', m.repo, ...a], { encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    writeFileSync(join(m.film, 'film.json'), JSON.stringify({ schemaVersion: 2, id: 'demo', title: '测试', route: 'c', backend: 'canvas',
      output: { width: 64, height: 64, fps: 24, frameCount: 24 }, aigc: { contains: true, kinds: ['visual'], tools: ['测试工具'] } }));
    const r = await run(m.script('video.mjs'), [m.film, '--json', '--progress', 'none'], { cwd: m.repo });
    assert.equal(r.code, 0, r.log);
    const env = json(r);
    const id = env.data.runId;
    assert.match(id, /^\d{8}-\d{6}-[0-9a-f]{7}(-dirty)?$/);
    assert.equal(env.data.runDir, `films/demo/out/${id}`);
    assert.equal(readFileSync(join(m.film, 'out', 'latest'), 'utf8'), `${id}\n`);
    const master = join(m.film, 'out', id, 'master.mp4');
    assert.equal(frames(master), 24);
    assert.equal(env.runJson, `films/demo/out/${id}/run.json`);
    const rec = JSON.parse(readFileSync(join(m.film, 'out', id, 'run.json'), 'utf8'));
    assert.deepEqual([rec.projectId, rec.route, rec.backend, rec.runId], ['demo', 'c', 'canvas', id]);
    assert.equal(rec.output.path, `films/demo/out/${id}/master.mp4`);
    const comment = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'json', master], { encoding: 'utf8' })).format.tags.comment;
    const label = parseImplicitLabel(comment);
    assert.equal(label.ok, true, label.problems.join('；'));
    assert.equal(label.fields.ProduceID, `demo@${id}`);
    assert.match(label.statement, /含 AI 生成画面（生成工具：测试工具）/);
    assert.equal(rec.aigc.comment, comment);
    assert.deepEqual(readdirSync(join(m.film, 'out', id)).sort(), ['master.mp4', 'run.json']);
  } finally { m.cleanup(); }
});

test('still.mjs --texts：读回 window.TEXTS 并核对页面约定 v1 的形状（box、alpha、font）', { skip, timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    const good = await run('engine/render/still.mjs', [PAGE, '--frame', '3', '--size', '64x64', '--texts', '--query', 'texts=good', '--out', join(dir, 'g'), '--json']);
    assert.equal(good.code, 0, good.log);
    assert.deepEqual(json(good).data.texts, [{ name: 'f000003.png', entries: 1, problems: [] }]);
    const rec = JSON.parse(readFileSync(join(dir, 'g', 'still.run.json'), 'utf8'));
    assert.deepEqual(rec.texts[0].entries, [{ text: '第3帧', box: [0, 8, 64, 16], alpha: 1, font: '12px sans-serif' }]);
    const legacy = await run('engine/render/still.mjs', [PAGE, '--frame', '3', '--size', '64x64', '--texts', '--query', 'texts=legacy', '--out', join(dir, 'l'), '--json']);
    assert.equal(legacy.code, 0, legacy.log);
    const e = json(legacy);
    assert.ok(e.warnings.some(w => w.code === 'texts-shape' && /旧写法/.test(w.message)), JSON.stringify(e.warnings));
    assert.ok(e.data.texts[0].problems.some(p => /缺 alpha/.test(p)) && e.data.texts[0].problems.some(p => /缺 font/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--plan：试渲几帧给出耗时与磁盘估算，不写任何输出', { skip, timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    const r = await run('engine/render/video.mjs', [PAGE, '--size', '64x64', '--plan', '--out', join(dir, 'x', 'v.mp4'), '--json']);
    assert.equal(r.code, 0, r.log);
    const p = json(r).data.plan;
    assert.equal(p.frames, 24);
    assert.ok(p.estSeconds > 0 && p.renderCaptureMs >= 0 && p.bytesPerFrame > 0, JSON.stringify(p));
    assert.deepEqual(readdirSync(join(dir, 'x')), [], '--plan 不留文件');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('封装 lib/mux.mjs：帧率 / 帧数不符退出码 4；画面拷贝不重编码；响度 −14±0.5、真峰值 ≤ −1.0；无声片；AIGC 标识', { skip, timeout: 180000 }, async t => {
  const dir = tmp();
  const ff = (...a) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
  const mux = (...a) => run('engine/render/lib/mux.mjs', [...a, '--json']);
  const loud = file => {
    const m = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const get = k => Number([...m.matchAll(new RegExp(`^\\s+${k}:\\s+(-?[\\d.]+)`, 'gm'))].at(-1)?.[1]);
    return { I: get('I'), TP: get('Peak') };
  };
  const vmd5 = f => execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim();
  try {
    // 完整标记要靠 setparams：FFmpeg 8 只给输出参数时，原色与传递特性仍是 unknown（与 video.mjs 的做法相同）
    const tags = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
    const vf = 'format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';
    ff('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24', '-frames:v', '48', '-vf', vf, '-c:v', 'libx264', '-crf', '20', ...tags, join(dir, 'v24.mp4'));
    ff('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=25', '-frames:v', '50', '-vf', vf, '-c:v', 'libx264', '-crf', '20', ...tags, join(dir, 'v25.mp4'));
    ff('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24', '-frames:v', '48', '-vf', 'format=yuv420p', '-c:v', 'libx264', '-crf', '20', join(dir, 'untagged.mp4'));
    ff('-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t)*(0.6+0.4*sin(2*PI*0.7*t)):s=48000:d=2:c=stereo', join(dir, 'a.wav'));
    ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2', join(dir, 'silent.wav'));
    await t.test('25 fps 的画面按 24 封装：退出码 4，不留半成品', async () => {
      const r = await mux(join(dir, 'v25.mp4'), join(dir, 'a.wav'), join(dir, 'x.mp4'), '24', '0');
      assert.equal(r.code, 4, r.log);
      assert.equal(json(r).error.code, 'contract.input-fps-mismatch');
      assert.equal(existsSync(join(dir, 'x.mp4')), false);
      assert.deepEqual(readdirSync(dir).filter(n => n.includes('.partial')), []);
    });
    await t.test('--frames 与输入不符：退出码 4', async () => {
      const r = await mux(join(dir, 'v24.mp4'), join(dir, 'a.wav'), join(dir, 'x.mp4'), '--frames', '47');
      assert.equal(r.code, 4, r.log);
      assert.equal(json(r).error.code, 'contract.input-frames-mismatch');
    });
    await t.test('静音的混音：退出码 4（无声片要写 -）', async () => {
      const r = await mux(join(dir, 'v24.mp4'), join(dir, 'silent.wav'), join(dir, 'x.mp4'));
      assert.equal(r.code, 4, r.log);
      assert.equal(json(r).error.code, 'contract.audio-silent');
    });
    await t.test('已完整标记的 BT.709 画面：视频轨原样拷贝；响度 −14±0.5、真峰值 ≤ −1.0；AIGC 标识写进 comment', async () => {
      writeFileSync(join(dir, 'film.json'), JSON.stringify({ id: 'muxdemo', aigc: { contains: true, kinds: ['visual', 'music'] } }));
      const r = await mux(join(dir, 'v24.mp4'), join(dir, 'a.wav'), join(dir, 'o.mp4'), '24', '0', '--film', join(dir, 'film.json'), '--produce-id', 'muxdemo@test');
      assert.equal(r.code, 0, r.log);
      const env = json(r);
      assert.equal(env.data.video.copied, true);
      assert.equal(vmd5(join(dir, 'o.mp4')), vmd5(join(dir, 'v24.mp4')), '视频码流应逐字节相同');
      const l = loud(join(dir, 'o.mp4'));
      assert.ok(Math.abs(l.I + 14) <= 0.5, `I=${l.I}`);
      assert.ok(l.TP <= -1.0, `TP=${l.TP}`);
      const label = parseImplicitLabel(env.data.aigc.comment);
      assert.equal(label.ok, true, label.problems.join('；'));
      assert.equal(label.fields.ProduceID, 'muxdemo@test');
      assert.match(label.statement, /含 AI 生成画面；配乐含 AI 生成/);
      assert.equal(frames(join(dir, 'o.mp4')), 48);
    });
    await t.test('没有色彩标记的画面：换算成有限范围 BT.709 并写明三项标记（重编码一次）', async () => {
      const r = await mux(join(dir, 'untagged.mp4'), join(dir, 'a.wav'), join(dir, 'u.mp4'));
      assert.equal(r.code, 0, r.log);
      assert.equal(json(r).data.video.copied, false);
      const info = probe(join(dir, 'u.mp4'), 'stream=nb_read_packets,color_range,color_space,color_primaries,color_transfer');
      for (const want of ['nb_read_packets=48', 'color_range=tv', 'color_space=bt709', 'color_primaries=bt709', 'color_transfer=bt709']) assert.ok(info.includes(want), info);
    });
    await t.test('无声片（音频写 -）：只有画面，帧数不变', async () => {
      const r = await mux(join(dir, 'v24.mp4'), '-', join(dir, 's.mp4'));
      assert.equal(r.code, 0, r.log);
      assert.equal(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', join(dir, 's.mp4')], { encoding: 'utf8' }).trim(), 'video');
    });
    if (posix) {
      await t.test('mux.sh 兼容壳：参数原样转交（--help 退出 0）', () => {
        const r = spawnSync('sh', ['engine/render/mux.sh', '--help'], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /用法：node engine\/render\/lib\/mux\.mjs/);
      });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('帧率自适应的页面：写 window.FPS = window.__RENDER?.fps ?? 24，按 --fps 30 渲出 30 帧、帧号连续', { skip, timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'v30.mp4');
    const r = await run('engine/render/video.mjs', [PAGE, '--size', '64x64', '--fps', '30', '--query', 'fps=auto', '--out', out, '--json', '--progress', 'none']);
    assert.equal(r.code, 0, r.log);
    assert.equal(json(r).data.fps, 30);
    assert.deepEqual(frameNumbers(out), Array.from({ length: 30 }, (_, i) => i));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('拼接：结果先写在目标文件所在的目录再改名（--web、镜头缓存的 --out 在另一个卷上也不会 EXDEV），失败不留半成品', { skip, timeout: 60000 }, async () => {
  const work = tmp(), dest = tmp();
  const real = fs.renameSync;
  try {
    const seg = (name, d) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=64x64:r=24:d=${d}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', join(work, name)]);
    seg('a.mp4', 1); seg('b.mp4', 0.5);
    // 跨目录的改名一律按跨卷处理（EXDEV）：本机两个临时目录在同一个卷上，靠这个替身把问题暴露出来
    fs.renameSync = (from, to) => {
      if (dirname(from) !== dirname(to)) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: 'EXDEV' });
      return real(from, to);
    };
    const out = join(dest, 'web.mp4');
    const p = await concatChunks([join(work, 'a.mp4'), join(work, 'b.mp4')], out, { expectFrames: 36, signal: new AbortController().signal, live: new Set(), workDir: work });
    assert.equal(p.video.frames, 36);
    assert.equal(frames(out), 36);
    assert.deepEqual(readdirSync(dest), ['web.mp4'], '目标目录里只留成片');
    await assert.rejects(concatChunks([join(work, 'a.mp4')], join(dest, 'bad.mp4'), { expectFrames: 99, signal: new AbortController().signal, live: new Set(), workDir: work }),
      e => e.code === 'contract.frame-count');
    assert.deepEqual(readdirSync(dest), ['web.mp4'], '帧数不对时不留半成品');
    assert.deepEqual(readdirSync(work).sort(), ['a.mp4', 'b.mp4'], '块目录里不留拼接清单');
  } finally {
    fs.renameSync = real;
    rmSync(work, { recursive: true, force: true }); rmSync(dest, { recursive: true, force: true });
  }
});

test('Vulkan 显示层残留的回归页：--settle raf2 时奇数帧左上角不残留上一帧的白块', { skip, timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'r.mp4');
    const r = await run('engine/render/video.mjs', [`${FIX}/residue`, '--size', '64x64', '--settle', 'raf2', '--out', out, '--progress', 'none']);
    assert.equal(r.code, 0, r.log);
    const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 24 });
    for (let f = 0; f < 24; f++) {
      const y = buf[f * 64 * 64 + 8 * 64 + 8];
      if (f % 2) assert.ok(y < 200, `第 ${f} 帧左上角是 ${y}（上一帧的白块残留）`);
      else assert.ok(y > 200, `第 ${f} 帧左上角应是白块，读到 ${y}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('yuv.mjs 参考矩阵 + video.mjs --capture yuv420：GPU 直转 BT.709 裸流帧准确且色卡误差 ≤ 2 级', { skip, timeout: 180000 }, async t => {
  // 1) Node 纯函数参考核对：中性灰 128 → Y=126, Cb=128, Cr=128
  const gray = Buffer.alloc(4 * 4 * 4, 128);
  const yuv = rgbToBt709Yuv420(gray, 4, 4);
  assert.equal(yuv[0], 126);
  assert.equal(yuv[16], 128);
  assert.equal(yuv[20], 128);
  const back = bt709Yuv420ToRgb(yuv, 4, 4);
  assert.ok(Math.abs(back[0] - 128) <= 1);

  const dir = tmp();
  try {
    await t.test('--capture yuv420 帧号 0…23 连续、色彩标记完整', async () => {
      const out = join(dir, 'yuv_page.mp4');
      const r = await run('engine/render/video.mjs', [PAGE, '--size', '64x64', '--workers', '2', '--capture', 'yuv420', '--out', out, '--json', '--progress', 'none']);
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(frameNumbers(out), Array.from({ length: 24 }, (_, i) => i));
      const rec = JSON.parse(readFileSync(`${out}.run.json`, 'utf8'));
      assert.equal(rec.render.intermediate, 'yuv420');
      assert.deepEqual(rec.output.color, { range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' });
    });

    await t.test('--capture yuv420 色卡 8 块解码回 sRGB 最大误差 ≤ 2 级', async () => {
      const out = join(dir, 'yuv_chart.mp4');
      const r = await run('engine/render/video.mjs', [`${FIX}/colorchart`, '--size', '128x64', '--capture', 'yuv420', '--out', out, '--progress', 'none']);
      assert.equal(r.code, 0, r.log);
      const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-vf',
        'scale=in_range=limited:in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
      const patches = [[16, 16, 16], [128, 128, 128], [235, 235, 235], [255, 255, 255], [224, 172, 140], [96, 160, 220], [40, 92, 64], [200, 60, 40]];
      let worst = 0;
      patches.forEach((want, i) => {
        for (let y = 6; y < 26; y++) for (let x = 6; x < 26; x++) {
          const px = (Math.floor(i / 4) * 32 + y) * 128 + (i % 4) * 32 + x;
          for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(rgb[px * 3 + c] - want[c]));
        }
      });
      assert.ok(worst <= 2, `GPU YUV420 色块最大误差 ${worst} 级`);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('时间超采样运动模糊（--samples 4 --shutter 0.8）：高速横移亮条产生线性光拖影过渡', { skip, timeout: 180000 }, async () => {
  const m = miniRepo(null, 'mblur');
  try {
    fs.mkdirSync(m.film, { recursive: true });
    writeFileSync(join(m.film, 'index.html'), `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#000}canvas{display:block}</style>
<canvas id="c"></canvas><script>
const c = document.getElementById('c'); c.width = 128; c.height = 64; const g = c.getContext('2d');
window.DUR = 0.25; window.FPS = 24;
window.render = t => {
  g.fillStyle = '#000'; g.fillRect(0, 0, 128, 64);
  g.fillStyle = '#fff'; g.fillRect(Math.round(16 + t * 24 * 36), 8, 14, 48);
};
window.READY = true;
</script>`);
    const sharpOut = join(m.base, 'sharp.mp4');
    const blurOut = join(m.base, 'blur.mp4');
    const r1 = await run(m.script('video.mjs'), [m.film, '--size', '128x64', '--frames', '0:2', '--capture', 'yuv420', '--out', sharpOut, '--progress', 'none'], { cwd: m.repo });
    const r2 = await run(m.script('video.mjs'), [m.film, '--size', '128x64', '--frames', '0:2', '--capture', 'yuv420', '--samples', '4', '--shutter', '0.8', '--out', blurOut, '--progress', 'none'], { cwd: m.repo });
    assert.equal(r1.code, 0, r1.log);
    assert.equal(r2.code, 0, r2.log);
    const midCount = file => {
      const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 20 });
      let mid = 0;
      for (let x = 0; x < 128; x++) { const v = buf[32 * 128 + x]; if (v > 35 && v < 215) mid++; }
      return mid;
    };
    assert.ok(midCount(blurOut) > midCount(sharpOut) + 10, `运动模糊帧的半透过渡宽度 ${midCount(blurOut)} 应明显大于单采样帧 ${midCount(sharpOut)}`);
  } finally { m.cleanup(); }
});

// 按帧号切镜头的夹具页：第 cut 帧起全白，之前全黑。渲染器给了 { frame } / { start } 就整次曝光锁在那一镜，
// 没给就按样本时刻四舍五入到帧（硬切前一帧后半段的样本会落到下一镜）
const cutPage = ({ cut, frames }) => `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#000}canvas{display:block}</style>
<canvas id="c"></canvas><script>
const c = document.getElementById('c'); c.width = 64; c.height = 64; const g = c.getContext('2d');
window.DUR = ${frames} / 24; window.FPS = 24;
window.render = (t, o) => { g.fillStyle = (o?.frame ?? Math.round((o?.start ?? t) * 24)) >= ${cut} ? '#fff' : '#000'; g.fillRect(0, 0, 64, 64); };
window.READY = true;
</script>`;
const grayFrames = file => {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 24 });
  return Array.from({ length: buf.length / (64 * 64) }, (_, f) => { const v = buf[f * 64 * 64 + 32 * 64 + 32]; return v < 40 ? '黑' : v > 215 ? '白' : `灰 ${v}`; });
};

test('时间超采样硬切（--samples 4 --shutter 1）：成片的硬切前一帧只有当前镜头，切点帧只有下一镜头；静帧按帧取与按秒取同一时刻逐字节相同', { skip, timeout: 180000 }, async () => {
  const m = miniRepo(null, 'cut');
  const stateFile = join(m.base, 'daemon-state.json');
  try {
    fs.mkdirSync(m.film, { recursive: true });
    writeFileSync(join(m.film, 'index.html'), cutPage({ cut: 2, frames: 4 }));
    const out = join(m.base, 'cut.mp4'), blur = ['--samples', '4', '--shutter', '1'];
    const r = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--capture', 'yuv420', ...blur, '--out', out, '--progress', 'none'], { cwd: m.repo });
    assert.equal(r.code, 0, r.log);
    assert.deepEqual(grayFrames(out), ['黑', '黑', '白', '白']);

    const p = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--capture', 'yuv420', ...blur, '--plan', '--out', join(m.base, 'plan.mp4'), '--progress', 'none'], { cwd: m.repo });
    assert.equal(p.code, 0, `--plan 的试渲走同一个采集入口：${p.log}`);

    const byFrame = join(m.base, 'by-frame'), bySec = join(m.base, 'by-sec');
    const s1 = await run(m.script('still.mjs'), [m.film, '--frame', '1', '--size', '64x64', '--format', 'png', ...blur, '--out', byFrame], { cwd: m.repo });
    const s2 = await run(m.script('still.mjs'), [m.film, String(1 / 24), '--size', '64x64', '--format', 'png', ...blur, '--out', bySec], { cwd: m.repo });
    assert.equal(s1.code, 0, s1.log);
    assert.equal(s2.code, 0, s2.log);
    const png = dir => readFileSync(join(dir, readdirSync(dir).find(n => n.endsWith('.png'))));
    assert.ok(png(byFrame).equals(png(bySec)), '按秒取 1/24 秒与按帧取第 1 帧是同一张图');
    const px = execFileSync('ffmpeg', ['-v', 'error', '-i', join(bySec, readdirSync(bySec).find(n => n.endsWith('.png'))), '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 20 });
    assert.ok(px[32 * 64 + 32] < 40, `硬切前一帧的静帧只有当前镜头（中心亮度 ${px[32 * 64 + 32]}）`);

    // 经常驻进程取同一帧：选镜依据随请求带过去，图与直接取的相同
    const hot = join(m.base, 'by-daemon');
    const s3 = await run(m.script('still.mjs'), [m.film, '--frame', '1', '--size', '64x64', '--format', 'png', ...blur, '--daemon', '--daemon-state', stateFile, '--out', hot], { cwd: m.repo });
    assert.equal(s3.code, 0, s3.log);
    assert.ok(png(hot).equals(png(byFrame)), '经常驻进程取的第 1 帧与直接取的是同一张图');
  } finally {
    spawnSync(process.execPath, [m.script('daemon.mjs'), 'stop', '--state-file', stateFile], { cwd: m.repo });
    m.cleanup();
  }
});

test('--fps 30 --any-fps（页面固定 24 fps）加时间超采样：切点前一个输出帧（第 89 帧）只有前一镜，第 90 帧起是下一镜；远离切点的第 72 帧不受输出帧号影响；按帧取的静帧也一样', { skip, timeout: 180000 }, async () => {
  const m = miniRepo(null, 'anyfps');
  try {
    fs.mkdirSync(m.film, { recursive: true });
    writeFileSync(join(m.film, 'index.html'), cutPage({ cut: 72, frames: 96 }));   // 页面第 72 帧 = 3 秒切镜 = 输出第 90 帧；输出第 72 帧在 2.4 秒
    const odd = ['--fps', '30', '--any-fps', '--samples', '4', '--shutter', '1'];
    const video = async (range, name) => {
      const out = join(m.base, name);
      const r = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--capture', 'yuv420', '--frames', range, ...odd, '--out', out, '--progress', 'none'], { cwd: m.repo });
      assert.equal(r.code, 0, r.log);
      return grayFrames(out);
    };
    assert.deepEqual(await video('88:91', 'cut.mp4'), ['黑', '黑', '白'], '第 89 帧后两个样本的时刻已四舍五入到下一镜，整帧仍锁在曝光起点的镜头');
    assert.deepEqual(await video('71:74', 'far.mp4'), ['黑', '黑', '黑']);
    for (const [frame, want] of [[72, '黑'], [89, '黑'], [90, '白']]) {
      const dir = join(m.base, `still-${frame}`);
      const s = await run(m.script('still.mjs'), [m.film, '--frame', String(frame), '--size', '64x64', '--format', 'png', ...odd, '--out', dir], { cwd: m.repo });
      assert.equal(s.code, 0, s.log);
      const px = execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, readdirSync(dir).find(n => n.endsWith('.png'))), '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 20 });
      const v = px[32 * 64 + 32];
      assert.equal(v < 40 ? '黑' : v > 215 ? '白' : `灰 ${v}`, want, `输出第 ${frame} 帧的静帧`);
    }
  } finally { m.cleanup(); }
});

test('常驻进程的采集协议版本：旧版进程（状态里没有版本号）不复用也不被停掉，新客户端另起自己的；版本相同才复用', { skip, timeout: 120000 }, async () => {
  assert.ok(defaultStateFile().endsWith(`-p${CAPTURE_PROTOCOL}.json`), '默认状态文件按协议版本分开');
  const dir = tmp('beiming-daemon-proto-');
  // 新旧共用同一个显式状态文件：最坏情况下也不能去停旧进程
  const stateFile = join(dir, 'state.json'), stopped = join(dir, 'stopped');
  // 旧版常驻进程的替身：/status 不报协议版本，收到 /stop 记一笔后退出
  writeFileSync(join(dir, 'old.cjs'), `const http = require('http'), fs = require('fs');
const s = http.createServer((q, r) => {
  if (q.url === '/stop') { fs.writeFileSync(${JSON.stringify(stopped)}, '1'); r.end('{"ok":true}'); setTimeout(() => process.exit(0), 10); return; }
  r.end(JSON.stringify({ ok: true, pid: process.pid, renders: 0 }));
});
s.listen(0, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ pid: process.pid, port: s.address().port, token: 'old' })));
setTimeout(() => process.exit(0), 100000);`);
  const old = spawnSync(process.execPath, ['-e', `const c = require('child_process').spawn(process.execPath, [${JSON.stringify(join(dir, 'old.cjs'))}], { detached: true, stdio: 'ignore' }); c.unref();`]);
  assert.equal(old.status, 0);
  let fresh = null, oldPid = null;
  try {
    for (let i = 0; i < 100 && !existsSync(stateFile); i++) await new Promise(r => setTimeout(r, 50));
    oldPid = JSON.parse(readFileSync(stateFile, 'utf8')).pid;
    fresh = await ensureDaemon({ stateFile, gpu: 'software-ok', idleTimeout: 60 });
    assert.equal(fresh.started, true, '旧进程不复用');
    assert.notEqual(fresh.pid, oldPid);
    assert.equal(fresh.status.protocol, CAPTURE_PROTOCOL);
    const st = await requestDaemon(fresh, '/status');
    assert.deepEqual([st.pid, st.protocol], [fresh.pid, CAPTURE_PROTOCOL], '新客户端拿到的是自己的新进程');
    assert.ok(!existsSync(stopped), '旧进程没收到 /stop');
    assert.doesNotThrow(() => process.kill(oldPid, 0), '旧进程仍然活着');
    const again = await ensureDaemon({ stateFile, gpu: 'software-ok', idleTimeout: 60 });
    assert.deepEqual([again.started, again.pid], [false, fresh.pid], '版本相同的常驻进程照常复用');
  } finally {
    if (fresh) await requestDaemon(fresh, '/stop', {}, { timeoutMs: 5000 }).catch(() => {});
    try { process.kill(oldPid ?? JSON.parse(readFileSync(stateFile, 'utf8')).pid, 'SIGTERM'); } catch { /* 进程已退出 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon.mjs + still.mjs --daemon：常驻热浏览器复用、源文件改动自动热重载与干净停机', { skip, timeout: 180000 }, async () => {
  const m = miniRepo(null, 'hot');
  const stateFile = join(m.base, 'daemon-state.json');
  try {
    fs.mkdirSync(m.film, { recursive: true });
    const writeColor = hex => writeFileSync(join(m.film, 'index.html'), `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#000}canvas{display:block}</style>
<canvas id="c"></canvas><script>
const c = document.getElementById('c'); c.width = 64; c.height = 64; const g = c.getContext('2d');
window.DUR = 1; window.FPS = 24;
window.render = () => { g.fillStyle = '${hex}'; g.fillRect(0, 0, 64, 64); };
window.READY = true;
</script>`);
    writeColor('#d02020');
    const boot = spawnSync(process.execPath, [m.script('daemon.mjs'), 'start', m.film, '--state-file', stateFile, '--gpu', 'software-ok', '--json'], { cwd: m.repo, encoding: 'utf8' });
    assert.equal(boot.status, 0, boot.stdout + boot.stderr);
    assert.equal(JSON.parse(boot.stdout).data.started, true);

    const out1 = join(m.base, 's1');
    const r1 = await run(m.script('still.mjs'), [m.film, '--frame', '0', '--size', '64x64', '--daemon', '--daemon-state', stateFile, '--out', out1, '--json'], { cwd: m.repo });
    assert.equal(r1.code, 0, r1.log);
    assert.deepEqual(r1.leftovers, []);

    const st = await run(m.script('daemon.mjs'), ['status', '--state-file', stateFile, '--json'], { cwd: m.repo });
    assert.equal(st.code, 0, st.log);
    assert.equal(json(st).data.running, true);

    // 改动页面颜色并确保 mtime 推进，验证热守护自动监测依赖变动并重载
    await new Promise(r => setTimeout(r, 25));
    writeColor('#2060e0');
    const out2 = join(m.base, 's2');
    const r2 = await run(m.script('still.mjs'), [m.film, '--frame', '0', '--size', '64x64', '--daemon', '--daemon-state', stateFile, '--out', out2, '--json'], { cwd: m.repo });
    assert.equal(r2.code, 0, r2.log);
    assert.notEqual(sha(join(out1, 'f000000.png')), sha(join(out2, 'f000000.png')), '页面源码修改后热守护应自动重载出新颜色');
  } finally {
    const stopRes = await run(m.script('daemon.mjs'), ['stop', '--state-file', stateFile, '--json'], { cwd: m.repo });
    assert.equal(stopRes.code, 0, stopRes.log);
    m.cleanup();
  }
});
