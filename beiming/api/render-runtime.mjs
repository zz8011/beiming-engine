// 八动词控制面的渲染装配：把 core 的出片流水线和 WebGPU 后端接到 createV4ControlPlane 留好的传入位
// （backends / runHandler / runActions / probeRenderer）。放在 beiming/ 而不在 core/：作品模块要按路径加载，
// 架构守卫不许 core 做这种动态 import。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attachEnvelope, invalid } from '../../core/api/errors-helper.mjs';
import { toFilmIr } from '../../core/api/server-helpers.mjs';
import { resolveSandboxPath } from '../../core/api/transport.mjs';
import { compile, preview, render } from '../../core/api/verbs.mjs';
import { registerBuiltinBackends, registerManifestBackend, verifyR3dD21Lock } from '../../core/backends/index.mjs';
import { processEnv } from '../../core/foundation/config.mjs';
import { CoreError } from '../../core/kernel/errors.mjs';
import { createRenderBackendRegistry } from '../../core/kernel/spi.mjs';
import { encodePng } from '../observe/sheet.mjs';
import { loadFilmModule, resolveFilmModule } from './film-module.mjs';
import { loadPlugins } from './plugins.mjs';
import { buildProbeMeta } from './probe-telemetry.mjs';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const unsupported = (message, at, received) => attachEnvelope(new CoreError({ code: 'CAPABILITY_UNSUPPORTED', path: at, received, expected: message, message }));

// 内置后端只登记真能出帧的；首项固定为 beiming-webgpu。beiming-r3d 仅在已安装通过校验的发版缓存或有效 R3D_BIN 时自动纳入。
export const BUILTIN_BACKENDS = Object.freeze(['beiming-webgpu']);
const R3D_LOCK_PATH = 'engine/native/runtime.lock.json';
const R3D_ENV_KEYS = Object.freeze(['BEIMING_R3D_BIN', 'R3D_BIN']);

