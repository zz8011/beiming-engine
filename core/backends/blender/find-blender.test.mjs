// core/backends/blender/find-blender.mjs 单元测试：跨平台 PATH/Path 解析、引号剥离、目录过滤与边界输入。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findBlender } from './find-blender.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-find-blender-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('BEIMING_BLENDER 指向真实文件时命中并剥离首尾引号；缺失或指向目录时返回 null 且不回退 PATH', (t) => {
  const root = makeTempDir(t);
  const binDir = join(root, 'bin');
  const fakeDir = join(root, 'not-a-file');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(fakeDir, { recursive: true });
  const explicitBin = join(root, 'custom blender');
  const pathBin = join(binDir, 'blender');
  writeFileSync(explicitBin, '#!/bin/sh\n');
  writeFileSync(pathBin, '#!/bin/sh\n');

  assert.equal(findBlender({ BEIMING_BLENDER: explicitBin, PATH: binDir }, { platform: 'linux' }), explicitBin);
  assert.equal(findBlender({ BEIMING_BLENDER: ` "${explicitBin}" `, PATH: binDir }, { platform: 'linux' }), explicitBin);
  assert.equal(findBlender({ BEIMING_BLENDER: `'${explicitBin}'`, PATH: binDir }, { platform: 'linux' }), explicitBin);
  // 显式指定但不存在：绝不回退 PATH
  assert.equal(findBlender({ BEIMING_BLENDER: join(root, 'missing'), PATH: binDir }, { platform: 'linux' }), null);
  // 显式指定为目录：statSync.isFile() 拒绝且不回退 PATH
  assert.equal(findBlender({ BEIMING_BLENDER: fakeDir, PATH: binDir }, { platform: 'linux' }), null);
  // 仅空白或空引号视为未设置，按 PATH 回退
  assert.equal(findBlender({ BEIMING_BLENDER: '   ', PATH: binDir }, { platform: 'linux' }), pathBin);
  assert.equal(findBlender({ BEIMING_BLENDER: '""', PATH: binDir }, { platform: 'linux' }), pathBin);
});

test('PATH 中同名目录会被跳过，继续命中后续目录中的真实文件并支持带引号 PATH 段', (t) => {
  const root = makeTempDir(t);
  const dirWithSubdir = join(root, 'dir-a');
  const dirWithSpace = join(root, 'dir with space');
  mkdirSync(join(dirWithSubdir, 'blender'), { recursive: true });
  mkdirSync(dirWithSpace, { recursive: true });
  const realBin = join(dirWithSpace, 'blender');
  writeFileSync(realBin, '#!/bin/sh\n');

  assert.equal(
    findBlender({ PATH: `${dirWithSubdir}:"${dirWithSpace}"` }, { platform: 'linux' }),
    realBin,
  );
  // 只有同名目录时返回 null
  assert.equal(findBlender({ PATH: dirWithSubdir }, { platform: 'linux' }), null);
});

test('win32 下 PATH 为空串或全空白时回退到 Path，且优先匹配 blender.exe 并跳过目录', (t) => {
  const root = makeTempDir(t);
  const dirA = join(root, 'win-a');
  const dirB = join(root, 'win-b');
  mkdirSync(join(dirA, 'blender.exe'), { recursive: true }); // 同名目录，应跳过
  mkdirSync(dirB, { recursive: true });
  const exe = join(dirB, 'blender.exe');
  const bare = join(dirB, 'blender');
  writeFileSync(exe, 'MZ');
  writeFileSync(bare, 'bare');

  assert.equal(findBlender({ PATH: '', Path: `${dirA};"${dirB}"` }, { platform: 'win32' }), exe);
  assert.equal(findBlender({ PATH: '   ', Path: dirB }, 'win32'), exe);
  assert.equal(findBlender({ PATH: '', path: dirB }, { platform: 'win32' }), exe);

  // 无 blender.exe 时可命中无后缀 blender
  const dirBare = join(root, 'win-bare');
  mkdirSync(dirBare, { recursive: true });
  const bareOnly = join(dirBare, 'blender');
  writeFileSync(bareOnly, 'bare');
  assert.equal(findBlender({ PATH: '', Path: dirBare }, { platform: 'win32' }), bareOnly);

  // 非 win32 不回退 Path，也不认 blender.exe
  assert.equal(findBlender({ PATH: '', Path: dirB }, { platform: 'linux' }), null);
  const dirExeOnly = join(root, 'exe-only');
  mkdirSync(dirExeOnly, { recursive: true });
  writeFileSync(join(dirExeOnly, 'blender.exe'), 'MZ');
  assert.equal(findBlender({ PATH: dirExeOnly }, { platform: 'linux' }), null);
});

test('darwin 下优先 macApp 文件，macApp 缺失或为目录时回退到 PATH', (t) => {
  const root = makeTempDir(t);
  const macAppFile = join(root, 'Blender.app', 'Contents', 'MacOS', 'Blender');
  const macAppDir = join(root, 'fake-mac-dir');
  const pathDir = join(root, 'bin');
  mkdirSync(join(root, 'Blender.app', 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(macAppDir, { recursive: true });
  mkdirSync(pathDir, { recursive: true });
  const pathBin = join(pathDir, 'blender');
  writeFileSync(macAppFile, '#!/bin/sh\n');
  writeFileSync(pathBin, '#!/bin/sh\n');

  assert.equal(findBlender({ PATH: pathDir }, { platform: 'darwin', macApp: macAppFile }), macAppFile);
  assert.equal(findBlender({ PATH: pathDir }, { platform: 'darwin', macApp: join(root, 'absent') }), pathBin);
  assert.equal(findBlender({ PATH: pathDir }, { platform: 'darwin', macApp: macAppDir }), pathBin);
});

test('空或非对象 env 安全返回 null 不抛异常', () => {
  assert.equal(findBlender(undefined, { platform: 'linux' }), null);
  assert.equal(findBlender(null, { platform: 'win32' }), null);
  assert.equal(findBlender({}, { platform: 'linux' }), null);
});
