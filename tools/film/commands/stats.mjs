// 北冥仓库 · film stats：片型表。只读，把一个目录下全部作品的终渲摘要（<作品>/review/runs/）与审片记录（<作品>/review/）汇成一张表：
//   片型 = 路线（film.json 必填的 route）+ 作品站的分类（site/data/works-meta.json 的 family；--meta 换别的分类表）。不新造分类：
//   分类表里没有的作品归「未分类」并点名。
//   每条路线一行小计，路线下每个分类（一种片型）各一行：作品几部、终渲几版、机器 QA 通过几版、用户认可几部、打回几条、打回集中在哪几层；另列「机器 QA 通过却被用户打回」的版本——
//   机器检查漏掉、人看出来的问题，是下一轮该补进检查的地方。
// 只读随作品提交的东西，不读运行目录 out/：换一份检出、对仓库外放作品的目录都能跑。这条规则之前的旧终渲没有摘要，不计入版数。
// 审片记录算不算数与闸门同一口径（lib/gates.mjs 的 resolveFilm）；目录与 --meta 的相对路径按使用者敲命令时所在的目录算（BEIMING_CWD）。
import fs from 'node:fs';
import path from 'node:path';
import { usage } from '../lib/exit.mjs';
import { ROOT, rel } from '../lib/repo.mjs';
import { ROUTE_INFO, normalizeRoute } from '../lib/spec.mjs';
import { FINALS_DIR, readFinalSummaries } from '../lib/finals.mjs';
import { productionLib, resolveFilm } from '../lib/gates.mjs';
import { ISSUE_LAYERS, readReviews, gateVerdict, finalReviewsFor, recordTime } from '../../../engine/production/review.js';
import { envelope } from '../lib/output.mjs';
import { readFilmDocument } from '../../../core/foundation/film-json.mjs';

const DEFAULT_META = 'site/data/works-meta.json';

export const statsSpec = {
  positionals: [{ name: '目录', label: '[目录]', describe: '放作品的目录：每个带 film.json 的子目录算一部作品（默认仓库的 films/）', required: false }],
  options: {
    '--meta': { type: 'string', arg: '<文件.json>', help: `作品分类表（默认 ${DEFAULT_META}）：{ families: [{ key, title }], works: { <作品 id>: { family } } }` },
  },
};

export const STATS_DOC = {
  summary: '片型表：按路线与作品分类，汇总一个目录下全部作品的终渲、机器 QA 与审片记录（只读）',
  usage: ['beiming film stats [目录] [--meta <分类表.json>] [--json]'],
  description: [
    '片型 = 路线（film.json 的 route）+ 作品站的分类（分类表的 family）；分类表里没有的作品归「未分类」并点名。',
    '每条路线一行小计，路线下每个分类（一种片型）各一行，都给：作品几部、终渲几版、机器 QA 通过几版、用户认可几部（final 闸的现行结论是认可）、打回几条（各道闸的用户否定）、',
    '打回集中在哪几层（打回记录的问题条目 issues[].layer；没带问题条目的算「没有定位到层」）。',
    '另列「机器 QA 通过却被用户打回」的版本：终渲摘要里 QA 通过，又有一条看过这版成片的 final 否定记录。',
    '数据只取随作品提交的两样：终渲摘要 <作品>/review/runs/<run-id>.json 与审片记录 <作品>/review/<闸>-<日期>.json；不读 out/。',
    '审片记录算不算数与闸门同一口径（不合格的、属于别的作品的不计入，另报条数）。目录与 --meta 的相对路径按敲命令时所在的目录算。',
    '终渲摘要从这条规则生效起才有：之前的旧终渲不计入版数。',
  ],
  examples: ['beiming film stats', 'beiming film stats ../our-films --meta ../our-films/families.json --json'],
  exitCodes: { 0: '成功', 2: '用法错误（目录或分类表不存在）' },
};

// 分类表：{ families: [{ key, title }], works: { <作品 id>: { family } } }。默认那份不在（单独安装的包）时当作空表；--meta 指定的读不了是用法错误
function readMeta(file, base) {
  const f = file ? path.resolve(base, file) : path.join(ROOT, DEFAULT_META);
  if (!file && !fs.existsSync(f)) return { file: null, families: [], works: {} };
  let v;
  try { v = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { throw usage(`分类表读不了：${file || DEFAULT_META}（${e.code === 'ENOENT' ? '文件不存在' : e.message}）`, '给一个 JSON 文件：{ "families": [{ "key", "title" }], "works": { "<作品 id>": { "family": "<key>" } } }'); }
  return { file: f, families: Array.isArray(v?.families) ? v.families.filter(x => x && typeof x.key === 'string') : [], works: v?.works && typeof v.works === 'object' ? v.works : {} };
}

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const count = (map, k, n = 1) => { map[k] = (map[k] || 0) + n; };
const byCount = map => Object.fromEntries(Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));

