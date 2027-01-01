// film.schema.json（给编辑器与 agent 看的结构）与校验器 film.js 的字段白名单、取值表保持一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AIGC_KINDS, AUDIO_MODES, DRIVES, EVALUATIONS, EVENT_DOMAINS, EVENT_SYNCS, FILM_FIELDS, GATE_KEYS, ID_PATTERNS, INTENTIONAL_KINDS,
  PATHTRACE_DENOISES, PATHTRACE_OVERLAYS, PATHTRACE_PRESETS, TRANSITIONS, validateFilm,
} from '../../engine/production/film.js';
import { BUILTIN_ROUTES } from '../../engine/production/routes.js';
import { CLOCK_DOMAINS, DEPENDENCY_FIELDS } from '../../engine/production/incremental.js';
import { REPO, minimalFilm, runFilm, tempFilm } from './helpers.mjs';

const schema = JSON.parse(readFileSync(join(REPO, 'engine', 'production', 'film.schema.json'), 'utf8'));
const P = schema.properties;
const keys = o => Object.keys(o).sort();

test('顶层与各段的字段集合和校验器的白名单相同', () => {
  assert.deepEqual(keys(P), [...FILM_FIELDS.top, ...FILM_FIELDS.compat].sort());
  assert.deepEqual(keys(P.output.properties), [...FILM_FIELDS.output].sort());
  assert.deepEqual(keys(P.shots.items.properties), [...FILM_FIELDS.shot].sort());
  assert.deepEqual(keys(P.events.items.properties), [...FILM_FIELDS.event].sort());
  assert.deepEqual(keys(P.qa.properties), [...FILM_FIELDS.qa].sort());
  assert.deepEqual(keys(schema.$defs.intentional.properties), [...FILM_FIELDS.intentional].sort());
  assert.deepEqual(keys(schema.$defs.waiver.properties), [...FILM_FIELDS.waiver].sort());
  assert.deepEqual(keys(P.timeline.properties), [...FILM_FIELDS.timeline].sort());
  assert.deepEqual(keys(P.tempo.items.properties), [...FILM_FIELDS.tempo].sort());
  assert.deepEqual(keys(P.audio.properties), [...FILM_FIELDS.audio].sort());
  assert.deepEqual(keys(P.audio.properties.erb.properties), [...FILM_FIELDS.audioErb].sort());
  assert.deepEqual(keys(P.style.properties), [...FILM_FIELDS.style].sort());
  assert.deepEqual(keys(P.credits.items.properties), [...FILM_FIELDS.credit].sort());
  assert.deepEqual(keys(P.aigc.properties), [...FILM_FIELDS.aigc].sort());
  assert.deepEqual(keys(P.docs.properties), [...FILM_FIELDS.docs].sort());
  assert.deepEqual(keys(P.mirror.properties), [...FILM_FIELDS.mirror].sort());
  assert.deepEqual(keys(P.pathtrace.properties), [...FILM_FIELDS.pathtrace].sort());
  assert.deepEqual(keys(P.cuecheck.properties), [...FILM_FIELDS.cuecheck].sort());
  assert.deepEqual(keys(P.methodRefs.items.properties), [...FILM_FIELDS.methodRef].sort());
});

test('各个 id 字段的 pattern 与校验器的规则逐字相同（按 schema 写的编辑器与 agent 不会写出校验器拒收的值）', () => {
  const S = P.shots.items.properties;
  const E = P.events.items.properties;
  assert.equal(P.id.pattern, ID_PATTERNS.film.source);
  assert.equal(S.id.pattern, ID_PATTERNS.shot.source);
  assert.equal(S.tracks.items.properties.id.pattern, ID_PATTERNS.track.source);
  assert.equal(E.id.pattern, ID_PATTERNS.event.source);
  assert.equal(E.audio.pattern, ID_PATTERNS.cue.source);
  // 校验器真用的是这几条：schema 判不合格的值，校验器也判错
  const f = minimalFilm(); f.events[0].audio = '玻璃铃';
  assert.equal(new RegExp(E.audio.pattern).test('玻璃铃'), false);
  assert.ok(validateFilm(f, { checkFiles: false }).diagnostics.some(d => d.code === 'event-audio-invalid'));
  const g = minimalFilm(); g.shots[0].id = '镜头一';
  assert.equal(new RegExp(S.id.pattern).test('镜头一'), false);
  assert.ok(validateFilm(g, { checkFiles: false }).diagnostics.some(d => d.code === 'shot-id-invalid'));
});

