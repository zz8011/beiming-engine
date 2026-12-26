// FX22 回归测试：片段补丁没命中算构建失败（从 r187-look-regression.test.mjs 拆出以便在 tests-engine-a 中与 S6 / 单装复验并行执行）：
//   node --test engine/look/r187-look-patch-build.test.mjs
// 无头 Chromium 不可用时只跳过浏览器用例；所有 still.mjs 子进程经异步独立进程组 + 限量并发池运行，退出/超时/信号中断均确定性清零整组。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import * as THREE from 'three';
import { verifyShaderPatchBuild, runLookChildInGroup, cleanupLookChildren, mapPool } from './r187-look-regression.mjs';
import { CORRUPTIONS } from './r187-look-regression.scene.mjs';
import { browserOk } from '../../tests/ci/browser.mjs';
import { PATCH_TAG, patchMiss } from '../render/lib/patch-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WIN = process.platform === 'win32';
const CPUS = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 2;
// tests-engine-a 内 S6、FX22 与单装复验并行执行：4 核托管运行器上收敛为 2 路并发，8 核机为 3 路，兼顾速度与 SwiftShader 稳定性
const STILL_CONCURRENCY = Math.max(2, Math.min(3, Math.floor(CPUS / 2) || 2));
const dual = THREE.REVISION === '170', revisions = dual ? ['170', '187'] : ['187'];
const browserOnly = { skip: browserOk ? false : '没有无头 Chromium' };

test.after(cleanupLookChildren);

// 用正式的出图命令渲夹具影片的第 0 帧：退出码、报错、留没留图、进程组零残留；外部中止或被信号强杀时立即抛错阻止继续拉起新子进程
const stillIn = (dir, t) => {
  const counts = { 1: 0, 4: 0 };
  t.after(() => t.diagnostic(`${dual ? 'dual' : 'single'} ${t.name.split(' ')[0]} stills: ${counts[1]} at 1 sample, ${counts[4]} at 4 samples`));
  return async (name, query, { signal = null, more = [] } = {}) => {
    if (signal?.aborted) throw signal.reason ?? new Error(`${name}（${query}）已中止，不再拉起子进程`);
    const out = path.join(dir, name);
    const r = await runLookChildInGroup(
      process.execPath,
      [path.join(ROOT, 'engine/render/still.mjs'), 'engine/look/fixtures/patch-miss', '--frame', '0', '--size', '320x240', '--out', out, ...(query ? ['--query', query] : []), ...more],
      { cwd: ROOT, timeoutMs: 300000, signal },
    );
    if (r.aborted || signal?.aborted) throw signal?.reason ?? new Error(`${name}（${query}）子进程已中止（signal=${r.signal}）`);
    assert.equal(r.timedOut, false, `${name}（${query}）子进程超时：${r.stderr.slice(-400)}`);
    assert.equal(r.signal, null, `${name}（${query}）子进程被信号 ${r.signal} 异常终止：${r.stderr.slice(-400)}`);
    assert.equal(r.leaked, false, `${name}（${query}）结束后进程组仍有残留进程（浏览器/服务器未关闭）`);
    counts[more.includes('--samples') ? more[more.indexOf('--samples') + 1] : 1]++;
    return { status: r.status, stderr: r.stderr, png: fs.existsSync(path.join(out, 'f000000.png')), file: path.join(out, 'f000000.png') };
  };
};

// ───────── FX22（浏览器与正式出图命令矩阵）：片段补丁没命中算构建失败 ─────────

