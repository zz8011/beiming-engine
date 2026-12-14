// 北冥工具 · DCC 同步（实验）：把绘制好的模型和贴图整理成 Blender / Unreal 可直接导入的同步包。
// 输入一份 GLB 和它的绘制输出目录（paint-run.json、atlas.png、provenance.json），核对三者对得上、溯源合格，
// 再在 <作品>/out/<运行>/dcc/ 写出 import_blender.py、import_unreal.py 和 sync.json。
// 缺省只写文件、不起任何外部程序；--live blender 用本机 Blender 无头导入一遍，存出 scene.blend 并读回结果。
//
//   renderBlenderScript(payload) / renderUnrealScript(payload) → 脚本文本：固定模板里唯一的 PAYLOAD 行换成载荷 JSON 的 base64
//   buildSyncPack({ root, dcc, film, runId, mode, name, targets, glb, paint }) → { doc, files }
//     glb = { file, sha256 }；paint = { dir, session, atlas: { file, sha256 }, provenance: { file, sha256 }, aigc: { contains, implicit } }
//     file / dir 是绝对路径；写出两份脚本（按 targets）再写 sync.json（live 为 null）；files = [{ file, sha256, kind }]
//   command：defineCommand 的结果（node tools/dcc/sync.mjs --help 看选项）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../../engine/production/io.js';
import { bind, spawnStream } from '../../engine/native/cli.mjs';
import { createRunDir } from '../film/lib/rundir.mjs';
import { CliError, defineCommand, isMain, repoRel, runCli, sha256 } from '../../core/foundation/cli.mjs';
import { tryReadFilmDocument } from '../../core/foundation/film-json.mjs';
import { checkProvenance } from '../paint/lib/provenance.mjs';
import { RUN_FILE, stableJson } from '../paint/lib/session.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'templates');
const PLACEHOLDER = 'PAYLOAD = "__BEIMING_PAYLOAD__"';
const SCHEMA = 'beiming-dcc-sync/v1';
const NAME_RE = /^[A-Za-z0-9_]{1,48}$/;
const TARGETS = { blender: ['blender'], unreal: ['unreal'], both: ['blender', 'unreal'] };
const SCRIPT = { blender: 'import_blender.py', unreal: 'import_unreal.py' };
const RESULT = 'BEIMING_DCC_RESULT ', ERROR = 'BEIMING_DCC_ERROR ';
// 只把这几项环境变量交给 Blender：够它找系统库、临时目录和语言，又不把调用方的其余环境（凭据、插件路径）带进去。
const ENV_KEEP = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP', 'LANG'];
// 缺省 5 分钟：小模型无头导入加存盘通常几十秒，留足冷启动余量；上限 1 小时。
const TIMEOUT_DEFAULT = 300000, TIMEOUT_MIN = 10000, TIMEOUT_MAX = 3600000;

const posixRel = (from, to) => path.relative(from, to).split(path.sep).join('/');
const usage = (code, message, hint = null) => new CliError('usage.' + code, message, { hint });
const contract = (code, message, hint = null) => new CliError('contract.' + code, message, { hint });

function render(template, payload) {
  const text = fs.readFileSync(path.join(TEMPLATES, template), 'utf8');
  const parts = text.split(PLACEHOLDER);
  if (parts.length !== 2) throw new Error(`模板 ${template} 里的载荷占位行必须恰好一处`);
  const b64 = Buffer.from(stableJson(payload), 'utf8').toString('base64');
  return parts[0] + `PAYLOAD = "${b64}"` + parts[1];
}

export const renderBlenderScript = payload => render('import_blender.py.txt', payload);
export const renderUnrealScript = payload => render('import_unreal.py.txt', payload);

