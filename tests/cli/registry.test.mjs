// 路线注册表 routes/routes.json 与 tools/lib/routes.mjs、profiles.mjs、filmspec.mjs 的测试。
//   node --test tests/cli/registry.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FALLBACK_PROFILES, PROFILES_PATH, loadProfiles } from '../../engine/production/profiles.mjs';
import { expandSteps, filmVars, formatStep, loadRegistry, validateRegistry, validateSteps } from '../../tools/lib/routes.mjs';
import { filmJsonProblems, findPlaceholders, nameProblem, titleProblem } from '../../tools/lib/filmspec.mjs';
import { commandEntries, packagedCommands } from '../../tools/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/routes.json'), 'utf8'));

test('注册表合格，四条路线按 D01 / D04 / D12 / D13 登记', () => {
  const dMerged = fs.existsSync(path.join(ROOT, 'routes/d-pathtrace/README.md')) && fs.existsSync(path.join(ROOT, 'engine/pathtrace/runtime.mjs'));
  assert.deepEqual(
    validateRegistry(raw, { root: ROOT }).filter(d => dMerged || !/d-pathtrace|pathtrace\/runtime\.mjs/.test(d.message)),
    [],
  );
  const reg = loadRegistry(ROOT);
  assert.deepEqual(reg.ids, ['a', 'b', 'c', 'd']);
  assert.deepEqual(reg.routes.map(r => r.slug), ['a-webgl', 'b-native', 'c-style', 'd-pathtrace']);
  assert.deepEqual(reg.routes.map(r => r.brand), ['北冥风格路线 · WebGL 三渲二', '北冥原生 · BNE', '北冥代码动画风格 · 86 式', '北冥光追 · 物理路径追踪']);
  assert.equal(reg.defaultProfile, 'web-1080p24');
  for (const r of reg.routes) {
    assert.doesNotMatch(r.brand, /RTX|raea|vork|threert/i, '品牌名不带 RTX、不用上游名');
    if (r.id === 'd' && !dMerged) continue;
    assert.ok(fs.existsSync(path.join(ROOT, r.manual)), r.manual);
    assert.ok(fs.existsSync(path.join(ROOT, r.template, 'film.json')), r.template);
  }
  const b = reg.get('b');
  assert.match(b.summary, /render anything/);
  assert.equal(b.upstream[0].name, 'RAEA');
  assert.equal(b.upstream[0].license, 'FSL-1.1-ALv2');
  assert.equal(b.upstream[0].distributed, false);
  const d = reg.get('d');
  assert.equal(d.upstream[0].name, 'ThreeRT');
  assert.equal(d.upstream[0].license, 'MIT');
  assert.equal(d.upstream[0].distributed, false);
  assert.match(reg.get('c').summary, /不是第三个 GPU 后端/);
  assert.equal(reg.get('a').defaultRenderer, 'page', 'A 默认渲染器为 page');
  assert.equal(reg.get('a').renderer, 'page', 'A 单数 renderer 与 defaultRenderer 一致');
  assert.deepEqual(reg.get('a').renderers, ['page', 'offscreen'], 'A 支持页面与离屏两种渲染器（D12）');
  assert.equal(reg.get('b').defaultRenderer, 'native', 'B 默认渲染器为 native');
  assert.deepEqual(reg.get('b').renderers, ['native', 'page'], 'B 支持原生与页面渲染器');
  assert.equal(reg.get('c').defaultRenderer, 'page', 'C 默认渲染器为 page');
  assert.deepEqual(reg.get('c').renderers, ['page', 'offscreen'], 'C 与 A 共用页面与离屏渲染器（D01、D12）');
  assert.equal(reg.get('d').defaultRenderer, 'pathtrace', 'D 默认渲染器为 pathtrace（D13）');
  assert.deepEqual(reg.get('d').renderers, ['pathtrace'], 'D 走路径追踪渲染器（D13）');
  assert.ok(reg.renderers.offscreen, 'renderers 表登记 offscreen（D12）');
  assert.ok(reg.renderers.pathtrace, 'renderers 表登记 pathtrace（D13）');
  assert.doesNotMatch(JSON.stringify(reg.renderers.offscreen), /原生/, '离屏出片不叫「原生」（D04、D12）');
  assert.deepEqual(reg.routes.map(r => r.legacyId), ['beiming', 'r3d', null, null], '计划 M1 的 legacyId');
  assert.deepEqual(reg.routes.map(r => r.backend), ['three', 'native', 'canvas', 'pathtrace'], 'backend 默认值与 engine/production/film.js 同口径');
  for (const r of reg.routes) assert.ok(r.backends.includes(r.backend), r.id);
  assert.deepEqual(reg.get('a').backends, ['three', 'webgpu']);
  assert.deepEqual(reg.get('c').backends, ['canvas', 'svg', 'dom', 'three', 'webgl', 'webgpu']);
  assert.deepEqual(reg.get('d').backends, ['pathtrace']);
});

