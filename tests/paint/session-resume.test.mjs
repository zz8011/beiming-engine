import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError, sha256 } from '../../core/foundation/cli.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import {
  SESSION_SCHEMA, RUN_FILE, stableJson, sessionKey, openSession, setPlan, viewOrder,
  pendingViews, recordView, readView, writeOutput, finishSession, sessionDone, countCall, intactViews,
} from '../../tools/paint/lib/session.mjs';

const inputs = {
  mesh: 'a'.repeat(64), backend: 'comfyui', workflow: 'b'.repeat(64), prompt: '青铜器', negative: '',
  seed: 3, views: 3, viewSize: 8, atlasSize: 8,
};
const mesh = { vertices: 3, triangles: 1 };
const createdAt = '2026-12-07T08:00:00.000Z';
const plan = {
  views: [0, 1, 2].map(id => ({
    id, position: new Float64Array([id, 0, 5]), dir: new Float64Array([0, 0, -1]),
    tanHalf: 0.5, aspect: 1, near: 0.05, far: 2000,
  })),
  waves: [[0], [2, 1]], chain: { parent: [-1, 0, 0] },
};
const png = id => encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(10 + id) });
const record = (s, id) => recordView(s, id, png(id), { requestId: 'req-' + id, backend: inputs.backend });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-session-'));
  let held;
  t.after(() => {
    held?.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    open(options = {}) {
      held = openSession(dir, { inputs, mesh, createdAt, ...options });
      return held;
    },
  };
}