export function buildSyncPack({ root, dcc, film, runId, mode, name, targets, glb, paint }) {
  fs.mkdirSync(dcc, { recursive: true });
  const aigc = { contains: paint.aigc.contains, implicit: paint.aigc.implicit };
  const common = { name, glb: posixRel(dcc, glb.file), atlas: posixRel(dcc, paint.atlas.file), aigc, session: paint.session };
  const files = [];
  const out = {};
  for (const target of targets) {
    const payload = target === 'blender'
      ? { ...common, collection: 'Beiming_' + name }
      : { ...common, destination: '/Game/Beiming/' + name };
    const text = target === 'blender' ? renderBlenderScript(payload) : renderUnrealScript(payload);
    const file = path.join(dcc, SCRIPT[target]);
    fs.writeFileSync(file, text);
    const digest = sha256(Buffer.from(text, 'utf8'));
    files.push({ file, sha256: digest, kind: 'script' });
    out[target] = target === 'blender'
      ? { script: SCRIPT[target], sha256: digest, collection: payload.collection }
      : { script: SCRIPT[target], sha256: digest, destination: payload.destination };
  }
  const doc = {
    schema: SCHEMA, film, runId, mode,
    source: {
      glb: { path: repoRel(root, glb.file), sha256: glb.sha256 },
      paint: {
        dir: repoRel(root, paint.dir), session: paint.session,
        atlas: { path: repoRel(root, paint.atlas.file), sha256: paint.atlas.sha256 },
        provenance: { path: repoRel(root, paint.provenance.file), sha256: paint.provenance.sha256 },
        aigc,
      },
    },
    targets: out,
    live: null,
  };
  const manifest = writeJsonAtomic(path.join(dcc, 'sync.json'), doc);
  files.unshift({ file: manifest.path, sha256: manifest.sha256, kind: 'manifest' });
  return { doc, files };
}

// 路径按字面判断（不解析链接）：作品目录可能是指到仓库外的链接，记录里的路径照样要相对仓库根。
function insideRepo(p) {
  const r = path.relative(ROOT, path.resolve(p));
  return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
}

function readFilm(dir) {
  const read = tryReadFilmDocument(path.join(dir, 'film.json'));
  if (!read) throw usage('dcc-film', `不是作品目录（没有可读的 film.json）：${repoRel(ROOT, dir)}`, '给 films/<名字>');
  const doc = read.value;
  return typeof doc?.id === 'string' && doc.id ? doc.id : path.basename(dir);
}

// 核对绘制输出：完整做完、产物逐项在且摘要相符；返回会话号与 atlas / provenance 两项。
function readPaint(dir) {
  let run;
  try { run = JSON.parse(fs.readFileSync(path.join(dir, RUN_FILE), 'utf8')); } catch {
    throw contract('dcc-paint-run', `绘制输出目录里读不出 ${RUN_FILE}`, '给 node tools/paint/cli.mjs 的输出目录');
  }
  if (run?.partial !== false || !Array.isArray(run.outputs) || run.outputs.length === 0) {
    throw contract('dcc-paint-partial', '绘制还没完整做完', '用同一条绘制命令重跑到完成');
  }
  const found = {};
  for (const o of run.outputs) {
    const rel = o?.path;
    const ok = typeof rel === 'string' && rel && !path.isAbsolute(rel) && !path.win32.isAbsolute(rel) &&
      !rel.split(/[\\/]/).includes('..');
    let bytes = null;
    if (ok) { try { bytes = fs.readFileSync(path.join(dir, rel)); } catch { /* 下面报 */ } }
    if (!bytes || sha256(bytes) !== o.sha256) {
      throw contract('dcc-paint-output', `绘制产物 ${ok ? rel : String(rel)} 缺失或摘要与记录不符`, '用绘制命令重跑，不要手改产物');
    }
    found[path.posix.basename(rel.split('\\').join('/'))] = { file: path.join(dir, rel), sha256: o.sha256, bytes };
  }
  for (const want of ['atlas.png', 'provenance.json']) {
    if (!found[want]) throw contract('dcc-paint-output', `绘制产物里没有 ${want}`, '用绘制命令重跑到完成');
  }
  return { run, atlas: found['atlas.png'], provenance: found['provenance.json'] };
}