// 一部作品的数字：只读 film.json、review/runs/ 与 review/
async function filmRow(dir, name, meta, warnings, L) {
  let raw = null;
  try { raw = readFilmDocument(path.join(dir, 'film.json'), { stripBom: true }).value; } catch (e) { warnings.push({ code: 'film-json-unreadable', message: `${name}/film.json 读不懂（${e.message}）：按路线未知计` }); }
  const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id : name;
  const family = meta.works[id]?.family ?? meta.works[name]?.family ?? null;
  if (family && !meta.families.some(f => f.key === family)) warnings.push({ code: 'family-unknown', message: `分类表里给 ${id} 写的分类「${family}」没有在 families 里登记：按未分类计` });
  // 读不懂的、属于别的作品的摘要不计入版数，点名说出来（审片记录同样只认属于这部作品的）
  const own = readFinalSummaries(dir).filter(x => (x.summary.film ?? id) === id);
  const summaries = own.map(x => x.summary);
  const runs = path.join(dir, FINALS_DIR);
  const skipped = isDir(runs) ? fs.readdirSync(runs).filter(n => !n.startsWith('.') && n.endsWith('.json') && !own.some(x => x.name === n)) : [];
  if (skipped.length) warnings.push({ code: 'final-summary-skipped', message: `${name}/${FINALS_DIR}/ 有 ${skipped.length} 份终渲摘要读不懂或不属于这部作品，没有计入：${skipped.join('、')}` });
  // 审片记录算不算数与闸门同一口径（lib/gates.mjs 的 resolveFilm）：记录得合格、属于这部作品
  const film = await resolveFilm(L, { dir, id, raw: raw || {} });
  const { records } = readReviews(dir, { film });
  const valid = records.filter(r => r.valid);
  // 看片代理的答卷、助手记的着落也是审片记录：单独数，别把「审片记录几条」撑大
  const watches = valid.filter(r => r.record.watch).length, settles = valid.filter(r => r.record.settles && !r.record.watch).length;
  const rejects = valid.filter(r => r.record.decision === 'reject');
  const layers = {};
  for (const r of rejects) for (const x of r.record.issues || []) if (x?.layer) count(layers, x.layer);
  const passedButRejected = [];
  for (const s of summaries.filter(x => x.qa?.status === 'passed')) {
    for (const r of finalReviewsFor(records, new Set(s.files.map(f => f.sha256))).filter(x => x.record.decision === 'reject')) {
      passedButRejected.push({ film: id, runId: s.runId, profile: s.profile ?? null, record: `review/${r.name}`, at: recordTime(r.record) ?? null, quote: r.record.quote ?? null, mustChange: r.record.mustChange ?? null, layers: [...new Set((r.record.issues || []).map(x => x?.layer).filter(Boolean))] });
    }
  }
  return {
    id, dir: name, title: typeof raw?.title === 'string' ? raw.title : null, route: normalizeRoute(raw?.route)?.id ?? null,
    family: meta.families.some(f => f.key === family) ? family : null,
    finals: summaries.length, finalsQaPassed: summaries.filter(x => x.qa?.status === 'passed').length,
    reviews: valid.length - watches - settles, watches, settles, invalidReviews: records.length - valid.length,
    approved: gateVerdict(records, 'final', film).status === 'approved',
    rejects: rejects.length, unlocatedRejects: rejects.filter(r => !(r.record.issues || []).some(x => x?.layer)).length,
    rejectLayers: layers, passedButRejected,
  };
}

const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);

