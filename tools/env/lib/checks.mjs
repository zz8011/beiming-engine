// 北冥仓库 · 环境检查项（doctor 与 preflight 共用）。每项返回统一结构：
//   {id, title, status: pass|warn|fail|info|skip, ok, required, found, expected, fix, detail}
//   ok = status 不是 fail；required 的项 fail 时 doctor 退出 3。fix 是可以直接复制执行的命令或一句明确的动作。
//
// 接口：loadSpec(root)、check 函数若干（见下方 export）、pf(map)（按平台取修复命令）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isInstalledPackage, isPackaged, resolvePackageJson } from './pkg.mjs';
import { run, which } from './proc.mjs';
import { resolveBeimingHome } from '../../../core/foundation/config.mjs';
import { resolvePython, pythonEnv, venvPython } from '../../../core/foundation/python.mjs';
import { parseLock, pinsFor } from './lockfile.mjs';
import { probeFfmpeg, missingComponents, ffmpegBins } from './ffmpeg.mjs';
import { headlessShell, resolveAngle, probeGpu, classifyRenderer, nvidiaSmi } from './browser.mjs';
import { findSh, shFix } from './sh.mjs';
import { probeLoopbackEndpoint } from './loopback.mjs';
import { buildHint } from '../../../engine/native/runtime.mjs';

export const loadSpec = root => JSON.parse(fs.readFileSync(path.join(root, 'tools/env/spec.json'), 'utf8'));
export const pf = (map, platform = process.platform) => (map ? map[platform] || map.linux || null : null);

export function mk(id, title, { status, required = true, found = null, expected = null, fix = null, detail = null, data } = {}) {
  return { id, title, status, ok: status !== 'fail', required, found, expected, fix, detail, ...(data === undefined ? {} : { data }) };
}

const cmpSemver = (a, b) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1; }
  return 0;
};
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));
export const fileSha256 = p => new Promise((resolve, reject) => {
  const h = createHash('sha256');
  fs.createReadStream(p).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

// ── Node 与 npm 依赖 ──
export function checkNode(spec) {
  const v = process.versions.node;
  const ok = cmpSemver(v, spec.node.min) >= 0;
  const major = v.split('.')[0];
  return mk('node.version', 'Node.js 版本', {
    status: ok ? 'pass' : 'fail', found: v, expected: `>= ${spec.node.min}（推荐 ${spec.node.recommended}，见 .nvmrc）`,
    fix: ok ? null : pf(spec.node.fix),
    detail: ok && major !== spec.node.recommended ? `已验证的是 Node ${spec.node.recommended}；${major} 能用，出问题先换回 ${spec.node.recommended}` : null,
  });
}

export function checkNpm(root) {
  if (isInstalledPackage(root)) {
    return mk('npm.lock', 'npm 依赖与锁文件', {
      status: 'skip',
      required: false,
      found: '装包状态下不检查：npm 包不含 package-lock.json',
    });
  }
  const pkg = readJson(path.join(root, 'package.json'));
  if (isPackaged(root)) {   // 做片目录：依赖随安装包走，node_modules 链接过去；只核对连得上
    const names = Object.keys(pkg.dependencies || {});
    const lost = names.filter(n => !fs.existsSync(path.join(root, 'node_modules', n, 'package.json')));
    return mk('npm.lock', '引擎依赖', { status: lost.length ? 'fail' : 'pass', found: lost.length ? `连不上安装包里的 ${lost.join('、')}` : `${names.length} 个依赖连得上`,
      expected: 'node_modules 指向安装包的依赖目录', fix: lost.length ? 'beiming setup' : null });
  }
  const lockPath = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lockPath)) return mk('npm.lock', 'npm 依赖与锁文件', { status: 'fail', found: '没有 package-lock.json', fix: '从仓库恢复 package-lock.json（git checkout -- package-lock.json）' });
  const lock = readJson(lockPath);
  const rootDeps = lock.packages?.['']?.dependencies || {};
  const declared = pkg.dependencies || {};
  const drift = Object.keys({ ...rootDeps, ...declared }).filter(k => rootDeps[k] !== declared[k]);
  if (drift.length) {
    return mk('npm.lock', 'npm 依赖与锁文件', { status: 'fail', found: `package.json 与 package-lock.json 不一致：${drift.join('、')}`, expected: '两者声明相同的依赖与版本',
      fix: '维护者在改依赖的提交里运行 npm install 更新 package-lock.json；使用者先 git pull 拿到一致的两份文件' });
  }
  const nm = path.join(root, 'node_modules');
  if (!fs.existsSync(nm)) return mk('npm.lock', 'npm 依赖与锁文件', { status: 'fail', found: '没有 node_modules', expected: `${Object.keys(rootDeps).length} 个依赖按 package-lock.json 安装`, fix: 'npm ci' });
  const bad = [];
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!key.startsWith('node_modules/') || meta.dev || meta.optional) continue;
    // 仓库内的本地包（file: 依赖）锁文件只记链接、不记版本：只核对链接在不在
    if (meta.link) { if (!fs.existsSync(path.join(root, key))) bad.push(`${key.slice(13)} 缺失（应链接到 ${meta.resolved}）`); continue; }
    const pj = path.join(root, key, 'package.json');
    let v = null;
    try { v = readJson(pj).version; } catch { /* 没装 */ }
    if (v !== meta.version) bad.push(`${key.slice(13)} ${v || '缺失'}（应为 ${meta.version}）`);
  }
  const linked = fs.lstatSync(nm).isSymbolicLink();
  return mk('npm.lock', 'npm 依赖与锁文件', {
    status: bad.length ? 'fail' : 'pass', found: bad.length ? bad.join('；') : `${Object.keys(rootDeps).length} 个依赖与 package-lock.json 一致${linked ? '（node_modules 是链接）' : ''}`,
    expected: '与 package-lock.json 一致', fix: bad.length ? (linked ? 'node_modules 是指向别处的链接：在它指向的检出里运行 npm ci，或删掉链接后在本仓库运行 npm ci' : 'npm ci') : null,
  });
}

export function checkPlaywright(root, spec) {
  const pj = resolvePackageJson(root, spec.playwright.package);
  let v = null, rev = null;
  if (pj) {
    try {
      v = readJson(pj).version;
      rev = readJson(path.join(path.dirname(pj), 'browsers.json')).browsers.find(b => b.name === spec.playwright.browser)?.revision;
    } catch { /* 没装 */ }
  }
  const ok = v === spec.playwright.version && rev === spec.playwright.revision;
  return mk('playwright.core', 'playwright-core 版本', {
    status: ok ? 'pass' : 'fail', found: v ? `${v}（${spec.playwright.browser} r${rev}）` : '没装',
    expected: `${spec.playwright.version}（${spec.playwright.browser} r${spec.playwright.revision} / ${spec.playwright.browserVersion}）`,
    fix: ok ? null : isPackaged(root) ? '重新安装 beiming-engine-server（保留 optionalDependencies，勿加 --omit=optional）' : 'npm ci',
    detail: ok ? null : '版本是锁定的；不要用 npx playwright install（会拉到别的版本）',
  });
}

