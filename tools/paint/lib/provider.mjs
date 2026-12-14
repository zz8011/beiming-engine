// 北冥工具 · 逐视角绘制 RGBA，输入按从上到下的像素顺序排列。
// 工作流用 {{image}}、{{mask}}、{{ref}} 引用条件图，用 {{prompt}}、{{negative}}、
// {{seed}}、{{width}}、{{height}} 引用绘制参数。整个值是占位符时保留参数类型。
import http from 'node:http';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { clamp, hashi } from '../../../engine/core/math.js';
import { CliError, sha256 } from '../../../core/foundation/cli.mjs';
import { decodePng, encodePng, PngError } from '../../../core/foundation/png.mjs';

export const DEFAULT_LOCAL_URL = 'http://127.0.0.1:8188';
export const BACKENDS = Object.freeze(['procedural', 'comfyui']);
export const PLACEHOLDERS = Object.freeze(['image', 'mask', 'ref', 'prompt', 'negative', 'seed', 'width', 'height']);

const settings = Object.freeze({
  sun: Object.freeze([0.45, 0.78, 0.43]),
  clayBase: 0.30, clayGain: 0.60, shadeBase: 0.55, shadeGain: 0.45, grain: 0.16,
  palette: Object.freeze([
    [176, 142, 112], [150, 158, 166], [122, 138, 96], [184, 120, 92],
    [204, 188, 156], [96, 104, 120], [168, 96, 72], [136, 160, 176],
  ].map(Object.freeze)),
  pollMs: 500, probeMs: 5000, minTimeout: 1000, maxTimeout: 3600000,
  bodyChars: 200, clientId: 'beiming-paint',
});
// 本模块专用、不带代理选项：进程开了环境代理时，回环请求也直连，条件图和提示词不外发。
const agent = new http.Agent();
const sunLength = Math.hypot(...settings.sun);
const [lx, ly, lz] = settings.sun.map(value => value / sunLength);

