// 北冥引擎 · caps/1.0 能力描述符与 plugin-manifest/1.0 校验器契约测试（Fail-Closed）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import {
  BACKEND_ID_RE,
  BUILTIN_CAPS_DESCRIPTORS,
  CANONICAL_BACKEND_IDS,
  CAPS_FORMAT,
  createCapsDescriptor,
  getBuiltinCapsDescriptor,
  isCanonicalBackendId,
  validateCapsDescriptor,
} from './caps.mjs';
import { PLUGIN_KINDS, PLUGIN_MANIFEST_FORMAT, validatePluginManifest } from './plugin-manifest.mjs';

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;
const CAPS_BASE = { format: CAPS_FORMAT, backendId: 'beiming-webgpu', renderMode: 'stylized-raster', deviceClass: 'gpu', transport: 'in-process' };
const MANIFEST_BASE = { format: PLUGIN_MANIFEST_FORMAT, id: 'ext.rb', version: '1.0.0', kind: 'render-backend', backendId: 'ext.rb', license: 'MIT', entry: 'index.mjs', executorDigest: VALID_DIGEST };

const without = (obj, key) => {
  const copy = { ...obj };
  delete copy[key];
  return copy;
};

const EXPECTED_CAPS = {
  'beiming-webgpu': ['stylized-raster', 'gpu', 'in-process'],
  'beiming-page': ['stylized-raster', 'cpu', 'binary-channel'],
  'beiming-raea': ['realtime-native', 'gpu', 'ipc-jsonl'],
  'beiming-pt': ['pathtrace', 'gpu', 'ipc-jsonl'],
  'beiming-vork': ['pathtrace', 'gpu', 'ipc-jsonl'],
  'beiming-core-pt': ['pathtrace', 'gpu', 'ipc-jsonl'],
  'ext.blender': ['external', 'gpu', 'ipc-jsonl'],
};

test('caps/1.0 覆盖 8 类规范后端（7 内置 + ext.<id>）并对非法 schema Fail-Closed', () => {
  assert.equal(CANONICAL_BACKEND_IDS.length, 7);
  for (const id of CANONICAL_BACKEND_IDS) {
    const desc = BUILTIN_CAPS_DESCRIPTORS[id];
    const [renderMode, deviceClass, transport] = EXPECTED_CAPS[id];
    assert.equal(desc.format, CAPS_FORMAT);
    assert.equal(desc.backendId, id);
    assert.equal(desc.renderMode, renderMode);
    assert.equal(desc.deviceClass, deviceClass);
    assert.equal(desc.transport, transport);
    assert.ok(Object.isFrozen(desc));
    assert.equal(validateCapsDescriptor(desc).backendId, id);
  }
  const extDesc = getBuiltinCapsDescriptor('ext.custom-toon');
  assert.equal(extDesc.backendId, 'ext.custom-toon');
  assert.equal(extDesc.renderMode, 'external');
  assert.equal(extDesc.deviceClass, 'gpu');
  assert.equal(extDesc.transport, 'ipc-jsonl');

  const built = createCapsDescriptor({ backendId: 'ext.custom-toon', executorDigest: VALID_DIGEST });
  assert.equal(built.executorDigest, VALID_DIGEST);

  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, format: 'caps/0.9' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, backendId: 'bad-id' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, backendId: 'ext.x', executorDigest: 'md5:123' }), CoreError);
});

test('caps/1.0 工厂：getBuiltinCapsDescriptor 兜底 ext.<id>、createCapsDescriptor 合并并冻结覆盖项', () => {
  assert.equal(getBuiltinCapsDescriptor('beiming-unknown'), null);
  assert.equal(getBuiltinCapsDescriptor('bad-id'), null);
  assert.equal(getBuiltinCapsDescriptor('__proto__'), null);

  const merged = createCapsDescriptor({ backendId: 'ext.custom-toon', formats: ['rgba8'], maxResolution: [2048, 1080], supportsProbe: false });
  assert.deepEqual([...merged.formats], ['rgba8']);
  assert.deepEqual(merged.maxResolution, [2048, 1080]);
  assert.equal(merged.supportsProbe, false);
  assert.ok(Object.isFrozen(merged));
  assert.ok(Object.isFrozen(merged.maxResolution));

  const fresh = createCapsDescriptor({ ...CAPS_BASE, executorDigest: VALID_DIGEST });
  assert.equal(fresh.backendId, 'beiming-webgpu');
  assert.equal(fresh.executorDigest, VALID_DIGEST);
  assert.ok(Object.isFrozen(fresh));
});