test('取值表相同：路线、后端、评估方式、转场、事件域、声画同步、声音方式、节拍主导、刻意画面种类、AIGC 种类、闸门', () => {
  assert.deepEqual(P.route.enum, BUILTIN_ROUTES.map(r => r.id));
  assert.deepEqual([...P.backend.enum].sort(), [...new Set(BUILTIN_ROUTES.flatMap(r => r.backends))].sort());
  assert.deepEqual(P.shots.items.properties.evaluation.enum, EVALUATIONS);
  assert.deepEqual(P.shots.items.properties.transition.enum, TRANSITIONS);
  assert.deepEqual(P.events.items.properties.domain.enum, EVENT_DOMAINS);
  assert.deepEqual(P.audio.properties.mode.enum, AUDIO_MODES);
  assert.deepEqual(P.drive.enum, DRIVES);
  assert.deepEqual(P.events.items.properties.sync.enum, EVENT_SYNCS);
  assert.deepEqual(schema.$defs.intentional.properties.kind.enum, INTENTIONAL_KINDS);
  assert.deepEqual(P.aigc.properties.kinds.items.enum, Object.keys(AIGC_KINDS));
  assert.deepEqual(keys(P.gates.properties), [...GATE_KEYS].sort());
  assert.deepEqual(P.pathtrace.properties.preset.enum, PATHTRACE_PRESETS);
  assert.deepEqual(P.pathtrace.properties.denoise.enum, PATHTRACE_DENOISES);
  assert.deepEqual(P.pathtrace.properties.overlay.enum, PATHTRACE_OVERLAYS);
  // schema 里的必填项，校验器也必填
  for (const k of schema.required.filter(k => !['schemaVersion'].includes(k))) {
    const f = minimalFilm(); delete f[k];
    assert.ok(validateFilm(f, { checkFiles: false }).diagnostics.some(d => d.level === 'error'), `删掉 ${k} 应当报错`);
  }
});

test('增量缓存的依赖声明：shots[].dependencies（七项）与片级 / 镜头的 seed、globalParams 登记在白名单与 schema 中，写错类型判错', () => {
  const S = P.shots.items.properties;
  for (const k of ['dependencies', 'overlay', 'subtitles', 'prices', 'seed']) {
    assert.ok(FILM_FIELDS.shot.includes(k), `FILM_FIELDS.shot 应包含 ${k}`);
    assert.ok(Object.hasOwn(S, k), `schema shots.items.properties 应包含 ${k}`);
  }
  for (const k of ['globalParams', 'seed']) {
    assert.ok(FILM_FIELDS.top.includes(k), `FILM_FIELDS.top 应包含 ${k}`);
    assert.ok(Object.hasOwn(P, k), `schema 顶层应包含 ${k}`);
  }
  assert.deepEqual(keys(S.dependencies.properties), [...DEPENDENCY_FIELDS].sort());
  assert.deepEqual(S.dependencies.properties.clock.enum, CLOCK_DOMAINS);

  // 按文档写的合法声明：0 错误
  const full = { clock: 'local', priorState: ['S1'], sharedAssets: ['model:hero@v1'], randomStream: { seed: 3 }, audio: ['hit'], globalParams: ['exposure'], overlayIsolated: true };
  const ok = minimalFilm({ seed: 42, globalParams: { exposure: 1 }, shots: [{ id: 'S1', in: 0, out: 48, seed: 7, prices: { sku: '¥1999' } }, { id: 'S2', in: 48, out: 96, seed: 8, dependencies: full }] });
  assert.deepEqual(validateFilm(ok, { checkFiles: false }).diagnostics.filter(d => d.level === 'error'), []);

  // 写错类型、引用不存在的镜头：判错（看不懂的声明若放行，写的人以为自己声明了只依赖局部）
  const dep = 'shots[1].dependencies';
  const withDep = dependencies => {
    const f = structuredClone(ok);
    f.shots[1].dependencies = { ...full, ...dependencies };
    return validateFilm(f, { checkFiles: false }).diagnostics;
  };
  for (const [label, dependencies, where] of [
    ['clock 拼错', { clock: 'lokal' }, `${dep}.clock`],
    ['overlayIsolated 是字符串', { overlayIsolated: 'true' }, `${dep}.overlayIsolated`],
    ['priorState 是字符串', { priorState: 'true' }, `${dep}.priorState`],
    ['priorState 数组里有数字', { priorState: ['S1', 1] }, `${dep}.priorState`],
    ['priorState 引用不存在的镜头', { priorState: ['S9'] }, `${dep}.priorState`],
    ['sharedAssets 是字符串', { sharedAssets: 'model:hero@v1' }, `${dep}.sharedAssets`],
    ['randomStream 是数字', { randomStream: 42 }, `${dep}.randomStream`],
    ['randomStream.seed 不是整数', { randomStream: { seed: '3' } }, `${dep}.randomStream`],
    ['audio 是数字', { audio: 0 }, `${dep}.audio`],
    ['globalParams 是字符串', { globalParams: 'exposure' }, `${dep}.globalParams`],
  ]) {
    assert.ok(withDep(dependencies).some(d => d.level === 'error' && d.code === 'shot-dependencies-invalid' && d.path === where), `${label}: ${JSON.stringify(withDep(dependencies))}`);
  }
  const invalid = (patch, code, where) => {
    const f = minimalFilm(patch);
    assert.ok(validateFilm(f, { checkFiles: false }).diagnostics.some(d => d.level === 'error' && d.code === code && d.path === where), `${where}: ${JSON.stringify(patch)}`);
  };
  invalid({ seed: '42' }, 'seed-invalid', 'seed');
  invalid({ seed: 1.5 }, 'seed-invalid', 'seed');
  invalid({ globalParams: [] }, 'global-params-invalid', 'globalParams');
  invalid({ shots: [{ id: 'S1', in: 0, out: 48, seed: '7' }, { id: 'S2', in: 48, out: 96 }] }, 'shot-field-invalid', 'shots[0].seed');
});

