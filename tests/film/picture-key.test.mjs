// 画面缓存键：只改给人看的字（镜头说明、需求文件、README、文档位置、流程标记）不重渲，改片名就重渲。
// D 路线走真打包器，在 pathtrace-pipeline.test.mjs；按镜头缓存的工具在 tests/render/shots.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { filmForPicture } from '../../core/foundation/film-json.mjs';
import { pageTrees } from '../../engine/render/build.mjs';
import { nativeKey, nativeSteps, prepare } from '../../tools/film/lib/native-steps.mjs';
import { writeEffectiveFilm } from '../../tools/film/lib/effective.mjs';
import { fileHash, hashJson, hashTree, rel } from '../../tools/film/lib/repo.mjs';

test('只改给人看的字，画面缓存键不变；改片名、改作品里别的文件都变', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-picture-key-'));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  fs.mkdirSync(path.join(dir, 'assets'));
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const film = { id: 'x', title: '试片', output: { width: 64, height: 36, fps: 24, frameCount: 48 }, shots: [{ id: 'S1', in: 0, out: 48 }] };
  const ctx = { film: { dir, pageDir: dir }, tools: {}, env: {}, rel, hashTree, hashJson, fileHash };
  const keys = () => {
    write('film.json', JSON.stringify(film));
    return {
      网页和离屏: hashJson(pageTrees(ctx)),
      换档位出片: writeEffectiveFilm(out, { ...film.output, id: film.id, raw: film, file: path.join(dir, 'film.json') }, { width: 36, height: 64, fps: 24, frames: 48 }).picture,
      原生素材: prepare.key(ctx),
      原生成片: nativeSteps({ kind: 'build' }).find(s => s.id === 'native').key(ctx),
      原生静帧: nativeKey(ctx),
    };
  };
  const before = keys();
  film.shots[0].purpose = '墨点落在纸上，慢慢晕开';
  film.docs = { brief: 'brief.md' };
  film.flow = 1;
  write('brief.md', '# 需求\n');
  write('README.md', '# 试片\n');
  assert.deepEqual(keys(), before);

  const changed = () => { const now = keys(); return Object.keys(now).filter(k => now[k] !== before[k]); };
  film.title = '换了片名';
  assert.deepEqual(changed(), Object.keys(before));
  film.title = '试片';
  write('assets/字幕.md', '画面里要念的字\n');
  assert.deepEqual(changed(), Object.keys(before).filter(k => k !== '换档位出片'), '素材目录里的 .md 可能进画面');
});

test('增量摘要（pageTrees 的 incremental）与 film 树同一份归一化：ctx.film.raw 里只改镜头说明、文档位置、流程标记时不失效', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-picture-key-'));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  const film = {
    id: 'x', title: '试片', output: { width: 64, height: 36, fps: 24, frameCount: 96 },
    shots: [{ id: 'S1', in: 0, out: 48, purpose: '墨点落下' }, { id: 'S2', in: 48, out: 96, purpose: '慢慢晕开', dependencies: { priorState: true } }],
  };
  const ctx = { film: { dir, pageDir: dir, raw: film }, tools: {}, env: {}, rel, hashTree, hashJson, fileHash };
  const incremental = () => pageTrees(ctx).incremental;
  const before = incremental();
  assert.deepEqual(before.map(s => s.id), ['S1', 'S2'], '有镜头表就该算增量摘要');
  film.shots[0].purpose = '改了一句镜头说明';
  film.docs = { brief: 'brief.md' };
  film.flow = 1;
  assert.deepEqual(incremental(), before, '只改给人看的字，增量摘要不变');
  film.shots[0].note = '墨点改成朱砂';
  const after = incremental();
  assert.notEqual(after[0].composite, before[0].composite, '镜头的画面字段变了要失效');
  assert.notEqual(after[1].composite, before[1].composite, 'S2 依赖前序镜头，S1 的画面变了它也失效');
});

test('不算画面的只有文档位置、流程标记、镜头说明三样：film.json 里别的字段改了都要重渲', () => {
  const { shots, ...top } = JSON.parse(fs.readFileSync(new URL('../../engine/production/film.schema.json', import.meta.url), 'utf8')).properties;
  const filled = fields => Object.fromEntries(Object.keys(fields).map(k => [k, `写了 ${k}`]));
  const film = { ...filled(top), shots: [filled(shots.items.properties)] }, { docs, flow, ...rest } = film, [{ purpose, ...shot }] = film.shots;
  assert.ok(docs && flow && purpose && rest.style && rest.events && rest.output && rest.audio && shot.in && shot.out);
  assert.deepEqual(filmForPicture(film), { ...rest, shots: [shot] });
});
