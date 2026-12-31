// 北冥仓库 · film prune：清一个作品 out/ 里的历史运行与多余的步骤缓存。默认只预演，加 --apply 才删；没有任何路径会自动删。
//   只认两类条目：out/<run-id>/（run-id 合 lib/rundir.mjs 的 RUN_ID_RE）与 out/cache/<步骤>/<输入哈希>/。
//   默认保留（取并集）：① out/latest 指向的运行——点名也删不了；② 目录里任何位置有 master.mp4 的运行（passed、failed、blocked、缺 run.json 一样）；
//   ③ 最近 KEEP_RUNS 个完整运行。缺 run.json（或读不出）的运行目录可能正在跑、latest-<kind> 指向的运行，默认也留；这三类与 ② 要用 --runs 逐个点名才删。
//   缓存：每个步骤目录按修改时间从新到旧留最近 KEEP 份（lib/cache.mjs），frames 逐帧缓存留 KEEP + 1 份（与 frameCacheDir 同口径）；.partial 不碰。
//   给了 --runs 就只处理点名的运行目录，缓存不动。
//   其它一概不碰：非 run-id 的目录（dialogue/ stills/ merged_work/ …）、散落文件、符号链接（不跟随）。条目里有符号链接、读不了、
//   不是普通文件的东西时，整个条目留着并说明。
//   释放量按物理占用估：待删文件按 (dev, ino) 聚合，一个 inode 在本次删掉的链接数不少于 nlink 才计一次 size；缓存与留着的运行共用的硬链接计 0。
//   读不到有效的 ino / nlink 时退回按文件大小相加，并明说「估算未做硬链接去重」。
//   --apply 拿作品锁（lib/rundir.mjs 的 acquireLock），不和正在跑的 build 撞车；预演不拿锁、不建任何文件。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, FilmError } from '../lib/exit.mjs';
import { rel } from '../lib/repo.mjs';
import { KEEP } from '../lib/cache.mjs';
import { RUN_ID_RE, listRuns, acquireLock } from '../lib/rundir.mjs';
import { envelope } from '../lib/output.mjs';

const KEEP_RUNS = 2;
/** build 结束时作品的 out/ 物理占用超过它就提示可以 prune。 */
export const PRUNE_HINT_BYTES = 10 * 1024 ** 3;
const NO_DEDUP = '估算未做硬链接去重：这个文件系统读不到有效的 inode / 硬链接数，释放量按文件大小相加，共用的硬链接可能被重复计';
const statBigInt = p => fs.statSync(p, { bigint: true });
const isDir = p => { try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } };
const isFile = p => { try { return fs.lstatSync(p).isFile(); } catch { return false; } };
const sum = list => list.reduce((n, x) => n + x.size, 0n);
// 仓库外的 out/（测试、临时目录）rel() 会给一串 ../，直接显示绝对路径
const shown = p => { const r = rel(p); return r.startsWith('..') ? p : r; };

/** 扫描 out/ 下的全部文件与目录，不跟随符号链接。
 *  files[]  普通文件 { path, rel, size, dev, ino, nlink }（数值都是 bigint）；buckets  按条目归好的文件与目录（key 见 keyOf）
 *  masters   里面有 master.mp4 的运行目录；dedup  是否每个文件都读到了有效的 ino / nlink
 *  problems  没跟、没读、不是普通文件的东西 { path, rel, reason } */