test('输入按嵌套键的码点顺序编码，只略过对象中的未定义值', () => {
  assert.equal(stableJson({ b: 1, a: [2, { d: null, c: 'x' }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');
  assert.equal(stableJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(stableJson({ 2: true, 10: false, '𐀀': 1, '\ue000': 2 }), '{"10":false,"2":true,"\ue000":2,"𐀀":1}');
  const cyclic = {};
  cyclic.self = cyclic;
  for (const value of [NaN, Infinity, new Float32Array(1), new Map(), Object.create(null), [undefined], cyclic]) {
    assert.throws(() => stableJson(value), TypeError);
  }
});

test('会话标识取决于完整输入', () => {
  assert.equal(sessionKey(inputs), '551ef9efa03d2410');
  assert.notEqual(sessionKey({ ...inputs, seed: 4 }), sessionKey(inputs));
});

test('新会话的记录已落盘，同时打开同一目录报忙', t => {
  const f = fixture(t);
  assert.throws(() => f.open({ createdAt: '无日期' }), TypeError);
  const s = f.open();
  const expected = {
    schema: SESSION_SCHEMA, id: sessionKey(inputs), inputs, mesh, createdAt, plan: null, views: {}, calls: 0, partial: true, outputs: [],
  };
  assert.equal(fs.readFileSync(path.join(f.dir, RUN_FILE), 'utf8'), JSON.stringify(expected, null, 1) + '\n');
  assert.deepEqual(s.data, expected);
  assert.equal(sessionDone(s), false);
  assert.throws(() => f.open(), { code: 'busy.output-locked', exitCode: 5 });
});

test('固定计划只保留相机参数，按波次查找待画视角', t => {
  const s = fixture(t).open();
  const stored = setPlan(s, { ...plan, views: plan.views.map(view => ({ ...view, ignored: true })) });
  assert.deepEqual(stored, {
    views: plan.views.map(view => ({ ...view, position: [...view.position], dir: [...view.dir] })),
    waves: [[0], [2, 1]], parent: [-1, 0, 0],
  });
  assert.deepEqual(viewOrder(s), [0, 2, 1]);
  assert.deepEqual(pendingViews(s), [0, 2, 1]);
  assert.equal(setPlan(s, { ...plan, waves: [[1]] }), stored);
  record(s, 0);
  record(s, 2);
  assert.deepEqual(pendingViews(s), [1]);
  assert.equal(readView(s, 2).data[0], 12);
  assert.deepEqual(s.data.views[2], { file: 'views/2.png', sha256: sha256(png(2)), requestId: 'req-2', backend: 'comfyui' });
});

test('续跑保留计划、时间和模型信息，只丢掉截断或缺失的图', t => {
  const f = fixture(t);
  let s = f.open();
  const stored = setPlan(s, plan);
  record(s, 0);
  record(s, 2);
  finishSession(s, [writeOutput(s, 'atlas.png', png(0))]);
  s.release();
  const views = path.join(f.dir, 'views');
  fs.truncateSync(path.join(views, '2.png'), 20);
  fs.writeFileSync(path.join(views, '.2.png.tmp-left'), '保留');
  s = f.open({ createdAt: '2030-01-01T00:00:00.000Z', mesh: { vertices: 99 } });
  assert.deepEqual(s.warnings, [{ code: 'paint.view-dropped', message: '视角 2 的图缺失或校验不符，会重画', hint: null }]);
  assert.deepEqual(pendingViews(s), [2, 1]);
  assert.equal(s.data.createdAt, createdAt);
  assert.deepEqual(s.data.mesh, mesh);
  assert.deepEqual(setPlan(s, null), stored);
  assert.equal(s.data.partial, true);
  assert.equal(sessionDone(s), false);
  assert.equal(fs.readFileSync(path.join(views, '.2.png.tmp-left'), 'utf8'), '保留');
  s.release();
  fs.unlinkSync(path.join(views, '0.png'));
  s = f.open();
  assert.deepEqual(s.warnings, [{ code: 'paint.view-dropped', message: '视角 0 的图缺失或校验不符，会重画', hint: null }]);
  assert.deepEqual(pendingViews(s), [0, 2, 1]);
});

test('输入不匹配会释放锁，原输入仍可续跑', t => {
  const f = fixture(t);
  f.open().release();
  assert.throws(() => f.open({ inputs: { ...inputs, seed: 4 } }), {
    code: 'usage.paint-session-mismatch', exitCode: 2, message: '这个输出目录里是另一次绘制（输入不同）', hint: '换一个 --out，或删掉旧目录',
  });
  assert.equal(f.open().data.id, sessionKey(inputs));
});

test('记录损坏或格式不匹配时报错，两种情况都释放锁', t => {
  const f = fixture(t);
  const file = path.join(f.dir, RUN_FILE);
  const s = f.open();
  s.release();
  for (const [body, message] of [['{', /^会话记录读不出来：/], ['{"schema":"other"}', /^会话记录的 schema 不是 beiming-paint-session\/v1$/]]) {
    fs.writeFileSync(file, body);
    assert.throws(() => f.open(), { code: 'contract.paint-session', exitCode: 4, hint: '删掉这个输出目录重跑', message });
    fs.writeFileSync(file, JSON.stringify(s.data));
    f.open().release();
  }
});

test('运行中只改一个字节，读图时即报告视角已变', t => {
  const s = fixture(t).open();
  record(s, 1);
  const file = path.join(s.dir, 'views', '1.png');
  const bytes = fs.readFileSync(file);
  bytes[0] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.throws(() => readView(s, 1), {
    code: 'contract.paint-session', exitCode: 4, message: '视角 1 的图在本次运行中被改动', hint: '重跑同一命令',
  });
});

test('完成以所有产物的实际字节为准，续跑核对摘要', t => {
  const f = fixture(t);
  const s = f.open();
  const image = png(0);
  const atlas = writeOutput(s, 'atlas.png', image);
  assert.deepEqual(atlas, { path: 'atlas.png', sha256: sha256(image) });
  finishSession(s, []);
  assert.equal(sessionDone(s), false);
  finishSession(s, [atlas, writeOutput(s, 'note.json', '{}')]);
  assert.equal(sessionDone(s), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, RUN_FILE), 'utf8')).partial, false);
  s.release();
  image[0] ^= 1;
  fs.writeFileSync(path.join(s.dir, 'atlas.png'), image);
  const resumed = f.open();
  assert.equal(sessionDone(resumed), false);
  fs.unlinkSync(path.join(s.dir, 'atlas.png'));
  assert.equal(sessionDone(resumed), false);
});

test('改名失败不残留临时文件，保留已有图', t => {
  const s = fixture(t).open();
  const dir = path.join(s.dir, 'views');
  record(s, 0);
  fs.mkdirSync(path.join(dir, '1.png'));
  assert.throws(() => record(s, 1), { code: 'failure.paint-write' });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['0.png', '1.png']);
});

test('记录写失败时图已完整写入，但内存中的视角仍待画', t => {
  const s = fixture(t).open();
  setPlan(s, plan);
  const file = path.join(s.dir, RUN_FILE);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => record(s, 0), CliError);
  assert.deepEqual(fs.readFileSync(path.join(s.dir, 'views', '0.png')), png(0));
  assert.deepEqual(pendingViews(s), [0, 2, 1]);
});

