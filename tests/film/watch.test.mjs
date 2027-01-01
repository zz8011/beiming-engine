// 新片的看片：打包材料、收答卷、给毛病一个着落、复看（beiming film review watch / answer / settle）。
// 片子用 ffmpeg 现做一小段，逐帧指纹和声音指纹直接写进 run.json：这里测的是看片的规矩，不测渲染。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { readWatch } from '../../engine/production/flow.js';
import { parseIssues, placeIssues } from '../../tools/film/lib/issues.mjs';
import { frameChanges } from '../../tools/film/lib/media.mjs';
import { exec } from '../../tools/film/lib/proc.mjs';
import { reviewPanel } from '../../tools/film/lib/review-page.mjs';
import { loadFilm } from '../../tools/film/lib/spec.mjs';
import { checkFirst, frameMap, pairPage, parseAnswers, questionsFor, runView, sheetPlan } from '../../tools/film/lib/watch.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { ffmpegBins } from '../../tools/env/lib/ffmpeg.mjs';
import { ROOT, cleanupTestRoot, editFilm, makeWork, runCli, withoutFlow, writeBrief } from './helpers.mjs';

const { ffmpeg } = ffmpegBins(process.env);
const ok = (cmd, args) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8' }).status === 0;
const skip = !ok(process.execPath, ['tools/env/py.mjs', '-c', 'import PIL']) ? '缺少 Pillow' : !ok(ffmpeg, ['-version']) ? '缺少 ffmpeg' : false;
const works = [];
after(async () => {
  // 没答完的材料在仓库最外层的 .watch/ 里，作品删了它不会跟着走
  for (const { real } of works) for (const id of fs.existsSync(path.join(real, 'out')) ? fs.readdirSync(path.join(real, 'out')) : []) {
    const file = path.join(real, 'out', id, 'work/watch.json'), dir = fs.existsSync(file) ? read(file).dir : '';
    if (dir.startsWith('.watch/')) await fsRetryRm(path.join(ROOT, dir), { recursive: true, force: true });
  }
  for (const w of works) w.cleanup();
  cleanupTestRoot();
});

const SHOTS = [{ id: 'S1', in: 0, out: 1 }, { id: 'S2', in: 1, out: 60 }, { id: 'S3', in: 60, out: 192 }];
const SAID = ['--source', '测试会话第 3 条', '--reviewer', '负责人'];
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));

/** 一部写好了说明的新片，外加造运行、敲命令、填答卷的快捷办法。 */
function setup() {
  const w = makeWork('c', { title: '红鞋试验', fonts: false, flow: true });
  works.push(w);
  editFilm(w.dir, f => { f.shots = SHOTS.map(s => ({ ...s })); });
  writeBrief(w.dir);
  let n = 0;
  const frames = picture => SHOTS.flatMap(s => Array.from({ length: s.out - s.in }, (_, i) => `${picture[s.id] ?? 'a'}${i}`));
  /** 假装出了一次片：picture 写哪一镜换成了什么画面，没写的和上一次一样；at 是样张挑的几帧；profile 是片子自己换的档位。 */
  const run = ({ job = 'animatic', final = false, picture = {}, sound = 'x', options = [], at = [], profile = options[0] === '--profile' ? options[1] : 'web-1080p24', size: [width, height] = [1920, 1080], fps = 24 } = {}) => {
    const id = `20261228-1700${String(++n).padStart(2, '0')}-abcdef12`, dir = path.join(w.real, 'out', id), video = path.join(dir, job === 'animatic' ? 'animatic.mp4' : 'master.mp4');
    fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
    assert.ok(ok(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `${n % 2 ? 'testsrc' : 'testsrc2'}=size=320x180:rate=24:duration=8`, '-pix_fmt', 'yuv420p', video]));
    fs.writeFileSync(path.join(dir, 'contact.jpg'), id);
    fs.writeFileSync(path.join(dir, 'player.html'), '还没重做');
    fs.writeFileSync(path.join(dir, 'frames.json'), JSON.stringify({ frames: at.map(frame => ({ frame, sha256: frames(picture)[frame] })) }));
    fs.writeFileSync(path.join(dir, 'work/player.json'), JSON.stringify({ title: '红鞋试验', fps: 24, frames: 192, width: 1920, height: 1080, duration: 8, shots: SHOTS, cuts: [1, 60], embed: 'never' }));
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ job, final, outcome: 'complete', status: final ? 'passed' : 'rendered', argv: [job, w.rel, ...options], warnings: options[0] === '--profile' ? [{ code: 'profile-override' }] : [],
      profile: { id: profile }, outputs: [{ kind: 'player', sha256: null }], expected: { width, height, fps, frames: 8 * fps, shots: SHOTS.map(x => ({ id: x.id, in: x.in * fps / 24, out: x.out * fps / 24 })) }, frameHashes: ['animatic', 'build'].includes(job) ? frames(picture) : [], audioHash: sound }));
    return { id, dir };
  };
  const review = (action, ...args) => runCli(['review', action, w.rel, ...args, '--json']);
  const good = (action, ...args) => { const r = review(action, ...args); assert.equal(r.code, 0, r.stdout + r.stderr); return r.json.data; };
  const refused = (code, action, ...args) => { const r = review(action, ...args); assert.equal(r.json?.error?.code, code, r.stdout + r.stderr); return r.json.error; };
  /** 把答卷填成都对、都答「是」，change 再改几处；返回答卷路径。 */
  const fill = (r, stage, change = () => {}) => {
    const s = read(path.join(r.dir, 'work/watch.json')), file = `${s.dir}/${stage}/answers.json`, a = read(path.join(ROOT, file));
    if (stage === 'first') {
      Object.assign(a, { watcher: '看片代理', retell: '从头到尾讲一遍' });
      for (const x of a.shots) { x.sees = '看到了'; for (const i of s.images.filter(i => i.shot === x.id)) x.codes[i.file] = i.code; }
    } else {
      for (const x of a.shots) for (const k of Object.keys(x.answers)) x.answers[k] = '是';
      for (const x of a.rechecks ?? []) { const q = s.second.rechecks.find(q => q.id === x.id); Object.assign(x, q.file ? { code: q.code, answer: q.newSide } : { answer: '否' }); }
      a.verdict = '可以给人看';
    }
    change(a, s);
    fs.writeFileSync(path.join(ROOT, file), JSON.stringify(a));
    return file;
  };
  const say = (a, shot, question, over = {}) => { const questions = [question].flat(); for (const n of questions) a.shots.find(s => s.id === shot).answers[n] = '否'; a.issues.push({ shot, questions, frame: 100, place: '画面中间', problem: '鞋跟没断', should: '鞋跟断成两截', certain: true, ...over }); };
  /** 从打包到第二遍交卷，一口气看完；返回 answer 的结果。 */
  const watch = (r, change) => { good('watch', '--run', r.id); good('answer', '--file', fill(r, 'first')); return good('answer', '--file', fill(r, 'second', change)); };
  return { ...w, run, review, good, refused, fill, say, watch };
}

