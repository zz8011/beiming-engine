import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodePng } from '../../../core/foundation/png.mjs';
import { cmd, confine } from '../cli.mjs';
import { runCli } from '../../../core/foundation/cli.mjs';
import { baseInput, blur, noise, rec, tool } from './helpers.mjs';

const sink = () => { const chunks = []; return { chunks, write: c => { chunks.push(String(c)); return true; } }; };
async function run(argv) {
  const stdout = sink(), stderr = sink();
  const code = await runCli(cmd, argv, { stdout, stderr, setExitCode: false, signals: false });
  return { code, out: stdout.chunks.join(''), err: stderr.chunks.join('') };
}
const png = img => encodePng({ width: img.width, height: img.height, channels: 1, data: Uint8Array.from(img.luma, v => Math.max(0, Math.min(255, Math.round(v * 255)))) });

// 每个用例一个独立临时目录，finally 里递归清理（Windows 上句柄已随同步读写关闭，rmSync 不会 EBUSY）
function withTmp(fn) {
  return async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lookdev-spectral-')));
    try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}
const put = (dir, name, data) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)); };

function writeScene(dir, { render, over = {} } = {}) {
  const ref = noise(64, 64);
  put(dir, 'ref.png', png(ref));
  put(dir, 'render.png', png(render ?? ref));
  const { render: _r, reference: _f, ...rest } = baseInput();
  put(dir, 'input.json', { ...rest, renderImage: 'render.png', referenceImage: 'ref.png', ...over });
}

test('--audit：合法记录通过，打印样本数', withTmp(async dir => {
  put(dir, 'ok.json', [rec(), tool()]);
  const r = await run(['--audit', 'ok.json', '--root', dir]);
  assert.equal(r.code, 0);
  assert.match(r.out, /样本 2 条/);
}));

test('--audit：命中黑名单 / 缺栏 / 空列表退出 4', withTmp(async dir => {
  put(dir, 'bad.json', { records: [rec(), tool({ name: 'Ubisoft CHORD' }), rec({ id: 'y', geo_restrictions: null })] });
  put(dir, 'empty.json', []);
  for (const f of ['bad.json', 'empty.json']) assert.equal((await run(['--audit', f, '--root', dir])).code, 4, f);
  const j = JSON.parse((await run(['--audit', 'bad.json', '--root', dir, '--json'])).out);
  assert.equal(j.ok, false);
  assert.equal(j.data.failures.length, 2);
}));

test('--evaluate：PNG 输入通过并写出分栏报告', withTmp(async dir => {
  writeScene(dir);
  const r = await run(['--evaluate', 'input.json', '--root', dir, '--out', 'report.json']);
  assert.equal(r.code, 0, r.err);
  const rep = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
  assert.equal(rep.mustPass.allPassed, true);
  assert.ok(rep.diagnostics.samples > 0);
  assert.deepEqual(Object.keys(rep).filter(k => k === 'mustPass' || k === 'referenceOnly'), ['mustPass', 'referenceOnly']);
}));

test('--evaluate：偏软渲染 / 关景深 / 坏 Crop / 缺字段都退出 4', withTmp(async dir => {
  writeScene(dir, { render: blur(noise(64, 64), 3) });
  assert.equal((await run(['--evaluate', 'input.json', '--root', dir])).code, 4);
  const cases = { dof: { camera: { useDof: false, macroDofRequired: true } }, crop: { focusCrop: { x: 0, y: 0, width: 0, height: 1 } }, only: { endToEndSec: undefined, licenseRecords: undefined } };
  for (const [name, over] of Object.entries(cases)) {
    writeScene(dir, { over });
    const r = await run(['--evaluate', 'input.json', '--root', dir]);
    assert.equal(r.code, 4, name);
  }
}));