const noLinks = { skip: process.platform === 'win32' && '建符号链接需要管理员权限' };
const linkError = { code: 'contract.paint-session', exitCode: 4 };

test('视角目录链到输出目录外时报错，不往外面写', noLinks, t => {
  const f = fixture(t);
  const s = f.open();
  setPlan(s, plan);
  s.release();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, '0.png'), '旧');
  fs.rmSync(path.join(f.dir, 'views'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.dir, 'views'));
  assert.throws(() => f.open(), { ...linkError, message: /views/ });
  assert.deepEqual(fs.readdirSync(outside), ['0.png']);
  assert.equal(fs.readFileSync(path.join(outside, '0.png'), 'utf8'), '旧');
});

test('运行中视角目录被换成链接时，写图报错且目录外不变', noLinks, t => {
  const f = fixture(t);
  const s = f.open();
  setPlan(s, plan);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, '0.png'), '旧');
  fs.rmSync(path.join(f.dir, 'views'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.dir, 'views'));
  assert.throws(() => record(s, 0), { ...linkError, message: /views/ });
  assert.throws(() => writeOutput(s, 'views/1.png', 'x'), { ...linkError, message: /views/ });
  assert.deepEqual(fs.readdirSync(outside), ['0.png']);
  assert.equal(fs.readFileSync(path.join(outside, '0.png'), 'utf8'), '旧');
});

test('视角图或产物是指向目录外文件的链接时，读取与校验报错', noLinks, t => {
  const f = fixture(t);
  let s = f.open();
  setPlan(s, plan);
  record(s, 0);
  finishSession(s, [writeOutput(s, 'atlas.png', png(0))]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  for (const name of ['0.png', 'atlas.png']) fs.writeFileSync(path.join(outside, name), png(0));
  fs.rmSync(path.join(f.dir, 'views', '0.png'));
  fs.symlinkSync(path.join(outside, '0.png'), path.join(f.dir, 'views', '0.png'));
  assert.throws(() => readView(s, 0), { ...linkError, message: /0\.png/ });
  fs.rmSync(path.join(f.dir, 'atlas.png'));
  fs.symlinkSync(path.join(outside, 'atlas.png'), path.join(f.dir, 'atlas.png'));
  assert.throws(() => sessionDone(s), { ...linkError, message: /atlas\.png/ });
  s.release();
  assert.throws(() => f.open(), { ...linkError, message: /0\.png/ });
});

test('会话记录是链接时打开报错，链接目标不变', noLinks, t => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'run.json'), '旧');
  fs.symlinkSync(path.join(outside, 'run.json'), path.join(f.dir, RUN_FILE));
  assert.throws(() => f.open(), { ...linkError, message: new RegExp(RUN_FILE) });
  assert.equal(fs.readFileSync(path.join(outside, 'run.json'), 'utf8'), '旧');
});