export function scanOut(outRoot, stat = statBigInt) {
  const files = [], problems = [], buckets = new Map(), masters = new Set();
  let dedup = true;
  // 条目的 key：运行目录是它的 run-id；缓存是 cache/<步骤>/<输入哈希>。散落的文件、指针、.partial 这些不属于任何条目，不碰
  const keyOf = (r, isDirEntry) => {
    const seg = r.split(path.sep);
    if (seg[0] === 'cache') return seg.length >= (isDirEntry ? 3 : 4) ? seg.slice(0, 3).join(path.sep) : null;
    return RUN_ID_RE.test(seg[0]) ? seg[0] : null;
  };
  const walk = (dir, r) => {
    // 每进一层都自己核一遍，不只信目录列表：Windows 的目录联接在列表里可能报成目录，跟进去就把别处的文件算成了待删
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) { problems.push({ path: dir, rel: r, reason: 'symlink' }); return; }
    const key = r ? keyOf(r, true) : null;
    if (key) (buckets.get(key) || buckets.set(key, { files: [], dirs: [] }).get(key)).dirs.push({ path: dir, rel: r });
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name), er = r ? `${r}${path.sep}${e.name}` : e.name;
      if (e.isSymbolicLink()) { problems.push({ path: p, rel: er, reason: 'symlink' }); continue; }
      if (e.isDirectory()) { try { walk(p, er); } catch { problems.push({ path: p, rel: er, reason: 'unreadable-dir' }); } continue; }
      if (!e.isFile()) { problems.push({ path: p, rel: er, reason: 'not-regular' }); continue; }
      try {
        const s = stat(p), ok = s.ino > 0n && s.nlink > 0n;
        const f = { path: p, rel: er, size: s.size, dev: ok ? s.dev : 0n, ino: ok ? s.ino : 0n, nlink: ok ? s.nlink : 0n };
        files.push(f);
        dedup &&= ok;
        const k = keyOf(er, false);
        if (k) (buckets.get(k) || buckets.set(k, { files: [], dirs: [] }).get(k)).files.push(f);
        if (e.name === 'master.mp4' && k && RUN_ID_RE.test(k)) masters.add(k);
      } catch { problems.push({ path: p, rel: er, reason: 'stat-failed' }); }
    }
  };
  if (!isDir(outRoot)) throw new Error(`${shown(outRoot)} 不是真实目录（不存在或是符号链接）`);
  walk(outRoot, '');
  return { files, buckets, masters, problems, dedup };
}

const inodeOf = f => `${f.dev}:${f.ino}`;
/** 这批文件按 (dev, ino) 聚合：key → { size, links, nlink }，links 是这批文件里指向该 inode 的路径数。 */
function groupInodes(files) {
  const m = new Map();
  for (const f of files) {
    const k = inodeOf(f), o = m.get(k);
    if (o) o.links++; else m.set(k, { size: f.size, links: 1n, nlink: f.nlink });
  }
  return m;
}
const inodeSum = m => sum([...m.values()]);
/** 这批文件的物理占用：同一个 inode 只计一次。 */
const uniqueBytes = (files, dedup = true) => (dedup ? inodeSum(groupInodes(files)) : sum(files));

/** 删掉这批文件后真正腾出来的 inode：key → size。同一个 inode 只算一次；还有硬链接留着（本次删掉的链接数 < nlink）的不算。 */
const freedInodes = files => new Map([...groupInodes(files)].filter(([, i]) => i.links >= i.nlink).map(([k, i]) => [k, i.size]));

/** 每个条目各自的释放量，加起来等于整个待删集合的 reclaim：哪些 inode 会腾出要对整个待删集合判，
 *  逐个条目单独判的话，运行目录与缓存共用的硬链接两边都是「还有链接留着」，都记成 0。腾出的 inode 记在排序后第一个含它的条目上。 */
function splitReclaim(entries, dedup) {
  if (!dedup) return entries.map(e => sum(e.files));
  const freed = freedInodes(entries.flatMap(e => e.files)), taken = new Set();
  return entries.map(e => {
    let n = 0n;
    for (const f of e.files) if (freed.has(inodeOf(f)) && !taken.has(inodeOf(f))) { taken.add(inodeOf(f)); n += f.size; }
    return n;
  });
}

/** out/<指针名> 指向的运行：只认普通文件里写着的 run-id。与 readLatest 读的是同一个文件，但不要求那边 run.json 还在。 */
function pointer(outRoot, name) {
  const f = path.join(outRoot, name);
  if (!isFile(f)) return null;
  try { const id = fs.readFileSync(f, 'utf8').trim(); return RUN_ID_RE.test(id) && isDir(path.join(outRoot, id)) ? id : null; } catch { return null; }
}

