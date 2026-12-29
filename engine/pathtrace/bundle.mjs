#!/usr/bin/env node
// 北冥引擎 · 光追场景打包与元数据探针（D 路线 · 北冥光追，决定 D13）
//
// 职责：将作品目录中的 scene.ts 与光追运行时缓存内的 @threert/scene、@threert/gameplay 及本仓库的
// engine/pathtrace 模块打包为单文件自包含 QuickJS 场景包（work/scene.bundle.js），并在 Node 隔离沙箱
// 中执行无状态探针（probeFilm），导出统一格式的 events.json、timeline.json 与 work/texts.json。
// 优先使用运行时缓存 sdk/node_modules 中的 esbuild 插件打包（兼容导入 engine/pathtrace/index.js 或 index.ts）；
// 在无 esbuild 的最小环境（如 CI 单元测试）下自动回退至内置轻量类型擦除打包器，兼容全部 Node 22.0+ 版本。
//
// 导出接口：
//   bundlePathtraceFilm({ filmDir, entry, outBundle, probeOut, film, width, height, fps, sdkDir, titleFont, env }?)
//     -> Promise<{ bundlePath, bundleSha256, eventsPath, timelinePath, textsPath, frameCount, fps, width, height, probe }>
//     titleFont = { file }：给了就把 film.title 画成字形贴图送进场景（title.mjs），作品工厂函数从 title 参数拿到；
//       字族与字重取 film.json 的 fonts 第一项，也可以一并写在 titleFont 里
//
//   dropUnreadSampling(bundlePath, frames)
//     -> Promise<{ code, fromStart }>：code 是交给渲染程序的场景包代码，去掉了渲 frames 这些帧时场景代码没读过的采样数；
//       fromStart 为真时这部片的画面依赖前面的帧，渲任何一帧都要从第 0 帧按顺序跑过来
//   inspectScene(bundlePath)
//     -> Promise<{ fromStart, broken, noEffect, posts, slow }>：broken 是场景代码跑不通；slow 是一帧里算太久的；同一份假引擎把整片跑一遍认出来的事；noEffect 是渲染程序没照写的画的场景设置
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
/* global process, Buffer */

import fs from 'node:fs';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { setImmediate as promiseJobs } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { CliError, EXIT_MEANING, defineCommand, isMain, runCli, sha256 } from '../../core/foundation/cli.mjs';
import { filmForPicture, readFilmDocument } from '../../core/foundation/film-json.mjs';
import { legacyEvents, legacyTimeline, timingOf } from '../production/timeline.js';
import { noEffectInModels, noEffectInPost, noEffectInScene, noEffectNotes } from './no-effect.mjs';
import { resolvePathtrace } from './runtime.mjs';
import { packTitle, renderTitle, titleText } from './title.mjs';

const { createRequire } = nodeModule;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const posix = p => p.split(path.sep).join('/');
const repoRel = p => {
  const r = posix(path.relative(REPO_ROOT, p));
  return (!r.startsWith('..') && !path.isAbsolute(r)) ? (r || '.') : posix(path.basename(p));
};

let tmpSeq = 0;

function writeAtomic(targetPath, contents) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${++tmpSeq}`);
  try {
    fs.writeFileSync(tmp, contents);
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 已清理 */ }
    throw err;
  }
}

function resolveSdkPackageEntry(sdkDir, pkgShortName) {
  const pkgRoot = path.join(sdkDir, 'packages', pkgShortName);
  const candidates = [
    path.join(pkgRoot, 'src', 'index.ts'),
    path.join(pkgRoot, 'src', 'index.js'),
    path.join(pkgRoot, 'src', 'index.mjs'),
    path.join(pkgRoot, 'index.ts'),
    path.join(pkgRoot, 'index.js'),
    path.join(pkgRoot, 'index.mjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function loadEsbuild(sdkDir) {
  const searchAnchors = [];
  if (sdkDir && fs.existsSync(path.join(sdkDir, 'package.json'))) {
    searchAnchors.push(path.join(sdkDir, 'package.json'));
  }
  searchAnchors.push(import.meta.url);
  for (const anchor of searchAnchors) {
    try {
      const req = createRequire(anchor);
      return req('esbuild');
    } catch {
      // 继续尝试下一个候选或使用内置打包器
    }
  }
  return null;
}

function makeEsbuildSdkPlugin(sdkDir, presetsDir) {
  const map = new Map([
    ['@threert/scene', resolveSdkPackageEntry(sdkDir, 'scene')],
    ['@threert/gameplay', resolveSdkPackageEntry(sdkDir, 'gameplay')],
  ]);
  const fallbackPresets = presetsDir || path.resolve(sdkDir, '..', 'presets');
  return {
    name: 'beiming-pathtrace-sdk',
    setup(build) {
      build.onResolve({ filter: /^@threert\/(scene|gameplay)$/ }, args => {
        const hit = map.get(args.path);
        if (!hit) {
          return {
            errors: [{
              text: `未在光追 SDK 目录中找到 ${args.path}（已查找 packages/${args.path.split('/')[1]}/src/index.ts）`,
            }],
          };
        }
        return { path: hit };
      });
      // 兼容作品 scene.ts 导入 ../../engine/pathtrace/index.js 或历史写法 ../../engine/pathtrace/index.ts
      build.onResolve({ filter: /(?:^|\/)engine\/pathtrace\/(index|camera|hud)(?:\.(?:ts|js))?$/ }, args => {
        const m = /(?:^|\/)engine\/pathtrace\/(index|camera|hud)(?:\.(?:ts|js))?$/.exec(args.path);
        const direct = path.resolve(args.resolveDir, args.path);
        if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return { path: direct };
        if (direct.endsWith('.ts')) {
          const asJs = `${direct.slice(0, -3)}.js`;
          if (fs.existsSync(asJs) && fs.statSync(asJs).isFile()) return { path: asJs };
        }
        if (m) {
          const canonical = path.join(HERE, `${m[1]}.js`);
          if (fs.existsSync(canonical)) return { path: canonical };
        }
        return null;
      });
      build.onResolve({ filter: /(?:^|\/)presets\/[^/]+\.json$/ }, args => {
        const direct = path.resolve(args.resolveDir, args.path);
        if (fs.existsSync(direct)) return { path: direct };
        const byCache = path.join(fallbackPresets, path.basename(args.path));
        if (fs.existsSync(byCache)) return { path: byCache };
        return null;
      });
    },
  };
}

function resolveModuleFile(specifier, fromDir, sdkDir) {
  if (specifier === '@threert/scene') {
    const hit = resolveSdkPackageEntry(sdkDir, 'scene');
    if (hit) return hit;
    throw new CliError('env.pathtrace-sdk-missing', '光追 SDK 缺少 @threert/scene', '请确认缓存目录包含 sdk/packages/scene');
  }
  if (specifier === '@threert/gameplay') {
    const hit = resolveSdkPackageEntry(sdkDir, 'gameplay');
    if (hit) return hit;
    throw new CliError('env.pathtrace-sdk-missing', '光追 SDK 缺少 @threert/gameplay', '请确认缓存目录包含 sdk/packages/gameplay');
  }
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    const base = path.resolve(fromDir, specifier);
    const candidates = [base];
    if (base.endsWith('.ts')) candidates.push(`${base.slice(0, -3)}.js`, `${base.slice(0, -3)}.mjs`);
    if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.mjs`);
    candidates.push(
      `${base}.ts`,
      `${base}.js`,
      `${base}.mjs`,
      path.join(base, 'index.js'),
      path.join(base, 'index.ts'),
      path.join(base, 'index.mjs'),
    );
    const engineMatch = /(?:^|[\\/])engine[\\/]pathtrace[\\/](index|camera|hud)(?:\.(?:ts|js))?$/.exec(base);
    if (engineMatch) candidates.push(path.join(HERE, `${engineMatch[1]}.js`));
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    }
    throw new CliError('contract.pathtrace-import', `无法解析场景模块引用：${specifier}`, '检查 scene.ts 中的相对路径拼写');
  }
  if (sdkDir) {
    const nmPkg = path.join(sdkDir, 'node_modules', specifier);
    const pj = path.join(nmPkg, 'package.json');
    if (fs.existsSync(pj)) {
      const meta = JSON.parse(fs.readFileSync(pj, 'utf8'));
      const entry = typeof meta.module === 'string' ? meta.module
        : typeof meta.main === 'string' ? meta.main : 'index.js';
      const resolved = path.resolve(nmPkg, entry);
      if (fs.existsSync(resolved)) return resolved;
    }
  }
  throw new CliError('contract.pathtrace-import', `不支持的裸模块导入：${specifier}`, '场景代码仅导入 @threert/scene、engine/pathtrace 或作品内相对模块');
}