test('FX22-3 着色器构建矩阵：renderer.compile、look.render、单独的 ID 图同步报错并点名锚点', browserOnly, async t => {
  const names = Object.keys(CORRUPTIONS);
  assert.deepEqual(names, ['toon-light', 'toon-begin-vertex', 'toon-beginnormal', 'shadow-return', 'shadow-return-first', 'shadow-param-rename', 'shadow-return-comment', 'shadow-comment-space', 'depth-begin-vertex', 'pcf-kernel']);
  const res = await verifyShaderPatchBuild({ corruptions: [null, ...names] });
  assert.deepEqual(res.runs.map(run => run.corrupt), [null, ...names]);
  const [clean, ...broken] = res.runs;
  assert.equal(clean.failed, false, `不改时两版三条路径都不该出错：${JSON.stringify(clean.results)}`);
  assert.deepEqual(clean.results.map(r => [r.revision, r.stages, r.recorded]), revisions.map(rev => [rev, { compile: null, look: null, ids: null }, null]));
  for (const b of broken) {
    const c = CORRUPTIONS[b.corrupt];
    assert.equal(b.failed, true, `${b.corrupt}（${c.what}）：构建应当失败`);
    assert.deepEqual(b.results.map(r => [r.revision, r.recorded]), revisions.map(rev => [rev, 'failure.shader-error']), `${b.corrupt}：页面把错都接住了，渲染器照样从 patch.js 模块里读到记录`);
    for (const r of b.results) {
      assert.deepStrictEqual(Object.keys(r.stages).sort(), ['compile', 'ids', 'look']);
      for (const [stage, err] of Object.entries(r.stages)) {
        // 阴影深度材质只在渲阴影时编译：renderer.compile 与单独的 ID 图不碰它，整条后期链（先渲阴影）必须抛
        if (c.shadowOnly && stage !== 'look') { assert.equal(err, null, `${b.corrupt} r${r.revision} ${stage}`); continue; }
        assert.ok(err && err.includes(c.anchor), `${b.corrupt} r${r.revision} 的 ${stage} 路径应当抛错并点名「${c.anchor}」，实际：${err}`);
        assert.ok(err.startsWith(PATCH_TAG + ' s6：'), `报错带机器前缀与材质族的名字：${err}`);
        assert.equal(patchMiss(err)?.code, 'failure.shader-error');
      }
    }
  }
  const count = res.runs.flatMap(run => run.results.flatMap(r => Object.keys(r.stages))).length;
  const expected = res.runs.length * revisions.length * 3;
  assert.equal(count, expected);
  t.diagnostic(`${res.topology} FX22 build: ${count}/${expected} stage outcomes`);
});

