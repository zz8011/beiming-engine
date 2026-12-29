// tools/new-film.mjs 的测试：在临时沙盒（复制 tools/new-film.mjs 与它引用的模块、routes、fonts、package.json；共享图用链接）里跑，
// 不碰真实仓库的 films/。覆盖：演练不写盘、v2 film.json（镜头表、海报帧、兼容镜像、稳定排版）、点文件、JSX 花括号、
// 下一步命令、占位符残留、档位与帧率换算、重复生成、字体许可、暂存目录里的校验（不过不落盘）、写盘失败不留残留；
// 仓库里已有作品描述校验器 engine/production/film.js 时，三条路线各生成一部并用它复核（联调）。
//   node --test tests/cli/new-film.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatFilmJson } from '../../tools/lib/filmspec.mjs';
import { PURPOSE_PLACEHOLDER as purpose, briefProblems, purposeProblems } from '../../engine/production/brief.js';
// 有校验器启动的墙钟上界（< 15 秒）：不和别的测试同时跑，在所有并发测试之后单独跑（tools/run-tests.mjs 的串行阶段）
export const BEIMING_TEST_SERIAL = '校验器启动的墙钟上界（< 15 秒）';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function sandbox({ withEngine = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-newfilm-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'tools/new-film.mjs'), path.join(dir, 'tools/new-film.mjs'));
  fs.cpSync(path.join(ROOT, 'tools/lib'), path.join(dir, 'tools/lib'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'core/foundation'), path.join(dir, 'core/foundation'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'engine/production/route-registry.mjs'), path.join(dir, 'engine/production/route-registry.mjs'));
  fs.cpSync(path.join(ROOT, 'engine/production/profiles.mjs'), path.join(dir, 'engine/production/profiles.mjs'));
  fs.cpSync(path.join(ROOT, 'routes'), path.join(dir, 'routes'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'fonts'), path.join(dir, 'fonts'), { recursive: true });
  for (const f of ['engine/production/brief.js', 'tools/env/lib/pkg.mjs', 'tools/plates/fetch.mjs', 'tools/fonts', 'engine/native/cli.mjs', 'engine/assets', 'engine/style/beiming-original.v1.json']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  // 共享图（底板、画风参考图）用目录链接，免得测试去联网取（Windows 上 junction 不要管理员权限）
  for (const d of ['assets', 'media']) fs.symlinkSync(path.join(ROOT, d), path.join(dir, d), 'junction');
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  if (withEngine) {
    // 联调：真实的引擎目录（含作品描述包）复制进来
    fs.cpSync(path.join(ROOT, 'engine'), path.join(dir, 'engine'), { recursive: true });
  } else {
    const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/routes.json'), 'utf8'));
    for (const r of Object.values(reg.renderers)) {
      const target = path.join(dir, ...r.entry.split('/'));
      if (/\.(mjs|js)$/.test(r.entry)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '// 沙盒占位：注册表要求渲染器入口存在\nexport {};\n');
      } else {
        fs.mkdirSync(target, { recursive: true });
      }
    }
  }
  if (!fs.existsSync(path.join(dir, 'routes/d-pathtrace/template/film.json'))) {
    fs.mkdirSync(path.join(dir, 'routes/d-pathtrace/template'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'routes/d-pathtrace/README.md'), '# D · 北冥光追 · 物理路径追踪\n');
    fs.writeFileSync(path.join(dir, 'routes/d-pathtrace/template/film.json'), formatFilmJson({
      schemaVersion: 2, id: '{{NAME}}', title: '{{TITLE}}', route: 'd', backend: 'pathtrace', entry: 'scene.ts',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 72 },
      shots: [{ id: 'S01', in: 0, out: 36 }, { id: 'S02', in: 36, out: 72 }],
      events: [{ id: 'reveal-lock', frame: 40, shot: 'S02', audio: 'reveal-lock', visual: '铭牌落定' }],
      audio: { mode: 'script', script: 'mix.py' }, deliveries: ['web-1080p24'],
      pathtrace: { preset: 'cinematic', spp: 24, animaticSpp: 4, denoise: 'auto', seed: 2026, shotSpp: { S02: 48 }, overlay: 'none' },
      credits: [{ what: '路径追踪运行时（ThreeRT）', owner: 'meshy-dev / ThreeRT contributors', license: 'MIT', source: 'https://github.com/meshy-dev/ThreeRT' }],
      aigc: { contains: false, note: '纯程序化三维几何与合成声音，不含 AI 生成内容' },
    }));
    fs.writeFileSync(path.join(dir, 'routes/d-pathtrace/template/scene.ts'), '// {{TITLE}}\nexport default {};\n');
    fs.writeFileSync(path.join(dir, 'routes/d-pathtrace/template/mix.py'), '# audio\n');
    fs.writeFileSync(path.join(dir, 'routes/d-pathtrace/template/README.md'), '# {{TITLE}}\n');
  }
  return dir;
}