function liveTimeout(opt, env) {
  const fromEnv = env.BEIMING_DCC_TIMEOUT_MS !== undefined && env.BEIMING_DCC_TIMEOUT_MS !== '';
  const source = opt !== null && opt !== undefined ? '--timeout-ms' : fromEnv ? 'BEIMING_DCC_TIMEOUT_MS' : null;
  const raw = source === '--timeout-ms' ? opt : source ? env.BEIMING_DCC_TIMEOUT_MS : TIMEOUT_DEFAULT;
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw).trim()) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < TIMEOUT_MIN || n > TIMEOUT_MAX) {
    throw usage('dcc-range', `${source} 要是 ${TIMEOUT_MIN}–${TIMEOUT_MAX} 的整数（收到 ${raw}）`);
  }
  return n;
}

function blenderBin(env) {
  const hint = '要先设 BEIMING_DCC_BLENDER_BIN 为 Blender 程序的完整路径';
  const bin = env.BEIMING_DCC_BLENDER_BIN;
  if (!bin) throw new CliError('env.dcc-blender-bin', hint, { hint: 'macOS 上是 Blender.app/Contents/MacOS/Blender' });
  let ok = false;
  if (path.isAbsolute(bin)) { try { ok = fs.statSync(bin).isFile(); } catch { /* 下面报 */ } }
  if (!ok) throw new CliError('env.dcc-blender-bin', `BEIMING_DCC_BLENDER_BIN 不是存在的程序文件的绝对路径：${bin}`, { hint });
  if (!path.basename(bin).replace(/\.exe$/i, '').toLowerCase().startsWith('blender')) {
    throw usage('dcc-blender-bin', '只认 Blender 程序本身', '把 BEIMING_DCC_BLENDER_BIN 指到 Blender 的可执行文件');
  }
  return bin;
}

async function runBlender(ctx, { bin, dcc, logs, timeoutMs }) {
  const env = {};
  for (const key of ENV_KEEP) if (ctx.env[key] !== undefined) env[key] = ctx.env[key];
  const script = path.join(dcc, SCRIPT.blender), blend = path.join(dcc, 'scene.blend');
  bind(ctx);   // 收到中断时整组结束 Blender
  // 超时由 spawnStream 管整个进程（含它起的子进程）；--factory-startup 不读用户设置与插件，--disable-autoexec 不跑 .blend 自带脚本。
  const r = await spawnStream(bin, ['-b', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python', script, '--', blend], {
    cwd: dcc, env, timeoutMs, quiet: true, logFile: path.join(logs, 'blender.log'), label: 'Blender',
  });
  const stdout = r.stdout.split(/\r?\n/);
  if (r.code !== 0) {
    const line = stdout.find(l => l.startsWith(ERROR));
    const detail = line ? line.slice(ERROR.length).trim() : r.stderr.split(/\r?\n/).filter(Boolean).slice(-5).join(' / ');
    throw new CliError('failure.dcc-blender', `Blender 导入失败（退出码 ${r.code ?? r.signal}）：${detail}`, { hint: '完整输出在运行目录的 logs/blender.log' });
  }
  const results = stdout.filter(l => l.startsWith(RESULT));
  let result = null;
  if (results.length === 1) { try { result = JSON.parse(results[0].slice(RESULT.length)); } catch { /* 下面报 */ } }
  let size = 0;
  try { size = fs.statSync(blend).size; } catch { /* 下面报 */ }
  if (result?.saved !== true || size === 0) {
    throw new CliError('failure.dcc-blender-result', 'Blender 跑完了，但没有交回一行合格的导入结果或没存出 scene.blend', { hint: '完整输出在运行目录的 logs/blender.log' });
  }
  return { program: path.basename(bin), exitCode: r.code, blend, result };
}

