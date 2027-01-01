// 渲染器 v2 · R4 镜头级缓存、续跑与局部重渲（DF-M 的前置）：在临时“迷你仓库”里跑 tests/render/fixtures/shots（三个镜头，各自一个模块）。
//   - 第二次跑全部命中缓存，0 帧重渲；只改 S2 的模块只重渲 S2；改共享模块三个都重渲；改 film.json 里 S3 的事件只重渲 S3
//   - shots.mjs 逐镜头拼出的成片与 video.mjs 整片渲染逐帧相同（块的切法相同）
//   - --frames 72:120 只出 48 帧（区间跨镜头）；--shot S2 只出 S2 的 24 帧
//   - video.mjs --resume：中途被杀后再跑，只补渲没完成的块，成片与一次跑完逐帧相同；进度事件是 NDJSON
// 没装 FFmpeg 或浏览器时整组跳过。
//   node --test tests/render/shots.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, skip, frames, framemd5, miniRepo, segs, posix, ROOT } from './helpers.mjs';
import { shotsByIds } from '../../engine/render/lib/film.mjs';

const json = r => { try { return JSON.parse(r.stdout); } catch { throw new Error(`stdout 不是一个 JSON 对象：\n${r.stdout}\n${r.log}`); } };
const edit = (file, from, to) => { const s = readFileSync(file, 'utf8'); assert.ok(s.includes(from), `${file} 里没有 ${from}`); writeFileSync(file, s.replace(from, to)); };

