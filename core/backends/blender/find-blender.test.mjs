// core/backends/blender/find-blender.mjs 单元测试：跨平台 PATH/Path 解析、引号剥离、目录过滤与边界输入。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import process from 'node:process';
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

  assert.equal(findBlender({ BEIMING_BLENDER: explicitBin, PATH: binDir }), explicitBin);
  assert.equal(findBlender({ BEIMING_BLENDER: ` "${explicitBin}" `, PATH: binDir }), explicitBin);
  assert.equal(findBlender({ BEIMING_BLENDER: `'${explicitBin}'`, PATH: binDir }), explicitBin);
  // 显式指定但不存在：绝不回退 PATH
  assert.equal(findBlender({ BEIMING_BLENDER: join(root, 'missing'), PATH: binDir }), null);
  // 显式指定为目录：statSync.isFile() 拒绝且不回退 PATH
  assert.equal(findBlender({ BEIMING_BLENDER: fakeDir, PATH: binDir }), null);
  // 仅空白或空引号视为未设置，按当前宿主平台 PATH 回退
  // PATH-only 用例显式注入不存在的 macApp（BEIMING-EXP-PR105-P2-1）：宿主若是装了 /Applications/Blender.app 的 macOS 开发机，
  // findBlender 会先命中该应用而非 PATH，导致这两条断言误红；注入临时目录下不存在的路径后与已装软件无关。
  const absentMacApp = join(root, 'absent-blender-app');
  assert.equal(findBlender({ BEIMING_BLENDER: '   ', PATH: binDir }, { macApp: absentMacApp }), pathBin);
  assert.equal(findBlender({ BEIMING_BLENDER: '""', PATH: binDir }, { macApp: absentMacApp }), pathBin);
});

test('当前宿主平台 PATH 中同名目录会被跳过，继续命中后续目录中的真实文件并支持带引号 PATH 段', (t) => {
  const root = makeTempDir(t);
  const delim = process.platform === 'win32' ? ';' : ':';
  const dirWithSubdir = join(root, 'dir-a');
  const dirWithSpace = join(root, 'dir with space');
  mkdirSync(join(dirWithSubdir, 'blender'), { recursive: true });
  mkdirSync(join(dirWithSubdir, 'blender.exe'), { recursive: true });
  mkdirSync(dirWithSpace, { recursive: true });
  const realBin = join(dirWithSpace, 'blender');
  writeFileSync(realBin, '#!/bin/sh\n');
  // 同 BEIMING-EXP-PR105-P2-1：PATH-only 用例注入不存在的 macApp，宿主 macOS 已装 Blender.app 时不被抢先命中。
  const absentMacApp = join(root, 'absent-blender-app');

  assert.equal(
    findBlender({ PATH: `${dirWithSubdir}${delim}"${dirWithSpace}"` }, { macApp: absentMacApp }),
    realBin,
  );
  // 只有同名目录时返回 null
  assert.equal(findBlender({ PATH: dirWithSubdir }, { macApp: absentMacApp }), null);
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

  // 带盘符冒号的 Windows 路径按 ; 切分，不被 C: 截断
  const winFiles = new Set([
    'C:\\Program Files\\Blender\\blender.exe',
    'C:\\Program Files\\Blender\\blender',
    'D:\\ProgramData\\Blender\\blender',
  ]);
  const isWinFile = (p) => winFiles.has(p);
  assert.equal(
    findBlender(
      { PATH: '', Path: 'C:\\Program Files\\Missing;"C:\\Program Files\\Blender"' },
      { platform: 'win32', isFile: isWinFile, joinPath: win32.join },
    ),
    'C:\\Program Files\\Blender\\blender.exe',
  );
  assert.equal(
    findBlender(
      { PATH: 'D:\\ProgramData\\Blender' },
      { platform: 'win32', isFile: isWinFile, joinPath: win32.join },
    ),
    'D:\\ProgramData\\Blender\\blender',
  );
});

test('linux 与 darwin 跨平台冒号切分 PATH、不认 blender.exe 且 darwin 优先 macApp 并回退 PATH', (t) => {
  const root = makeTempDir(t);
  const macAppFile = join(root, 'Blender.app', 'Contents', 'MacOS', 'Blender');
  const macAppDir = join(root, 'fake-mac-dir');
  mkdirSync(join(root, 'Blender.app', 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(macAppDir, { recursive: true });
  writeFileSync(macAppFile, '#!/bin/sh\n');

  // 真实文件命中 macApp；缺失或为目录时无 PATH 命中则返回 null
  assert.equal(findBlender({}, { platform: 'darwin', macApp: macAppFile }), macAppFile);
  assert.equal(findBlender({ PATH: '' }, { platform: 'darwin', macApp: join(root, 'absent') }), null);
  assert.equal(findBlender({ PATH: '' }, { platform: 'darwin', macApp: macAppDir }), null);

  // 用纯 POSIX 路径与注入 isFile 验证冒号切分（避免在 Windows 宿主机把 C:\... 拼进 : 分隔的 PATH）
  const posixFiles = new Set([
    '/opt/dir with space/blender',
    '/opt/exe-only/blender.exe',
    '/Applications/Blender.app/Contents/MacOS/Blender',
  ]);
  const isPosixFile = (p) => posixFiles.has(p);
  const posixOpts = (platform, macApp) => ({
    platform,
    isFile: isPosixFile,
    joinPath: posix.join,
    ...(macApp !== undefined ? { macApp } : {}),
  });

  // linux 冒号切分、跳过未命中/目录段并支持引号段
  assert.equal(
    findBlender({ PATH: '/opt/dir-a:"/opt/dir with space"' }, posixOpts('linux')),
    '/opt/dir with space/blender',
  );
  assert.equal(findBlender({ PATH: '/opt/dir-a' }, posixOpts('linux')), null);
  // 非 win32 不回退 Path，也不认 blender.exe
  assert.equal(findBlender({ PATH: '', Path: '/opt/dir with space' }, posixOpts('linux')), null);
  assert.equal(findBlender({ PATH: '/opt/exe-only' }, posixOpts('linux')), null);

  // darwin 优先 macApp，macApp 缺失或为目录时回退到冒号分隔 PATH
  assert.equal(
    findBlender({ PATH: '/opt/dir with space' }, posixOpts('darwin', '/Applications/Blender.app/Contents/MacOS/Blender')),
    '/Applications/Blender.app/Contents/MacOS/Blender',
  );
  assert.equal(
    findBlender({ PATH: '/opt/dir-a:"/opt/dir with space"' }, posixOpts('darwin', '/opt/absent/Blender')),
    '/opt/dir with space/blender',
  );
  assert.equal(
    findBlender({ PATH: '/opt/dir with space' }, posixOpts('darwin', '/opt/dir-a')),
    '/opt/dir with space/blender',
  );
});

test('空或非对象 env 安全返回 null 不抛异常', () => {
  assert.equal(findBlender(undefined, { platform: 'linux' }), null);
  assert.equal(findBlender(null, { platform: 'win32' }), null);
  assert.equal(findBlender({}, { platform: 'linux' }), null);
});