async function run(ctx) {
  const { opts, env } = ctx;
  // ── 1. 用法（不碰文件）
  const target = opts.target ?? 'both';
  const targets = Object.hasOwn(TARGETS, target) ? TARGETS[target] : null;
  if (!targets) throw usage('dcc-target', `--target 只能是 blender、unreal 或 both（收到 ${opts.target}）`);
  const live = opts.live ?? null;
  if (live !== null && live !== 'blender') throw usage('dcc-live-unsupported', '只支持 --live blender', null);
  if (live && !targets.includes('blender')) throw usage('dcc-live-target', '--live blender 要和 --target blender 或 both 一起用', null);
  if (opts.name !== null && opts.name !== undefined && !NAME_RE.test(opts.name)) {
    throw usage('dcc-name', `--name 只许 1–48 个英文字母、数字或下划线（收到 ${opts.name}）`, null);
  }

  // ── 2. 输入核对（全部在写任何文件之前）
  const filmDir = path.resolve(ctx.args.film);
  if (!opts.paint || !opts.glb) throw usage('dcc-input', '要给 --paint <绘制输出目录> 和 --glb <模型.glb>', null);
  const paintDir = path.resolve(opts.paint), glbFile = path.resolve(opts.glb);
  for (const p of [filmDir, paintDir, glbFile]) {
    if (!insideRepo(p)) throw usage('dcc-outside', '输入文件要在仓库里', '把作品、模型和绘制输出放在仓库目录下');
  }
  const film = readFilm(filmDir);
  const name = opts.name ?? film.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 48);
  let glbBytes;
  try { glbBytes = fs.readFileSync(glbFile); } catch {
    throw usage('dcc-glb', `模型文件不存在或读不了：${repoRel(ROOT, glbFile)}`, '给一个 glTF 二进制（.glb）文件');
  }
  const { run: paintRun, atlas, provenance } = readPaint(paintDir);
  const glbSha = sha256(glbBytes);
  if (glbSha !== paintRun.inputs?.mesh) throw contract('dcc-mesh-mismatch', '这份贴图不是给这个模型画的', '换成绘制时用的那份 GLB，或重新绘制');
  let prov;
  try { prov = JSON.parse(provenance.bytes.toString('utf8')); } catch { prov = null; }
  const [problem] = checkProvenance(prov);
  if (problem !== undefined) throw contract('dcc-provenance', problem, '用绘制命令重新生成溯源记录');
  if (prov.session !== paintRun.id) throw contract('dcc-provenance', '溯源记录的会话号和绘制记录对不上', '用绘制命令重新生成溯源记录');
  const bin = live ? blenderBin(env) : null;
  const timeoutMs = live ? liveTimeout(opts['timeout-ms'], env) : null;

  // ── 3. 写同步包。运行目录名要带真实时间，命令在这里读一次时钟；库函数一律由调用方传入，不读时钟。
  const now = new Date();
  const runDir = createRunDir(path.join(filmDir, 'out'), now);
  const dcc = path.join(runDir.dir, 'dcc');
  const pack = buildSyncPack({
    root: ROOT, dcc, film, runId: runDir.id, mode: 'files', name, targets,
    glb: { file: glbFile, sha256: glbSha },
    paint: {
      dir: paintDir, session: paintRun.id,
      atlas: { file: atlas.file, sha256: atlas.sha256 }, provenance: { file: provenance.file, sha256: provenance.sha256 },
      aigc: { contains: prov.aigc.contains, implicit: prov.implicit },
    },
  });
  const files = pack.files;
  let liveDoc = null, mode = pack.doc.mode;

  // ── 4. 可选：本机 Blender 无头导入。导入成功才把清单改写成 live-blender；失败时清单仍是只写文件的那份，半成品 scene.blend 删掉。
  if (live) {
    let r;
    try {
      r = await runBlender(ctx, { bin, dcc, logs: runDir.logs, timeoutMs });
    } catch (e) {
      fs.rmSync(path.join(dcc, 'scene.blend'), { force: true });
      throw e;
    }
    const blendSha = sha256(fs.readFileSync(r.blend));
    liveDoc = { target: 'blender', program: r.program, exitCode: r.exitCode, blend: { path: repoRel(ROOT, r.blend), sha256: blendSha }, result: r.result };
    mode = 'live-blender';
    const manifest = writeJsonAtomic(path.join(dcc, 'sync.json'), { ...pack.doc, mode, live: liveDoc });
    files[0] = { file: manifest.path, sha256: manifest.sha256, kind: 'manifest' };
    files.push({ file: r.blend, sha256: blendSha, kind: 'scene' });
  }

  const outputs = files.map(f => ({ path: repoRel(ROOT, f.file), sha256: f.sha256, kind: f.kind }));
  const dir = repoRel(ROOT, dcc);
  const lines = [`同步包写在 ${dir}/。`];
  if (targets.includes('blender')) lines.push(`Blender：blender -b --factory-startup --python ${dir}/import_blender.py -- <要存的 .blend>；或在文本编辑器里打开它运行（先把 .blend 存到同步包目录）。`);
  if (targets.includes('unreal')) lines.push(`Unreal：在编辑器输出日志的 Python 控制台里输入 py "<${dir}/import_unreal.py 的完整路径>"。`);
  if (liveDoc) lines.push(`已用本机 Blender 导入一遍，存出 ${liveDoc.blend.path}。`);
  ctx.out(lines.join('\n'));
  return {
    data: { runId: runDir.id, dir, mode, targets, files: outputs.map(({ path: p, sha256: s }) => ({ path: p, sha256: s })), aigc: { contains: prov.aigc.contains }, live: liveDoc },
    outputs,
  };
}

