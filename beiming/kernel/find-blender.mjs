// 共享 Blender 可执行文件发现逻辑：纯文件系统与 PATH 查询，供 cards/assembly/dsl/bake 与 sources/blender/host 共用。
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import process from 'node:process';

const MAC_APP = '/Applications/Blender.app/Contents/MacOS/Blender';

/** 找 Blender：环境变量 BEIMING_BLENDER 写了就只认它；没写就依次看 macOS 的应用目录和 PATH 里的 blender（Windows 查 blender.exe、blender）。找不到返回 null。 */
export function findBlender(env = process.env) {
  if (env.BEIMING_BLENDER) return existsSync(env.BEIMING_BLENDER) ? env.BEIMING_BLENDER : null;
  const isWin = process.platform === 'win32';
  const names = isWin ? ['blender.exe', 'blender'] : ['blender'];
  const pathVal = env.PATH ?? (isWin ? env.Path : undefined) ?? '';
  const onPath = pathVal.split(isWin ? ';' : delimiter).filter(Boolean).flatMap((dir) => names.map((name) => join(dir, name)));
  const candidates = process.platform === 'darwin' ? [MAC_APP, ...onPath] : onPath;
  return candidates.find((p) => existsSync(p)) ?? null;
}