test('没有会话记录时，目录里已有别的文件则拒绝打开，原文件不变', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'atlas.png'), '用户的图');
  assert.throws(() => f.open(), { code: 'contract.paint-session', exitCode: 4, message: /atlas\.png/ });
  assert.equal(fs.readFileSync(path.join(f.dir, 'atlas.png'), 'utf8'), '用户的图');
  assert.deepEqual(fs.readdirSync(f.dir), ['atlas.png']);
  assert.ok(openSession(path.join(f.dir, '新目录'), { inputs, mesh, createdAt }).release() ?? true);
});

test('已有会话时，只能替换登记过的产物，保留名一律拒绝', t => {
  const f = fixture(t);
  let s = f.open();
  s.release();
  fs.writeFileSync(path.join(f.dir, 'atlas.png'), '用户的图');
  s = f.open();
  assert.throws(() => writeOutput(s, 'atlas.png', png(0)), { code: 'contract.paint-session', exitCode: 4, message: /atlas\.png/ });
  assert.equal(fs.readFileSync(path.join(f.dir, 'atlas.png'), 'utf8'), '用户的图');
  for (const name of [RUN_FILE, RUN_FILE + '.lock', './' + RUN_FILE, RUN_FILE + '/', 'a//b.png', 'note.json/']) {
    assert.throws(() => writeOutput(s, name, '{}'), { code: 'contract.paint-session' });
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, RUN_FILE), 'utf8')).outputs, []);
  finishSession(s, [writeOutput(s, 'note.json', '{}')]);
  assert.deepEqual(writeOutput(s, 'note.json', '[]'), { path: 'note.json', sha256: sha256('[]') });
});

test('写完产物、没来得及收尾就中断，续跑能重写同名产物', t => {
  const f = fixture(t);
  let s = f.open();
  writeOutput(s, 'atlas.png', png(0));
  s.release();
  s = f.open();
  assert.deepEqual(writeOutput(s, 'atlas.png', png(1)), { path: 'atlas.png', sha256: sha256(png(1)) });
  assert.equal(sessionDone(s), false);
  finishSession(s, [{ path: 'atlas.png', sha256: sha256(png(1)) }]);
  assert.equal(sessionDone(s), true);
});

test('已完成的会话再添产物、没收尾就中断，续跑不算完成', t => {
  const f = fixture(t);
  let s = f.open();
  finishSession(s, [writeOutput(s, 'atlas.png', png(0))]);
  assert.equal(sessionDone(s), true);
  writeOutput(s, 'extra.json', '{}');
  s.release();
  s = f.open();
  assert.equal(sessionDone(s), false);
});

test('续跑时没登记的同名视角图当作残留，允许重画', t => {
  const f = fixture(t);
  let s = f.open();
  setPlan(s, plan);
  s.release();
  fs.writeFileSync(path.join(f.dir, 'views', '0.png'), '残留');
  s = f.open();
  record(s, 0);
  assert.equal(readView(s, 0).data[0], 10);
});

test('出图次数累计落盘，旧记录没有这一项当 0；图还在的视角数只读地数，缺图、换图、符号链接都不算', t => {
  const f = fixture(t);
  let s = f.open();
  setPlan(s, plan);
  assert.equal(countCall(s), 1);
  record(s, 0);
  assert.equal(countCall(s), 2);
  record(s, 2);
  s.release();
  const file = path.join(f.dir, RUN_FILE);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.calls, 2);
  assert.equal(intactViews(f.dir, saved), 2);
  fs.rmSync(path.join(f.dir, 'views', '0.png'));
  assert.equal(intactViews(f.dir, saved), 1);
  fs.writeFileSync(path.join(f.dir, 'views', '2.png'), 'x');
  assert.equal(intactViews(f.dir, saved), 0);
  assert.equal(intactViews(f.dir, { views: { '../x': { sha256: 'a' } } }), 0);
  assert.equal(intactViews(f.dir, null), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(saved, null, 1) + '\n');
  // 旧版本写的记录没有 calls
  delete saved.calls;
  fs.writeFileSync(file, JSON.stringify(saved));
  s = f.open();
  assert.equal(countCall(s), 1);
});