export function resolveLocalUrl(raw) {
  const invalid = message => new CliError('usage.paint-local-url', message, {
    hint: '写成 http://127.0.0.1:<端口> 或 http://[::1]:<端口>',
  });
  if (typeof raw !== 'string' || !raw.trim()) throw invalid('本地出图服务地址不能为空');
  let url;
  try { url = new URL(raw.trim()); }
  catch { throw invalid(`本地出图服务地址不是合法的网址：${raw}`); }
  if (url.protocol !== 'http:') throw invalid(`本地出图服务只支持 http://（收到 ${url.protocol}）`);
  // href 保留空查询串和空片段的分隔符，search 和 hash 会将它们隐藏。
  if (url.username || url.password || /[?#]/.test(url.href)) {
    throw invalid('本地出图服务地址里不能带用户名、密码、查询串或井号片段');
  }
  if (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') {
    throw invalid(`本地出图服务只允许回环地址字面量 127.0.0.1 或 [::1]，不接受主机名（包括 localhost）：${url.hostname}`);
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function sunlight(nrm, j) {
  return Math.max(0, nrm[j] * lx + nrm[j + 1] * ly + nrm[j + 2] * lz);
}

export function buildConditioning({ width, height, nrm, label }) {
  const mask = new Uint8Array(width * height);
  const clay = new Uint8Array(mask.length * 4).fill(255);
  for (let i = 0; i < mask.length; i++) {
    if (label[i] === 0) continue;
    const gray = Math.round(255 * (settings.clayBase + settings.clayGain * sunlight(nrm, 3 * i)));
    clay[4 * i] = clay[4 * i + 1] = clay[4 * i + 2] = gray;
    mask[i] = 255;
  }
  return { clay, mask };
}

export function proceduralPaint({ width, height, pos, nrm, label }, { seed, cell }) {
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    if (label[i] === 0) continue;
    const j = i * 3;
    const paletteIndex = Math.floor(hashi(Math.imul(label[i], 0x9E3779B1) ^ seed) * settings.palette.length);
    const base = settings.palette[paletteIndex];
    const qx = Math.floor(pos[j] / cell);
    const qy = Math.floor(pos[j + 1] / cell);
    const qz = Math.floor(pos[j + 2] / cell);
    const hash = Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791) ^ seed;
    const grain = (hashi(hash) - 0.5) * settings.grain;
    const shade = settings.shadeBase + settings.shadeGain * sunlight(nrm, j);
    for (let c = 0; c < 3; c++) rgba[4 * i + c] = Math.round(clamp(base[c] * shade * (1 + grain), 0, 255));
    rgba[4 * i + 3] = 255;
  }
  return rgba;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.length > 0;
const workflowError = message => new CliError('contract.paint-workflow', message, {
  hint: '在 ComfyUI 里用「导出（API）」得到的 JSON；占位符见本模块开头的说明',
});

export function fillWorkflow(template, vars) {
  const nodes = isObject(template) ? Object.values(template) : [];
  if (!nodes.length || nodes.some(node => !isObject(node) || typeof node.class_type !== 'string' || !isObject(node.inputs))) {
    throw workflowError('工作流不是 ComfyUI 的 API 格式：顶层要是「节点号 → { class_type, inputs }」');
  }
  const used = new Set();
  function lookup(token, name) {
    if (!PLACEHOLDERS.includes(name)) {
      throw workflowError(`工作流里有不认识的占位符 ${token}（可用：${PLACEHOLDERS.join('、')}）`);
    }
    used.add(name);
    return vars[name];
  }
  function fill(value) {
    if (Array.isArray(value)) return value.map(fill);
    if (isObject(value)) return Object.fromEntries(Object.keys(value).map(key => [key, fill(value[key])]));
    if (typeof value !== 'string') return value;
    const whole = /^\{\{([a-zA-Z_]+)\}\}$/.exec(value);
    if (whole) return lookup(whole[0], whole[1]);
    return value.replace(/\{\{([a-zA-Z_]+)\}\}/g, (token, name) => String(lookup(token, name)));
  }
  const graph = fill(template);
  for (const name of ['image', 'prompt']) {
    if (!used.has(name)) throw workflowError(`工作流里没有用到 {{${name}}}：出的图会和这个视角无关`);
  }
  return graph;
}

async function localOperation(url, caller, ms, phase, run) {
  caller?.throwIfAborted();
  const timer = AbortSignal.timeout(ms);
  const signal = caller ? AbortSignal.any([caller, timer]) : timer;
  const operation = { request, signal, id: null };

  async function request(path, { method = 'GET', headers = {}, body } = {}, format = 'json') {
    const target = `${method} ${path}`;
    try {
      const response = await new Promise((resolve, reject) => {
        const length = body === undefined ? {} : { 'content-length': Buffer.byteLength(body) };
        const req = http.request(url + path, { method, headers: { ...headers, ...length }, agent, signal }, resolve);
        req.on('error', reject);
        req.end(body);
      });
      const bytes = await buffer(response);
      const status = response.statusCode;
      if (status >= 300 && status < 400) {
        throw new CliError('contract.paint-redirect', `本地出图服务 ${target} 返回了重定向，按规定不跟随`, {
          hint: '把 --local-url 写成服务的最终地址',
        });
      }
      if (status < 200 || status >= 300) {
        const excerpt = [...bytes.toString('utf8')].slice(0, settings.bodyChars).join('');
        throw new CliError('failure.paint-http', `本地出图服务 ${target} 返回 HTTP ${status}：${excerpt}`);
      }
      if (format === 'png') return new Uint8Array(bytes);
      return JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CliError) throw error;
      if (error instanceof SyntaxError) {
        throw new CliError('failure.paint-protocol', `本地出图服务 ${target} 的回应不是 JSON`);
      }
      const { code, message } = error;
      if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(code)) {
        throw new CliError('env.paint-local-down', `连不上本地出图服务 ${url}（${code}）`, {
          hint: '先启动本机的 ComfyUI，或改用 --backend procedural',
        });
      }
      throw new CliError('failure.paint-request', `请求本地出图服务失败：${message}`);
    }
  }
  try {
    return await run(operation);
  } catch (error) {
    caller?.throwIfAborted();
    if (timer.aborted) {
      const task = operation.id === null ? '' : `（任务 ${operation.id}）`;
      const action = phase === 'probe' ? '探活' : '等出图';
      throw new CliError(`timeout.paint-${phase}`, `${action}超过 ${Math.ceil(ms / 1000)} 秒${task}`, { hint: '加大 --timeout-ms' });
    }
    throw error;
  }
}

// 文件名带内容摘要：同名必同内容，别的会话用同一标签覆盖也不会换掉排队任务要读的图。
async function upload(request, prefix, width, height, data, channels) {
  const form = new FormData();
  let png;
  try { png = encodePng({ width, height, data, channels }); }
  catch (error) {
    if (!(error instanceof PngError)) throw error;
    throw new CliError('contract.paint-image', `条件图不能编码为 PNG：${error.message}`);
  }
  form.append('image', new Blob([png], { type: 'image/png' }), `${prefix}-${sha256(png).slice(0, 16)}.png`);
  form.append('overwrite', 'true');
  form.append('type', 'input');
  const multipart = new Response(form);
  const body = Buffer.from(await multipart.arrayBuffer());
  const headers = { 'content-type': multipart.headers.get('content-type') };
  const result = await request('/upload/image', { method: 'POST', headers, body });
  if (!nonempty(result?.name)) throw new CliError('failure.paint-protocol', '本地出图服务上传图片后没有回文件名');
  return nonempty(result.subfolder) ? result.subfolder + '/' + result.name : result.name;
}