function parseNamedBindings(clause) {
  return clause
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(part => {
      const cleaned = part.replace(/^type\s+/, '').trim();
      const m = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      return m ? { imported: m[1], local: m[2], typeOnly: /^type\s+/.test(part) } : { imported: cleaned, local: cleaned, typeOnly: /^type\s+/.test(part) };
    })
    .filter(b => !b.typeOnly && b.imported);
}

/** 兼容 Node 22.0–22.5（尚未内置 nodeModule.stripTypeScriptTypes）的最小 TS 擦除退路。 */
function stripTypesFallback(source) {
  return source
    .replace(/(^|\n)[ \t]*export\s+(?:interface|type)\s+[A-Za-z_$][\w$]*[\s\S]*?(?=\n(?:export|import|function|class|const|let|var|$))/g, '$1')
    .replace(/(^|\n)[ \t]*(?:interface|type)\s+[A-Za-z_$][\w$]*[\s\S]*?(?=\n(?:export|import|function|class|const|let|var|$))/g, '$1')
    .replace(/\(([^()]*?)\s+as\s+[^()]+\)/g, '($1)')
    .replace(/\b(function\s+[A-Za-z_$][\w$]*)\s*<[^>()]+>\s*\(/g, '$1(')
    .replace(/(\b(?:constructor|set|[A-Za-z_$][\w$]*)\s*\([^)]*\))\s*:\s*[A-Za-z_$][\w$<>[\]|&\s,]*(\s*\{)/g, '$1$2')
    .replace(/([,(]\s*[A-Za-z_$][\w$]*\??)\s*:\s*[A-Za-z_$][\w$<>[\]|&]*(?=\s*(?:=|,|\)))/g, '$1')
    .replace(/(;\s*|\{\s*|\n[ \t]*)([A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$<>[\]|&]*\s*(?==|;)/g, '$1$2 ');
}

function stripTsSource(rawSource, filename) {
  if (typeof nodeModule.stripTypeScriptTypes === 'function') {
    return nodeModule.stripTypeScriptTypes(rawSource, { mode: 'strip', sourceUrl: filename });
  }
  return stripTypesFallback(rawSource);
}

/**
 * 零外部依赖的内置轻量打包器（当运行环境未安装 esbuild 时用于测试或最小构建）：
 * 先擦除 TS 类型，再将静态 ESM 依赖图编译为单文件 IIFE。
 */
function bundleWithBuiltinStripper(virtualEntryCode, entryResolveDir, sdkDir) {
  const idByPath = new Map();
  const modules = [];
  let depVarSeq = 0;

  function visitModule(absPath, rawSource, fromDir) {
    if (idByPath.has(absPath)) return idByPath.get(absPath);
    const id = modules.length;
    idByPath.set(absPath, id);
    modules.push({ id, code: '' });

    let js = absPath.endsWith('.ts')
      ? stripTsSource(rawSource, path.basename(absPath))
      : rawSource;

    const depId = spec => {
      const target = resolveModuleFile(spec, fromDir, sdkDir);
      return visitModule(target, fs.readFileSync(target, 'utf8'), path.dirname(target));
    };

    // 1. import 语句重写（静态顶层 ESM 导入）
    js = js.replace(
      /(^|\n)[ \t]*import\s+(?:type\s+[^;]*?from\s+(['"])([^'"]+)\2|([\s\S]*?)\s+from\s+(['"])([^'"]+)\5|(['"])([^'"]+)\7)[ \t]*;?/g,
      (full, lead, _qType, typeSpec, clause, _qFrom, fromSpec, _qBare, bareSpec) => {
        if (typeSpec) return `${lead}`;
        if (bareSpec) {
          const targetId = depId(bareSpec);
          return `${lead}__req(${targetId});`;
        }
        const spec = fromSpec;
        const targetId = depId(spec);
        const trimmed = clause.trim();
        const tmp = `__dep_${++depVarSeq}`;
        if (trimmed.startsWith('*')) {
          const nsMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
          if (nsMatch) return `${lead}const ${nsMatch[1]} = __req(${targetId});`;
        }
        if (trimmed.startsWith('{')) {
          const bindings = parseNamedBindings(trimmed.slice(1, -1));
          if (!bindings.length) return `${lead}__req(${targetId});`;
          const destruct = bindings.map(b => (b.imported === b.local ? b.imported : `${b.imported}: ${b.local}`)).join(', ');
          return `${lead}const { ${destruct} } = __req(${targetId});`;
        }
        const splitIdx = trimmed.indexOf(',');
        if (splitIdx > 0) {
          const defName = trimmed.slice(0, splitIdx).trim();
          const namedPart = trimmed.slice(splitIdx + 1).trim();
          const lines = [`const ${tmp} = __req(${targetId});`, `const ${defName} = ${tmp}.default;`];
          if (namedPart.startsWith('{')) {
            const bindings = parseNamedBindings(namedPart.slice(1, -1));
            if (bindings.length) {
              const destruct = bindings.map(b => (b.imported === b.local ? b.imported : `${b.imported}: ${b.local}`)).join(', ');
              lines.push(`const { ${destruct} } = ${tmp};`);
            }
          }
          return `${lead}${lines.join(' ')}`;
        }
        return `${lead}const ${trimmed} = __req(${targetId}).default;`;
      },
    );

    // 2. export * / export { ... } from '...' 重写
    js = js.replace(/(^|\n)[ \t]*export\s+\*\s+from\s+(['"])([^'"]+)\2[ \t]*;?/g, (_m, lead, _q, spec) => {
      const targetId = depId(spec);
      return `${lead}__reexport(__exports, __req(${targetId}));`;
    });
    js = js.replace(/(^|\n)[ \t]*export\s+\{([^}]*)\}\s+from\s+(['"])([^'"]+)\3[ \t]*;?/g, (_m, lead, body, _q, spec) => {
      const bindings = parseNamedBindings(body);
      if (!bindings.length) return `${lead}`;
      const targetId = depId(spec);
      const tmp = `__re_${++depVarSeq}`;
      const props = bindings
        .map(b => `Object.defineProperty(__exports, ${JSON.stringify(b.local)}, { enumerable: true, get: () => ${tmp}[${JSON.stringify(b.imported)}] });`)
        .join(' ');
      return `${lead}{ const ${tmp} = __req(${targetId}); ${props} }`;
    });

    // 3. 本地 export 语句重写
    const localExports = [];
    js = js.replace(/(^|\n)[ \t]*export\s+\{([^}]*)\}[ \t]*;?/g, (_m, lead, body) => {
      const bindings = parseNamedBindings(body);
      for (const b of bindings) localExports.push(b);
      return `${lead}`;
    });
    js = js.replace(/(^|\n)[ \t]*export\s+default\s+/g, '$1__exports.default = ');
    js = js.replace(/(^|\n)[ \t]*export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/g, (_m, lead, kw, name) => {
      localExports.push({ imported: name, local: name });
      return `${lead}${kw} ${name}`;
    });
    js = js.replace(/(^|\n)[ \t]*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/g, (_m, lead, kw, name) => {
      localExports.push({ imported: name, local: name });
      return `${lead}${kw} ${name}`;
    });

    const tail = localExports
      .map(b => `Object.defineProperty(__exports, ${JSON.stringify(b.local)}, { enumerable: true, configurable: true, get: () => ${b.imported} });`)
      .join('\n');
    modules[id].code = `${js}\n${tail}`;
    return id;
  }

  const entryId = visitModule('__beiming_pathtrace_entry__.ts', virtualEntryCode, entryResolveDir);
  const table = modules
    .map(m => `  ${m.id}: function(__exports, __req, __reexport) {\n${m.code}\n  }`)
    .join(',\n');

  return [
    '(() => {',
    '  const __cache = Object.create(null);',
    '  function __reexport(dst, src) {',
    '    for (const k of Object.keys(src)) {',
    '      if (k === "default" || Object.prototype.hasOwnProperty.call(dst, k)) continue;',
    '      Object.defineProperty(dst, k, { enumerable: true, configurable: true, get: () => src[k] });',
    '    }',
    '  }',
    '  const __modules = {',
    table,
    '  };',
    '  function __req(id) {',
    '    if (__cache[id]) return __cache[id].exports;',
    '    const m = { exports: {} };',
    '    __cache[id] = m;',
    '    __modules[id](m.exports, __req, __reexport);',
    '    return m.exports;',
    '  }',
    `  __req(${entryId});`,
    '})();',
    '',
  ].join('\n');
}

function assertSupportedPathtraceOverlay(film) {
  const overlay = film?.pathtrace?.overlay;
  if (overlay === undefined || overlay === null || overlay === '' || overlay === 'none') return;
  const message = overlay === 'page'
    ? 'pathtrace.overlay = "page"（封装前叠合透明页面字幕层）尚未实现；当前仅支持 "none"（纯三维直出），请将 film.json 中的 pathtrace.overlay 设为 "none"（改用三维微晶 HUD）或省略该字段。'
    : `pathtrace.overlay 不支持 ${JSON.stringify(overlay)}；当前仅支持 "none"（透明页面字幕层叠合尚未实现）。`;
  throw new CliError(
    'contract.pathtrace-overlay-unsupported',
    message,
    '将 film.json 中的 pathtrace.overlay 设为 "none" 或删除该字段',
  );
}

function normalizeFilmForBundle(rawFilm, overrides = {}) {
  const base = rawFilm && typeof rawFilm === 'object' ? structuredClone(filmForPicture(rawFilm)) : {};
  const tm = (() => {
    try {
      return timingOf(base);
    } catch {
      const fps = Math.max(1, Math.trunc(overrides.fps ?? base.output?.fps ?? base.fps ?? 24));
      const frameCount = Math.max(
        1,
        Math.trunc(
          base.output?.frameCount
          ?? (typeof base.dur === 'number' && base.dur > 0 ? Math.round(base.dur * fps) : fps),
        ),
      );
      return {
        fps,
        frameCount,
        width: overrides.width ?? base.output?.width ?? base.size?.[0] ?? 1920,
        height: overrides.height ?? base.output?.height ?? base.size?.[1] ?? 1080,
        shots: Array.isArray(base.shots) && base.shots.length ? base.shots : [{ id: 'S01', in: 0, out: frameCount }],
      };
    }
  })();

  const width = Math.max(2, Math.trunc(overrides.width ?? tm.width ?? 1920));
  const height = Math.max(2, Math.trunc(overrides.height ?? tm.height ?? 1080));
  const fps = Math.max(1, Math.trunc(overrides.fps ?? tm.fps ?? 24));
  const frameCount = Math.max(1, Math.trunc(tm.frameCount));
  const shots = Array.isArray(tm.shots) && tm.shots.length
    ? tm.shots.map(s => ({ ...s, in: s.in, out: s.out }))
    : [{ id: 'S01', in: 0, out: frameCount }];

  return {
    ...base,
    schemaVersion: 2,
    output: {
      ...(base.output ?? {}),
      width,
      height,
      fps,
      frameCount,
    },
    shots,
    events: Array.isArray(base.events) ? base.events : [],
  };
}

function createSandbox(logs = []) {
  const sandbox = {
    console: {
      log: (...a) => logs.push(a.map(String).join(' ')),
      info: (...a) => logs.push(a.map(String).join(' ')),
      warn: (...a) => logs.push(a.map(String).join(' ')),
      error: (...a) => logs.push(a.map(String).join(' ')),
      debug: () => {},
    },
    performance: { now: () => 0 },
    structuredClone: v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v))),
    TextEncoder,
    TextDecoder,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    RegExp,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    JSON,
    Date,
    Promise,
    Proxy,
    Reflect,
    ArrayBuffer,
    DataView,
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
  };
  sandbox.globalThis = sandbox;
  return sandbox;
}