export const command = defineCommand({
  name: 'dcc-sync',
  summary: '把绘制好的模型和贴图整理成 Blender / Unreal 可直接导入的同步包（实验）',
  usage: [
    'node tools/dcc/sync.mjs <作品目录> --paint <绘制输出目录> --glb <模型.glb> [--target blender|unreal|both] [--name <名字>]',
    'BEIMING_DCC_BLENDER_BIN=<Blender 程序> node tools/dcc/sync.mjs <作品目录> --paint <目录> --glb <模型.glb> --live blender',
  ],
  description: [
    '核对模型、贴图和溯源记录对得上，在 <作品>/out/<运行>/dcc/ 写出 sync.json、import_blender.py、import_unreal.py。',
    '缺省只写文件，不起任何外部程序；--live blender 用本机 Blender 无头导入一遍并存出 scene.blend。',
  ],
  positionals: [{ name: 'film', label: '<作品目录>', describe: '有 film.json 的作品目录（同步包写进它的 out/）' }],
  options: {
    paint: { type: 'string', arg: '<目录>', describe: '绘制输出目录（node tools/paint/cli.mjs 的产物，要在仓库里）' },
    glb: { type: 'string', arg: '<文件>', describe: '绘制时用的那份模型（要在仓库里）' },
    target: { type: 'string', arg: '<软件>', describe: 'blender | unreal | both（默认 both）' },
    name: { type: 'string', arg: '<名字>', describe: '目标软件里的名字，1–48 个英文字母、数字或下划线（默认取作品 id）' },
    live: { type: 'string', arg: 'blender', describe: '用本机 Blender 无头导入一遍（要设 BEIMING_DCC_BLENDER_BIN）' },
    'timeout-ms': { type: 'integer', arg: '<毫秒>', describe: `只对 --live：整个 Blender 进程的时限 ${TIMEOUT_MIN}–${TIMEOUT_MAX}（默认 ${TIMEOUT_DEFAULT}；BEIMING_DCC_TIMEOUT_MS）` },
  },
  exitCodes: {
    0: '成功', 1: 'Blender 跑失败或结果不对', 2: '用法错误', 3: '缺 Blender 或起不来',
    4: '输入核对不通过（模型和贴图对不上、绘制没做完、溯源不合格）', 124: 'Blender 超时', 130: '收到 SIGINT', 143: '收到 SIGTERM',
  },
  run,
});

if (isMain(import.meta.url)) runCli(command);
