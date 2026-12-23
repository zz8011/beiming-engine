#!/usr/bin/env node
// 取回共享图：十三张底板（assets/plates/）和四张画风参考图（media/）。这些图的许可不允许随 npm 包分发，所以做片目录里用到哪张取哪张：
// beiming new a|b 自动取模版要的几张，其余用这条命令。按装着的版本到引擎仓库取（还没打标签的版本取 main），逐字节核对登记过的 sha256。
// 已经在的不下载、也从不覆盖：内容和登记的不一样时只报出来。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { fileSha256 } from '../../core/foundation/workspace.mjs';
import { filesOf, loadRegistry, readLock, resolveAsset } from '../../engine/assets/manifest.js';
import { PROXY_HINT, download } from '../fonts/fetch.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const nameOf = (rel) => path.posix.parse(rel).name;

/** 共享图：仓库相对路径 → 登记过的 sha256。 */
export function sharedImages() {
  const plates = Object.entries(readLock().assets).filter(([id]) => id.startsWith('plate:')).flatMap(([, a]) => Object.entries(a.files));
  return new Map([...plates, ...readJson('engine/style/beiming-original.v1.json').baselines.map((b) => [b.file, b.sha256])]);
}

/** 一部作品用到的共享图：film.json 的 assets 里登记的底板，加上文件里直接写了路径的。 */
export function imagesUsedBy(film, text) {
  const registry = loadRegistry({ root: ROOT });
  const plates = new Set((film.assets ?? []).map((ref) => resolveAsset(ref, registry)).filter((r) => r.kind === 'plate').flatMap((r) => filesOf(r.entry)));
  return [...sharedImages().keys()].filter((rel) => plates.has(rel) || text.includes(rel));
}

export const missingImages = (files) => files.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));

/** 取回缺的几张；ctx 是命令行上下文（日志与中断清理）。有一张取不到就抛错，已经取到的留着，重跑接着取。 */
export async function fetchImages(files, ctx, timeoutS = 600) {
  const effectiveTimeoutS = timeoutS ?? 600;
  if (typeof effectiveTimeoutS !== 'number' || !Number.isFinite(effectiveTimeoutS) || effectiveTimeoutS <= 0) {
    throw new CliError('usage.bad-timeout', `下载超时必须是正数（秒），收到：${timeoutS}`, '例：--timeout 600');
  }
  const images = sharedImages(), refs = [`v${readJson('package.json').version}`, 'main'], failed = [];
  for (const rel of missingImages(files)) {
    const dst = path.join(ROOT, rel), part = `${dst}.part-${process.pid}`, tried = [];
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const undo = ctx.onCleanup(() => fs.rmSync(part, { force: true }));
    for (const ref of refs) {
      const url = `https://raw.githubusercontent.com/zz8011/beiming-engine/${ref}/${rel}`;
      try {
        ctx.log.info(`↓ ${rel}（${ref}）`);
        const got = await download(url, part, effectiveTimeoutS * 1000, ctx.onCleanup);
        if (got.sha256 !== images.get(rel)) throw new Error('内容和登记的指纹不符');
        fs.renameSync(part, dst);
        ctx.log.info(`✓ ${rel}（${(got.bytes / 1e6).toFixed(1)} MB，已核对）`);
        break;
      } catch (e) { fs.rmSync(part, { force: true }); tried.push(`${ref}：${e.message}`); }
    }
    undo();
    if (tried.length === refs.length) failed.push(`${rel}（${tried.join('；')}）`);
  }
  if (failed.length) {
    throw new CliError('env.shared-images', `共享图没取到：${failed.join('、')}`,
      `检查能不能访问 raw.githubusercontent.com；${PROXY_HINT}。也可以从引擎仓库把同名文件拷到做片目录的同一位置`);
  }
}

export const command = defineCommand({
  name: 'plates:fetch',
  summary: '取回共享底板与画风参考图（安装包里不带图），逐字节核对登记过的 sha256',
  usage: ['beiming plates fetch [名字…] [--timeout <秒>] [--json]'],
  description: () => [
    'beiming new a / b 会自动取模版要的几张；片子里要用别的底板时用这条。不写名字取全部（约 63 MB）。已经在的不重新下载。',
    `名字：${[...sharedImages().keys()].map(nameOf).join('、')}`,
  ],
  positionals: [{ name: 'names', label: '<名字>', describe: '底板或参考图的名字，可写多个', required: false, variadic: true }],
  options: { timeout: { type: 'number', arg: '<秒>', min: 1, default: 600, describe: '每张图的下载超时，默认 600 秒' } },
  examples: ['beiming plates fetch sky_tall mist_low', 'beiming plates fetch'],
  exitCodes: { 0: '都在了', 2: '用法错误', 3: '取不到（网络、代理）', 4: '已有的图和登记的指纹不符' },
  async run(ctx) {
    const images = sharedImages(), all = [...images.keys()];
    const files = ctx.args.names.length ? ctx.args.names.map((n) => {
      const hit = all.find((rel) => nameOf(rel) === n);
      if (!hit) throw new CliError('usage.unknown-image', `没有叫 ${n} 的共享图`, `可用：${all.map(nameOf).join('、')}`);
      return hit;
    }) : all;
    await fetchImages(files, ctx, ctx.opts.timeout);
    const changed = files.filter((rel) => fileSha256(path.join(ROOT, rel)) !== images.get(rel));
    if (changed.length) throw new CliError('contract.shared-images', `这几张和登记的不一样，没有动它们：${changed.join('、')}`, '要换回登记的那张：先把现在的挪到别处，再运行一次');
    ctx.out(`✓ ${files.length} 张共享图都在`);
    return { data: { files }, outputs: files.map((rel) => ({ path: rel, sha256: images.get(rel), kind: 'shared-image' })) };
  },
});

if (isMain(import.meta.url)) await runCli(command);