// 采样数只决定一帧渲多少遍，由渲染任务逐帧给（tools/film/lib/pathtrace-steps.mjs 的 sppForFrame），本身不决定画什么
const SAMPLING_FIELDS = ['spp', 'animaticSpp', 'shotSpp'];

/** 包住 film.pathtrace，把场景代码碰过的字段记进 seen：直接读、问有没有、整份枚举（展开、JSON.stringify）都算。 */
function watchReads(pathtrace, seen) {
  return new Proxy(pathtrace, {
    get(target, key) { seen.add(key); return target[key]; },
    has(target, key) { seen.add(key); return key in target; },
    getOwnPropertyDescriptor(target, key) { seen.add(key); return Reflect.getOwnPropertyDescriptor(target, key); },
    ownKeys(target) { SAMPLING_FIELDS.forEach(key => seen.add(key)); return Reflect.ownKeys(target); },
  });
}

// 首行是 globalThis.__BEIMING_FILM_BOOT__ = {…};
function splitBoot(code) {
  const start = code.indexOf('{'), end = code.indexOf(';\n');
  return { start, end, readBoot: () => JSON.parse(code.slice(start, end)) };
}

/**
 * 照渲染的走法打开场景包：引擎换成只收指令的假引擎（onCall 看得见每一条），跑完 setup。
 * onSetup 收场景代码 setup 交出来的 { scene, camera }：交给渲染程序那一步出错时也已经收到。返回 frame(帧号, hideTexts) 跑一帧；不是场景包返回 null。
 */