test('id 与别名都能找到路线；旧名是别名；找不到返回 null', () => {
  const reg = loadRegistry(ROOT);
  assert.equal(reg.resolve('a').via, 'id');
  assert.equal(reg.resolve('beiming').route.id, 'a');
  assert.equal(reg.resolve('R3D').route.id, 'b');
  assert.equal(reg.resolve('c-style').route.id, 'c');
  assert.equal(reg.resolve('d-pathtrace').route.id, 'd');
  assert.equal(reg.resolve('pathtrace').route.id, 'd');
  assert.equal(reg.resolve('nope'), null);
});

test('注册表校验能抓出常见错误', () => {
  const bad = structuredClone(raw);
  bad.routes[1].id = 'a';
  bad.routes[0].aliases.push('c');
  bad.routes[2].brand = '北冥原生 · BNE · RTX 工具链';
  bad.routes[2].renderers = ['gpu3'];
  bad.routes[0].next[0].run = 'node x.mjs';
  bad.routes[0].next[1].run = ['node', '{nope}'];
  bad.routes[1].backend = 'r3d';
  bad.routes[2].legacyId = 'style';
  delete bad.routes[0].legacyId;
  const msgs = validateRegistry(bad, { root: ROOT }).map(d => `${d.path} ${d.message}`).join('\n');
  for (const s of ['重复', '撞车', 'RTX', 'gpu3', 'argv', '{nope}', '不在 backends 里', 'legacyId "style"', '没有就写 null']) assert.ok(msgs.includes(s), `应报出「${s}」：\n${msgs}`);
});

test('下一步命令：B 的 prepare 在第一步；变量展开；POSIX 与 PowerShell 写法', () => {
  const reg = loadRegistry(ROOT);
  const vars = filmVars({ dir: 'films/t8', name: 't8', dur: 3, fps: 24, width: 1920, height: 1080 });
  assert.deepEqual([vars.mid, vars.last, vars.midFrame, vars.lastFrame, vars.size], ['1.5', '2.958', '36', '71', '1920x1080']);
  const b = expandSteps(reg.get('b').next, vars);
  assert.deepEqual(b[0].argv, ['beiming', 'b', 'prepare', 'films/t8']);
  assert.deepEqual(expandSteps([{ stage: 'look', title: '看三帧', run: ['beiming', 'film', 'stills', '{dir}', '--frames', '0,{midFrame},{lastFrame}'] }], vars)[0].argv.at(-1), '0,36,71');
  const a = expandSteps(reg.get('a').next, vars);
  assert.equal(formatStep(a[1], { platform: 'linux' }).command, 'beiming fonts subset films/t8');
  const nix = formatStep(b[1], { platform: 'darwin' }).notes.join('\n');
  const win = formatStep(b[1], { platform: 'win32' }).notes.join('\n');
  assert.match(nix, /export R3D_BIN=/);
  assert.match(win, /\$env:R3D_BIN = /);
  assert.match(formatStep({ argv: ['sh', 'films/t8/build.sh'], env: [] }, { platform: 'win32' }).notes.join('\n'), /Git Bash/);
  for (const r of reg.routes) assert.deepEqual(validateSteps(r.next), [], r.id);
});