test('镜头缓存：命中 0 帧重渲；只改一个镜头的模块只重渲它；改共享模块全部重渲；成片与整片渲染逐帧相同', { skip, timeout: 300000 }, async t => {
  const m = miniRepo('shots', 'sx');
  try {
    const out = join(m.film, 'out', 'cut.mp4');
    const shots = (...extra) => run(m.script('shots.mjs'), [m.film, '--out', out, '--json', '--progress', 'none', ...extra], { cwd: m.repo });
    const rendered = r => json(r).data.renderedFrames;
    const cached = r => json(r).data.shots.filter(s => s.cached).map(s => s.id);

    const first = await shots();
    assert.equal(first.code, 0, first.log);
    assert.equal(rendered(first), 72);
    assert.equal(frames(out), 72);
    const cacheDir = join(m.film, 'out', 'cache', 'shots');
    for (const s of json(first).data.shots) {
      assert.equal(s.key.length, 12, `${s.id} 缓存键应为前 12 位`);
      assert.equal(existsSync(join(cacheDir, `${s.id}.${s.key}.mp4`)), true, `应写出 ${s.id}.${s.key}.mp4`);
      assert.equal(existsSync(join(cacheDir, `${s.id}.json`)), true, `应写出旁注 ${s.id}.json`);
      assert.equal(existsSync(join(cacheDir, `${s.id}.${s.key}.json`)), false, `不应写出带键旁注 ${s.id}.${s.key}.json`);
    }
    const md5First = framemd5(out);

    await t.test('只改镜头说明再跑：三个镜头都命中缓存，0 帧重渲，成片逐帧相同', async () => {
      const f = join(m.film, 'film.json'), j = JSON.parse(readFileSync(f, 'utf8'));
      Object.assign(j, { flow: 1, docs: { brief: 'brief.md' } }).shots[0].purpose = '色块从左边进来';
      writeFileSync(f, JSON.stringify(j, null, 2));
      const r = await shots();
      assert.equal(r.code, 0, r.log);
      assert.equal(rendered(r), 0);
      assert.deepEqual(cached(r), ['S1', 'S2', 'S3']);
      assert.deepEqual(framemd5(out), md5First);
    });
    await t.test('与 video.mjs 整片渲染逐帧相同（块的切法相同）', async () => {
      const whole = join(m.base, 'whole.mp4');
      const r = await run(m.script('video.mjs'), [m.film, '--out', whole, '--progress', 'none'], { cwd: m.repo });
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(framemd5(whole), md5First);
    });
    await t.test('只改 S2 的模块：只重渲 S2 的 24 帧', async () => {
      edit(join(m.film, 'shots', 's2.js'), "'#3c8cc8'", "'#3cc88c'");
      const r = await shots();
      assert.equal(r.code, 0, r.log);
      assert.equal(rendered(r), 24);
      assert.deepEqual(cached(r), ['S1', 'S3']);
      const now = framemd5(out);
      assert.deepEqual(now.slice(0, 24), md5First.slice(0, 24));
      assert.deepEqual(now.slice(48), md5First.slice(48));
      assert.notDeepEqual(now.slice(24, 48), md5First.slice(24, 48));
    });
    await t.test('改 film.json 里 S3 的事件：只重渲 S3', async () => {
      const f = join(m.film, 'film.json');
      const j = JSON.parse(readFileSync(f, 'utf8'));
      j.events.push({ id: 'late', frame: 60, shot: 'S3', visual: 'flash' });
      writeFileSync(f, JSON.stringify(j, null, 2));
      const r = await shots();
      assert.equal(r.code, 0, r.log);
      assert.equal(rendered(r), 24);
      assert.deepEqual(cached(r), ['S1', 'S2']);
    });
    await t.test('改共享模块 shared.js：三个镜头都重渲', async () => {
      edit(join(m.film, 'shared.js'), "'#20242c'", "'#24202c'");
      const r = await shots();
      assert.equal(r.code, 0, r.log);
      assert.equal(rendered(r), 72);
    });
    await t.test('换 GPU 后端（--angle）：浏览器构建与后端在键里，三个镜头都重渲，不命中另一种后端渲的缓存', async () => {
      const other = String(process.env.BEIMING_ANGLE ?? '').trim().toLowerCase() === 'swiftshader' ? 'default' : 'swiftshader';
      const r = await shots('--angle', other);
      assert.equal(r.code, 0, r.log);
      assert.equal(rendered(r), 72);
    });
    await t.test('--shots S1 --force：只重渲 S1，不拼成片也行', async () => {
      const r = await run(m.script('shots.mjs'), [m.film, '--shots', 'S1', '--force', '--json', '--progress', 'none'], { cwd: m.repo });
      assert.equal(r.code, 0, r.log);
      assert.equal(rendered(r), 24);
    });
    await t.test('不认识的镜头：用法错误，列出可用的', async () => {
      const r = await run(m.script('shots.mjs'), [m.film, '--shots', 'S9', '--json'], { cwd: m.repo });
      assert.equal(r.code, 2, r.log);
      assert.equal(json(r).error.code, 'usage.shot-unknown');
      assert.match(json(r).error.hint, /S1 \/ S2 \/ S3/);
    });
    assert.deepEqual(readdirSync(join(m.film, 'out', 'cache', 'shots')).filter(n => n.startsWith('.work-')), [], '工作目录要删掉');
  } finally { m.cleanup(); }
});

test('区间与镜头：--frames 72:120 只出 48 帧（跨镜头）；--shot S2 只出 S2 的 24 帧', { skip, timeout: 180000 }, async () => {
  const m = miniRepo('shots', 'sx');
  try {
    // 镜头表拉长到 144 帧（S3 延到 144），页面时长按 film.json 推出
    const f = join(m.film, 'film.json');
    const j = JSON.parse(readFileSync(f, 'utf8'));
    j.output.frameCount = 144; j.shots[2].out = 144;
    writeFileSync(f, JSON.stringify(j, null, 2));
    const a = await run(m.script('video.mjs'), [m.film, '--frames', '72:120', '--out', join(m.base, 'a.mp4'), '--json', '--progress', 'none'], { cwd: m.repo });
    assert.equal(a.code, 0, a.log);
    assert.equal(frames(join(m.base, 'a.mp4')), 48);
    assert.deepEqual(json(a).data.range, [72, 120]);
    const b = await run(m.script('video.mjs'), [m.film, '--shot', 'S2', '--out', join(m.base, 'b.mp4'), '--json', '--progress', 'none'], { cwd: m.repo });
    assert.equal(b.code, 0, b.log);
    assert.equal(frames(join(m.base, 'b.mp4')), 24);
    const c = await run(m.script('video.mjs'), [m.film, '--shot', 'S2', '--frames', '0:5', '--out', join(m.base, 'c.mp4'), '--json'], { cwd: m.repo });
    assert.equal(c.code, 2, c.log);
    assert.equal(json(c).error.code, 'usage.conflict');
  } finally { m.cleanup(); }
});