test('看图单：每镜一张，长镜头每 5 秒一张；只有一两帧的镜头不越界；从头到尾八格，动得多的地方密；只有最后一张多记片尾那一帧', () => {
  const plan = sheetPlan([{ id: 'S1', in: 0, out: 1 }, { id: 'S2', in: 1, out: 3 }, { id: 'S3', in: 3, out: 123 }, { id: 'S4', in: 123, out: 244 }], 24);
  assert.deepEqual(plan.map(p => p.file), ['01-S1.jpg', '02-S2.jpg', '03-S3.jpg', '04-S4-1.jpg', '04-S4-2.jpg']);
  const strip = p => p.strips.map(x => x.frames);
  assert.deepEqual([plan[0].cells, plan[0].even, strip(plan[0])], [[0, 0, 0], [0], [[0]]]);
  assert.deepEqual([plan[1].cells, plan[1].even, strip(plan[1])], [[1, 1, 2], [1, 2], [[1, 2]]]);
  // 什么都没变：连续五格取中间，每格隔 1/12 秒
  assert.deepEqual([plan[2].cells, plan[2].even, strip(plan[2])], [[6, 62, 122], [10, 25, 40, 55, 70, 85, 100, 115], [[58, 60, 62, 64, 66]]]);
  assert.deepEqual(plan.map(p => p.tail), [undefined, undefined, undefined, undefined, 243]);
  assert.deepEqual(plan.slice(3).map(p => p.frames), [[123, 183], [184, 243]]);
  // 八格一半按时间、一半按动了多少分：只在第 40–47 帧动的镜头，那一小段至少占三格，后面停着的不再重复取四五格
  const [quick] = sheetPlan([{ id: 'S1', in: 0, out: 120 }], 24, f => (f >= 40 && f < 48 ? 20 : 0));
  assert.ok(quick.even.filter(f => f >= 40 && f < 48).length >= 3 && quick.even.length === 8 && quick.even.at(-1) > 100, String(quick.even));
  // 片子登记的事件一定有一格：最近的那格挪过去；挤在一起的几个只挪一格，别的镜头的不管
  const beat = (...at) => sheetPlan([{ id: 'S1', in: 0, out: 120 }], 24, () => 0, at.map(frame => ({ id: `e${frame}`, frame })))[0].even;
  assert.deepEqual([beat(), beat(50), beat(50, 51, 200)], [[7, 22, 37, 52, 67, 82, 97, 112], [7, 22, 37, 50, 67, 82, 97, 112], [7, 22, 37, 50, 67, 82, 97, 112]]);
});

test('连续格取要紧的那一下：一直晃的不算，有事件先看事件（缓起声、铺底声的靠后），另一处够分量的再给一排，只截变化的那一块', () => {
  // 画面分 16×9 块。第 0 块是一直来回晃的草；value(块, 帧) 是那一块的颜色
  const film = value => (i, j) => Float32Array.from({ length: 144 }, (_, q) => Math.abs(value(q, j) - value(q, i)));
  const value = (q, f) => (q === 0 ? (f % 2) * 90 : q === 20 ? (f >= 40 ? 25 : 0) : q === 100 ? (f >= 90 ? 12 : 0) : 0);
  const strips = (beats, b = film(value)) => sheetPlan([{ id: 'S1', in: 0, out: 120 }], 24, () => 0, beats, b)[0].strips;
  const middles = beats => strips(beats).map(x => x.frames[2]);
  assert.deepEqual(middles([]), [40, 90]);
  assert.deepEqual(strips([])[0].frames, [36, 38, 40, 42, 44]);
  // 第 4 列第 1 行那一块：四周各留一块，截三分之一宽
  const { x, y, side, at } = strips([])[0].zoom;
  assert.deepEqual([x, y, side].map(v => v.toFixed(3)), ['0.115', '0.000', '0.333']);
  assert.ok(at[0] > 0.4 && at[0] < 0.6 && at[1] < 0.6, String(at));
  // 事件在第 88 帧：先取事件附近的，第二排才是别处更大的变化；事件附近什么都没变就当没有
  assert.deepEqual([middles([{ id: 'land', frame: 88 }]), middles([{ id: 'sound-only', frame: 65 }])], [[40, 90], [40, 90]]);
  // 第二排先看陪衬事件（扑翅），哪怕别处变得更多
  const three = film((q, f) => value(q, f) + (q === 60 && f >= 65 ? 9 : 0));
  assert.deepEqual(strips([{ id: 'land', frame: 90 }, { id: 'flap', frame: 65, soft: true }], three).map(s => s.frames[2]), [65, 90]);
  assert.deepEqual(strips([{ id: 'land', frame: 90 }], three).map(s => s.frames[2]), [40, 90]);
  // 整幅都在变就不截
  assert.equal(strips([], film((q, f) => (f >= 60 ? q % 16 : 0)))[0].zoom, null);
});

test('旧画面对到新画面：镜头头尾和两版都登记了的事件对齐，中间按比例', () => {
  // 一部实测的片子：水滴从第 150 帧挪到第 118 帧，镜头从 90–240 变成 66–240；只按比例会去看第 136 帧，水滴早落完了
  const from = { in: 90, out: 240 }, to = { in: 66, out: 240 }, drop = frame => [{ id: 'last-drop', frame }];
  const at = (f, ...marks) => frameMap(from, to, ...marks)(f);
  assert.deepEqual([at(150), at(150, drop(150), drop(118)), at(90, drop(150), drop(118)), at(239, drop(150), drop(118))], [136, 118, 66, 239]);
  assert.equal(at(150, drop(150), []), 136, '新版没登记这个事件，照旧按比例');
  // 事件挪到别的镜头、前后次序反了：不拿来对
  assert.deepEqual([at(150, drop(150), drop(30)), at(200, [{ id: 'a', frame: 120 }, { id: 'b', frame: 200 }], [{ id: 'a', frame: 180 }, { id: 'b', frame: 100 }])], [136, 220]);
  // 帧率换算以后，毛病的帧号会正好落在镜头末尾外面，一帧的镜头头尾会变成同一帧：前一种算最后一帧，后一种算第一帧
  assert.deepEqual([at(240, drop(150), drop(118)), at(300, drop(150), drop(118))], [239, 239]);
  assert.deepEqual([frameMap({ in: 5, out: 5 }, { in: 8, out: 20 })(5), frameMap({ in: 5, out: 9 }, { in: 8, out: 8 })(6)], [8, 8]);
});