async function openScene(bundlePath, code, end, boot, onCall, logs, onSetup) {
  const sandbox = createSandbox(logs);
  sandbox.__BEIMING_FILM_BOOT__ = boot;
  sandbox.__engine = new Proxy({}, {
    // physics 要回话，查询和指令都回 "null"；physicsPoses 回空，场景库就当位置还没动
    get: (_, method) => (...args) => { onCall(method, args); return method === 'physicsPoses' ? undefined : 'null'; },
  });
  vm.runInNewContext(code.slice(end + 2), sandbox, { filename: bundlePath, timeout: 60000 });
  const host = sandbox.__threert, mod = sandbox.__BEIMING_PT_MOD__;
  if (!host) return null;
  if (typeof mod?.setup === 'function') {
    const { setup } = mod;
    mod.setup = (...args) => { const built = setup.apply(mod, args); onSetup?.(built); return built; };
  }
  // 渲染程序每进一次场景代码，都接着跑完 Promise 回调、再交一次场景
  const enter = async (method, ...args) => { host[method](...args); await promiseJobs(); host.sync(); };
  await enter('setup', boot.film.id, boot.film.pathtrace?.seed);
  return {
    // 返回后一遍算了多少毫秒：渲染程序每帧把场景代码跑两遍，前一遍给 1 秒，只有后一遍限 50 毫秒。机器忙时会被系统打断，那段不算，所以也看处理器时间
    async frame(frame, hideTexts = false) {
      await enter('setState', JSON.stringify({ frame, hideTexts }), frame);
      const t0 = performance.now(), cpu0 = process.cpuUsage();   // determinism-ok: 只量用时给 film check 提醒，不进画面
      await enter('seek', frame / boot.fps, 0);
      const { user, system } = process.cpuUsage(cpu0);
      return Math.min(performance.now() - t0, (user + system) / 1000);   // determinism-ok: 同上
    },
  };
}

// 按编号覆盖的指令：引擎里的样子 = 每个编号最后一次收到的值。前一组跟着物体走，后一组是物体引用的东西
const OBJECT_STATE = ['transform', 'visible', 'power', 'customData', 'sway', 'light', 'camera', 'animation', 'instances'];
const SHAPES = ['geometry', 'procedural', 'proceduralAsset'];
const OVERWRITES = new Set([...OBJECT_STATE, ...SHAPES, 'texture', 'densityGrid']);
// 场景库每帧例行问一遍的物理调用，和场景代码写了什么无关
const PHYSICS_ROUTINE = new Set(['hash', 'faults', 'joint_changes']);
// 位置这样的短数组写成数字：场景库拿 !== 看变没变，分不出 0 和 -0，按字节算哈希会当成不一样
const stable = value => JSON.stringify(value, (_, v) => (!ArrayBuffer.isView(v) ? v : v.length <= 16 ? Array.from(v) : sha256(Buffer.from(v.buffer, v.byteOffset, v.byteLength))));

/** 记下假引擎收到的指令：最后的样子（snapshot），和场景代码有没有做过离不开前面帧的事（armed 之后的才算）：
 *  只发生一次的动作（粒子出生、推一下），或者读物理推到哪了、碰没碰到（镜头跟拍、灯跟着走、落地才亮）。 */