export function checkHeadlessShell(root, spec, env = process.env) {
  const hs = headlessShell({ root, spec, env });
  const chrome = env.BEIMING_CHROME;
  if (chrome) {
    const exists = fs.existsSync(chrome);
    return mk('browser.headless-shell', '渲染用的浏览器', {
      status: exists ? 'warn' : 'fail', found: `BEIMING_CHROME=${chrome}${exists ? '' : '（文件不存在）'}`,
      expected: `锁定的 ${spec.playwright.browser} ${spec.playwright.browserVersion}`,
      fix: exists ? '交付渲染前取消 BEIMING_CHROME，改用锁定的浏览器（beiming setup 安装）' : '改正 BEIMING_CHROME 的路径，或取消它（用锁定的浏览器）',
      detail: exists ? '指定了别的浏览器：系统 Chrome 会自动升级，跨机器的像素一致性与金标准比对都不再成立' : null,
      data: { lockedInstalled: hs.installed, lockedDir: hs.dir },
    });
  }
  return mk('browser.headless-shell', '锁定的无头浏览器', {
    status: hs.installed ? 'pass' : 'fail', found: hs.installed ? hs.executable : hs.reason,
    expected: `${spec.playwright.browser} r${spec.playwright.revision}（${spec.playwright.browserVersion}）`,
    fix: hs.installed ? null : 'beiming setup（只装锁定版本；内网或国内网络先设 PLAYWRIGHT_DOWNLOAD_HOST 指向镜像）',
    detail: hs.installed ? null : '不要按 Playwright 横幅提示执行 npx playwright install：那会拉取别的 Playwright 版本与全部浏览器',
    data: { dir: hs.dir },
  });
}

export async function checkGpu(root, spec, { env = process.env, gpuMode = 'software-ok', needWebgl = true } = {}) {
  const a = resolveAngle(spec, env);
  const out = [];
  if (!a.valid) {
    out.push(mk('gpu.angle', 'ANGLE 后端设置', { status: 'fail', found: `BEIMING_ANGLE=${a.angle}`, expected: a.allowed.join(' / '),
      fix: `改成合法值，例如 ${process.platform === 'darwin' ? 'metal' : 'vulkan（NVIDIA）'}；拼错时渲染器会悄悄落到默认后端或软件渲染` }));
    return out;
  }
  const nv = process.platform === 'darwin' ? { ok: false, gpus: [] } : await nvidiaSmi({ env });
  const recommend = process.platform === 'darwin' ? 'metal' : nv.ok ? 'vulkan' : process.platform === 'win32' ? 'd3d11（没有 NVIDIA；双显卡机先跑 node tools/rtx/gpucheck.mjs 对比）' : 'swiftshader（没有显卡的机器明确写出来，结果按软件渲染记录）';
  out.push(mk('gpu.angle', 'ANGLE 后端设置', { status: 'pass', required: false, found: `${a.angle}（${a.source}）`, expected: `本机推荐 ${recommend}`,
    detail: nv.ok ? `NVIDIA：${nv.gpus.map(g => `${g.name}（驱动 ${g.driver}，占用 ${g.util}%）`).join('；')}` : null }));
  const p = await probeGpu({ root, angle: a.angle, chrome: env.BEIMING_CHROME });
  if (!p.ok) {
    out.push(mk('browser.launch', '浏览器启动与 WebGL', { status: 'fail', found: p.error, fix: /没装/.test(p.error) ? 'beiming setup' : `换一个 ANGLE 后端再试（${process.platform === 'darwin' ? 'metal' : 'vulkan / d3d11 / gl'}），或运行 node tools/rtx/gpucheck.mjs 逐个后端对比`,
      detail: `用与 engine/render/page.mjs 相同的启动参数（--use-angle=${a.angle}）` }));
    return out;
  }
  if (!p.webgl2) {
    out.push(mk('browser.launch', '浏览器启动与 WebGL', { status: needWebgl ? 'fail' : 'warn', required: needWebgl, found: `浏览器 ${p.version} 能启动，但拿不到 WebGL2 上下文`,
      fix: `换 ANGLE 后端（BEIMING_ANGLE=${process.platform === 'darwin' ? 'metal' : 'vulkan'}），更新显卡驱动；A、B 路线必须有 WebGL2` }));
    return out;
  }
  out.push(mk('browser.launch', '浏览器启动与 WebGL', { status: p.shaderOk ? 'pass' : 'fail', found: `浏览器 ${p.version}，WebGL2 可用，${(p.ms / 1000).toFixed(1)} 秒`, fix: p.shaderOk ? null : '着色器编译失败：更新显卡驱动或换 ANGLE 后端' }));
  const kind = classifyRenderer(p.renderer, spec);
  const strict = gpuMode === 'required';
  let status = 'pass', fix = null, detail = null;
  if (kind === 'software') {
    status = strict ? 'fail' : 'warn';
    fix = process.platform === 'darwin' ? '检查是否在没有图形会话的环境（ssh、CI）里运行；本机直接运行应走 Metal' : nv.ok ? '设 BEIMING_ANGLE=vulkan 后重跑 doctor' : '这台机器没有可用的显卡：只做冒烟或 CI 用；交付渲染换到有 GPU 的机器（tools/remote）';
    detail = '软件渲染每帧 2–4 秒，画面与硬件渲染有细微差别；交付渲染加 --gpu required 让它直接失败';
  } else if (kind === 'integrated' && nv.ok) {
    status = strict ? 'fail' : 'warn';
    fix = '设 BEIMING_ANGLE=vulkan，让 WebGL 跑在 NVIDIA 独显上';
    detail = '有 NVIDIA 显卡，但 WebGL 落在核显上（Windows 默认 D3D11 的常见问题）';
  }
  out.push(mk('gpu.renderer', 'WebGL 实际使用的 GPU', { status, required: strict, found: `${p.renderer}（${p.vendor}）`, expected: strict ? '硬件 GPU（--gpu required）' : '硬件 GPU；软件渲染只告警', fix, detail,
    data: { kind, angle: a.angle, browser: p.version, maxTexture: p.maxTexture, args: p.args, argsSource: p.argsSource } }));
  return out;
}