test('续跑：--resume 时中途被杀，再跑只补渲没完成的块，成片与一次跑完逐帧相同；--progress ndjson 每行一个 JSON 事件', { skip: skip || (!posix && '需要 POSIX 信号'), timeout: 300000 }, async () => {
  const m = miniRepo('page', 'slow');
  try {
    const out = join(m.base, 'r.mp4');
    const args = [m.film, '--size', '64x64', '--chunk', '24', '--workers', '1', '--query', 'dur=4&slow=40', '--out', out, '--resume', '--json'];
    // 第一次：等第一块写完（parts 目录里出现块的旁注文件）就 SIGTERM
    const first = await run(m.script('video.mjs'), [...args, '--progress', 'ndjson'], {
      cwd: m.repo, timeout: 60000,
      onStart: p => {
        const poll = setInterval(() => {
          if (p.exitCode !== null) return clearInterval(poll);
          const parts = `${out}.parts`;
          if (existsSync(parts) && readdirSync(parts).some(n => n.endsWith('.mp4.json'))) { clearInterval(poll); process.kill(p.pid, 'SIGTERM'); }
        }, 50);
      },
    });
    assert.equal(first.code, 143, first.log);
    // 进度与日志是每行一个 JSON；命令约定库收尾时另打的「错误[…]／提示」两行是给人看的纯文本（docs/CLI.md 第 2 节），解析时跳过
    const lines = first.stderr.split('\n').filter(Boolean);
    const events = lines.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
    assert.ok(lines.filter(l => !l.startsWith('{')).every(l => /^(错误|提示)/.test(l)), lines.join('\n'));
    assert.ok(events.some(e => e.event === 'progress' && Number.isInteger(e.done) && e.total === 96), '进度事件');
    assert.ok(existsSync(`${out}.parts`), '--resume 时块目录要保留');
    assert.equal(existsSync(out), false);
    const second = await run(m.script('video.mjs'), [...args, '--progress', 'none'], { cwd: m.repo, timeout: 120000 });
    assert.equal(second.code, 0, second.log);
    const env = json(second);
    assert.ok(env.data.reusedChunks >= 1, `复用了 ${env.data.reusedChunks} 块`);
    assert.ok(env.data.renderedFrames < 96);
    assert.equal(existsSync(`${out}.parts`), false, '成功后块目录删掉（没加 --keep-segments）');
    const once = join(m.base, 'once.mp4');
    const third = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--chunk', '24', '--workers', '1', '--query', 'dur=4', '--out', once, '--progress', 'none'], { cwd: m.repo, timeout: 120000 });
    assert.equal(third.code, 0, third.log);
    assert.deepEqual(framemd5(out), framemd5(once));
    assert.deepEqual(segs(m.base), []);
  } finally { m.cleanup(); }
});