function recorder() {
  const state = new Map(), rec = { armed: false, oneShot: false, posts: new Set() };
  // 每个物体的样子只存一个哈希；readers 记着哪几个物体用到了哪一项，那一项变了才重算它们：几千个物体的长片，一帧里动的只有几个
  const looks = new Map(), readers = new Map(), stale = new Set();
  let total = 0n, reading = null;
  const put = (key, value) => {
    if (typeof value === 'string' && state.get(key) === value) return;
    state.set(key, value);
    for (const id of readers.get(key) ?? []) stale.add(id);
  };
  const get = (method, id) => {
    const key = `${method}:${id}`;
    if (!readers.has(key)) readers.set(key, new Set());
    readers.get(key).add(reading);
    return state.get(key) ?? null;
  };
  rec.onCall = (method, [id, ...rest]) => {
    if (['particlesSpawn', 'gridSources', 'physicsPoses'].includes(method) || (method === 'physics' && !PHYSICS_ROUTINE.has(id))) rec.oneShot ||= rec.armed;
    else if (method === 'remove') put(`object:${id}`, null);
    else if (method === 'material') put(`material:${id}`, rest[0]);
    else if (method === 'object') {
      const { light = null, camera = null, animation = null, ...desc } = rest[0];
      put(`object:${id}`, desc);
      stale.add(id);
      // 新建的物体只在和默认值不同时才单独发这几项：先把默认值记上，「改过又改回来」才不会当成不一样
      const first = { visible: true, power: 1, customData: [0, 0, 0, 0], sway: null, light, camera, animation };
      for (const [key, value] of Object.entries(first)) put(`${key}:${id}`, stable([value]));
    } else if (method === 'environment' || method === 'settings') {
      state.set(method, stable(id));
      if (id?.overrides) rec.posts.add(stable(id.overrides));
    } else if (method === 'instances' || method === 'densityGrid') {
      // 这两条里的 null 表示「沿用原来的」
      const last = JSON.parse(state.get(`${method}:${id}`) ?? '[]');
      put(`${method}:${id}`, stable(rest.map((v, i) => (v === null ? last[i] ?? null : stable(v)))));
    } else if (OVERWRITES.has(method)) put(`${method}:${id}`, stable(rest));
  };
  // 只比画得出来又看得见的物体，连同它上面各层的位置；材质、贴图、形状按内容比。
  // 镜头切走后藏起来的停在哪一帧都不影响画面，编号先后只看谁先用到
  const inline = desc => JSON.stringify(desc, (key, v) => (key === 'textures' ? v.map(t => get('texture', t)) : typeof v === 'number' && /map$/i.test(key) ? get('texture', v) : v));
  const look = id => {
    reading = id;
    const node = get('object', id);
    if (!node) return 0n;
    const { geometry, grid, material, materials: more = [], ...own } = node, chain = [];
    let up = id;
    while (up != null && get('visible', up) !== '[false]') { chain.push(OBJECT_STATE.map(m => get(m, up))); up = get('object', up)?.parent; }
    if (up != null || own.kind === 'group') return 0n;
    const row = JSON.stringify([inline(own), chain, get('densityGrid', grid), ...SHAPES.map(m => get(m, geometry)), ...[material, ...more].map(m => inline(get('material', m)))]);
    return BigInt(`0x${sha256(Buffer.from(row, 'utf8'))}`);
  };
  // 各物体的哈希加起来，先后不影响结果
  rec.snapshot = () => {
    for (const id of stale) {
      const now = look(id);
      total += now - (looks.get(id) ?? 0n);
      looks.set(id, now);
    }
    stale.clear();
    return JSON.stringify([state.get('environment'), state.get('settings'), String(total)]);
  };
  return rec;
}

const inspected = new Map();

/**
 * 把整片从头跑一遍认两件事。
 * fromStart：渲染程序只对要出图的帧执行场景代码，下面任一条成立时，单抽一帧会和整片连着渲的不一样：
 *   发过粒子出生、网格源或改变物理世界的指令，或者读过物理物体的位置和碰撞；或者有哪一帧看得见的东西，和另起一份、从后往前跑到同一帧的不一样。
 *   第 0 帧也算：打开场景时它的代码已经跑过一遍，整片连着渲轮到它又跑一遍，单抽别的帧就少推一下、少撒一把。
 *   每一帧都倒着跑也一样，才说明场景代码只看当前帧：只抽几帧比，中途打开、过几帧又关上的灯会漏掉。
 *   跑不通就算要：认错了只是多花补帧的时间，漏认了画面就错。
 * noEffect / posts / models：渲染程序没照写的画的场景设置（no-effect.mjs）、场景交给引擎的 overrides、按材质名换过材质的模型。
 */
export function inspectScene(bundlePath) {
  const code = fs.readFileSync(bundlePath, 'utf8');
  const key = sha256(Buffer.from(code, 'utf8'));
  if (!inspected.has(key)) inspected.set(key, inspectCode(bundlePath, code));
  return inspected.get(key);
}

// 场景代码一帧算过这么多毫秒（openScene 的 frame 量的），渲染程序就可能掐断它。一百来份真场景都不到 1 毫秒
// shortcut: 渲染程序的引擎比这里慢，慢多少看写法：循环里反复取 Math 的差不多，自己写的噪声函数慢三倍，只做加减乘除、改物体属性的慢几十倍。
//   最后这种在那边要 50 毫秒，在这里只有一两毫秒，量不出来，只能靠 film check 试渲每个镜头的第一帧；渲染程序哪天给得更久，改这个数
const SLOW_MS = 12;
// 只量过一遍的，一帧慢可能是垃圾回收，两帧以上才算
function slowFrames(cost, once) {
  const over = [...cost.keys()].filter(f => cost[f] > SLOW_MS);
  if (over.length < (once ? 2 : 1)) return null;
  const frame = over.reduce((a, b) => (cost[b] > cost[a] ? b : a));
  return { frame, ms: Math.round(cost[frame]), count: over.length };
}

async function inspectCode(bundlePath, code) {
  const { end, readBoot } = splitBoot(code);
  const logs = [], found = new Map(), models = new Map(), full = recorder();
  const cost = [], timed = async (scene, f) => { cost[f] = Math.min(cost[f] ?? Infinity, await scene.frame(f)); };   // 正着倒着两遍，取快的那遍
  let scans = 0, built = null;
  const scan = () => {
    scans++;
    for (const hit of noEffectInScene(built ?? {}, (uri, prefixes) => prefixes.forEach(p => models.set(`${uri}\n${p}`, [uri, p])))) found.set(hit.what, { ...hit, times: (found.get(hit.what)?.times ?? 0) + 1 });
  };
  const result = fromStart => ({
    fromStart,
    noEffect: [...[...found.values()].filter(h => !h.always || h.times === scans).map(({ what, instead }) => ({ what, instead })), ...noEffectNotes(logs)],
    posts: [...full.posts].map(p => JSON.parse(p)),
    models: [...models.values()],
    slow: slowFrames(cost, fromStart),
  });
  let count;
  try { count = readBoot().film.output.frameCount; } catch { return result(false); }   // 不是打包出来的场景包
  try {
    const scene = await openScene(bundlePath, code, end, readBoot(), full.onCall, logs, made => { built = made; });
    if (!scene) return result(false);
    const at = [], seen = rec => sha256(Buffer.from(rec.snapshot(), 'utf8'));
    scan();
    full.armed = true;
    for (let f = 0; f < count; f++) {
      await timed(scene, f);
      scan();
      at.push(seen(full));
    }
    if (full.oneShot) return result(true);
    const back = recorder(), again = await openScene(bundlePath, code, end, readBoot(), back.onCall);
    for (let f = count - 1; f >= 0; f--) {   // 第 0 帧不比，只再量一遍用时
      await timed(again, f);
      if (f && seen(back) !== at[f]) return result(true);
    }
    return result(false);
  } catch {
    if (!scans) scan();   // 一打开就跑不通的，也要说出是哪样设置（天空环境图就是这样）
    return { ...result(true), broken: true };
  }
}