export async function statsCommand(opts, positionals) {
  // 相对路径按使用者敲命令时所在的目录算：beiming 入口在仓库根起这个进程，敲命令的目录留在 BEIMING_CWD（仓库外放作品的目录常这样用）
  const base = process.env.BEIMING_CWD || process.cwd();
  const root = positionals[0] ? path.resolve(base, positionals[0]) : path.join(ROOT, 'films');
  if (!isDir(root)) throw usage(`目录不存在：${positionals[0] || 'films/'}`, '给放作品的目录：每个带 film.json 的子目录算一部作品');
  const meta = readMeta(opts.meta, base);
  const warnings = [];
  const L = await productionLib();
  const rows = [];
  for (const n of fs.readdirSync(root).filter(n => !n.startsWith('.')).sort()) {
    if (isDir(path.join(root, n)) && fs.existsSync(path.join(root, n, 'film.json'))) rows.push(await filmRow(path.join(root, n), n, meta, warnings, L));
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));

  const familyTitle = key => meta.families.find(f => f.key === key)?.title ?? '未分类';
  // 一组作品的数字：路线一行（小计）与路线下每个分类一行（片型 = 路线 + 分类）用同一份算法
  const tally = mine => {
    const layers = {};
    for (const r of mine) for (const [k, n] of Object.entries(r.rejectLayers)) count(layers, k, n);
    return { finals: sum(mine, 'finals'), finalsQaPassed: sum(mine, 'finalsQaPassed'), approvedFilms: mine.filter(r => r.approved).length, rejects: sum(mine, 'rejects'), unlocatedRejects: sum(mine, 'unlocatedRejects'), rejectLayers: byCount(layers) };
  };
  const types = [...new Set(rows.map(r => r.route))].sort((a, b) => (a === null) - (b === null) || String(a).localeCompare(String(b))).map(route => {
    const mine = rows.filter(r => r.route === route);
    const families = [...new Set(meta.families.map(f => f.key)), null].map(key => [key, mine.filter(r => r.family === key)]).filter(([, group]) => group.length)
      .map(([key, group]) => ({ key, title: familyTitle(key), films: group.map(r => r.id), ...tally(group) }));
    return { route, brand: route ? ROUTE_INFO[route].brand : '路线未知', films: mine.length, ...tally(mine), families };
  });
  const totals = {
    films: rows.length, finals: sum(rows, 'finals'), finalsQaPassed: sum(rows, 'finalsQaPassed'),
    filmsWithReviews: rows.filter(r => r.reviews > 0).length, reviews: sum(rows, 'reviews'), watches: sum(rows, 'watches'), settles: sum(rows, 'settles'), invalidReviews: sum(rows, 'invalidReviews'),
    approvedFilms: rows.filter(r => r.approved).length, rejects: sum(rows, 'rejects'), unlocatedRejects: sum(rows, 'unlocatedRejects'),
  };
  const passedButRejected = rows.flatMap(r => r.passedButRejected);
  const unclassified = rows.filter(r => !r.family).map(r => r.id);
  const films = rows.map(({ passedButRejected: _p, ...r }) => r);

  const layerText = (layers, unlocated) => {
    const parts = Object.entries(layers).map(([k, n]) => `${ISSUE_LAYERS[k] || k}（${k}）${n}`);
    return `${parts.length ? parts.join('、') : '—'}${unlocated ? `；另有 ${unlocated} 条没有定位到层` : ''}`;
  };
  const shownRoot = rel(root).startsWith('..') ? root : `${rel(root) || '.'}/`;
  const lines = [
    `片型表：${shownRoot}`,
    `${totals.films} 部作品 · 终渲 ${totals.finals} 版，其中机器 QA 通过 ${totals.finalsQaPassed} 版 · 用户认可 ${totals.approvedFilms} 部`,
    `有审片记录的作品 ${totals.filmsWithReviews} 部 · 审片记录 ${totals.reviews} 条 · 打回 ${totals.rejects} 条${totals.watches ? ` · 看片 ${totals.watches} 次` : ''}${totals.settles ? ` · 记着落 ${totals.settles} 次` : ''}${totals.invalidReviews ? ` · 另有 ${totals.invalidReviews} 条不合格的记录没有计入` : ''}`,
  ];
  for (const t of types) {
    lines.push('', `${t.brand}${t.route ? `（${t.route}）` : ''}：作品 ${t.films} 部 · 终渲 ${t.finals} 版 · 机器 QA 通过 ${t.finalsQaPassed} 版 · 用户认可 ${t.approvedFilms} 部 · 打回 ${t.rejects} 条`);
    if (t.rejects) lines.push(`  打回集中在：${layerText(t.rejectLayers, t.unlocatedRejects)}`);
    for (const f of t.families) {
      lines.push(`  ${f.title}：作品 ${f.films.length} 部（${f.films.join('、')}）· 终渲 ${f.finals} 版 · 机器 QA 通过 ${f.finalsQaPassed} 版 · 用户认可 ${f.approvedFilms} 部 · 打回 ${f.rejects} 条`);
      if (f.rejects) lines.push(`    打回集中在：${layerText(f.rejectLayers, f.unlocatedRejects)}`);
    }
  }
  if (passedButRejected.length) {
    lines.push('', `机器 QA 通过却被用户打回（${new Set(passedButRejected.map(x => `${x.film} ${x.runId}`)).size} 版，${new Set(passedButRejected.map(x => `${x.film} ${x.record}`)).size} 条打回）：`);
    for (const x of passedButRejected) lines.push(`  ${x.film}  ${x.runId}  「${x.quote}」${x.layers.length ? `  层：${x.layers.map(k => ISSUE_LAYERS[k] || k).join('、')}` : '  没有定位到层'}${x.mustChange ? `  下次必须改：${x.mustChange}` : ''}  ${x.record}`);
  }
  if (unclassified.length) lines.push('', `没有分类的作品 ${unclassified.length} 部（分类表${meta.file ? ` ${rel(meta.file).startsWith('..') ? meta.file : rel(meta.file)} ` : ''}没有给它们定下登记过的分类，只能分到路线这一层）：${unclassified.join('、')}`);
  if (warnings.length) lines.push('', ...warnings.map(w => `[警告] ${w.message}`));
  return {
    env: envelope({ command: 'film stats', outputs: [], warnings, data: { root: shownRoot, meta: meta.file ? (rel(meta.file).startsWith('..') ? meta.file : rel(meta.file)) : null, totals, types, passedButRejected, unclassified, films } }),
    human: lines.join('\n'),
  };
}