// ── FFmpeg ──
export async function checkFfmpeg(spec, env = process.env, { full = true } = {}) {
  const bins = ffmpegBins(env);
  const p = await probeFfmpeg(bins.ffmpeg, { full, env });
  const out = [];
  if (!p.ok) {
    out.push(mk('ffmpeg.version', 'FFmpeg', { status: 'fail', found: `${env.FFMPEG ? `FFMPEG=${env.FFMPEG}：` : ''}${p.error}`, expected: `FFmpeg ${spec.ffmpeg.minMajor} 以上，带 libx264、aac、loudnorm、ebur128`, fix: pf(spec.ffmpeg.fix) }));
    return { checks: out, probe: p };
  }
  const okVer = p.major !== null && p.major >= spec.ffmpeg.minMajor;
  out.push(mk('ffmpeg.version', 'FFmpeg 版本', { status: okVer ? 'pass' : 'fail', found: `${p.version}（主版本 ${p.major ?? '未知'}，libavcodec ${p.libavcodecMajor ?? '?'}）${p.path}`,
    expected: `>= ${spec.ffmpeg.minMajor}`, fix: okVer ? null : pf(spec.ffmpeg.fix) }));
  if (env.FFMPEG) {
    const onPath = which('ffmpeg', { env });
    if (!onPath || path.resolve(onPath) !== path.resolve(p.path)) {
      out.push(mk('ffmpeg.path', 'PATH 里的 ffmpeg', { status: 'warn', required: false, found: onPath || 'PATH 里没有 ffmpeg', expected: `与 FFMPEG=${env.FFMPEG} 相同`,
        fix: `把 ${path.dirname(p.path)} 加进 PATH`, detail: 'engine/render/video.mjs、mux.sh、build.sh 目前只从 PATH 调用 ffmpeg，不认 FFMPEG 变量' }));
    }
  }
  if (!full && !/--enable-libx264/.test(p.configuration)) {
    // 快速模式只看构建参数：没有 --enable-libx264 的构建（例如 Playwright 自带的 ffmpeg）不能出片
    out.push(mk('ffmpeg.components', 'FFmpeg 组件', { status: 'fail', found: '构建参数里没有 --enable-libx264', expected: 'libx264 编码器', fix: `换一个完整构建的 FFmpeg：${pf(spec.ffmpeg.fix)}` }));
  }
  if (full) {
    const miss = missingComponents(p, spec.ffmpeg);
    const x264 = /--enable-libx264/.test(p.configuration) || p.lists.encoders?.has('libx264');
    out.push(mk('ffmpeg.components', 'FFmpeg 组件', { status: miss.required.length ? 'fail' : miss.recommended.length ? 'warn' : 'pass',
      found: miss.required.length ? `缺必需组件：${miss.required.join('、')}` : miss.recommended.length ? `缺 QA 用组件：${miss.recommended.join('、')}` : '编码器、滤镜、封装格式齐全',
      expected: Object.entries(spec.ffmpeg.required).map(([k, v]) => `${k}: ${v.join(' ')}`).join('；'),
      fix: miss.required.length || miss.recommended.length ? `换一个完整构建的 FFmpeg：${pf(spec.ffmpeg.fix)}` : null,
      detail: !x264 ? '这个 ffmpeg 没有 libx264（Playwright 自带的 ffmpeg 就是这样），不能用来出片' : null }));
  }
  const fp = await probeFfmpeg(bins.ffprobe, { env });
  out.push(mk('ffprobe.version', 'ffprobe', { status: fp.ok && fp.major >= spec.ffmpeg.minMajor ? 'pass' : 'fail',
    found: fp.ok ? `${fp.version} ${fp.path}` : `${env.FFPROBE ? `FFPROBE=${env.FFPROBE}：` : ''}${fp.error}`, expected: `与 ffmpeg 同一套构建，>= ${spec.ffmpeg.minMajor}`,
    fix: fp.ok && fp.major >= spec.ffmpeg.minMajor ? null : pf(spec.ffmpeg.fix) }));
  return { checks: out, probe: p };
}

// ── Python ──
const PKG_SCRIPT = [
  'import json, sys, time, importlib, importlib.metadata as md',
  'req = json.loads(sys.stdin.read())',
  'inst = {}',
  'for n in req["names"]:',
  '    try: inst[n] = md.version(n)',
  '    except md.PackageNotFoundError: inst[n] = None',
  'imp = {}',
  'for m in req["imports"]:',
  '    t = time.perf_counter()',
  '    try:',
  '        importlib.import_module(m); imp[m] = {"ok": True, "sec": round(time.perf_counter() - t, 3)}',
  '    except Exception as e:',
  '        imp[m] = {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}',
  'opt = {}',
  'for m in req["optional"]:',
  '    import importlib.util as u',
  '    opt[m] = u.find_spec(m) is not None',
  'print(json.dumps({"installed": inst, "imports": imp, "optional": opt}))',
].join('\n');

// setup 建 .venv 要么用 uv（自动取 Python 3.12），要么用现成的 Python 3.12；两样都没有时，修复命令先装 uv
function setupPrereq(spec, env) {
  if (which('uv', { env })) return { needUv: false };
  const names = process.platform === 'win32' ? [] : [`python${spec.python.version}`];
  if (names.some(n => which(n, { env }))) return { needUv: false };
  return { needUv: true, fix: `${pf(spec.python.uvFix)}，再运行 beiming setup（uv 会自动取 Python ${spec.python.version}）` };
}

export async function checkPython(root, spec, { env = process.env, imports = true } = {}) {
  const out = [];
  const py = await resolvePython({ env, root, want: spec.python.version });
  if (!py.ok) {
    const pre = py.source ? { needUv: false } : setupPrereq(spec, env);
    out.push(mk('python.interpreter', 'Python 解释器', { status: 'fail', found: py.error, expected: `Python ${spec.python.version}（仓库内 .venv）`,
      fix: pre.needUv ? pre.fix : py.source ? py.hint : `beiming setup（${py.hint}）`, data: { source: py.source || null, needUv: pre.needUv } }));
    return { checks: out, py };
  }
  const want = spec.python.version.split('.').map(Number);
  const verOk = py.version[0] === want[0] && py.version[1] === want[1];
  const venvExists = fs.existsSync(path.join(root, spec.python.venv));
  const overridden = venvExists && py.source !== '.venv';
  const pre = !verOk && !['BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON', '.venv'].includes(py.source) ? setupPrereq(spec, env) : { needUv: false };
  out.push(mk('python.interpreter', 'Python 解释器', {
    status: verOk ? (overridden ? 'warn' : 'pass') : 'fail', found: `${py.versionString}，来自 ${py.source}：${py.executable}`,
    expected: `Python ${spec.python.version}.x（锁文件只覆盖 ${spec.python.version}）`,
    fix: !verOk ? (py.source === '.venv' ? '删掉 .venv 后重跑 beiming setup'
      : ['BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON'].includes(py.source) ? `取消 ${py.source}（或改指 Python ${spec.python.version}），再运行 beiming setup`
        : (pre.needUv ? pre.fix : 'beiming setup（在仓库内建 Python 3.12 的 .venv，之后所有工具自动用它）')) : overridden ? `取消 ${py.source}，让工具用仓库的 .venv` : null,
    detail: overridden ? `${py.source} 覆盖了仓库的 .venv（node-gyp 等工具也会设 PYTHON）` : !verOk && py.source !== '.venv' ? `系统里的 Python ${py.versionString} 不是 ${spec.python.version}；仓库只按 ${spec.python.version} 锁定依赖` : null,
    data: { source: py.source, executable: py.executable, venv: py.prefix !== py.basePrefix, needUv: !verOk && pre.needUv },
  }));
  if (!verOk || !imports) return { checks: out, py };
  const lockPath = path.join(root, spec.python.lock);
  let lockText = null;
  try { lockText = fs.readFileSync(lockPath, 'utf8'); } catch { /* 下面报缺失 */ }
  if (lockText === null) {
    out.push(mk('python.packages', 'Python 依赖（requirements.lock）', { status: 'fail', found: `缺少 ${spec.python.lock}`, fix: isPackaged(root) ? 'beiming setup' : `git checkout -- ${spec.python.lock}（维护者改依赖后用 node tools/env/lock.mjs 重新生成）` }));
    return { checks: out, py };
  }
  const lock = parseLock(lockText);
  const pins = pinsFor(lock, py);
  const r = await run(py.cmd, [...py.args, '-c', PKG_SCRIPT], {
    env: pythonEnv(env, { root }), timeout: 180_000,
    input: JSON.stringify({ names: pins.map(p => p.name), imports: spec.python.imports, optional: spec.python.optional.map(o => o.module) }),
  });
  let res = null;
  try { res = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* 下面报错 */ }
  if (!res) {
    out.push(mk('python.packages', 'Python 依赖（requirements.lock）', { status: 'fail', found: `检查脚本失败：${r.timedOut ? '超时' : (r.stderr || '').trim().split('\n').pop() || `退出码 ${r.code}`}`, fix: 'beiming setup' }));
    return { checks: out, py };
  }
  const wrong = pins.filter(p => res.installed[p.name] !== p.version).map(p => `${p.name} ${res.installed[p.name] || '缺失'}（锁定 ${p.version}）`);
  const failedImports = Object.entries(res.imports).filter(([, v]) => !v.ok).map(([m, v]) => `${m}：${v.error}`);
  const slow = Object.values(res.imports).reduce((s, v) => s + (v.sec || 0), 0);
  out.push(mk('python.packages', 'Python 依赖（requirements.lock）', {
    status: wrong.length || failedImports.length ? 'fail' : 'pass',
    found: wrong.length || failedImports.length ? [...wrong, ...failedImports].join('；') : `${pins.length} 个包与锁文件一致；${spec.python.imports.join('、')} 可导入（${slow.toFixed(1)} 秒）`,
    expected: `${pins.length} 个包按 ${spec.python.lock} 安装`,
    fix: wrong.length || failedImports.length ? (py.source === '.venv' ? 'beiming setup' : `beiming setup，并取消 ${py.source}（让工具用 .venv）`) : null,
    detail: slow > spec.python.slowImportSeconds ? `首次导入用了 ${slow.toFixed(0)} 秒：新环境第一次加载原生库就是这么慢（macOS 上实测 40–80 秒），再跑一次会降到 1–2 秒` : null,
  }));
  for (const o of spec.python.optional) {
    out.push(mk(`python.optional.${o.module}`, `可选 Python 包 ${o.module}`, { status: res.optional[o.module] ? 'pass' : 'info', required: false,
      found: res.optional[o.module] ? '已安装' : '未安装', expected: o.purpose, fix: res.optional[o.module] ? null : `需要时：uv pip install --python "${py.executable || py.cmd}" ${o.module}` }));
  }
  return { checks: out, py };
}