function newFilm(dir, args, env = {}) {
  const r = spawnSync(process.execPath, [path.join(dir, 'tools/new-film.mjs'), ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });
  let json = null;
  if (args.includes('--json')) json = JSON.parse(r.stdout);
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}

const listFilms = dir => (fs.existsSync(path.join(dir, 'films')) ? fs.readdirSync(path.join(dir, 'films')) : null);
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));

/** 假的作品描述校验器：按 P05 的 --json 信封输出（结果在 result.diagnostics），退出码由脚本决定。 */
function fakeValidator(dir, { exit, diagnostics = [], raw = null }) {
  const v = path.join(dir, 'engine/production/film.js');
  fs.mkdirSync(path.dirname(v), { recursive: true });
  const body = raw ?? `const target = process.argv[3];
const diags = ${JSON.stringify(diagnostics)}.map(d => ({ ...d, message: d.message.replace('<目录>', target) }));
diags.push({ level: 'warning', code: 'id-dir-mismatch', path: 'id', message: '暂存目录名带来的提示' });
if (process.argv[2] !== 'check' || !process.argv.includes('--json')) process.exit(2);
const fs = await import('node:fs');
if (!fs.existsSync(target + '/film.json')) process.exit(1);
process.stdout.write(JSON.stringify({ ok: ${exit === 0}, exitCode: ${exit}, command: 'film.js check', error: ${exit === 0 ? 'null' : "{ code: 'contract', message: diags[0]?.message ?? 'x', hint: '' }"}, outputs: [], runJson: null, warnings: [], result: { diagnostics: diags } }));
process.exit(${exit});
`;
  fs.writeFileSync(v, body);
}

test('--help 退出 0、打印路线清单、什么都不写', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /a {2}A · 北冥风格路线 · WebGL 三渲二/);
  assert.match(r.out, /--dry-run/);
  assert.equal(listFilms(dir), null);
});