/**
 * 交给渲染程序的场景包代码：照渲染的走法把 frames 这些帧跑一遍，场景代码一次都没读过的采样数从首行的 film.json 里去掉；跑不通的原样返回。
 * 帧缓存拿它的哈希当钥匙：改一个镜头的 shotSpp，别的镜头才不会也重渲。
 * 宿主就是场景包里那一份，渲染时会执行的场景代码这里都执行，怎么绕着读都看得见。
 * 要从头跑的片子，渲染时执行的是第 0 帧到最后一个要渲的帧，这里跟着跑同样这些。
 */
export async function dropUnreadSampling(bundlePath, frames) {
  const code = fs.readFileSync(bundlePath, 'utf8');
  const { start, end, readBoot } = splitBoot(code);
  const { fromStart } = await inspectScene(bundlePath);
  try {
    const boot = readBoot(), { film } = boot, seen = new Set();
    if (film.pathtrace) film.pathtrace = watchReads(film.pathtrace, seen);
    let list = [...frames];
    if (fromStart) list = Array.from({ length: Math.max(-1, ...list) + 1 }, (_, f) => f);
    // 只有物理要引擎回话，等它回话才执行的代码（碰撞回调等）看不见：场景用了物理就当作全读过
    const scene = await openScene(bundlePath, code, end, boot, method => { if (method === 'physics') SAMPLING_FIELDS.forEach(key => seen.add(key)); });
    for (const frame of list) {
      for (const hideTexts of [false, true]) await scene.frame(frame, hideTexts);
    }
    const kept = readBoot();
    for (const key of SAMPLING_FIELDS) if (!seen.has(key)) delete kept.film.pathtrace?.[key];
    return { code: code.slice(0, start) + JSON.stringify(kept) + code.slice(end), fromStart };
  } catch {
    return { code, fromStart };
  }
}

/**
 * 「藏字」没起作用的字：probeFrames（work/texts.json 的 frames）里每条字挑开头、中间、末尾三个写全的帧，
 * 藏字和不藏字各跑一次，三处交给渲染程序的画面都一模一样的，就是场景没画这行字、或没按 ctx.hideTexts 藏字，
 * 成片质检的开、关文字对照图必然几乎一样。返回 [{ id, text, frame }]；认不准的（粒子、物理推动看不出画面）和跑不通的返回空，留给成片质检。
 */
export async function unhiddenTexts(bundlePath, probeFrames) {
  const tracks = new Map();
  for (const { frame, items = [] } of probeFrames) {
    for (const { id, text, alpha = 1 } of items) {
      if (!tracks.has(id)) tracks.set(id, { id, text, seen: [] });
      tracks.get(id).seen.push({ frame, alpha });
    }
  }
  const wanted = [...tracks.values()].map(({ id, text, seen }) => {
    const peak = Math.max(...seen.map(s => s.alpha)), full = seen.filter(s => peak > 0 && s.alpha >= peak * 0.9).map(s => s.frame);
    return { id, text, frames: full.length ? [...new Set([full[0], full[full.length >> 1], full.at(-1)])] : [] };
  }).filter(t => t.frames.length);
  if (!wanted.length) return [];
  const code = fs.readFileSync(bundlePath, 'utf8');
  const { end, readBoot } = splitBoot(code);
  try {
    const { fromStart } = await inspectScene(bundlePath);
    const rec = recorder(), scene = await openScene(bundlePath, code, end, readBoot(), rec.onCall);
    if (!scene) return [];
    const at = new Set(wanted.flatMap(t => t.frames)), same = new Map();
    const list = fromStart ? Array.from({ length: Math.max(...at) + 1 }, (_, f) => f) : [...at].sort((a, b) => a - b);
    for (const frame of list) {
      await scene.frame(frame);
      rec.armed = true;
      if (!at.has(frame)) continue;
      const shown = rec.snapshot();
      await scene.frame(frame, true);
      same.set(frame, rec.snapshot() === shown);
      await scene.frame(frame);
    }
    if (rec.oneShot) return [];
    return wanted.filter(t => t.frames.every(f => same.get(f))).map(({ id, text, frames }) => ({ id, text, frame: frames[frames.length >> 1] }));
  } catch {
    return [];
  }
}

/** 模型里的材质名：.gltf 整个是 JSON，.glb 的 JSON 在第一块。 */
function materialNames(file) {
  try {
    const b = fs.readFileSync(file), json = b.toString('latin1', 0, 4) === 'glTF' ? b.subarray(20, 20 + b.readUInt32LE(12)) : b;
    return (JSON.parse(json.toString('utf8')).materials ?? []).map(m => m.name ?? '');
  } catch {
    return null;
  }
}

/** 渲染预设里认的 post 键（给 no-effect.mjs 认拼错的键）。 */
function presetPosts(presetsDir) {
  try {
    return fs.readdirSync(presetsDir).filter(n => n.endsWith('.json'))
      .map(n => JSON.parse(fs.readFileSync(path.join(presetsDir, n), 'utf8')).post ?? {});
  } catch {
    return [];
  }
}

function executeNodeProbe(bundleCode, bundlePath, normalizedFilm, { width, height, fps, missing = [] }) {
  const lost = missing.length ? `。场景里用到、渲染程序没有的：${missing.join('、')}` : '';
  const swap = lost && '换成什么见 routes/d-pathtrace/LOOKDEV.md「出图会直接报错的」那张表';
  const sandbox = createSandbox();
  try {
    vm.runInNewContext(bundleCode, sandbox, { filename: bundlePath, timeout: 60000 });
  } catch (cause) {
    throw new CliError(
      'failure.pathtrace-probe-eval',
      `执行光追场景包失败：${cause?.message ?? cause}${lost}`,
      swap || '检查 scene.ts 是否存在顶层异常或访问了浏览器专属 DOM 接口',
      { cause },
    );
  }

  const mod = sandbox.__BEIMING_PT_MOD__;
  if (mod && typeof mod.probeFilm === 'function') {
    try {
      return mod.probeFilm({ film: normalizedFilm, width, height, fps });
    } catch (cause) {
      throw new CliError(
        'contract.pathtrace-probe',
        `场景 probeFilm 逐帧求值失败：${cause?.message ?? cause}${lost}`,
        cause?.hint ?? (swap || '确认 renderFrame(frame, ctx) 与 textsAt(frame, ctx) 为纯帧号函数且不依赖外部 I/O'),
        { cause },
      );
    }
  }

  const frameCount = normalizedFilm.output.frameCount;
  return {
    evaluation: 'absolute',
    width,
    height,
    fps,
    frameCount,
    seed: Number.isFinite(normalizedFilm.pathtrace?.seed) ? Math.trunc(normalizedFilm.pathtrace.seed) : 2026,
    frames: Array.from({ length: frameCount }, (_, f) => {
      const shot = normalizedFilm.shots.find(s => f >= s.in && f < s.out)?.id ?? normalizedFilm.shots[0].id;
      return { frame: f, t: +(f / fps).toFixed(6), shot, items: [] };
    }),
    summary: [],
  };
}