// ── 仓库与磁盘 ──
export async function checkGitEol(root) {
  if (isPackaged(root)) return mk('git.eol', '工作区换行', { status: 'skip', required: false, found: '不检查：引擎文件来自安装包，不是仓库检出' });
  const attrs = fs.existsSync(path.join(root, '.gitattributes'));
  const r = await run('git', ['-c', 'core.quotepath=off', 'ls-files', '--eol', '-z'], { cwd: root, timeout: 30_000 });
  if (r.error || r.code !== 0) return mk('git.eol', '工作区换行', { status: 'skip', required: false, found: '不是 git 检出（或没有 git），跳过' });
  const bad = [];
  for (const rec of r.stdout.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [i, w, ...rest] = rec.slice(0, tab).trim().split(/\s+/);
    const attr = rest.join(' ');        // 「attr/text eol=lf」是两段，要拼回来
    const p = rec.slice(tab + 1);
    if (w === 'w/crlf' && i !== 'i/crlf' && !/^cases\/(source|vendor|licenses)\//.test(p) && !/eol=crlf/.test(attr || '')) bad.push(p);
  }
  const shBad = bad.filter(p => p.endsWith('.sh'));
  return mk('git.eol', '工作区换行', {
    status: bad.length ? 'fail' : attrs ? 'pass' : 'warn',
    found: bad.length ? `${bad.length} 个文本文件被检出成 CRLF${shBad.length ? `（含 ${shBad.slice(0, 3).join('、')} 等 sh 脚本，sh 会报 set: -: invalid option）` : ''}，例：${bad.slice(0, 3).join('、')}` : attrs ? 'cases/ 归档以外没有 CRLF' : '没有 CRLF，但仓库缺 .gitattributes（别的机器上用 autocrlf=true 克隆仍会出问题）',
    expected: '文本文件一律 LF（.gitattributes 固定）',
    fix: bad.length ? '先提交或 git stash 本地改动，然后：git config core.autocrlf false && git rm -r -q --cached . && git reset --hard' : attrs ? null : '更新到带 .gitattributes 的提交',
  });
}

export function checkDisk(root, spec) {
  let free = null;
  try { const s = fs.statfsSync(root); free = s.bavail * s.bsize; } catch { /* 老系统没有 statfs */ }
  if (free === null) return mk('disk.free', '磁盘剩余空间', { status: 'skip', required: false, found: '无法读取' });
  const gib = free / 2 ** 30;
  const status = gib < spec.disk.failBelowGiB ? 'fail' : gib < spec.disk.warnBelowGiB ? 'warn' : 'pass';
  return mk('disk.free', '磁盘剩余空间（仓库所在盘）', { status, found: `${gib.toFixed(1)} GiB`, expected: `>= ${spec.disk.warnBelowGiB} GiB（低于 ${spec.disk.failBelowGiB} GiB 判失败）`,
    fix: status === 'pass' ? null : '清理 out/ 与 films/*/out/ 里的旧产物，或把仓库放到空间充足的盘', detail: '4K 逐帧渲染与分段编码需要较多临时空间' });
}

export function checkWritable(root) {
  if (isInstalledPackage(root)) {
    return mk('repo.writable', '仓库目录可写', {
      status: 'skip',
      required: false,
      found: '装包状态下不检查：运行时不写入包安装目录',
    });
  }
  let ok = true;
  try { fs.accessSync(root, fs.constants.W_OK); } catch { ok = false; }
  const label = isPackaged(root) ? '做片目录' : '仓库目录';
  return mk('repo.writable', `${label}可写`, { status: ok ? 'pass' : 'fail', found: root, fix: ok ? null : `把${label}放到有写权限的位置` });
}

export function checkFonts(root, spec) {
  const out = [];
  const miss = [], lfs = [];
  for (const f of spec.fonts.files) {
    const p = path.join(root, spec.fonts.dir, f);
    if (!fs.existsSync(p)) { miss.push(f); continue; }
    const head = fs.readFileSync(p).subarray(0, 40).toString('latin1');
    if (head.startsWith('version https://git-lfs')) lfs.push(f);
  }
  out.push(mk('fonts.repo', '仓库字体子集', { status: miss.length || lfs.length ? 'fail' : 'pass',
    found: miss.length ? `缺少 ${miss.join('、')}` : lfs.length ? `${lfs.join('、')} 是 LFS 指针，不是字体` : `${spec.fonts.files.length} 个字体文件齐全`,
    fix: miss.length || lfs.length ? (isPackaged(root) ? 'beiming setup' : 'git checkout -- fonts/（或重新克隆）') : null }));
  if (process.platform === 'linux') {
    const fc = which('fc-list');
    return (async () => {
      let n = null;
      if (fc) { const r = await run(fc, [':lang=zh', 'family'], { timeout: 10_000 }); n = r.code === 0 ? r.stdout.split('\n').filter(Boolean).length : null; }
      out.push(mk('fonts.system-cjk', '系统中文字体（缺字回退用）', { status: n ? 'pass' : 'warn', required: false, found: fc ? `${n ?? 0} 个中文字体族` : '没有 fc-list', fix: n ? null : spec.fonts.linuxCjkFix }));
      return out;
    })();
  }
  return out;
}

export function checkSh(spec, root, env = process.env, shOpts = {}) {
  const sh = findSh({ env, ...shOpts });
  const present = spec.shEntrypoints.filter(p => fs.existsSync(path.join(root, p.path)));
  const status = !present.length ? 'pass' : !sh.path ? 'fail' : 'pass';
  return mk('shell.sh', 'POSIX sh（兼容壳与 .sh 声音脚本用）', {
    status, found: sh.path ? `${sh.path}（${sh.source}）` : `没有 sh：${sh.tried.join('；')}`,
    expected: present.length ? `保留的 sh 兼容壳：${present.map(p => p.path).join('、')}` : '已无 sh 入口',
    fix: !sh.path ? shFix(shOpts.platform) : null,
    detail: present.length ? '常规出片封装（engine/render/lib/mux.mjs）与声音重建（audio/build.py）已默认走 Node / Python，不要求把 Git\\bin 加进 PATH；仅直接调用 .sh 兼容壳或 .sh 声音脚本时需要 sh（见 docs/ENVIRONMENT.md「sh 入口盘点」）' : null,
    data: { sh: sh.path, source: sh.source || null, entrypoints: present.map(p => p.path) },
  });
}

const commonPrefixLen = (a, b) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

const editDist = (a, b) => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
};