const isComplete = r => Boolean(r) && !r.error && (r.outcome === 'complete' || r.status === 'passed');
const isPartial = name => name.endsWith('.partial');
// 缓存条目：cache/<步骤>/<输入哈希>/，按修改时间从新到旧；frames 留 KEEP + 1 份（与 frameCacheDir 的裁剪同一口径），其余每步留 KEEP 份
function cachePlan(outRoot) {
  const root = path.join(outRoot, 'cache');
  if (!isDir(root)) return [];
  const at = p => ({ p, t: fs.lstatSync(p).mtimeMs });
  const plan = [];
  for (const step of fs.readdirSync(root).filter(n => !isPartial(n) && isDir(path.join(root, n)))) {
    const dir = path.join(root, step), keep = step === 'frames' ? KEEP + 1 : KEEP;
    const entries = fs.readdirSync(dir).filter(n => !isPartial(n) && isDir(path.join(dir, n))).map(n => at(path.join(dir, n))).sort((a, b) => b.t - a.t || (a.p < b.p ? 1 : -1));
    for (const e of entries.slice(keep)) plan.push({ kind: 'cache', id: `cache/${step}/${path.basename(e.p)}`, key: path.relative(outRoot, e.p), path: e.p });
  }
  return plan;
}

const WHY = {
  latest: 'out/latest 指向它（点名也删不了）',
  master: '含 master.mp4（要删用 --runs <run-id> 点名）',
  pointer: 'out/latest-<kind> 指向它（要删用 --runs <run-id> 点名）',
  recent: `最近 ${KEEP_RUNS} 个完整运行之一`,
  'no-run-json': '没有 run.json 或读不出，可能正在跑（确认是残留后用 --runs <run-id> 点名）',
  'not-named': '--runs 只处理点名的运行',
  unsafe: '目录里有符号链接或读不了的东西，没动',
};