test('动作最大的一刻：整幅画面一起变暗（结尾淡出）不算动作', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-watch-fade-')), clip = path.join(dir, 'fade.mp4');
  try {
    // 方块匀速横穿画面，第 60 帧前后快了一段；第 104 帧起用 14 帧淡出到黑
    const made = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xdddddd:s=640x360:r=24:d=5', '-f', 'lavfi', '-i', 'color=c=0x203040:s=120x120:r=24:d=5',
      '-filter_complex', "[0][1]overlay=x='20+2*n+20*clip(n-56,0,8)':y=120,fade=t=out:s=104:n=14", '-frames:v', '120', clip], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const { all, between } = await frameChanges(exec, clip, dir), [s] = sheetPlan([{ id: 'S1', in: 0, out: 120 }], 24, f => all[f] ?? 0, [], between);
    // 快走的那一段一定取到；淡出那一段（第 104 帧起）哪一排都不取
    const middles = s.strips.map(x => x.frames[2]);
    assert.ok(middles.some(f => f >= 54 && f <= 66) && middles.every(f => f < 100), `取到了 ${middles}`);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('问哪几题：没给画风参照的不问画风那两道，只有一个镜头的不问「和前后镜头比」', () => {
  const asked = (styled, shots) => questionsFor({ styled, shots }).map(q => q.n);
  assert.deepEqual([asked(true, 2), asked(false, 2), asked(false, 1)], [[1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 5, 6, 8], [1, 2, 3, 4, 5, 6]]);
});

test('细节局部取画面里东西最多的一块，不取正中央的空地；没有原图大的整张放', { skip }, () => {
  const py = `import sys; sys.path.insert(0, 'tools')
from PIL import Image, ImageStat
from contact_sheet import detail_crop
im = Image.new('RGB', (640, 360), (230, 225, 210))
for y in range(250, 340):
    for x in range(20, 180): im.putpixel((x, y), (20, 60, 120) if (x // 3 + y // 3) % 2 else (240, 240, 240))
busy = ImageStat.Stat(detail_crop(Image, im, 200, 112).convert('L')).stddev[0]
plain = ImageStat.Stat(im.crop((220, 124, 420, 236)).convert('L')).stddev[0]
# 两边满是枝叶、主角在中间：取主角那一块
im = Image.new('RGB', (640, 360), (230, 225, 210))
for y in range(0, 360):
    for x in [*range(0, 150), *range(490, 640)]: im.putpixel((x, y), (60, 60, 60) if (x // 5 + y // 5) % 2 else (230, 230, 230))
for y in range(130, 230):
    for x in range(260, 380): im.putpixel((x, y), (200, 40, 30) if (x // 6 + y // 6) % 2 else (230, 225, 210))
hero = detail_crop(Image, im, 200, 112).convert('RGB').getcolors(9999)
print(round(busy), round(plain), sum(n for n, (r, g, b) in hero if r > 150 and g < 90), detail_crop(Image, im, 800, 450).size)`;
  const r = spawnSync(process.execPath, ['tools/env/py.mjs', '-c', py], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [busy, plain, hero, ...size] = r.stdout.trim().split(' ');
  assert.ok(Number(busy) > 60 && Number(plain) === 0, r.stdout);
  assert.ok(Number(hero) > 5000, `背景比主角花，也要取到主角：${r.stdout}`);
  assert.equal(size.join(' '), '(800, 450)');
});

test('那次运行换了帧率：帧号按作品自己的写，取帧时换算', () => {
  const v = runView({ id: 'f', fps: 24, raw: { shots: [{ id: 'S1', purpose: '说明' }] } }, { expected: { fps: 30, frames: 240, shots: [{ id: 'S1', in: 0, out: 60 }, { id: 'S2', in: 60, out: 240 }] } });
  assert.deepEqual([v.shots.map(s => [s.id, s.in, s.out, s.purpose]), v.at(48), v.from(60), v.at(999)], [[['S1', 0, 48, '说明'], ['S2', 48, 192, undefined]], 60, 48, 239]);
});

test('答卷：外面包了代码围栏、开头带文件头标记的也读得出来；码大小写都认', () => {
  const a = { shots: [{ id: 'S1', codes: { 'a.jpg': ' ab34' }, sees: 'x' }], retell: 'x', unclear: [] };
  assert.deepEqual(parseAnswers(`\uFEFF好的，填好了：\n\`\`\`json\n${JSON.stringify(a)}\n\`\`\`\n`), a);
  assert.equal(parseAnswers('第一遍答完了'), null);
  assert.deepEqual(checkFirst({ images: [{ shot: 'S1', file: 'a.jpg', code: 'AB34' }] }, a), []);
});

test('负责人的意见：时间、帧号、镜头、整片各记各的；超出片长、没有的镜头当场说', () => {
  const film = { fps: 24, frameCount: 2160, shots: [{ id: 'S01', in: 0, out: 1000 }, { id: 'S02', in: 1000, out: 2160 }] };
  const at = (text, over = {}) => placeIssues(parseIssues(text, { ...film, ...over }).items, film).map(({ problem, ...x }) => [problem, x]);
  for (const text of ['00:47 雾太浓', '00:47雾太浓', '0:47: 雾太浓', '00：47，雾太浓', '1128: 雾太浓', 'F1128: 雾太浓', '00:00:47:00 雾太浓']) assert.deepEqual(at(text), [['雾太浓', { frame: 1128, shot: 'S02' }]], text);
  assert.deepEqual(at('72: 雾太浓；S2: 天色太亮；配乐太吵；字幕：再大一点'), [
    ['雾太浓', { frame: 72, shot: 'S01' }], ['天色太亮', { shot: 'S02', frames: [1000, 2160] }], ['配乐太吵', { scope: 'film' }], ['字幕：再大一点', { scope: 'film' }]]);
  assert.deepEqual(at('00:01 糊', { fps: 30, frameCount: 2700, from: f => Math.round(f * 24 / 30) }), [['糊', { frame: 24, shot: 'S01' }]]);   // 看的那一版是 30 帧的
  assert.throws(() => at('02:00 雾太浓'), /超出片长（全片 90\.0 秒）/);
  assert.throws(() => at('S9: 太亮'), /没有镜头 S9/);
});

test('第一遍的材料里搜不到片名、目录名和镜头说明；没答完再打包还是同一份', { skip }, () => {
  const s = setup(), r = s.run(), w = s.good('watch');
  assert.match(w.dir, /^\.watch\/[0-9a-f]{8}\/first$/);
  assert.deepEqual([w.images, w.tokens, w.run], [4, 152000, r.id]);
  const files = fs.readdirSync(path.join(ROOT, w.dir)), text = ['task.md', 'answers.json'].map(f => fs.readFileSync(path.join(ROOT, w.dir, f), 'utf8')).join('\n');
  assert.deepEqual(files.sort(), ['01-S1.jpg', '02-S2.jpg', '03-S3-1.jpg', '03-S3-2.jpg', 'answers.json', 'task.md']);
  for (const word of ['红鞋', s.name, '照模版', r.id]) assert.ok(!`${files} ${text} ${w.prompt}`.includes(word), `第一遍的材料里有「${word}」`);
  assert.equal(s.good('watch').packet, w.packet);
  assert.match(runCli(['status', s.rel, '--json']).json.data.next, new RegExp(`等看片的代理答完：beiming film review answer .*${w.packet}/first/answers\\.json`));
});

test('答卷不合格逐条退回，没交第一遍拿不到第二遍；看完写成记录，材料收进运行目录，送审页跟着更新', { skip }, () => {
  const s = setup(), r = s.run();
  s.good('watch');
  const bad = s.refused('contract.answers-incomplete', 'answer', '--file', s.fill(r, 'first', a => { a.shots[1].codes['02-S2.jpg'] = 'ZZZZ'; a.shots[2].codes = {}; a.shots.shift(); }));
  for (const line of ['S1 没有答', '02-S2.jpg 的码不对：写的是 ZZZZ', '03-S3-1.jpg 的码没有抄', '03-S3-2.jpg 的码没有抄']) assert.ok(bad.message.includes(line), bad.message);
  const early = s.fill(r, 'first', a => { a.shots = SHOTS.map(({ id }) => ({ id, codes: {} })); a.format = 'beiming.watch/second@1'; });
  s.refused('contract.first-missing', 'answer', '--file', early);
  s.good('answer', '--file', s.fill(r, 'first', (a, st) => { a.format = 'beiming.watch/first@1'; for (const x of a.shots) x.codes = Object.fromEntries(st.images.filter(i => i.shot === x.id).map(i => [i.file, i.code])); a.shots.forEach(x => { x.sees = '看到了'; }); }));

  const { dir } = read(path.join(r.dir, 'work/watch.json')), task = fs.readFileSync(path.join(ROOT, dir, 'second/task.md'), 'utf8');
  assert.match(task, /### S2（第 1–59 帧，图 02-S2\.jpg）\n\n要拍的：第 2 镜照模版的画面走完/);
  assert.doesNotMatch(task, /7\. |9\. /, '动态预演画质从简，不问完成度和画法');
  assert.ok(!('rechecks' in read(path.join(ROOT, dir, 'second/answers.json'))), '没有要复查的毛病，就不出现那一栏');
  const second = s.refused('contract.answers-incomplete', 'answer', '--file', s.fill(r, 'second', a => { a.shots[0].answers[2] = '否'; a.shots[1].answers[4] = '大概'; s.say(a, 'S3', 4, { frame: undefined }); a.issues.push({ shot: 'S3', questions: [5], frame: 3, place: 'x', problem: 'x', should: 'x', certain: true }); a.verdict = ''; }));
  for (const line of ['S1 第 2 题答了「否」，issues 里没有对应的一条', 'S2 第 4 题答的是「大概」', 'issues 第 1 条（S3） 没写哪一帧', 'S3 第 5 题答的是「是」，issues 里却写了它的毛病', 'issues 第 2 条（S3） 写的第 3 帧不在这个镜头里（60–191）', '没有写结论']) assert.ok(second.message.includes(line), second.message);
  assert.ok(!fs.existsSync(path.join(s.dir, 'review')), '退回时不写记录');

  const done = s.good('answer', '--file', s.fill(r, 'second', a => { a.issues = []; a.top = ['S3 推近时镜头顿了一下']; for (const x of a.shots) for (const k of Object.keys(x.answers)) x.answers[k] = '是'; a.verdict = '先改再给人看'; s.say(a, 'S3', [5, 4]); s.say(a, 'S3', 2, { certain: '不确定' }); s.say(a, 'S2', 6, { frame: 30 }); a.shots[0].answers[5] = '看不清'; }));
  assert.deepEqual(done.issues.map(x => [x.id, x.priority, x.shot]), [['W1', 'P1', 'S3'], ['W2', 'P2', 'S3'], ['W3', 'P2', 'S2']]);
  assert.deepEqual(read(path.join(ROOT, done.record)).issues[0].questions, [4, 5], '一件事让两道题都答「否」，只记一条');
  assert.deepEqual(done.unsure, ['S1 第 5 题']);
  assert.deepEqual(done.top, ['S3 推近时镜头顿了一下'], '哪一题都装不下的毛病只写在这里，交卷后要说出来');
  assert.match(done.next, /^出样张给负责人看：.*\n等的时候先做：给 W1 一个着落/);
  assert.ok(!fs.existsSync(path.join(ROOT, dir)) && fs.existsSync(path.join(r.dir, 'watch', path.basename(dir), 'second/task.md')), '材料收进运行目录');
  const page = fs.readFileSync(path.join(r.dir, 'player.html'), 'utf8');
  for (const word of ['这是小样，不是成片', '看片代理看过这一版，结论：先改再给人看', '还没好的', '鞋跟没断', '看不清：', 'S3 推近时镜头顿了一下']) assert.ok(page.includes(word), `送审页里没有「${word}」`);
  const kept = path.join(r.dir, 'watch', path.basename(dir), 'second/answers.json');
  s.refused('contract.answers-closed', 'answer', '--file', kept);
  fs.writeFileSync(kept, JSON.stringify({ ...read(kept), packet: '00000000' }));
  s.refused('contract.answers-stale', 'answer', '--file', kept);
});

test('画风参照只收作品目录里的图：需求里写了却在外面的，提醒是哪张、拷进来；认可过的样张也不许指到外面，后来删掉的不算', { skip }, async () => {
  const s = setup(), secret = path.join(path.dirname(s.real), 'tmp-outside', 'secret.png'), brief = path.join(s.dir, 'brief.md');
  fs.mkdirSync(path.dirname(secret), { recursive: true });
  fs.writeFileSync(secret, '外面的');
  fs.writeFileSync(path.join(s.dir, 'ref.png'), '里面的');
  fs.writeFileSync(brief, fs.readFileSync(brief, 'utf8').replace('## 画风\n', `## 画风\n\n参考 ref.png 和 ${secret}\n`));
  const stills = s.run({ job: 'stills', at: [30] }), still = n => path.join(stills.dir, 'stills', n);
  fs.mkdirSync(still(''));
  for (const n of ['S2.png', 'gone.png']) fs.writeFileSync(still(n), '样张');
  // 样张这道闸没认可过：需求里列的图不许说成负责人认可的
  const second = run => { s.good('watch', '--run', run.id); s.good('answer', '--file', s.fill(run, 'first')); return fs.readFileSync(path.join(ROOT, read(path.join(run.dir, 'work/watch.json')).dir, 'second/task.md'), 'utf8'); };
  const before = second(s.run({ job: 'build' }));
  assert.match(before, /作品自己定的画风参考，第 7、9 题拿它比：style\/1\.png（上面写的 ref\.png）/);
  assert.match(second(s.run()), /上面写到的图片这次没有附/);
  assert.doesNotMatch(before, /认可过/);
  assert.match(before, /图上取到了那一刻却没看见，答「否」，certain 写 false；图上没取到那一刻.*答「看不清」/);
  let leaked = true;
  try { fs.symlinkSync(secret, still('leak.png')); } catch { leaked = false; /* Windows 没开权限时建不了软链 */ }
  assert.equal(runCli(['review', 'approve', 'look', s.rel, '--run', stills.id, '--quote', '就这个画风', ...SAID]).code, 0);

  await fsRetryRm(still('gone.png'), { force: true });
  const r = s.run({ job: 'build' }), { warnings } = s.review('watch', '--run', r.id).json;
  assert.deepEqual(warnings.map(x => x.code), ['style-ref-unusable']);
  assert.ok(warnings[0].message.includes(secret) && !warnings[0].message.includes('ref.png'), warnings[0].message);
  assert.match(warnings[0].message, /拷进作品目录/);
  assert.equal(warnings[0].message.includes('stills/leak.png'), leaked, '认可过的样张给不出去，也要说');
  assert.doesNotMatch(warnings[0].message, /gone\.png/, '删掉的本来就给不了，没有图可拷');
  s.good('answer', '--file', s.fill(r, 'first'));
  const home = path.join(ROOT, read(path.join(r.dir, 'work/watch.json')).dir, 'second'), style = path.join(home, 'style');
  assert.match(fs.readFileSync(path.join(home, 'task.md'), 'utf8'), /负责人认可过的样子，第 7、9 题拿它比：style\/1\.png\n\n作品自己定的画风参考，第 7、9 题拿它比：style\/2\.png/);
  assert.deepEqual(fs.readdirSync(style).map(f => fs.readFileSync(path.join(style, f), 'utf8')), ['样张', '里面的']);
});

test('标「改了」要有新画面：没重出、只改说明、拿工作版对动态预演都不收；声音只对说声音的毛病算数', { skip }, () => {
  const s = setup(), first = s.run();
  s.watch(first, a => { s.say(a, 'S2', 4, { frame: 30 }); s.say(a, 'S3', 3); s.say(a, 'S3', 4); });
  const fixed = (...ids) => ['settle', ids.join(','), '--as', 'fixed', '--note', '重做了'];
  s.refused('contract.settle-not-remade', ...fixed('W1'));
  s.run({ job: 'build', picture: { S2: 'b' } });
  assert.match(s.refused('contract.settle-not-remade', ...fixed('W1')).message, /工作版、正式版的画质和它不一样/);
  s.run();   // 重出了，什么都没变：只改镜头说明就是这样
  assert.match(s.refused('contract.settle-unchanged', ...fixed('W1')).hint, /只改镜头说明，或者只换个档位、编码、声音重出，都不算改/);
  s.run({ picture: { S3: 'b' }, sound: 'y' });
  s.refused('contract.settle-unchanged', ...fixed('W1'));   // 改的是别的镜头
  s.refused('contract.settle-unchanged', ...fixed('W3', 'W1'));
  assert.equal(fs.readdirSync(path.join(s.dir, 'review')).length, 1, '有一条不合格，就一条也不记');
  assert.deepEqual(s.good(...fixed('W3')).settles.map(x => x.changed), ['picture']);
  s.run({ sound: 'z' });
  assert.equal(s.good(...fixed('W2')).settles[0].changed, 'sound');
  s.refused('contract.settle-unchanged', ...fixed('W1'));
  assert.equal(s.good('settle', 'W1', '--as', 'not-a-problem', '--note', '断口在下一镜').next.includes('W1'), false);
});

test('只给还开着的毛病记着落：已经有着落的不再收，说清楚现在是什么状态；负责人改口说不改，随时记得上', { skip }, () => {
  const s = setup();
  s.watch(s.run(), a => { s.say(a, 'S3', 4); s.say(a, 'S2', 4, { frame: 30 }); s.say(a, 'S3', 8); });
  const settle = { fixed: id => [id, '--as', 'fixed', '--note', '重做了'], no: id => [id, '--as', 'not-a-problem', '--note', '故意的'], keep: id => [id, '--as', 'keep', '--quote', '那条不改了', ...SAID] };
  const closed = (id, state, ...as) => { for (const k of as) assert.ok(s.refused('contract.issue-closed', 'settle', ...settle[k](id)).message.includes(`${id} 已经有着落了：${state}`), `${id} ${k}`); };
  s.run({ picture: { S3: 'b' } });
  s.good('settle', ...settle.fixed('W1,W3'));   // 参考意见开着的也可以记
  s.good('settle', ...settle.no('W2'));
  s.run({ picture: { S2: 'c', S3: 'c' } });   // 又改过、又重出了，也不用再记一次
  for (const id of ['W1', 'W3']) closed(id, '改了，等确认', 'fixed', 'no');
  closed('W2', '解释过，不是毛病', 'fixed', 'no');
  s.good('settle', ...settle.keep('W1,W2'));
  for (const id of ['W1', 'W2']) closed(id, '负责人说不改', 'fixed', 'no', 'keep');
});

test('任务里列过的旧毛病：写明答题时不算它，忘了的，退回时说清改哪边；小样那一行写由看片把关、看过没有', { skip }, () => {
  const s = setup(), first = s.run(), row = () => runCli(['status', s.rel]).stdout.split('\n').find(l => l.includes('动态预演'));
  const task = (r, stage) => fs.readFileSync(path.join(ROOT, read(path.join(r.dir, 'work/watch.json')).dir, stage, 'task.md'), 'utf8');
  assert.match(row(), /看片把关 +还没有人看过/);
  s.watch(first, a => s.say(a, 'S3', 4));
  assert.match(row(), /看片把关 +有人看过/);
  s.good('settle', 'W1', '--as', 'not-a-problem', '--note', '断口在下一镜');
  const next = s.run({ picture: { S2: 'b' } });
  s.good('watch', '--run', next.id);
  assert.match(task(next, 'first'), /画面底边要是有一条带刻度的线，那是试看版用来标时间的/);
  s.good('answer', '--file', s.fill(next, 'first'));
  assert.match(task(next, 'second'), /已经有结论的，不用再提\n\n逐镜答题时不算它们：那一题只有这里的毛病，就答「是」/);
  assert.match(s.refused('contract.answers-incomplete', 'answer', '--file', s.fill(next, 'second', a => { a.shots[2].answers[4] = '否'; })).message, /只有任务里列过的旧毛病，就改答「是」/);
  const final = s.run({ job: 'build', final: true });
  s.good('watch', '--run', final.id);
  assert.doesNotMatch(task(final, 'first'), /刻度/, '正式版上没有那条线，有了就是毛病');
  assert.equal(runCli(['review', 'reject', 'animatic', s.rel, '--quote', '第三镜太暗', '--issues', 'S3: 太暗', ...SAID]).code, 0);
  assert.match(row(), /「第三镜太暗」/, '负责人自己说过话的，照旧显示他的话');
  assert.doesNotMatch(row(), /看片把关/);
});

test('换个档位、编码、声音重出一版不能当「改了」的凭据；那一版带了选项，重出也要带', { skip }, () => {
  const fixed = ['settle', 'W1', '--as', 'fixed', '--note', '重做了'];
  const s = setup();
  s.watch(s.run({ job: 'build' }), a => s.say(a, 'S3', 4));
  for (const options of [['--profile', 'uhd-2160p24'], ['--profile', 'master-1080p24'], ['--encoder=nvenc'], ['--audio', 'none']]) {
    s.run({ job: 'build', picture: { S3: 'b' }, sound: 'y', options });
    assert.match(s.refused('contract.settle-not-remade', ...fixed).message, /出片选项不一样/, options.join(' '));
  }

  const t = setup();
  t.watch(t.run({ job: 'build', options: ['--mode', 'fast'] }), a => t.say(a, 'S3', 4));
  t.run({ job: 'build', picture: { S3: 'b' } });
  assert.match(t.refused('contract.settle-not-remade', ...fixed).hint, /：beiming film build \S+ --mode fast$/);
  assert.match(runCli(['status', t.rel, '--json']).json.data.next, /改好的先重出（beiming film build \S+ --mode fast）/);
  t.run({ job: 'build', picture: { S3: 'b' }, options: ['--mode', 'fast'] });
  assert.equal(t.good(...fixed).settles[0].changed, 'picture');
});

test('只单独渲几帧、样张里没有那一镜或不是同样几帧，都不能当「改了」的凭据', { skip }, () => {
  const s = setup(), fixed = id => ['settle', id, '--as', 'fixed', '--note', '重做了'];
  s.watch(s.run({ job: 'build' }), a => s.say(a, 'S3', 4));
  s.run({ job: 'render', picture: { S3: 'b' } });
  assert.match(s.refused('contract.settle-not-remade', ...fixed('W1')).message, /还没有重出过工作版/);
  const seen = s.run({ job: 'stills', options: ['--frames', '30,100'], at: [30, 100] });
  assert.equal(runCli(['review', 'reject', 'look', s.rel, '--run', seen.id, '--quote', '第三镜太暗', '--issues', 'S3: 太暗', ...SAID]).code, 0);
  s.run({ job: 'stills', picture: { S3: 'b' }, at: [30] });
  assert.match(s.refused('contract.settle-not-remade', ...fixed('H1')).message, /还没有重出过有 S3 的样张/);
  s.run({ job: 'stills', picture: { S3: 'b' }, at: [30, 120] });
  const other = s.refused('contract.settle-not-remade', ...fixed('H1'));
  assert.match(other.message, /挑的不是同样几帧/);
  assert.match(other.hint, /：beiming film stills \S+ --frames "30,100"$/);
  s.run({ job: 'stills', picture: { S3: 'b' }, at: [30, 100] });
  assert.equal(s.good(...fixed('H1')).settles[0].changed, 'picture');
});

test('和原来那一版没法比的，照写的记，但要先有人看过才放行：片子自己换了档位、那一版删掉了，都是', { skip }, async () => {
  for (const [what, over, answer, state] of [['换了档位', { profile: 'master-1080p24' }, '看不出区别', 'open'], ['删掉了', {}, '否', 'verified']]) {
    const s = setup(), first = s.run({ job: 'build' });
    s.watch(first, a => s.say(a, 'S3', 4));
    if (what === '删掉了') await fsRetryRm(first.dir, { recursive: true });
    const now = s.run({ job: 'build', ...over });
    assert.equal(s.good('settle', 'W1', '--as', 'fixed', '--note', '重做了').settles[0].changed, 'unknown', what);
    const flow = () => runCli(['status', s.rel, '--json']).json.data.flow;
    assert.match(flow().blocks.final.message, /1 条毛病说改了，但没法和原来那一版比，要先有人看过；样张[^\n]*\n {2}W1 /, what);
    assert.match(flow().next, new RegExp(`review watch \\S+ --run ${now.id}`), what);
    assert.match(fs.readFileSync(path.join(now.dir, 'player.html'), 'utf8'), /和原来那一版没法比，程序没核对过是不是真的变了/, what);
    s.watch(now, a => { Object.assign(a.rechecks[0], { answer, why: '两边一样' }); });
    assert.equal(flow().issues[0].state, state, what);
  }
});

test('那一版的运行记录在、却坏了：说清楚坏的是哪个文件，不当成没法比放过去', { skip }, () => {
  const s = setup(), first = s.run();
  s.watch(first, a => s.say(a, 'S3', 4));
  const seen = s.run({ job: 'stills', at: [100] });
  assert.equal(runCli(['review', 'reject', 'look', s.rel, '--run', seen.id, '--quote', '第三镜太暗', '--issues', 'S3: 太暗', ...SAID]).code, 0);
  const again = s.run({ picture: { S3: 'b' } });
  s.run({ job: 'stills', picture: { S3: 'b' }, at: [100] });
  for (const [id, r, name, hollow] of [['W1', first, 'run.json', '[]'], ['W1', again, 'run.json', '{}'], ['H1', seen, 'frames.json', '{"frames":[{}]}']]) {
    const file = path.join(r.dir, name), was = fs.readFileSync(file, 'utf8');
    for (const text of [was.slice(0, 9), hollow]) {   // 写到一半断了的；读得出、里面却空了的
      fs.writeFileSync(file, text);
      const { message } = s.refused('contract.run-record-broken', 'settle', id, '--as', 'fixed', '--note', '重做了');
      assert.ok(message.includes(`${r.id}/${name} 坏了`), message);
    }
    fs.writeFileSync(file, was);
  }
  // 出片命令写的记录有结果、却没有镜头表：是坏了，不因为它写着命令就放过
  const whole = path.join(again.dir, 'run.json'), was = fs.readFileSync(whole, 'utf8');
  fs.writeFileSync(whole, JSON.stringify({ ...JSON.parse(was), command: 'film build', expected: {} }));
  assert.match(s.refused('contract.run-record-broken', 'settle', 'W1', '--as', 'fixed', '--note', '重做了').message, /run\.json 坏了/);
  fs.writeFileSync(whole, was);
  // 直接敲底层渲染命令调过画面，那份记录本来就没有镜头表：不是坏了
  const hand = path.join(s.real, 'out/20261228-180000-abcdef12');
  fs.mkdirSync(hand);
  fs.writeFileSync(path.join(hand, 'run.json'), JSON.stringify({ kind: 'render-run', command: 'engine/render/film.mjs', status: 'passed', expected: { frames: 192 } }));
  assert.deepEqual(s.good('settle', 'W1,H1', '--as', 'fixed', '--note', '重做了').settles.map(x => x.changed), ['picture', 'picture'], '修好就能记');
});

test('看片登记缺了字段，当没打包过：看状态、交答卷都照常说下一步，再打包就好', { skip }, async () => {
  const s = setup(), r = s.run(), file = path.join(r.dir, 'work/watch.json');
  s.good('watch');
  const had = read(file), answers = s.fill(r, 'first');
  assert.deepEqual(readWatch(r.dir), had);
  const later = { ...had, stage: 'second', first: { shots: [], retell: '讲了一遍', unclear: [] }, second: { asked: [], rechecks: [], gone: [] } };
  fs.writeFileSync(file, JSON.stringify(later));
  assert.deepEqual(readWatch(r.dir), later);
  const lost = (s, k) => [k, { ...s, [k]: undefined }], inner = ['first', 'second'].flatMap(at => Object.keys(later[at]).map(k => [`${at}.${k}`, { ...later, [at]: { ...later[at], [k]: undefined } }]));
  for (const [what, state] of [...['packet', 'dir', 'run', 'kind', 'stage', 'images'].map(k => lost(had, k)), ...['images', 'first', 'second'].map(k => lost(later, k)), ...inner, ['第三遍', { ...had, stage: '第三遍' }]]) {
    fs.writeFileSync(file, JSON.stringify(state));
    assert.equal(readWatch(r.dir), null, `少了 ${what}`);
  }
  for (const text of ['', '[]', 'null']) { fs.writeFileSync(file, text); assert.equal(readWatch(r.dir), null, text); }
  assert.match(runCli(['status', s.rel, '--json']).json.data.next, /这一版小样没有人看过，另找一个没参与制作的代理看片/);
  assert.match(s.refused('contract.answers-stale', 'answer', '--file', answers).hint, /review watch/);
  assert.notEqual(s.good('watch').packet, had.packet);
  await fsRetryRm(path.join(ROOT, had.dir), { recursive: true, force: true });   // 登记换成新的了，原来那份材料收尾时认不出来
});

test('返修到头：正式版看过三次还没确认改好的，只认负责人的话；负责人没说到的那几条，之后也不能由助手说不是毛病', { skip }, () => {
  const s = setup();
  for (let i = 0; i < 3; i++) s.watch(s.run({ job: 'build', final: true }), a => { if (i === 2) { s.say(a, 'S3', 4); s.say(a, 'S2', 4, { frame: 30 }); } });
  s.run({ job: 'build', picture: { S2: 'b', S3: 'b' } });
  for (const as of ['not-a-problem', 'fixed']) assert.match(s.refused('contract.settle-human', 'settle', 'W1', '--as', as, '--note', '故意的').message, /正式版看了 3 次，W1 还没确认改好，要负责人定/);
  s.good('settle', 'W1', '--as', 'keep', '--quote', '那条不改，出吧', ...SAID);
  assert.match(s.refused('contract.settle-human', 'settle', 'W2', '--as', 'not-a-problem', '--note', '故意的').message, /W2 列给负责人定过，负责人没说不改/);
  assert.equal(s.good('settle', 'W2', '--as', 'fixed', '--note', '重做了').settles[0].changed, 'picture');
});

test('送审页和看状态一个口径：成片一个字节没变的重出版，上一版的看片接着算；变了就不算', { skip }, () => {
  const s = setup(), [first, other, same] = [1, 2, 3].map(() => s.run({ job: 'build', final: true }));   // 假片子隔一次一样
  const head = r => reviewPanel(loadFilm(s.rel), { dir: r.dir, run: read(path.join(r.dir, 'run.json')) }, path.join(s.real, 'out')).head.map(x => x.text).join('\n');
  assert.match(head(first), /这一版还没有人看过/);
  s.watch(first);
  for (const r of [first, same]) assert.match(head(r), /^看片代理看过这一版/);
  assert.match(head(other), /这一版还没有人看过/);
});

test('不写 --run 时看和现在镜头表对得上的那一版；帧率不同的说清楚是帧率', { skip }, () => {
  const s = setup(), first = s.run(), other = s.run({ job: 'build', options: ['--profile', 'vertical-1080x1920-30'], size: [1080, 1920], fps: 30 });
  assert.match(s.refused('contract.watch-outdated', 'watch', '--run', other.id).message, /是每秒 30 帧，这部片是每秒 24 帧/);
  assert.equal(s.good('watch').run, first.id);
  s.good('answer', '--file', s.fill(first, 'first', a => { a.watcher = 7; }));   // 名字填成数字也收得下
  assert.equal(read(path.join(ROOT, s.good('answer', '--file', s.fill(first, 'second')).record)).reviewer.name, '7');
});

test('负责人的意见：整片的列在最上面；不能说「不是毛病」，画面声音都没动不收；松口要有原话', { skip }, () => {
  const s = setup(), first = s.run();
  s.watch(first);
  const said = runCli(['review', 'reject', 'animatic', s.rel, '--quote', '配乐太吵，第三镜太暗', '--issues', '配乐太吵；S3: 太暗', ...SAID, '--json']);
  assert.deepEqual(said.json.data.issues.map(x => [x.id, x.scope ?? x.shot]), [['H1', 'film'], ['H2', 'S3']]);
  s.refused('contract.settle-human', 'settle', 'H1', '--as', 'not-a-problem', '--note', '故意的');
  s.run();
  assert.match(s.refused('contract.settle-unchanged', 'settle', 'H1', '--as', 'fixed', '--note', '调低了').message, /整片的画面和声音都和提毛病那一版一模一样/);
  const third = s.run({ sound: 'y' });
  assert.equal(s.good('settle', 'H1', '--as', 'fixed', '--note', '配乐压低三成').settles[0].changed, 'sound');
  const page = fs.readFileSync(path.join(third.dir, 'player.html'), 'utf8');
  assert.match(page, /"groups": \[\{"title": "请你确认：改过了，要你自己看、自己听", "items": \[\{"id": "H1", "where": "整片"/);
  assert.match(page, /怎么改的：配乐压低三成（画面一帧没变，只有声音变了）/, '只动了声音要写明，提的是画面时负责人一眼看得出没改到');
  s.refused('usage.bad-usage', 'settle', 'H2', '--as', 'keep');
  s.good('settle', 'H2', '--as', 'keep', '--quote', '那条不改了', ...SAID);
  assert.equal(runCli(['status', s.rel, '--json']).json.data.flow.open.length, 0);
  const waived = runCli(['review', 'waive', 'look', s.rel, '--reason', '沿用上一部的画风', '--quote', '这部不用看样张', ...SAID, '--json']).json.data;
  assert.match(waived.next, /^正式出片：/);
  assert.equal(waived.next, runCli(['status', s.rel, '--json']).json.data.next);
  const row = runCli(['stats', path.dirname(s.real), '--json']).json.data.films.find(f => f.dir === s.name);
  assert.deepEqual([row.reviews, row.watches, row.settles], [2, 1, 2], '片型表里看片、记着落单独数，不撑大审片记录');
});

test('复看：新旧两版左右并排；看不出区别就重新打开，再说改了要和这一版不一样；第二次提的参考意见换掉第一次的', { skip }, () => {
  const s = setup();
  const first = s.run();
  s.watch(first, a => { s.say(a, 'S3', 4); s.say(a, 'S3', 8); });
  const second = s.run({ picture: { S3: 'b' } });
  s.good('settle', 'W1', '--as', 'fixed', '--note', '重做断口');
  s.good('watch');
  s.good('answer', '--file', s.fill(second, 'first'));
  const st = read(path.join(second.dir, 'work/watch.json')), [pair] = st.second.rechecks;
  assert.equal(pair.file, 'pairs/W1.jpg');
  assert.ok(fs.existsSync(path.join(ROOT, st.dir, 'second', pair.file)));
  const asked = fs.readFileSync(path.join(ROOT, st.dir, 'second/task.md'), 'utf8');
  assert.doesNotMatch(asked, /新|旧图|改过的那/, '不说哪边是新的');
  assert.match(asked, /\n- W1（S3）：/, '图上印着帧号，题目里再写原来是第几帧，就认得出哪边是旧的');
  assert.match(asked, /这里列着的不用再写进 issues，逐镜答题时也不算它们/);
  assert.match(s.refused('contract.answers-incomplete', 'answer', '--file', s.fill(second, 'second', a => { a.shots[2].answers[4] = '否'; })).message, /只有任务里列过的旧毛病，就改答「是」/);
  assert.match(s.refused('contract.answers-incomplete', 'answer', '--file', s.fill(second, 'second', a => { a.rechecks[0].answer = '看不出区别'; })).message, /W1 答了「看不出区别」，没写为什么/);
  const done = s.good('answer', '--file', s.fill(second, 'second', a => { Object.assign(a.rechecks[0], { answer: '看不出区别', why: '两边的断口一样毛' }); }));
  assert.deepEqual(done.rechecks, [{ id: 'W1', ok: false, how: '修前修后并排', why: '两边的断口一样毛' }]);
  assert.match(runCli(['status', s.rel]).stdout, /W1 .*改过以后再看：两边的断口一样毛/, '状态里说得出为什么没算改好');
  // 并排图左右随机，送审页上写「修前」「修后」的不能写反：两张各自像哪一次出的片
  const looks = [first, second].map(({ dir }) => { const f = path.join(dir, 'look.png'); assert.ok(ok(ffmpeg, ['-v', 'error', '-ss', '4', '-i', path.join(dir, 'animatic.mp4'), '-frames:v', '1', f])); return f; });
  const near = spawnSync(process.execPath, ['tools/env/py.mjs', '-c', 'import sys; from PIL import Image, ImageChops, ImageStat; small = lambda f, box: Image.open(f).convert("RGB").crop(box).resize((40, 22)); a = [small(f, (0, 0, 320, 180)) for f in sys.argv[1:3]]; print(*[min((0, 1), key=lambda k: sum(ImageStat.Stat(ImageChops.difference(a[k], small(f, (0, 0, 800, 450)))).mean)) for f in sys.argv[3:]])', ...looks, ...pairPage(second.dir, 'W1')], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(near.stdout.trim(), '0 1', near.stderr);
  assert.match(done.next, /给 W1 一个着落/);
  assert.match(s.refused('contract.settle-not-remade', 'settle', 'W1', '--as', 'fixed', '--note', '再看看').message, /上次说改好了，看动态预演 .* 时还没好/);
  const flow = () => Object.fromEntries(runCli(['status', s.rel, '--json']).json.data.flow.issues.map(x => [x.id, x.state]));
  assert.deepEqual(flow(), { W1: 'open', W2: 'replaced' });
  assert.match(s.refused('contract.settle-human', 'settle', 'W1', '--as', 'not-a-problem', '--note', '看不出来').message, /说过改了，再看还是没好/);
  assert.doesNotMatch(done.next, /not-a-problem/);
  const third = s.run({ picture: { S3: 'c' } });
  s.good('settle', 'W1', '--as', 'fixed', '--note', '断面露出来了');
  s.watch(third);
  assert.equal(flow().W1, 'verified');
  assert.match(fs.readFileSync(path.join(third.dir, 'player.html'), 'utf8'), /"before": "data:image\/jpeg;base64,[^"]+", "after": "data:image\/jpeg;base64,[^"]+", "caption": "W1 {2}S3 第 100 帧 {2}画面中间：鞋跟没断。看片代理认为改好了"/);
  // 负责人提的，看片代理确认改好以后照样列在送审页上：负责人打开要找得到自己提过的
  assert.equal(runCli(['review', 'reject', 'animatic', s.rel, '--quote', '第三镜太暗', '--issues', 'S3: 太暗', ...SAID]).code, 0);
  const fourth = s.run({ picture: { S3: 'd' } });
  s.good('settle', 'H1', '--as', 'fixed', '--note', '补了一盏灯');
  s.watch(fourth);
  assert.match(fs.readFileSync(path.join(fourth.dir, 'player.html'), 'utf8'), /"title": "你提过的，改好了", "items": \[\{"id": "H1"[^\]]*怎么改的：补了一盏灯。看片代理比过修前修后，认为改好了/);
});

test('老作品用不上这三个动作，说清楚照原来的规矩走', { skip }, () => {
  const s = setup();
  withoutFlow(s.dir);
  for (const args of [['watch'], ['answer', '--file', 'x'], ['settle', 'W1', '--as', 'fixed', '--note', 'x']]) assert.match(s.refused('usage.bad-usage', ...args).message, /没有走看片流程/);
});