test('caps/1.0 对非法枚举/元组/缺必填项全部 Fail-Closed', () => {
  for (const key of ['format', 'backendId', 'renderMode', 'deviceClass', 'transport']) {
    assert.throws(() => validateCapsDescriptor(without(CAPS_BASE, key)), CoreError, `缺 ${key} 应拒绝`);
  }
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, renderMode: 'raster' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, deviceClass: 'fpga' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, transport: 'tcp' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, formats: [] }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, formats: ['bogus'] }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, determinism: 'maybe' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, maxResolution: [1920] }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, maxResolution: [1921, 1080] }), CoreError);
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, supportsProbe: 'yes' }), CoreError);
});

test('plugin-manifest/1.0 校验 4 类插件并落实 copyleft/商用/穿越三堵防火墙', () => {
  assert.deepEqual(PLUGIN_KINDS, ['render-backend', 'card-pack', 'audio-provider', 'qa-probe']);
  const common = { format: PLUGIN_MANIFEST_FORMAT, version: '1.2.3', license: 'MIT', entry: 'index.mjs', executorDigest: VALID_DIGEST };

  assert.equal(validatePluginManifest({ ...common, id: 'ext.rb', kind: 'render-backend', backendId: 'ext.rb', isolation: 'subprocess' }).kind, 'render-backend');
  assert.equal(validatePluginManifest({ ...common, id: 'ext.pack', kind: 'card-pack', cards: ['card.a@1'] }).kind, 'card-pack');
  assert.equal(validatePluginManifest({ ...common, id: 'ext.aud', kind: 'audio-provider', commercialLicense: true, tiers: ['tier2'] }).kind, 'audio-provider');
  assert.equal(validatePluginManifest({ ...common, id: 'ext.qa', kind: 'qa-probe', metrics: ['iou', 'psnr'] }).kind, 'qa-probe');

  // GPL/AGPL/LGPL 禁止 in-process 装载，仅允许 subprocess 隔离。
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.gpl', kind: 'render-backend', backendId: 'ext.gpl', license: 'GPL-3.0-only', isolation: 'in-process' }), CoreError);
  assert.equal(validatePluginManifest({ ...common, id: 'ext.gpl', kind: 'render-backend', backendId: 'ext.gpl', license: 'GPL-3.0-only', isolation: 'subprocess' }).isolation, 'subprocess');

  // 禁止 #286 非商用音频权重与路径穿越。
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.aud-nc', kind: 'audio-provider', commercialLicense: false, tiers: ['tier3'] }), CoreError);
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.trav', kind: 'qa-probe', entry: '../escape.mjs', metrics: ['iou'] }), CoreError);
});

test('plugin-manifest/1.0 对非法 id/版本/种类/隔离/入口与缺必填项全部 Fail-Closed', () => {
  for (const key of ['format', 'id', 'version', 'kind', 'license', 'entry', 'executorDigest']) {
    assert.throws(() => validatePluginManifest(without(MANIFEST_BASE, key)), CoreError, `缺 ${key} 应拒绝`);
  }
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, id: 'Bad.Id' }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, version: '1.0' }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, kind: 'unknown' }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, isolation: 'thread' }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, entry: '/abs/index.mjs' }), CoreError);
  // Windows 盘符绝对路径在运行时用 path.win32 拼出来，源码里不写字面本机路径（合规扫描 comp.local-paths 的口径）。
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, entry: path.win32.join('C:\\', 'index.mjs') }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, entry: 'a/../../b.mjs' }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, kind: 'card-pack', cards: [] }), CoreError);
});

test('plugin-manifest/1.0 render-backend 内嵌 caps 描述符并冻结/去空白输出', () => {
  const withCaps = validatePluginManifest({ ...MANIFEST_BASE, caps: { format: CAPS_FORMAT, renderMode: 'external', transport: 'ipc-jsonl', deviceClass: 'gpu', formats: ['rgba8'] } });
  assert.equal(withCaps.caps.backendId, 'ext.rb');
  assert.equal(withCaps.caps.renderMode, 'external');
  assert.equal(withCaps.caps.transport, 'ipc-jsonl');
  assert.ok(Object.isFrozen(withCaps));
  assert.ok(Object.isFrozen(withCaps.caps));

  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, caps: { format: CAPS_FORMAT, renderMode: 'bogus' } }), CoreError);

  const trimmed = validatePluginManifest({ ...MANIFEST_BASE, entry: '  index.mjs  ' });
  assert.equal(trimmed.entry, 'index.mjs');
  assert.equal(trimmed.format, PLUGIN_MANIFEST_FORMAT);
});