function isR3dAvailable({ env = processEnv(), repoRoot, lockPath = R3D_LOCK_PATH, cacheDirs } = {}) {
  try {
    verifyR3dD21Lock({
      env,
      ...(repoRoot ? { repoRoot } : {}),
      lockPath,
      binaryEnvKeys: R3D_ENV_KEYS,
      ...(cacheDirs ? { cacheDirs } : {}),
      requireBinary: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** 出片用的后端登记表：内置后端（beiming-webgpu，及已验真的 beiming-r3d）和装上了的插件（loadPlugins 的结果）都按清单登记。 */
export function filmBackends(filmDir, plugins = [], opts = {}) {
  const env = opts.env ?? processEnv();
  const registry = createRenderBackendRegistry({ builtins: false });
  registerBuiltinBackends(registry, { only: BUILTIN_BACKENDS, loadModule: (modulePath) => loadFilmModule(filmDir, modulePath) });
  if (isR3dAvailable({ ...opts, env })) {
    registerBuiltinBackends(registry, {
      only: ['beiming-r3d'],
      env,
      ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
      lockPath: opts.lockPath ?? R3D_LOCK_PATH,
      binaryEnvKeys: R3D_ENV_KEYS,
      ...(opts.cacheDirs ? { cacheDirs: opts.cacheDirs } : {}),
      ...(filmDir ? { workDir: filmDir } : {}),
    });
  }
  for (const plugin of plugins) if (plugin.backend) registerManifestBackend(registry, plugin.manifest, plugin.backend);
  return registry;
}

async function prepare(doc, filmDir, plugins) {
  const backends = filmBackends(filmDir, plugins);
  const { plan } = compile(toFilmIr(doc), { backends });
  // 先把每个镜头的模块找齐再开显卡：缺文件、越界路径在这里就报，不等渲到一半。插件后端自己决定用不用 module，不在这里查。
  for (const shot of plan.shots) if (BUILTIN_BACKENDS.includes(shot.canonicalBackend)) await resolveFilmModule(filmDir, shot.module);
  return { plan, backends };
}

/** 连续多少帧一模一样，取最长的一段；画面卡住不动时这个数会很大。 */
const longestRun = (hashes) => hashes.reduce(([best, run], h, i) => { const n = h === hashes[i - 1] ? run + 1 : 1; return [Math.max(best, n), n]; }, [0, 0])[0];

/** run 的实现。目前只接通 render（见 RUN_ACTIONS），控制面按它在建作业之前拒掉别的动作。 */
export async function runHandler({ filmId, film, filmDir, jobId, signal, plugins = [] }) {
  const { plan, backends } = await prepare(film.doc, filmDir, plugins);
  // 文档是调用方给的：音轨只许读影片目录之内的文件。先查完再开显卡，越界路径不等渲到一半才报。
  for (const [i, track] of (plan.audioPlan?.tracks ?? []).entries()) await resolveSandboxPath(filmDir, track.path, { at: `/audio/tracks/${i}/path` });
  const dir = path.join(filmDir, 'artifacts', jobId);
  await fs.mkdir(dir, { recursive: true });
  const result = await render(plan, { backends, out: path.join(dir, 'master.mp4'), signal, transportSandboxed: true, sandboxRoot: filmDir });
  const hashes = result.frames.map((frame) => frame.sha256);
  await fs.writeFile(path.join(dir, 'frames.json'), `${JSON.stringify({ lockHash: plan.lockHash, frames: hashes })}\n`);
  const url = (name) => `/v1/films/${filmId}/artifacts/${jobId}/${name}`;
  return {
    ok: true, action: 'render', lockHash: plan.lockHash, size: plan.output.size, fps: plan.output.fps,
    frames: hashes.length, frameDigest: sha256(hashes.join('\n')), master: url('master.mp4'), frameHashes: url('frames.json'),
    distinctFrames: new Set(hashes).size, longestStill: longestRun(hashes), masterBytes: (await fs.stat(path.join(dir, 'master.mp4'))).size,
  };
}
export const RUN_ACTIONS = Object.freeze(['render']);

/** 试渲：真渲一帧，按 maxWidth 等比缩小，PNG 直接放在返回里（不写盘）。 */
export async function probeRenderer({ filmDir, shotId, channel = 'beauty', frame = 0, maxWidth = 960, doc, signal, plugins = [] }) {
  if (channel !== 'beauty') throw unsupported('试渲目前只接通了 beauty（成片画面）通道', '/channel', channel);
  const { plan, backends } = await prepare(doc, filmDir, plugins);
  const shot = plan.shots.find((s) => s.id === shotId);
  if (!shot) throw invalid(`这部片里的镜头：${plan.shots.map((s) => s.id).join('、')}`, '/shotId', shotId);
  if (!Number.isSafeInteger(frame) || frame < shot.in || frame >= shot.out) throw invalid(`整片帧号，镜头 ${shotId} 占 [${shot.in}, ${shot.out})`, '/frame', frame);
  if (!Number.isFinite(maxWidth) || maxWidth < 2) throw invalid('maxWidth 至少为 2', '/maxWidth', maxWidth);
  // 目标宽取不超过 maxWidth 的偶数（编码要求偶数边长），高按比例。
  const targetWidth = Math.max(2, 2 * Math.floor(Math.min(maxWidth, plan.output.size[0]) / 2));
  const { frames: [shotFrame] } = await preview(plan, { backends, at: [frame], scale: targetWidth / plan.output.size[0], signal, inspect: true });
  const { width, height, pixels, format } = shotFrame;
  if (format !== 'rgba8') throw unsupported('试渲目前只出 8 位 sRGB 画面（镜头 colorRef 用 srgb）', '/colorRef', format);
  const rgb = Buffer.alloc(width * height * 3);
  let flat = true;
  for (let i = 0, o = 0; i < pixels.length; i += 4, o += 3) {
    rgb[o] = pixels[i]; rgb[o + 1] = pixels[i + 1]; rgb[o + 2] = pixels[i + 2];
    if (flat && (pixels[i] !== pixels[0] || pixels[i + 1] !== pixels[1] || pixels[i + 2] !== pixels[2])) flat = false;
  }
  const meta = buildProbeMeta({ width, height, pixels, flat, telemetry: shotFrame.telemetry });
  // flat：整张图一个颜色。作品模块没画东西、相机对着空处时就是这样，调用方可以直接据此判空。
  return { format: 'png', width, height, channel, shotId, frame, sha256: shotFrame.sha256, flat, dataUrl: `data:image/png;base64,${encodePng({ width, height, rgb }).toString('base64')}`, meta };
}

/** 能力清单里的插件一行：不带本机目录（能力清单不回传宿主路径）。 */
const pluginRow = ({ id, version, kind, license, backendId, status, statusText, reason }) => ({ id, version, kind, license, backendId, status, statusText, reason });

/**
 * 递给 createV4ControlPlane / createV4McpServer / runMcpConnect({ serverOpts }) 的传入项。
 * plugins 是 loadPlugins 的结果：装上的后端进登记表，每个插件的状态进能力清单。
 */
export const createV4Runtime = ({ plugins = [] } = {}) => Object.defineProperty({
  backends: filmBackends(null, plugins),
  plugins: plugins.map(pluginRow),
  runHandler: (ctx) => runHandler({ ...ctx, plugins }),
  runActions: RUN_ACTIONS,
  probeRenderer: (ctx) => probeRenderer({ ...ctx, plugins }),
}, 'loadedPlugins', { value: plugins }); // 不可枚举：展开传给控制面时不带上，命令行直接出片时拿来建登记表

/** 启动时用：读 <home>/plugins.json 装载插件，装不上的每个在标准错误输出打一行。 */
export async function loadV4Runtime({ home, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const plugins = home ? await loadPlugins(home, { takenIds: BUILTIN_BACKENDS }) : [];
  for (const p of plugins) if (p.status !== 'available') log(`beiming：插件 ${p.id} 没有装载（${p.statusText}）：${p.reason}`);
  return createV4Runtime({ plugins });
}