test('续跑：中断后改了页面源文件或参数（--crf）再 --resume，旧块一律不复用；成片与改后一次跑完逐帧相同', { skip: skip || (!posix && '需要 POSIX 信号'), timeout: 300000 }, async () => {
  const m = miniRepo('page', 'slow');
  try {
    const out = join(m.base, 'r.mp4');
    const args = [m.film, '--size', '64x64', '--chunk', '24', '--workers', '1', '--query', 'dur=4&slow=40', '--out', out, '--resume', '--json', '--progress', 'none'];
    // 跑到第一块写完（块目录里出现块的旁注）就 SIGTERM，留下 <输出>.parts/
    const interrupted = async () => {
      const r = await run(m.script('video.mjs'), args, {
        cwd: m.repo, timeout: 60000,
        onStart: p => {
          const poll = setInterval(() => {
            if (p.exitCode !== null) return clearInterval(poll);
            const parts = `${out}.parts`;
            if (existsSync(parts) && readdirSync(parts).some(n => n.endsWith('.mp4.json'))) { clearInterval(poll); process.kill(p.pid, 'SIGTERM'); }
          }, 50);
        },
      });
      assert.equal(r.code, 143, r.log);
      assert.ok(readdirSync(`${out}.parts`).some(n => n.endsWith('.mp4')), '中断后要留下已完成的块');
    };
    const fresh = async () => {
      const f = join(m.base, 'fresh.mp4');
      rmSync(f, { force: true });
      const r = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--chunk', '24', '--workers', '1', '--query', 'dur=4', '--out', f, '--progress', 'none'], { cwd: m.repo, timeout: 120000 });
      assert.equal(r.code, 0, r.log);
      return framemd5(f);
    };

    // 1) 改页面：块的旁注记着当时加载的文件内容哈希，对不上就不复用
    await interrupted();
    edit(join(m.film, 'index.html'), '60% 45%', '90% 45%');
    const a = await run(m.script('video.mjs'), args, { cwd: m.repo, timeout: 120000 });
    assert.equal(a.code, 0, a.log);
    assert.equal(json(a).data.reusedChunks, 0, '页面改了，旧块不能复用');
    assert.equal(json(a).data.renderedFrames, 96);
    assert.deepEqual(framemd5(out), await fresh(), '成片要与改后的页面一次跑完逐帧相同');

    // 2) 改参数：开渲前就写下这次的参数键，中断后换 --crf 再续跑，块目录整个清空重渲
    rmSync(out, { force: true });
    await interrupted();
    const b = await run(m.script('video.mjs'), [...args, '--crf', '30'], { cwd: m.repo, timeout: 120000 });
    assert.equal(b.code, 0, b.log);
    assert.equal(json(b).data.reusedChunks, 0, '--crf 变了，旧块不能复用');
    assert.match(b.stderr, /不符：清空后重渲/);
    assert.deepEqual(segs(m.base), []);
  } finally { m.cleanup(); }
});

test('重复镜头 ID：shotsByIds 与 shots.mjs --shots S1,S1 在渲染前报用法错误并拒绝', async () => {
  const film = {
    shots: [
      { id: 'S1', in: 0, out: 24, module: 'shots/s1.js' },
      { id: 'S2', in: 24, out: 48, module: 'shots/s2.js' },
      { id: 'S3', in: 48, out: 72, module: 'shots/s3.js' },
    ],
  };
  assert.deepEqual(shotsByIds(film, ['S3', 'S1']).map(s => s.id), ['S3', 'S1']);
  assert.throws(
    () => shotsByIds(film, ['S1', 'S1']),
    err => err?.code === 'usage.duplicate' && err?.exitCode === 2 && /S1/.test(err.message) && Boolean(err.hint),
  );
  assert.throws(
    () => shotsByIds(film, ['S1', 'S2', 'S1', 'S2', 'S1']),
    err => err?.code === 'usage.duplicate' && err?.exitCode === 2 && /S1、S2/.test(err.message),
  );

  const m = miniRepo('shots', 'sx');
  try {
    const r = await run(m.script('shots.mjs'), [m.film, '--shots', 'S1,S1', '--json', '--progress', 'none'], { cwd: m.repo });
    assert.deepEqual(r.leftovers, []);
    assert.equal(r.code, 2, r.log);
    const body = json(r);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'usage.duplicate');
    assert.match(body.error.message, /S1/);
    assert.ok(body.error.hint, '应给出修正提示');
    assert.equal(existsSync(join(m.film, 'out', 'cache', 'shots')), false, '重复镜头应在建立缓存目录前就被拒绝');
  } finally { m.cleanup(); }
});

