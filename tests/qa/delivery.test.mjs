// qa delivery：现场生成的合成样本各自以指定检查项不通过（加固计划 P07 验收第 2 条），合格样本通过。
// 跑法：node --test "tests/qa/*.test.mjs"（Node ≥ 22 支持引号里的通配；Windows PowerShell 同样写法）
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, haveFfmpeg, tmp, cleanup, clip, ffmpeg, qa, check, writeJson, TEST_PROFILES } from './helpers.mjs';
import { ffmpegMetadataArgs, formatAigcTagJson, writeAigcTag } from '../../core/foundation/aigc.mjs';

const skip = haveFfmpeg ? false : '没有 FFmpeg ≥ 7（D09），跳过';
after(cleanup);

let dir, good, film;
const fails = env => (env?.result?.checks || []).filter(c => c.status === 'fail').map(c => c.id);

before(() => {
  if (skip) return;
  dir = tmp();
  good = clip(path.join(dir, 'good.mp4'));
  film = writeJson(path.join(dir, 'film.json'), {
    schemaVersion: 2, id: 'qa-delivery', title: '交付夹具', route: 'a',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
    shots: [{ id: 'S1', in: 0, out: 96 }], aigc: { contains: false },
  });
});

test('合格样本：全部硬门通过，exit 0，信封字段齐全', { skip }, () => {
  const r = qa(['delivery', good, '--film', film]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(Object.keys(r.env).slice(0, 8), ['schemaVersion', 'ok', 'exitCode', 'command', 'error', 'outputs', 'runJson', 'warnings']);
  assert.equal(r.env.schemaVersion, 1);
  assert.equal(r.env.ok, true);
  assert.equal(r.env.exitCode, 0);
  assert.deepEqual(fails(r.env), []);
  assert.equal(check(r.env, 'delivery.frame-count').value, 96);
  assert.equal(check(r.env, 'delivery.color').status, 'pass');
  const loud = check(r.env, 'delivery.loudness').evidence.integrated;
  assert.ok(Math.abs(loud + 14) <= 1, `合格样本应约 −14 LUFS，实测 ${loud}`);
  assert.match(r.stderr, /delivery/, '供人看的日志走 stderr');
});

test('25 fps 样本：frame-rate 不通过（帧数也对不上作品描述）', { skip }, () => {
  const f = clip(path.join(dir, 'fps25.mp4'), { rate: 25 });
  const r = qa(['delivery', f, '--film', film]);
  assert.equal(r.code, 4);
  assert.ok(fails(r.env).includes('delivery.frame-rate'), fails(r.env).join());
  assert.ok(fails(r.env).includes('delivery.frame-count'));
});

test('缺音轨：audio-stream 与响度不通过', { skip }, () => {
  const f = clip(path.join(dir, 'noaudio.mp4'), { audio: 'none' });
  const r = qa(['delivery', f, '--film', film]);
  assert.equal(r.code, 4);
  assert.ok(fails(r.env).includes('delivery.audio-stream'), fails(r.env).join());
  assert.ok(fails(r.env).includes('delivery.loudness'));
});

test('作品声明无声（audio.mode = none）时缺音轨不算错', { skip }, () => {
  const f = clip(path.join(dir, 'silent.mp4'), { audio: 'none' });
  const fm = writeJson(path.join(dir, 'film-silent.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), audio: { mode: 'none' } });
  const r = qa(['delivery', f, '--film', fm]);
  assert.equal(r.code, 0, fails(r.env).join());
});

test('音轨是静音：作品声明无声的通过（出片时放的就是静音音轨），没声明的不通过并说怎么声明', { skip }, () => {
  const f = clip(path.join(dir, 'silent-track.mp4'), { audio: 'anullsrc=r=48000:cl=stereo:d=4' });
  const fm = writeJson(path.join(dir, 'film-silent-track.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), audio: { mode: 'none' } });
  const ok = qa(['delivery', f, '--film', fm]);
  assert.equal(ok.code, 0, ok.stdout);
  const ev = writeJson(path.join(dir, 'events-silent.json'), [{ id: 'bell', frame: 24, audio: 'bell' }]);   // 事件里还留着声音名
  const all = qa(['report', f, '--film', fm, '--events', ev, '--skip', 'visual,texts,plates,projection', '--no-sheet', '--out', path.join(dir, 'silent-report')]);
  assert.equal(all.code, 0, all.stdout);
  assert.equal(check(all.env, 'sync.events'), null, '无声片不查声画');
  const bad = qa(['delivery', f, '--film', film]);
  assert.equal(bad.code, 4);
  assert.match(check(bad.env, 'delivery.loudness').findings[0].hint, /audio\.mode = "none"/);
});

test('截短的文件：完整解码或帧数不通过，exit 4', { skip }, () => {
  const buf = fs.readFileSync(good);
  const f = path.join(dir, 'truncated.mp4');
  fs.writeFileSync(f, buf.subarray(0, Math.floor(buf.length * 0.6)));
  const r = qa(['delivery', f, '--film', film]);
  assert.equal(r.code, 4, r.stderr);
  const bad = fails(r.env);
  assert.ok(bad.includes('delivery.decode') || bad.includes('delivery.frame-count') || bad.includes('delivery.container'), bad.join());
});

test('全范围 yuvj420p + BT.601：像素格式与色彩标注不通过', { skip }, () => {
  const f = clip(path.join(dir, 'fullrange.mp4'), { pixFmt: 'yuvj420p', encColor: false });
  const r = qa(['delivery', f, '--film', film]);
  assert.equal(r.code, 4);
  assert.ok(fails(r.env).includes('delivery.pix-fmt'), fails(r.env).join());
  assert.ok(fails(r.env).includes('delivery.color'));
});

test('只改标签不改像素：全范围像素硬标成有限范围，range-pixels 报注意', { skip }, () => {
  // 全范围编码（黑 0、白 255）后用码流过滤器只改 VUI 标签成 tv / BT.709：标签合格，像素超出 16–235
  const full = clip(path.join(dir, 'full-src.mp4'), { src: 'smptehdbars=s={S}:r={R}:d={D}', pixFmt: 'yuvj420p', encColor: false });
  const f = path.join(dir, 'fake-tv.mp4');
  ffmpeg(['-i', full, '-c', 'copy', '-bsf:v', 'h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1', f]);
  const r = qa(['delivery', f, '--film', film]);
  assert.equal(check(r.env, 'delivery.color').status, 'pass', '标签本身是合格的');
  const c = check(r.env, 'delivery.range-pixels');
  assert.equal(c.status, 'warn', c.value);
  assert.equal(check(qa(['delivery', good, '--film', film]).env, 'delivery.range-pixels').status, 'pass');
});

test('响度过高：loudness 与 true-peak 不通过', { skip }, () => {
  const f = clip(path.join(dir, 'loud.mp4'), { gainDb: 22 });   // 原生 aac 编码器会把 1.0 以上的样本压住，+22 dB 才稳定越过 −1 dBTP
  const r = qa(['delivery', f, '--film', film]);
  assert.equal(r.code, 4);
  assert.ok(fails(r.env).includes('delivery.loudness'), fails(r.env).join());
  assert.ok(fails(r.env).includes('delivery.true-peak'));
});

test('作品含 AI 生成画面而 comment 没写标识：aigc-label 不通过；写了就通过', { skip }, () => {
  const fm = writeJson(path.join(dir, 'film-aigc.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), aigc: { contains: true, note: '测试' } });
  const r1 = qa(['delivery', good, '--film', fm]);
  assert.equal(r1.code, 4);
  assert.ok(fails(r1.env).includes('delivery.aigc-label'));
  const tagged = clip(path.join(dir, 'aigc.mp4'), {
    extra: ffmpegMetadataArgs({ producer: '北冥引擎 Beiming Engine', produceId: 'qa-delivery@20261110-160000-abc1234', kinds: ['visual'] }),
  });
  const r2 = qa(['delivery', tagged, '--film', fm]);
  assert.equal(r2.code, 0, fails(r2.env).join());
  assert.equal(check(r2.env, 'delivery.aigc-label').status, 'pass');
  const comp = spawnSync(process.execPath, [path.join(ROOT, 'tools/compliance/aigc.mjs'), 'check', tagged], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(comp.status, 0, comp.stdout + comp.stderr);
});

test('画幅与档位不符：size 不通过；--profile 换档后通过', { skip }, () => {
  // 放进单独的子目录：成片旁边（或上层）有 film.json 时 QA 会自动认作这部片的作品描述
  fs.mkdirSync(path.join(dir, 'small'));
  const f = clip(path.join(dir, 'small', 'small.mp4'), { size: '640x360' });
  const r = qa(['delivery', f]);
  assert.equal(r.code, 4);
  assert.ok(fails(r.env).includes('delivery.size'));
  const r2 = qa(['delivery', f, '--profile', 't-360p24', '--profiles-file', TEST_PROFILES]);
  assert.equal(check(r2.env, 'delivery.size').status, 'pass');
  assert.ok(r2.env.warnings.some(w => /内置值|QA 内置/.test(w)), '测试档位缺的字段用内置值兜底，要报 warn');
});

function remuxComment(name, extra) {
  const f = path.join(dir, name);
  ffmpeg(['-i', good, '-c', 'copy', '-movflags', '+faststart', ...extra, f]);
  return f;
}

function compAigcCheck(file) {
  return spawnSync(process.execPath, [path.join(ROOT, 'tools/compliance/aigc.mjs'), 'check', file], { cwd: ROOT, encoding: 'utf8' });
}

test('作品含 AI 生成内容时，仅写宽松文案被拦截，与 compliance/aigc 一致', { skip }, () => {
  const fm = writeJson(path.join(dir, 'film-aigc-loose.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), aigc: { contains: true, note: '测试' } });
  const cases = [
    ['aigc-loose-zh.mp4', '含 AI 生成画面（AIGC）'],
    ['aigc-loose-en.mp4', 'AI generated'],
    ['aigc-loose-cn.mp4', '人工智能生成'],
  ];
  for (const [name, comment] of cases) {
    const f = remuxComment(name, ['-metadata', `comment=${comment}`]);
    const comp = compAigcCheck(f);
    assert.equal(comp.status, 4, `${name} 应被 compliance/aigc 拦截`);
    const r = qa(['delivery', f, '--film', fm]);
    assert.equal(r.code, 4, `${name}（${comment}）应被 QA 拦截`);
    assert.ok(fails(r.env).includes('delivery.aigc-label'), `${name} 应命中 delivery.aigc-label`);
  }
});

test('作品含 AI 生成内容时，残缺或不合规的 AIGC{…} 隐式标识被拦截，与 compliance/aigc 一致', { skip }, () => {
  const fm = writeJson(path.join(dir, 'film-aigc-bad.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), aigc: { contains: true, note: '测试' } });
  const cases = [
    ['aigc-unclosed.mp4', 'AIGC{"Label":"1"'],
    ['aigc-bad-label.mp4', 'AIGC{"Label":"9","ContentProducer":"北冥引擎 Beiming Engine","ProduceID":"qa-delivery@r1"} 含 AI 生成画面'],
    ['aigc-proto-label.mp4', 'AIGC{"Label":"constructor","ContentProducer":"北冥引擎 Beiming Engine","ProduceID":"qa-delivery@r1"} 含 AI 生成画面'],
    ['aigc-no-producer.mp4', 'AIGC{"Label":"1","ContentProducer":"","ProduceID":"qa-delivery@r1"} 含 AI 生成画面'],
    ['aigc-no-produce-id.mp4', 'AIGC{"Label":"1","ContentProducer":"北冥引擎 Beiming Engine","ProduceID":""} 含 AI 生成画面'],
    ['aigc-no-statement.mp4', 'AIGC{"Label":"1","ContentProducer":"北冥引擎 Beiming Engine","ProduceID":"qa-delivery@r1"}'],
  ];
  for (const [name, comment] of cases) {
    const f = remuxComment(name, ['-metadata', `comment=${comment}`]);
    const comp = compAigcCheck(f);
    assert.equal(comp.status, 4, `${name} 应被 compliance/aigc 拦截`);
    const r = qa(['delivery', f, '--film', fm]);
    assert.equal(r.code, 4, `${name} 应被 QA 拦截`);
    assert.ok(fails(r.env).includes('delivery.aigc-label'), `${name} 应命中 delivery.aigc-label`);
  }
});

test('原本判不过的无效/空白 comment 仍被拦截，合法多类别隐式标识与未声明 aigc 行为不变', { skip }, () => {
  const fm = writeJson(path.join(dir, 'film-aigc-compat.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), aigc: { contains: true, note: '测试' } });
  for (const [name, comment] of [['aigc-unrelated.mp4', 'encoded by test'], ['aigc-blank.mp4', '   ']]) {
    const f = remuxComment(name, ['-metadata', `comment=${comment}`]);
    assert.equal(compAigcCheck(f).status, 4, `${name} 应被 compliance/aigc 拦截`);
    const r = qa(['delivery', f, '--film', fm]);
    assert.equal(r.code, 4, `${name} 应继续被 QA 拦截`);
    assert.ok(fails(r.env).includes('delivery.aigc-label'), `${name} 应命中 delivery.aigc-label`);
  }
  const multi = remuxComment('aigc-multi.mp4', ffmpegMetadataArgs({
    producer: '北冥引擎 Beiming Engine',
    produceId: 'qa-delivery@20261110-160000-abc1234',
    kinds: ['voice', 'music'],
    tools: ['测试工具'],
  }));
  assert.equal(compAigcCheck(multi).status, 0);
  const rMulti = qa(['delivery', multi, '--film', fm]);
  assert.equal(rMulti.code, 0, fails(rMulti.env).join());
  assert.equal(check(rMulti.env, 'delivery.aigc-label').status, 'pass');

  const base = JSON.parse(fs.readFileSync(film, 'utf8'));
  delete base.aigc;
  const fmUndeclared = writeJson(path.join(dir, 'film-no-aigc.json'), base);
  const rWarn = qa(['delivery', good, '--film', fmUndeclared]);
  assert.equal(rWarn.code, 0, fails(rWarn.env).join());
  assert.equal(check(rWarn.env, 'delivery.aigc-label').status, 'warn');
});

test('delivery.cfr：0 个有效 PTS 视频包（裸 H.264 码流）判不通过，不静默放行', { skip }, () => {
  const rawH264 = path.join(dir, 'no-pts.h264');
  ffmpeg(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=24:d=0.25', '-c:v', 'libx264', '-f', 'h264', rawH264]);
  const r = qa(['delivery', rawH264, '--film', film]);
  assert.equal(r.code, 4, r.stderr);
  const cfr = check(r.env, 'delivery.cfr');
  assert.ok(cfr, '应包含 delivery.cfr 检查结果');
  assert.equal(cfr.status, 'fail', `无有效 PTS 时 delivery.cfr 应判 fail，实际：${cfr.status}（${cfr.value}）`);
  assert.ok((cfr.findings || []).some(f => f.status === 'fail'), '应记录 fail 级 finding');
});

test('delivery.cfr：多帧视频仅有 1 个有效 PTS 时判不通过；单帧正常视频仍判通过', { skip }, () => {
  const hookFile = path.join(dir, 'one-pts-hook.mjs');
  fs.writeFileSync(hookFile, `
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  if (/\\/tools\\/qa\\/lib\\/probe\\.mjs$/.test(resolved.url)) {
    const orig = JSON.stringify(resolved.url + '?orig');
    const src = \`
      export * from \${orig};
      import { videoPackets as origVideoPackets } from \${orig};
      export async function videoPackets(file, opts) {
        const list = await origVideoPackets(file, opts);
        return list.map((p, i) => (i === 0 ? p : { ...p, pts: null }));
      }
    \`;
    return { url: 'data:text/javascript,' + encodeURIComponent(src), shortCircuit: true };
  }
  return resolved;
}
`);
  const register = `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hookFile).href)});`;
  const preload = '--import=data:text/javascript;base64,' + Buffer.from(register).toString('base64');
  const r = qa(['delivery', good, '--film', film], {
    env: { NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ') },
  });
  assert.equal(r.code, 4, r.stderr);
  const cfr = check(r.env, 'delivery.cfr');
  assert.ok(cfr, '应包含 delivery.cfr 检查结果');
  assert.equal(cfr.status, 'fail', `96 帧仅 1 个有效 PTS 时 delivery.cfr 应判 fail，实际：${cfr.status}（${cfr.value}）`);
  assert.ok((cfr.findings || []).some(f => f.status === 'fail'), '应记录 fail 级 finding');

  // 单帧正常视频（总帧 = 1，有效 PTS = 1）仍应通过 delivery.cfr
  const oneFrame = clip(path.join(dir, 'one-frame.mp4'), { dur: 1 / 24, audio: 'none' });
  const r1 = qa(['delivery', oneFrame]);
  assert.equal(check(r1.env, 'delivery.cfr')?.status, 'pass', `单帧视频应通过 delivery.cfr，实际：${JSON.stringify(check(r1.env, 'delivery.cfr'))}`);
});

test('delivery.cfr：末帧 PTS 缺失（3 帧为 0、标准间隔、N/A 及多帧末帧缺失）判不通过', { skip }, () => {
  const hookFile = path.join(dir, 'last-pts-missing-hook.mjs');
  fs.writeFileSync(hookFile, `
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  if (/\\/tools\\/qa\\/lib\\/probe\\.mjs$/.test(resolved.url)) {
    const orig = JSON.stringify(resolved.url + '?orig');
    const src = \`
      export * from \${orig};
      import { videoPackets as origVideoPackets } from \${orig};
      export async function videoPackets(file, opts) {
        const list = await origVideoPackets(file, opts);
        return list.map((p, i) => (i === list.length - 1 ? { ...p, pts: null } : p));
      }
    \`;
    return { url: 'data:text/javascript,' + encodeURIComponent(src), shortCircuit: true };
  }
  return resolved;
}
`);
  const register = `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hookFile).href)});`;
  const preload = '--import=data:text/javascript;base64,' + Buffer.from(register).toString('base64');
  const hookEnv = { NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ') };

  // 3 帧样本：完整 PTS 时通过，末帧变为 N/A（仅前两帧为 0 与一个标准间隔）时 delivery.cfr 必须判 fail
  const threeFrames = clip(path.join(dir, 'three-frames.mp4'), { dur: 3 / 24, audio: 'none' });
  const fm3 = writeJson(path.join(dir, 'film-3f.json'), {
    ...JSON.parse(fs.readFileSync(film, 'utf8')),
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 3 },
    shots: [{ id: 'S1', in: 0, out: 3 }],
    audio: { mode: 'none' },
  });
  const r3Ok = qa(['delivery', threeFrames, '--film', fm3]);
  assert.equal(r3Ok.code, 0, fails(r3Ok.env).join());
  assert.equal(check(r3Ok.env, 'delivery.cfr')?.status, 'pass');

  const r3Miss = qa(['delivery', threeFrames, '--film', fm3], { env: hookEnv });
  assert.equal(r3Miss.code, 4, r3Miss.stderr);
  assert.deepEqual(fails(r3Miss.env), ['delivery.cfr']);
  const cfr3 = check(r3Miss.env, 'delivery.cfr');
  assert.ok(cfr3, '应包含 delivery.cfr 检查结果');
  assert.equal(cfr3.status, 'fail', `3 帧末帧 PTS 缺失时 delivery.cfr 应判 fail，实际：${cfr3.status}（${cfr3.value}）`);
  assert.ok((cfr3.findings || []).some(f => f.status === 'fail'), '应记录 fail 级 finding');

  // 96 帧合格样本仅末帧 PTS 缺失时同样判 fail
  const r96Miss = qa(['delivery', good, '--film', film], { env: hookEnv });
  assert.equal(r96Miss.code, 4, r96Miss.stderr);
  assert.deepEqual(fails(r96Miss.env), ['delivery.cfr']);
  const cfr96 = check(r96Miss.env, 'delivery.cfr');
  assert.equal(cfr96?.status, 'fail', `96 帧末帧 PTS 缺失时 delivery.cfr 应判 fail，实际：${cfr96?.status}（${cfr96?.value}）`);
  assert.ok((cfr96?.findings || []).some(f => f.status === 'fail'), '应记录 fail 级 finding');
});

test('delivery.aigc-label 支持 GB 45438 扁平 7 键 AIGC 标签并拦截残留与无效标签', { skip }, () => {
  const fm = writeJson(path.join(dir, 'film-aigc-gb.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), aigc: { contains: true, note: 'test' } });
  const tagOpts = { contentProducer: 'demo-producer-001', produceId: 'qa-delivery@gb-001' };
  const tagged = path.join(dir, 'aigc-gb-ok.mp4');
  const wr = writeAigcTag(good, tagged, tagOpts);
  assert.equal(wr.ok, true, wr.problems.join('；'));
  assert.equal(wr.samplesChecked, 1);
  const rOk = qa(['delivery', tagged, '--film', fm]);
  assert.equal(rOk.code, 0, fails(rOk.env).join());
  assert.equal(check(rOk.env, 'delivery.aigc-label').status, 'pass');

  const both = path.join(dir, 'aigc-gb-residue.mp4');
  ffmpeg(['-i', tagged, '-c', 'copy', '-movflags', '+use_metadata_tags+faststart', '-metadata', 'comment=AIGC{"Label":"1","ContentProducer":"legacy","ProduceID":"old"} 含 AI 生成画面', both]);
  const rRes = qa(['delivery', both, '--film', fm]);
  assert.equal(rRes.code, 4);
  assert.ok(fails(rRes.env).includes('delivery.aigc-label'));

  const bad = path.join(dir, 'aigc-gb-bad.mp4');
  ffmpeg(['-i', good, '-c', 'copy', '-movflags', '+use_metadata_tags+faststart', '-metadata', `AIGC=${JSON.stringify({ AIGC: JSON.parse(formatAigcTagJson(tagOpts)) })}`, bad]);
  const rBad = qa(['delivery', bad, '--film', fm]);
  assert.equal(rBad.code, 4);
  assert.ok(fails(rBad.env).includes('delivery.aigc-label'));
});

test('BE-PR304-P2-3/4 (M9): delivery.aigc-label 拦截重复 AIGC/aigc 键与 comment+COMMENT 残留/冲突', { skip }, () => {
  const fm = writeJson(path.join(dir, 'film-aigc-dup.json'), { ...JSON.parse(fs.readFileSync(film, 'utf8')), aigc: { contains: true, note: 'test' } });
  const validTag = formatAigcTagJson({ contentProducer: 'demo-producer-001', produceId: 'qa-delivery@dup-001' });
  const legacyComment = 'AIGC{"Label":"1","ContentProducer":"legacy","ProduceID":"old"} 含 AI 生成画面';

  const runWithInjectedTags = (tagJson, name) => {
    const hookFile = path.join(dir, `tags-hook-${name}.mjs`);
    fs.writeFileSync(hookFile, `
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  if (/\\/tools\\/qa\\/lib\\/probe\\.mjs$/.test(resolved.url)) {
    const orig = JSON.stringify(resolved.url + '?orig');
    const src = \`
      export * from \${orig};
      import { probeFile as origProbeFile } from \${orig};
      export async function probeFile(file, opts) {
        const pr = await origProbeFile(file, opts);
        return { ...pr, format: { ...pr.format, tags: { ...(pr.format.tags || {}), ...\${JSON.stringify(${JSON.stringify(tagJson)})} } } };
      }
    \`;
    return { url: 'data:text/javascript,' + encodeURIComponent(src), shortCircuit: true };
  }
  return resolved;
}
`);
    const register = `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hookFile).href)});`;
    const preload = '--import=data:text/javascript;base64,' + Buffer.from(register).toString('base64');
    return qa(['delivery', good, '--film', fm], {
      env: { NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ') },
    });
  };

  // M9：重复 AIGC / aigc 键必须判 fail
  const rDupAigc = runWithInjectedTags({ AIGC: validTag, aigc: validTag }, 'dup-aigc');
  assert.equal(rDupAigc.code, 4, rDupAigc.stderr);
  assert.ok(fails(rDupAigc.env).includes('delivery.aigc-label'), fails(rDupAigc.env).join());

  // comment + COMMENT 共存（COMMENT 带旧版 AIGC{…} 残留）必须判 fail
  const rResidue = runWithInjectedTags({ AIGC: validTag, comment: 'normal', COMMENT: legacyComment }, 'comment-residue');
  assert.equal(rResidue.code, 4, rResidue.stderr);
  assert.ok(fails(rResidue.env).includes('delivery.aigc-label'), fails(rResidue.env).join());

  // 兼容模式无 AIGC 标签但 comment + COMMENT 冲突必须判 fail
  const rDupComment = runWithInjectedTags({ comment: legacyComment, COMMENT: 'conflict' }, 'dup-comment');
  assert.equal(rDupComment.code, 4, rDupComment.stderr);
  assert.ok(fails(rDupComment.env).includes('delivery.aigc-label'), fails(rDupComment.env).join());
});