test('--dry-run --json：退出 0、不写盘、给出文件清单、v2 film.json 与下一步', () => {
  const dir = sandbox();
  fakeValidator(dir, { exit: 0 });
  const r = newFilm(dir, ['b', 't8', '--title', '试映', '--json', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.equal(listFilms(dir), null, '演练不能建 films/');
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.outputs, []);
  const files = r.json.data.files.map(f => f.path);
  assert.ok(files.includes('films/t8/.gitignore') && !files.includes('films/t8/gitignore.txt'), '模版的 gitignore.txt 写成作品的 .gitignore');
  assert.ok(files.every(f => !f.includes('/media/') && !f.includes('/out/')));
  const fj = r.json.data.filmJson;
  assert.equal(fj.schemaVersion, 2);
  assert.equal(fj.id, 't8');
  assert.equal(fj.title, '试映');
  assert.equal(fj.route, 'b');
  assert.equal(fj.backend, 'native', 'B 的 backend 与作品描述包同口径');
  assert.deepEqual(fj.output, { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 108 }, 'B 模版 4.5 秒');
  assert.deepEqual(fj.shots, [{ id: 'S1', in: 0, out: 108, purpose }], 'B 模版的 S1 覆盖整片');
  assert.deepEqual(fj.events.map(e => [e.id, e.frame, e.shot]), [['title', 30, 'S1']], '片名落定的事件原样带过来');
  assert.deepEqual(fj.audio, { mode: 'native' }, 'B 的声音由 native.audio 准备');
  assert.deepEqual(fj.gates, { look: 'required', animatic: 'required', final: 'required' });
  assert.equal(fj.aigc.contains, true);
  assert.equal(fj.native.output, undefined, '产物统一写进 <作品>/out/<run-id>/，不再写 native.output');
  assert.equal(fj.next, undefined, '生成的 film.json 不保留 next');
  assert.match(r.json.data.flow.next, /^把 brief\.md 和 film\.json 里每个镜头的 purpose 写清楚/, '下一步先写清楚要做什么');
  assert.deepEqual(r.json.data.next[0].argv, ['beiming', 'b', 'prepare', 'films/t8'], 'B 的第一步准备是 prepare');
  assert.equal(r.json.data.validation.status, 'skipped', '演练不调用校验器');
});

test('正式生成 A：v2 + 两镜头 + 事件 + 画风 + 文字与字体、稳定排版、占位符替换、没有暂存目录残留', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['a', 'dawn', '--title', '破晓', '--json']);
  assert.equal(r.code, 0, r.err);
  const d = path.join(dir, 'films/dawn');
  const text = fs.readFileSync(path.join(d, 'film.json'), 'utf8');
  const fj = JSON.parse(text);
  assert.equal(text, formatFilmJson(fj), '按稳定排版写');
  assert.deepEqual(fj.output, { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 192 });
  assert.equal(fj.backend, 'three');
  assert.deepEqual(fj.shots.map(s => [s.id, s.in, s.out]), [['S1', 0, 72], ['S2', 72, 192]]);
  assert.deepEqual(fj.events.map(e => [e.id, e.shot]), [['sun-break', 'S2'], ['title-in', 'S2']]);
  assert.equal(fj.style.id, 'beiming-original', 'A 路线必须写 style');
  assert.equal(fj.texts.find(t => t.id === 'title').text, '破晓', '片名占位符替换');
  assert.match(fs.readFileSync(path.join(d, 'README.md'), 'utf8'), /^# 破晓/);
  assert.equal(fj.flow, 1, '新片走看片流程');
  assert.equal(fj.docs.brief, 'brief.md');
  assert.equal(briefProblems(fs.readFileSync(path.join(d, 'brief.md'), 'utf8')).length, 6, '需求文件六节都是占位话，原样留着算没写');
  assert.deepEqual(purposeProblems(fj.shots).map(x => x.shot), ['S1', 'S2'], '每个镜头的说明都是占位话');
  for (const f of ['main.js', 'sound.py', 'index.html']) assert.doesNotMatch(fs.readFileSync(path.join(d, f), 'utf8'), /\{\{[A-Z_]+\}\}/, f);
  assert.deepEqual(listFilms(dir), ['dawn'], '不留 .new-* 暂存目录');
  assert.equal(r.json.outputs.length, r.json.data.files.length);
  assert.ok(r.json.outputs.find(o => o.path === 'films/dawn/film.json').kind === 'film-json');
  assert.deepEqual(r.json.data.next.slice(0, 2).map(s => s.display), ['beiming fonts fetch --only ma-shan-zheng,noto-sans-sc', 'beiming fonts subset films/dawn'], '先取字体，再按本片文字生成子集');
});

test('C：模版的 posterFrame（帧）与 cuecheck 原样带过来，不出现 v1 的 poster（秒）', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['c', 'ink', '--json']);
  assert.equal(r.code, 0, r.err);
  const fj = readJson(path.join(dir, 'films/ink/film.json'));
  assert.deepEqual(fj.shots, [{ id: 'S1', in: 0, out: 192, evaluation: 'absolute', purpose }]);
  assert.equal(fj.poster, undefined);
  assert.equal(fj.posterFrame, 180, '模版写的是第 180 帧（8 秒 192 帧的片子）');
  assert.deepEqual(fj.cuecheck, { grid: 2, tolMs: 0.5 });
  assert.equal(fj.backend, 'canvas');
  assert.deepEqual(fj.audio, { mode: 'script', script: 'mix.py', targetLUFS: -14, truePeakDbTP: -1 });
});

test('正式生成 D：片名字体写在 film.json 里，第一步是取这款字体', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['d', 'forge', '--title', '破晓', '--json']);
  assert.equal(r.code, 0, r.err);
  const [font] = readJson(path.join(dir, 'films/forge/film.json')).fonts;
  assert.ok(font.family && font.source, JSON.stringify(font));
  assert.equal(r.json.data.next[0].display, `beiming fonts fetch --only ${font.source}`);
});