/**
 * 打包作品 scene.ts 为 QuickJS 自包含脚本，并运行 Node 探针生成 events.json、timeline.json 与 work/texts.json。
 */
export async function bundlePathtraceFilm(options = {}) {
  const env = options.env ?? process.env;
  const filmDir = options.filmDir ? path.resolve(options.filmDir) : process.cwd();
  if (!fs.existsSync(filmDir) || !fs.statSync(filmDir).isDirectory()) {
    throw new CliError('usage.film-missing', `作品目录不存在：${options.filmDir ?? filmDir}`, '请传入包含 film.json 与 scene.ts 的目录');
  }

  let rawFilm = options.film;
  if (!rawFilm) {
    const filmJsonPath = path.join(filmDir, 'film.json');
    if (!fs.existsSync(filmJsonPath)) {
      throw new CliError('contract.film-missing', '作品目录缺少 film.json', '先运行 beiming new d <名字> 生成作品模版');
    }
    try {
      rawFilm = readFilmDocument(filmJsonPath).value;
    } catch (cause) {
      throw new CliError('contract.film-json', `film.json 解析失败：${cause.message}`, null, { cause });
    }
  }

  const normalizedFilm = normalizeFilmForBundle(rawFilm, {
    width: options.width,
    height: options.height,
    fps: options.fps,
  });
  assertSupportedPathtraceOverlay(normalizedFilm);
  const { width, height, fps, frameCount } = normalizedFilm.output;

  const entryRel = options.entry || rawFilm.entry || 'scene.ts';
  const entryAbs = path.resolve(filmDir, entryRel);
  if (!fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
    throw new CliError('contract.entry-missing', `未找到场景入口文件：${entryRel}`, '确认 film.json 的 entry 字段与作品目录下的 scene.ts 一致');
  }

  let sdkDir = options.sdkDir ? path.resolve(options.sdkDir) : null;
  let presetsDir = options.presetsDir ? path.resolve(options.presetsDir) : null;
  if (!sdkDir) {
    const rt = await resolvePathtrace({ env });
    sdkDir = rt.sdkDir;
    presetsDir = presetsDir || rt.presetsDir;
  }
  presetsDir = presetsDir || path.resolve(sdkDir, '..', 'presets');
  if (!resolveSdkPackageEntry(sdkDir, 'scene') || !resolveSdkPackageEntry(sdkDir, 'gameplay')) {
    throw new CliError(
      'env.pathtrace-sdk-missing',
      '光追运行时缓存缺少 sdk/packages/{scene,gameplay}',
      '请按 D 路线说明安装完整光追缓存包（含 bin/、presets/、sdk/），或通过 --sdk 指定目录',
    );
  }

  const probeOutDir = options.probeOut ? path.resolve(options.probeOut) : path.join(filmDir, 'out');
  const bundlePath = options.outBundle
    ? path.resolve(options.outBundle)
    : path.join(probeOutDir, 'work', 'scene.bundle.js');

  const relEntry = path.relative(filmDir, entryAbs);
  const entrySpec = path.isAbsolute(relEntry)
    ? posix(entryAbs)
    : (posix(relEntry).startsWith('.') ? posix(relEntry) : `./${posix(relEntry)}`);
  // 字形贴图的字高取画面短边的 12%：约为模版片名显示字高的 2 倍，缩小后笔画仍然清楚
  const titleFont = options.titleFont && { ...normalizedFilm.fonts?.[0], ...options.titleFont };
  const title = titleFont ? {
    ...packTitle(await renderTitle({ ...titleFont, text: titleText(normalizedFilm.title), em: Math.round(0.12 * Math.min(width, height)), maxWidth: Math.max(width, height) })),
    font: titleFont.family,
  } : undefined;   // 没写 fonts 的旧作品：启动数据和以前一样，不多出这一项
  const bootPayload = { film: normalizedFilm, width, height, fps, title };
  const bootBanner = `globalThis.__BEIMING_FILM_BOOT__ = ${JSON.stringify(bootPayload)};`;
  const virtualEntry = [
    `import mod from ${JSON.stringify(entrySpec)};`,
    `import { defineGame, installNodeHost } from "@threert/gameplay";`,
    `globalThis.__BEIMING_PT_MOD__ = mod;`,
    `const gameDef = typeof mod === "function"`,
    `  ? defineGame({ state: { frame: 0, hideTexts: false }, setup: () => mod(), handlers: {} })`,
    `  : (mod && mod.__beimingPathtraceFilm ? defineGame(mod) : mod);`,
    `installNodeHost(gameDef);`,
  ].join('\n');

  const esbuild = loadEsbuild(sdkDir);
  let bundleCode, missing = [];
  if (esbuild) {
    const nodePaths = [];
    if (fs.existsSync(path.join(sdkDir, 'node_modules'))) nodePaths.push(path.join(sdkDir, 'node_modules'));
    if (fs.existsSync(path.join(REPO_ROOT, 'node_modules'))) nodePaths.push(path.join(REPO_ROOT, 'node_modules'));
    try {
      const built = await esbuild.build({
        stdin: {
          contents: virtualEntry,
          resolveDir: filmDir,
          sourcefile: 'beiming-pathtrace-entry.ts',
          loader: 'ts',
        },
        bundle: true,
        banner: { js: bootBanner },
        plugins: [makeEsbuildSdkPlugin(sdkDir, presetsDir)],
        nodePaths,
        format: 'iife',
        platform: 'neutral',
        target: 'es2022',
        minifySyntax: true,
        legalComments: 'none',
        write: false,
        logLevel: 'silent',
      });
      bundleCode = built.outputFiles[0].text;
      // T.某某 不存在时打包照样成功，运行起来只说「(void 0) is not a constructor」：名字和行号只有打包的警告里有
      missing = [...new Set(built.warnings.filter(w => w.id === 'import-is-undefined').map(w => `${/"(.+?)"/.exec(w.text)?.[1]}（${path.basename(w.location?.file ?? '')} 第 ${w.location?.line} 行）`))];
    } catch (cause) {
      const detail = cause?.errors?.[0]?.text || cause?.message || String(cause);
      throw new CliError('failure.pathtrace-bundle', `esbuild 打包光追场景失败：${detail}`, '检查 scene.ts 的语法与类型导入', { cause });
    }
  } else {
    bundleCode = `${bootBanner}\n${bundleWithBuiltinStripper(virtualEntry, filmDir, sdkDir)}`;
  }

  writeAtomic(bundlePath, bundleCode);
  const bundleSha256 = sha256(Buffer.from(bundleCode, 'utf8'));

  const probe = executeNodeProbe(bundleCode, bundlePath, normalizedFilm, { width, height, fps, missing });
  const eventsData = legacyEvents(normalizedFilm);
  const timelineData = legacyTimeline(normalizedFilm);
  const textsData = {
    schemaVersion: 1,
    evaluation: probe.evaluation,
    width,
    height,
    fps,
    frameCount,
    seed: probe.seed,
    frames: probe.frames,
    summary: probe.summary,
  };

  const eventsPath = path.join(probeOutDir, 'events.json');
  const timelinePath = path.join(probeOutDir, 'timeline.json');
  const textsPath = path.join(probeOutDir, 'work', 'texts.json');

  writeAtomic(eventsPath, JSON.stringify(eventsData));
  writeAtomic(timelinePath, JSON.stringify(timelineData, null, 1) + '\n');
  writeAtomic(textsPath, JSON.stringify(textsData, null, 2) + '\n');

  const inspection = await inspectScene(bundlePath);
  const posts = presetPosts(presetsDir);
  const noEffect = [...inspection.noEffect, ...noEffectInModels(inspection.models, uri => materialNames(path.resolve(filmDir, uri))), ...inspection.posts.flatMap(o => noEffectInPost(o, posts))];

  return {
    fromStart: inspection.fromStart && !inspection.broken,   // 跑不通的不说它依赖前面的帧，试渲会报出真正的原因
    noEffect: [...new Map(noEffect.map(n => [n.what, n])).values()],
    slow: inspection.slow,
    bundlePath,
    bundleSha256,
    eventsPath,
    timelinePath,
    textsPath,
    frameCount,
    fps,
    width,
    height,
    probe: textsData,
  };
}