test('audio.erb：enabled 登记在契约里（打开 ERB 拟音过严格校验），写错类型判错', () => {
  const ok = minimalFilm(); ok.audio = { ...(ok.audio || { mode: 'none' }), erb: { enabled: true } };
  assert.ok(!validateFilm(ok, { checkFiles: false }).diagnostics.some(d => d.path?.startsWith('audio.erb')));
  const typo = minimalFilm(); typo.audio = { ...(typo.audio || { mode: 'none' }), erb: { enable: true } };
  assert.ok(validateFilm(typo, { checkFiles: false }).diagnostics.some(d => d.code === 'unknown-field' && d.path === 'audio.erb.enable'));
  for (const bad of [true, { enabled: 'yes' }]) {
    const f = minimalFilm(); f.audio = { ...(f.audio || { mode: 'none' }), erb: bad };
    assert.ok(validateFilm(f, { checkFiles: false }).diagnostics.some(d => d.code === 'audio-erb-invalid'), JSON.stringify(bad));
  }
});

test('audio.telemetry / telemetryScale / dialogue / qa 与 aigc.tools 登记在白名单与 schema 中，通过 --strict 且拦截非法类型', () => {
  // 1. 按文档写这 5 个字段跑 film.js check --strict 必须通过（0 错误、0 提示）
  const t = tempFilm(minimalFilm({
    audio: { mode: 'script', script: 'sound.py', telemetry: true, telemetryScale: 8, dialogue: false, qa: false },
    aigc: { contains: true, kinds: ['visual'], tools: ['Midjourney V8', 'GPT Image 2.5'], note: '天空底板由图像模型生成后人工整理' },
  }), { 'sound.py': '# sound\n' });
  try {
    const r = runFilm(['check', t.dir, '--strict', '--json']);
    assert.equal(r.status, 0, r.stdout || r.stderr);
    assert.equal(r.json.ok, true);
    assert.deepEqual(r.json.data.diagnostics, []);
  } finally { t.cleanup(); }

  // 2. 白名单与 schema 对齐
  for (const k of ['telemetry', 'telemetryScale', 'dialogue', 'qa']) {
    assert.ok(FILM_FIELDS.audio.includes(k), `FILM_FIELDS.audio 应包含 ${k}`);
    assert.ok(Object.hasOwn(P.audio.properties, k), `schema audio.properties 应包含 ${k}`);
  }
  assert.ok(Array.isArray(FILM_FIELDS.audioQa), 'FILM_FIELDS.audioQa 应存在');
  assert.deepEqual(keys(P.audio.properties.qa.oneOf[1].properties), [...FILM_FIELDS.audioQa].sort());
  assert.ok(FILM_FIELDS.aigc.includes('tools'), 'FILM_FIELDS.aigc 应包含 tools');
  assert.ok(Object.hasOwn(P.aigc.properties, 'tools'), 'schema aigc.properties 应包含 tools');

  // 3. 合法变体：audio.qa 布尔与细项对象、telemetryScale 边界值、audio.dialogue 为 true
  for (const audio of [
    { mode: 'none', telemetry: false, telemetryScale: 1, dialogue: true, qa: true },
    { mode: 'none', telemetry: true, telemetryScale: 32, qa: { strictMasking: true, preciseWindow: false } },
    { mode: 'none', telemetry: true, telemetryScale: 4.5, qa: { preciseWindow: true } },
  ]) {
    const r = validateFilm(minimalFilm({ audio }), { checkFiles: false });
    assert.deepEqual(r.diagnostics, [], JSON.stringify(audio));
  }

  // 4. 非法类型与越界值判错
  for (const [label, audio, code, path] of [
    ['telemetry 非布尔', { mode: 'none', telemetry: 'true' }, 'audio-telemetry-invalid', 'audio.telemetry'],
    ['telemetryScale 小于 1', { mode: 'none', telemetryScale: 0 }, 'audio-telemetry-invalid', 'audio.telemetryScale'],
    ['telemetryScale 大于 32', { mode: 'none', telemetryScale: 33 }, 'audio-telemetry-invalid', 'audio.telemetryScale'],
    ['telemetryScale 非数字', { mode: 'none', telemetryScale: '8' }, 'audio-telemetry-invalid', 'audio.telemetryScale'],
    ['dialogue 非布尔', { mode: 'none', dialogue: 'false' }, 'audio-dialogue-invalid', 'audio.dialogue'],
    ['qa 为字符串', { mode: 'none', qa: 'off' }, 'audio-qa-invalid', 'audio.qa'],
    ['qa 为 null', { mode: 'none', qa: null }, 'audio-qa-invalid', 'audio.qa'],
    ['qa 为数组', { mode: 'none', qa: [] }, 'audio-qa-invalid', 'audio.qa'],
    ['qa.strictMasking 非布尔', { mode: 'none', qa: { strictMasking: 'yes' } }, 'audio-qa-invalid', 'audio.qa.strictMasking'],
    ['qa.preciseWindow 非布尔', { mode: 'none', qa: { preciseWindow: 1 } }, 'audio-qa-invalid', 'audio.qa.preciseWindow'],
  ]) {
    const r = validateFilm(minimalFilm({ audio }), { checkFiles: false });
    assert.ok(r.diagnostics.some(d => d.level === 'error' && d.code === code && d.path === path), `${label}: ${JSON.stringify(r.diagnostics)}`);
  }

  for (const [label, aigc] of [
    ['tools 非数组', { contains: true, note: 'AI 生成', tools: 'Midjourney V8' }],
    ['tools 空数组', { contains: true, note: 'AI 生成', tools: [] }],
    ['tools 含空串', { contains: true, note: 'AI 生成', tools: ['   '] }],
    ['tools 含非字符串', { contains: true, note: 'AI 生成', tools: [123] }],
    ['contains=false 时写 tools', { contains: false, tools: ['Midjourney V8'] }],
  ]) {
    const r = validateFilm(minimalFilm({ aigc }), { checkFiles: false });
    assert.ok(r.diagnostics.some(d => d.level === 'error' && d.code === 'aigc-invalid' && d.path === 'aigc.tools'), `${label}: ${JSON.stringify(r.diagnostics)}`);
  }

  // 5. 不放宽无关字段：拼写错的字段仍报 unknown-field
  for (const [mutate, path] of [
    [f => { f.audio = { mode: 'none', telemetryScales: 8 }; }, 'audio.telemetryScales'],
    [f => { f.audio = { mode: 'none', dialog: false }; }, 'audio.dialog'],
    [f => { f.audio = { mode: 'none', qa: { strict: true } }; }, 'audio.qa.strict'],
    [f => { f.aigc = { contains: true, note: 'AI 生成', tool: ['Midjourney V8'] }; }, 'aigc.tool'],
  ]) {
    const f = minimalFilm();
    mutate(f);
    const r = validateFilm(f, { checkFiles: false });
    assert.ok(r.diagnostics.some(d => d.code === 'unknown-field' && d.path === path), `${path}: ${JSON.stringify(r.diagnostics)}`);
  }
});