test('caps/1.0 与 plugin-manifest/1.0 剥离未知字段并对 __proto__ 防污染', () => {
  // 未知字段拦截：输出仅保留 schema 白名单字段，多余字段被剥离。
  const capsStripped = validateCapsDescriptor({ ...CAPS_BASE, bogusField: 'x', extra: 1 });
  assert.ok(!Object.hasOwn(capsStripped, 'bogusField'));
  assert.ok(!Object.hasOwn(capsStripped, 'extra'));
  const mfStripped = validatePluginManifest({ ...MANIFEST_BASE, bogusField: 'x' });
  assert.ok(!Object.hasOwn(mfStripped, 'bogusField'));

  // __proto__ 作为 JSON 自有属性不得污染 Object.prototype，也不得进入输出。
  const capsPolluted = validateCapsDescriptor(JSON.parse(`{"format":"caps/1.0","backendId":"beiming-webgpu","renderMode":"stylized-raster","deviceClass":"gpu","transport":"in-process","__proto__":{"polluted":"yes"}}`));
  assert.equal(capsPolluted.backendId, 'beiming-webgpu');
  assert.ok(!Object.hasOwn(capsPolluted, 'polluted'));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);

  // 危险键作为字段值必须被拦截（unsafeKey）。
  assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, aov: ['__proto__'] }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, kind: 'card-pack', cards: ['constructor'] }), CoreError);
  assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, entry: 'prototype' }), CoreError);
});

test('plugin-manifest/1.0 入口路径：前导/尾随空白绝对路径、盘符与穿越在 trim 后仍被拒绝', () => {
  for (const entry of [' /etc/passwd', ' /abs/index.mjs', ' C:\\x\\index.mjs', ' \\\\server\\share\\x.mjs', ' ../escape.mjs']) {
    assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, entry }), CoreError, `entry ${JSON.stringify(entry)} 应拒绝`);
  }
});

test('plugin-manifest/1.0 render-backend：backendId 与 caps.backendId 冲突拒绝、一致通过', () => {
  // caps 其余必填字段补全（EXP-PR56-R1-P2-2）：嵌套描述符自身必须合法，失败只可能来自冲突守卫；
  // 删掉守卫则嵌套 ID 覆盖生效、校验通过，下面的断言必红。
  const conflictingCaps = { format: CAPS_FORMAT, backendId: 'ext.other', renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl' };
  assert.equal(validateCapsDescriptor(conflictingCaps).backendId, 'ext.other', '冲突用例的 caps 自身必须合法，否则断言不具判别力');
  assert.throws(
    () => validatePluginManifest({ ...MANIFEST_BASE, caps: conflictingCaps }),
    (err) => err instanceof CoreError && err.path === '/manifest/caps/backendId'
      && err.received === 'ext.other' && String(err.expected).includes('ext.rb'),
    'backendId 与 caps.backendId 不一致应拒绝',
  );
  const consistent = validatePluginManifest({
    ...MANIFEST_BASE,
    caps: { format: CAPS_FORMAT, backendId: 'ext.rb', renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl' },
  });
  assert.equal(consistent.backendId, 'ext.rb');
  assert.equal(consistent.caps.backendId, 'ext.rb');
});

test('plugin-manifest/1.0 版本：SemVer 2.0.0 build metadata 通过、非法 prerelease 拒绝', () => {
  for (const version of ['1.2.3+build.7', '1.2.3-rc.1+build.7']) {
    assert.equal(validatePluginManifest({ ...MANIFEST_BASE, version }).version, version);
  }
  for (const version of ['1.2.3-', '1.2.3-01']) {
    assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, version }), CoreError, `version ${version} 应拒绝`);
  }
});

