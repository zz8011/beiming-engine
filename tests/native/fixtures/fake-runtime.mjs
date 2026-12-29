// 假的原生渲染程序（带合法的安装标记）加一部最小作品，放在临时的 git 仓库里：不启动显卡就能走完出片前的检查。
//   setup({ git }) → { root, film, run(), env }   run() 跑 engine/render/native.mjs --check-only --json；用完把 root 删掉
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { specHash } from '../../../engine/native/prepare.mjs';
import { INSTALL_MARK, bundleLibName, hashSdkTree, platformKey } from '../../../engine/native/runtime.mjs';

export const ENTRY = fileURLToPath(new URL('../../../engine/render/native.mjs', import.meta.url));
export const LOCK = JSON.parse(readFileSync(new URL('../../../engine/native/runtime.lock.json', import.meta.url), 'utf8'));
const ff = process.env.FFMPEG || 'ffmpeg';
export const hasFFmpeg = spawnSync(ff, ['-hide_banner', '-version'], { timeout: 10000 }).status === 0 && /libx264/.test(spawnSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10000 }).stdout);
const sha = buf => createHash('sha256').update(buf).digest('hex');

export function setup({ git = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bne-pre-'));
  const rt = join(root, 'rt', 'r3d');
  mkdirSync(join(rt, 'bin'), { recursive: true });
  mkdirSync(join(rt, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src'), { recursive: true });
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src', 'index.ts'), 'export const ok = true;\n');
  const themeBody = ':root { --brand: red; }\n';
  mkdirSync(join(rt, 'share', 'beiming_r3d', 'engine', 'cli', 'template'), { recursive: true });
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'engine', 'cli', 'template', 'theme.css'), themeBody);
  const exe = join(rt, 'bin', process.platform === 'win32' ? 'beiming-r3d.cmd' : 'beiming-r3d');
  // 假运行时：render 子命令睡 30 秒（模拟长渲染，供中断测试），其余打印 usage
  writeFileSync(exe, process.platform === 'win32' ? '@echo usage\r\n' : '#!/bin/sh\nif [ "$1" = render ]; then echo "$$" > "$BNE_TEST_PIDFILE"; exec sleep 30; fi\necho usage\n');
  chmodSync(exe, 0o755);
  const libFile = join(rt, 'bin', bundleLibName());
  writeFileSync(libFile, 'fake-bundle');
  chmodSync(libFile, 0o755);
  writeFileSync(join(rt, 'share', 'beiming_r3d', 'VERSION'), `${LOCK.version}\n`);
  writeFileSync(join(rt, INSTALL_MARK), JSON.stringify({
    schemaVersion: 2,
    sourceDir: LOCK.sourceDir,
    sourceTree: LOCK.sourceTree,
    version: LOCK.version,
    platform: platformKey(),
    binaryName: LOCK.binaryName,
    bundleLibName: bundleLibName(),
    binarySha256: sha(readFileSync(exe)),
    bundleSha256: sha(readFileSync(libFile)),
    sdkSha256: hashSdkTree(join(rt, 'share', 'beiming_r3d', 'sdk')),
    themeSha256: sha(themeBody),
    builtAt: '2026-12-07T00:00:00.000Z',
  }, null, 2) + '\n');
  const film = join(root, 'films', 'demo');
  mkdirSync(join(film, 'media'), { recursive: true });
  const native = { entry: 'film.tsx', images: [{ to: 'sky.png', from: 'sky-src.png' }] };
  writeFileSync(join(film, 'film.json'), JSON.stringify({ route: 'b', title: '预检', dur: 1, fps: 24, size: [1920, 1080], native }));
  writeFileSync(join(film, 'film.tsx'), "import { staticFile } from 'beiming-r3d';\nexport const sky = staticFile('sky.png');\n");
  writeFileSync(join(film, 'media', 'sky.png'), 'not really a png');
  const prepared = { schemaVersion: 1, assets: { 'sky.png': sha(Buffer.from('not really a png')) }, specs: { images: specHash(native, 'images'), models: specHash(native, 'models'), sequences: specHash(native, 'sequences'), audio: specHash(native, 'audio') } };
  writeFileSync(join(film, 'media', 'prepared.json'), JSON.stringify(prepared));
  if (git) spawnSync('git', ['init', '-q'], { cwd: root, timeout: 30000 });
  const env = { ...process.env, R3D_BIN: exe };
  const run = () => spawnSync(process.execPath, [ENTRY, film, '--check-only', '--json'], { encoding: 'utf8', env, timeout: 60000 });
  return { root, film, run, env };
}