test('镜头缓存命名契约：shots.mjs 文件头注释、README 与实际写出的 mp4 / json 文件名一致', () => {
  const shotsSrc = readFileSync(join(ROOT, 'engine/render/shots.mjs'), 'utf8');
  const readme = readFileSync(join(ROOT, 'engine/render/README.md'), 'utf8');
  // 实际写出的是 <镜头>.<键前12位>.mp4 与 <镜头>.json
  assert.match(shotsSrc, /\$\{p\.s\.id\}\.\$\{key\.slice\(0, 12\)\}\.mp4/);
  assert.match(shotsSrc, /readJson\(path\.join\(cache, `\$\{s\.id\}\.json`\)\)/);
  assert.match(shotsSrc, /path\.join\(cache, `\$\{p\.s\.id\}\.json`\)/);
  // 文件头注释与规格文档需与实际命名一致
  const header = shotsSrc.split('\n').slice(0, 12).join('\n');
  assert.match(header, /<影片>\/out\/cache\/shots\/<镜头>\.<键前12位>\.mp4 与 <镜头>\.json/);
  assert.doesNotMatch(header, /<镜头>\.<键>\.mp4 与同名 \.json/);
  assert.match(readme, /`films\/<名>\/out\/cache\/shots\/<镜头>\.<键前12位>\.mp4` 与 `<镜头>\.json`/);
  assert.doesNotMatch(readme, /`films\/<名>\/out\/cache\/shots\/<镜头>\.<键>\.mp4` 与同名 `\.json`/);
});