test('plugin-manifest/1.0 强 copyleft 许可族（EPL/OSL/EUPL/SSPL）与 GPL 族同样强制 subprocess 隔离，宽松许可不误伤', () => {
  const invalidAt = (expectedPath) => (err) => err instanceof CoreError && err.code === 'INVALID_VALUE' && err.path === expectedPath;
  const common = { format: PLUGIN_MANIFEST_FORMAT, version: '1.2.3', kind: 'render-backend', entry: 'index.mjs', executorDigest: VALID_DIGEST };
  const copyleft = [
    'GPL-3.0-only', 'AGPL-3.0-or-later', 'LGPL-2.1-only',
    'EPL-2.0', 'EPL-1.0', 'OSL-3.0', 'EUPL-1.2', 'SSPL-1.0', 'MIT OR EUPL-1.2', 'epl-2.0',
  ];
  for (const license of copyleft) {
    // 缺省 isolation 与显式 in-process 同样 Fail-Closed，不得 in-process 放行
    for (const isolation of [undefined, 'in-process']) {
      assert.throws(
        () => validatePluginManifest({ ...common, id: 'ext.cl', backendId: 'ext.cl', license, ...(isolation ? { isolation } : {}) }),
        invalidAt('/manifest/isolation'),
        `${license} ${isolation ?? '缺省'} in-process 应拒绝`,
      );
    }
    assert.equal(
      validatePluginManifest({ ...common, id: 'ext.cl', backendId: 'ext.cl', license, isolation: 'subprocess' }).isolation,
      'subprocess',
      `${license} subprocess 应放行`,
    );
  }
});

test('plugin-manifest/1.0 宽松许可仍允许 in-process 装载（copyleft 扩展不误伤）', () => {
  const common = { format: PLUGIN_MANIFEST_FORMAT, version: '1.2.3', kind: 'render-backend', entry: 'index.mjs', executorDigest: VALID_DIGEST };
  for (const license of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'ISC', 'Unlicense', 'CC0-1.0', 'BSL-1.0', 'Zlib', 'MIT-0']) {
    assert.equal(validatePluginManifest({ ...common, id: 'ext.perm', backendId: 'ext.perm', license }).isolation, 'in-process', `${license} 应允许 in-process`);
  }
});

test('EXP-PR56-R1-P2-3：isCanonicalBackendId 是 caps / plugin-manifest / 后端工厂共用的唯一单源谓词，三处往返一致', () => {
  const invalidAt = (expectedPath) => (err) => err instanceof CoreError && err.code === 'INVALID_VALUE' && err.path === expectedPath;
  const cases = [
    ['beiming-my_renderer', true],
    ['ext.3d', true],
    ['ext.my.renderer.sub', true],
    ['ext.a..b', false],
    ['beiming-', false],
    ['ext.', false],
    ['Ext.x', false],
    ['beiming-web.gpu', false],
  ];
  for (const [id, accepted] of cases) {
    assert.equal(isCanonicalBackendId(id), accepted, `isCanonicalBackendId(${id})`);
    assert.equal(BACKEND_ID_RE.test(id), accepted, `BACKEND_ID_RE.test(${id})`);
    if (accepted) {
      assert.equal(validateCapsDescriptor({ ...CAPS_BASE, backendId: id }).backendId, id, `caps 接受 ${id}`);
      assert.equal(validatePluginManifest({ ...MANIFEST_BASE, backendId: id }).backendId, id, `manifest 接受 ${id}`);
    } else {
      assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, backendId: id }), invalidAt('/caps/backendId'), `caps 拒绝 ${id}`);
      assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, backendId: id }), invalidAt('/manifest/backendId'), `manifest 拒绝 ${id}`);
    }
  }
  // 非字符串与不安全键一律 false（三处共用后不再有「漏查 unsafeKey」的站点）
  for (const bad of [undefined, null, 7, '', '__proto__', 'constructor', 'prototype']) {
    assert.equal(isCanonicalBackendId(bad), false, `isCanonicalBackendId(${String(bad)})`);
  }
});

test('caps/1.0 freezeStringList 对每个元素先 trim 再判空并输出去空白结果', () => {
  const desc = validateCapsDescriptor({ ...CAPS_BASE, aov: [' depth ', 'normal'], sceneQuery: [' bbox3d '] });
  assert.deepEqual([...desc.aov], ['depth', 'normal']);
  assert.deepEqual([...desc.sceneQuery], ['bbox3d']);
});