export function checkEnvVars(spec, env = process.env) {
  const known = new Map(spec.envVars.map(v => [v.name, v]));
  const set = [], unknown = [];
  for (const [k, v] of Object.entries(env)) {
    const mask = /KEY|TOKEN|SECRET|PASSWORD/i.test(k) ? '（已隐藏）' : v;
    if (known.has(k)) set.push(`${k}=${mask}`);
    else if (spec.envPrefixes.some(p => k.startsWith(p))) unknown.push(k);
  }
  const near = k => [...known.keys()]
    .filter(n => n !== k && (n.startsWith(k.slice(0, 8)) || k.startsWith(n.slice(0, 8))))
    .sort((a, b) => (commonPrefixLen(b, k) - commonPrefixLen(a, k)) || (editDist(a, k) - editDist(b, k)))
    .slice(0, 2);
  return mk('env.vars', '生效的环境变量', { status: unknown.length ? 'warn' : 'info', required: false,
    found: set.length ? set.join('；') : '没有设置任何仓库相关变量（全部用默认值）',
    fix: unknown.length ? `检查是否拼错：${unknown.map(k => `${k}${near(k).length ? `（是不是 ${near(k).join(' / ')}？）` : ''}`).join('；')}` : null,
    detail: '完整的变量表见 docs/ENVIRONMENT.md「环境变量」', data: { set: set.map(s => s.split('=')[0]), unknown } });
}

export function checkOffscreenDeps(root) {
  const pkg = readJson(path.join(root, 'package.json'));
  const deps = { ...pkg.optionalDependencies, ...pkg.dependencies };
  const names = ['webgpu', 'three', '@napi-rs/canvas'].filter(k => k in deps);
  const found = [], missing = [];
  for (const name of names) {
    const wantVer = deps[name];
    let got = null;
    const pj = resolvePackageJson(root, name);
    if (pj) {
      try { got = readJson(pj).version; } catch { got = null; }
    }
    if (got === wantVer) found.push(`${name}@${got}`);
    else missing.push(`${name} ${got || '未装'}（期望 ${wantVer}）`);
  }
  const ok = missing.length === 0 && found.length === names.length;
  const installed = isPackaged(root);
  return mk('offscreen.deps', '离屏出片依赖（WebGPU / Dawn / Skia）', {
    status: ok ? 'pass' : 'info',
    required: false,
    found: ok ? found.join('、') : `未完整安装：${missing.join('；')}`,
    expected: names.map(n => `${n}（${deps[n]}）`).join('、'),
    fix: ok ? null : (installed
      ? '需要离屏出片或 D 路线画片名时重新安装 beiming-engine-server（保留 optionalDependencies，勿加 --omit=optional）'
      : '需要离屏出片（D12）或 D 路线画片名时运行：npm install --include=optional --ignore-scripts'),
  });
}