export const command = defineCommand({
  name: 'pathtrace-bundle',
  summary: '打包 D 路线作品场景（scene.ts → work/scene.bundle.js）并导出事件与逐帧文字安全区探针数据',
  usage: [
    'node engine/pathtrace/bundle.mjs <作品目录> [选项]',
  ],
  positionals: [
    {
      name: 'filmDir',
      label: '<作品目录>',
      describe: '包含 film.json 与 scene.ts 的作品目录（如 films/my-film）',
      required: true,
    },
  ],
  options: {
    entry: {
      type: 'string',
      arg: '<文件>',
      describe: '覆盖场景入口文件（默认取 film.json 的 entry 或 scene.ts）',
    },
    out: {
      type: 'string',
      arg: '<目录>',
      describe: '探针与中间产物输出目录（默认 <作品目录>/out）',
    },
    bundle: {
      type: 'string',
      arg: '<路径>',
      describe: '覆盖生成的 QuickJS 场景包路径（默认 <输出目录>/work/scene.bundle.js）',
    },
    sdk: {
      type: 'string',
      arg: '<目录>',
      describe: '覆盖光追 SDK 目录路径',
    },
    presets: {
      type: 'string',
      arg: '<目录>',
      describe: '覆盖光追 presets 目录路径',
    },
    size: {
      type: 'string',
      arg: '<宽x高>',
      describe: '覆盖探测画幅（如 1920x1080）',
    },
    fps: {
      type: 'integer',
      min: 1,
      max: 240,
      arg: '<帧率>',
      describe: '覆盖探测整数帧率',
    },
    font: {
      type: 'string',
      arg: '<文件>',
      describe: '片名字体文件（字族与字重取 film.json 的 fonts 第一项）：场景要画片名时必须给；beiming film 的各条命令会自动带上',
    },
  },
  examples: [
    'node engine/pathtrace/bundle.mjs films/my-film --json',
    'node engine/pathtrace/bundle.mjs films/my-film --out films/my-film/out/dev --font ".cache/fonts/NotoSansSC[wght].ttf"',
  ],
  exitCodes: {
    0: EXIT_MEANING[0],
    1: EXIT_MEANING[1],
    2: EXIT_MEANING[2],
    3: EXIT_MEANING[3],
    4: EXIT_MEANING[4],
  },
  run: async ctx => {
    let width;
    let height;
    if (ctx.opts.size) {
      const m = /^(\d+)x(\d+)$/.exec(ctx.opts.size);
      if (!m || +m[1] < 16 || +m[2] < 16 || +m[1] % 2 || +m[2] % 2) {
        throw new CliError('usage.bad-value', `--size 需要写成 ≥16 的偶数 宽x高，收到「${ctx.opts.size}」`, '例如 --size 1920x1080');
      }
      width = +m[1];
      height = +m[2];
    }

    const res = await bundlePathtraceFilm({
      filmDir: ctx.args.filmDir,
      entry: ctx.opts.entry || undefined,
      probeOut: ctx.opts.out || undefined,
      outBundle: ctx.opts.bundle || undefined,
      sdkDir: ctx.opts.sdk || undefined,
      presetsDir: ctx.opts.presets || undefined,
      width,
      height,
      fps: ctx.opts.fps ?? undefined,
      titleFont: ctx.opts.font ? { file: ctx.opts.font } : undefined,
      env: ctx.env,
    });

    const outputs = [
      { path: repoRel(res.bundlePath), sha256: res.bundleSha256, kind: 'bundle' },
      { path: repoRel(res.eventsPath), sha256: sha256(fs.readFileSync(res.eventsPath)), kind: 'events' },
      { path: repoRel(res.timelinePath), sha256: sha256(fs.readFileSync(res.timelinePath)), kind: 'timeline' },
      { path: repoRel(res.textsPath), sha256: sha256(fs.readFileSync(res.textsPath)), kind: 'texts' },
    ];
    const data = {
      bundle: repoRel(res.bundlePath),
      bundleSha256: res.bundleSha256,
      width: res.width,
      height: res.height,
      fps: res.fps,
      frameCount: res.frameCount,
      textTracks: res.probe.summary.length,
    };

    ctx.out(
      `光追场景已打包：${data.bundle}（${res.width}×${res.height} @ ${res.fps}fps，共 ${res.frameCount} 帧，文字轨道 ${data.textTracks} 条）`,
    );
    return { outputs, data };
  },
});

if (isMain(import.meta.url)) {
  await runCli(command);
}