test('片名带间隔号：A、C 的毛笔字体没有「·」，画面上写「•」；film.json 的 title 和 B、D 的画面保持原样', () => {
  const dir = sandbox(), title = '北冥·序章 2';
  for (const route of ['a', 'b', 'c', 'd']) {
    const r = newFilm(dir, [route, `dot-${route}`, '--title', title, '--json']);
    assert.equal(r.code, 0, r.err);
  }
  const text = (route, f) => fs.readFileSync(path.join(dir, `films/dot-${route}`, f), 'utf8');
  for (const route of ['a', 'b', 'c', 'd']) assert.equal(JSON.parse(text(route, 'film.json')).title, title);   // D 的画面直接用 film.json 的 title
  assert.equal(JSON.parse(text('a', 'film.json')).texts.find(t => t.id === 'title').text, '北冥•序章 2');
  assert.match(text('c', 'film.js'), /TITLE = '北冥•序章 2'/);
  assert.match(text('b', 'film.tsx'), /TITLE = '北冥·序章 2'/);
});

test('重复生成退出 2 且不动已有目录', () => {
  const dir = sandbox();
  assert.equal(newFilm(dir, ['c', 'ink']).code, 0);
  const before = fs.readFileSync(path.join(dir, 'films/ink/film.json'), 'utf8');
  const r = newFilm(dir, ['c', 'ink', '--title', '别的', '--json']);
  assert.equal(r.code, 2);
  assert.equal(r.json.error.code, 'usage.exists');
  assert.equal(fs.readFileSync(path.join(dir, 'films/ink/film.json'), 'utf8'), before);
});

test('B 模版的 JSX 花括号原样保留，{{TITLE}} 被替换', () => {
  const dir = sandbox();
  assert.equal(newFilm(dir, ['b', 'buoy', '--title', '浮标']).code, 0);
  const tsx = fs.readFileSync(path.join(dir, 'films/buoy/film.tsx'), 'utf8');
  assert.match(tsx, /style=\{\{ background: P\.sky \}\}/);
  assert.match(tsx, /const TITLE = '浮标'/);
  assert.doesNotMatch(tsx, /\{\{[A-Z_]+\}\}/, '不留占位符');
  assert.ok(fs.existsSync(path.join(dir, 'films/buoy/.gitignore')));
});

test('路线、名字、片名、档位不合法都是用法错误（2），什么都不写', () => {
  const dir = sandbox();
  const cases = [
    [['z', 'x'], 'usage.unknown-route'],
    [['b', '我的片子'], 'usage.bad-name'],
    [['b', 'raea-test'], 'usage.bad-name'],
    [['d', 'threert-test'], 'usage.bad-name'],
    [['a', 'con'], 'usage.bad-name'],
    [['a', 'x', '--title', 'a"b'], 'usage.bad-title'],
    [['c', 'x', '--title', "it's"], 'usage.bad-title'],
    [['a', 'x', '--profile', 'web-1080p42'], 'usage.bad-profile'],
    [['a'], 'usage.missing-argument'],
    [['a', 'x', 'y'], 'usage.extra-argument'],
    [['a', 'x', '--titel', 't'], 'usage.unknown-option'],
  ];
  for (const [args, code] of cases) {
    const r = newFilm(dir, [...args, '--json']);
    assert.equal(r.code, 2, `${args.join(' ')}：${r.err}`);
    assert.equal(r.json.error.code, code, args.join(' '));
  }
  assert.match(newFilm(dir, ['z', 'x']).err, /a（北冥风格路线 · WebGL 三渲二）、b（北冥原生 · BNE）、c（北冥代码动画风格 · 86 式）、d（北冥光追 · 物理路径追踪）/);
  assert.match(newFilm(dir, ['a', 'x', '--profile', 'web-1080p42', '--json']).json.error.hint, /web-1080p24/);
  assert.equal(listFilms(dir), null);
});

test('旧路线名可用但会提示改写', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['beiming', 'old', '--json', '--dry-run']);
  assert.equal(r.code, 0);
  assert.equal(r.json.data.film.route, 'a');
  assert.ok(r.json.warnings.some(w => w.code === 'route.alias'));
});

