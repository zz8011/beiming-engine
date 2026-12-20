// Poly Haven 外置 CC0 资产锁定清单与 CLI 的离线确定性测试：临时目录 + 注入 fetch，不联网。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  LICENSE, REPO_ROOT, ROUTE_PROFILES, cachePathOf, listLookdevLightingPresets, loadPolyhavenLock,
  lockFilesOf, resolveCacheDir, resolvePolyhavenAsset, safeRelPath, selectRouteAssetProfile, validatePolyhavenLock, verifyCachedAsset,
} from './polyhaven.mjs';

const CLI = path.join(REPO_ROOT, 'tools', 'assets', 'polyhaven.mjs');
const lock = loadPolyhavenLock();
const clone = () => structuredClone(lock);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'beiming-polyhaven-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

// 名字过滤（run-tests --grep / --skip-grep）下被滤掉的用例不算欠样本：只报告、不判定分母。
const NAME_FILTERED = process.execArgv.some(a => /^--test-(name|skip)-pattern/.test(a));
const md5 = b => createHash('md5').update(b).digest('hex');
// 逐条 P2 的真实样本登记：子进程脚本 exit 0（其中断言全部通过）后父进程才记一笔，缺一条即整文件 FAIL。
const P2_ITEMS = ['EXP-PR259-P2-2', 'EXP-PR259-P2-4'];
const p2Seen = new Set();
const markP2 = (...ids) => ids.forEach(id => { assert.ok(P2_ITEMS.includes(id), id); p2Seen.add(id); });
after(() => {
  console.log(`# p2_items_verified=${p2Seen.size}/${P2_ITEMS.length} scope=polyhaven${NAME_FILTERED ? ' name-filtered，未判定' : ''} (${P2_ITEMS.join(' ')})`);
  if (!NAME_FILTERED) assert.deepEqual(P2_ITEMS.filter(id => !p2Seen.has(id)), []);
});
const sha256 = b => createHash('sha256').update(b).digest('hex');
const bytes = Buffer.from('#?RADIANCE\nbeiming polyhaven offline fixture\n'.repeat(64));
const fixture = { id: 'test_fixture', type: 'hdri', map: 'hdri', res: '1k', fmt: 'hdr', path: 'hdris/test_fixture/test_fixture_1k.hdr', url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/test_fixture_1k.hdr', size: bytes.length, md5: md5(bytes) };
function runToolScript(body) {
  const cliUrl = pathToFileURL(CLI).href;
  const engUrl = pathToFileURL(path.join(REPO_ROOT, 'engine', 'assets', 'polyhaven.mjs')).href;
  const script = [
    "import assert from 'node:assert/strict';",
    "import { createHash } from 'node:crypto';",
    "import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    `import * as T from ${JSON.stringify(cliUrl)};`,
    `import * as E from ${JSON.stringify(engUrl)};`,
    body,
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: REPO_ROOT,
    input: script,
    encoding: 'utf8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(r.status, 0, `工具子进程失败 (exit=${r.status}, err=${r.error?.message ?? 'none'}):\n${r.stderr}\n${r.stdout}`);
  return r;
}

test('真实锁清单：样本分母达标且全部合规（0 样本直接 FAIL）', () => {
  const v = validatePolyhavenLock(lock);
  console.log(`# polyhaven 样本分母：hdris=${v.counts.hdris} textures=${v.counts.textures} models=${v.counts.models} lookdevPresets=${v.counts.lookdevPresets} files=${v.counts.files}`);
  assert.deepEqual(v.errors, []);
  assert.ok(v.counts.hdris >= 24, `hdris=${v.counts.hdris}`);
  assert.ok(v.counts.textures >= 15, `textures=${v.counts.textures}`);
  assert.ok(v.counts.models >= 6, `models=${v.counts.models}`);
  assert.ok(v.counts.lookdevPresets >= 3, `lookdevPresets=${v.counts.lookdevPresets}`);
  const cats = type => Object.values(lock.assets).filter(a => a.type === type).reduce((m, a) => ({ ...m, [a.category]: (m[a.category] ?? 0) + 1 }), {});
  assert.deepEqual(Object.keys(cats('hdri')).sort(), ['indoor', 'night', 'puresky', 'studio', 'sun_day', 'sunset_dusk']);
  for (const [c, n] of Object.entries(cats('texture'))) assert.ok(n >= 3, `材质类 ${c} 只有 ${n} 套`);
  assert.equal(Object.keys(cats('texture')).length, 5);
  for (const a of Object.values(lock.assets)) assert.equal(a.license, LICENSE);
  for (const id of ['brown_photostudio_02', 'kloppenheim_02', 'book_pattern', 'tea_set_01']) assert.ok(lock.assets[id], id);
});

test('非 CC0 许可、错 schema、伪 MD5、非官方下载域一律拒绝', () => {
  const l = clone();
  l.assets.plywood.license = 'CC-BY-4.0';
  l.assets.studio_small_09.files[0].md5 = 'not-a-real-md5';
  l.assets.lebombo.files[0].url = 'https://evil.example.com/lebombo_1k.hdr';
  l.schema = 'beiming.polyhaven/0';
  const v = validatePolyhavenLock(l);
  assert.equal(v.ok, false);
  for (const frag of ['plywood.license', 'studio_small_09.files[0].md5', 'lebombo.files[0].url', 'schema']) assert.ok(v.errors.some(e => e.includes(frag)), frag);
  assert.throws(() => resolvePolyhavenAsset(l, 'plywood', { route: 'd' }), { code: 'contract.polyhaven-license' });
});

test('路径穿越：include 路径、上游文件名、资产 id、缓存目录落在仓库里都拒绝', () => {
  for (const bad of ['../x', 'a/../../b', '/etc/passwd', 'C:/x', 'a\\b', '', 'a//b', './a']) assert.equal(safeRelPath(bad), null, bad);
  assert.equal(safeRelPath('textures/plywood_diff_2k.jpg'), 'textures/plywood_diff_2k.jpg');
  const l = clone();
  const bundle = l.assets.tea_set_01.files.find(f => f.include?.length);
  bundle.include[0].path = '../../../.bashrc';
  l.assets.lebombo.files[0].url = 'https://dl.polyhaven.org/file/%2E%2E';
  l.assets['../evil'] = { ...l.assets.plywood };
  const v = validatePolyhavenLock(l);
  assert.ok(v.errors.some(e => e.includes('include[0].path 不安全')));
  assert.ok(v.errors.some(e => e.includes('lebombo.files[0]：上游文件名不安全')));
  assert.ok(v.errors.some(e => e.includes('assets.../evil')));
  assert.equal(cachePathOf({ id: 'x', type: 'hdri' }, { url: 'https://dl.polyhaven.org/file/..', map: 'hdri' }), null);
  assert.throws(() => resolveCacheDir({ cacheDir: path.join(REPO_ROOT, 'films', 'x') }), { code: 'usage.polyhaven-cache-in-repo' });
  assert.throws(() => resolveCacheDir({ cacheDir: REPO_ROOT }), { code: 'usage.polyhaven-cache-in-repo' });
});

test('缓存目录按规范路径 + 路径分量判定：仓内 ..cache 目录与指向仓库的符号链接都 Fail-Closed', () => {
  // `..cache` 是仓库里的普通目录名，不是上级目录；字符串前缀判断会把它误当成仓外
  for (const p of [path.join(REPO_ROOT, '..cache'), path.join(REPO_ROOT, '..cache', 'polyhaven'), path.join(REPO_ROOT, '...')]) {
    assert.throws(() => resolveCacheDir({ cacheDir: p }), { code: 'usage.polyhaven-cache-in-repo' }, p);
  }
  assert.throws(() => resolveCacheDir({ env: { BEIMING_CC0_CACHE_DIR: path.join(REPO_ROOT, '..cache') } }), { code: 'usage.polyhaven-cache-in-repo' });
  // 仓外、名字只是共享前缀的兄弟目录照常放行
  const sibling = `${REPO_ROOT}..cache`;
  assert.equal(resolveCacheDir({ cacheDir: sibling }), sibling);
  // 仓外符号链接（Windows 用 junction，免管理员权限）指回仓库：规范化后在仓内，拒绝；尚未创建的子目录也一样
  const links = path.join(tmp, 'links');
  mkdirSync(links, { recursive: true });
  const toRepo = path.join(links, 'to-repo');
  const toFilms = path.join(links, 'to-films');
  symlinkSync(REPO_ROOT, toRepo, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(path.join(REPO_ROOT, 'films'), toFilms, process.platform === 'win32' ? 'junction' : 'dir');
  for (const p of [toRepo, path.join(toRepo, 'cache'), path.join(toFilms, 'not-yet', 'polyhaven')]) {
    assert.throws(() => resolveCacheDir({ cacheDir: p }), { code: 'usage.polyhaven-cache-in-repo' }, p);
  }
  // 仓库根自己经符号链接传入，实际仓内路径同样拒绝
  assert.throws(() => resolveCacheDir({ cacheDir: path.join(REPO_ROOT, 'out'), root: toRepo }), { code: 'usage.polyhaven-cache-in-repo' });
  // 悬空链接解不开，无法证明不指向仓库，拒绝
  if (process.platform !== 'win32') {
    const dangling = path.join(links, 'dangling');
    symlinkSync(path.join(links, 'missing-target'), dangling);
    assert.throws(() => resolveCacheDir({ cacheDir: path.join(dangling, 'x') }), { code: 'usage.polyhaven-cache-unresolvable' });
  }
});

test('缓存目录解析：显式 > BEIMING_POLYHAVEN_CACHE_DIR > BEIMING_CC0_CACHE_DIR/polyhaven > ~/.cache/beiming/polyhaven', () => {
  const home = path.join(tmp, 'home');
  assert.equal(resolveCacheDir({ cacheDir: path.join(tmp, 'a'), env: { BEIMING_POLYHAVEN_CACHE_DIR: path.join(tmp, 'b') }, home }), path.join(tmp, 'a'));
  assert.equal(resolveCacheDir({ env: { BEIMING_POLYHAVEN_CACHE_DIR: path.join(tmp, 'b'), BEIMING_CC0_CACHE_DIR: path.join(tmp, 'c') }, home }), path.join(tmp, 'b'));
  assert.equal(resolveCacheDir({ env: { BEIMING_CC0_CACHE_DIR: path.join(tmp, 'c') }, home }), path.join(tmp, 'c', 'polyhaven'));
  assert.equal(resolveCacheDir({ env: {}, home }), path.join(home, '.cache', 'beiming', 'polyhaven'));
});

test('A/C 实时路线：超 2k 拦截、只给 ARM + OpenGL 法线 + 漫反射 jpg；D 光追放行 8k EXR 与 DCC 包', () => {
  assert.equal(selectRouteAssetProfile('A').maxRes, '2k');
  assert.throws(() => selectRouteAssetProfile('b'), { code: 'usage.polyhaven-route' });
  for (const route of ['a', 'c']) {
    assert.throws(() => resolvePolyhavenAsset(lock, 'studio_small_09', { route, res: '4k' }), { code: 'contract.polyhaven-route-res' });
    assert.throws(() => resolvePolyhavenAsset(lock, 'plywood', { route, res: '8k' }), { code: 'contract.polyhaven-route-res' });
    assert.throws(() => resolvePolyhavenAsset(lock, 'tea_set_01', { route, fmt: 'blend' }), { code: 'contract.polyhaven-route-format' });
    const tex = resolvePolyhavenAsset(lock, 'plywood', { route });
    assert.equal(tex.res, '2k');
    assert.deepEqual(tex.files.map(f => `${f.map}.${f.fmt}`), ['arm.jpg', 'nor_gl.jpg', 'diff.jpg']);
    const hdri = resolvePolyhavenAsset(lock, 'studio_small_09', { route });
    assert.equal(hdri.fmt, 'hdr');
    assert.ok(['1k', '2k'].includes(hdri.res));
  }
  const d = resolvePolyhavenAsset(lock, 'studio_small_09', { route: 'd', res: '8k', fmt: 'exr' });
  assert.equal(d.files[0].path, 'hdris/studio_small_09/studio_small_09_8k.exr');
  assert.ok(d.files[0].size > 10 * 1048576);
  for (const fmt of ['blend', 'gltf', 'usd']) assert.equal(resolvePolyhavenAsset(lock, 'tea_set_01', { route: 'd', fmt }).fmt, fmt);
  const mtlx = resolvePolyhavenAsset(lock, 'plywood', { route: 'd', fmt: 'mtlx' });
  assert.ok(mtlx.files[0].include.length > 0 && mtlx.files[0].include.every(i => i.path.startsWith(`textures/plywood/mtlx-${mtlx.res}/`)));
  assert.throws(() => resolvePolyhavenAsset(lock, 'no_such_asset', { route: 'd' }), { code: 'contract.polyhaven-unknown' });
});

test('LookDev 基准光棚预设组可查询并带白平衡 / EV 上限', () => {
  const presets = listLookdevLightingPresets(lock);
  assert.deepEqual(presets.map(p => p.name).sort(), ['lookdev-core', 'outdoor-day-night', 'studio-pack']);
  const core = presets.find(p => p.name === 'lookdev-core');
  assert.ok(core.hdris.length >= 3 && core.hdris.every(h => h.category && Number.isFinite(h.whitebalance) && Number.isFinite(h.evs_cap)));
  assert.ok(presets.find(p => p.name === 'studio-pack').hdris.every(h => h.category === 'studio'));
  assert.deepEqual(new Set(presets.find(p => p.name === 'outdoor-day-night').hdris.map(h => h.category)).has('night'), true);
});

test('下载：MD5 对上才落盘并写 SHA-256 溯源凭证；篡改字节 / 凭证 / 传输都被识破', () => {
  const cacheDir = path.join(tmp, 'cache-dl');
  const evilDir = path.join(tmp, 'cache-evil');
  runToolScript(`
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64');
    const fixture = ${JSON.stringify(fixture)};
    const sha256 = b => createHash('sha256').update(b).digest('hex');
    const okFetch = body => async () => new Response(body);
    const cacheDir = ${JSON.stringify(cacheDir)};
    const evilDir = ${JSON.stringify(evilDir)};
    const r = await T.downloadFile(fixture, { cacheDir, fetchFn: okFetch(bytes), now: () => '2026-12-15T00:00:00Z' });
    assert.equal(r.status, 'downloaded');
    const abs = path.join(cacheDir, ...fixture.path.split('/'));
    const proof = JSON.parse(readFileSync(abs + E.SIDECAR_SUFFIX, 'utf8'));
    assert.equal(proof.sha256, sha256(bytes));
    assert.equal(proof.license, E.LICENSE);
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir, strict: true })).status, 'ok');
    assert.equal((await T.downloadFile(fixture, { cacheDir, fetchFn: () => { throw new Error('不该再联网'); } })).status, 'cached');

    const tampered = Buffer.from(bytes); tampered[3] ^= 0xff;
    writeFileSync(abs, tampered);
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir })).status, 'md5-mismatch');
    writeFileSync(abs, bytes);
    writeFileSync(abs + E.SIDECAR_SUFFIX, JSON.stringify({ ...proof, sha256: '0'.repeat(64) }));
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir })).status, 'sha256-mismatch');
    rmSync(abs + E.SIDECAR_SUFFIX);
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir })).status, 'no-sidecar');
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir, strict: true })).ok, false);
    writeFileSync(abs, bytes.subarray(1));
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir })).status, 'size-mismatch');

    await assert.rejects(T.downloadFile(fixture, { cacheDir: evilDir, fetchFn: okFetch(tampered) }), { code: 'contract.polyhaven-checksum' });
    const dir = path.join(evilDir, 'hdris', 'test_fixture');
    assert.deepEqual(readdirSync(dir), [], '校验失败不留半成品与成品');
  `);
});

test('并发下载同一未缓存资产：各写独占临时文件，全部成功、内容一致、不留半成品', () => {
  const cacheDir = path.join(tmp, 'cache-concurrent');
  runToolScript(`
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64');
    const fixture = ${JSON.stringify(fixture)};
    const sha256 = b => createHash('sha256').update(b).digest('hex');
    const cacheDir = ${JSON.stringify(cacheDir)};
    const slowFetch = async () => new Response(new ReadableStream({
      async start(ctrl) {
        for (let i = 0; i < bytes.length; i += 256) { await new Promise(r => setTimeout(r, 2)); ctrl.enqueue(bytes.subarray(i, i + 256)); }
        ctrl.close();
      },
    }));
    const runs = await Promise.allSettled([1, 2, 3].map(() => T.downloadFile(fixture, { cacheDir, fetchFn: slowFetch })));
    assert.deepEqual(runs.map(r => r.status), ['fulfilled', 'fulfilled', 'fulfilled'], runs.map(r => r.reason?.message).join(' / '));
    assert.ok(runs.every(r => r.value.status === 'downloaded' && r.value.sha256 === sha256(bytes)));
    const abs = path.join(cacheDir, ...fixture.path.split('/'));
    assert.deepEqual(readFileSync(abs), bytes);
    assert.equal(JSON.parse(readFileSync(abs + E.SIDECAR_SUFFIX, 'utf8')).sha256, sha256(bytes));
    assert.deepEqual(readdirSync(path.dirname(abs)).sort(), [path.basename(abs), path.basename(abs) + E.SIDECAR_SUFFIX].sort(), '不留 .part 临时文件');
    assert.equal((await E.verifyCachedAsset(fixture, { cacheDir, strict: true })).status, 'ok');
  `);
});

test('全部 PBR 材质都有底色贴图；上游 col_1 / coll1 / col1 等变体键与 glTF include 回退都识别', () => {
  const textures = Object.entries(lock.assets).filter(([, a]) => a.type === 'texture');
  const withColor = textures.filter(([, a]) => a.files.some(f => f.map === 'diff' && f.url && f.size > 0));
  console.log(`# polyhaven 底色覆盖：texturesWithColor=${withColor.length}/${textures.length}`);
  assert.ok(textures.length >= 15, `textures=${textures.length}`);
  assert.deepEqual(textures.filter(t => !withColor.includes(t)).map(([id]) => id), []);
  for (const id of ['fabric_pattern_07', 'leather_red_02', 'book_pattern']) {
    for (const route of ['a', 'c', 'd']) assert.ok(resolvePolyhavenAsset(lock, id, { route }).files.some(f => f.map === 'diff'), `${id} 在 ${route} 路线缺底色`);
  }
  runToolScript(`
    assert.equal(T.pickColorKey({ Diffuse: {}, col_1: {}, nor_gl: {} }), 'Diffuse');
    assert.equal(T.pickColorKey({ col_2: {}, col_1: {}, col_03: {} }), 'col_1');
    assert.equal(T.pickColorKey({ coll2: {}, coll1: {} }), 'coll1');
    assert.equal(T.pickColorKey({ col2: {}, page: {}, col1: {} }), 'col1');
    assert.equal(T.pickColorKey({ ALBEDO: {} }), 'ALBEDO');
    assert.equal(T.pickColorKey({ col_a: {}, col_b: {}, gltf: { '1k': { gltf: { include: { 'textures/x_col_b_1k.jpg': {} } } } } }), 'col_b');
    assert.equal(T.pickColorKey({ nor_gl: {}, arm: {} }), null);
    assert.ok(T.COLOR_KEYS.includes('Diffuse'));
  `);
});

test('兼容 cc0-assets/polyhaven 旧布局（<id>/<include 路径>）', async () => {
  const cacheDir = path.join(tmp, 'cache-legacy');
  const inc = { ...fixture, id: 'tea_set_01', path: 'models/tea_set_01/gltf-1k/textures/x.jpg', includePath: 'textures/x.jpg' };
  const legacy = path.join(cacheDir, 'tea_set_01', 'textures');
  (await import('node:fs')).mkdirSync(legacy, { recursive: true });
  writeFileSync(path.join(legacy, 'x.jpg'), bytes);
  const v = await verifyCachedAsset(inc, { cacheDir });
  assert.equal(v.legacy, true);
  assert.equal(v.status, 'no-sidecar');
});

test('sync-lock：按上游 /info 与 /files 重建条目（注入 fetch），排版后可原样读回', () => {
  runToolScript(`
    const lock = E.loadPolyhavenLock();
    const api = {
      'https://api.polyhaven.com/info/demo_sky': { type: 0, name: 'Demo Sky', authors: { B: 'All', A: 'All' }, whitebalance: 5600, evs_cap: 14, files_hash: 'h' },
      'https://api.polyhaven.com/files/demo_sky': { hdri: { '1k': { hdr: { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/demo_sky_1k.hdr', size: 10, md5: 'a'.repeat(32) } }, '16k': { exr: { url: 'https://dl.polyhaven.org/x/demo_sky_16k.exr', size: 1, md5: 'b'.repeat(32) } } }, tonemapped: {} },
    };
    const fetchFn = async url => (api[url] ? new Response(JSON.stringify(api[url])) : new Response('nope', { status: 404 }));
    const a = await T.syncAsset('demo_sky', { type: 'hdri', category: 'puresky' }, { fetchFn });
    assert.deepEqual(a.authors, ['A', 'B']);
    assert.equal(a.whitebalance, 5600);
    assert.deepEqual(a.files.map(f => f.res + '/' + f.fmt), ['1k/hdr'], '只收 1k–8k，16k 不进锁');
    await assert.rejects(T.syncAsset('demo_sky', { type: 'texture', category: 'wood' }, { fetchFn }), { code: 'contract.polyhaven-type' });
    await assert.rejects(T.syncAsset('missing', { type: 'hdri', category: 'x' }, { fetchFn }), { code: 'contract.polyhaven-upstream-missing' });
    const text = T.formatLock(lock);
    assert.deepEqual(JSON.parse(text), lock);
    assert.equal(text, readFileSync(E.LOCK_FILE, 'utf8'), '锁文件须是 sync-lock 的规范排版');
    assert.equal(E.lockFilesOf(lock, 'tea_set_01').length > lock.assets.tea_set_01.files.length, true);
  `);
});

function cli(args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });
  let envl = null;
  try { envl = JSON.parse(r.stdout); } catch { /* 下面断言会报 */ }
  return { ...r, envl };
}

test('CLI --json 协议：list / verify 退出 0；超档位退出 4；用法错误退出 2；全都只有一个信封', () => {
  const cacheDir = path.join(tmp, 'cache-cli');
  const list = cli(['list', '--json', '--route', 'a']);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.envl.schemaVersion, 1);
  assert.equal(list.envl.ok, true);
  assert.ok(list.envl.data.counts.hdris >= 24);
  assert.ok(list.envl.data.assets.every(a => a.routeSelection && ['1k', '2k'].includes(a.routeSelection.res)));
  const presetList = cli(['list', '--json', '--preset', 'studio-pack']);
  assert.equal(presetList.envl.data.assets.length, 5);
  const verify = cli(['verify', '--json', '--cache-dir', cacheDir]);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(verify.envl.data.cached, 0);
  const over = cli(['fetch', '--id', 'studio_small_09', '--route', 'c', '--res', '8k', '--cache-dir', cacheDir, '--json']);
  assert.equal(over.status, 4);
  assert.equal(over.envl.error.code, 'contract.polyhaven-route-res');
  const dry = cli(['fetch', '--preset', 'lookdev-core', '--route', 'a', '--dry-run', '--cache-dir', cacheDir, '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.envl.data.files.length > 0 && dry.envl.outputs.length === 0);
  assert.equal(existsSync(cacheDir), false, '演练不写盘');
  const inRepo = cli(['verify', '--json', '--cache-dir', path.join(REPO_ROOT, 'films')]);
  assert.equal(inRepo.status, 2);
  const both = cli(['fetch', '--id', 'plywood', '--preset', 'studio-pack', '--json', '--cache-dir', cacheDir]);
  assert.equal(both.status, 2);
  const unknown = cli(['--no-such-flag', '--json']);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.envl.error.code, 'usage.unknown-option');
  const help = cli(['fetch', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /退出码/);
});

test('CLI search：只返回 CC0，标出已在锁里的资产（注入 fetch，子进程跑）', () => {
  const r = runToolScript(`
    const assets = { studio_small_09: { name: 'Studio Small 09', tags: ['studio'], download_count: 9 }, studio_new_99: { name: 'Studio New', tags: ['studio'], download_count: 5 }, studio_paid: { name: 'Studio Paid', license: 'CC-BY-4.0', tags: ['studio'] }, forest: { name: 'Forest', tags: ['tree'] } };
    globalThis.__BEIMING_POLYHAVEN_FETCH__ = async url => { assert.match(url, /assets\\?type=hdris$/); return new Response(JSON.stringify(assets)); };
    let out = '';
    const code = await T.main(['search', '--type', 'hdri', '--query', 'STUDIO', '--json'], { stdout: { write: s => { out += s; } }, stderr: { write: () => {} }, setExitCode: false, signals: false });
    assert.equal(code, 0);
    const env = JSON.parse(out);
    assert.deepEqual(env.data.results.map(r => [r.id, r.inLock, r.license]), [['studio_small_09', true, 'CC0-1.0'], ['studio_new_99', false, 'CC0-1.0']]);
  `);
  assert.equal(r.status, 0);
});

test('CLI fetch --json：outputs[].path 与 BEIMING_OUTPUTS_MANIFEST 指向真实落盘缓存文件（不用虚构前缀）', () => {
  const cacheDir = path.join(tmp, 'cache-fetch-outputs');
  const manifestPath = path.join(tmp, 'fetch-outputs-manifest.json');
  const hdr = lock.assets.studio_small_09.files.find(f => f.res === '1k' && f.fmt === 'hdr');
  assert.ok(hdr);

  const r = runToolScript(`
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64');
    const testLock = E.loadPolyhavenLock();
    const hdr = testLock.assets.studio_small_09.files.find(f => f.res === '1k' && f.fmt === 'hdr');
    hdr.size = bytes.length;
    hdr.md5 = createHash('md5').update(bytes).digest('hex');
    globalThis.__BEIMING_POLYHAVEN_LOCK__ = testLock;
    globalThis.__BEIMING_POLYHAVEN_FETCH__ = async url => {
      assert.equal(url, hdr.url);
      return new Response(bytes);
    };
    let out = '';
    const code = await T.main(
      ['fetch', '--id', 'studio_small_09', '--route', 'a', '--res', '1k', '--cache-dir', ${JSON.stringify(cacheDir)}, '--json'],
      {
        stdout: { write: s => { out += s; } },
        stderr: { write: () => {} },
        env: { ...process.env, BEIMING_OUTPUTS_MANIFEST: ${JSON.stringify(manifestPath)} },
        setExitCode: false,
        signals: false,
      },
    );
    assert.equal(code, 0);
    process.stdout.write(out);
  `);

  const envl = JSON.parse(r.stdout);
  assert.equal(envl.ok, true);
  assert.ok(envl.outputs.length >= 1, 'fetch 下载后 outputs 至少应有 1 条记录');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(manifest.outputs, envl.outputs);

  let verifiedOutputs = 0;
  for (const output of envl.outputs) {
    assert.equal(output.path.startsWith('polyhaven-cache/'), false, `禁止虚构路径前缀：${output.path}`);
    assert.ok(existsSync(output.path), `outputs[].path 不存在于磁盘：${output.path}`);
    const content = readFileSync(output.path);
    assert.deepEqual(content, bytes);
    assert.equal(sha256(content), output.sha256);
    assert.equal(path.resolve(output.path), path.join(cacheDir, 'hdris', 'studio_small_09', path.basename(hdr.url)));
    verifiedOutputs++;
  }
  console.log(`# polyhaven fetch outputs 实测：verifiedOutputs=${verifiedOutputs}`);
  assert.ok(verifiedOutputs >= 1);

  const rCached = runToolScript(`
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64');
    const testLock = E.loadPolyhavenLock();
    const hdr = testLock.assets.studio_small_09.files.find(f => f.res === '1k' && f.fmt === 'hdr');
    hdr.size = bytes.length;
    hdr.md5 = createHash('md5').update(bytes).digest('hex');
    globalThis.__BEIMING_POLYHAVEN_LOCK__ = testLock;
    globalThis.__BEIMING_POLYHAVEN_FETCH__ = async () => { throw new Error('已在缓存时不该再联网'); };
    let out = '';
    const code = await T.main(
      ['fetch', '--id', 'studio_small_09', '--route', 'a', '--res', '1k', '--cache-dir', ${JSON.stringify(cacheDir)}, '--json'],
      { stdout: { write: s => { out += s; } }, stderr: { write: () => {} }, setExitCode: false, signals: false },
    );
    assert.equal(code, 0);
    process.stdout.write(out);
  `);
  const envl2 = JSON.parse(rCached.stdout);
  assert.deepEqual(envl2.outputs, []);
});

test('路线档位表本身：A/C 上限 2k，D 上限 8k，三条路线都有默认值', () => {
  assert.deepEqual(Object.keys(ROUTE_PROFILES).sort(), ['a', 'c', 'd']);
  assert.equal(ROUTE_PROFILES.a.maxRes, '2k');
  assert.equal(ROUTE_PROFILES.c.maxRes, '2k');
  assert.equal(ROUTE_PROFILES.d.maxRes, '8k');
  assert.ok(ROUTE_PROFILES.d.bundles.includes('usd') && ROUTE_PROFILES.d.bundles.includes('mtlx'));
});

test('P1-1 负向：file.fmt/file.map 白名单与 cacheDir 防穿越守卫均 Fail-Closed', async () => {
  const outsideDir = path.join(tmp, 'p1-outside');
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'evil.gltf');
  writeFileSync(outsideFile, bytes);

  const cacheDir = path.join(tmp, 'p1-cache');
  mkdirSync(path.join(cacheDir, 'models', 'tea_set_01'), { recursive: true });

  const posixBad = { map: 'gltf', res: '1k', fmt: '../../../p1-outside', url: 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/evil.gltf', size: bytes.length, md5: md5(bytes) };
  const winBad = { map: 'gltf', res: '1k', fmt: '..\\..\\..\\p1-outside', url: 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/evil.gltf', size: bytes.length, md5: md5(bytes) };
  const nullByteBad = { map: 'gltf/evil', res: '1k', fmt: 'gltf\0', url: 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/evil.gltf', size: bytes.length, md5: md5(bytes) };

  const l = clone();
  l.assets.tea_set_01.files = [posixBad, winBad, nullByteBad];
  const v = validatePolyhavenLock(l);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some(e => e.includes('tea_set_01.files[0].fmt')));
  assert.ok(v.errors.some(e => e.includes('tea_set_01.files[1].fmt')));
  assert.ok(v.errors.some(e => e.includes('tea_set_01.files[2].map')));
  assert.ok(v.errors.some(e => e.includes('tea_set_01.files[2].fmt')));

  for (const entry of [posixBad, winBad, nullByteBad]) {
    assert.equal(cachePathOf({ id: 'tea_set_01', type: 'model' }, entry), null);
  }
  assert.throws(() => lockFilesOf(l, 'tea_set_01'), { code: 'contract.polyhaven-path' });

  for (const badPath of ['models/tea_set_01/../../../p1-outside/evil.gltf', 'models/tea_set_01/..\\..\\..\\p1-outside/evil.gltf']) {
    await assert.rejects(
      verifyCachedAsset({ ...fixture, id: 'tea_set_01', path: badPath }, { cacheDir }),
      { code: 'contract.polyhaven-path' },
    );
  }

  if (process.platform !== 'win32') {
    const linkPath = path.join(cacheDir, 'models', 'tea_set_01', 'escaped.gltf');
    symlinkSync(outsideFile, linkPath);
    await assert.rejects(
      verifyCachedAsset({ ...fixture, id: 'tea_set_01', path: 'models/tea_set_01/escaped.gltf' }, { cacheDir }),
      { code: 'contract.polyhaven-path' },
    );
  }

  runToolScript(`
    const cacheDir = ${JSON.stringify(cacheDir)};
    const badFile = { id: 'tea_set_01', type: 'model', map: 'gltf', res: '1k', fmt: '../../../p1-outside', path: 'models/tea_set_01/../../../p1-outside/evil.gltf', url: 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/evil.gltf', size: 16, md5: 'a'.repeat(32) };
    await assert.rejects(T.downloadFile(badFile, { cacheDir, fetchFn: async () => { throw new Error('越界路径不该联网'); } }), { code: 'contract.polyhaven-path', exitCode: 4 });
    await assert.rejects(T.downloadFile({ ...badFile, path: 'models/tea_set_01/..\\\\..\\\\..\\\\p1-outside/evil.gltf' }, { cacheDir, fetchFn: async () => { throw new Error('越界路径不该联网'); } }), { code: 'contract.polyhaven-path', exitCode: 4 });
  `);
});

test('P1-2 负向：syncAsset / sync-lock 遇上游非 CC0 许可（CC-BY-4.0 / "" / null）一律退出码 4 拒收且不写入 CC0-1.0', () => {
  const beforeLock = readFileSync(path.join(REPO_ROOT, 'engine', 'assets', 'polyhaven.lock.json'), 'utf8');
  runToolScript(`
    const baseFiles = { hdri: { '1k': { hdr: { url: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/demo_sky_1k.hdr', size: 10, md5: 'a'.repeat(32) } } } };
    for (const badLicense of ['CC-BY-4.0', '', null, 123]) {
      const api = {
        'https://api.polyhaven.com/info/demo_sky': { type: 0, name: 'Demo Sky', license: badLicense, authors: { A: 'All' }, whitebalance: 5600, evs_cap: 14, files_hash: 'h' },
        'https://api.polyhaven.com/files/demo_sky': baseFiles,
      };
      const fetchFn = async url => (api[url] ? new Response(JSON.stringify(api[url])) : new Response('nope', { status: 404 }));
      await assert.rejects(
        T.syncAsset('demo_sky', { type: 'hdri', category: 'puresky' }, { fetchFn }),
        err => err.code === 'contract.polyhaven-license' && err.exitCode === 4,
      );
    }

    globalThis.__BEIMING_POLYHAVEN_FETCH__ = async url => {
      if (url.includes('/info/')) return new Response(JSON.stringify({ type: 0, name: 'Bad License', license: 'CC-BY-4.0', authors: { A: 'All' } }));
      if (url.includes('/files/')) return new Response(JSON.stringify(baseFiles));
      return new Response('nope', { status: 404 });
    };
    let out = '';
    const code = await T.main(['sync-lock', '--write', '--json'], {
      stdout: { write: s => { out += s; } },
      stderr: { write: () => {} },
      setExitCode: false,
      signals: false,
    });
    assert.equal(code, 4);
    const env = JSON.parse(out);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'contract.polyhaven-license');
  `);
  const afterLock = readFileSync(path.join(REPO_ROOT, 'engine', 'assets', 'polyhaven.lock.json'), 'utf8');
  assert.equal(afterLock, beforeLock);
});

test('EXP-PR250-P2-1：直调 downloadFile 遇 file.id / includePath 越界经 toCli 抛带 exitCode=4 的 CliError', () => {
  const cacheDir = path.join(tmp, 'cache-p2-1');
  runToolScript(`
    const fixture = ${JSON.stringify(fixture)};
    const cacheDir = ${JSON.stringify(cacheDir)};
    const noNet = async () => { throw new Error('越界路径不该联网'); };
    await assert.rejects(
      T.downloadFile({ ...fixture, id: '../evil' }, { cacheDir, fetchFn: noNet }),
      err => err.code === 'contract.polyhaven-path' && err.exitCode === 4,
    );
    await assert.rejects(
      T.downloadFile({ ...fixture, includePath: '../../evil.jpg' }, { cacheDir, fetchFn: noNet }),
      err => err.code === 'contract.polyhaven-path' && err.exitCode === 4,
    );
  `);
});

test('EXP-PR250-P2-2：畸形 % 编码返回 contract 退出 4；getJson/downloadFile 支持 AbortSignal.timeout 与流式超限截断', () => {
  // 1. 畸形 % 编码不抛 URIError（避免退出 1），按不安全文件名报 contract 错（退出 4）
  for (const badUrl of ['https://dl.polyhaven.org/file/%E0%A4%A', 'https://dl.polyhaven.org/file/%ZZ.hdr']) {
    assert.equal(
      cachePathOf({ id: 'lebombo', type: 'hdri' }, { map: 'hdri', res: '1k', fmt: 'hdr', url: badUrl }),
      null,
      badUrl,
    );
  }
  const badLock = clone();
  badLock.assets.lebombo.files[0].url = 'https://dl.polyhaven.org/file/%E0%A4%A';
  const v = validatePolyhavenLock(badLock);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some(e => e.includes('lebombo.files[0]：上游文件名不安全')));

  const cacheDir = path.join(tmp, 'cache-p2-2');
  runToolScript(`
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64');
    const fixture = ${JSON.stringify(fixture)};
    const cacheDir = ${JSON.stringify(cacheDir)};

    // CLI 面对含畸形 % 编码的锁文件必须退出 4（contract.polyhaven-path / contract.polyhaven-lock），而非抛 URIError 退出 1
    const badLock = E.loadPolyhavenLock();
    badLock.assets.lebombo.files[0].url = 'https://dl.polyhaven.org/file/%E0%A4%A';
    const badLockFile = path.join(cacheDir, 'bad-percent.lock.json');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(badLockFile, JSON.stringify(badLock));
    assert.throws(() => E.loadPolyhavenLock({ file: badLockFile }), { code: 'contract.polyhaven-lock' });

    globalThis.__BEIMING_POLYHAVEN_LOCK__ = badLock;
    let out = '';
    const code = await T.main(
      ['fetch', '--id', 'lebombo', '--route', 'a', '--res', badLock.assets.lebombo.files[0].res, '--fmt', badLock.assets.lebombo.files[0].fmt, '--dry-run', '--cache-dir', path.join(cacheDir, 'dry'), '--json'],
      {
        stdout: { write: s => { out += s; } },
        stderr: { write: () => {} },
        setExitCode: false,
        signals: false,
      },
    );
    assert.equal(code, 4);
    assert.equal(JSON.parse(out).error.code, 'contract.polyhaven-path');

    // 2. getJson（via syncAsset）传 AbortSignal 并在超时后报 env.network (exitCode 3)
    let sawJsonSignal = false;
    const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
      sawJsonSignal = init?.signal instanceof AbortSignal;
      // 模拟挂起的真实 socket（保持事件循环存活直到 AbortSignal.timeout 触发）
      const keepAlive = setTimeout(() => {}, 10_000);
      init?.signal?.addEventListener('abort', () => { clearTimeout(keepAlive); reject(init.signal.reason); }, { once: true });
    });
    await assert.rejects(
      T.syncAsset('demo_sky', { type: 'hdri', category: 'puresky' }, { fetchFn: hangingFetch, timeoutMs: 30 }),
      err => err.code === 'env.network' && err.exitCode === 3,
    );
    assert.equal(sawJsonSignal, true, 'getJson 必须向 fetch 传 AbortSignal');

    // 3. downloadFile 响应流挂起超时报 env.network (exitCode 3) 且清理 .part
    let sawDlSignal = false;
    const hangingBodyFetch = async (_url, init) => {
      sawDlSignal = init?.signal instanceof AbortSignal;
      let keepAlive;
      return new Response(new ReadableStream({
        start(ctrl) {
          keepAlive = setTimeout(() => {}, 10_000);
          ctrl.enqueue(bytes.subarray(0, 16));
        },
        cancel() {
          clearTimeout(keepAlive);
        },
      }));
    };
    await assert.rejects(
      T.downloadFile(fixture, { cacheDir: path.join(cacheDir, 'timeout'), fetchFn: hangingBodyFetch, timeoutMs: 40 }),
      err => err.code === 'env.network' && err.exitCode === 3,
    );
    assert.equal(sawDlSignal, true, 'downloadFile 必须向 fetch 传 AbortSignal');
    assert.deepEqual(readdirSync(path.join(cacheDir, 'timeout', 'hdris', 'test_fixture')), [], '超时中断后不留 .part');

    // 4. downloadFile 流式大小截断：响应流超锁文件 size 立即中止，不消费整条超大流也不留文件
    let pulledChunks = 0;
    const oversizedFetch = async () => new Response(new ReadableStream({
      pull(ctrl) {
        pulledChunks++;
        if (pulledChunks > 200) { ctrl.close(); return; }
        ctrl.enqueue(Buffer.alloc(1024, 0x41));
      },
    }));
    await assert.rejects(
      T.downloadFile(fixture, { cacheDir: path.join(cacheDir, 'oversize'), fetchFn: oversizedFetch }),
      err => err.code === 'contract.polyhaven-checksum' && err.exitCode === 4,
    );
    assert.ok(pulledChunks < 20, '超限响应流须在超额首个 chunk 即截断，实际拉取 chunk=' + pulledChunks);
    assert.deepEqual(readdirSync(path.join(cacheDir, 'oversize', 'hdris', 'test_fixture')), [], '超限中止后不留 .part 或成品');
  `);
});

test('BE-PR253-P2-1/2/3：commitRename 竞态 EPERM/EACCES/EBUSY 与 downloadFile 流式 hashFile / sidecar md5+sha256 校验', () => {
  const cacheDir = path.join(tmp, 'cache-p2-race');  runToolScript(`
    const bytes = Buffer.from(${JSON.stringify(bytes.toString('base64'))}, 'base64');
    const fixture = ${JSON.stringify(fixture)};
    const sha256 = b => createHash('sha256').update(b).digest('hex');
    const cacheDir = ${JSON.stringify(cacheDir)};
    const makeErr = code => Object.assign(new Error('mock ' + code), { code });

    // 1. 直接测 commitRename：EPERM / EACCES / EBUSY 一致放行、篡改/缺失 Fail-Closed；非竞态错误直接透传
    const unitDir = path.join(cacheDir, 'unit');
    mkdirSync(unitDir, { recursive: true });
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const src = path.join(unitDir, 'src-' + code);
      const dst = path.join(unitDir, 'dst-' + code);
      writeFileSync(src, bytes);
      writeFileSync(dst, bytes);
      await T.commitRename(src, dst, async p => readFileSync(p).equals(bytes), async () => { throw makeErr(code); });

      // 篡改目标 -> Fail-Closed
      await assert.rejects(
        T.commitRename(src, dst, async () => false, async () => { throw makeErr(code); }),
        err => err.code === code,
      );
      // 缺失目标（sameAs 抛 ENOENT）-> Fail-Closed
      await assert.rejects(
        T.commitRename(src, path.join(unitDir, 'missing-' + code), async p => readFileSync(p).equals(bytes), async () => { throw makeErr(code); }),
        err => err.code === code,
      );
    }
    // 非竞态错误（ENOSPC / EXDEV）即使 sameAs 返回 true 也必须直接透传，不得吞错
    for (const code of ['ENOSPC', 'EXDEV']) {
      let calledSameAs = false;
      await assert.rejects(
        T.commitRename('a', 'b', async () => { calledSameAs = true; return true; }, async () => { throw makeErr(code); }),
        err => err.code === code,
      );
      assert.equal(calledSameAs, false, code + ' 不应调用 sameAs');
    }

    // 2. downloadFile 端到端：资产文件 rename 遇 EBUSY，目标一致经 hashFile 放行，篡改目标 Fail-Closed
    const okFetch = async () => new Response(bytes);
    const raceOkDir = path.join(cacheDir, 'dl-race-ok');
    const absOk = path.join(raceOkDir, ...fixture.path.split('/'));
    mkdirSync(path.dirname(absOk), { recursive: true });
    const resOk = await T.downloadFile(fixture, {
      cacheDir: raceOkDir,
      fetchFn: okFetch,
      renameFn: async (src, dst) => {
        if (dst === absOk) {
          writeFileSync(dst, bytes);
          throw makeErr('EBUSY');
        }
        // sidecar 也模拟 EACCES 且已有完全一致（sha256 + md5）的凭证
        writeFileSync(dst, JSON.stringify({ sha256: sha256(bytes), md5: fixture.md5 }) + '\\n');
        throw makeErr('EACCES');
      },
    });
    assert.equal(resOk.status, 'downloaded');
    assert.equal(resOk.sha256, sha256(bytes));

    // sidecar rename 遇 EACCES，已有凭证 md5 相同但 sha256 不符 -> Fail-Closed（SHA-256 校验路径独立负控）
    const raceBadShaDir = path.join(cacheDir, 'dl-race-bad-sha');
    const absShaSidecar = path.join(raceBadShaDir, ...fixture.path.split('/')) + E.SIDECAR_SUFFIX;
    await assert.rejects(
      T.downloadFile(fixture, {
        cacheDir: raceBadShaDir,
        fetchFn: okFetch,
        renameFn: async (src, dst) => {
          if (dst === absShaSidecar) {
            writeFileSync(dst, JSON.stringify({ sha256: '0'.repeat(64), md5: fixture.md5 }) + '\\n');
            throw makeErr('EACCES');
          }
          writeFileSync(dst, readFileSync(src));
        },
      }),
      err => err.code === 'EACCES',
    );
    assert.deepEqual(
      readdirSync(path.dirname(absShaSidecar)).filter(n => n.includes('.part.')),
      [],
      'sidecar 拒绝后不留临时文件',
    );

    // 资产文件 rename 遇 EPERM 但目标内容被篡改 -> Fail-Closed
    const raceBadAssetDir = path.join(cacheDir, 'dl-race-bad-asset');
    const absBad = path.join(raceBadAssetDir, ...fixture.path.split('/'));
    const tampered = Buffer.from(bytes); tampered[0] ^= 0xff;
    await assert.rejects(
      T.downloadFile(fixture, {
        cacheDir: raceBadAssetDir,
        fetchFn: okFetch,
        renameFn: async (_src, dst) => {
          writeFileSync(dst, tampered);
          throw makeErr('EPERM');
        },
      }),
      err => err.code === 'EPERM',
    );
    // 篡改目标原地保留供事后取证、不被当成成品认可，临时下载件已清理
    assert.ok(readFileSync(absBad).equals(tampered), '篡改目标不得被覆盖或删除');
    assert.deepEqual(
      readdirSync(path.dirname(absBad)).filter(n => n !== path.basename(absBad)),
      [],
      '篡改目标目录内不得留下 .part 或 sidecar',
    );

    // BE-PR253-P2-2：sidecar rename 遇 EACCES，已有凭证 sha256 相同但 md5 不符 -> Fail-Closed
    const raceBadSidecarDir = path.join(cacheDir, 'dl-race-bad-sidecar');
    const absSidecar = path.join(raceBadSidecarDir, ...fixture.path.split('/')) + E.SIDECAR_SUFFIX;
    await assert.rejects(
      T.downloadFile(fixture, {
        cacheDir: raceBadSidecarDir,
        fetchFn: okFetch,
        renameFn: async (src, dst) => {
          if (dst === absSidecar) {
            writeFileSync(dst, JSON.stringify({ sha256: sha256(bytes), md5: '0'.repeat(32) }) + '\\n');
            throw makeErr('EACCES');
          }
          // 资产文件正常落盘
          writeFileSync(dst, readFileSync(src));
        },
      }),
      err => err.code === 'EACCES',
    );
  `);
  markP2('EXP-PR259-P2-2', 'EXP-PR259-P2-4');
});
