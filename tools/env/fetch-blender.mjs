#!/usr/bin/env node
// 北冥仓库 · 取锁定版本的 Blender（只支持 linux-x64，给托管 CI 用）：
//   node tools/env/fetch-blender.mjs --dir <目录>
// 从 tools/env/spec.json 的 blender.knownBinaries['linux-x64'] 读官方包名与两个 SHA-256，
// 从官方目录（https://download.blender.org/release/Blender<主.次>/）下载 → 核对包的 SHA-256 → 解包到 <目录> → 核对主程序的 SHA-256，
// 最后把主程序路径打到 stdout（CI 写进 BEIMING_BLENDER）。<目录>/blender 已在且哈希相符时直接复用，不下载。
// 任何一步不符都删掉这次下载和解包的文件、以非零退出；不重试。<目录> 已存在且非空（又没有相符的主程序）时拒绝（退出码 2）；脚本不删 <目录> 里的任何东西。解包要系统 tar 支持 xz（tar -xJ）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EXIT, CliError, runCli, isMain, log as stderrLog, usageError } from './lib/cli.mjs';
import { ROOT } from '../../core/foundation/python.mjs';

const HELP = `北冥仓库 · 取锁定版本的 Blender（只支持 linux-x64）

用法：
  node tools/env/fetch-blender.mjs --dir <目录>

从官方目录下载 tools/env/spec.json 里登记的 Blender 包，核对包与主程序的 SHA-256 后解包到 <目录>，
stdout 只打印主程序路径。<目录>/blender 已在且哈希相符时直接复用。
<目录> 已存在且非空、又没有相符的主程序时拒绝，不删任何东西；换版本请换一个新目录。
退出码：0 成功；2 用法错误或 <目录> 非空；3 平台不支持或 spec.json 没登记；4 哈希不符；1 下载或解包失败。`;

const PLATFORM_KEY = 'linux-x64';
// spec.json 里的包名只能是纯文件名，不能借它把下载引到官方目录以外
const PLAIN_FILE = /^[^/\\:]+$/;

async function fileSha256(p) {
  const h = createHash('sha256');
  await pipeline(fs.createReadStream(p), h);
  return h.digest('hex');
}

/**
 * 取 Blender 并核对。spec 是 spec.json 的 blender 段；baseUrl 缺省为官方发行目录。
 * 返回 { bin, reused }；失败抛 CliError（code 的前缀照 core/foundation/cli.mjs 的错误码与退出码对应）。
 */
export async function fetchBlender({ dir, spec, baseUrl, platform = process.platform, arch = os.arch(), log = stderrLog }) {
  const key = `${platform}-${arch}`;
  if (key !== PLATFORM_KEY) {
    throw new CliError(EXIT.ENV, 'env.blender-unsupported-platform', `不支持 ${key}：取包脚本只支持 ${PLATFORM_KEY}`, '其他平台照 tools/env/spec.json 的 blender.fix 手动安装');
  }
  const entry = spec?.knownBinaries?.[PLATFORM_KEY];
  const binSha = entry?.sha256, pkg = entry?.package;
  if (entry?.version !== spec?.version || !/^[0-9a-f]{64}$/.test(binSha ?? '') || !PLAIN_FILE.test(pkg?.file ?? '') || pkg.file === '.' || pkg.file === '..' || !/^[0-9a-f]{64}$/.test(pkg.sha256 ?? '')) {
    throw new CliError(EXIT.ENV, 'env.blender-spec', `tools/env/spec.json 的 blender.knownBinaries['${PLATFORM_KEY}'] 没登记完整（版本、主程序 sha256、package.file 须是不带斜杠和冒号的纯文件名、package.sha256）`, '先实采并回填 spec.json');
  }
  const target = path.resolve(dir);
  const bin = path.join(target, 'blender');
  // 只核对主程序：CI 的缓存键已带包的 SHA-256，包换了缓存就不会命中
  if (fs.existsSync(bin) && await fileSha256(bin) === binSha) {
    log(`复用已有的 Blender ${spec.version}（${bin}，sha256 已核对）`);
    return { bin, reused: true };
  }

  const [major, minor] = spec.version.split('.');
  const url = new URL(pkg.file, baseUrl ?? `https://download.blender.org/release/Blender${major}.${minor}/`).href;
  let existing = null;
  try { existing = fs.statSync(target); } catch { /* 还没有这个目录 */ }
  // 只往不存在的路径或空目录里装：非空目录一律不碰（哪怕是以前装的旧版本），免得把里面的文件删掉
  const occupied = () => usageError(`${target} 已存在且非空，不往里装、也不删它`, '--dir 换成一个新目录或空目录');
  if (existing && (!existing.isDirectory() || fs.readdirSync(target).length > 0)) throw occupied();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // 本次独占的暂存目录建在目标的上级（与目标同盘，最后一步能原子改名）；失败时只删它
  const work = fs.mkdtempSync(path.join(path.dirname(target), `.${path.basename(target)}.fetch-`));
  const part = path.join(work, pkg.file), staging = path.join(work, 'blender');
  try {
    log(`下载 ${url}`);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new CliError(EXIT.FAIL, 'blender.download', `下载失败：HTTP ${res.status}（${url}）`, '检查网络后重跑');
    const h = createHash('sha256');
    const tap = new Transform({ transform(chunk, _enc, cb) { h.update(chunk); cb(null, chunk); } });
    await pipeline(Readable.fromWeb(res.body), tap, fs.createWriteStream(part));
    const gotPkg = h.digest('hex');
    if (gotPkg !== pkg.sha256) {
      throw new CliError(EXIT.CONTRACT, 'contract.blender-package-sha256', `包 ${pkg.file} 的 SHA-256 不符：期望 ${pkg.sha256}，实际 ${gotPkg}`, '下载内容不是登记的官方包；核对下载源，不要改 spec.json 迁就');
    }
    fs.mkdirSync(staging);
    const tar = spawnSync('tar', ['-xJf', part, '-C', staging, '--strip-components=1'], { encoding: 'utf8' });
    if (tar.status !== 0) throw new CliError(EXIT.FAIL, 'blender.extract', `解包失败：${(tar.stderr || tar.error?.message || '').trim()}`, '确认系统 tar 支持 xz（tar -xJ）');
    const gotBin = fs.existsSync(path.join(staging, 'blender')) ? await fileSha256(path.join(staging, 'blender')) : '（包里没有 blender）';
    if (gotBin !== binSha) {
      throw new CliError(EXIT.CONTRACT, 'contract.blender-binary-sha256', `主程序 blender 的 SHA-256 不符：期望 ${binSha}，实际 ${gotBin}`, '包内主程序与登记的不一致；不要改 spec.json 迁就');
    }
    // 只删空目录（rmdir 不递归）：下载期间有人往里写了文件就停下，保留现场
    try { fs.rmdirSync(target); } catch (e) { if (e.code !== 'ENOENT') throw occupied(); }
    fs.renameSync(staging, target);
    log(`已装好 Blender ${spec.version}：${bin}（包与主程序 sha256 均已核对）`);
    return { bin, reused: false };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  runCli({
    command: 'env:fetch-blender', help: HELP,
    options: { dir: { type: 'string' } },
    run: async (o) => {
      if (!o.dir) throw usageError('缺 --dir <目录>', '见 --help', 'usage.missing-value');
      const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/env/spec.json'), 'utf8')).blender;
      const r = await fetchBlender({ dir: o.dir, spec });
      return { ...r, human: r.bin };
    },
  });
}