test('模版里有未知占位符：退出 4，什么都不写', () => {
  const dir = sandbox();
  fs.appendFileSync(path.join(dir, 'routes/c-style/template/README.md'), '\n作者：{{AUTHOR}}\n');
  const r = newFilm(dir, ['c', 'x', '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.error.code, 'contract.placeholder');
  assert.match(r.json.error.message, /README\.md:\d+ \{\{AUTHOR\}\}/);
  assert.equal(listFilms(dir), null);
});

test('--profile 换档位：画幅、帧率、帧数、海报帧跟着变，并提示检查节拍与构图', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['c', 'tall', '--profile', 'vertical-1080x1920-30', '--json']);
  assert.equal(r.code, 0, r.err);
  const fj = readJson(path.join(dir, 'films/tall/film.json'));
  assert.deepEqual(fj.output, { profile: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30, frameCount: 240 }, '8 秒 × 30 fps');
  assert.deepEqual(fj.shots, [{ id: 'S1', in: 0, out: 240, evaluation: 'absolute', purpose }]);
  assert.equal(fj.posterFrame, 225, '第 180 帧按 30/24 换算');
  assert.deepEqual([fj.fps, fj.size], [30, [1080, 1920]]);
  assert.deepEqual(fj.deliveries, ['vertical-1080x1920-30']);
  const codes = r.json.warnings.map(w => w.code);
  assert.ok(codes.includes('template.size-changed') && codes.includes('template.fps-changed'));
});

/** 把沙盒里 C 模版的 film.json 换成 v2（可覆盖字段）。 */
function v2Template(dir, extra = {}) {
  const f = path.join(dir, 'routes/c-style/template/film.json');
  const v1 = readJson(f);
  const v2 = {
    schemaVersion: 2, id: '{{NAME}}', title: '{{TITLE}}', route: 'c', backend: 'canvas',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 72 },
    shots: [{ id: 'S1', in: 0, out: 36 }, { id: 'S2', in: 36, out: 72 }],
    events: [{ id: 'title.land', frame: 40, shot: 'S2', visual: '片名落定' }],
    audio: { mode: 'script', script: 'mix.py' }, deliveries: ['web-1080p24'],
    aigc: { contains: false, note: '程序化' }, credits: [], posterFrame: 66, cuecheck: v1.cuecheck,
    ...extra,
  };
  fs.writeFileSync(f, JSON.stringify(v2, null, 2));
  return v2;
}

test('模版是 v2 且声明了档位与 next：按模版走，生成的 film.json 不带 next', () => {
  const dir = sandbox();
  v2Template(dir, {
    output: { profile: 'broadcast-1080p25', width: 1920, height: 1080, fps: 25, frameCount: 75 },
    shots: [{ id: 'S1', in: 0, out: 75 }], events: [], posterFrame: 70, deliveries: ['broadcast-1080p25'],
    next: [{ stage: 'build', title: '模版自己的出片命令', run: ['node', 'engine/render/build.mjs', '{dir}'] }],
  });
  const r = newFilm(dir, ['c', 'bc', '--json']);
  assert.equal(r.code, 0, r.err);
  const fj = readJson(path.join(dir, 'films/bc/film.json'));
  assert.equal(fj.output.profile, 'broadcast-1080p25');
  assert.equal(fj.id, 'bc');
  assert.equal(fj.next, undefined);
  assert.equal(fj.dur, undefined, 'v2 模版没写兼容字段就不加');
  assert.equal(fj.$comment, undefined);
  assert.deepEqual(r.json.data.next.map(s => s.title), ['模版自己的出片命令']);
});

test('v2 模版换帧率：镜头首尾相接按比例换算，事件留在所属镜头；按节拍写的事件拒绝换算', () => {
  const dir = sandbox();
  v2Template(dir);
  const r = newFilm(dir, ['c', 'v30', '--profile', 'vertical-1080x1920-30', '--json']);
  assert.equal(r.code, 0, r.err);
  const fj = readJson(path.join(dir, 'films/v30/film.json'));
  assert.deepEqual(fj.shots, [{ id: 'S1', in: 0, out: 45, purpose }, { id: 'S2', in: 45, out: 90, purpose }]);
  assert.deepEqual(fj.events.map(e => [e.id, e.frame, e.shot]), [['title.land', 50, 'S2']]);
  assert.equal(fj.posterFrame, 83);
  assert.ok(r.json.warnings.find(w => w.code === 'template.fps-changed').message.includes('镜头表按'));
  v2Template(dir, { events: [{ id: 'title.land', frame: 40, shot: 'S2', beat: 3, visual: '片名落定' }], timeline: { sections: [{ id: 'A', bpm: 120 }] } });
  const beat = newFilm(dir, ['c', 'v30b', '--profile', 'vertical-1080x1920-30', '--json']);
  assert.equal(beat.code, 4);
  assert.equal(beat.json.error.code, 'contract.template');
  assert.match(beat.json.error.message, /节拍/);
  assert.ok(!fs.existsSync(path.join(dir, 'films/v30b')));
});