test('shots[].dependencies 拒绝依赖环（自环与多节点环）、randomStream 未知键与字符串数组空项（P1-2 & P2-1）', () => {
  // 1) 自环 A -> A
  const selfLoop = minimalFilm({
    shots: [{ id: 'A', in: 0, out: 96, dependencies: { priorState: ['A'] } }],
  });
  const rSelf = validateFilm(selfLoop, { checkFiles: false });
  assert.ok(rSelf.diagnostics.some(d => d.level === 'error' && d.code === 'shot-dependencies-cycle'), JSON.stringify(rSelf.diagnostics));

  // 2) 3 节点环 S1 -> S2 -> S3 -> S1
  const triCycle = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 144 },
    shots: [
      { id: 'S1', in: 0, out: 48, dependencies: { priorState: ['S2'] } },
      { id: 'S2', in: 48, out: 96, dependencies: { priorState: ['S3'] } },
      { id: 'S3', in: 96, out: 144, dependencies: { priorState: ['S1'] } },
    ],
  });
  const rTri = validateFilm(triCycle, { checkFiles: false });
  assert.ok(rTri.diagnostics.some(d => d.level === 'error' && d.code === 'shot-dependencies-cycle'), JSON.stringify(rTri.diagnostics));

  // 3) randomStream 对象未知键必须报 unknown-field（与 schema additionalProperties: false 对齐）
  const badRand = minimalFilm({
    shots: [{ id: 'S1', in: 0, out: 96, dependencies: { randomStream: { seed: 42, extra: 1 } } }],
  });
  const rRand = validateFilm(badRand, { checkFiles: false });
  assert.ok(rRand.diagnostics.some(d => d.code === 'unknown-field' && d.path === 'shots[0].dependencies.randomStream.extra'), JSON.stringify(rRand.diagnostics));

  // 4) 字符串数组项空字符串必须被拒，且 schema 含 minLength: 1
  const depProps = P.shots.items.properties.dependencies.properties;
  assert.equal(depProps.priorState.oneOf[1].items.minLength, 1);
  assert.equal(depProps.sharedAssets.items.minLength, 1);
  assert.equal(depProps.audio.oneOf[1].items.minLength, 1);
  assert.equal(depProps.globalParams.oneOf[1].items.minLength, 1);
  for (const field of ['priorState', 'sharedAssets', 'audio', 'globalParams']) {
    const badEmpty = minimalFilm({
      shots: [{ id: 'S1', in: 0, out: 96, dependencies: { [field]: [''] } }],
    });
    const rEmpty = validateFilm(badEmpty, { checkFiles: false });
    assert.ok(rEmpty.diagnostics.some(d => d.level === 'error' && d.code === 'shot-dependencies-invalid' && d.path === `shots[0].dependencies.${field}`), `${field}: ${JSON.stringify(rEmpty.diagnostics)}`);
  }
});

test('clockOriginFrame：镜头时钟原点必须是非负安全整数帧，校验器与 schema 同一口径', () => {
  assert.deepEqual(P.shots.items.properties.clockOriginFrame, {
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: P.shots.items.properties.clockOriginFrame.description,
  });
  const withOrigin = origin => { const f = minimalFilm(); f.shots[0].clockOriginFrame = origin; return f; };
  assert.deepEqual(validateFilm(withOrigin(0), { checkFiles: false }).diagnostics.filter(d => d.level === 'error'), []);
  assert.deepEqual(validateFilm(withOrigin(312), { checkFiles: false }).diagnostics.filter(d => d.level === 'error'), []);
  assert.deepEqual(validateFilm(withOrigin(Number.MAX_SAFE_INTEGER), { checkFiles: false }).diagnostics.filter(d => d.level === 'error'), []);
  for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '48', null, true]) {
    const f = withOrigin(bad);
    assert.ok(validateFilm(f, { checkFiles: false }).diagnostics.some(d => d.code === 'shot-clock-origin-invalid' && d.level === 'error'), `clockOriginFrame=${JSON.stringify(bad)}`);
  }
});