test('新建后打印的步骤、跟着作品走的说明：有 beiming 命令的脚本都写 beiming，不写 node 路径；打印的 beiming 命令装好就能用', () => {
  for (const r of loadRegistry(ROOT).routes) for (const s of r.next.filter(x => x.run[0] === 'beiming')) {
    const line = s.run.slice(1).join(' ');
    assert.ok(packagedCommands().some(c => line === c || line.startsWith(`${c} `)), `${r.id} 路线打印了装好用不了的 beiming ${line}`);
  }
  const commands = new Map(commandEntries().filter(([, c]) => c.where !== 'checkout' && !c.args).map(([name, c]) => [c.file, `beiming ${name}`]));
  const texts = [['webgpu 脚手架', fs.readFileSync(path.join(ROOT, 'tools/lib/webgpu-scaffold.mjs'), 'utf8')]];
  for (const r of loadRegistry(ROOT).routes) {
    texts.push([`routes.json 里 ${r.id} 的 next`, r.next.map(s => s.run.join(' ')).join('\n')]);
    for (const f of fs.readdirSync(path.join(ROOT, r.template), { recursive: true })) {
      if (/\.(md|m?js|tsx?|py|json|html)$/.test(f)) texts.push([`${r.template}/${f}`, fs.readFileSync(path.join(ROOT, r.template, f), 'utf8')]);
    }
  }
  const bad = texts.flatMap(([where, text]) => [...text.matchAll(/node ((?:tools|engine)\/[\w./-]+\.mjs)/g)]
    .filter(m => commands.has(m[1])).map(m => `${where}：node ${m[1]} 改成 ${commands.get(m[1])}`));
  assert.deepEqual(bad, []);
});

test('路线表只写出画面前的准备：看样张、预演、出片的先后由看片流程说（engine/production/flow.js），不在这里另写一份', () => {
  for (const r of loadRegistry(ROOT).routes) for (const s of r.next) {
    assert.doesNotMatch(s.run.join(' '), /^beiming film (stills|animatic|build|render)/, `${r.id} 路线的「${s.title}」`);
  }
});

test('交付档位：兜底表与 D07 一致；有 profiles.json 时两边画幅帧率不冲突', () => {
  assert.deepEqual(Object.keys(FALLBACK_PROFILES), ['web-1080p24', 'master-1080p24', 'uhd-2160p24', 'vertical-1080x1920-30', 'broadcast-1080p25', 'beiming-1040p24']);
  assert.deepEqual([FALLBACK_PROFILES['web-1080p24'].width, FALLBACK_PROFILES['web-1080p24'].height, FALLBACK_PROFILES['web-1080p24'].fps], [1920, 1080, 24]);
  assert.equal(FALLBACK_PROFILES['broadcast-1080p25'].targetLUFS, -23);
  const p = loadProfiles(ROOT);
  if (p.source === PROFILES_PATH) {
    for (const [id, f] of Object.entries(FALLBACK_PROFILES)) {
      const real = p.profiles.get(id);
      if (!real) continue;
      assert.deepEqual([real.width, real.height, real.fps], [f.width, f.height, f.fps], `${id} 与 ${PROFILES_PATH} 不一致：以 profiles.json 为准改兜底表`);
    }
  } else {
    assert.equal(p.source, 'fallback');
    assert.equal(p.profiles.get('web-1080p24').width, 1920);
  }
});