test('模版 backend 不在注册表 backends 里：退出 4', () => {
  const dir = sandbox();
  v2Template(dir, { backend: 'page' });
  const r = newFilm(dir, ['c', 'bk', '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.error.code, 'contract.template');
  assert.match(r.json.error.message, /canvas \/ svg \/ dom \/ three \/ webgl/);
});

test('模版带字体：与 fonts/ 同一份时附上 fonts/LICENSE.md；来历不明时退出 4', () => {
  const dir = sandbox();
  const tpl = path.join(dir, 'routes/a-webgl/template');
  fs.mkdirSync(path.join(tpl, 'fonts'));
  fs.copyFileSync(path.join(dir, 'fonts/Barlow-300.woff2'), path.join(tpl, 'fonts/Barlow-300.woff2'));
  const r = newFilm(dir, ['a', 'f1', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(dir, 'films/f1/fonts/LICENSE.md')));
  assert.ok(r.json.warnings.some(w => w.code === 'font.license-added'));
  fs.writeFileSync(path.join(tpl, 'fonts/Other.ttf'), Buffer.from([0, 1, 0, 0, 9, 9]));
  fs.rmSync(path.join(tpl, 'fonts/Barlow-300.woff2'));
  const bad = newFilm(dir, ['a', 'f2', '--json']);
  assert.equal(bad.code, 4);
  assert.equal(bad.json.error.code, 'contract.font-license');
  assert.ok(!fs.existsSync(path.join(dir, 'films/f2')));
});

test('作品描述校验器在暂存目录上跑：通过才落盘；不过退出 4、什么都不留；校验器自身出错退出 1、超时退出 124', () => {
  const dir = sandbox();
  fakeValidator(dir, { exit: 0, diagnostics: [{ level: 'warning', code: 'unknown-field', path: '$', message: '<目录> 有不认识的字段' }, { level: 'warning', code: 'legacy-mirror', path: '$', message: '保留了兼容镜像' }] });
  const ok = newFilm(dir, ['a', 'v1', '--json']);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.json.data.validation.status, 'passed');
  assert.deepEqual(ok.json.data.validation.command, ['node', 'engine/production/film.js', 'check', 'films/v1', '--json']);
  const w = ok.json.warnings.find(x => x.code === 'film-check.unknown-field');
  assert.ok(w, '校验器的提示转成警告');
  assert.match(w.message, /films\/v1 有不认识的字段/, '暂存目录名换回最终目录名');
  assert.ok(!ok.json.warnings.some(x => ['film-check.id-dir-mismatch', 'film-check.legacy-mirror'].includes(x.code)), '暂存目录名、模版自带兼容字段带来的提示要滤掉');

  fakeValidator(dir, { exit: 4, diagnostics: [{ level: 'error', code: 'shots-coverage', path: 'shots[0].out', message: '镜头表没有覆盖整片', hint: '改 out' }] });
  const bad = newFilm(dir, ['a', 'v2', '--json']);
  assert.equal(bad.code, 4);
  assert.equal(bad.json.error.code, 'contract.film-check');
  assert.match(bad.json.error.message, /\[shots-coverage\] shots\[0\]\.out：镜头表没有覆盖整片/);
  assert.equal(bad.json.data.validation.status, 'failed');
  assert.ok(bad.json.data.filmJson, '失败时信封里仍有生成的 film.json，方便定位');
  assert.deepEqual(listFilms(dir).sort(), ['v1'], '不过就不落盘，也不留暂存目录');

  fakeValidator(dir, { exit: 0, raw: "process.stderr.write('校验器崩了'); process.exit(1);\n" });
  const crash = newFilm(dir, ['a', 'v3', '--json']);
  assert.equal(crash.code, 1);
  assert.equal(crash.json.error.code, 'failure.film-check');
  assert.match(crash.json.error.message, /退出码 1：校验器崩了/);
  assert.deepEqual(listFilms(dir).sort(), ['v1']);

  fakeValidator(dir, { exit: 0, raw: 'setTimeout(() => {}, 30000);\n' });
  const slow = newFilm(dir, ['a', 'v4', '--json', '--check-timeout', '0.3']);
  assert.equal(slow.code, 124, '校验器超时按附录 C1 退出 124');
  assert.equal(slow.json.error.code, 'timeout.film-check');
  assert.deepEqual(listFilms(dir).sort(), ['v1']);
});

test('校验中途收到 SIGTERM：先杀掉校验器、删掉暂存目录，再以 143 退出，只输出一个信封', { skip: process.platform === 'win32' ? 'Windows 没有 POSIX 信号' : false }, async () => {
  const dir = sandbox();
  const pidFile = path.join(dir, 'validator.pid');
  fakeValidator(dir, { exit: 0, raw: `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);\n` });
  const child = spawn(process.execPath, [path.join(dir, 'tools/new-film.mjs'), 'a', 'sig', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const started = Date.now();
  while (!fs.existsSync(pidFile)) {
    assert.ok(Date.now() - started < 15000, '校验器没有启动');
    await new Promise(r => setTimeout(r, 50));
  }
  const vpid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(listFilms(dir).some(n => n.startsWith('.new-sig-')), '校验时暂存目录在');
  child.kill('SIGTERM');
  const code = await new Promise(r => child.on('close', c => r(c)));
  assert.equal(code, 143);
  const env = JSON.parse(out);
  assert.equal(env.exitCode, 143);
  assert.equal(env.error.code, 'signal.sigterm');
  assert.deepEqual(listFilms(dir) ?? [], [], '暂存目录与新建的 films/ 都清掉');
  await new Promise(r => setTimeout(r, 100));
  assert.throws(() => process.kill(vpid, 0), e => e.code === 'ESRCH', '校验器进程不能残留');
});

test('模版 gitignore.txt 列出的生成物与符号链接不复制', { skip: process.platform === 'win32' ? '建符号链接要管理员权限' : false }, () => {
  const dir = sandbox();
  const tpl = path.join(dir, 'routes/b-native/template');
  fs.mkdirSync(path.join(tpl, 'media'));
  fs.writeFileSync(path.join(tpl, 'media/prop.glb'), 'x');
  fs.symlinkSync('film.tsx', path.join(tpl, 'link.tsx'));
  const r = newFilm(dir, ['b', 's1', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.ok(!fs.existsSync(path.join(dir, 'films/s1/media')));
  assert.ok(!fs.existsSync(path.join(dir, 'films/s1/link.tsx')));
  assert.ok(r.json.warnings.some(w => w.code === 'template.symlink'));
});

test('写盘失败：退出 1，不留半个目录', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? '需要非 root 的 POSIX 权限位' : false }, () => {
  const dir = sandbox();
  fs.mkdirSync(path.join(dir, 'films'));
  fs.chmodSync(path.join(dir, 'films'), 0o555);
  try {
    const r = newFilm(dir, ['a', 'ro', '--json']);
    assert.equal(r.code, 1);
    assert.equal(r.json.error.code, 'failure.io');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'films')), []);
  } finally {
    fs.chmodSync(path.join(dir, 'films'), 0o755);
  }
});

// ───── 与作品描述包联调：仓库里有 engine/production/film.js 时自动启用 ─────
const HAS_VALIDATOR = fs.existsSync(path.join(ROOT, 'engine/production/film.js'));
const HAS_IO = fs.existsSync(path.join(ROOT, 'engine/production/io.js'));

test('联调：四条路线各生成一部，engine/production/film.js check 全部 exit 0', { skip: HAS_VALIDATOR ? false : '仓库里还没有 engine/production/film.js（作品描述包合入后自动启用）' }, () => {
  const dir = sandbox({ withEngine: true });
  for (const r of ['a', 'b', 'c', 'd']) {
    const res = newFilm(dir, [r, `ci-${r}`, '--title', '试映', '--json']);
    assert.equal(res.code, 0, `${r}：${res.out}${res.err}`);
    assert.equal(res.json.data.validation.status, 'passed', r);
    const check = spawnSync(process.execPath, ['engine/production/film.js', 'check', `films/ci-${r}`], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    assert.equal(check.status, 0, `${r}：${check.stdout}${check.stderr}`);
  }
  assert.deepEqual(listFilms(dir).sort(), ['ci-a', 'ci-b', 'ci-c', 'ci-d'], '不留暂存目录');
});

test('稳定排版与作品描述包的 formatJson 逐字节一致', { skip: HAS_IO ? false : '仓库里还没有 engine/production/io.js（作品描述包合入后自动启用）' }, async () => {
  const { formatJson } = await import(pathToFileURL(path.join(ROOT, 'engine/production/io.js')).href);
  const dir = sandbox();
  for (const r of ['a', 'b', 'c', 'd']) {
    const res = newFilm(dir, [r, `fmt-${r}`, '--json', '--dry-run']);
    assert.equal(res.code, 0, res.err);
    assert.equal(formatFilmJson(res.json.data.filmJson), formatJson(res.json.data.filmJson), r);
  }
});

test('--help 用法行含 --backend 且路线位置参数说明包含 d', () => {
  const dir = sandbox();
  const r = newFilm(dir, ['--help']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.out, /用法：[^\n]*--backend/, `用法行缺少 --backend：\n${r.out}`);
  assert.match(r.out, /<路线>\s+a \/ b \/ c \/ d/, `路线参数说明缺少 d：\n${r.out}`);
});

test('跨帧率新建带 qa.intentional 与 qa.waivers[].frames 的模版：帧段按比例换算夹紧并可通过 film.js check', { skip: HAS_VALIDATOR ? false : '仓库里还没有 engine/production/film.js' }, () => {
  const dir = sandbox({ withEngine: true });
  // 30 fps（90 帧）模版换到 24 fps（72 帧）：不换算会越界触发 film.js check 退出 4
  v2Template(dir, {
    output: { profile: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30, frameCount: 90 },
    shots: [{ id: 'S1', in: 0, out: 45 }, { id: 'S2', in: 45, out: 90 }],
    events: [{ id: 'title.land', frame: 50, shot: 'S2', visual: '片名落定' }],
    deliveries: ['vertical-1080x1920-30'],
    posterFrame: 85,
    qa: {
      intentional: [
        { kind: 'freeze', from: 35, to: 45, shot: 'S1', reason: '首镜尾停顿' },
        { kind: 'black', from: 75, to: 90, reason: '结尾落黑' },
      ],
      waivers: [
        { check: 'texts.duration', status: 'proposed', frames: [70, 90] },
      ],
    },
  });
  const down = newFilm(dir, ['c', 'qa-down', '--profile', 'web-1080p24', '--json']);
  assert.equal(down.code, 0, `${down.out}\n${down.err}`);
  const fjDown = readJson(path.join(dir, 'films/qa-down/film.json'));
  assert.equal(fjDown.output.frameCount, 72);
  assert.deepEqual(fjDown.qa.intentional[0], { kind: 'freeze', from: 28, to: 36, shot: 'S1', reason: '首镜尾停顿' });
  assert.deepEqual(fjDown.qa.intentional[1], { kind: 'black', from: 60, to: 72, reason: '结尾落黑' });
  assert.deepEqual(fjDown.qa.waivers[0].frames, [56, 72]);

  // 24 fps（72 帧）模版升到 30 fps（90 帧）：同样按比例换算且落在所属镜头内
  v2Template(dir, {
    qa: {
      intentional: [{ kind: 'freeze', from: 0, to: 12, shot: 'S1', reason: '开场静帧' }],
      waivers: [{ check: 'texts.duration', status: 'proposed', frames: [40, 72] }],
    },
  });
  const up = newFilm(dir, ['c', 'qa-up', '--profile', 'vertical-1080x1920-30', '--json']);
  assert.equal(up.code, 0, `${up.out}\n${up.err}`);
  const fjUp = readJson(path.join(dir, 'films/qa-up/film.json'));
  assert.deepEqual(fjUp.qa.intentional[0], { kind: 'freeze', from: 0, to: 15, shot: 'S1', reason: '开场静帧' });
  assert.deepEqual(fjUp.qa.waivers[0].frames, [50, 90]);
});