test('负向 5：路径穿越与 symlink 逃逸必红', withTmp(async dir => {
  const root = path.join(dir, 'root'), outside = path.join(dir, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  writeScene(root);
  put(outside, 'secret.png', png(noise(64, 64)));
  put(outside, 'secret.json', []);
  for (const bad of ['../outside/secret.png', path.join(outside, 'secret.png'), 'sub/../../outside/secret.png']) {
    writeScene(root, { over: { renderImage: bad } });
    const r = await run(['--evaluate', 'input.json', '--root', root]);
    assert.equal(r.code, 4, bad);
    assert.match(r.err, /path-escape/);
  }
  writeScene(root, { over: { renderImage: 'sub/../render.png' } });
  assert.match((await run(['--evaluate', 'input.json', '--root', root])).err, /\.\./, '根内的 .. 段也拒绝');
  writeScene(root);
  assert.equal((await run(['--audit', '../outside/secret.json', '--root', root])).code, 4);
  assert.equal((await run(['--evaluate', 'input.json', '--root', root, '--out', '../outside/r.json'])).code, 4);
  let linked = true;
  try { fs.symlinkSync(path.join(outside, 'secret.png'), path.join(root, 'link.png')); fs.symlinkSync(outside, path.join(root, 'linkdir'), 'dir'); } catch { linked = false; }
  if (!linked) return; // 无权限创建符号链接的平台（未开开发者模式的 Windows）只跑上面的 .. / 绝对路径断言
  writeScene(root, { over: { renderImage: 'link.png' } });
  const r = await run(['--evaluate', 'input.json', '--root', root]);
  assert.equal(r.code, 4);
  assert.match(r.err, /path-escape/);
  writeScene(root); // 上面的输入故意指向越界图；下面验证 --out 的防护必须换回合法输入，否则 4 来自读图而非写盘
  assert.equal((await run(['--evaluate', 'input.json', '--root', root, '--out', 'ok.json'])).code, 0);
  assert.equal((await run(['--evaluate', 'input.json', '--root', root, '--out', 'linkdir/r.json'])).code, 4);
  assert.equal(fs.existsSync(path.join(outside, 'r.json')), false);
  fs.symlinkSync(path.join(outside, 'victim.json'), path.join(root, 'victim-link.json'));
  assert.equal((await run(['--evaluate', 'input.json', '--root', root, '--out', 'victim-link.json'])).code, 4);
  assert.equal(fs.existsSync(path.join(outside, 'victim.json')), false);
}));

test('confine：拒绝空 / NUL / 不存在路径，root 内路径通过', withTmp(async dir => {
  put(dir, 'a/b.json', {});
  assert.equal(confine(dir, 'a/b.json'), path.join(dir, 'a', 'b.json'));
  for (const p of ['', '\0x', 5, 'nope.json']) assert.throws(() => confine(dir, p), /contract\.|路径/);
}));

test('用法：--audit 与 --evaluate 必须二选一；坏 JSON 退出 4', withTmp(async dir => {
  const missing = await run(['--audit', 'x.json', '--root', path.join(dir, 'nope')]);
  assert.equal(missing.code, 4);
  assert.match(missing.err, /path-missing/);
  put(dir, 'file.txt', 'x');
  assert.equal((await run(['--audit', 'x.json', '--root', path.join(dir, 'file.txt')])).code, 4);
  writeScene(dir);
  put(dir, 'ref.png', 'not a png');
  assert.match((await run(['--evaluate', 'input.json', '--root', dir])).err, /bad-image/);
  writeScene(dir);
  fs.mkdirSync(path.join(dir, 'outdir'));
  assert.equal((await run(['--evaluate', 'input.json', '--root', dir, '--out', 'outdir'])).code, 4);
  put(dir, 'x.json', '{oops');
  assert.equal((await run(['--root', dir])).code, 2);
  assert.equal((await run(['--audit', 'x.json', '--evaluate', 'x.json', '--root', dir])).code, 2);
  assert.equal((await run(['--audit', 'x.json', '--root', dir])).code, 4);
  for (const body of ['null', '[]', '5', '"s"']) {
    put(dir, 'n.json', body);
    const r = await run(['--evaluate', 'n.json', '--root', dir]);
    assert.equal(r.code, 4, body);
    assert.match(r.err, /contract\.bad-json/);
  }
  put(dir, 'cam.json', { ...baseInput(), render: undefined, reference: undefined, renderImage: 'a.png', referenceImage: 'a.png', camera: null });
  put(dir, 'a.png', png(noise(64, 64)));
  assert.equal((await run(['--evaluate', 'cam.json', '--root', dir])).code, 4);
}));