/** 只读地定出删什么、留什么：{ entries, kept, problems, dedup }。entries 每项 { kind, id, path, files, dirs, bytes }，bytes 是物理字节（已做硬链接去重）。 */
export function planPrune(outRoot, { runs: named = null, stat } = {}) {
  const scan = scanOut(outRoot, stat);
  const runs = listRuns(outRoot).filter(r => isDir(r.dir));
  const latest = pointer(outRoot, 'latest');
  const pointed = new Map(fs.readdirSync(outRoot).filter(n => /^latest-[a-z]+$/.test(n)).map(n => pointer(outRoot, n)).filter(Boolean).map(id => [id, 'pointer']));
  const recent = runs.filter(r => isComplete(r.run)).slice(0, KEEP_RUNS).map(r => r.id);
  const unsafe = key => scan.problems.some(p => p.rel === key || p.rel.startsWith(key + path.sep));
  const kept = [];
  // 点名的 id 只从 listRuns 的结果里认：都是 out/ 下 lstat 过的真实目录，不会顺着路径去别处看
  if (named) {
    const missing = named.filter(id => !runs.some(r => r.id === id));
    if (missing.length) throw new FilmError(EXIT.USAGE, 'prune-run-missing', `--runs 点名的运行目录不存在：${missing.join('、')}`, `只认 ${shown(outRoot)} 下符合 run-id 格式的真实目录；beiming film prune <作品目录> 看有哪些`);
    if (named.includes(latest)) throw new FilmError(EXIT.USAGE, 'prune-latest-protected', `--runs 点到了 out/latest 指向的运行 ${latest}，不删`, 'latest 指向的运行点名也删不了；要先换一次出片让 latest 指到别的运行');
  }
  const whyOf = r => r.id === latest ? 'latest' : scan.masters.has(r.id) ? 'master' : pointed.get(r.id) || (recent.includes(r.id) ? 'recent' : r.run ? null : 'no-run-json');
  const candidates = [];
  for (const r of runs) {
    const why = whyOf(r);
    // 点名模式下被点名的运行可以删（latest 上面已整体拒绝），没点名的照默认规则留着
    const reason = unsafe(r.id) ? 'unsafe' : named ? (named.includes(r.id) ? null : why || 'not-named') : why;
    if (reason) kept.push({ kind: 'run', id: r.id, key: r.id, reason });
    else candidates.push({ kind: 'run', id: r.id, key: r.id, path: r.dir, note: `${r.run?.outcome || '?'}/${r.run?.status || '?'}` });
  }
  for (const c of named ? [] : cachePlan(outRoot)) {
    if (unsafe(c.key)) kept.push({ kind: 'cache', id: c.id, key: c.key, reason: 'unsafe' });
    else candidates.push({ ...c, note: `每步留最近 ${KEEP} 份（frames 留 ${KEEP + 1} 份）` });
  }
  // 先排序再分摊释放量：共用 inode 的字节记在哪个条目上取决于这个顺序
  const entries = candidates.map(c => ({ ...c, ...(scan.buckets.get(c.key) || { files: [], dirs: [] }) })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const bytes = splitReclaim(entries, scan.dedup);
  entries.forEach((e, i) => { e.bytes = bytes[i]; });
  return { entries, kept: kept.sort((a, b) => (a.id < b.id ? -1 : 1)), problems: scan.problems, dedup: scan.dedup };
}
// 逐个文件删、自底向上清空目录：只动扫描时见过的普通文件，中途冒出来的文件会让 rmdir 失败（目录留着，报出来）。
// run.json 留到最后：删到一半被打断时规则判定不变，下次还能接着清
function removeEntry(entry) {
  const last = f => f.rel === `${entry.key}${path.sep}run.json`;   // 只有运行目录顶层那一份
  for (const f of [...entry.files].sort((a, b) => Number(last(a)) - Number(last(b)))) {
    if (!isFile(f.path)) throw new Error(`${shown(f.path)} 不是普通文件（符号链接或已变样）`);
    fs.unlinkSync(f.path);
  }
  for (const d of [...entry.dirs].sort((a, b) => b.rel.length - a.rel.length)) fs.rmdirSync(d.path);
}

// 给人看的 GiB 数：整数不带小数点，其余一位小数
function gib(bytes) {
  const v = Number(bytes) / 1024 ** 3;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
/** 体积显示：按大小挑单位，括号里给精确字节数。 */
function sizeText(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (bytes >= 1024n ** BigInt(i + 1) && i < units.length - 1) i++;
  return `${i ? Number(bytes * 10n / 1024n ** BigInt(i)) / 10 : bytes} ${units[i]}（${bytes} 字节）`;
}

function report(plan, { apply, deleted, failed }) {
  const counted = apply ? deleted : plan.entries;
  const bytes = counted.reduce((n, e) => n + e.bytes, 0n);
  const files = counted.reduce((n, e) => n + e.files.length, 0);
  const lines = [];
  if (apply) lines.push(failed.length ? `删掉 ${deleted.length} 项，释放 ${sizeText(bytes)}，另有 ${failed.length} 项没删干净` : `删掉 ${deleted.length} 项，释放 ${sizeText(bytes)}`);
  else lines.push(plan.entries.length ? `将删 ${plan.entries.length} 项，预计释放 ${sizeText(bytes)}，共 ${files} 个文件（预演：没有删任何文件，加 --apply 才真删）` : '没有可清理的（预演：没有删任何文件）');
  for (const e of counted) lines.push(`  ${e.kind === 'run' ? '运行' : '缓存'}  ${e.id}  ${sizeText(e.bytes)}  ${e.note}`);
  for (const e of failed) lines.push(`  没删干净  ${e.id}  ${e.message}`);
  const keptRuns = plan.kept.filter(k => k.kind === 'run'), keptCache = plan.kept.filter(k => k.kind === 'cache');
  if (keptRuns.length) {
    lines.push(`保留 ${keptRuns.length} 个运行目录：`);
    for (const k of keptRuns) lines.push(`  ${k.id}  ${WHY[k.reason]}`);
  }
  if (keptCache.length) lines.push(`保留 ${keptCache.length} 个缓存目录（目录里有符号链接或读不了的东西）：${keptCache.map(k => k.id).join('、')}`);
  const loose = plan.problems.filter(p => !plan.kept.some(k => p.rel === k.key || p.rel.startsWith(k.key + path.sep)));
  if (loose.length) lines.push(`没碰的 ${loose.length} 处（符号链接、读不了或不是普通文件）：${loose.slice(0, 8).map(p => `${p.rel}（${p.reason}）`).join('、')}${loose.length > 8 ? ' …' : ''}`);
  if (!plan.dedup) lines.push(NO_DEDUP);
  return lines.join('\n');
}

export const pruneSpec = {
  positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）；清它的 out/', required: true }],
  options: {
    '--apply': { type: 'bool', help: '真的删除（默认只预演，不删任何文件、不写任何文件）' },
    // 不用 list 类型：命令约定库会把 list 的空片段丢掉，--runs "" 就成了没给 --runs，--apply 会按默认规则真删；这里空片段、空白都报错
    '--runs': { type: 'string', arg: '<run-id,…>', help: '只处理点名的运行目录（多个用逗号分隔）：可以删含 master.mp4 的运行；out/latest 指向的仍然拒绝；不给缓存做任何事' },
  },
};

export const PRUNE_DOC = {
  summary: '清一个作品 out/ 里的历史运行与多余的步骤缓存：默认只预演，加 --apply 才删',
  usage: ['beiming film prune <作品目录> [--apply] [--runs <run-id,…>]', 'node tools/film/cli.mjs prune films/my-film'],
  description: [
    '默认预演：列出将删什么、预计释放多少，一个文件都不删，也不写任何文件（不拿作品锁、不改 latest）。',
    '默认清理两类：',
    `  ① out/cache/<步骤>/<输入哈希>/：每个步骤按目录修改时间从新到旧留最近 ${KEEP} 份，frames 逐帧缓存留 ${KEEP + 1} 份；.partial 临时目录不碰；`,
    '  ② out/<run-id>/ 里不合下面保留规则的历史运行。',
    '默认保留（取并集）：',
    '  · out/latest 指向的运行——点名也删不了；',
    '  · 目录里任何位置有 master.mp4 的运行，run.json 记的是 passed、failed、blocked 还是缺着都一样；',
    `  · 最近 ${KEEP_RUNS} 个完整运行（run.json 的 outcome 是 complete，或 status 是 passed，且没有 error）。`,
    '下面三类默认也留，要删用 --runs <run-id> 逐个点名（同样要加 --apply）：没有 run.json 或读不出的运行目录（可能正在跑）、',
    '  latest-animatic / latest-stills / latest-render 指向的运行、含 master.mp4 的运行。out/latest 指向的怎么点名都不删。',
    '给了 --runs 就只处理点名的运行目录，缓存不动；点名了不存在或不合 run-id 格式的目录直接报错，什么都不删。',
    '只认符合 run-id 格式的运行目录和 out/cache/：dialogue/、stills/、merged_work/ 等其它目录、散落文件、符号链接一概不碰；',
    '  要删的目录里有符号链接、读不了的东西时整个目录留着并说明。',
    '释放量按物理占用估：缓存与运行目录共用的硬链接只算一次，还有别的硬链接留着的算 0；',
    '  文件系统读不到有效的 inode / 硬链接数时按文件大小相加，并标注「估算未做硬链接去重」。',
    '--apply 时拿作品锁，不和正在跑的 build 同时动 out/（撞上退出码 5）。',
  ],
  examples: ['beiming film prune films/my-film                     预演', 'beiming film prune films/my-film --apply           真删', 'beiming film prune films/my-film --runs 20251231-145127-12f9fbce --apply'],
};

/** build 结束时的体积提示：out/ 的物理占用（硬链接去重）超过 threshold 才给一行，否则 null。统计不出来也算 null，不影响出片。 */
export function pruneHint(outRoot, filmDir, { threshold = PRUNE_HINT_BYTES, stat } = {}) {
  try {
    const { files, dedup } = scanOut(outRoot, stat);
    const bytes = uniqueBytes(files, dedup);
    return bytes > BigInt(threshold) ? `提示：${filmDir}/out 当前约 ${gib(bytes)} GB（超过 ${gib(BigInt(threshold))} GB），可执行 beiming film prune ${filmDir} 预演清理（加 --apply 执行，默认保留 latest 与含 master.mp4 的运行）${dedup ? '' : `；${NO_DEDUP}`}` : null;
  } catch { return null; }
}

function outRootOf(dirArg) {
  const dir = path.resolve(dirArg);   // 与 lib/spec.mjs 的 loadFilm 同口径：相对当前目录，人在作品目录里写 .
  // 作品目录本身可以是链接（A / C 作品本体常放在别处）；out/ 不行：删东西只沿着一条经过核对的真实路径
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new FilmError(EXIT.USAGE, 'film-dir-missing', `作品目录不存在：${dirArg}`, '先 beiming new <a|b|c|d> <名字> 新建，或检查路径：在哪个子文件夹里敲都可以写 films/<名字>；人在作品文件夹里写 .');
  const out = path.join(dir, 'out');
  // out/ 是符号链接时不在这里清
  if (!isDir(out)) throw new FilmError(EXIT.USAGE, 'prune-no-out', `${shown(dir)}/out 不存在，或是符号链接`, '没有可清理的；先 beiming film build 出片');
  return out;
}

export function pruneCommand(opts, positionals, deps = {}) {
  const outRoot = outRootOf(positionals[0]);
  const named = opts.runs == null ? null : [...new Set(opts.runs.split(',').map(s => s.trim()))];
  const bad = named ? named.filter(id => !RUN_ID_RE.test(id)) : [];
  if (bad.length) throw new FilmError(EXIT.USAGE, 'prune-bad-run-id', `--runs 里有不是运行目录名的：${bad.join('、')}`, 'run-id 形如 20251231-145127-12f9fbce（out/ 下的目录名）；多个用逗号分隔，或多次写 --runs');
  const apply = Boolean(opts.apply);
  const warnings = [];
  const lock = apply ? acquireLock(outRoot, { command: 'prune' }, warnings) : null;
  let plan, deleted = [], failed = [];
  try {
    plan = planPrune(outRoot, { runs: named, stat: deps.stat });
    if (apply) {
      for (const e of plan.entries) {
        try { removeEntry(e); deleted.push(e); } catch (err) { failed.push({ id: e.id, message: err.message }); }
      }
    }
  } finally { lock?.release(); }
  const item = e => ({ kind: e.kind, id: e.id, path: shown(e.path), files: e.files.length, bytes: Number(e.bytes) });
  const data = {
    mode: apply ? 'apply' : 'dry-run', outRoot: shown(outRoot), keep: { runs: KEEP_RUNS, cache: KEEP, frames: KEEP + 1 },
    delete: plan.entries.map(item), reclaim: { bytes: Number(plan.entries.reduce((n, e) => n + e.bytes, 0n)), files: plan.entries.reduce((n, e) => n + e.files.length, 0), hardlinkDedup: plan.dedup, ...(plan.dedup ? {} : { hardlinkNote: NO_DEDUP }) },
    protected: plan.kept.map(k => ({ kind: k.kind, id: k.id, reason: k.reason, why: WHY[k.reason] })),
    untouched: plan.problems.map(p => ({ path: shown(p.path), reason: p.reason })),
    ...(apply ? { deleted: deleted.map(item), failed } : {}),
  };
  const error = failed.length ? new FilmError(EXIT.RUN, 'prune-incomplete', `${failed.length} 项没删干净：${failed.map(f => `${f.id}（${f.message}）`).join('；')}`, '多半是文件正被别的程序占用；关掉它再跑一遍同样的命令') : null;
  return { env: envelope({ command: 'film prune', exitCode: error ? error.exitCode : 0, error, warnings, data }), human: report(plan, { apply, deleted, failed }) };
}