test('FFmpeg stderr 隔离：--progress ndjson 下 SIGTERM / 编码失败 / --plan 不得泄漏非 JSON 原始 stderr，真实失败须保留诊断', { skip: skip || (!posix && '需要 POSIX 信号与可执行脚本'), timeout: 180000 }, async t => {
  const realFfmpeg = process.env.FFMPEG || execFileSync('sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).trim();
  const checkNdjsonStderr = stderrText => {
    const lines = stderrText.split('\n').filter(Boolean);
    const nonJson = lines.filter(l => !l.startsWith('{'));
    assert.ok(nonJson.every(l => /^(错误|提示)/.test(l)), `发现非 JSON 原始 stderr 泄漏：\n${nonJson.join('\n')}\n完整 stderr：\n${stderrText}`);
    return lines.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
  };
  const writeFakeFfmpeg = (dir, body) => {
    const bin = join(dir, 'fake-ffmpeg');
    writeFileSync(bin, `#!/usr/bin/env node\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (args.includes('-version') || args.includes('-encoders')) { const r = spawnSync(${JSON.stringify(realFfmpeg)}, args, { stdio: 'inherit' }); process.exit(r.status ?? 1); }\n${body}\n`, { mode: 0o755 });
    return bin;
  };

  await t.test('SIGTERM 中断正在编码的分块时不得泄漏 FFmpeg 原始 stderr（确定性复现）', async () => {
    const m = miniRepo('page', 'slow');
    try {
      const readyFile = join(m.base, 'ffmpeg-ready');
      const fake = writeFakeFfmpeg(m.base, `
const fs = require('node:fs');
process.stderr.write('[out#0/mp4 @ 0xdeadbeef] Output file does not contain any stream\\n');
process.stderr.write('Error opening output file ' + args[args.length - 1] + '.\\n');
process.stderr.write('Error opening output files: Invalid argument\\n');
fs.writeFileSync(${JSON.stringify(readyFile)}, '1');
process.stdin.resume();
process.stdin.on('end', () => {
  process.stderr.write('Error opening output files: Invalid argument\\n');
  process.exit(1);
});
`);
      const out = join(m.base, 'r.mp4');
      let sent = false;
      const r = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--chunk', '12', '--workers', '1', '--query', 'dur=1&slow=20', '--out', out, '--resume', '--json', '--progress', 'ndjson'], {
        cwd: m.repo, timeout: 60000, env: { FFMPEG: fake },
        onStart: p => {
          // watchdog: 只为等外部假 FFmpeg 写出就绪标记后发 SIGTERM，轮询间隔不参与断言
          const poll = setInterval(() => {
            if (sent || p.exitCode !== null) return clearInterval(poll);
            if (existsSync(readyFile)) { sent = true; clearInterval(poll); process.kill(p.pid, 'SIGTERM'); }
          }, 25);
        },
      });
      assert.equal(sent, true, `假 FFmpeg 未触发就绪标记\n${r.log}`);
      assert.equal(r.code, 143, r.log);
      assert.deepEqual(r.leftovers, [], '残留子进程');
      const events = checkNdjsonStderr(r.stderr);
      assert.ok(events.every(e => !String(e.message || '').includes('Output file does not contain any stream')), 'SIGTERM 清理期间不得把中止导致的 FFmpeg stderr 打成错误日志');
    } finally { m.cleanup(); }
  });

  await t.test('非 SIGTERM 真实编码失败：不泄漏非 JSON 行，且保留 FFmpeg 错误诊断于日志与 --json 信封', async () => {
    const m = miniRepo('page', 'slow');
    try {
      const fake = writeFakeFfmpeg(m.base, `
process.stderr.write('[libx264 @ 0xbeef] invalid encoding option\\n');
process.stderr.write('Conversion failed!\\n');
process.exit(1);
`);
      const out = join(m.base, 'fail.mp4');
      const r = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--chunk', '12', '--workers', '1', '--query', 'dur=1', '--out', out, '--json', '--progress', 'ndjson'], {
        cwd: m.repo, timeout: 60000, env: { FFMPEG: fake },
      });
      assert.equal(r.code, 1, r.log);
      assert.deepEqual(r.leftovers, [], '残留子进程');
      assert.deepEqual(segs(m.base), [], '失败后不得残留临时目录、锁或半成品');
      const events = checkNdjsonStderr(r.stderr);
      const errLogs = events.filter(e => e.event === 'log' && e.level === 'error').map(e => e.message).join('\n');
      assert.match(errLogs, /invalid encoding option/, 'ndjson 日志应保留 FFmpeg 报错详情');
      assert.match(errLogs, /Conversion failed!/, 'ndjson 日志应保留 FFmpeg 末行报错');
      const env = json(r);
      assert.ok(['failure.ffmpeg', 'failure.ffmpeg-exited'].includes(env.error.code), r.stdout);
      assert.match(env.error.message, /Conversion failed!/, '--json 信封应保留 FFmpeg 错误诊断');
    } finally { m.cleanup(); }
  });

  await t.test('--plan --progress ndjson 试编码失败：不泄漏非 JSON 行，且保留 FFmpeg 错误诊断', async () => {
    const m = miniRepo('page', 'slow');
    try {
      const fake = writeFakeFfmpeg(m.base, `
process.stderr.write('[libx264 @ 0xcafe] plan encode unsupported\\n');
process.stderr.write('Plan conversion failed!\\n');
process.exit(1);
`);
      const out = join(m.base, 'plan.mp4');
      const r = await run(m.script('video.mjs'), [m.film, '--size', '64x64', '--workers', '1', '--query', 'dur=1', '--out', out, '--plan', '--json', '--progress', 'ndjson'], {
        cwd: m.repo, timeout: 60000, env: { FFMPEG: fake },
      });
      assert.equal(r.code, 1, r.log);
      assert.deepEqual(r.leftovers, [], '残留子进程');
      const events = checkNdjsonStderr(r.stderr);
      const errLogs = events.filter(e => e.event === 'log' && e.level === 'error').map(e => e.message).join('\n');
      assert.match(errLogs, /plan encode unsupported/, '--plan ndjson 日志应保留 FFmpeg 报错详情');
      assert.match(errLogs, /Plan conversion failed!/, '--plan ndjson 日志应保留 FFmpeg 末行报错');
      const env = json(r);
      assert.equal(env.error.code, 'failure.ffmpeg');
      assert.match(env.error.message, /Plan conversion failed!/, '--plan --json 信封应保留 FFmpeg 错误诊断');
    } finally { m.cleanup(); }
  });
});
