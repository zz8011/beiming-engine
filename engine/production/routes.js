// 北冥引擎 · 路线注册表的消费适配层（film.js 与 project.js 共用）。
// 规范值是注册表 id：a（北冥风格路线 · WebGL 三渲二）、b（北冥原生 · BNE）、c（北冥代码动画风格 · 86 式）、d（北冥光追 · 物理路径追踪），见决策 D01、D04、D13。
// 纯 JSON 读取、renderer 字段归一化与别名映射统一收口在 ./route-registry.mjs；仅当注册表文件不存在时退回内置四条。
//
//   BUILTIN_ROUTES                       内置退路表（与 D01、D04、D13 一致）
//   loadRouteRegistry(root?)             → { routes: [{ id, slug, brand, legacyId, backend, backends, manual, defaultRenderer, renderer, renderers }], source, aliases: Map }
//   builtinRegistry()                    只用内置四条（注册表文件缺失或损坏时的退路，或测试用）
//   resolveRoute(value, registry?)       任意写法 → { id, alias: 是否写成了别名, route } | null（大小写不敏感）
//   routeIds(registry?)                  ['a', 'b', 'c', 'd']
//   BACKEND_ALIASES                      后端别名：raea → native（ProjectSpec v1 的旧写法）
// 注册表文件读不出或结构不对时抛 RouteRegistryError（exitCode 1：仓库自带的文件坏了，不是用户输入的问题）。
import { REPO_ROOT } from './io.js';
import {
  REGISTRY_PATH,
  buildRouteAliases,
  normalizeRouteEntry,
  readRegistry,
  resolveRouteToken,
} from './route-registry.mjs';

export const BUILTIN_ROUTES = Object.freeze([
  Object.freeze({
    id: 'a', slug: 'a-webgl', brand: '北冥风格路线 · WebGL 三渲二', legacyId: 'beiming',
    backend: 'three', backends: Object.freeze(['three', 'webgpu']),
    defaultRenderer: 'page', renderer: 'page', renderers: Object.freeze(['page', 'offscreen']),
    manual: 'routes/a-webgl/README.md', aliases: Object.freeze(['a-webgl', 'beiming']),
  }),
  Object.freeze({
    id: 'b', slug: 'b-native', brand: '北冥原生 · BNE', legacyId: 'raea',
    backend: 'native', backends: Object.freeze(['native']),
    defaultRenderer: 'native', renderer: 'native', renderers: Object.freeze(['native', 'page']),
    manual: 'routes/b-native/README.md', aliases: Object.freeze(['b-native', 'raea']),
  }),
  Object.freeze({
    id: 'c', slug: 'c-style', brand: '北冥代码动画风格 · 86 式', legacyId: null,
    backend: 'canvas', backends: Object.freeze(['canvas', 'svg', 'dom', 'three', 'webgl', 'webgpu']),
    defaultRenderer: 'page', renderer: 'page', renderers: Object.freeze(['page', 'offscreen']),
    manual: 'routes/c-style/README.md', aliases: Object.freeze(['c-style']),
  }),
  Object.freeze({
    id: 'd', slug: 'd-pathtrace', brand: '北冥光追 · 物理路径追踪', legacyId: null,
    backend: 'pathtrace', backends: Object.freeze(['pathtrace']),
    defaultRenderer: 'pathtrace', renderer: 'pathtrace', renderers: Object.freeze(['pathtrace']),
    manual: 'routes/d-pathtrace/README.md', aliases: Object.freeze(['d-pathtrace', 'pathtrace']),
  }),
]);

/** 后端的旧写法：ProjectSpec v1 把原生执行写成 raea。 */
export const BACKEND_ALIASES = Object.freeze({ raea: 'native' });

export class RouteRegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RouteRegistryError';
    this.code = 'routes-invalid';
    this.exitCode = 1;
    this.hint = '路线注册表由治理骨架维护：从版本库恢复，或按 { "routes": [{ "id": "a", … }] } 修好';
  }
}

const isStr = v => typeof v === 'string' && v.trim().length > 0;

function buildRegistryView(routes, source) {
  const aliases = buildRouteAliases(routes);
  return { routes, source, aliases };
}

export function builtinRegistry() {
  const routes = BUILTIN_ROUTES.map(r => normalizeRouteEntry(r));
  return buildRegistryView(routes, 'builtin');
}

export function loadRouteRegistry(root = REPO_ROOT) {
  const res = readRegistry(root);
  if (res.code === 'not-found') return builtinRegistry();
  if (res.error) throw new RouteRegistryError(`路线注册表不合格：${res.error}`);
  const list = Array.isArray(res.raw) ? res.raw : res.raw?.routes;
  if (!Array.isArray(list) || !list.length || !list.every(x => isStr(x?.id))) {
    throw new RouteRegistryError('路线注册表不合格：需要 routes 数组，每项有 id');
  }
  const routes = list.map(x => {
    const fallback = BUILTIN_ROUTES.find(y => y.id === x.id) ?? null;
    return normalizeRouteEntry(x, fallback);
  });
  return buildRegistryView(routes, REGISTRY_PATH);
}

export function resolveRoute(value, registry = loadRouteRegistry()) {
  if (typeof value !== 'string') return null;
  const hit = resolveRouteToken(value, registry.routes, registry.aliases);
  return hit ? { id: hit.id, alias: hit.alias, route: hit.route } : null;
}

export function routeIds(registry = loadRouteRegistry()) {
  return registry.routes.map(r => r.id);
}
