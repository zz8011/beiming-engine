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

test('不算画面的只有文档位置、流程标记、镜头说明三样：film.json 里别的字段改了都要重渲', () => {
  const { shots, ...top } = JSON.parse(fs.readFileSync(new URL('../../engine/production/film.schema.json', import.meta.url), 'utf8')).properties;
  const filled = fields => Object.fromEntries(Object.keys(fields).map(k => [k, `写了 ${k}`]));
  const film = { ...filled(top), shots: [filled(shots.items.properties)] }, { docs, flow, ...rest } = film, [{ purpose, ...shot }] = film.shots;
  assert.ok(docs && flow && purpose && rest.style && rest.events && rest.output && rest.audio && shot.in && shot.out);
  assert.deepEqual(filmForPicture(film), { ...rest, shots: [shot] });
});