test('FX22-4 构建命令：夹具影片不改时正常出图；改错一段片段原文后，错误不管从哪里冒出来，渲染器都以非零码退出、点名锚点、不留图', browserOnly, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6-fx22-')), still = stillIn(dir, t);
  try {
    const light = /错误\[failure\.shader-error\]：.*着色器补丁没命中（构建失败）：s6：着色器锚点缺失「vec3 outgoingLight = reflectedLight\.directDiffuse/;
    const okJobs = [
      ['ok', ''],
      ['ok187', 'three=187'],   // 夹具换成 r187 那一套（?three=187）
      ['chatty', 'log=1'],
      ['forge0', 'forge=1'],
      ['forge2', 'forge=1', '--samples', '4'],
      ['late', 'late=4&mute=1'],
    ];
    const failJobs = [
      ['load', 'corrupt=toon-light', light],                                        // 置 READY 之前预热时抛
      ['frame', 'corrupt=toon-light&when=frame', light],                            // render(t) 里抛
      ['console', 'corrupt=toon-light&when=console', light],                        // 页面自己接住、只打到控制台
      ['allow', 'corrupt=toon-light&when=console', light, '--allow-gl-errors'],     // --allow-gl-errors 不放行
      ['normal', 'corrupt=toon-beginnormal&when=frame', /错误\[failure\.shader-error\]：.*着色器锚点缺失「#include <beginnormal_vertex>」/],
      ['depth', 'corrupt=depth-begin-vertex&when=frame', /错误\[failure\.shader-error\]：.*着色器锚点缺失「#include <begin_vertex>」/],
      ['pcf', 'corrupt=pcf-kernel&when=frame', /错误\[failure\.shader-error\]：.*软阴影采样锚点缺失/],
      ['first', 'corrupt=shadow-return-first&when=frame', /错误\[failure\.shader-error\]：.*投影量化锚点缺失/],          // 几处同名锚点只坏头一处
      ['swallow', 'corrupt=toon-light&when=swallow', light],                        // 页面接住后什么都不打、照常画回退帧
      ['swallow-ss', 'corrupt=toon-light&when=swallow', light, '--samples', '4'],   // 同上，走超采样的 GPU 直出路径（lib/yuv.mjs，帧末只调 check()）
      ['swallow-first', 'corrupt=shadow-return-first&when=swallow', /错误\[failure\.shader-error\]：.*投影量化锚点缺失/],
      ['rename', 'corrupt=shadow-param-rename&when=frame', /错误\[failure\.shader-error\]：.*投影量化锚点缺失/],          // 头一个 getShadow 的形参连同返回一起改名
      ['frame-ss', 'corrupt=toon-light&when=frame', light, '--samples', '4'],        // render(t) 里抛，走超采样：同一个错误码（以前这一路是 failure.render-throw）
      ['swallow-mute', 'corrupt=toon-light&when=swallow&mute=1', light],            // 页面接住、画回退帧，console.error 也被页面静音
      // 只在 ID 图回调里冒出来的补丁错，页面接住 + 静音 console.error + 超采样（lib/yuv.mjs 的 GPU 直出）：帧落盘之前读同一份致命记录
      ['id-callback-mute-ss', 'probe=id-callback&when=swallow&mute=1', /错误\[failure\.shader-error\]：.*s6-id-callback：着色器锚点缺失「#include <color_fragment>」/, '--samples', '4'],
      ['id-callback', 'probe=id-callback', /错误\[failure\.shader-error\]：.*s6-id-callback：着色器锚点缺失「#include <color_fragment>」/],   // 只在 ID 图里冒出来的补丁错
      // 同上，但出错的 inject 来自 patch.js 的另一个模块实例（地址带 #片段：请求地址里没有它；patch%2Ejs：同一个文件的另一种写法，按路径认不出）：
      // 错记在那个实例里，渲染器靠登记口照样读到；超采样四个子帧各记一条，读出来正好 4 条（两路读法不重复算）
      ['id-callback-frag', 'probe=id-callback&when=swallow&mute=1&patch=/engine/shade/patch.js%23calibration', /错误\[failure\.shader-error\]：.*s6-id-callback：着色器锚点缺失「#include <color_fragment>」/],
      ['id-callback-frag-ss', 'probe=id-callback&when=swallow&mute=1&patch=/engine/shade/patch.js%23calibration', /错误\[failure\.shader-error\]：.*s6-id-callback：着色器锚点缺失「#include <color_fragment>」.*（共 4 处）/, '--samples', '4'],
      ['id-callback-alias', 'probe=id-callback&when=swallow&mute=1&patch=/engine/shade/patch%252Ejs', /错误\[failure\.shader-error\]：.*s6-id-callback：着色器锚点缺失「#include <color_fragment>」/],
      ['first-187', 'three=187&corrupt=shadow-return-first&when=swallow', /错误\[failure\.shader-error\]：.*投影量化锚点缺失（three r187）/],   // r187 那一套：五处里只坏头一处
      // 合法 GLSL、语义没变的改写（头一处返回里夹一段块注释；函数头与返回各用一段块注释顶替空格）：投影块不是对拍过的原文了，两版都判失败
      // （以前按文本数返回，核过了却漏换头一处，退出码 0、图里头一个 getShadow 的投影没量化）
      ['comment', 'corrupt=shadow-return-comment&when=swallow', /错误\[failure\.shader-error\]：.*投影量化锚点缺失（three r170）：投影块 shadowmap_pars_fragment 不是对拍过的原文/],
      ['comment-187', 'three=187&corrupt=shadow-return-comment&when=swallow', /错误\[failure\.shader-error\]：.*投影量化锚点缺失（three r187）/],
      ['comment-space', 'corrupt=shadow-comment-space&when=swallow', /错误\[failure\.shader-error\]：.*投影量化锚点缺失（three r170）/],
      ['comment-space-187', 'three=187&corrupt=shadow-comment-space&when=swallow', /错误\[failure\.shader-error\]：.*投影量化锚点缺失（three r187）/, '--samples', '4'],
    ];
    const allJobs = [
      ...okJobs.map(([name, query, ...more]) => ({ name, query, more })),
      ...failJobs.map(([name, query, , ...more]) => ({ name, query, more })),
    ];
    const ran = new Map(await mapPool(allJobs, STILL_CONCURRENCY, async (j, _i, signal) => [j.name, await still(j.name, j.query, { signal, more: j.more })], { onAbort: cleanupLookChildren }));

    const ok = ran.get('ok');
    assert.deepEqual([ok.status, ok.png], [0, true], `夹具影片本身要能出图：${ok.stderr}`);
    const ok187 = ran.get('ok187');
    assert.deepEqual([ok187.status, ok187.png], [0, true], `夹具影片换成 r187 也要能出图：${ok187.stderr}`);
    // 作品自己的日志里带着「变体对不上了」这样的字样（console.info / console.warn），与着色器无关：照常出图
    const chatty = ran.get('chatty');
    assert.deepEqual([chatty.status, chatty.png], [0, true], `普通日志不能被当成补丁没命中：${chatty.stderr.slice(-400)}`);
    assert.doesNotMatch(chatty.stderr, /failure\.shader-error/);
    // 页面往以前那个全局符号键上塞一条合成记录、再往 console.error 打一行带机器前缀的字：记录只认 patch.js 模块闭包里的，着色器没出错就照常出图
    for (const [name, more] of [['forge0', []], ['forge2', ['--samples', '4']]]) {
      const forge = ran.get(name);
      assert.deepEqual([forge.status, forge.png], [0, true], `页面伪造的记录不能判构建失败（${more.join(' ')}）：${forge.stderr.slice(-400)}`);
      assert.doesNotMatch(forge.stderr, /failure\.shader-error/);
    }
    for (const [name, query, want] of failJobs) {
      const r = ran.get(name);
      assert.equal(r.status, 1, `${name}（${query}）应当以退出码 1 失败，实际 ${r.status}：${r.stderr.slice(-400)}`);
      assert.match(r.stderr, new RegExp(want.source.replace('（three r170', `（three r${THREE.REVISION}`)), `${name}：报错里要点名缺的锚点`);
      assert.equal(r.png, false, `${name}：不能留下一张没打补丁的图`);
    }
    // render(t) 照常画完、返回之后 4 毫秒才冒出来的补丁错（页面里没等的异步活），页面接住、静音、画回退帧：出帧前那次读记录已经过了，
    // 截图之后再读一次。要么判失败不留图；要么错冒出来时图已经截完，留下的是没受影响的那一帧。不能留下回退帧（以前单采样退出码 0、留的就是它）
    const late = ran.get('late');
    assert.ok(late.status === 1 ? !late.png && /错误\[failure\.shader-error\]：.*s6-late：着色器锚点缺失/.test(late.stderr) : late.status === 0 && fs.readFileSync(late.file).equals(fs.readFileSync(ok.file)),
      `late：退出码 ${late.status}，${late.png ? '留了图' : '没留图'}：${late.stderr.slice(-400)}`);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('FX22-6 CSP 正文核验与同源 iframe Blob：两版在单采样和四倍采样下都执行正式出图命令', browserOnly, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6-fx22-')), still = stillIn(dir, t);
  try {
    const combos = [];
    for (const rev of revisions) for (const samples of [1, 4]) combos.push({ rev, samples });
    const jobs = combos.flatMap(({ rev, samples }) => [
      { key: `${rev}-${samples}-frame-blob`, query: `three=${rev}&csp=1&patch=frame-blob&probe=id-callback&when=swallow&mute=1`, samples },
      { key: `${rev}-${samples}-clean`, query: `three=${rev}&`, samples },
      { key: `${rev}-${samples}-forge`, query: `three=${rev}&csp=1&forge=1&patch=frame-other`, samples },
    ]);
    const ran = new Map(await mapPool(jobs, STILL_CONCURRENCY, async (j, _i, signal) => [j.key, await still(j.key, j.query, { signal, more: ['--samples', String(j.samples)] })], { onAbort: cleanupLookChildren }));
    for (const { rev, samples } of combos) {
      await t.test(`r${rev} ×${samples} CSP 下主文档导入同源 iframe 创建的补丁`, () => {
        const miss = ran.get(`${rev}-${samples}-frame-blob`);
        assert.deepEqual([miss.status, miss.png], [1, false], miss.stderr);
        assert.match(miss.stderr, /错误\[failure\.shader-error\]：.*s6-id-callback：着色器锚点缺失「#include <color_fragment>」/);
      });
      await t.test(`r${rev} ×${samples} CSP 下的健康页`, () => {
        const clean = ran.get(`${rev}-${samples}-clean`), forge = ran.get(`${rev}-${samples}-forge`);
        assert.deepEqual([clean.status, clean.png], [0, true], clean.stderr);
        assert.deepEqual([forge.status, forge.png], [0, true], forge.stderr);
        assert.ok(fs.readFileSync(clean.file).equals(fs.readFileSync(forge.file)), '与同版本、同采样的正常 PNG 逐字节相等');
      });
    }
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('FX22-5 构建命令（四审两项与交付前红队四项）：材质参数里的注释、假锚点不把补丁引到不生效的地方；空消息的读出口挡不住真的补丁错，合成的读出口冒充不了补丁错；页面挡住 fetch、换地址加载 patch.js 也读得到', browserOnly, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6-fx22-')), still = stillIn(dir, t), same = (a, b) => a.png && fs.readFileSync(a.file).equals(fs.readFileSync(b.file));
  const fails = (r, want, what) => {
    assert.equal(r.status, 1, `${what} 应当以退出码 1 失败，实际 ${r.status}：${r.stderr.slice(-400)}`);
    assert.match(r.stderr, new RegExp('错误\\[failure\\.shader-error\\]：.*' + want.source), `${what}：报错里要点名锚点`);
    assert.equal(r.png, false, `${what}：不能留图`);
  };
  const ID_MISS = /s6-id-callback：着色器锚点缺失「#include <color_fragment>」/;
  const CSP_ADDRS = ['/engine/shade/patch.js%23calibration', '/engine/shade//patch.js', 'blob', 'data'];
  try {
    const jobs = [];
    for (const rev of revisions) {
      const three = rev === '187' ? 'three=187&' : '';
      jobs.push(['ok' + rev, three.slice(0, -1)]);
      for (const pars of ['block', 'line']) jobs.push([`pars-${pars}-${rev}`, `${three}pars=${pars}`]);
      jobs.push([`pars-dead-${rev}`, `${three}pars=dead`]);
      for (const pars of ['hide-splice', 'hide-unroll']) jobs.push([`pars-${pars}-${rev}`, `${three}pars=${pars}&when=swallow&mute=1`]);
      jobs.push([`pars-off-${rev}`, `${three}pars=off&when=swallow&mute=1`]);
      for (const addr of CSP_ADDRS) jobs.push([`csp-${rev}-${encodeURIComponent(addr)}`, `${three}csp=1&probe=id-callback&when=swallow&mute=1&patch=${addr}`]);
      for (const more of [[], ['--samples', '4']]) {
        jobs.push([`junk-${rev}-${more.length}`, `${three}junk=1&probe=id-callback&when=swallow&mute=1&patch=/engine/shade/patch.js%23calibration`, ...more]);
        jobs.push([`forge-${rev}-${more.length}`, `${three}forge=1`, ...more]);
      }
    }
    jobs.push(['blob', 'probe=id-callback&when=swallow&mute=1&patch=blob']);
    const ran = new Map(await mapPool(jobs, STILL_CONCURRENCY, async ([name, query, ...more], _i, signal) => [name, await still(name, query, { signal, more })], { onAbort: cleanupLookChildren }));

    for (const rev of revisions) {
      const ok = ran.get('ok' + rev);
      assert.deepEqual([ok.status, ok.png], [0, true], `r${rev} 夹具影片本身要能出图：${ok.stderr.slice(-400)}`);
      // 材质的片元参数里先在注释里提到投影块的 #include（块注释 / 行注释）：补丁落在生效的那一条上，出的图与不带这段参数时逐字节相同
      // （以前量化过的投影块整段写进注释里，生效的那条 #include 展开成没量化的原版，退出码 0、图是错的）
      for (const pars of ['block', 'line']) {
        const r = ran.get(`pars-${pars}-${rev}`);
        assert.deepEqual([r.status, same(r, ok)], [0, true], `r${rev} pars=${pars}：要照常出图且与正常帧相同：${r.stderr.slice(-400)}`);
      }
      // 写在片元参数的预处理死分支里：钩子文本里的不当锚点，补丁照样落在原来那一条上，图与正常帧相同
      const dead = ran.get(`pars-dead-${rev}`);
      assert.deepEqual([dead.status, same(dead, ok)], [0, true], `r${rev} pars=dead：要照常出图且与正常帧相同：${dead.stderr.slice(-400)}`);
      // 片元参数把原来的锚点全盖住、在死分支里另写一套（行续接的注释、three 的 0 次循环展开）：补丁不落进死分支，构建失败或图与正常帧相同
      for (const pars of ['hide-splice', 'hide-unroll']) {
        const r = ran.get(`pars-${pars}-${rev}`);
        assert.ok(r.status === 1 ? !r.png && /错误\[failure\.shader-error\]/.test(r.stderr) : r.status === 0 && same(r, ok), `r${rev} pars=${pars}：退出码 ${r.status}，${r.png ? '留了图' : '没留图'}：${r.stderr.slice(-400)}`);
      }
      // 生效的那条被注释掉：没有可打的地方，构建失败
      fails(ran.get(`pars-off-${rev}`), /着色器锚点缺失「#include <shadowmap_pars_fragment>」/, `r${rev} pars=off`);
      // HTTP 模块由宿主核验，blob: 和 data: 的源码在页面内核验。三条路径均可在 connect-src 'none' 下读取真实错误。
      for (const addr of CSP_ADDRS) fails(ran.get(`csp-${rev}-${encodeURIComponent(addr)}`), ID_MISS, `r${rev} csp ${addr}`);
      for (const more of [[], ['--samples', '4']]) {
        // 页面先往登记口塞只回空消息的读出口，真的补丁错记在 patch.js#calibration 那个实例里，页面接住、静音、画回退帧：照样判失败，只数真的
        const junk = ran.get(`junk-${rev}-${more.length}`);
        fails(junk, ID_MISS, `r${rev} junk ${more.join(' ')}`);
        assert.equal(/（共 4 处）/.test(junk.stderr), more.length > 0, `r${rev} junk ${more.join(' ')}：空消息不计数：${junk.stderr.slice(-300)}`);
        // 着色器一切正常，页面往登记口塞合成的读出口 / 自造的报错模块：不判失败，图与正常帧相同
        const forge = ran.get(`forge-${rev}-${more.length}`);
        assert.deepEqual([forge.status, forge.png, more.length > 0 || same(forge, ok)], [0, true, true], `r${rev} forge ${more.join(' ')}：合成的记录不能判构建失败：${forge.stderr.slice(-400)}`);
        assert.doesNotMatch(forge.stderr, /failure\.shader-error/);
      }
    }
    // patch.js 的原文装进 blob: 地址再导入（不是 patch.js 的路径，请求记录里认不出）：是引擎的原文，它记的错照样读到
    fails(ran.get('blob'), ID_MISS, 'patch=blob');
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('FX22-7 确定性进程组清理：子进程拉起忽略 SIGTERM 的孙进程在超时或提前退出后整组清零无残留', { skip: WIN && 'POSIX 进程组测试' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6-fx22-teardown-'));
  const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
  try {
    // 1) 超时终止：子进程与忽略 SIGTERM 的孙进程均在返回前彻底退出
    const timeoutPidFile = path.join(dir, 'timeout-grandchild.pid');
    const timeoutLeader = `const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); const fs = require('node:fs'); const t = process.env.BM_PIDFILE + '.tmp'; fs.writeFileSync(t, String(process.pid)); fs.renameSync(t, process.env.BM_PIDFILE); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'ignore'] });
setInterval(() => {}, 1000);`;
    const rTimeout = await runLookChildInGroup(process.execPath, ['-e', timeoutLeader], { env: { ...process.env, BM_PIDFILE: timeoutPidFile }, timeoutMs: 1500 });
    assert.equal(rTimeout.timedOut, true);
    const timeoutGrandchild = Number(fs.readFileSync(timeoutPidFile, 'utf8'));
    assert.equal(pidAlive(timeoutGrandchild), false, `超时清理后孙进程 ${timeoutGrandchild} 必须已彻底退出`);

    // 2) 首领正常退出但留存孙进程：检测为 leaked=true、强杀整组并在返回前确认彻底清空
    const leakPidFile = path.join(dir, 'leak-grandchild.pid');
    const leakLeader = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); const fs = require('node:fs'); const t = process.env.BM_PIDFILE + '.tmp'; fs.writeFileSync(t, String(process.pid)); fs.renameSync(t, process.env.BM_PIDFILE); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'ignore'] });
g.unref();
const wait = setInterval(() => { if (require('node:fs').existsSync(process.env.BM_PIDFILE)) { clearInterval(wait); process.exit(0); } }, 20);`;
    const rLeak = await runLookChildInGroup(process.execPath, ['-e', leakLeader], { env: { ...process.env, BM_PIDFILE: leakPidFile }, timeoutMs: 10000 });
    assert.equal(rLeak.timedOut, false);
    assert.equal(rLeak.leaked, true, '首领退出后组内仍有孙进程必须被检出');
    const leakGrandchild = Number(fs.readFileSync(leakPidFile, 'utf8'));
    assert.equal(pidAlive(leakGrandchild), false, `残留检出并清理后孙进程 ${leakGrandchild} 必须已彻底退出`);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('FX22-8 并发池失败中止与 allSettled 收口：单作业抛错立即中止兄弟子进程、等全部 worker 落定后才 reject，清理目录后零新增 spawn 且目录不被重建', { skip: WIN && 'POSIX 进程组测试' }, async t => {
  const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
  const siblingScript = `const fs = require('node:fs');
const path = require('node:path');
const [readyFile, targetDir] = process.argv.slice(1);
const tmp = readyFile + '.tmp';
fs.writeFileSync(tmp, String(process.pid));
fs.renameSync(tmp, readyFile);
setTimeout(() => { fs.mkdirSync(path.join(targetDir, 'recreated-by-sibling'), { recursive: true }); }, 120);
setInterval(() => {}, 1000);`;

  for (const { label, useOnAbort } of [
    { label: '带 onAbort: cleanupLookChildren（still.mjs 并发池路径）', useOnAbort: true },
    { label: '不传 onAbort、纯靠 AbortSignal 传播中止（verifyShaderPatchBuild 路径）', useOnAbort: false },
  ]) {
    await t.test(label, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6-fx22-pool-abort-'));
      const readyFile = path.join(dir, 'sibling.pid');
      const recreatedDir = path.join(dir, 'recreated-by-sibling');
      const started = [];
      let spawnCount = 0, siblingSettled = false, siblingPid = null, siblingResult = null, siblingSignalAborted = false;
      const jobs = ['fail-first', 'sibling-running', 'queued-2', 'queued-3', 'queued-4'];
      let caught = null;
      try {
        try {
          await mapPool(jobs, 2, async (job, _i, signal) => {
            started.push(job);
            if (job === 'fail-first') {
              for (let step = 0; step < 250 && !fs.existsSync(readyFile); step++) {
                // watchdog: 等待兄弟子进程写出 readyFile 的有界握手轮询，非精度断言尺子
                await new Promise(resolve => setTimeout(resolve, 20));
              }
              assert.equal(fs.existsSync(readyFile), true, '兄弟子进程应在触发首错前完成就绪握手');
              throw new Error('boom-p1-1');
            }
            if (signal.aborted) throw signal.reason ?? new Error('aborted');
            spawnCount++;
            try {
              const r = await runLookChildInGroup(process.execPath, ['-e', siblingScript, readyFile, dir], {
                timeoutMs: 15000,
                signal,
              });
              siblingResult = r;
              siblingSignalAborted = signal.aborted;
              if (r.aborted || signal.aborted) throw signal.reason ?? new Error('aborted');
              if (r.signal !== null) throw new Error(`killed by ${r.signal}`);
            } finally {
              if (job === 'sibling-running') {
                siblingPid = Number(fs.readFileSync(readyFile, 'utf8'));
                siblingSettled = true;
              }
            }
          }, useOnAbort ? { onAbort: cleanupLookChildren } : {});
        } catch (err) {
          caught = err;
        }
        assert.match(caught?.message ?? '', /boom-p1-1/, 'mapPool 必须重抛首错');
        assert.equal(siblingSettled, true, 'mapPool 必须在全部兄弟 worker 经 allSettled 落定后才 reject');
        assert.equal(siblingSignalAborted, true, '兄弟任务必须收到 AbortSignal 中止（防止仅靠 onAbort 掩盖 ac.abort 缺失）');
        assert.equal(siblingResult?.aborted, true, '兄弟子进程必须以 aborted=true 结束');
        assert.equal(siblingResult?.timedOut, false, '兄弟子进程必须被即时中止而非等到 15s 超时');
        assert.equal(fs.existsSync(recreatedDir), false, '在 rmSync(dir) 之前兄弟子进程不得落地 recreated-by-sibling');
        assert.deepEqual(started, ['fail-first', 'sibling-running'], '中止后队列中剩余作业不得再被拉起');
        assert.equal(spawnCount, 1, '仅在途兄弟拉起过 1 次子进程，中止后零新增 spawn');
        assert.ok(Number.isSafeInteger(siblingPid) && siblingPid > 0, `兄弟子进程 pid 非法：${siblingPid}`);
        assert.equal(pidAlive(siblingPid), false, `兄弟子进程 ${siblingPid} 在 mapPool reject 时必须已被彻底清除`);
      } finally {
        await fsRetryRm(dir, { recursive: true, force: true });
      }
      await cleanupLookChildren();
      // watchdog: 延迟写入负向观测窗（验证残余兄弟任务不再重建目录），非精度断言尺子
      await new Promise(resolve => setTimeout(resolve, 180));
      assert.equal(spawnCount, 1, 'cleanupLookChildren 返回后不得再新增 spawn');
      assert.equal(fs.existsSync(dir), false, '已清理的临时目录不得被残余兄弟任务重建');
    });
  }
});