function nodeOrder(a, b) {
  const numericA = /^\d+$/.test(a), numericB = /^\d+$/.test(b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  if (numericA) {
    const diff = BigInt(a) - BigInt(b);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  // 按码点比较，补充平面字符不会因 UTF-16 代理对而提前。
  let j = 0;
  for (const char of a) {
    if (j === b.length) return 1;
    const diff = char.codePointAt(0) - b.codePointAt(j);
    if (diff) return diff;
    j += char.length;
  }
  return j - b.length;
}

async function paintView(operation, workflow, { tag, screen, ref, prompt, negative, seed }) {
  const { request, signal } = operation;
  const { width, height } = screen;
  const { clay, mask } = buildConditioning(screen);
  const image = await upload(request, tag + '-clay', width, height, clay, 4);
  const maskName = await upload(request, tag + '-mask', width, height, mask, 1);
  const refName = ref ? await upload(request, tag + '-ref', ref.width, ref.height, ref.rgba, 4) : image;
  const graph = fillWorkflow(workflow, { image, mask: maskName, ref: refName, prompt, negative, seed, width, height });
  const queued = await request('/prompt', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: settings.clientId }),
  });
  if (isObject(queued?.node_errors)) {
    const [node] = Object.keys(queued.node_errors);
    if (node !== undefined) throw workflowError(`工作流的节点 ${node} 报错`);
  }
  const id = queued?.prompt_id;
  if (!nonempty(id)) throw new CliError('failure.paint-protocol', '本地出图服务排队后没有回任务号');
  operation.id = id;
  for (;;) {
    const history = await request('/history/' + encodeURIComponent(id));
    const entry = history?.[id];
    if (entry?.status?.status_str === 'error') {
      throw new CliError('failure.paint-generate', `本地出图服务执行工作流失败（任务 ${id}）`, {
        hint: '在 ComfyUI 的界面或日志里看这个任务的报错',
      });
    }
    const outputs = entry?.outputs ?? {};
    for (const key of Object.keys(outputs).sort(nodeOrder)) {
      const file = outputs[key]?.images?.[0];
      if (!nonempty(file?.filename)) continue;
      const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? '', type: file.type ?? 'output' });
      const bytes = await request('/view?' + query, undefined, 'png');
      let png;
      try { png = decodePng(bytes); }
      catch (error) {
        if (!(error instanceof PngError)) throw error;
        throw new CliError('failure.paint-protocol', `本地出图服务出的图不是能读的 PNG：${error.message}`);
      }
      if (png.width !== width || png.height !== height) {
        throw new CliError('contract.paint-image-size', `出的图是 ${png.width}×${png.height}，要的是 ${width}×${height}`, {
          hint: '工作流里的宽高用 {{width}}、{{height}}',
        });
      }
      return { rgba: png.data, requestId: 'comfyui:' + id };
    }
    if (entry?.status?.completed === true) throw workflowError('工作流跑完了但没有出图：要有一个保存图片的节点');
    await delay(settings.pollMs, undefined, { signal });
  }
}

export function createProvider({ backend, localUrl = DEFAULT_LOCAL_URL, workflow, timeoutMs = 600000 } = {}) {
  if (!BACKENDS.includes(backend)) {
    throw new CliError('usage.paint-backend', `不认识的出图后端 ${backend}（可用：${BACKENDS.join('、')}）`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < settings.minTimeout || timeoutMs > settings.maxTimeout) {
    throw new CliError('usage.paint-timeout', `每个视角的出图时限要是 1000–3600000 的整数毫秒（收到 ${timeoutMs}）`);
  }
  if (backend === 'procedural') {
    return Object.freeze({
      backend, url: null, aigc: false, unitUsd: 0,
      probe() { return { ok: true }; },
      paint(input, signal) {
        signal?.throwIfAborted();
        return { rgba: proceduralPaint(input.screen, input), requestId: 'procedural:' + input.seed };
      },
    });
  }
  const url = resolveLocalUrl(localUrl);
  if (workflow == null) {
    throw new CliError('env.paint-workflow', '用 comfyui 出图要给工作流文件', { hint: '--workflow <文件> 或设 BEIMING_PAINT_WORKFLOW' });
  }
  fillWorkflow(workflow, { image: 'x', mask: 'x', ref: 'x', prompt: 'x', negative: 'x', seed: 1, width: 1, height: 1 });
  return Object.freeze({
    backend, url, aigc: true, unitUsd: 0,
    probe(signal) {
      return localOperation(url, signal, Math.min(timeoutMs, settings.probeMs), 'probe', op => op.request('/system_stats'));
    },
    async paint(input, signal) {
      if (typeof input.tag !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.tag)) {
        throw new RangeError('tag 只能是 1–64 个字母、数字、下划线或连字符');
      }
      return localOperation(url, signal, timeoutMs, 'view', op => paintView(op, workflow, input));
    },
  });
}
