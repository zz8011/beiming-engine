// 新片的看片流程接到出片命令上：没走完就不出，出之前不建运行目录、不写记录；每个命令说的下一步是同一句。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { ROOT, cleanupTestRoot, makeWork, runCli, writeBrief } from './helpers.mjs';

const works = [];
const work = (route, opts = {}) => { const w = makeWork(route, { fonts: false, flow: true, ...opts }); works.push(w); return w; };
after(() => { for (const w of works) w.cleanup(); cleanupTestRoot(); });

const film = (args, opts) => runCli([...args, '--json'], opts).json;
const filmJs = (...args) => JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'engine/production/film.js'), ...args, '--json'], { cwd: ROOT, encoding: 'utf8' }).stdout);
const nothingWritten = w => assert.deepEqual(['out', 'review'].filter(d => fs.existsSync(path.join(w.dir, d))), [], '被拒时不建运行目录、不写记录');
const refused = (w, args) => {
  const r = runCli([...args, '--json']);
  assert.equal(r.code, 4, `${args.join(' ')}：${r.stdout}${r.stderr}`);
  assert.equal(r.json.error.code, 'contract.gate-blocked', args.join(' '));
  nothingWritten(w);
  return r.json.error;
};

for (const [name, route, backend] of [['A', 'a'], ['B', 'b'], ['C', 'c'], ['D', 'd'], ['A 离屏', 'a', 'webgpu'], ['C 离屏', 'c', 'webgpu']]) {
  test(`${name}：刚新建的作品出不了整片；写清楚以后还要先给负责人看样张；各处说的下一步是同一句，字体没生成也先说流程`, () => {
    const w = work(route, { backend });
    for (const args of [['animatic', w.rel], ['build', w.rel], ['build', w.rel, '--final'], ['render', w.rel, '--final', '--frames', '0:2']]) {
      assert.match(refused(w, args).hint, /^把 brief\.md 和 film\.json 里每个镜头的 purpose 写清楚/, args.join(' '));
    }
    writeBrief(w.dir);
    const { hint, message } = refused(w, ['build', w.rel, '--final']);
    assert.match(message, /小样还没有人看过；样张还没有给负责人看过/);
    assert.match(hint, /^出样张给负责人看：beiming film stills /);
    assert.equal(film(['status', w.rel]).data.next, hint);
    assert.equal(film(['check', w.rel]).data.checks.find(c => c.id === 'written').status, 'pass');
    const js = filmJs('status', w.rel);
    assert.equal(js.data.nextRequired, hint);
    assert.equal(js.data.canFinal, false);
    assert.equal(filmJs('gate', w.rel, 'final').error.hint, hint);
    nothingWritten(w);
  });
}

test('film.json 写错了，出静帧先报错，一帧都不渲', () => {
  const w = work('d'), file = path.join(w.dir, 'film.json'), json = JSON.parse(fs.readFileSync(file, 'utf8'));
  json.events[0].domain = 'foley';
  fs.writeFileSync(file, JSON.stringify(json));
  const r = runCli(['stills', w.rel, '--frames', '0', '--json']);
  assert.equal(r.code, 4, r.stdout + r.stderr);
  assert.match(r.json.error.message, /domain 只能是/);
  nothingWritten(w);
});
