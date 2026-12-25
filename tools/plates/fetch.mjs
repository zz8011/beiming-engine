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
const isLoopbackHost = (hostname) => {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
};
const isInsideRoot = (base, target) => {
  const rel = path.relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** 校验 BEIMING_PLATES_MIRROR：仅允许 https 或本机回环 http 基址，拒绝凭据/查询串/片段。 */
export function validateMirrorUrl(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new CliError('usage.bad-url', `共享图镜像地址必须是字符串，收到：${typeof raw}`, '例：BEIMING_PLATES_MIRROR=http://127.0.0.1:8080');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new CliError('usage.bad-url', `无效的共享图镜像地址：${trimmed}`, '例：BEIMING_PLATES_MIRROR=https://mirror.example.com/beiming');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new CliError('usage.bad-url', `共享图镜像仅允许 https 或本机回环 http，拒绝协议：${u.protocol}`, '请使用 https:// 或 http://127.0.0.1:<端口>');
  }
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw new CliError('usage.bad-url', `共享图镜像仅允许本机回环（127.0.0.1/localhost/[::1]）的 http 地址，拒绝：${u.toString()}`, '远程镜像请改用 https://');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new CliError('usage.bad-url', `共享图镜像地址不得包含凭据、查询参数或片段：${trimmed}`, '只填基址前缀，例如 http://127.0.0.1:8080');
  }
  return u.href.replace(/\/+$/, '');
}

/** 校验共享图相对路径：只允许规范 POSIX 相对路径，阻断 .. / 反斜杠 / 盘符 / 空字符。 */
export function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
    throw new CliError('contract.shared-images', `非法的共享图相对路径：${String(rel)}`, '路径必须是注册表内的 POSIX 相对路径');
  }
  const parts = rel.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new CliError('contract.shared-images', `共享图路径不得包含空段、. 或 ..：${rel}`, '路径必须是注册表内的 POSIX 相对路径');
  }
  return rel;
}

/** 校验共享图落盘路径位于 root 内且不经符号链接逃逸（含悬空符号链接）。 */
export function resolveSafeDest(root, rel) {
  assertSafeRelPath(rel);
  const rootAbs = path.resolve(root);
  const dst = path.resolve(rootAbs, ...rel.split('/'));
  if (!isInsideRoot(rootAbs, dst)) {
    throw new CliError('contract.shared-images', `共享图目标路径越界：${rel}`, '请检查路径配置');
  }
  if (fs.existsSync(rootAbs)) {
    const realRoot = fs.realpathSync(rootAbs);
    const lstatOrNull = (p) => {
      try { return fs.lstatSync(p); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
    };
    for (const p of [dst, `${dst}.part-${process.pid}`]) {
      if (lstatOrNull(p)?.isSymbolicLink()) {
        throw new CliError('contract.shared-images', `拒绝写入符号链接目标：${rel}`, '移除符号链接后重试');
      }
    }
    let cur = path.dirname(dst);
    while (cur !== rootAbs && isInsideRoot(rootAbs, cur)) {
      const st = lstatOrNull(cur);
      if (st?.isSymbolicLink()) {
        let realCur;
        try { realCur = fs.realpathSync(cur); } catch {
          throw new CliError('contract.shared-images', `共享图目录是悬空符号链接：${rel}`, '移除或修复该符号链接后重试');
        }
        if (realCur !== realRoot && !isInsideRoot(realRoot, realCur)) {
          throw new CliError('contract.shared-images', `共享图目录经符号链接逃逸仓库根：${rel}`, '请检查目录是否为指向外部的符号链接');
        }
      }
      cur = path.dirname(cur);
    }
  }
  return dst;
}

/** 解析单张共享图的下载来源：显式镜像（仅该源、不回落公网）或默认 GitHub raw。 */
export function resolveImageUrls(rel, { version = readJson('package.json').version, env = process.env, mirror = null } = {}) {
  assertSafeRelPath(rel);
  const encodedRel = rel.split('/').map(encodeURIComponent).join('/');
  const explicit = mirror !== null && mirror !== undefined ? mirror : env?.BEIMING_PLATES_MIRROR;
  const mirrorBase = validateMirrorUrl(explicit);
  if (mirrorBase) return [{ label: 'mirror', url: `${mirrorBase}/${encodedRel}`, isMirror: true }];
  return [`v${version}`, 'main'].map((ref) => ({
    label: ref,
    url: `https://raw.githubusercontent.com/zz8011/beiming-engine/${ref}/${encodedRel}`,
    isMirror: false,
  }));
}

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

export const missingImages = (files, root = ROOT) => files.filter((rel) => !fs.existsSync(path.join(root, ...rel.split('/'))));

/** 取回缺的几张；ctx 是命令行上下文（日志与中断清理）。有一张取不到就抛错，已经取到的留着，重跑接着取。 */
export async function fetchImages(files, ctx, timeoutS = 600, { root = ROOT, env = ctx?.env ?? process.env, mirror = null } = {}) {
  const effectiveTimeoutS = timeoutS ?? 600;
  if (typeof effectiveTimeoutS !== 'number' || !Number.isFinite(effectiveTimeoutS) || effectiveTimeoutS <= 0) {
    throw new CliError('usage.bad-timeout', `下载超时必须是正数（秒），收到：${timeoutS}`, '例：--timeout 600');
  }
  const explicitMirror = mirror !== null && mirror !== undefined ? mirror : env?.BEIMING_PLATES_MIRROR;
  const mirrorBase = validateMirrorUrl(explicitMirror);
  const images = sharedImages(), version = readJson('package.json').version, failed = [];
  for (const rel of files) {
    assertSafeRelPath(rel);
    if (!images.has(rel)) {
      throw new CliError('contract.shared-images', `未登记的共享图路径：${rel}`, '只允许拉取资产清单登记的共享图');
    }
  }
  for (const rel of missingImages(files, root)) {
    const dst = resolveSafeDest(root, rel), part = `${dst}.part-${process.pid}`, tried = [];
    const sources = resolveImageUrls(rel, { version, env, mirror: mirrorBase });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const undo = ctx.onCleanup(() => fs.rmSync(part, { force: true }));
    try {
      for (const source of sources) {
        try {
          ctx.log.info(`↓ ${rel}（${source.label}）`);
          const got = await download(source.url, part, effectiveTimeoutS * 1000, ctx.onCleanup, source.isMirror ? { redirect: 'error' } : undefined);
          if (got.sha256 !== images.get(rel)) throw new Error('内容和登记的指纹不符');
          fs.renameSync(part, dst);
          ctx.log.info(`✓ ${rel}（${(got.bytes / 1e6).toFixed(1)} MB，已核对）`);
          break;
        } catch (e) { fs.rmSync(part, { force: true }); tried.push(`${source.label}：${e.message}`); }
      }
    } finally {
      undo();
    }
    if (tried.length === sources.length) failed.push(`${rel}（${tried.join('；')}）`);
  }
  if (failed.length) {
    const hint = mirrorBase
      ? '检查 BEIMING_PLATES_MIRROR 指向的镜像服务是否可达且文件与登记 sha256 一致（显式设置镜像时不会回落公网）'
      : `检查能不能访问 raw.githubusercontent.com；${PROXY_HINT}。也可以从引擎仓库把同名文件拷到做片目录的同一位置`;
    throw new CliError('env.shared-images', `共享图没取到：${failed.join('、')}`, hint);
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