test('交付档位：读得懂作品描述包 profiles.json 的正式写法（video / audio.loudness / default）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-profiles-'));
  try {
    fs.mkdirSync(path.join(root, 'engine/production'), { recursive: true });
    fs.writeFileSync(path.join(root, PROFILES_PATH), JSON.stringify({
      schemaVersion: 1, default: 'web-1080p24', ffprobeFields: { 'video.width': 'width' },
      profiles: {
        'web-1080p24': { label: '网页', video: { width: 1920, height: 1080, fps: 24 }, audio: { loudness: { integratedLUFS: -14, toleranceLU: 1 }, truePeakMaxDbTP: -1 } },
        'beiming-1040p24': { label: '样片', video: { width: 1920, height: 1040, fps: 24 }, audio: { loudness: { integratedLUFS: -14 }, truePeakMaxDbTP: -1.2 } },
        broken: { label: '缺画幅' },
      },
    }));
    const p = loadProfiles(root);
    assert.equal(p.source, PROFILES_PATH);
    assert.equal(p.defaultId, 'web-1080p24');
    assert.deepEqual(p.profiles.get('web-1080p24'), { id: 'web-1080p24', label: '网页', width: 1920, height: 1080, fps: 24, targetLUFS: -14, truePeakDbTP: -1 });
    assert.match(p.profiles.get('beiming-1040p24').reserved, /样片专用/);
    assert.equal(p.profiles.get('beiming-1040p24').truePeakDbTP, -1.2);
    assert.ok(p.warnings.some(w => w.includes('broken')), '读不出的档位要提示');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('占位符只认两层花括号里的大写标识符，JSX 不算', () => {
  const jsx = '<Caption text="{{TITLE}}" style={{ color: P.caption, fontSize: 56 }} />\n<div style={{}}>{{a}}</div> {{ NAME }} films/{{NAME}}/out {{AUTHOR}}';
  assert.deepEqual(findPlaceholders(jsx).map(p => p.name), ['TITLE', 'NAME', 'AUTHOR']);
  assert.equal(findPlaceholders('x\ny {{TITLE}}')[0].line, 2);
});

test('作品名与片名的规则', () => {
  for (const ok of ['t8', 'dawn-test', 'kun-2', 'a']) assert.equal(nameProblem(ok), null, ok);
  for (const bad of ['我的片子', 'My-Film', '-x', 'con', 'nul', 'raea-test', 'threert-test', 'a'.repeat(65), 'a b']) assert.ok(nameProblem(bad), bad);
  for (const ok of ['破晓', '《北冥》', 'Kun & Ferry', '晨渡 · 第一版']) assert.equal(titleProblem(ok), null, ok);
  for (const bad of ['', '  ', 'a"b', "it's", 'a`b', 'a\\b', '<x>', '换\n行', '{{TITLE}}', '长'.repeat(81)]) assert.ok(titleProblem(bad), JSON.stringify(bad));
});

test('film.json 结构自检：模版、v1 作品、v2 作品与兼容镜像一致性', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const slugs = ['a-webgl', 'b-native', 'c-style', ...(fs.existsSync(path.join(ROOT, 'routes/d-pathtrace/template/film.json')) ? ['d-pathtrace'] : [])];
  for (const r of slugs) {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes', r, 'template/film.json'), 'utf8'));
    assert.deepEqual(filmJsonProblems(j, { mode: 'template', route: r[0] }), [], r);
  }
  const v2 = { schemaVersion: 2, id: 't8', title: '试映', route: 'a', backend: 'three', output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 72 }, deliveries: ['web-1080p24'], aigc: { contains: false, note: '' }, dur: 3, fps: 24, size: [1920, 1080] };
  assert.deepEqual(filmJsonProblems(v2, { mode: 'film', routeIds: ids, dirName: 't8' }), []);
  const drift = { ...v2, dur: 4, size: [1920, 1040] };
  const probs = filmJsonProblems(drift, { mode: 'film', routeIds: ids, dirName: 't8' }).join('\n');
  assert.match(probs, /dur（兼容字段）/);
  assert.match(probs, /size（兼容字段）/);
  assert.match(filmJsonProblems({ ...v2, id: 'other' }, { mode: 'film', routeIds: ids, dirName: 't8' }).join(), /目录名/);
  assert.match(filmJsonProblems({ ...v2, route: 'beiming' }, { mode: 'film', routeIds: ids }).join(), /route 应为/);
  assert.match(filmJsonProblems({ ...v2, schemaVersion: 3 }, { mode: 'film', routeIds: ids }).join(), /schemaVersion/);
});