export async function checkOffscreenGpu(root, { env = process.env, quick = false, depsOk = false } = {}) {
  if (quick || !depsOk) return [];
  const probeScript = [
    'import("webgpu").then(async d => {',
    '  const g = d.create([]);',
    '  const a = await g.requestAdapter({ powerPreference: "high-performance" });',
    '  if (!a) { console.log(JSON.stringify({ ok: false })); return; }',
    '  const i = a.info || {};',
    '  console.log(JSON.stringify({ ok: true, vendor: i.vendor || null, architecture: i.architecture || null, description: i.description || null }));',
    '}).catch(e => console.log(JSON.stringify({ ok: false, error: e.message })));',
  ].join(' ');
  const r = await run(process.execPath, ['-e', probeScript], { cwd: root, env, timeout: 15_000 });
  let info;
  try { info = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { info = null; }
  if (!info?.ok) {
    return [mk('offscreen.gpu', '离屏 WebGPU 适配器（Dawn）', {
      status: 'warn', required: false,
      found: info?.error ? `探测失败：${info.error}` : '拿不到 WebGPU 适配器',
      expected: '硬件 Vulkan / Metal / D3D12 适配器',
      fix: '检查显卡驱动与 Vulkan ICD（Linux NVIDIA 需 nvidia-utils / vulkan-icd-loader）',
    })];
  }
  const desc = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ');
  const soft = /swiftshader|llvmpipe|lavapipe|microsoft basic render|\bwarp\b/i.test(desc);
  const ff = ffmpegBins(env).ffmpeg;
  const nv = await run(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=256x256', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { env, timeout: 10_000 });
  const hasNvenc = !nv.error && nv.code === 0;
  return [mk('offscreen.gpu', '离屏 WebGPU 适配器与硬件编码', {
    status: soft ? 'warn' : 'pass', required: false,
    found: `${desc || 'Dawn 适配器'}；NVENC ${hasNvenc ? '可用' : '不可用（编码用 libx264）'}`,
    expected: '硬件 WebGPU 适配器',
    fix: soft ? 'Dawn 落在软件光栅上：检查独显驱动与 Vulkan ICD' : null,
    data: { vendor: info.vendor, architecture: info.architecture, software: soft, nvenc: hasNvenc },
  })];
}

export function checkSamples(env = process.env, { installed = false } = {}) {
  const s = env.BEIMING_SAMPLES;
  if (!s) {
    return mk('audio.samples', '配乐采样库（可选）', installed
      ? { status: 'info', required: false, found: '未设 BEIMING_SAMPLES（仅在仓库检出中重渲配乐时需要）', detail: '需要配乐采样库时请在仓库检出中配置并设置环境变量 BEIMING_SAMPLES' }
      : { status: 'info', required: false, found: '未设 BEIMING_SAMPLES：配乐用 audio/score_cache.npz 缓存', detail: '只有 sh audio/build.sh --score 重渲配乐才需要' });
  }
  const ok = fs.existsSync(s) && fs.statSync(s).isDirectory();
  return mk('audio.samples', '配乐采样库（可选）', { status: ok ? 'pass' : 'warn', required: false, found: s, fix: ok ? null : '改正 BEIMING_SAMPLES 指向采样库目录，或取消它' });
}

// ── B 路线 ──
export function r3dValidatedVersion(root, spec) {
  try {
    const src = fs.readFileSync(path.join(root, spec.r3d.versionSource), 'utf8');
    const m = new RegExp(spec.r3d.versionPattern).exec(src);
    if (m) return m[1];
  } catch { /* 用备用值 */ }
  return spec.r3d.fallbackVersion;
}

export async function checkR3d(root, spec, { env = process.env, required = true, sourceTree, lock } = {}) {
  const want = r3dValidatedVersion(root, spec);
  const installed = isPackaged(root);
  const buildCmd = spec.r3d?.buildCommand || 'node engine/native/runtime.mjs build';
  const installedFix = buildHint(root);
  const bin = env.R3D_BIN;
  const base = {
    required,
    expected: installed
      ? `已安装的 B 路线原生运行时 ${want}（默认缓存或环境变量 R3D_BIN，按发版清单核对 sha256）`
      : `原生运行时 ${want}（仓内构建或 beiming install r3d 发版缓存，按锁清单核对 sha256）`,
  };
  const rtModFile = path.join(root, 'engine/native/runtime.mjs');
  if (!fs.existsSync(rtModFile)) {
    if (!bin) {
      return mk('r3d.runtime', 'B 路线原生运行时', {
        ...base,
        status: required ? 'fail' : 'info',
        found: '未安装（未设 R3D_BIN 且缺少发版清单校验模块）',
        fix: installed ? installedFix : `${buildCmd}（构建完成后按提示设置 R3D_BIN）`,
      });
    }
    const exists = fs.existsSync(bin);
    return mk('r3d.runtime', 'B 路线原生运行时', {
      ...base,
      status: exists ? 'info' : 'fail',
      found: exists ? `${bin}（可执行文件存在；缺少校验模块，无法核对 sha256）` : `R3D_BIN=${bin} 不存在`,
      fix: exists ? null : `改正 R3D_BIN 指向已构建的可执行文件，或${installedFix}`,
    });
  }
  try {
    const { resolveRuntime } = await import(pathToFileURL(rtModFile).href);
    const rt = await resolveRuntime({ env, cwd: root, root, lock, sourceTree });
    if (rt.version !== want) {
      return mk('r3d.runtime', 'B 路线原生运行时', {
        ...base,
        status: 'fail',
        found: `${rt.version}（engine/render/native.mjs 登记为 ${want}）`,
        fix: installed ? installedFix : `${buildCmd} --update-lock，并同步核对 engine/render/native.mjs 的 VALIDATED`,
        data: { version: rt.version, path: rt.real, sha256: rt.binarySha256, sourceTree: rt.sourceTree, platformKey: rt.platform, installMode: rt.installMode ?? 'source' },
      });
    }
    const modeLabel = rt.installMode === 'release' ? '发版缓存' : `源码树 ${rt.sourceTree.slice(0, 12)}…`;
    return mk('r3d.runtime', 'B 路线原生运行时', {
      ...base,
      status: 'pass',
      found: `${rt.version}（${rt.real}，${modeLabel}，sha256 ${rt.binarySha256.slice(0, 16)}…）`,
      data: {
        version: rt.version,
        path: rt.real,
        sha256: rt.binarySha256,
        bundleSha256: rt.bundleSha256,
        sourceTree: rt.sourceTree,
        platformKey: rt.platform,
        installMode: rt.installMode ?? 'source',
        verified: rt.verified,
      },
    });
  } catch (e) {
    if (!bin && e?.code === 'env.no-runtime') {
      return mk('r3d.runtime', 'B 路线原生运行时', {
        ...base,
        status: required ? 'fail' : 'info',
        found: '未安装（未设 R3D_BIN，默认缓存中也未找到已校验的发版运行时）',
        fix: installed ? installedFix : `运行 beiming install r3d 拉取预编译运行时，或 ${buildCmd} 从仓内源码构建`,
        data: { code: e.code },
      });
    }
    return mk('r3d.runtime', 'B 路线原生运行时', {
      ...base,
      status: 'fail',
      found: e?.message || 'B 路线原生运行时核对失败',
      fix: installed ? installedFix : (e?.hint || buildCmd),
      data: { code: e?.code || null },
    });
  }
}

// ── C 路线 ──
export async function checkCases(root, env = process.env, { required = true } = {}) {
  const py = await resolvePython({ env, root });
  if (!py.ok) return mk('cases.snapshot', 'C 路线案例库与风格库快照', { status: 'fail', required, found: py.error, fix: 'beiming setup' });
  const r = await run(py.cmd, [...py.args, path.join(root, 'tools', 'casebook.py'), 'check'], { cwd: root, env: pythonEnv(env, { root }), timeout: 180_000 });
  const msg = (r.stdout + r.stderr).trim().split('\n').pop() || '';
  return mk('cases.snapshot', 'C 路线案例库与风格库快照', { status: r.code === 0 ? 'pass' : 'fail', required, found: msg.slice(0, 300),
    fix: r.code === 0 ? null : /Checksum|blob/i.test(msg) ? '归档文件的字节被改了（多半是换行被转换）：git config core.autocrlf false 后重新检出 cases/' : '按报错修复；不要就地改 cases/source、cases/vendor' });
}

// ── D 路线 ──
function defaultPtCacheExe(version, env = process.env) {
  const exe = process.platform === 'win32' ? 'threert-render.exe' : 'threert-render';
  const base = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Caches')
    : process.platform === 'win32'
      ? (env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
      : (env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'));
  return path.join(base, 'beiming', 'pathtrace', version, 'bin', exe);
}

export async function checkPathtrace(root, spec, { env = process.env, required = true } = {}) {
  const ptSpec = spec.pathtrace || { lockFile: 'engine/pathtrace/runtime.lock.json', fallbackVersion: '0.1.1-beiming.1' };
  let want = ptSpec.fallbackVersion;
  const lockAbs = path.join(root, ptSpec.lockFile);
  if (fs.existsSync(lockAbs)) {
    try { want = readJson(lockAbs).version || want; } catch { /* 用备用版本 */ }
  }
  const explicitBin = env.BEIMING_PT_BIN;
  const fixCmd = process.platform === 'win32'
    ? `D 路线的渲染程序不随引擎提供；手上有 ${want} 的：$env:BEIMING_PT_BIN = '<安装目录>\\bin\\threert-render.exe'（或解压到 %LOCALAPPDATA%\\beiming\\pathtrace\\${want}\\）`
    : `D 路线的渲染程序不随引擎提供；手上有 ${want} 的：export BEIMING_PT_BIN='<安装目录>/bin/threert-render'（或放到 ~/.cache/beiming/pathtrace/${want}/）`;
  const base = { required, expected: `光追运行时 ${want}（engine/pathtrace/runtime.lock.json）` };

  const rtModFile = path.join(root, 'engine/pathtrace/runtime.mjs');
  if (fs.existsSync(rtModFile)) {
    try {
      const { resolvePathtrace } = await import(pathToFileURL(rtModFile).href);
      const rt = await resolvePathtrace({ env, cwd: root });
      const infoRes = await run(rt.exe, ['info'], { env, timeout: 15_000 });
      let gpu = null;
      if (infoRes.code === 0) {
        try { gpu = JSON.parse(infoRes.stdout.trim()); } catch { /* 容错 */ }
      }
      const gpuLabel = gpu?.adapter ? `；GPU ${gpu.adapter}${gpu.hwrt ? '（HWRT）' : ''}` : '';
      return mk('pathtrace.runtime', 'D 路线光追运行时', {
        ...base,
        status: rt.verified === false ? 'warn' : 'pass',
        found: `${rt.version}（${rt.exe}，sha256 ${String(rt.binarySha256 || '').slice(0, 16)}…${gpuLabel}）`,
        fix: rt.verified === false ? '当前平台尚未在 runtime.lock.json 登记哈希：验收通过后补齐 sha256' : null,
        data: { version: rt.version, path: rt.exe, sha256: rt.binarySha256, verified: rt.verified, oidn: rt.oidn, gpu },
      });
    } catch (e) {
      const notConfigured = !explicitBin && e?.code === 'env.pathtrace-missing';
      return mk('pathtrace.runtime', 'D 路线光追运行时', {
        ...base,
        status: notConfigured && !required ? 'info' : 'fail',
        found: e?.message || '未安装光追运行时',
        fix: notConfigured && !required ? null : (e?.hint || fixCmd),
      });
    }
  }

  const candidate = explicitBin || defaultPtCacheExe(want, env);
  if (!fs.existsSync(candidate)) {
    return mk('pathtrace.runtime', 'D 路线光追运行时', {
      ...base,
      status: !explicitBin && !required ? 'info' : 'fail',
      found: explicitBin ? `BEIMING_PT_BIN=${explicitBin} 不存在` : '未设 BEIMING_PT_BIN 且默认缓存未安装',
      fix: !explicitBin && !required ? null : fixCmd,
    });
  }
  const digest = await fileSha256(candidate);
  return mk('pathtrace.runtime', 'D 路线光追运行时', {
    ...base,
    status: 'pass',
    found: `${want}（${candidate}，sha256 ${digest.slice(0, 16)}…）`,
    data: { version: want, path: candidate, sha256: digest },
  });
}

// ── Blender（帧源 / 标准答案机 / 资产工具，U9）──
const MAC_BLENDER = '/Applications/Blender.app/Contents/MacOS/Blender';
const UNSAFE_BATCH_NAME = /[&|<>^%!"()\r\n]/;

export function parseBlenderVersion(text) {
  const m = /(?:^|\r?\n)[ \t]*Blender[ \t]+(\d+\.\d+\.\d+)(?=[ \t\r\n(]|$)(?:[ \t]+([^\r\n]*))?/i.exec(String(text ?? ''));
  if (!m) return null;
  const base = m[1];
  const rest = (m[2] || '').trim();
  const pre = /^(?:LTS\s+)?(Alpha|Beta|Release\s+Candidate(?:\s+\d+)?|RC\s*\d*)\b/i.exec(rest);
  return pre ? `${base} ${pre[1].replace(/\s+/g, ' ')}` : base;
}

function isExecutableFile(p, platform = process.platform) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function checkBlender(root, spec, { env = process.env, required = false, platform = process.platform, arch = os.arch(), macApp } = {}) {
  const bSpec = spec?.blender || { version: '5.2.3', knownBinaries: {}, fix: {} };
  const expectedVersion = bSpec.version || '5.2.3';
  const platformKey = `${platform}-${arch}`;
  const rawKnown = bSpec.knownBinaries?.[platformKey] ?? null;
  const rawSha = rawKnown && (!rawKnown.version || rawKnown.version === expectedVersion) && typeof rawKnown.sha256 === 'string'
    ? rawKnown.sha256.trim()
    : '';
  const knownSha256 = rawSha ? rawSha.toLowerCase() : null;
  const fixCmd = pf(bSpec.fix, platform);
  const joinFix = prefix => (fixCmd ? `${prefix}；${fixCmd}` : prefix);
  const defaultFix = fixCmd || `安装 Blender ${expectedVersion}，或设 BEIMING_BLENDER 指向可执行文件`;
  const explicit = String(env.BEIMING_BLENDER ?? '').trim();
  const explicitSet = Boolean(explicit);
  const strict = required || explicitSet;
  const expected = `Blender ${expectedVersion}（见 tools/env/spec.json 的 blender 段）`;
  const mkData = (over = {}) => ({
    version: null, expectedVersion, path: null, sha256: null, platformKey, knownSha256, verified: false, ...over,
  });
  // platform 仅控制平台键、fix 文案与探测/批处理安全策略（便于单测覆写）；文件系统权限与子进程调用仍按宿主机 process.platform 判定。
  const result = opts => mk('blender.runtime', 'Blender 运行时', { expected, ...opts });

  let bin;
  if (explicitSet) {
    bin = explicit;
  } else {
    const macCandidate = macApp !== undefined ? macApp : (platform === 'darwin' ? MAC_BLENDER : null);
    bin = macCandidate && isExecutableFile(macCandidate, process.platform)
      ? macCandidate
      : which('blender', { env, platform });
  }

  if (!bin) {
    return result({
      status: required ? 'fail' : 'info',
      required,
      found: '未找到 Blender（未设 BEIMING_BLENDER，默认路径与 PATH 均无 blender）',
      fix: required ? defaultFix : null,
      detail: '仅使用 Blender 帧源、标准答案机或资产工具时需要；未安装不影响其他链路与 CI',
      data: mkData(),
    });
  }

  let real;
  try { real = fs.realpathSync(bin); } catch {
    return result({
      status: strict ? 'fail' : 'warn',
      required: strict,
      found: explicitSet ? `BEIMING_BLENDER=${explicit} 不存在` : `${bin} 不存在`,
      fix: explicitSet ? joinFix('改正 BEIMING_BLENDER 的路径，或取消它') : defaultFix,
      data: mkData(),
    });
  }

  let isFile = false;
  try { isFile = fs.statSync(real).isFile(); } catch { /* 不是文件 */ }
  if (!isFile) {
    return result({
      status: strict ? 'fail' : 'warn',
      required: strict,
      found: `${explicitSet ? `BEIMING_BLENDER=${explicit}（` : ''}${real}${explicitSet ? '）' : ''} 不是可执行文件`,
      fix: explicitSet ? joinFix('把 BEIMING_BLENDER 指向 Blender 主可执行文件') : defaultFix,
      data: mkData({ path: real }),
    });
  }

  if (process.platform !== 'win32') {
    try { fs.accessSync(real, fs.constants.X_OK); } catch {
      return result({
        status: strict ? 'fail' : 'warn',
        required: strict,
        found: `${real} 不可执行`,
        fix: `chmod +x "${real}"`,
        data: mkData({ path: real }),
      });
    }
  }

  const isBatch = (platform === 'win32' || process.platform === 'win32') && /\.(cmd|bat)$/i.test(real);
  const base = path.basename(real);
  if (isBatch && UNSAFE_BATCH_NAME.test(base)) {
    return result({
      status: strict ? 'fail' : 'warn',
      required: strict,
      found: `${real}（批处理文件名含不安全字符，拒绝经 cmd.exe 执行）`,
      fix: explicitSet ? joinFix('将 BEIMING_BLENDER 指向官方 blender.exe，或改用不含特殊字符的文件名') : defaultFix,
      data: mkData({ path: real }),
    });
  }

  const comspec = env.COMSPEC || Object.entries(env).find(([k]) => k.toLowerCase() === 'comspec')?.[1] || process.env.COMSPEC || 'cmd.exe';
  const runVer = process.platform === 'win32' && /\.(cmd|bat)$/i.test(real)
    ? run(comspec, ['/d', '/c', `.\\${base}`, '--version'], { cwd: path.dirname(real), env, timeout: 15_000 })
    : run(real, ['--version'], { env, timeout: 15_000 });
  const hashPromise = fileSha256(real).then(
    sha256 => ({ sha256, error: null }),
    error => ({ sha256: null, error }),
  );
  const [hashed, r] = await Promise.all([hashPromise, runVer]);

  if (hashed.error) {
    return result({
      status: strict ? 'fail' : 'warn',
      required: strict,
      found: `${real}（无法读取计算 sha256：${hashed.error.code || hashed.error.message}）`,
      fix: process.platform !== 'win32' && hashed.error.code === 'EACCES' ? `chmod +r "${real}"` : defaultFix,
      detail: hashed.error.message || null,
      data: mkData({ path: real }),
    });
  }
  const digest = hashed.sha256;

  if (r.error || r.timedOut || r.code !== 0) {
    const reason = r.timedOut
      ? '执行 --version 超时'
      : r.error
        ? `无法执行：${r.error.message}`
        : r.signal
          ? `执行 --version 被信号 ${r.signal} 终止`
          : `执行 --version 退出码 ${r.code}`;
    return result({
      status: strict ? 'fail' : 'warn',
      required: strict,
      found: `${real}（${reason}）`,
      fix: defaultFix,
      detail: (r.stderr || r.stdout || '').trim().split(/\r?\n/)[0]?.slice(0, 200) || null,
      data: mkData({ path: real, sha256: digest }),
    });
  }

  const version = parseBlenderVersion(r.stdout) ?? parseBlenderVersion(r.stderr);
  if (!version) {
    return result({
      status: strict ? 'fail' : 'warn',
      required: strict,
      found: `${real}（无法从 --version 输出解析版本号）`,
      fix: defaultFix,
      detail: `实际输出：${(r.stdout || r.stderr || '').trim().slice(0, 160) || '（空）'}`,
      data: mkData({ path: real, sha256: digest }),
    });
  }

  if (version !== expectedVersion) {
    return result({
      status: required ? 'fail' : 'warn',
      required,
      found: `Blender ${version}（期望 ${expectedVersion}；${real}，sha256 ${digest.slice(0, 16)}…）`,
      fix: defaultFix,
      detail: `版本不一致：本机为 ${version}，锁定主版本为 ${expectedVersion}；跨机器对拍与资产导出需对齐到 ${expectedVersion}`,
      data: mkData({ version, path: real, sha256: digest }),
    });
  }

  if (!knownSha256) {
    return result({
      status: 'warn',
      required,
      found: `Blender ${version}（${real}，sha256 ${digest.slice(0, 16)}…，本平台哈希待采集）`,
      expected: `Blender ${expectedVersion}，且 sha256 与 tools/env/spec.json 的 blender.knownBinaries["${platformKey}"] 一致`,
      fix: `在已验收的 ${platformKey} 真机核对发行来源后，将 sha256 回填到 tools/env/spec.json 的 blender.knownBinaries["${platformKey}"]`,
      detail: `版本已对齐 ${expectedVersion}，但本平台（${platformKey}）的锁定哈希尚未实采（status: pending-capture）`,
      data: mkData({ version, path: real, sha256: digest }),
    });
  }

  if (digest !== knownSha256) {
    return result({
      status: required ? 'fail' : 'warn',
      required,
      found: `Blender ${version}（${real}，sha256 ${digest.slice(0, 16)}… 与锁定值不符）`,
      expected: `Blender ${expectedVersion}（sha256 ${knownSha256.slice(0, 16)}…）`,
      fix: `确认 Blender ${expectedVersion} 安装包来源；若为官方重打构建，重跑对拍验收后再更新 tools/env/spec.json 的 blender.knownBinaries["${platformKey}"]`,
      detail: `版本都是 ${version}，但可执行文件 sha256（${digest.slice(0, 16)}…）与锁定值（${knownSha256.slice(0, 16)}…）不一致`,
      data: mkData({ version, path: real, sha256: digest }),
    });
  }

  return result({
    status: 'pass',
    required,
    found: `Blender ${version}（${real}，sha256 ${digest.slice(0, 16)}… 已校验）`,
    expected: `Blender ${expectedVersion}（sha256 ${knownSha256.slice(0, 16)}…）`,
    fix: null,
    detail: null,
    data: mkData({ version, path: real, sha256: digest, verified: true }),
  });
}

// ── 凭据目录、环境变量取值、本机回环服务 ──
// 凭据目录：beiming mcp connect 的常驻进程把令牌放在这里。组和其他人不许有任何权限，也不许是符号链接（会被顺着链接挪走）。
export function checkCredentialPerms(env = process.env, { home = os.homedir(), platform = process.platform } = {}) {
  // 相对的 BEIMING_HOME 和 beiming mcp connect、beiming plugin 同一个算法（按敲命令的目录）
  const dir = env.BEIMING_HOME?.trim() ? resolveBeimingHome({ env }) : path.join(home, '.beiming');
  return [
    permCheck('perm.home', '凭据目录权限', dir, 0o700, platform),
    permCheck('perm.token', '令牌文件权限', path.join(dir, 'token'), 0o600, platform),
  ];
}

function permCheck(id, title, p, want, platform) {
  const expected = want.toString(8).padStart(4, '0');
  if (platform === 'win32') return mk(id, title, { status: 'skip', required: false, found: 'Windows 不用 POSIX 权限位', expected });
  let st;
  try { st = fs.lstatSync(p); } catch (e) {
    if (e?.code === 'ENOENT') return mk(id, title, { status: 'info', found: `还没有（${p}）`, expected, detail: '第一次 beiming mcp connect 时按这个权限建' });
    return mk(id, title, { status: 'fail', found: `读不了 ${p}：${e?.message ?? e}`, expected, fix: `检查 ${p} 能否读取` });
  }
  if (st.isSymbolicLink()) return mk(id, title, { status: 'fail', found: `${p} 是符号链接`, expected: `${expected} 的真实路径`, fix: `删掉符号链接 ${p}，下次 beiming mcp connect 会重建` });
  const mode = (st.mode & 0o777).toString(8).padStart(4, '0');
  if (st.mode & 0o077) return mk(id, title, { status: 'fail', found: `${p} 权限 ${mode}，组和其他人也能访问`, expected, fix: `chmod ${want.toString(8)} ${p}` });
  return mk(id, title, { status: 'pass', found: `${p} 权限 ${mode}`, expected });
}

// 本机回环服务：只探 127.0.0.1 / [::1]，800ms 总时限，不发令牌。可选服务，没在听只作提示。
const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';

export async function checkLoopback(env = process.env, { probeHttp = null } = {}) {
  const comfyUrl = env.BEIMING_PAINT_LOCAL_URL?.trim() ? env.BEIMING_PAINT_LOCAL_URL : env.COMFY_URL;
  const comfy = await probeLoopbackEndpoint(comfyUrl, { defaultUrl: DEFAULT_COMFY_URL, pathname: '/system_stats', probeHttp });
  return [
    loopbackCheck('loopback.comfyui', '本机 ComfyUI（多视角贴图用，可选）', comfy, 'BEIMING_PAINT_LOCAL_URL',
      '要本机贴图时先启动 ComfyUI；不用它就设 BEIMING_PAINT_BACKEND=procedural 走程序化贴图'),
  ];
}

function loopbackCheck(id, title, p, envName, startFix) {
  const data = { probed: p.probed, reachable: p.reachable, endpoint: p.endpoint, statusCode: p.statusCode };
  if (!p.probed) return mk(id, title, { status: 'info', required: false, found: `${envName} 不是本机回环地址（${p.skipped}），没有探测`, data });
  if (!p.reachable) return mk(id, title, { status: 'info', required: false, found: `${p.endpoint} 没有服务在听`, fix: startFix, data });
  return mk(id, title, { status: 'pass', required: false, found: `${p.endpoint} 在线（HTTP ${p.statusCode}）`, data });
}

export { isInstalledPackage, isPackaged, resolvePackageJson, venvPython, os };
