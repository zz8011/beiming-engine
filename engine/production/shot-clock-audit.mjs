// 北冥引擎 · 镜头时钟 L1 AST 静态证明器（纯 Node 侧，严禁被浏览器模块图静态 import）
// 威胁模型与非目标（Non-Goals）：
//   - 定位：增量缓存 L1 AST 静态证明器，用于防御镜头作者误用、常见跨镜状态泄漏与常规原型/全局逃逸（未知模式一律 fail-closed 判 global）。
//   - 非目标：非面向不可信恶意 JS 代码的对抗性元编程安全沙箱；蓄意动态拼串元编程（如动态拼接 'proto'+'type' / 'const'+'ructor'）、
//     Proxy/Reflect 高阶混淆或运行时动态求值归属 VM / Worker / 进程级真隔离层，不纳入静态 AST 证明边界。
// 使用标准 MIT 解析器 acorn 替代手写词法器与黑名单补丁：
//   - 正向安全属性白名单（仅放行静态非时序 film.* 与已证 current-shot 的 shot.out - shot.in）
//   - 完整词法作用域树 + 不动点污点传播（属性写 / 调用传参 / 集合变更全量 fail-closed）
//   - 整树读禁令：入口任意位置读非白名单 film.*、film 本身、带污局部绑定或受污全局键一律拒证，不依赖调用图是否完备；
//     只放行无头不执行的守卫分支 / 仅由其引用的本地辅助函数与非编程触发事件回调、已校验的 safe 读、
//     以及显式极小纯汇白名单（stage/deck.js 的 createDeckModel / createDeck 第 0 参、stage/deck-ui.js 的 createDeckUI 第 0 参，
//     及页面契约 window.DUR 导出值）的纯数据通路实参。其余任意引擎导出与返回值承接后的消费一律按整树规则拒证
//   - 属性写 / 数组与集合变更 / 逆序函数声明 / 解构与形参默认值 / class 静态 getter / 转义键与全局动态键统一闭环
// 按需加载 MIT 解析器 acorn：无 node_modules 独立目录运行 film.js 时不抛 ERR_MODULE_NOT_FOUND；
// 真正调用审计/证明而缺少 acorn 时一律 fail-closed（acorn-unavailable），绝不回退手写词法器。
let acorn = null;
try {
  acorn = await import('acorn');
} catch {
  acorn = null;
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// 已识别的导入模块源码：path 是相对作品目录的规范路径，审计器按它逐条核对本地导入是否都有源码覆盖
const isImportRecord = v => isObj(v) && typeof v.path === 'string' && v.path.length > 0 && typeof v.source === 'string';
const isImportSourceList = v => Array.isArray(v) && v.every(x => typeof x === 'string' || isImportRecord(x));
/** 镜头源码入参的唯一合法性口径（证明器、审计器与增量缓存共用）：imports 里允许未识别的纯字符串，但证明时只要有本地导入就拒证。 */
export const isShotSourceInput = v => (typeof v === 'string' && v.trim() > '')
  || (isObj(v) && typeof v.entry === 'string' && v.entry.trim() > ''
    && (v.entryPath === undefined || (typeof v.entryPath === 'string' && v.entryPath.length > 0))
    && (v.imports === undefined || isImportSourceList(v.imports)));

const GLOBAL_TIME_PARAM_RE = /^[$_]?(?:t|tg|time|globalTime|globalT)$/i;
const SHADER_TIME_NAME_RE = /^[$_]?t$/;

// 正向白名单：只放行静态非时序影片元数据；其余一切 film.*（events / qa / posterFrame / timeline / tempo / output / shots / 计算键 / 展开 / 解构）默认 fail-closed
const SAFE_FILM_PROPS = new Set(['style', 'texts', 'fonts', 'id', 'title', 'route', 'backend', 'credits', 'aigc', 'docs', 'notes']);
const SAFE_SHOT_PROPS = new Set(['dur', 'durationFrames', 'duration', 'id', 'name', 'clockOriginFrame']);
const TAINT_PROPS = new Set(['frameCount', 'totalFrames', 'durationSec', 'totalDuration', 'shots', 'in', 'out', 'events', 'posterFrame', 'timeline', 'tempo']);
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self']);
const GLOBAL_REF_OBJECTS = new Set(['window', 'globalThis', 'self', 'frames', 'top', 'parent']);
const WINDOW_OBJECTS = new Set(['window']);
const LOCATION_OBJECTS = new Set(['location']);
const HISTORY_OBJECTS = new Set(['history']);
const BENCH_ROOT_OBJECTS = new Set(['location', 'history']);
// DOM 里能拿回 window 的 getter：出现在任何对象上都算全局对象露面（字符串计算键与无插值模板同样算）
const WINDOW_PATH_GETTERS = new Set(['defaultView', 'contentWindow', 'opener']);
// 全局对象的正向属性白名单：敏感根只许当这些静态键的接收者（读取），键外的读写与任何成员调用都撤销无头守卫豁免
const GLOBAL_STATIC_KEYS = new Set([
  // 只读：无头渲染注入的渲染信息、视口尺寸
  '__RENDER', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'devicePixelRatio', 'scrollX', 'scrollY',
  // 无头禁用守卫读的 bench 状态（只许读：改写、当 callee 另算）
  'location', 'history',
  // 页面约定的导出项（engine/render/page.mjs）
  'render', 'update', 'DUR', 'FPS', 'READY', 'EV', 'TIMELINE', 'TEXTS', 'BEIMING_CONTRACT',
  // wonderx 的宿主注入项与基准探针
  '__WX_ASSETS', '__BENCH', 'OfflineAudioContext', 'webkitOfflineAudioContext',
]);
// 全局对象上只许独占一条表达式语句去调的成员：事件注册与帧回调登记，调用结果不被继续使用，也就带不回全局对象
const GLOBAL_BARE_CALL_KEYS = new Set(['addEventListener', 'removeEventListener', 'requestAnimationFrame', 'cancelAnimationFrame']);
// winTainted 非空时的单源正向白名单（全局对象与 document 零值逃逸）
const GLOBAL_TAINT_SAFE_READ_KEYS = new Set([
  '__RENDER', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'devicePixelRatio', 'scrollX', 'scrollY', 'screenX', 'screenY',
  'location', 'history', '__WX_ASSETS', 'OfflineAudioContext', 'webkitOfflineAudioContext', 'AudioContext', 'webkitAudioContext',
  'performance', 'navigator', 'screen', 'visualViewport',
]);
const GLOBAL_TAINT_SAFE_CALL_KEYS = new Set([...GLOBAL_BARE_CALL_KEYS, 'matchMedia', 'getComputedStyle']);
const GLOBAL_TAINT_FORBIDDEN_WRITE_KEYS = new Set(['__proto__', '__WX_ASSETS', '__RENDER', ...GLOBAL_REF_OBJECTS, ...WINDOW_PATH_GETTERS, ...BENCH_ROOT_OBJECTS]);
const DOCUMENT_SAFE_READ_KEYS = new Set(['baseURI', 'body', 'documentElement', 'head', 'title', 'readyState', 'visibilityState', 'hidden', 'fonts']);
const DOCUMENT_SAFE_CALL_KEYS = new Set(['querySelector', 'querySelectorAll', 'getElementById', 'createElement']);
const UNSAFE_DOM_TAGS = new Set(['iframe', 'script', 'object', 'embed', 'frame', 'frameset']);
const LOCATION_NAV_KEYS = new Set(['assign', 'replace', 'reload']);
// 内建容器：new 出来的一定是新对象，不可能是全局对象
const FRESH_CONTAINERS = new Set(['Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array']);
const URL_SEARCH_PARAMS_OBJECTS = new Set(['URLSearchParams']);
const OBJECT_GLOBAL = new Set(['Object']);
const MAP_GLOBAL = new Set(['Map']);
const DOCUMENT_GLOBAL = new Set(['document']);
const DOM_GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self', 'document']);
const DOM_FACTORY_METHODS = new Set(['querySelector', 'getElementById', 'createElement']);
const DOM_STATIC_PROPS = new Set(['body', 'documentElement', 'head']);
const DOM_SENSITIVE_KEYS = new Set(['addEventListener', 'parentElement', 'parentNode', ...DOM_FACTORY_METHODS, ...DOM_STATIC_PROPS]);
const BENCH_GLOBAL_KEYS = new Set(['URLSearchParams', 'location', 'history', 'has', 'search', 'pushState', 'replaceState']);
const REFLECTIVE_MUTATORS = new Set(['defineProperty', 'defineProperties', 'assign', 'setPrototypeOf', 'set', 'deleteProperty']);
const TIMELINE_REFL_METHODS = new Set([...REFLECTIVE_MUTATORS, 'get', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'values', 'entries']);
const STRICT_UI_RENDER_EVENTS = new Set(['click', 'input', 'webglcontextlost', 'webglcontextrestored']);
// 只能由真实输入触发的监听事件：DOM 没有任何方法会派发它们，全树又禁了 dispatchEvent / click / loseContext / restoreContext / execCommand，无头渲染期回调不会执行
const INPUT_ONLY_EVENT_RE = /^(?:pointer(?:down|up|move|enter|leave|over|out|cancel)|mouse(?:down|up|move|enter|leave|over|out)|key(?:down|up|press)|wheel|touch(?:start|move|end|cancel))$/;
const PROGRAMMATIC_ACTIVATION_KEYS = new Set(['dispatchEvent', 'loseContext', 'restoreContext', 'execCommand']);
// 原型与内建篡改单源守卫覆盖的内建全局（未遮蔽词法绑定）及纯原始值运算符
const PROTECTED_BUILTINS = new Set(['Math', 'Array', 'Set', 'Map', 'WeakMap', 'WeakSet', 'Object', 'Number', 'String', 'Boolean',
  'JSON', 'Reflect', 'Proxy', 'Symbol', 'Function', 'Promise', 'Date', 'RegExp', 'EventTarget', 'Element', 'HTMLElement', 'Node', 'Document', 'Window', 'URLSearchParams']);
const PROTO_FORBIDDEN_KEYS = new Set(['__proto__', 'setPrototypeOf']), PROTO_REF_KEYS = new Set(['prototype', 'getPrototypeOf', 'constructor']);
const PRIMITIVE_UNARY_OPS = new Set(['+', '-', '~', '!', 'typeof', 'void']);
const PRIMITIVE_BINARY_OPS = new Set(['+', '-', '*', '/', '%', '**', '<<', '>>', '>>>', '&', '|', '^', '<', '<=', '>', '>=', '==', '!=', '===', '!==']);
// 经源码核实的极小引擎纯汇白名单（规范引擎子路径 -> 导出名 -> 允许的只读实参位与返回值保污）：
// - stage/deck.js#createDeckModel / createDeck：第 0 参须为静态 ObjectExpression 字面量（shots/events 须为未篡改 film.* 或纯静态数组、notes 纯字面量、禁自定义 win 与非可信 root），返回值保污
// - stage/deck-ui.js#createDeckUI：第 0 参须为静态 ObjectExpression 字面量（仅 model），只读 deck.model，第 1/2 参不豁免
const PURE_ENGINE_SINKS = new Map([
  ['stage/deck.js', new Map([
    ['createDeckModel', { name: 'createDeckModel', argIndices: new Set([0]), taintsReturn: true }],
    ['createDeck', { name: 'createDeck', argIndices: new Set([0]), taintsReturn: true }],
  ])],
  ['stage/deck-ui.js', new Map([
    ['createDeckUI', { name: 'createDeckUI', argIndices: new Set([0]), taintsReturn: false }],
  ])],
]);
const isUnshadowedGlobal = (node, scopes, names = GLOBAL_OBJECTS) =>
  node?.type === 'Identifier' && names.has(node.name) && (!scopes || scopes.resolve(node, node.name) === null);
const MUTATOR_METHODS = new Set(['push', 'unshift', 'splice', 'fill', 'copyWithin', 'set', 'add']);
// 定时器全局：首参是字符串就当脚本求值。下面这几个不带实参时只是空登记，不是求值通道
const TIMER_GLOBALS = new Set(['setTimeout', 'setInterval', 'setImmediate', 'requestIdleCallback', 'requestAnimationFrame']);
const TIMER_NO_STRING_OK = new Set(['requestAnimationFrame', 'requestIdleCallback', 'setImmediate']);
const SAFE_TIMING_PROPS = new Set(['fps', 'width', 'height']);
const ALLOWED_AT_KEYS = new Set(['shot', 'localFrame', 'clockT']);

// collectShotSources 把入口文件与 import 分开传；入口或 import 里出现这个内部边界标记就拒证，不许伪造边界
export const SHOT_SOURCE_FILE_MARK = '/* shot-source-file */';

function parseAstDetailed(src) {
  if (!acorn) return { ast: null, error: null, missingAcorn: true };
  if (typeof src !== 'string' || !src.trim()) return { ast: null, error: null, missingAcorn: false };
  try {
    return { ast: acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }), error: null, missingAcorn: false };
  } catch (e1) {
    try {
      return { ast: acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }), error: null, missingAcorn: false };
    } catch {
      return { ast: null, error: e1, missingAcorn: false };
    }
  }
}

const parseAst = src => parseAstDetailed(src).ast;

function walk(node, visit, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (visit(node, parent) === false) return;
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) if (item && typeof item.type === 'string') walk(item, visit, node);
    } else if (child && typeof child.type === 'string') {
      walk(child, visit, node);
    }
  }
}

function staticKey(node, computed) {
  if (!computed) {
    if (node?.type === 'Identifier') return node.name;
    if (node?.type === 'PrivateIdentifier') return `#${node.name}`;
    if (node?.type === 'Literal') return String(node.value);
    return null;
  }
  if (node?.type === 'Literal' && (typeof node.value === 'string' || typeof node.value === 'number')) return String(node.value);
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) return node.quasis[0].value.cooked ?? null;
  return null;
}

const isFnNode = n => n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');
const unwrapChain = n => (n?.type === 'ChainExpression' ? n.expression : n);

function collectPatternIds(pat, out = []) {
  if (!pat) return out;
  if (pat.type === 'Identifier') out.push(pat);
  else if (pat.type === 'AssignmentPattern') collectPatternIds(pat.left, out);
  else if (pat.type === 'RestElement') collectPatternIds(pat.argument, out);
  else if (pat.type === 'ArrayPattern') { for (const el of pat.elements) if (el) collectPatternIds(el, out); }
  else if (pat.type === 'ObjectPattern') { for (const prop of pat.properties) collectPatternIds(prop.type === 'RestElement' ? prop.argument : prop.value, out); }
  return out;
}

function rootIdentifier(node) {
  let cur = unwrapChain(node);
  while (cur?.type === 'MemberExpression') cur = unwrapChain(cur.object);
  return cur?.type === 'Identifier' ? cur : null;
}

// ───────────────────────── 词法作用域树 ─────────────────────────

function buildScopes(ast) {
  const nodeScope = new Map();
  const fnScopes = new Map();
  const mkScope = (parent, kind) => ({ parent, kind, decls: new Map() });
  const nearestFnOrRoot = s => { let cur = s; while (cur.parent && cur.kind !== 'function' && cur.kind !== 'program') cur = cur.parent; return cur; };
  const hasIntermediateShadow = (fromScope, toScope, name) => {
    for (let s = fromScope; s && s !== toScope; s = s.parent) {
      if (s.decls.has(name)) return true;
    }
    return false;
  };
  const resolveFnDeclScope = (scope, idNode) => {
    if (ast.sourceType !== 'script') return scope;
    const hoistedScope = nearestFnOrRoot(scope);
    const hoistedBinding = hoistedScope.decls.get(idNode.name);
    return hoistedBinding?.declNodes.includes(idNode) && !hasIntermediateShadow(scope, hoistedScope, idNode.name)
      ? hoistedScope
      : scope;
  };
  const declare = (scope, name, kind, node) => {
    const target = kind === 'var' ? nearestFnOrRoot(scope) : scope;
    let b = target.decls.get(name);
    if (!b) { b = { name, kind, scope: target, node, declNodes: [] }; target.decls.set(name, b); }
    if (!b.declNodes.includes(node)) b.declNodes.push(node);
    return b;
  };

  // 递归提升当前函数 / Program / StaticBlock 内的所有 var（穿透单语句 if/else/for/for-in/for-of/while/do-while/labeled/with/switch/try/catch/finally/block，
  // 仅在嵌套函数或 StaticBlock 边界处停止）；script 模式下同步覆盖 Annex-B 嵌套 FunctionDeclaration
  function hoistVarDecls(node, fnOrRootScope) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const d of node.declarations) {
        for (const id of collectPatternIds(d.id)) declare(fnOrRootScope, id.name, 'var', id);
      }
      return;
    }
    if (ast.sourceType === 'script' && node.type === 'FunctionDeclaration' && node.id) {
      if (!fnOrRootScope.decls.has(node.id.name)) declare(fnOrRootScope, node.id.name, 'function', node.id);
      return;
    }
    if (isFnNode(node) || node.type === 'StaticBlock') return;
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (item && typeof item.type === 'string') hoistVarDecls(item, fnOrRootScope);
      } else if (child && typeof child.type === 'string') {
        hoistVarDecls(child, fnOrRootScope);
      }
    }
  }

  function hoistBlock(stmts, scope) {
    for (const st of stmts ?? []) {
      const s = st?.type === 'ExportNamedDeclaration' || st?.type === 'ExportDefaultDeclaration' ? st.declaration : st;
      if (!s) continue;
      if (s.type === 'FunctionDeclaration' && s.id) declare(resolveFnDeclScope(scope, s.id), s.id.name, 'function', s.id);
      else if (s.type === 'ClassDeclaration' && s.id) declare(scope, s.id.name, 'class', s.id);
      else if (s.type === 'VariableDeclaration') {
        for (const d of s.declarations) for (const id of collectPatternIds(d.id)) declare(scope, id.name, s.kind, id);
      } else if (st.type === 'ImportDeclaration') {
        for (const sp of st.specifiers) if (sp.local) declare(scope, sp.local.name, 'import', sp.local);
      }
    }
  }

  function visit(node, scope) {
    if (!node || typeof node !== 'object') return;
    nodeScope.set(node, scope);
    if (node.type === 'Program') {
      hoistBlock(node.body, scope);
      for (const st of node.body) hoistVarDecls(st, scope);
      for (const st of node.body) visit(st, scope);
      return;
    }
    if (node.type === 'BlockStatement') {
      const inner = mkScope(scope, 'block');
      nodeScope.set(node, inner);
      hoistBlock(node.body, inner);
      for (const st of node.body) visit(st, inner);
      return;
    }
    if (isFnNode(node)) {
      if (node.type === 'FunctionDeclaration' && node.id) {
        const targetScope = resolveFnDeclScope(scope, node.id);
        nodeScope.set(node.id, targetScope);
        declare(targetScope, node.id.name, 'function', node.id);
      }
      const inner = mkScope(scope, 'function');
      fnScopes.set(node, inner);
      nodeScope.set(node, inner);
      if (node.type === 'FunctionExpression' && node.id) { nodeScope.set(node.id, inner); declare(inner, node.id.name, 'function', node.id); }
      for (const p of node.params) for (const id of collectPatternIds(p)) declare(inner, id.name, 'param', id);
      if (node.body?.type === 'BlockStatement') {
        hoistBlock(node.body.body, inner);
        for (const st of node.body.body) hoistVarDecls(st, inner);
      }
      for (const p of node.params) visit(p, inner);
      if (node.body?.type === 'BlockStatement') {
        nodeScope.set(node.body, inner);
        for (const st of node.body.body) visit(st, inner);
      } else visit(node.body, inner);
      return;
    }
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations) for (const id of collectPatternIds(d.id)) declare(scope, id.name, node.kind, id);
      for (const d of node.declarations) visit(d, scope);
      return;
    }
    if (node.type === 'ClassDeclaration' && node.id) {
      declare(scope, node.id.name, 'class', node.id);
    }
    if (node.type === 'CatchClause') {
      const inner = mkScope(scope, 'catch');
      nodeScope.set(node, inner);
      if (node.param) { for (const id of collectPatternIds(node.param)) declare(inner, id.name, 'catch', id); visit(node.param, inner); }
      if (node.body) { hoistBlock(node.body.body, inner); nodeScope.set(node.body, inner); for (const st of node.body.body) visit(st, inner); }
      return;
    }
    if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const inner = mkScope(scope, 'block');
      nodeScope.set(node, inner);
      const decl = node.type === 'ForStatement' ? node.init : node.left;
      if (decl?.type === 'VariableDeclaration') {
        for (const d of decl.declarations) for (const id of collectPatternIds(d.id)) declare(inner, id.name, decl.kind, id);
      }
      for (const key of Object.keys(node)) {
        if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
        const c = node[key];
        if (c && typeof c.type === 'string') visit(c, inner);
      }
      return;
    }
    if (node.type === 'StaticBlock') {
      const inner = mkScope(scope, 'function');
      nodeScope.set(node, inner);
      hoistBlock(node.body, inner);
      for (const st of node.body) hoistVarDecls(st, inner);
      for (const st of node.body) visit(st, inner);
      return;
    }
    if (node.type === 'ClassExpression' && node.id) {
      const inner = mkScope(scope, 'block');
      nodeScope.set(node, inner);
      declare(inner, node.id.name, 'class', node.id);
      for (const key of Object.keys(node)) {
        if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
        const c = node[key];
        if (Array.isArray(c)) {
          for (const item of c) if (item && typeof item.type === 'string') visit(item, inner);
        } else if (c && typeof c.type === 'string') visit(c, inner);
      }
      return;
    }
    if (node.type === 'SwitchStatement') {
      visit(node.discriminant, scope);
      const inner = mkScope(scope, 'block');
      for (const cs of node.cases) hoistBlock(cs.consequent, inner);
      for (const cs of node.cases) visit(cs, inner);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (item && typeof item.type === 'string') visit(item, scope);
      } else if (child && typeof child.type === 'string') {
        visit(child, scope);
      }
    }
  }

  const root = mkScope(null, 'program');
  visit(ast, root);

  const resolve = (node, name) => {
    let s = nodeScope.get(node);
    while (s) {
      if (s.decls.has(name)) return s.decls.get(name);
      s = s.parent;
    }
    return null;
  };
  return { root, nodeScope, fnScopes, resolve };
}

function isNonReadIdent(node, parent) {
  if (!parent) return false;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return true;
  if (parent.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand) return true;
  if ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key === node && !parent.computed) return true;
  if ((parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') && parent.label === node) return true;
  if (parent.type === 'VariableDeclarator' && parent.id === node) return true;
  if ((parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassDeclaration' || parent.type === 'ClassExpression') && parent.id === node) return true;
  if (parent.type === 'CatchClause' && parent.param === node) return true;
  if ((parent.type === 'ImportSpecifier' || parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier') && (parent.local === node || parent.imported === node)) return true;
  if (parent.type === 'ExportSpecifier' && parent.exported === node && parent.local !== node) return true;
  if (parent.type === 'RestElement' && parent.argument === node) return true;
  if (parent.type === 'AssignmentPattern' && parent.left === node) return true;
  if (isFnNode(parent) && parent.params.includes(node)) return true;
  return false;
}

function isPatternTarget(node, parent, parents) {
  let cur = node, p = parent;
  while (p) {
    if (p.type === 'ObjectPattern' || p.type === 'ArrayPattern' || p.type === 'RestElement') return true;
    if (p.type === 'AssignmentPattern' && p.left === cur) return true;
    if (p.type === 'Property' && p.value === cur) { cur = p; p = parents.get(p); continue; }
    break;
  }
  return false;
}

function collectParents(ast) {
  const parents = new Map();
  walk(ast, (n, p) => { if (p) parents.set(n, p); });
  return parents;
}

// ───────────────────────── update 定义与 shader uTime 检查 ─────────────────────────

function collectUpdateDefs(ast) {
  const defs = [], seen = new Set();
  const add = fn => {
    if (!isFnNode(fn) || seen.has(fn)) return;
    seen.add(fn);
    const paramNames = [];
    let unparsedParam = false;
    for (const p of fn.params) {
      if (p.type === 'Identifier') paramNames.push(p.name);
      else if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') paramNames.push(p.left.name);
      else unparsedParam = true;
    }
    const clocks = paramNames.length === 1
      ? (GLOBAL_TIME_PARAM_RE.test(paramNames[0]) ? [paramNames[0]] : [])
      : (paramNames.length > 1 ? [...new Set([paramNames[1], ...(GLOBAL_TIME_PARAM_RE.test(paramNames[0]) ? [paramNames[0]] : [])])] : []);
    defs.push({ fn, isArrow: fn.type === 'ArrowFunctionExpression', paramNames, unparsedParam, clocks });
  };
  walk(ast, node => {
    if (node.type === 'FunctionDeclaration' && node.id?.name === 'update') add(node);
    else if ((node.type === 'Property' || node.type === 'MethodDefinition') && staticKey(node.key, node.computed) === 'update' && isFnNode(node.value)) add(node.value);
    else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === 'update' && isFnNode(node.init)) add(node.init);
    else if (node.type === 'AssignmentExpression' && isFnNode(node.right)) {
      const l = node.left;
      if ((l.type === 'Identifier' && l.name === 'update') || (l.type === 'MemberExpression' && staticKey(l.property, l.computed) === 'update')) add(node.right);
    }
  });
  return defs;
}

function isShaderUTimeAssign(node) {
  if (node?.type !== 'AssignmentExpression' || node.operator !== '=') return null;
  const l = unwrapChain(node.left), r = node.right;
  if (l?.type !== 'MemberExpression' || staticKey(l.property, l.computed) !== 'value') return null;
  const obj = unwrapChain(l.object);
  const isUTime = (obj?.type === 'Identifier' && obj.name === 'uTime') || (obj?.type === 'MemberExpression' && staticKey(obj.property, obj.computed) === 'uTime');
  if (!isUTime || r?.type !== 'Identifier' || !SHADER_TIME_NAME_RE.test(r.name)) return null;
  return r.name;
}

function hasRenderParamsGlobalTime(ast) {
  let hit = false;
  const checkObj = expr => {
    if (expr?.type !== 'ObjectExpression') return false;
    return expr.properties.some(p => p.type === 'Property' && p.value?.type === 'Identifier' && SHADER_TIME_NAME_RE.test(p.value.name));
  };
  walk(ast, node => {
    if (hit) return false;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === 'params' && checkObj(node.init)) hit = true;
    else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && node.left.name === 'params' && checkObj(node.right)) hit = true;
  });
  return hit;
}

// 是否可能引用到 update。渲染器无条件把全局时间作为第 0 个实参交给 window.render，入口形参叫什么、怎么绑定
// （默认值 / rest / 解构 / arguments）静态都追不全，所以这里只按 Fail-Closed 识别调用点，不按形参名字判断页面有没有时钟输入：
// 追不到键名的计算成员访问 obj[k]、解构或别名带出的 update、拼出来的 'update' 字符串都算，唯独 update 自身的定义键不算。
function mayReferenceUpdate(node, parent) {
  if (node.type === 'MemberExpression') {
    const k = staticKey(node.property, node.computed);
    return k === 'update' || (node.computed && k === null);
  }
  if (node.type === 'Identifier') {
    return node.name === 'update' && !(parent && (
      (parent.type === 'FunctionDeclaration' && parent.id === node)
      || (parent.type === 'VariableDeclarator' && parent.id === node)
      || (parent.type === 'MethodDefinition' && parent.key === node)
      || (parent.type === 'Property' && parent.key === node && isFnNode(parent.value))
    ));
  }
  return (node.type === 'Literal' || node.type === 'TemplateLiteral') && staticKey(node, true) === 'update';
}

// ───────────────────────── 1. auditShotSourceClock ─────────────────────────

const MAX_FIXED_POINT_PASSES = 64;

function memoKeyForSource(input) {
  if (!isShotSourceInput(input)) return null;
  if (typeof input === 'string') return `s:${input}`;
  return `o:${JSON.stringify([input.entry, input.entryPath ?? '', input.imports === undefined ? 'u' : input.imports])}`;
}

const auditMemo = new Map();
export function auditShotSourceClock(sourceCode) {
  const key = memoKeyForSource(sourceCode);
  if (key === null) return auditUncached(sourceCode);
  let hit = auditMemo.get(key);
  if (hit === undefined) { if (auditMemo.size >= 128) auditMemo.clear(); hit = auditUncached(sourceCode); auditMemo.set(key, hit); }
  return hit;
}

function findReflectiveUpdateViolation(ast, reflTracker = null) {
  const sc = reflTracker ? null : buildScopes(ast);
  const rt = reflTracker ?? collectReflectionAliases(ast, sc, collectGlobalAliases(ast, sc));
  let err = null;
  walk(ast, node => {
    if (err || node.type !== 'CallExpression') return;
    const info = rt.callInfo(node);
    if (!info || !['defineProperty', 'defineProperties', 'set', 'assign'].includes(info.method)) return;
    if (info.dynamicArgs && info.method !== 'assign') { err = 'reflective update definition is not provable'; return false; }
    eachReflWriteEntry(info, k => { if (k === 'update') err = 'reflective update definition is not provable'; });
    if (err) return false;
  });
  return err;
}

export function classifyImportSpec(spec) {
  if (typeof spec !== 'string' || !spec || spec.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) return 'protocol';
  // 开头的百分号编码点段（%2e / %2e%2e）在 URL 解析里等同 . / ..，是相对路径；带编码的「裸包名」不是合法包名，一律按本地模块要源码
  if (!spec.startsWith('.') && !/^(?:\.|%2e){1,2}(?:[/?#]|$)/i.test(spec)) return spec.includes('%') ? 'local' : 'bare';
  // 只有一路向上、进 engine/ 之后不再回跳的才是引擎模块：../engine/../x.js 回跳出去了，按本地模块处理（必须有源码）
  const engine = /^((?:\.\.\/)+engine\/)(.*)$/.exec(spec);
  return engine && !engine[2].split('/').includes('..') ? 'engine' : 'local';
}

// ───────────────────────── 本地导入的 URL 规范化（Server-Aligned，Fail-Closed）─────────────────────────
// 生产静态服务器（engine/render/lib/server.mjs 的 resolveRequest）回答请求时先剥 ?query / #hash，再 decodeURIComponent 一次，
// 含 NUL 或反斜杠直接 400；只有扩展名（不区分大小写）是 .js / .mjs / .cjs 的文件才以 JavaScript 提供。
// 采集器与证明器共用下面这一套：先按服务器的口径解码再认路径，证明器不会比服务器更宽松——服务器能当 JS 执行的导入一律要源码。
// server.mjs 的 MIME 表里绝不以 JavaScript 提供的扩展名；.ts 不在其中，照样按「认不出」处理，不在这里放行
const NON_JS_STATIC_EXTS = new Set('html htm json map css txt md csv png jpg jpeg webp gif svg avif ktx2 hdr exr woff2 woff ttf otf wav mp3 ogg m4a mp4 webm glb gltf bin wasm'.split(' '));

/** 与服务器同源：解码一条导入 spec 的路径部分（剥 ? / # 后 decodeURIComponent 一次）；解码失败、含 NUL 或反斜杠返回 null。 */
export function decodeImportPath(spec) {
  let p;
  try { p = decodeURIComponent(String(spec).split('?')[0].split('#')[0]); } catch { return null; }
  return p.includes('\0') || p.includes('\\') ? null : p;
}

// 与 path.extname 一致：点开头的文件名（./.js）没有扩展名
const importExt = p => { const base = p.slice(p.lastIndexOf('/') + 1), dot = base.lastIndexOf('.'); return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''; };

/**
 * 一条静态导入要不要源码（采集器与证明器同一口径）：
 *   'module'   要在源码表里找到——服务器可能当 JS 执行的，以及形态不规范、认不出的（无扩展名、未知扩展名、百分号编码、? / #、解码失败、反斜杠）；
 *   'asset'    原样不带任何编码与查询串、扩展名明确属于服务器绝不以 JS 提供的静态资源；
 *   'external' 裸包与协议 / 绝对路径导入。
 */
export function classifyLocalImport(spec) {
  const kind = classifyImportSpec(spec);
  if (kind !== 'local' && kind !== 'engine') return 'external';
  const decoded = decodeImportPath(spec);
  return decoded !== null && decoded === spec && NON_JS_STATIC_EXTS.has(importExt(spec)) ? 'asset' : 'module';
}

/** 把 fromKey 所在模块里写的相对导入 spec 解析成相对作品目录的规范路径；越出作品目录、解码失败或含 NUL / 反斜杠返回 null。 */
export function resolveModuleKey(fromKey, spec) {
  const decoded = decodeImportPath(spec);
  if (decoded === null) return null;
  const segs = [];
  const dir = fromKey.includes('/') ? fromKey.slice(0, fromKey.lastIndexOf('/')) : '';
  for (const part of `${dir}/${decoded}`.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!segs.length) return null; segs.pop(); } else segs.push(part);
  }
  return segs.join('/');
}

/** 采集器用：列出一份模块源码的全部静态导入 spec（与审计器同一个解析器）；解析不了返回 null。 */
export function listStaticImportSpecifiers(src) {
  const ast = parseAst(src);
  if (!ast) return null;
  return (ast.body ?? []).filter(st => st.type === 'ImportDeclaration' && typeof st.source?.value === 'string').map(st => st.source.value);
}

// 引擎形态的 spec 只有原样（不带编码 / 查询串）且解析后真的离开作品目录才算引擎：作品目录里自造的 engine/ 子目录、
// 编码过的路径都仍是本地模块，必须有源码；离开作品目录的引擎导入返回 null（不需要源码）
function requiredModuleKey(fromKey, spec) {
  if (classifyLocalImport(spec) !== 'module') return null;
  const kind = decodeImportPath(spec) === spec ? classifyImportSpec(spec) : 'local';
  const key = resolveModuleKey(fromKey, spec);
  return kind === 'engine' ? key : key ?? '';
}

function checkModuleImports(ast) {
  for (const st of ast.body ?? []) {
    if (st.type === 'ExportAllDeclaration') return 're-export (export *) is not provable';
    if (st.type === 'ExportNamedDeclaration' && st.source) return 're-export (export … from) is not provable';
    if (st.type === 'ImportDeclaration') {
      const spec = st.source?.value;
      if (!st.specifiers.length) return `side-effect import '${spec}' is not provable`;
      if (classifyImportSpec(spec) === 'protocol') return `unsupported import specifier '${spec}' is not provable`;
    }
  }
  return null;
}

// 未识别的纯字符串源码没有路径，只有在「整个程序只有一条需要源码的本地导入、只传了一份字符串」时才没有歧义：
// 那份字符串只能就是这条导入的模块，按唯一解登记；多导入、传了多条、或字符串自己还有本地导入，一律拒证。
function resolveUnidentifiedImports(entryAst, importAsts, legacyAsts, records, entryKey) {
  if (!legacyAsts.length) return null;
  const requiredKeys = (ast, from) => (ast.body ?? []).filter(st => st.type === 'ImportDeclaration').map(st => requiredModuleKey(from, st.source?.value)).filter(k => k !== null);
  const entryKeys = requiredKeys(entryAst, entryKey);
  const edges = entryKeys.length + importAsts.reduce((n, ast) => n + requiredKeys(ast, '').length, 0);
  if (!edges) return null;
  if (legacyAsts.length !== 1 || records.size || edges !== 1 || !entryKeys[0]) {
    return 'unidentified imported module source: local imports need one identified { path, source } record per import';
  }
  records.set(entryKeys[0], legacyAsts[0]);
  return null;
}

// 完整本地导入源码覆盖：入口与每一份已采集模块的每一条本地静态导入，都要在带路径的源码表里按解析路径找到模块，
// 找到就继续沿它的导入走（传递导入、共享模块、环都按路径去重）。少任何一条都拒证。
function findImportCoverageViolation(entryAst, records, entryKey) {
  const queue = [{ ast: entryAst, key: entryKey }, ...[...records].map(([key, ast]) => ({ ast, key }))];
  const visited = new Set([entryKey]);
  while (queue.length) {
    const { ast, key: from } = queue.pop();
    for (const st of ast.body ?? []) {
      if (st.type !== 'ImportDeclaration') continue;
      const key = requiredModuleKey(from, st.source.value);
      if (key === null) continue;
      const target = records.get(key);
      if (!target) return `missing imported module source for '${st.source.value}'`;
      if (!visited.has(key)) { visited.add(key); queue.push({ ast: target, key }); }
    }
  }
  return null;
}

const findImportGraphViolation = (entryAst, importAsts) => checkModuleImports(entryAst) || importAsts.map(checkModuleImports).find(Boolean) || null;

const isPrototypeExpr = n => { const c = unwrapChain(n); return c?.type === 'MemberExpression' && ['prototype', '__proto__'].includes(staticKey(c.property, c.computed)); };
const eachWriteLeaf = (pat, cb) => {
  if (!pat) return;
  const t = unwrapChain(pat);
  if (t.type === 'AssignmentPattern') eachWriteLeaf(t.left, cb);
  else if (t.type === 'RestElement') eachWriteLeaf(t.argument, cb);
  else if (t.type === 'ArrayPattern') { for (const el of t.elements) eachWriteLeaf(el, cb); }
  else if (t.type === 'ObjectPattern') { for (const p of t.properties) eachWriteLeaf(p.type === 'RestElement' ? p.argument : p.value, cb); }
  else cb(t);
};
const eachStmtWriteLeaf = (node, cb) => {
  if (node.type === 'AssignmentExpression') eachWriteLeaf(node.left, cb);
  else if (node.type === 'UpdateExpression') eachWriteLeaf(node.argument, cb);
  else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type !== 'VariableDeclaration') eachWriteLeaf(node.left, cb);
  else if (node.type === 'UnaryExpression' && node.operator === 'delete') eachWriteLeaf(node.argument, cb);
};
const eachReflWriteEntry = (info, cb) => {
  const { method: m, args, dynamicArgs } = info;
  if (dynamicArgs) { cb(null, null); return; }
  if (m === 'defineProperty' || m === 'set' || m === 'deleteProperty') cb(staticKey(args[1], true), args[2] ?? null);
  else if (m === 'defineProperties') {
    if (args[1]?.type !== 'ObjectExpression') cb(null, null);
    else for (const p of args[1].properties) cb(p.type === 'Property' ? staticKey(p.key, p.computed) : null, p.value ?? null);
  } else if (m === 'assign') {
    for (const a of args.slice(1)) {
      if (a?.type !== 'ObjectExpression') cb(null, null);
      else for (const p of a.properties) cb(p.type === 'Property' ? staticKey(p.key, p.computed) : null, p.value ?? null);
    }
  }
};

function findDynamicCodeViolation(ast, sc = null) {
  const scopes = sc ?? buildScopes(ast);
  let err = null;
  walk(ast, (node, parent) => {
    if (err) return false;
    if (node.type === 'WithStatement') { err = 'with statement is not provable'; return false; }
    // 动态 import() 的模块源码不进镜头源码收集，读不到就无法审计
    if (node.type === 'ImportExpression' || node.type === 'DynamicImport') { err = 'dynamic import() is not provable'; return false; }
    if (node.type === 'Identifier' && node.name === 'eval' && !isNonReadIdent(node, parent)) {
      err = 'dynamic code execution (eval) is not provable';
      return false;
    }
    if (node.type === 'Identifier' && (node.name === 'Function' || node.name === 'Proxy') && !isNonReadIdent(node, parent) && scopes.resolve(node, node.name) === null) {
      err = node.name === 'Proxy' ? 'Proxy is not provable' : 'dynamic code execution (Function) is not provable';
      return false;
    }
    if (node.type === 'MemberExpression' && staticKey(node.property, node.computed) === 'eval') {
      err = 'dynamic code execution (eval) is not provable';
      return false;
    }
    // 定时器只接受函数字面量或具名回调：字符串首参会被当脚本求值，其余形态（取属性、调用的返回值）追不到是不是函数
    if (node.type === 'CallExpression') {
      const callee = unwrapChain(node.callee);
      const timerName = callee?.type === 'Identifier' && scopes.resolve(callee, callee.name) === null && TIMER_GLOBALS.has(callee.name) ? callee.name
        : (callee?.type === 'MemberExpression' && !callee.computed && isUnshadowedGlobal(unwrapChain(callee.object), scopes) && TIMER_GLOBALS.has(callee.property?.name) ? callee.property.name : null);
      if (timerName && !(node.arguments.length === 0 && TIMER_NO_STRING_OK.has(timerName))) {
        const cb = unwrapChain(node.arguments[0] ?? { type: 'Empty' });
        if (cb.type === 'Identifier' || cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression') return;
        err = cb.type === 'Literal' || cb.type === 'TemplateLiteral' ? `string ${timerName} callback is dynamic code execution` : `${timerName} callback is not a provable function`;
        return false;
      }
      const calleeKey = callee?.type === 'MemberExpression' ? staticKey(callee.property, callee.computed) : null;
      const attrIdx = calleeKey === 'createElement' ? 0 : (calleeKey === 'createElementNS' || calleeKey === 'setAttributeNS' ? 1 : (calleeKey === 'setAttribute' ? 0 : -1));
      if (attrIdx >= 0) {
        const tag = staticKey(node.arguments[attrIdx] ?? null, true);
        if (tag !== null && calleeKey.startsWith('createElement') && tag.toLowerCase() === 'script') { err = 'script element injection is dynamic code execution'; return false; }
        if (tag !== null && calleeKey.startsWith('setAttribute') && /^on[a-z]/i.test(tag)) { err = `event handler attribute '${tag}' is dynamic code execution`; return false; }
      }
    }
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = unwrapChain(node.callee);
      if ((callee?.type === 'Identifier' && callee.name === 'Function')
        || (callee?.type === 'MemberExpression' && staticKey(callee.property, callee.computed) === 'Function')) {
        err = 'dynamic code execution (Function) is not provable';
        return false;
      }
      if (node.type === 'NewExpression' && callee?.type === 'Identifier' && callee.name === 'Proxy') {
        err = 'Proxy is not provable';
        return false;
      }
      if (node.type === 'CallExpression' && callee?.type === 'MemberExpression'
        && callee.object?.type === 'Identifier' && callee.object.name === 'Proxy'
        && staticKey(callee.property, callee.computed) === 'revocable') {
        err = 'Proxy is not provable';
        return false;
      }
    }
    if (node.type === 'MemberExpression' && staticKey(node.property, node.computed) === 'constructor') {
      const obj = unwrapChain(node.object);
      if (obj?.type === 'MemberExpression' && staticKey(obj.property, obj.computed) === 'constructor') {
        err = 'dynamic code execution (Function) is not provable';
        return false;
      }
    }
  });
  return err;
}

function collectReflectionAliases(ast, sc, globalTracker) {
  const nsAliases = new Map(), methodAliases = new Map(), isGlobal = globalTracker.isGlobalRef;
  const nsOf = n => {
    const c = unwrapChain(n);
    if (c?.type === 'Identifier') { const b = sc.resolve(c, c.name); return b === null ? ((c.name === 'Object' || c.name === 'Reflect') ? c.name : null) : (nsAliases.get(b) ?? null); }
    const k = c?.type === 'MemberExpression' && isGlobal(c.object) ? staticKey(c.property, c.computed) : null;
    return (k === 'Object' || k === 'Reflect') ? k : null;
  };
  const methodOf = n => {
    const c = unwrapChain(n);
    if (c?.type === 'Identifier') return methodAliases.get(sc.resolve(c, c.name)) ?? null;
    if (c?.type === 'MemberExpression') {
      const ns = nsOf(c.object), m = staticKey(c.property, c.computed);
      return (ns && m) ? { ns, method: m, bound: false } : (m === 'bind' ? methodOf(c.object) : null);
    }
    const inner = c?.type === 'CallExpression' && c.callee?.type === 'MemberExpression' && staticKey(c.callee.property, c.callee.computed) === 'bind' ? methodOf(c.callee.object) : null;
    return inner ? { ...inner, bound: inner.bound || c.arguments.length > 1 } : null;
  };
  let changed = 0, converged = false;
  const setNs = (b, ns) => { if (b && ns && !nsAliases.has(b)) { nsAliases.set(b, ns); changed++; } };
  const setM = (b, info) => { if (b && info && (!methodAliases.has(b) || (info.bound && !methodAliases.get(b).bound))) { methodAliases.set(b, info); changed++; } };
  const bindPat = (pat, rhs) => {
    const r = unwrapChain(rhs);
    if (!pat || !r) return;
    if (pat.type === 'Identifier') { const b = sc.resolve(pat, pat.name); setNs(b, nsOf(r)); setM(b, methodOf(r)); }
    else if (pat.type === 'AssignmentPattern') { bindPat(pat.left, r); bindPat(pat.left, pat.right); }
    else if (pat.type === 'ObjectPattern') {
      const ns = nsOf(r);
      for (const p of pat.properties) {
        const k = p.type === 'Property' ? staticKey(p.key, p.computed) : null;
        if (!k) continue;
        if (ns && p.value.type === 'Identifier') setM(sc.resolve(p.value, p.value.name), { ns, method: k, bound: false });
        else if (isGlobal(r) && (k === 'Object' || k === 'Reflect') && p.value.type === 'Identifier') setNs(sc.resolve(p.value, p.value.name), k);
        else if (r.type === 'ObjectExpression') { const m = r.properties.find(rp => rp.type === 'Property' && staticKey(rp.key, rp.computed) === k); if (m) bindPat(p.value, m.value); }
      }
    }
  };
  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
    const before = changed;
    walk(ast, n => { if (n.type === 'VariableDeclarator' && n.init) bindPat(n.id, n.init); else if (n.type === 'AssignmentExpression') bindPat(n.left, n.right); });
    if (changed === before) { converged = true; break; }
  }
  const applyArgs = a => { const arr = unwrapChain(a); return arr?.type === 'ArrayExpression' ? { args: arr.elements.filter(Boolean), dynamicArgs: arr.elements.some(el => !el || el.type === 'SpreadElement') } : { args: [], dynamicArgs: true }; };
  const callInfo = node => {
    if (node?.type !== 'CallExpression') return null;
    const cal = unwrapChain(node.callee), d = methodOf(cal);
    if (d) {
      if (d.ns === 'Reflect' && d.method === 'apply') { const inner = d.bound ? null : methodOf(node.arguments[0]); return inner ? (inner.bound ? { ...inner, args: [], dynamicArgs: true } : { ...inner, ...applyArgs(node.arguments[2]) }) : null; }
      return { ...d, args: d.bound ? [] : node.arguments, dynamicArgs: d.bound || node.arguments.some(a => a?.type === 'SpreadElement') };
    }
    const w = cal?.type === 'MemberExpression' ? staticKey(cal.property, cal.computed) : null;
    const inner = (w === 'call' || w === 'apply') ? methodOf(cal.object) : null;
    if (!inner) return null;
    if (inner.bound) return { ...inner, args: [], dynamicArgs: true };
    return w === 'call' ? { ...inner, args: node.arguments.slice(1), dynamicArgs: node.arguments.slice(1).some(a => a?.type === 'SpreadElement') } : { ...inner, ...applyArgs(node.arguments[1]) };
  };
  return { callInfo, nsOf, methodOf, isReflectApply: n => { const m = methodOf(n?.callee); return Boolean(m && m.ns === 'Reflect' && m.method === 'apply'); }, converged };
}

function collectGlobalAliases(ast, sc) {
  const globalAliases = new Set();
  const globalContainers = new Set();
  const returnsGlobal = new Set();
  const returnsGlobalContainer = new Set();
  const fnsByBinding = new Map();
  const addFn = (b, fn) => {
    if (!b || !fn) return;
    let set = fnsByBinding.get(b);
    if (!set) { set = new Set(); fnsByBinding.set(b, set); }
    set.add(fn);
  };
  const collectExprFns = (expr, out) => {
    const cur = unwrapChain(expr);
    if (!cur) return;
    if (isFnNode(cur)) { out.push(cur); return; }
    if (cur.type === 'Identifier') {
      const b = sc.resolve(cur, cur.name);
      if (b && fnsByBinding.has(b)) for (const f of fnsByBinding.get(b)) out.push(f);
      return;
    }
    if (cur.type === 'ObjectExpression') {
      for (const p of cur.properties) collectExprFns(p.type === 'SpreadElement' ? p.argument : p.value, out);
    } else if (cur.type === 'ArrayExpression') {
      for (const el of cur.elements) if (el) collectExprFns(el.type === 'SpreadElement' ? el.argument : el, out);
    } else if (cur.type === 'ClassExpression') {
      for (const m of cur.body?.body ?? []) if (m.type === 'MethodDefinition' && isFnNode(m.value)) out.push(m.value);
    } else if (cur.type === 'ConditionalExpression') {
      collectExprFns(cur.consequent, out); collectExprFns(cur.alternate, out);
    } else if (cur.type === 'LogicalExpression') {
      collectExprFns(cur.left, out); collectExprFns(cur.right, out);
    } else if (cur.type === 'SequenceExpression' && cur.expressions.length) {
      collectExprFns(cur.expressions.at(-1), out);
    }
  };
  let fnConverged = false;
  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
    let before = 0;
    for (const s of fnsByBinding.values()) before += s.size;
    walk(ast, node => {
      if (node.type === 'FunctionDeclaration' && node.id) {
        addFn(sc.resolve(node.id, node.id.name), node);
      } else if (node.type === 'ClassDeclaration' && node.id) {
        const b = sc.resolve(node.id, node.id.name);
        for (const m of node.body?.body ?? []) if (m.type === 'MethodDefinition' && isFnNode(m.value)) addFn(b, m.value);
      } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const b = sc.resolve(node.id, node.id.name);
        const fns = []; collectExprFns(node.init, fns);
        for (const f of fns) addFn(b, f);
      } else if (node.type === 'AssignmentExpression') {
        const r = node.left.type === 'Identifier' ? node.left : (node.left.type === 'MemberExpression' ? rootIdentifier(node.left.object) : null);
        if (r) {
          const b = sc.resolve(r, r.name);
          const fns = []; collectExprFns(node.right, fns);
          for (const f of fns) addFn(b, f);
        }
      }
    });
    let after = 0;
    for (const s of fnsByBinding.values()) after += s.size;
    if (after === before) { fnConverged = true; break; }
  }
  const resolveFns = expr => {
    const cur = unwrapChain(expr);
    if (!cur) return [];
    if (isFnNode(cur)) return [cur];
    if (cur.type === 'Identifier') {
      const b = sc.resolve(cur, cur.name);
      return b && fnsByBinding.has(b) ? [...fnsByBinding.get(b)] : [];
    }
    if (cur.type === 'MemberExpression') {
      const r = rootIdentifier(cur.object);
      const b = r ? sc.resolve(r, r.name) : null;
      return b && fnsByBinding.has(b) ? [...fnsByBinding.get(b)] : [];
    }
    if (cur.type === 'SequenceExpression' && cur.expressions.length) return resolveFns(cur.expressions.at(-1));
    if (cur.type === 'ConditionalExpression') return [...resolveFns(cur.consequent), ...resolveFns(cur.alternate)];
    if (cur.type === 'LogicalExpression') return [...resolveFns(cur.left), ...resolveFns(cur.right)];
    return [];
  };
  const isGlobalContainerExpr = n => {
    const cur = unwrapChain(n);
    if (!cur) return false;
    if (cur.type === 'Identifier') {
      const b = sc.resolve(cur, cur.name);
      return Boolean(b && globalContainers.has(b));
    }
    if (cur.type === 'ArrayExpression') {
      return cur.elements.some(el => {
        if (!el) return false;
        const item = el.type === 'SpreadElement' ? el.argument : el;
        return isGlobalExpr(item) || isGlobalContainerExpr(item);
      });
    }
    if (cur.type === 'ObjectExpression') {
      return cur.properties.some(p => {
        const val = p.type === 'SpreadElement' ? p.argument : p.value;
        return isGlobalExpr(val) || isGlobalContainerExpr(val);
      });
    }
    if (cur.type === 'CallExpression') {
      return resolveFns(cur.callee).some(fn => returnsGlobalContainer.has(fn));
    }
    if (cur.type === 'SequenceExpression' && cur.expressions.length) return isGlobalContainerExpr(cur.expressions.at(-1));
    if (cur.type === 'ConditionalExpression') return isGlobalContainerExpr(cur.consequent) || isGlobalContainerExpr(cur.alternate);
    if (cur.type === 'LogicalExpression') return isGlobalContainerExpr(cur.left) || isGlobalContainerExpr(cur.right);
    return false;
  };
  const isGlobalExpr = n => {
    const cur = unwrapChain(n);
    if (!cur) return false;
    if (cur.type === 'Identifier') {
      const b = sc.resolve(cur, cur.name);
      return (b === null && GLOBAL_REF_OBJECTS.has(cur.name)) || (b !== null && globalAliases.has(b));
    }
    if (cur.type === 'MemberExpression' || cur.type === 'OptionalMemberExpression') {
      const obj = unwrapChain(cur.object);
      if (isGlobalContainerExpr(obj)) return true;
      const k = staticKey(cur.property, cur.computed);
      if (k && WINDOW_PATH_GETTERS.has(k)) return true;
      return Boolean(k && GLOBAL_REF_OBJECTS.has(k) && isGlobalExpr(obj));
    }
    if (cur.type === 'CallExpression') {
      return resolveFns(cur.callee).some(fn => returnsGlobal.has(fn));
    }
    if (cur.type === 'SequenceExpression' && cur.expressions.length) return isGlobalExpr(cur.expressions.at(-1));
    if (cur.type === 'ConditionalExpression') return isGlobalExpr(cur.consequent) || isGlobalExpr(cur.alternate);
    if (cur.type === 'LogicalExpression') return isGlobalExpr(cur.left) || isGlobalExpr(cur.right);
    return false;
  };
  const bindAlias = (pat, rhs, fromGlobalContainer = false) => {
    if (!pat) return;
    const r = unwrapChain(rhs);
    if (r?.type === 'SequenceExpression' && r.expressions.length) { bindAlias(pat, r.expressions.at(-1), fromGlobalContainer); return; }
    if (r?.type === 'ConditionalExpression') { bindAlias(pat, r.consequent, fromGlobalContainer); bindAlias(pat, r.alternate, fromGlobalContainer); return; }
    if (r?.type === 'LogicalExpression') { bindAlias(pat, r.left, fromGlobalContainer); bindAlias(pat, r.right, fromGlobalContainer); return; }
    if (pat.type === 'Identifier') {
      const b = sc.resolve(pat, pat.name);
      if (!b) return;
      if (fromGlobalContainer || (r && isGlobalExpr(r))) globalAliases.add(b);
      else if (r && isGlobalContainerExpr(r)) globalContainers.add(b);
    } else if (pat.type === 'AssignmentPattern') {
      bindAlias(pat.left, r, fromGlobalContainer);
      bindAlias(pat.left, pat.right, false);
    } else if (pat.type === 'RestElement') {
      if (fromGlobalContainer || (r && (isGlobalExpr(r) || isGlobalContainerExpr(r)))) {
        for (const id of collectPatternIds(pat.argument)) {
          const b = sc.resolve(id, id.name);
          if (b) globalContainers.add(b);
        }
      }
    } else if (pat.type === 'ArrayPattern') {
      const rIsArr = r?.type === 'ArrayExpression';
      const hasSpread = rIsArr && r.elements.some(el => el?.type === 'SpreadElement');
      const rIsCont = fromGlobalContainer || Boolean(r && isGlobalContainerExpr(r));
      for (let i = 0; i < pat.elements.length; i++) {
        const el = pat.elements[i];
        if (!el) continue;
        if (el.type === 'RestElement') {
          if (rIsCont) bindAlias(el, r, true);
        } else if (rIsArr && !hasSpread) {
          bindAlias(el, r.elements[i] ?? null, false);
        } else {
          bindAlias(el, null, rIsCont);
        }
      }
    } else if (pat.type === 'ObjectPattern') {
      const rIsGlobal = fromGlobalContainer || Boolean(r && isGlobalExpr(r));
      const rIsObj = r?.type === 'ObjectExpression';
      const objHasUnknown = rIsObj && r.properties.some(rp => rp.type === 'SpreadElement' || (rp.type === 'Property' && staticKey(rp.key, rp.computed) === null));
      const rIsCont = fromGlobalContainer || Boolean(r && isGlobalContainerExpr(r));
      for (const prop of pat.properties) {
        if (prop.type === 'RestElement') {
          if (rIsGlobal || rIsCont) bindAlias(prop, r, true);
          continue;
        }
        const pk = staticKey(prop.key, prop.computed);
        if (rIsGlobal && pk && GLOBAL_REF_OBJECTS.has(pk)) {
          bindAlias(prop.value, null, true);
        } else if (rIsObj && !objHasUnknown && pk !== null) {
          let match = null;
          for (const rp of r.properties) if (rp.type === 'Property' && staticKey(rp.key, rp.computed) === pk) match = rp;
          bindAlias(prop.value, match ? match.value : null, false);
        } else if (rIsCont) {
          bindAlias(prop.value, null, true);
        } else {
          bindAlias(prop.value, null, false);
        }
      }
    }
  };
  const propagateCallArgs = (fns, args) => {
    if (!fns.length || !args.length) return;
    const hasSpread = args.some(a => a?.type === 'SpreadElement');
    const anyGlobal = hasSpread && args.some(a => {
      if (!a) return false;
      const v = a.type === 'SpreadElement' ? a.argument : a;
      return isGlobalExpr(v) || isGlobalContainerExpr(v);
    });
    for (const fn of fns) {
      if (anyGlobal) { for (const p of fn.params) bindAlias(p, null, true); continue; }
      for (let i = 0; i < fn.params.length; i++) {
        const p = fn.params[i];
        if (p.type === 'RestElement') {
          if (args.slice(i).some(a => a && (isGlobalExpr(a) || isGlobalContainerExpr(a)))) bindAlias(p, null, true);
        } else if (i < args.length && args[i]) {
          bindAlias(p, args[i], false);
        }
      }
    }
  };
  let converged = false;
  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
    const before = globalAliases.size + globalContainers.size + returnsGlobal.size + returnsGlobalContainer.size;
    walk(ast, node => {
      if (node.type === 'VariableDeclarator' && node.init) bindAlias(node.id, node.init);
      else if (node.type === 'AssignmentExpression') bindAlias(node.left, node.right);
      else if (isFnNode(node)) {
        for (const p of node.params) bindAlias(p, null);
        if (node.type === 'ArrowFunctionExpression' && node.body?.type !== 'BlockStatement') {
          if (isGlobalExpr(node.body)) returnsGlobal.add(node);
          if (isGlobalContainerExpr(node.body)) returnsGlobalContainer.add(node);
        } else if (node.body?.type === 'BlockStatement') {
          walk(node.body, n => {
            if (n !== node && isFnNode(n)) return false;
            if (n.type === 'ReturnStatement' && n.argument) {
              if (isGlobalExpr(n.argument)) returnsGlobal.add(node);
              if (isGlobalContainerExpr(n.argument)) returnsGlobalContainer.add(node);
            }
          });
        }
      } else if (node.type === 'CallExpression') {
        const callee = unwrapChain(node.callee);
        propagateCallArgs(resolveFns(callee), node.arguments);
        if (callee?.type === 'MemberExpression') {
          const mName = staticKey(callee.property, callee.computed);
          if ((mName === 'call' || mName === 'bind') && node.arguments.length >= 2) {
            propagateCallArgs(resolveFns(callee.object), node.arguments.slice(1));
          } else if (mName === 'apply' && node.arguments.length >= 2 && (isGlobalExpr(node.arguments[1]) || isGlobalContainerExpr(node.arguments[1]))) {
            for (const fn of resolveFns(callee.object)) for (const p of fn.params) bindAlias(p, null, true);
          } else if (mName === 'apply' && isUnshadowedGlobal(unwrapChain(callee.object), sc, new Set(['Reflect'])) && node.arguments.length >= 3
            && (isGlobalExpr(node.arguments[2]) || isGlobalContainerExpr(node.arguments[2]))) {
            for (const fn of resolveFns(node.arguments[0])) for (const p of fn.params) bindAlias(p, null, true);
          }
          if (isGlobalContainerExpr(callee.object)) {
            for (const arg of node.arguments) {
              for (const fn of resolveFns(arg)) if (fn.params[0]) bindAlias(fn.params[0], null, true);
            }
          }
        }
      }
    });
    const after = globalAliases.size + globalContainers.size + returnsGlobal.size + returnsGlobalContainer.size;
    if (after === before) { converged = true; break; }
  }
  return { isGlobalRef: isGlobalExpr, isGlobalContainer: isGlobalContainerExpr, converged: fnConverged && converged };
}

function auditUncached(sourceCode) {
  if (!acorn) return { usesGlobalTime: true, reason: 'acorn-unavailable', reasons: ['acorn-unavailable'] };
  const files = typeof sourceCode === 'string'
    ? (sourceCode.trim() ? [sourceCode] : null)
    : (isShotSourceInput(sourceCode) ? [sourceCode.entry, ...(sourceCode.imports ?? []).map(it => typeof it === 'string' ? it : it.source)] : null);
  if (!files) return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  const asts = [];
  for (const src of files) {
    if (!src.trim()) continue;
    const ast = parseAst(src);
    if (!ast) return { usesGlobalTime: true, reason: 'unlexable-source', reasons: ['unlexable-source'] };
    asts.push(ast);
  }
  if (!asts.length) return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  const reasons = [];
  let matchedUpdate = false, unparsedParam = false, shaderBound = false, renderParamsGlobal = false;
  let hasUpdateCallSite = false;
  for (const ast of asts) {
    const dynErr = checkModuleImports(ast) || findDynamicCodeViolation(ast) || findReflectiveUpdateViolation(ast);
    if (dynErr) reasons.push(dynErr);
    const parents = collectParents(ast);
    const defs = collectUpdateDefs(ast);
    if (defs.length) matchedUpdate = true;
    for (const d of defs) {
      if (d.unparsedParam) { unparsedParam = true; continue; }
      for (const tName of d.clocks) {
        let read = false;
        walk(d.fn, (node, parent) => {
          if (read) return false;
          if (node.type !== 'Identifier' || node.name !== tName) return;
          if (isNonReadIdent(node, parent) || isPatternTarget(node, parent, parents)) return;
          if (parent?.type === 'AssignmentExpression' && parent.operator === '=' && parent.left === node) return;
          read = true;
        });
        if (read) reasons.push(`update() reads global time parameter '${tName}'`);
      }
    }
    walk(ast, (node, parent) => {
      if (!shaderBound && isShaderUTimeAssign(node)) shaderBound = true;
      if (mayReferenceUpdate(node, parent)) hasUpdateCallSite = true;
    });
    if (!renderParamsGlobal && hasRenderParamsGlobalTime(ast)) renderParamsGlobal = true;
  }
  if (shaderBound) reasons.push('shader uniform uTime bound to global t');
  if (renderParamsGlobal) reasons.push('render params pass global t');
  // 只要可能调用到 update 就必须由 proveShotLocalClock 正向证明；审计不再凭「形参名不像时间」直接放行 local
  if (hasUpdateCallSite && reasons.length === 0) reasons.push('update() call site requires shot-clock proof');
  if ((!matchedUpdate || unparsedParam) && reasons.length === 0) return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  return { usesGlobalTime: reasons.length > 0, ...(reasons.length > 0 ? { reason: reasons[0] } : {}), reasons };
}

// ───────────────────────── 2. proveShotLocalClock ─────────────────────────

function isLocationSearchExpr(node, scopes) {
  const n = unwrapChain(node);
  if (n?.type !== 'MemberExpression' || staticKey(n.property, n.computed) !== 'search') return false;
  const obj = unwrapChain(n.object);
  if (isUnshadowedGlobal(obj, scopes, LOCATION_OBJECTS)) return true;
  return obj?.type === 'MemberExpression' && staticKey(obj.property, obj.computed) === 'location'
    && isUnshadowedGlobal(obj.object, scopes);
}

function isHeadlessDisabledInit(expr, scopes, mutatedRenderGlobal = false, mutatedBenchGlobal = false) {
  if (!expr) return false;
  // 仅放行明确读未遮蔽 location.search 且匹配已知无头禁用参数 'bench'：绝不豁免任意字面量/变量构造或遮蔽的 URLSearchParams/location
  if (!mutatedBenchGlobal && expr.type === 'CallExpression' && expr.callee?.type === 'MemberExpression' && staticKey(expr.callee.property, expr.callee.computed) === 'has'
    && expr.arguments.length === 1 && expr.arguments[0]?.type === 'Literal' && expr.arguments[0].value === 'bench') {
    const obj = expr.callee.object;
    if (obj?.type === 'NewExpression' && isUnshadowedGlobal(obj.callee, scopes, URL_SEARCH_PARAMS_OBJECTS)
      && obj.arguments.length === 1 && isLocationSearchExpr(obj.arguments[0], scopes)) return true;
  }
  // !window.__RENDER 或 !bench && !window.__RENDER（接收者 window/globalThis/self 不得被词法遮蔽且 __RENDER 未在入口被改写）
  const isNotRender = n => !mutatedRenderGlobal && n?.type === 'UnaryExpression' && n.operator === '!'
    && n.argument?.type === 'MemberExpression' && isUnshadowedGlobal(n.argument.object, scopes)
    && staticKey(n.argument.property, n.argument.computed) === '__RENDER';
  if (isNotRender(expr)) return true;
  if (expr.type === 'LogicalExpression' && expr.operator === '&&') {
    return isNotRender(expr.left) || isNotRender(expr.right)
      || isHeadlessDisabledInit(expr.left, scopes, mutatedRenderGlobal, mutatedBenchGlobal)
      || isHeadlessDisabledInit(expr.right, scopes, mutatedRenderGlobal, mutatedBenchGlobal);
  }
  return false;
}

function isTrustedDomEventTarget(node, scopes, domElementBindings, { allowGlobal = true } = {}) {
  const cur = unwrapChain(node);
  if (!cur) return false;
  if (isUnshadowedGlobal(cur, scopes, allowGlobal ? DOM_GLOBAL_OBJECTS : DOCUMENT_GLOBAL)) return true;
  if (cur.type === 'Identifier') {
    const b = scopes.resolve(cur, cur.name);
    return Boolean(b && domElementBindings.has(b));
  }
  if (cur.type === 'MemberExpression') {
    const k = staticKey(cur.property, cur.computed);
    if (k === 'parentElement' || k === 'parentNode' || (isUnshadowedGlobal(unwrapChain(cur.object), scopes, DOCUMENT_GLOBAL) && k && DOM_STATIC_PROPS.has(k))) {
      return isTrustedDomEventTarget(cur.object, scopes, domElementBindings, { allowGlobal });
    }
    return false;
  }
  if (cur.type === 'CallExpression' && cur.callee?.type === 'MemberExpression') {
    const m = staticKey(cur.callee.property, cur.callee.computed);
    if (m && DOM_FACTORY_METHODS.has(m)) return isTrustedDomEventTarget(cur.callee.object, scopes, domElementBindings, { allowGlobal });
  }
  return false;
}

// 单源原型与内建篡改守卫（跨入口与全部本地导入模块，按未遮蔽词法绑定校验）：
//   __proto__ / setPrototypeOf（含解构、别名、静态字符串键与跟踪反射调用）、受保护内建写/动态属性访问及非新鲜容器动态写直接判 tampered；
//   .prototype / .constructor / getPrototypeOf 引用（不含 class constructor 声明）或受保护内建值逃逸叠加成员写/计算调用/反射写一律判 tampered。
function hasProtoOrBuiltinTampering(entryCtx, importCtxs) {
  let hasProtoOrEscapedBuiltin = false, hasAnyWrite = false;
  for (const { ast, scopes: sc, parents: modParents, globalTracker, reflTracker } of [entryCtx, ...importCtxs]) {
    if (!globalTracker.converged || !reflTracker.converged) return true;
    const fresh = collectFreshContainers(ast, sc), writeLeaves = new Set();
    const isFresh = n => { const c = unwrapChain(n); return c?.type === 'ObjectExpression' || c?.type === 'ArrayExpression' || (c?.type === 'Identifier' && fresh.has(sc.resolve(c, c.name))); };
    const isDirectBuiltin = n => { const c = unwrapChain(n), k = (c?.type === 'MemberExpression' || c?.type === 'OptionalMemberExpression') && globalTracker.isGlobalRef(c.object) ? staticKey(c.property, c.computed) : null; return (c?.type === 'Identifier' && PROTECTED_BUILTINS.has(c.name) && sc.resolve(c, c.name) === null) || Boolean(k && PROTECTED_BUILTINS.has(k)); };
    walk(ast, node => eachStmtWriteLeaf(node, t => writeLeaves.add(unwrapChain(t))));
    let tampered = false;
    const flagKey = k => { if (k && PROTO_FORBIDDEN_KEYS.has(k)) tampered = true; else if (k && PROTO_REF_KEYS.has(k)) hasProtoOrEscapedBuiltin = true; };
    walk(ast, (node, parent) => {
      if (tampered) return false;
      const p = parent ?? modParents.get(node), owner = p?.type === 'ChainExpression' ? modParents.get(p) : p;
      if (node.type === 'Literal' && typeof node.value === 'string') flagKey(node.value);
      else if (node.type === 'TemplateLiteral') flagKey(staticKey(node, true));
      else if (node.type === 'Identifier' && !isNonReadIdent(node, p)) { if (PROTO_FORBIDDEN_KEYS.has(node.name)) tampered = true; else if (node.name === 'getPrototypeOf') hasProtoOrEscapedBuiltin = true; }
      else if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
        const k = staticKey(node.property, node.computed); flagKey(k); if (k === 'constructor' || (node.computed && k === null)) hasAnyWrite = true;
        if (k && REFLECTIVE_MUTATORS.has(k)) { hasAnyWrite = true; if (node.type === 'MemberExpression' && reflTracker.nsOf(node.object) && !isTrackedReflAccess(node, modParents)) tampered = true; }
      } else if (node.type === 'Property' || (node.type === 'MethodDefinition' && node.kind !== 'constructor') || node.type === 'PropertyDefinition') {
        const k = staticKey(node.key, node.computed); flagKey(k);
        if (node.type === 'Property' && p?.type === 'ObjectPattern') { if (k && PROTECTED_BUILTINS.has(k)) hasProtoOrEscapedBuiltin = true; if (k === 'constructor' || (k && REFLECTIVE_MUTATORS.has(k)) || (node.computed && k === null)) hasAnyWrite = true; }
      }
      eachStmtWriteLeaf(node, t => {
        if (t.type === 'Identifier' && PROTECTED_BUILTINS.has(t.name) && sc.resolve(t, t.name) === null) tampered = true;
        else if (t.type === 'MemberExpression') {
          hasAnyWrite = true;
          const k = staticKey(t.property, t.computed);
          if (isDirectBuiltin(t.object) || (k && PROTECTED_BUILTINS.has(k) && globalTracker.isGlobalRef(t.object)) || (k === null && !isFresh(t.object))) tampered = true;
        }
      });
      if (!tampered && node.type === 'CallExpression') {
        const cal = unwrapChain(node.callee), info = reflTracker.callInfo(node);
        if ((cal?.type === 'MemberExpression' && cal.computed) || reflTracker.isReflectApply(node)) hasAnyWrite = true;
        if (info?.method === 'getPrototypeOf') hasProtoOrEscapedBuiltin = true;
        if (info && REFLECTIVE_MUTATORS.has(info.method)) {
          hasAnyWrite = true;
          if (info.method === 'setPrototypeOf' || info.dynamicArgs || isDirectBuiltin(info.args[0])) tampered = true;
          else if (globalTracker.isGlobalRef(info.args[0])) eachReflWriteEntry(info, k => { if (k === null || PROTECTED_BUILTINS.has(k)) tampered = true; });
        }
      }
      if (tampered || !(isDirectBuiltin(node) && (node.type !== 'Identifier' || (!isNonReadIdent(node, p) && !isPatternTarget(node, p, modParents))))) return !tampered;
      if ((owner?.type === 'MemberExpression' || owner?.type === 'OptionalMemberExpression') && owner.object === node) {
        if (staticKey(owner.property, owner.computed) === null || writeLeaves.has(owner) || isPatternTarget(owner, p, modParents)) { tampered = true; return false; }
      } else if ((owner?.type === 'VariableDeclarator' && owner.init === node && owner.id.type === 'ObjectPattern') || (owner?.type === 'AssignmentExpression' && owner.right === node && owner.left.type === 'ObjectPattern')) {
        const pat = owner.type === 'VariableDeclarator' ? owner.id : owner.left;
        if (!pat.properties.every(pr => { const pk = pr.type === 'Property' && !pr.computed ? staticKey(pr.key, false) : null; return Boolean(pk && !PROTO_FORBIDDEN_KEYS.has(pk) && !PROTO_REF_KEYS.has(pk)); })) hasProtoOrEscapedBuiltin = true;
      } else if (!((owner?.type === 'CallExpression' && directCallee(owner, node)) || (owner?.type === 'NewExpression' && owner.callee === node)
        || (owner?.type === 'UnaryExpression' && owner.operator === 'typeof' && owner.argument === node) || (owner?.type === 'BinaryExpression' && owner.operator === 'instanceof' && owner.right === node))) hasProtoOrEscapedBuiltin = true;
    });
    if (tampered) return true;
  }
  return hasProtoOrEscapedBuiltin && hasAnyWrite;
}

function collectNonProgrammaticRenderCallbacks(entryCtx, importCtxs, renderReachable, domOut = null, protoTampered = hasProtoOrBuiltinTampering(entryCtx, importCtxs)) {
  const { ast: entryAst, scopes, parents } = entryCtx;
  let domTampered = Boolean(protoTampered);
  let programmaticActivation = false;
  for (const { ast, scopes: sc, globalTracker, reflTracker } of [entryCtx, ...importCtxs]) {
    if (!globalTracker.converged || !reflTracker.converged) { domTampered = programmaticActivation = true; break; }
    const isSensitive = n => { const c = unwrapChain(n); return globalTracker.isGlobalRef(c) || isPrototypeExpr(c) || isUnshadowedGlobal(c, sc, DOCUMENT_GLOBAL) || (c?.type === 'MemberExpression' && globalTracker.isGlobalRef(c.object) && staticKey(c.property, c.computed) === 'document'); };
    walk(ast, node => {
      if (domTampered && programmaticActivation) return false;
      if ((node.type === 'Identifier' && (node.name === 'click' || PROGRAMMATIC_ACTIVATION_KEYS.has(node.name)))
        || (node.type === 'Literal' && typeof node.value === 'string' && PROGRAMMATIC_ACTIVATION_KEYS.has(node.value))) { programmaticActivation = true; }
      if (node.type === 'MemberExpression' || node.type === 'Property') {
        const k = staticKey(node.type === 'MemberExpression' ? node.property : node.key, node.computed);
        if (k === 'click' || (k && PROGRAMMATIC_ACTIVATION_KEYS.has(k))) { programmaticActivation = true; }
      }
      eachStmtWriteLeaf(node, t => {
        if (t.type === 'Identifier' && sc.resolve(t, t.name) === null && t.name === 'document') domTampered = true;
        else if (t.type === 'MemberExpression') {
          const k = staticKey(t.property, t.computed);
          if (k === '__proto__' || (k && DOM_SENSITIVE_KEYS.has(k)) || (isSensitive(t.object) && (k === null || k === 'document'))) domTampered = true;
        }
      });
      if (node.type === 'CallExpression') {
        const cal = unwrapChain(node.callee);
        if ((cal?.type === 'MemberExpression' && cal.computed) || reflTracker.isReflectApply(node)) { domTampered = true; return; }
        const info = reflTracker.callInfo(node);
        if (!info || !REFLECTIVE_MUTATORS.has(info.method)) return;
        const sens = isSensitive(info.args[0]);
        if (info.method === 'assign' && !info.dynamicArgs && !sens) { eachReflWriteEntry(info, k => { if (k === '__proto__' || (k && DOM_SENSITIVE_KEYS.has(k))) domTampered = true; }); return; }
        eachReflWriteEntry(info, k => { if (k === null || k === '__proto__' || DOM_SENSITIVE_KEYS.has(k) || (sens && k === 'document')) domTampered = true; });
      }
    });
  }
  const domElementBindings = new Set();
  walk(entryAst, node => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const d of node.declarations) {
      if (d.id.type !== 'Identifier') continue;
      const b = scopes.resolve(d.id, d.id.name);
      if (b && isTrustedDomEventTarget(d.init, scopes, domElementBindings)) domElementBindings.add(b);
    }
  });
  if (domOut) { domOut.domTampered = domTampered; domOut.domElementBindings = domElementBindings; }
  if (domTampered || programmaticActivation) return new Set();
  const callbacks = new Set();
  const insideRenderReachable = node => {
    for (let cur = node; cur; cur = parents.get(cur)) {
      if (renderReachable.has(cur)) return true;
    }
    return false;
  };
  walk(entryAst, node => {
    if (node.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return;
    if (staticKey(node.callee.property, node.callee.computed) !== 'addEventListener') return;
    const evKey = staticKey(node.arguments[0], true);
    const listener = node.arguments[1];
    if (!evKey || !(STRICT_UI_RENDER_EVENTS.has(evKey) || INPUT_ONLY_EVENT_RE.test(evKey)) || !isFnNode(listener)) return;
    if (insideRenderReachable(listener)) return;
    if (isTrustedDomEventTarget(unwrapChain(node.callee.object), scopes, domElementBindings)) {
      callbacks.add(listener);
    }
  });
  return callbacks;
}

function isBareReturnStmt(node) {
  if (node?.type === 'ReturnStatement') return node.argument === null;
  if (node?.type === 'BlockStatement' && node.body.length === 1) {
    return node.body[0]?.type === 'ReturnStatement' && node.body[0].argument === null;
  }
  return false;
}

// 守卫豁免成立只依赖一件事：无头渲染时 window.__RENDER 没被改写、bench 状态没被动过。别名怎么流追不全，所以这里不追，
// 只认写得出来的几种形态（Strict Positive Global Allowlist）；任何一条不满足就撤掉整份入口的豁免，被守卫的分支体照常进保守审计：
//   1. window/globalThis/self/frames/top/parent 及其别名、非 class 成员里的 this，只许当白名单静态键的接收者（读取）或 typeof 的操作数。
//      键外的读写、任何成员调用（window.valueOf() 这类调用的结果追不到）、可选链计算键都撤销；仅有的例外是几个事件 / 帧回调登记方法，
//      且调用必须独占一条表达式语句。location / history 只许读：不许当 callee，不许改写
//   2. '__RENDER' 只许以「敏感根的非计算静态读取」出现；别的接收者、字符串 / 模板字面量、裸标识符、计算键一律撤销（与接收者无关的写禁令）
//   3. 取窗 getter（defaultView / contentWindow / opener）出现在任何接收者上都撤销，字符串计算键与无插值模板同样算
//   4. 认不出键名的计算访问：读 document、写在局部新建容器以外的接收者上，都撤销；__proto__ 写同理
//   5. 反射改写（Object.defineProperty / assign / setPrototypeOf、Reflect.set 等）只许落在全局对象（写什么键由调用方逐键核对）
//      或局部新建容器上；敏感根 / document 出现在 Object.* / Reflect.* 调用的其他任何实参位置、改写方法被带到跟踪不到的地点，都撤销
function isTrackedReflAccess(node, parents) {
  const p = parents.get(node), gp = parents.get(p);
  const isM = p?.type === 'MemberExpression' || p?.type === 'OptionalMemberExpression';
  return (p?.type === 'CallExpression' && p.callee === node)
    || (isM && p.object === node && ['call', 'apply', 'bind'].includes(staticKey(p.property, p.computed)) && gp?.type === 'CallExpression' && gp.callee === p)
    || (p?.type === 'VariableDeclarator' && p.id.type === 'Identifier' && p.init === node)
    || (p?.type === 'AssignmentExpression' && p.left.type === 'Identifier' && p.right === node);
}

function findSensitiveRootEscape({ ast, scopes, parents, globalTracker, reflTracker }) {
  const isMember = n => n?.type === 'MemberExpression' || n?.type === 'OptionalMemberExpression';
  const keyed = (n, names, isRoot) => n?.type === 'MemberExpression' && !n.computed && names.has(staticKey(n.property, false)) && isRoot(unwrapChain(n.object));
  const isGlobal = n => { const c = unwrapChain(n); return Boolean(c) && (globalTracker.isGlobalRef(c) || keyed(c, GLOBAL_REF_OBJECTS, isGlobal)); };
  const isBench = n => { const c = unwrapChain(n); return isUnshadowedGlobal(c, scopes, BENCH_ROOT_OBJECTS) || keyed(c, BENCH_ROOT_OBJECTS, isGlobal); };
  const isDocument = n => isUnshadowedGlobal(unwrapChain(n), scopes, DOCUMENT_GLOBAL);
  // class 方法 / 构造器 / 访问器里的 this 是实例；其余（顶层、普通函数、对象字面量方法、箭头函数继承的外层）都可能是全局
  const isInstanceThis = node => {
    for (let p = parents.get(node); p; p = parents.get(p)) {
      if (isFnNode(p) && p.type !== 'ArrowFunctionExpression') return parents.get(p)?.type === 'MethodDefinition';
    }
    return false;
  };
  const fresh = collectFreshContainers(ast, scopes);
  // 字面量本身就是新建容器；绑定则要看它的声明
  const isFreshContainer = n => { const c = unwrapChain(n); return c?.type === 'ObjectExpression' || c?.type === 'ArrayExpression' || (c?.type === 'Identifier' && fresh.has(scopes.resolve(c, c.name))); };
  const writeLeaves = new Set();
  walk(ast, node => eachStmtWriteLeaf(node, t => writeLeaves.add(unwrapChain(t))));
  const isWriteUse = (member, owner) => writeLeaves.has(member) || isPatternTarget(member, owner, parents);
  let err = null;
  const escape = what => { err = `${what}; headless-disabled guard exemption is revoked`; return false; };
  walk(ast, node => {
    if (err) return false;
    const p = parents.get(node);
    const owner = p?.type === 'ChainExpression' ? parents.get(p) : p;
    const keyOf = m => (m.computed ? staticKey(m.property, true) : staticKey(m.property, false));
    if (isMember(node)) {
      const k = keyOf(node), recv = unwrapChain(node.object);
      if (k === '__RENDER' && !(!node.computed && isGlobal(recv) && !isWriteUse(node, owner))) return escape("'__RENDER' outside the headless guard read");
      if (WINDOW_PATH_GETTERS.has(k)) return escape(`window getter '${k}'`);
      if (node.type === 'MemberExpression') {
        if (k === null && (isDocument(recv) || isGlobal(recv) || (isWriteUse(node, owner) && !isFreshContainer(recv)))) return escape('computed property access whose key cannot be resolved');
        if (k === '__proto__' && isWriteUse(node, owner)) return escape("'__proto__' write");
      }
    } else if (node.type === 'Literal' ? node.value === '__RENDER' : node.type === 'TemplateLiteral' ? staticKey(node, true) === '__RENDER'
      : node.type === 'Identifier' && node.name === '__RENDER' && !isNonReadIdent(node, p)) return escape("'__RENDER' outside the headless guard read");
    if (node.type === 'CallExpression') {
      const info = reflTracker.callInfo(node);
      if (info) {
        const staticArgs = !info.dynamicArgs && info.args === node.arguments;
        if (REFLECTIVE_MUTATORS.has(info.method) && !(staticArgs && (isGlobal(node.arguments[0]) || isFreshContainer(node.arguments[0])))) return escape(`reflective ${info.method} on an unproven target`);
        if (node.arguments.some((a, i) => (isGlobal(a) || isDocument(a)) && !(i === 0 && staticArgs && REFLECTIVE_MUTATORS.has(info.method)))) return escape('global object or document passed to a reflective call');
      }
      const cal = unwrapChain(node.callee);
      if (cal?.type === 'MemberExpression' && LOCATION_NAV_KEYS.has(keyOf(cal)) && cal.object?.type === 'MemberExpression' && keyOf(cal.object) === 'location') return escape('navigation call on a location object');
    }
    if (node.type === 'MemberExpression' && reflTracker.nsOf(node.object) && TIMELINE_REFL_METHODS.has(keyOf(node)) && !isTrackedReflAccess(node, parents)) {
      return escape(`reflective method '${keyOf(node)}' carried outside a tracked alias`);
    }
    let kind = null;
    if (node.type === 'ThisExpression') { if (!isInstanceThis(node)) kind = 'this'; }
    else if (node.type === 'OptionalMemberExpression' && !node.computed && GLOBAL_REF_OBJECTS.has(staticKey(node.property, false)) && isGlobal(unwrapChain(node.object))) return escape('optional-chain global self-reference');
    else if (isGlobal(node) && !(p && isGlobal(p))) kind = 'global object';
    else if (isBench(node) && !(p && isBench(p))) kind = 'location/history';
    if (!kind) return;
    if (isMember(owner) && owner.object === node && !owner.computed) {
      const key = keyOf(owner), op = parents.get(owner);
      const asCallee = op && (op.type === 'CallExpression' ? directCallee(op, owner) : (op.type === 'NewExpression' && op.callee === owner) || (op.type === 'TaggedTemplateExpression' && op.tag === owner));
      if (asCallee) {
        if (kind === 'global object' && owner.type === 'MemberExpression' && op.type === 'CallExpression' && GLOBAL_BARE_CALL_KEYS.has(key) && parents.get(op)?.type === 'ExpressionStatement') return;
        return escape(`call on ${kind === 'global object' ? 'global object' : 'location/history'} property '${key}'`);
      }
      if (isWriteUse(owner, op)) {
        if (kind !== 'global object' || !GLOBAL_STATIC_KEYS.has(key) || BENCH_ROOT_OBJECTS.has(key)) return escape(`write to ${kind === 'global object' ? 'global object' : 'location/history'} property '${key}'`);
        return;
      }
      if (kind !== 'global object') return;
      return GLOBAL_STATIC_KEYS.has(key) ? undefined : escape(`read of global object property '${key}'`);
    }
    if (owner?.type === 'UnaryExpression' && owner.operator === 'typeof' && owner.argument === node) return;
    if (kind === 'global object' && owner?.type === 'CallExpression' && owner.arguments[0] && unwrapChain(owner.arguments[0]) === node) {
      const info = reflTracker.callInfo(owner);
      if (info && REFLECTIVE_MUTATORS.has(info.method) && !info.dynamicArgs && info.args === owner.arguments) return;
    }
    return escape(kind);
  });
  return err;
}

const directCallee = (call, member) => call.callee === member || (call.callee?.type === 'ChainExpression' && call.callee.expression === member);

// 局部新建容器：同一模块里 const 绑定、初值是对象 / 数组字面量或 new 内建容器（类型数组、ArrayBuffer、Map / Set 等）。
// 它不可能是全局对象，按动态键写它碰不到 __RENDER；其余接收者（形参、import 绑定、返回值、成员链……）的来源追不全。
// new Object(x) 原样返回 x，不在其列
function collectFreshContainers(ast, scopes) {
  const fresh = new Set();
  walk(ast, node => {
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier') return;
    const b = scopes.resolve(node.id, node.id.name), init = unwrapChain(node.init);
    const literal = init?.type === 'ObjectExpression' || init?.type === 'ArrayExpression';
    const builtin = init?.type === 'NewExpression' && init.callee?.type === 'Identifier' && scopes.resolve(init.callee, init.callee.name) === null && FRESH_CONTAINERS.has(init.callee.name);
    if (b?.kind === 'const' && (literal || builtin)) fresh.add(b);
  });
  return fresh;
}

function collectHeadlessDisabledBranches(entryCtx, importCtxs) {
  const { ast: entryAst, scopes: entryScopes } = entryCtx;
  const disabledFlags = new Set();
  let mutatedRenderGlobal = false, mutatedBenchGlobal = false;
  const markBoth = () => { mutatedRenderGlobal = mutatedBenchGlobal = true; };
  const markKey = (k, kind) => {
    if (kind === 'bench') { mutatedBenchGlobal = true; return; }
    if (k === null || k === '__proto__') markBoth();
    else { if (k === '__RENDER') mutatedRenderGlobal = true; if (BENCH_GLOBAL_KEYS.has(k)) mutatedBenchGlobal = true; }
  };
  for (const { ast, scopes: sc, globalTracker, reflTracker } of [entryCtx, ...importCtxs]) {
    if (!globalTracker.converged || !reflTracker.converged) { markBoth(); break; }
    if (findSensitiveRootEscape({ ast, scopes: sc, parents: collectParents(ast), globalTracker, reflTracker })) markBoth();
    const isGlobal = globalTracker.isGlobalRef;
    const isSpec = (n, names) => { const c = unwrapChain(n); return isUnshadowedGlobal(c, sc, names) || (c?.type === 'MemberExpression' && isGlobal(c.object) && names.has(staticKey(c.property, c.computed))); };
    const targetKind = n => (isGlobal(n) || isPrototypeExpr(n)) ? 'global' : (unwrapChain(n)?.type === 'ThisExpression' ? 'this' : ((isSpec(n, LOCATION_OBJECTS) || isSpec(n, HISTORY_OBJECTS)) ? 'bench' : null));
    const markTargetKey = (k, kind) => {
      if (kind !== 'this') { markKey(k, kind); return; }
      if (k === '__RENDER' || (ast.sourceType === 'script' && k === null)) mutatedRenderGlobal = true;
      if (k === '__proto__') markBoth();
      if (BENCH_GLOBAL_KEYS.has(k)) mutatedBenchGlobal = true;
    };
    walk(ast, node => {
      if ((node.type === 'Identifier' && (node.name === 'pushState' || node.name === 'replaceState'))
        || ((node.type === 'MemberExpression' || node.type === 'Property') && ['pushState', 'replaceState'].includes(staticKey(node.type === 'MemberExpression' ? node.property : node.key, node.computed)))) {
        mutatedBenchGlobal = true;
      }
      eachStmtWriteLeaf(node, t => {
        if (t.type === 'Identifier' && sc.resolve(t, t.name) === null) markKey(t.name, 'global');
        else if (t.type === 'MemberExpression') { const tk = targetKind(t.object); if (tk) markTargetKey(staticKey(t.property, t.computed), tk); }
      });
      if (node.type !== 'CallExpression') return;
      const cal = unwrapChain(node.callee);
      if (cal?.type === 'MemberExpression' && isSpec(cal.object, HISTORY_OBJECTS) && staticKey(cal.property, cal.computed) === null) mutatedBenchGlobal = true;
      const info = reflTracker.callInfo(node);
      if ((reflTracker.isReflectApply(node) && (!info || info.dynamicArgs)) || (info && REFLECTIVE_MUTATORS.has(info.method) && info.dynamicArgs)) { markBoth(); return; }
      const tk = info && REFLECTIVE_MUTATORS.has(info.method) ? targetKind(info.args[0]) : null;
      if (!tk) return;
      if (info.method === 'setPrototypeOf') markBoth();
      else eachReflWriteEntry(info, k => markTargetKey(k, tk));
    });
  }
  walk(entryAst, node => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const d of node.declarations) {
      if (d.id.type !== 'Identifier') continue;
      const b = entryScopes.resolve(d.id, d.id.name);
      if (b && isHeadlessDisabledInit(d.init, entryScopes, mutatedRenderGlobal, mutatedBenchGlobal)) disabledFlags.add(b);
    }
  });
  // 严禁按事件名白名单跳过 addEventListener（HTMLElement.click/focus/submit 等可在无头渲染期同步触发）：
  // 仅跳过由未遮蔽、未改写的无头禁用 const 标志（!window.__RENDER / bench）明确守卫的不可达控制流分支
  const isNegatedDisabledFlag = expr => {
    if (expr?.type !== 'UnaryExpression' || expr.operator !== '!' || expr.argument?.type !== 'Identifier') return false;
    const b = entryScopes.resolve(expr.argument, expr.argument.name);
    return Boolean(b && disabledFlags.has(b));
  };
  const skippedSubtrees = new Set();
  walk(entryAst, node => {
    if (node.type === 'IfStatement') {
      if (node.test?.type === 'Identifier') {
        const b = entryScopes.resolve(node.test, node.test.name);
        if (b && disabledFlags.has(b)) skippedSubtrees.add(node.consequent);
      } else if (node.alternate && isNegatedDisabledFlag(node.test)) {
        skippedSubtrees.add(node.alternate);
      }
    } else if (isFnNode(node) && node.body?.type === 'BlockStatement' && node.body.body.length > 1) {
      const st0 = node.body.body[0];
      if (st0.type === 'IfStatement' && !st0.alternate && isNegatedDisabledFlag(st0.test) && isBareReturnStmt(st0.consequent)) {
        for (const st of node.body.body.slice(1)) skippedSubtrees.add(st);
      }
    }
  });
  return skippedSubtrees;
}

function isShotSpecMapInit(init, filmRoots, scopes) {
  if (init?.type !== 'NewExpression' || !isUnshadowedGlobal(init.callee, scopes, MAP_GLOBAL) || init.arguments.length !== 1) return null;
  const call = init.arguments[0];
  if (call?.type !== 'CallExpression' || call.callee?.type !== 'MemberExpression' || staticKey(call.callee.property, call.callee.computed) !== 'map' || call.arguments.length !== 1) return null;
  const shotsMem = unwrapChain(call.callee.object);
  if (shotsMem?.type !== 'MemberExpression' || staticKey(shotsMem.property, shotsMem.computed) !== 'shots') return null;
  const rId = unwrapChain(shotsMem.object);
  if (rId?.type !== 'Identifier' || !filmRoots.has(rId.name)) return null;
  const cb = call.arguments[0];
  if (!isFnNode(cb) || cb.params.length !== 1 || cb.params[0].type !== 'Identifier') return null;
  const p = cb.params[0].name;
  const body = cb.body?.type === 'ArrayExpression' ? cb.body : null;
  if (!body || body.elements.length !== 2) return null;
  const [e0, e1] = body.elements;
  const ok = e0?.type === 'MemberExpression' && e0.object?.type === 'Identifier' && e0.object.name === p
    && staticKey(e0.property, e0.computed) === 'id' && e1?.type === 'Identifier' && e1.name === p;
  return ok ? { filmIdNode: rId } : null;
}

function isSafeCurrentShotInit(init, safeMapBindings, shotIdBinding, filmRoots, scopes) {
  let core = init;
  const filmIdNodes = [];
  if (core?.type === 'LogicalExpression' && (core.operator === '??' || core.operator === '||')) {
    const r = unwrapChain(core.right);
    const isFallback0 = r?.type === 'MemberExpression' && r.computed && r.property?.type === 'Literal' && r.property.value === 0
      && r.object?.type === 'MemberExpression' && staticKey(r.object.property, r.object.computed) === 'shots'
      && r.object.object?.type === 'Identifier' && filmRoots.has(r.object.object.name);
    if (!isFallback0) return null;
    filmIdNodes.push(r.object.object);
    core = core.left;
  }
  // shotSpec.get(id)
  if (core?.type === 'CallExpression' && core.callee?.type === 'MemberExpression' && staticKey(core.callee.property, core.callee.computed) === 'get' && core.arguments.length === 1) {
    const recv = core.callee.object, arg = core.arguments[0];
    if (recv?.type === 'Identifier' && arg?.type === 'Identifier') {
      const mb = scopes.resolve(recv, recv.name);
      if (safeMapBindings.has(mb) && scopes.resolve(arg, arg.name) === shotIdBinding) {
        return { filmIdNodes, mapBinding: mb };
      }
    }
    return null;
  }
  // film.shots.find(s => s.id === id)
  if (core?.type === 'CallExpression' && core.callee?.type === 'MemberExpression' && staticKey(core.callee.property, core.callee.computed) === 'find' && core.arguments.length === 1) {
    const shotsMem = unwrapChain(core.callee.object);
    if (shotsMem?.type !== 'MemberExpression' || staticKey(shotsMem.property, shotsMem.computed) !== 'shots') return null;
    if (shotsMem.object?.type !== 'Identifier' || !filmRoots.has(shotsMem.object.name)) return null;
    const cb = core.arguments[0];
    if (!isFnNode(cb) || cb.params.length !== 1 || cb.params[0].type !== 'Identifier') return null;
    const p = cb.params[0].name, b = cb.body;
    if (b?.type !== 'BinaryExpression' || (b.operator !== '===' && b.operator !== '==')) return null;
    const isPId = n => n?.type === 'MemberExpression' && n.object?.type === 'Identifier' && n.object.name === p && staticKey(n.property, n.computed) === 'id';
    const isShotId = n => n?.type === 'Identifier' && scopes.resolve(n, n.name) === shotIdBinding;
    if ((isPId(b.left) && isShotId(b.right)) || (isShotId(b.left) && isPId(b.right))) {
      filmIdNodes.push(shotsMem.object);
      return { filmIdNodes, mapBinding: null };
    }
  }
  return null;
}

function isPurePageTimingCall(call, scopes) {
  if (call?.type !== 'CallExpression' || call.callee?.type !== 'Identifier' || call.callee.name !== 'pageTiming') return false;
  const cb = scopes ? scopes.resolve(call.callee, 'pageTiming') : null;
  if (cb && cb.kind !== 'import') return false;
  return call.arguments.length === 1 && call.arguments[0]?.type === 'Identifier';
}

function collectSafeNodes(ast, scopes, parents, renderFn, destDecl, shotIdBinding, filmRoots, timingDecl) {
  const safeNodes = new Set();
  const guardedSafeGroups = [];
  const markTree = (n, bucket = null) => walk(n, x => { safeNodes.add(x); if (bucket) bucket.push(x); });
  if (isPurePageTimingCall(timingDecl?.init, scopes)) markTree(timingDecl.init.arguments[0]);
  if (!shotIdBinding) return { safeNodes, guardedSafeGroups };

  // 若 renderFn 内存在任何同名遮蔽或重绑 shotIdBinding，不放行 safe-span
  let shotIdShadowed = false;
  walk(renderFn, (node, parent) => {
    if (node === destDecl) return false;
    if (node.type === 'Identifier' && node.name === shotIdBinding.name && isBindingSite(node, parent, parents)) shotIdShadowed = true;
  });
  if (shotIdShadowed) return { safeNodes, guardedSafeGroups };

  // 1) 找出安全的 const shotSpec = new Map(film.shots.map(s => [s.id, s]))
  const safeMapBindings = new Map();
  const safeMapDecls = [];
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const d of node.declarations) {
      if (d.id.type === 'Identifier') {
        const info = isShotSpecMapInit(d.init, filmRoots, scopes);
        if (info) {
          const b = scopes.resolve(d.id, d.id.name);
          if (b) safeMapDecls.push({ b, decl: d, filmBinding: scopes.resolve(info.filmIdNode, info.filmIdNode.name) });
        }
      }
    }
  });
  for (const { b, decl, filmBinding } of safeMapDecls) {
    let clean = true;
    walk(ast, (node, parent) => {
      if (!clean || node === decl.id) return;
      if (node.type !== 'Identifier' || node.name !== b.name || isNonReadIdent(node, parent)) return;
      if (scopes.resolve(node, node.name) !== b) return;
      const gp = parents.get(parent);
      const ok = parent?.type === 'MemberExpression' && parent.object === node && staticKey(parent.property, parent.computed) === 'get'
        && gp?.type === 'CallExpression' && gp.callee === parent && gp.arguments.length === 1
        && gp.arguments[0]?.type === 'Identifier' && scopes.resolve(gp.arguments[0], gp.arguments[0].name) === shotIdBinding;
      if (!ok) clean = false;
    });
    if (clean) {
      const nodes = [];
      safeMapBindings.set(b, filmBinding);
      markTree(decl.init, nodes);
      const guards = [b, ...(filmBinding ? [filmBinding] : [])];
      guardedSafeGroups.push({ guards, nodes });
    }
  }

  // 2) 找出 renderFn 内安全的 const shot = shotSpec.get(id) ?? film.shots[0] 或 film.shots.find(...)
  const isSpanDiff = (node, binding) => {
    if (node?.type !== 'BinaryExpression' || node.operator !== '-') return false;
    const isProp = (n, key) => n?.type === 'MemberExpression' && n.object?.type === 'Identifier'
      && scopes.resolve(n.object, n.object.name) === binding && staticKey(n.property, n.computed) === key;
    return isProp(node.left, 'out') && isProp(node.right, 'in');
  };
  const isMutatedMemberChain = memNode => {
    let cur = memNode;
    while (cur) {
      const gp = parents.get(cur);
      if (!gp) return false;
      if (gp.type === 'AssignmentExpression' && gp.left === cur) return true;
      if (gp.type === 'UpdateExpression' && gp.argument === cur) return true;
      if (gp.type === 'UnaryExpression' && gp.operator === 'delete' && gp.argument === cur) return true;
      if (isPatternTarget(cur, gp, parents)) return true;
      if (gp.type === 'MemberExpression' && gp.object === cur) {
        const ggp = parents.get(gp);
        const mk = staticKey(gp.property, gp.computed);
        if (ggp?.type === 'CallExpression' && ggp.callee === gp && mk && MUTATOR_METHODS.has(mk)) return true;
        cur = gp;
        continue;
      }
      return false;
    }
    return false;
  };
  walk(renderFn, node => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const d of node.declarations) {
      if (d.id.type !== 'Identifier') continue;
      const initInfo = isSafeCurrentShotInit(d.init, safeMapBindings, shotIdBinding, filmRoots, scopes);
      if (!initInfo) continue;
      const sb = scopes.resolve(d.id, d.id.name);
      if (!sb) continue;
      let ok = true;
      const safeUses = [];
      walk(renderFn, (n, p) => {
        if (!ok || n === d) return false;
        if (n.type !== 'Identifier' || n.name !== sb.name || isNonReadIdent(n, p)) return;
        if (scopes.resolve(n, n.name) !== sb) return;
        if (isBindingSite(n, p, parents)) { ok = false; return; }
        if (p?.type === 'MemberExpression' && p.object === n) {
          if (isMutatedMemberChain(p)) { ok = false; return; }
          const k = staticKey(p.property, p.computed);
          if (k && SAFE_SHOT_PROPS.has(k)) { safeUses.push(p); return; }
          const gp = parents.get(p);
          if ((k === 'out' || k === 'in') && isSpanDiff(gp, sb)) { safeUses.push(gp); return; }
        }
        ok = false;
      });
      if (ok) {
        const nodes = [];
        markTree(d.init, nodes);
        for (const u of safeUses) markTree(u, nodes);
        const guards = new Set([sb]);
        for (const fNode of initInfo.filmIdNodes) {
          const fb = scopes.resolve(fNode, fNode.name);
          if (fb) guards.add(fb);
        }
        if (initInfo.mapBinding) {
          guards.add(initInfo.mapBinding);
          const mfb = safeMapBindings.get(initInfo.mapBinding);
          if (mfb) guards.add(mfb);
        }
        guardedSafeGroups.push({ guards: [...guards], nodes });
      }
    }
  });
  return { safeNodes, guardedSafeGroups };
}

function isBindingSite(node, parent, parents) {
  if (!parent) return false;
  if (parent.type === 'VariableDeclarator' && parent.id === node) return true;
  if ((parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassDeclaration' || parent.type === 'ClassExpression') && parent.id === node) return true;
  if (parent.type === 'CatchClause' && parent.param === node) return true;
  if (parent.type === 'RestElement' && parent.argument === node) return true;
  if (parent.type === 'AssignmentPattern' && parent.left === node) return true;
  if (parent.type === 'AssignmentExpression' && parent.left === node) return true;
  if (parent.type === 'UpdateExpression' && parent.argument === node) return true;
  if (isFnNode(parent) && parent.params.includes(node)) return true;
  return isPatternTarget(node, parent, parents);
}

const proofMemo = new Map();
export function proveShotLocalClock(input) {
  const key = memoKeyForSource(input);
  if (key === null) return proveUncached(input);
  let hit = proofMemo.get(key);
  if (hit === undefined) { if (proofMemo.size >= 128) proofMemo.clear(); hit = proveUncached(input); proofMemo.set(key, hit); }
  return hit;
}

function proveUncached(input) {
  const fail = reason => ({ proven: false, reasons: [reason] });
  if (!acorn) return fail('acorn-unavailable');
  const entrySrc = typeof input === 'string' ? input : (isObj(input) && typeof input.entry === 'string' ? input.entry : null);
  const importItems = typeof input === 'string' ? [] : (isShotSourceInput(input) ? (input.imports ?? []) : null);
  if (entrySrc === null || importItems === null || !entrySrc.trim()) return fail('missing-shot-source');
  const importSrcs = importItems.map(it => typeof it === 'string' ? it : it.source);
  if (entrySrc.includes(SHOT_SOURCE_FILE_MARK) || importSrcs.some(s => s.includes(SHOT_SOURCE_FILE_MARK))) return fail('source contains internal boundary marker');

  const parsedEntry = parseAstDetailed(entrySrc);
  if (!parsedEntry.ast) {
    const redecl = /Identifier '([^']+)' has already been declared/.exec(parsedEntry.error?.message ?? '');
    if (redecl) return fail(`'${redecl[1]}' rebound (redeclared)`);
    return fail('unbalanced-source');
  }
  const entryAst = parsedEntry.ast;
  const importAsts = [], legacyAsts = [], records = new Map();
  for (const it of importItems) {
    const a = parseAst(typeof it === 'string' ? it : it.source);
    if (!a) return fail('unbalanced-source');
    importAsts.push(a);
    if (typeof it === 'string') legacyAsts.push(a);
    else if (records.has(it.path) && records.get(it.path) !== a) return fail(`conflicting imported module source for '${it.path}'`);
    else records.set(it.path, a);
  }

  const makeCtx = ast => { const sc = buildScopes(ast), globalTracker = collectGlobalAliases(ast, sc); return { ast, scopes: sc, parents: collectParents(ast), globalTracker, reflTracker: collectReflectionAliases(ast, sc, globalTracker) }; };
  const entryKey = typeof input.entryPath === 'string' ? input.entryPath : 'entry.js';
  const entryCtx = makeCtx(entryAst), importCtxs = importAsts.map(makeCtx);
  entryCtx.entryKey = entryKey;
  const { scopes, parents } = entryCtx;

  // 1) 收集入口与所有 import 的 update 定义，禁止动态执行、非法 import 图与反射定义 update，并校核 shader uTime 绑定
  // 纯字符串源码没有可识别路径：只要有人需要本地导入源码就拒证，不存在「传 1 个冒充 N 个」的通道
  const graphErr = findImportGraphViolation(entryAst, importAsts)
    || resolveUnidentifiedImports(entryAst, importAsts, legacyAsts, records, entryKey)
    || findImportCoverageViolation(entryAst, records, entryKey);
  if (graphErr) return fail(graphErr);
  const astToCtx = new Map(importCtxs.map(c => [c.ast, c]));
  const importCtxByKey = new Map();
  for (const [k, a] of records) {
    const c = astToCtx.get(a);
    if (c) { c.moduleKey = k; importCtxByKey.set(k, c); }
  }
  entryCtx.importCtxByKey = importCtxByKey;
  const dynErr = findDynamicCodeViolation(entryAst, scopes) || findReflectiveUpdateViolation(entryAst, entryCtx.reflTracker)
    || importCtxs.map(c => findDynamicCodeViolation(c.ast, c.scopes) || findReflectiveUpdateViolation(c.ast, c.reflTracker)).find(Boolean);
  if (dynErr) return fail(dynErr);

  const isUpdateCallee = n => {
    const c = unwrapChain(n);
    if ((c?.type === 'Identifier' && c.name === 'update') || (c?.type === 'MemberExpression' && staticKey(c.property, c.computed) === 'update')) return true;
    return c?.type === 'MemberExpression' && ['call', 'apply', 'bind'].includes(staticKey(c.property, c.computed)) && isUpdateCallee(c.object);
  };
  for (const impCtx of importCtxs) {
    let impCallErr = null;
    walk(impCtx.ast, node => {
      if (impCallErr || node.type !== 'CallExpression') return;
      const cal = unwrapChain(node.callee);
      if (isUpdateCallee(cal) || (impCtx.reflTracker.isReflectApply(node) && isUpdateCallee(node.arguments[0]))) { impCallErr = 'update() called inside an imported module is not provable'; return false; }
      if ((cal?.type === 'Identifier' && cal.name === 'pageTiming') || (cal?.type === 'MemberExpression' && staticKey(cal.property, cal.computed) === 'pageTiming')) { impCallErr = 'pageTiming() is not allowed in an imported module'; return false; }
    });
    if (impCallErr) return fail(impCallErr);
  }

  const entryUpdateDefs = collectUpdateDefs(entryAst);
  const allDefs = [...entryUpdateDefs];
  for (const ast of importAsts) allDefs.push(...collectUpdateDefs(ast));
  if (!allDefs.length) return fail('unparsed-update');
  for (const d of allDefs) {
    if (d.isArrow) return fail('arrow-function update is not provable');
    if (d.unparsedParam) return fail('unparsed-update');
  }
  const checkShader = (ast, defs) => {
    let err = null;
    walk(ast, node => {
      if (err) return false;
      const tName = isShaderUTimeAssign(node);
      if (!tName) return;
      const owner = defs.find(d => node.start > d.fn.start && node.end < d.fn.end);
      if (!owner || !owner.clocks.includes(tName)) err = 'shader uTime bound outside update() body';
    });
    return err;
  };
  const shErr = checkShader(entryAst, entryUpdateDefs) || importAsts.map(a => checkShader(a, collectUpdateDefs(a))).find(Boolean);
  if (shErr) return fail(shErr);

  // 2) pageTiming 唯一调用并绑定为 const timing = pageTiming(...)
  const pageTimingCalls = [];
  const timingDecls = [];
  walk(entryAst, node => {
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'pageTiming') pageTimingCalls.push(node);
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const d of node.declarations) {
        if (d.id.type === 'Identifier' && d.id.name === 'timing' && d.init?.type === 'CallExpression' && d.init.callee?.type === 'Identifier' && d.init.callee.name === 'pageTiming') {
          timingDecls.push(d);
        }
      }
    }
  });
  if (pageTimingCalls.length !== 1 || timingDecls.length !== 1) return fail('timing must be bound once to pageTiming() (exactly once)');
  const timingDecl = timingDecls[0];
  const ptCalleeBinding = scopes.resolve(timingDecl.init.callee, 'pageTiming');
  if (ptCalleeBinding && ptCalleeBinding.kind !== 'import') return fail('timing must be bound once to pageTiming() (exactly once)');

  // 3) 唯一一次 const { ... } = timing.at(<id>) 解构
  const destructs = [];
  walk(entryAst, node => {
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const d of node.declarations) {
        if (d.id.type === 'ObjectPattern' && d.init?.type === 'CallExpression' && d.init.callee?.type === 'MemberExpression'
          && d.init.callee.object?.type === 'Identifier' && d.init.callee.object.name === 'timing'
          && !d.init.callee.computed && d.init.callee.property?.type === 'Identifier' && d.init.callee.property.name === 'at') {
          destructs.push(d);
        }
      }
    }
  });
  if (destructs.length !== 1) return fail('timing.at() destructure must be bound exactly once');
  const dest = destructs[0];
  if (dest.init.arguments.length !== 1 || dest.init.arguments[0].type !== 'Identifier') return fail('timing.at() argument is not a plain identifier');

  const atArgNode = dest.init.arguments[0];
  const atArgName = atArgNode.name;
  const boundKeys = [];
  let shotIdBinding = null, localFrameName = 'localFrame', clockTName = 'clockT';
  for (const prop of dest.id.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.key.type !== 'Identifier' || prop.value.type !== 'Identifier') {
      return fail('timing.at() destructure may only bind shot, localFrame, clockT');
    }
    const k = prop.key.name, v = prop.value.name;
    if (!ALLOWED_AT_KEYS.has(k)) return fail('timing.at() destructure does not bind localFrame and clockT (allowed keys: shot, localFrame, clockT)');
    boundKeys.push(k);
    if (k === 'shot') shotIdBinding = scopes.resolve(prop.value, v);
    if (k === 'localFrame') localFrameName = v;
    if (k === 'clockT') clockTName = v;
  }
  if (!boundKeys.includes('localFrame') || !boundKeys.includes('clockT')) {
    return fail('timing.at() destructure does not bind localFrame and clockT (allowed keys: shot, localFrame, clockT)');
  }

  // 4) 单向只写 window.TIMELINE sink 与全局动态键守卫（含 window?.[k] / globalThis[k] / self[k] / 转义键 / 全局对象别名）
  const sinkTimingNodes = new Set(), sinkTimelineKeyNodes = new Set(), consumedSinkErrs = [];
  const CONSUMED = 'TIMELINE export must be a standalone statement whose value is unused';
  const isParenStmt = stmt => entrySrc.slice(stmt.start, stmt.end).trimStart().startsWith('(');
  walk(entryAst, (node, parent) => {
    if (node.type === 'AssignmentExpression' && node.operator === '='
      && node.left?.type === 'MemberExpression' && !node.left.computed
      && isUnshadowedGlobal(node.left.object, scopes, WINDOW_OBJECTS)
      && node.left.property?.type === 'Identifier' && node.left.property.name === 'TIMELINE'
      && node.right?.type === 'Identifier' && node.right.name === 'timing') {
      if (parent?.type === 'ExpressionStatement' && !isParenStmt(parent)) {
        sinkTimelineKeyNodes.add(node.left.property);
        sinkTimingNodes.add(node.right);
      } else {
        consumedSinkErrs.push(CONSUMED);
      }
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && !node.callee.computed
      && isUnshadowedGlobal(node.callee.object, scopes, OBJECT_GLOBAL)
      && node.callee.property?.type === 'Identifier' && node.callee.property.name === 'assign'
      && node.arguments.length >= 2 && isUnshadowedGlobal(node.arguments[0], scopes, WINDOW_OBJECTS)) {
      const hits = [];
      for (const arg of node.arguments.slice(1)) {
        if (arg.type !== 'ObjectExpression') continue;
        for (const p of arg.properties) {
          if (p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && p.key.name === 'TIMELINE'
            && p.value.type === 'Identifier' && p.value.name === 'timing') {
            hits.push([p.key, p.value]);
          }
        }
      }
      if (hits.length) {
        if (parent?.type === 'ExpressionStatement' && !isParenStmt(parent)) {
          for (const [k, v] of hits) { sinkTimelineKeyNodes.add(k); sinkTimingNodes.add(v); }
        } else {
          consumedSinkErrs.push(CONSUMED);
        }
      }
    }
  });
  if (consumedSinkErrs.length) return fail(consumedSinkErrs[0]);

  const checkTimelineAndGlobalKeys = (ctx, imported) => {
    const { ast, globalTracker: tracker, reflTracker } = ctx;
    if (!tracker.converged) return 'global alias propagation exceeded fixed-point iteration limit';
    if (!reflTracker.converged) return 'reflection alias propagation exceeded fixed-point iteration limit';
    const isGlobalObj = tracker.isGlobalRef;
    const dynKeyMsg = imported ? 'window[...] computed key cannot be proven not TIMELINE in an imported module' : 'window[...] computed key cannot be proven not TIMELINE';
    const readKeyMsg = imported ? 'TIMELINE is read in an imported module' : 'TIMELINE is read via a string key';
    let err = null;
    walk(ast, node => {
      if (err) return false;
      if (node.type === 'Identifier' && node.name === 'TIMELINE' && (imported || !sinkTimelineKeyNodes.has(node))) { err = imported ? 'TIMELINE is read in an imported module' : 'TIMELINE is read; only a write-only window.TIMELINE export is allowed'; return false; }
      if ((node.type === 'Literal' && node.value === 'TIMELINE') || (node.type === 'TemplateLiteral' && !node.expressions.length && node.quasis[0]?.value.cooked === 'TIMELINE')) { err = readKeyMsg; return false; }
      if (node.type === 'MemberExpression' && isGlobalObj(unwrapChain(node.object))) {
        const k = staticKey(node.property, node.computed);
        if (k === '__proto__' || (node.computed && k === null)) { err = dynKeyMsg; return false; }
        if (node.computed && k === 'TIMELINE') { err = readKeyMsg; return false; }
      }
      if ((node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && isGlobalObj(unwrapChain(node.init)))
        || ((node.type === 'AssignmentExpression' || node.type === 'AssignmentPattern') && node.left.type === 'ObjectPattern' && isGlobalObj(unwrapChain(node.right)))) {
        if ((node.type === 'VariableDeclarator' ? node.id : node.left).properties.some(p => p.type === 'RestElement' || p.computed)) { err = dynKeyMsg; return false; }
      }
      if (node.type === 'SpreadElement' && isGlobalObj(unwrapChain(node.argument))) { err = dynKeyMsg; return false; }
      const info = node.type === 'CallExpression' ? reflTracker.callInfo(node) : null;
      if (!info) return;
      const { ns, method: m, args, dynamicArgs } = info, g0 = isGlobalObj(unwrapChain(args[0]));
      if (dynamicArgs && TIMELINE_REFL_METHODS.has(m)) { err = dynKeyMsg; return false; }
      if (m === 'setPrototypeOf' && g0) err = dynKeyMsg;
      else if (g0 && (m === 'getOwnPropertyDescriptor' || (ns === 'Reflect' && m === 'get') || m === 'defineProperty' || (ns === 'Reflect' && (m === 'set' || m === 'deleteProperty')))) {
        const k = staticKey(args[1], true);
        if (k === null || k === 'TIMELINE') err = k === 'TIMELINE' ? readKeyMsg : dynKeyMsg;
      } else if (g0 && ns === 'Object' && m === 'defineProperties') eachReflWriteEntry(info, k => { if (k === null || k === 'TIMELINE') err = err ?? dynKeyMsg; });
      else if (ns === 'Object' && m === 'assign' && args.slice(1).some(a => isGlobalObj(unwrapChain(a)))) err = dynKeyMsg;
      else if (g0 && ns === 'Object' && (m === 'values' || m === 'entries' || m === 'getOwnPropertyDescriptors')) err = dynKeyMsg;
      if (err) return false;
    });
    return err;
  };
  const tlErr = checkTimelineAndGlobalKeys(entryCtx, false) || importCtxs.map(c => checkTimelineAndGlobalKeys(c, true)).find(Boolean);
  if (tlErr) return fail(tlErr);

  // 5) timing / localFrame / clockT 非法使用与重绑检查
  let timingErr = null;
  walk(entryAst, (node, parent) => {
    if (timingErr) return false;
    if (node.type !== 'Identifier' || node.name !== 'timing') return;
    if (node === timingDecl.id || node === dest.init.callee.object || sinkTimingNodes.has(node)) return;
    if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
    if (parent?.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand) return;
    if (parent?.type === 'MemberExpression' && parent.object === node && !parent.computed
      && parent.property?.type === 'Identifier' && SAFE_TIMING_PROPS.has(parent.property.name)) {
      const gp = parents.get(parent);
      if (!(gp?.type === 'AssignmentExpression' && gp.left === parent)) return;
    }
    timingErr = 'timing rebound: only fps / width / height reads, the one timing.at() destructure, and a write-only window.TIMELINE export are allowed';
  });
  if (timingErr) return fail(timingErr);

  const protectedClockNames = new Set(['localFrame', 'clockT', localFrameName, clockTName]);
  let rebindErr = null;
  walk(entryAst, (node, parent) => {
    if (rebindErr) return false;
    if (node.type !== 'Identifier' || !protectedClockNames.has(node.name)) return;
    if (node.start >= dest.id.start && node.end <= dest.id.end) return;
    // 禁止出现在任何绑定位置或函数形参表（含形参默认值）内
    let inParams = false;
    for (let cur = node, p = parent; p; cur = p, p = parents.get(p)) {
      if (isFnNode(p) && p.params.includes(cur)) { inParams = true; break; }
    }
    if (inParams || isBindingSite(node, parent, parents)) {
      rebindErr = `'${node.name}' rebound outside the one timing.at() destructure`;
    }
  });
  if (rebindErr) return fail(rebindErr);

  // 6) 包含 timing.at() 的函数就是时间入口，页面时间名 = 它的首参（渲染器把全局时间作为第 0 个实参传入）
  let renderFn = entryAst;
  for (let cur = dest; cur; cur = parents.get(cur)) {
    if (isFnNode(cur)) { renderFn = cur; break; }
  }
  // 页面时间只经时间入口的首参进入：timing.at() 必须直接吃所在函数的首参（仅允许带默认值的标识符）。
  // 写在顶层、吃别名、或所在函数不是入口时，真正的入口形参不在页面时间名集合里，update 收到全局时间也追不到
  const firstParam = isFnNode(renderFn) ? renderFn.params[0] : null;
  const firstParamId = firstParam?.type === 'Identifier' ? firstParam
    : (firstParam?.type === 'AssignmentPattern' && firstParam.left.type === 'Identifier' ? firstParam.left : null);
  const firstParamBinding = firstParamId ? scopes.resolve(firstParamId, firstParamId.name) : null;
  if (!firstParamBinding || scopes.resolve(atArgNode, atArgName) !== firstParamBinding) {
    return fail('timing.at() must take the first parameter of the function that owns it');
  }
  const pageTimeNames = new Set([atArgName]);
  // 非箭头时间入口里的 arguments 就是页面实参表（嵌套箭头继承外层，嵌套的非箭头函数自带）：任何未遮蔽的引用都读得到页面时间，拒证
  if (renderFn.type !== 'ArrowFunctionExpression') {
    let readsArguments = false;
    walk(renderFn, node => {
      if (node !== renderFn && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression')) return false;
      if (node.type === 'Identifier' && node.name === 'arguments' && scopes.resolve(node, 'arguments') === null) { readsArguments = true; return false; }
    });
    if (readsArguments) return fail("'arguments' is not provable in the time entry (page time may be read implicitly)");
  }

  // 7) 入口中所有 update 调用点校验 + 页面时间名逃逸校验
  const entryUpdateFnNodes = new Set(entryUpdateDefs.map(d => d.fn));
  const isUpdateDefKey = (node, parent) => {
    if ((parent?.type === 'FunctionDeclaration' || parent?.type === 'FunctionExpression') && parent.id === node && entryUpdateFnNodes.has(parent)) return true;
    if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition') && parent.key === node && !parent.computed && !parent.shorthand && entryUpdateFnNodes.has(parent.value)) return true;
    if (parent?.type === 'VariableDeclarator' && parent.id === node && entryUpdateFnNodes.has(parent.init)) return true;
    return false;
  };
  const nearestEnclosingFn = node => {
    for (let cur = parents.get(node); cur; cur = parents.get(cur)) if (isFnNode(cur)) return cur;
    return entryAst;
  };
  const callArgNodes = [];
  let callSites = 0, callErr = null;
  walk(entryAst, (node, parent) => {
    if (callErr) return false;
    if (node.type === 'MemberExpression' && node.computed && staticKey(node.property, true) === 'update') {
      callErr = 'update referenced outside a proven call site';
      return false;
    }
    if (node.type !== 'Identifier' || node.name !== 'update') return;
    if (isUpdateDefKey(node, parent)) return;
    const gp = parents.get(parent);
    if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed && gp?.type === 'CallExpression' && gp.callee === parent) {
      if (nearestEnclosingFn(gp) !== renderFn) {
        callErr = 'update() must be called directly inside the function that owns timing.at()';
        return false;
      }
      const args = gp.arguments;
      if (args.length < 2 || args[0].type === 'SpreadElement' || args[1].type !== 'Identifier' || args[1].name !== clockTName) {
        callErr = 'update() clock argument is not clockT';
        return false;
      }
      callSites++;
      for (let m = 0; m < args.length; m++) {
        if (m === 1) continue;
        callArgNodes.push(args[m]);
        walk(args[m], (n, p) => {
          if (callErr) return false;
          if (n.type === 'Identifier' && pageTimeNames.has(n.name) && !isNonReadIdent(n, p)) {
            callErr = 'update() receives page-global time';
          }
        });
      }
      return;
    }
    callErr = 'update referenced outside a proven call site';
  });
  if (callErr) return fail(callErr);
  if (!callSites) return fail('no update() call site');

  const renderBindErr = checkGlobalRenderBindings(entryCtx, importCtxs, renderFn);
  if (renderBindErr) return fail(renderBindErr);

  // 页面时间名逃逸校验（基于真实词法作用域树）
  let escapeErr = null;
  walk(entryAst, (node, parent) => {
    if (escapeErr) return false;
    if (node.type !== 'Identifier' || !pageTimeNames.has(node.name)) return;
    if (node === atArgNode) return;
    if (isNonReadIdent(node, parent) || isPatternTarget(node, parent, parents)) return;
    const owner = entryUpdateDefs.find(d => node.start > d.fn.start && node.end < d.fn.end);
    if (owner) {
      const b = scopes.resolve(node, node.name);
      const ownerScope = scopes.fnScopes.get(owner.fn);
      // 只有解析到 owner 自身作用域或其更内层作用域的绑定才算被遮蔽
      let shadowed = false;
      if (b) {
        for (let s = b.scope; s; s = s.parent) {
          if (s === ownerScope) { shadowed = true; break; }
        }
      }
      if (!shadowed) escapeErr = `page time '${node.name}' is read inside update() without a shadowing binding`;
      return;
    }
    escapeErr = `page time '${node.name}' escapes timing.at() and parameter lists`;
  });
  if (escapeErr) return fail(escapeErr);

  // 8) 影片级正向白名单 + 全作用域污点传播（接收者保污 / 单语句 var 提升 / 成员解构目标 / 跨过程调用 / 属性与集合写 / class 静态块）
  const filmRoots = new Set(['film']);
  const ptArg = timingDecl.init.arguments[0];
  if (ptArg) {
    const tail = ptArg.type === 'SequenceExpression' ? ptArg.expressions.at(-1) : ptArg;
    const r = rootIdentifier(tail);
    if (r) filmRoots.add(r.name);
  }
  // 反向追踪 film 根对象由外部对象展开/浅拷贝/直赋构造时的上游源名（如 const film = { ...raw, style: ... } 中的 raw）
  const addFilmSourceIds = expr => {
    const cur = unwrapChain(expr);
    if (!cur) return;
    if (cur.type === 'Identifier') filmRoots.add(cur.name);
    else if (cur.type === 'ObjectExpression') {
      for (const p of cur.properties) {
        if (p.type === 'SpreadElement' && unwrapChain(p.argument)?.type === 'Identifier') filmRoots.add(unwrapChain(p.argument).name);
      }
    } else if (cur.type === 'CallExpression') {
      const c = unwrapChain(cur.callee);
      const isObjAssignOrCreate = c?.type === 'MemberExpression' && isUnshadowedGlobal(unwrapChain(c.object), scopes, OBJECT_GLOBAL)
        && (staticKey(c.property, c.computed) === 'assign' || staticKey(c.property, c.computed) === 'create');
      const isStructuredClone = c?.type === 'Identifier' && c.name === 'structuredClone';
      if (isObjAssignOrCreate || isStructuredClone) {
        for (const arg of cur.arguments) {
          const a = unwrapChain(arg);
          if (a?.type === 'Identifier') filmRoots.add(a.name);
        }
      }
    }
  };
  let filmRootsConverged = false;
  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
    const before = filmRoots.size;
    walk(entryAst, node => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && filmRoots.has(node.id.name) && node.init) {
        addFilmSourceIds(node.init);
      } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && filmRoots.has(node.left.name)) {
        addFilmSourceIds(node.right);
      }
    });
    if (filmRoots.size === before) { filmRootsConverged = true; break; }
  }
  if (!filmRootsConverged) return fail('film root resolution exceeded fixed-point iteration limit');

  const skippedSubtrees = collectHeadlessDisabledBranches(entryCtx, importCtxs);
  const { safeNodes, guardedSafeGroups } = collectSafeNodes(entryAst, scopes, parents, renderFn, dest, shotIdBinding, filmRoots, timingDecl);

  const taintErr = checkFilmTaint(entryCtx, importCtxs, renderFn, callArgNodes, filmRoots, safeNodes, guardedSafeGroups, skippedSubtrees, timingDecl);
  return taintErr ? fail(taintErr) : { proven: true, reasons: [] };
}

function checkGlobalRenderBindings(entryCtx, importCtxs, renderFn) {
  const { ast: entryAst, scopes, parents } = entryCtx;
  const strictAliases = new Set(), candidates = new Set();
  walk(entryAst, node => {
    if (node === renderFn && node.type === 'FunctionDeclaration' && node.id) { const b = scopes.resolve(node.id, node.id.name); if (b) candidates.add(b); }
    else if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const d of node.declarations) if (d.id.type === 'Identifier' && d.init === renderFn) { const b = scopes.resolve(d.id, d.id.name); if (b) candidates.add(b); }
    }
  });
  for (const b of candidates) {
    let clean = true;
    walk(entryAst, (n, p) => {
      if (!clean || n.type !== 'Identifier' || n.name !== b.name || scopes.resolve(n, n.name) !== b || !isBindingSite(n, p, parents)) return;
      if (!((p === renderFn && p.id === n) || (p?.type === 'VariableDeclarator' && p.id === n && p.init === renderFn))) clean = false;
    });
    if (clean) strictAliases.add(b);
  }
  const isStrictRender = rhs => { const r = unwrapChain(rhs); return r === renderFn || Boolean(r?.type === 'Identifier' && strictAliases.has(scopes.resolve(r, r.name))); };
  const isPlainDesc = desc => desc?.type === 'ObjectExpression' && desc.properties.length === 1 && desc.properties[0].type === 'Property' && staticKey(desc.properties[0].key, desc.properties[0].computed) === 'value' && isStrictRender(desc.properties[0].value);
  for (const [idx, ctx] of [entryCtx, ...importCtxs].entries()) {
    const imported = idx > 0, msg = imported ? 'window.render cannot be assigned in an imported module' : 'window.render must bind directly to the function that owns timing.at()';
    const isGlobal = ctx.globalTracker.isGlobalRef;
    let err = null;
    walk(ctx.ast, node => {
      if (err) return false;
      const isDirectAssign = node.type === 'AssignmentExpression' && node.left?.type === 'MemberExpression' && isGlobal(node.left.object) && staticKey(node.left.property, node.left.computed) === 'render';
      if (isDirectAssign) { if (imported || node.operator !== '=' || !isStrictRender(node.right)) err = msg; }
      else eachStmtWriteLeaf(node, t => {
        if ((t.type === 'MemberExpression' && isGlobal(t.object) && staticKey(t.property, t.computed) === 'render')
          || (t.type === 'Identifier' && t.name === 'render' && ctx.scopes.resolve(t, 'render') === null)) err = msg;
      });
      if (!err && node.type === 'CallExpression') {
        if (ctx.reflTracker.isReflectApply(node)) { err = msg; return false; }
        const info = ctx.reflTracker.callInfo(node);
        if (info && REFLECTIVE_MUTATORS.has(info.method)) {
          if (info.dynamicArgs || (info.method === 'setPrototypeOf' && isGlobal(info.args[0]))) err = msg;
          else if (isGlobal(info.args[0])) {
            const useDesc = info.method === 'defineProperty' || info.method === 'defineProperties';
            eachReflWriteEntry(info, (k, v) => {
              if (k === null || (k === 'render' && (imported || info.method === 'deleteProperty' || !(useDesc ? isPlainDesc(v) : isStrictRender(v))))) err = msg;
            });
          }
        }
      }
      if (err) return false;
    });
    if (err) return err;
  }
  return null;
}

function engineSinkSubpath(entryKey, spec) {
  if (typeof spec !== 'string' || decodeImportPath(spec) !== spec) return null;
  if (classifyImportSpec(spec) !== 'engine' || requiredModuleKey(entryKey, spec) !== null) return null;
  const m = /^((?:\.\.\/)+engine\/)(.*)$/.exec(spec);
  return m ? m[2] : null;
}

function collectPureEngineSinkMap(entryAst, scopes, entryKey) {
  const named = new Map();
  const namespaces = new Map();
  for (const st of entryAst.body ?? []) {
    if (st.type !== 'ImportDeclaration') continue;
    const subpath = engineSinkSubpath(entryKey, st.source?.value);
    const specMap = subpath ? PURE_ENGINE_SINKS.get(subpath) : null;
    if (!specMap) continue;
    for (const sp of st.specifiers) {
      const b = scopes.resolve(sp.local, sp.local.name);
      if (!b) continue;
      if (sp.type === 'ImportNamespaceSpecifier') {
        namespaces.set(b, specMap);
      } else if (sp.type === 'ImportSpecifier') {
        const impName = sp.imported?.type === 'Identifier' ? sp.imported.name
          : (typeof sp.imported?.value === 'string' ? sp.imported.value : null);
        const rule = impName ? specMap.get(impName) : null;
        if (rule) named.set(b, rule);
      }
    }
  }
  return { named, namespaces };
}

const SINK_KEYS = {
  createDeckModel: new Set(['shots', 'events', 'fps', 'dur', 'notes']),
  createDeck: new Set(['root', 'model', 'audio', 'ui', 'onRender', 'onTier']),
  createDeckUI: new Set(['model']),
};

function isPureStaticValue(node) {
  const c = unwrapChain(node);
  if (!c) return false;
  if (c.type === 'Literal') return true;
  if (c.type === 'TemplateLiteral') return c.expressions.length === 0;
  if (c.type === 'UnaryExpression' && ['+', '-', '!', 'void'].includes(c.operator)) return isPureStaticValue(c.argument);
  if (c.type === 'ArrayExpression') return c.elements.every(el => el && el.type !== 'SpreadElement' && isPureStaticValue(el));
  return c.type === 'ObjectExpression' && c.properties.every(p => p.type === 'Property' && !p.computed && p.kind === 'init' && !p.method && staticKey(p.key, false) !== '__proto__' && isPureStaticValue(p.value));
}

function isFilmMutated(entryCtx, importCtxs, filmRoots, protoTampered = hasProtoOrBuiltinTampering(entryCtx, importCtxs)) {
  if (protoTampered || !entryCtx.globalTracker.converged || !entryCtx.reflTracker.converged) return true;
  let mutated = false;
  const hitFilm = n => filmRoots.has(rootIdentifier(n)?.name);
  walk(entryCtx.ast, node => {
    if (mutated) return false;
    eachStmtWriteLeaf(node, t => { if ((t.type === 'Identifier' && filmRoots.has(t.name)) || (t.type === 'MemberExpression' && hitFilm(t.object))) mutated = true; });
    if (node.type !== 'CallExpression') return;
    const cal = unwrapChain(node.callee), info = entryCtx.reflTracker.callInfo(node);
    if ((cal?.type === 'MemberExpression' && MUTATOR_METHODS.has(staticKey(cal.property, cal.computed)) && hitFilm(cal.object))
      || (info && REFLECTIVE_MUTATORS.has(info.method) && hitFilm(info.args[0]))) mutated = true;
  });
  return mutated;
}

export function pureSinkArg0Violation(callNode, sinkName, scopes, domElementBindings, domTampered = true, filmRoots = null, filmMutated = true) {
  if (!(domElementBindings instanceof Set)) return `${sinkName}() requires domElementBindings set`;
  if (domTampered !== false) return `${sinkName}() cannot be trusted when DOM, prototype, or builtins are tampered`;
  const arg0 = unwrapChain(callNode.arguments[0]), allowed = SINK_KEYS[sinkName];
  if (arg0?.type !== 'ObjectExpression') return `${sinkName}() argument 0 must be a static object literal`;
  for (const prop of arg0.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.kind !== 'init' || prop.method) return `${sinkName}() argument 0 contains unsupported property syntax`;
    const k = staticKey(prop.key, false);
    if (!k || k === '__proto__' || !allowed.has(k)) return `${sinkName}() argument 0 forbids property '${k ?? 'unknown'}'`;
    if (sinkName === 'createDeckModel' && (k === 'shots' || k === 'events')) {
      const v = unwrapChain(prop.value);
      const isUntampered = !filmMutated && v?.type === 'MemberExpression' && !v.computed && v.object?.type === 'Identifier' && Boolean(filmRoots?.has(v.object.name)) && staticKey(v.property, false) === k;
      if (!isUntampered && !(v?.type === 'ArrayExpression' && isPureStaticValue(v))) return `createDeckModel() ${k} must be untampered film.${k} or a pure static array literal`;
    }
    if (sinkName === 'createDeckModel' && k === 'notes') {
      const nv = unwrapChain(prop.value);
      const okNotes = nv?.type === 'ObjectExpression' && nv.properties.every(np => {
        const nk = np.type === 'Property' && !np.computed && np.kind === 'init' && !np.method ? staticKey(np.key, false) : null;
        const v = nk && nk !== '__proto__' ? unwrapChain(np.value) : null;
        return Boolean(v && (v.type === 'Literal' || (v.type === 'TemplateLiteral' && v.expressions.length === 0)));
      });
      if (!okNotes) return 'createDeckModel() notes must be a static literal object';
    }
    if (sinkName === 'createDeck' && k === 'root' && !isTrustedDomEventTarget(prop.value, scopes, domElementBindings, { allowGlobal: false })) return 'createDeck() root must be a trusted DOM element';
  }
  return null;
}

function resolvePureSinkRule(callNode, scopes, sinkMap) {
  if (callNode?.type !== 'CallExpression') return null;
  const callee = unwrapChain(callNode.callee);
  if (callee?.type === 'Identifier') {
    const b = scopes.resolve(callee, callee.name);
    return b ? sinkMap.named.get(b) ?? null : null;
  }
  if (callee?.type === 'MemberExpression' && !callee.computed && callee.object?.type === 'Identifier') {
    const b = scopes.resolve(callee.object, callee.object.name);
    const prop = staticKey(callee.property, false);
    return b && prop ? sinkMap.namespaces.get(b)?.get(prop) ?? null : null;
  }
  return null;
}

function matchPureEngineSinkCall(callNode, scopes, parents, sinkMap, domElementBindings, domTampered = true, filmRoots = null, filmMutated = true) {
  const rule = resolvePureSinkRule(callNode, scopes, sinkMap);
  if (!rule || callNode.arguments.some(a => a?.type === 'SpreadElement')) return null;
  if (pureSinkArg0Violation(callNode, rule.name, scopes, domElementBindings, domTampered, filmRoots, filmMutated)) return null;
  if (rule.taintsReturn) {
    const p = parents.get(callNode);
    if (!((p?.type === 'VariableDeclarator' && p.id?.type === 'Identifier' && p.init === callNode) || (p?.type === 'ExpressionStatement' && p.expression === callNode))) return null;
  }
  return rule;
}

// 仅收集 taintsReturn === false 白名单纯汇（如 createDeckUI 第 0 参）中纯容器通路上的叶读取节点，
// 使该只读配置参不反向污染返回值；带副作用/调用/计算键的实参不在此列，照常污染并由整树终检拒证
function collectNonReturnSinkNodes(entryAst, scopes, parents, sinkMap, domElementBindings, domTampered, filmRoots, filmMutated) {
  const nodes = new Set();
  if (!sinkMap.named.size && !sinkMap.namespaces.size) return nodes;
  const markPureContainer = root => {
    const stack = [root];
    while (stack.length) {
      const n = unwrapChain(stack.pop());
      if (!n || nodes.has(n)) continue;
      if (n.type === 'Identifier') { nodes.add(n); continue; }
      if (n.type === 'MemberExpression' && (!n.computed || staticKey(n.property, true) !== null)) {
        let ok = true, cur = n;
        while (cur?.type === 'MemberExpression') {
          if (cur.computed && staticKey(cur.property, true) === null) { ok = false; break; }
          cur = unwrapChain(cur.object);
        }
        if (ok && cur?.type === 'Identifier') { nodes.add(n); continue; }
      }
      if (n.type === 'SpreadElement') stack.push(n.argument);
      else if (n.type === 'Property' && n.kind === 'init' && !n.computed && !n.method) {
        if (n.shorthand && n.key) stack.push(n.key);
        stack.push(n.value);
      }
      else if (n.type === 'ArrayExpression') { for (const el of n.elements) if (el) stack.push(el); }
      else if (n.type === 'ObjectExpression') { for (const p of n.properties) stack.push(p.type === 'SpreadElement' ? p.argument : p); }
    }
  };
  walk(entryAst, node => {
    const rule = matchPureEngineSinkCall(node, scopes, parents, sinkMap, domElementBindings, domTampered, filmRoots, filmMutated);
    if (!rule || rule.taintsReturn) return;
    for (let i = 0; i < node.arguments.length; i++) {
      if (rule.argIndices.has(i)) markPureContainer(node.arguments[i]);
    }
  });
  return nodes;
}

// 仅由无头禁用分支（skippedSubtrees）引用的本地非导出 FunctionDeclaration（在非跳过代码与非编程回调之外零引用），
// 无头渲染期绝无可达调用路径；未被任何跳过分支引用的普通函数不在其列，仍由整树终检审计
function collectHeadlessDisabledFns(entryAst, scopes, parents, renderFn, skippedSubtrees, nonProgrammaticRenderCallbacks) {
  const result = new Set();
  if (!skippedSubtrees.size) return result;
  const candidates = new Map(); // Binding -> FunctionDeclaration
  const isInsideSet = (node, set) => {
    for (let cur = node; cur; cur = parents.get(cur)) if (set.has(cur)) return true;
    return false;
  };
  walk(entryAst, node => {
    if (skippedSubtrees.has(node)) return false;
    if (node.type !== 'FunctionDeclaration' || !node.id || node === renderFn) return;
    const p = parents.get(node);
    if (p?.type === 'ExportNamedDeclaration' || p?.type === 'ExportDefaultDeclaration') return;
    const b = scopes.resolve(node.id, node.id.name);
    if (!b || (entryAst.sourceType === 'script' && b.scope === scopes.root)) return;
    candidates.set(b, node);
  });
  if (!candidates.size) return result;

  // 收集每个候选绑定的全部引用节点（排除自身声明 id 与函数体内部自引用）
  const refsByFn = new Map();
  for (const fn of candidates.values()) refsByFn.set(fn, []);
  walk(entryAst, (node, parent) => {
    if (node.type !== 'Identifier') return;
    const effParent = parent ?? parents.get(node);
    if (isNonReadIdent(node, effParent)) return;
    const b = scopes.resolve(node, node.name);
    const fn = b ? candidates.get(b) : null;
    if (!fn || node === fn.id) return;
    for (let cur = node; cur; cur = parents.get(cur)) if (cur === fn) return;
    refsByFn.get(fn).push(node);
  });

  // 不动点剪枝：剔除任何在 skippedSubtrees ∪ nonProgrammaticRenderCallbacks ∪ remaining 之外有引用的函数
  const remaining = new Set(candidates.values());
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of [...remaining]) {
      const refs = refsByFn.get(fn);
      const hasLive = refs.some(ref => !isInsideSet(ref, skippedSubtrees) && !isInsideSet(ref, nonProgrammaticRenderCallbacks) && !isInsideSet(ref, remaining));
      if (hasLive) { remaining.delete(fn); changed = true; }
    }
  }
  // 仅保留确实被 skippedSubtrees（或经其可达的 remaining 函数）引用的辅助函数，避免跳过孤立未调用函数
  let added = true;
  while (added) {
    added = false;
    for (const fn of remaining) {
      if (result.has(fn)) continue;
      const refs = refsByFn.get(fn);
      if (refs.some(ref => isInsideSet(ref, skippedSubtrees) || isInsideSet(ref, result))) {
        result.add(fn);
        added = true;
      }
    }
  }
  return result;
}

// 仅放行 PURE_ENGINE_SINKS 白名单实参位（需满足静态形状与未篡改约束）及 Object.assign(window, { DUR }) 的纯数据通路读；
// 动态计算键、带读条件/短路、访问器/方法、调用/赋值/函数字面量与带污接收者均不入汇，交由整树终检拒证。
function collectSinkReads(entryAst, scopes, parents, sinkMap, filmRoots, tainted, winTainted, unres, isGlobalObj, domElementBindings, domTampered, filmMutated) {
  const sink = new Set();
  // film.a.b 或 film.shots[0].out 这类静态成员链上的每一节都是对 film 的读；
  // 沿链遇到任意动态计算属性键（cur.computed && staticKey(cur.property, true) === null）立即返回 null 不入汇，
  // 交由整树终检完整审计计算键子树；根绑定已被污染时同样不入汇（接收者保污照常生效）
  const filmChainRoot = c => {
    let cur = c;
    while (cur?.type === 'MemberExpression' || cur?.type === 'OptionalMemberExpression') {
      if (cur.computed && staticKey(cur.property, true) === null) return null;
      cur = unwrapChain(cur.object);
    }
    return cur?.type === 'Identifier' && filmRoots.has(cur.name) ? cur : null;
  };
  const isTaintedRead = node => {
    const c = unwrapChain(node);
    if (c?.type === 'MemberExpression' || c?.type === 'OptionalMemberExpression') {
      const r = filmChainRoot(c);
      if (r) { const b = scopes.resolve(r, r.name); return !(b && tainted.has(b)); }
      const obj = unwrapChain(c.object), k = staticKey(c.property, c.computed);
      return Boolean(k && isGlobalObj(obj) && winTainted.has(k));
    }
    if (c?.type !== 'Identifier') return false;
    const p = parents.get(c);
    if (isNonReadIdent(c, p) || isPatternTarget(c, p, parents) || (p?.type === 'MemberExpression' && p.object === c)) return false;
    const b = scopes.resolve(c, c.name);
    return filmRoots.has(c.name) || (b ? tainted.has(b) : (unres.has(c.name) || winTainted.has(c.name)));
  };
  // 条件与短路运算的「条件」一侧读到的数据会决定另一侧是否执行，那一侧的副作用就是隐式流：条件里带读时整条表达式不算通路
  const taintedInside = expr => { let found = false; walk(expr, n => { if (found) return false; if (isTaintedRead(n)) { found = true; return false; } }); return found; };
  const mark = root => {
    const stack = [root];
    while (stack.length) {
      const n = unwrapChain(stack.pop());
      if (!n || sink.has(n)) continue;
      if (isTaintedRead(n)) { sink.add(n); continue; }
      const t = n.type;
      if (t === 'SpreadElement' || t === 'UnaryExpression' || t === 'AwaitExpression') stack.push(n.argument);
      else if ((t === 'MemberExpression' || t === 'OptionalMemberExpression') && !n.computed) stack.push(n.object);
      else if (t === 'Property' && n.kind === 'init' && !n.computed && !n.method) {
        if (n.shorthand && n.key) stack.push(n.key);
        stack.push(n.value);
      }
      else if (t === 'ArrayExpression') { for (const el of n.elements) if (el) stack.push(el); }
      else if (t === 'ObjectExpression') { for (const p of n.properties) stack.push(p.type === 'SpreadElement' ? p.argument : p); }
      else if (t === 'BinaryExpression') { stack.push(n.left, n.right); }
      else if (t === 'LogicalExpression') { if (!taintedInside(n.left)) stack.push(n.left, n.right); }
      else if (t === 'ConditionalExpression') { if (!taintedInside(n.test)) stack.push(n.test, n.consequent, n.alternate); }
      else if (t === 'SequenceExpression' && n.expressions.length) stack.push(n.expressions.at(-1));
      else if (t === 'TemplateLiteral') { for (const e of n.expressions) stack.push(e); }
    }
  };
  walk(entryAst, node => {
    if (node.type !== 'CallExpression') return;
    const rule = matchPureEngineSinkCall(node, scopes, parents, sinkMap, domElementBindings, domTampered, filmRoots, filmMutated);
    if (rule) {
      for (let i = 0; i < node.arguments.length; i++) if (rule.argIndices.has(i)) mark(node.arguments[i]);
      return;
    }
    const callee = unwrapChain(node.callee);
    if (callee?.type !== 'MemberExpression' || callee.computed || !isUnshadowedGlobal(unwrapChain(callee.object), scopes, OBJECT_GLOBAL)
      || staticKey(callee.property, false) !== 'assign' || !isUnshadowedGlobal(unwrapChain(node.arguments[0]), scopes, WINDOW_OBJECTS)) return;
    for (const arg of node.arguments.slice(1)) {
      if (arg?.type !== 'ObjectExpression') continue;
      for (const p of arg.properties) if (p.type === 'Property' && p.kind === 'init' && !p.computed && !p.method && staticKey(p.key, false) === 'DUR') mark(p.value);
    }
  });
  return sink;
}

function checkFilmTaint(entryCtx, importCtxs, renderFn, callArgNodes, filmRoots, safeNodes, guardedSafeGroups, skippedSubtrees, timingDecl) {
  const { ast: entryAst, scopes, parents, globalTracker: entryGlobalTracker } = entryCtx;
  const entryKey = typeof entryCtx.entryKey === 'string' ? entryCtx.entryKey : 'entry.js';
  const taintedBindings = new Set();
  const taintedWindowProps = new Set();
  const unresolvedTainted = new Set();
  let failClosedErr = null;

  // 收集每个词法绑定关联的函数 AST 集合（含函数声明、变量初始化、对象字面量方法、数组元素、类方法/构造函数、别名赋值），用于跨过程传参与调用图可达性
  const buildFnsByBinding = (ast, sc, skipSet) => {
    const map = new Map();
    const addFn = (b, fn) => {
      if (!b || !fn) return;
      let set = map.get(b);
      if (!set) { set = new Set(); map.set(b, set); }
      set.add(fn);
    };
    const collectExprFns = (expr, out) => {
      const cur = unwrapChain(expr);
      if (!cur) return;
      if (isFnNode(cur)) { out.push(cur); return; }
      if (cur.type === 'Identifier') {
        const b = sc.resolve(cur, cur.name);
        if (b && map.has(b)) for (const f of map.get(b)) out.push(f);
        return;
      }
      if (cur.type === 'ObjectExpression') {
        for (const p of cur.properties) {
          if (p.type === 'Property') collectExprFns(p.value, out);
          else if (p.type === 'SpreadElement') collectExprFns(p.argument, out);
        }
      } else if (cur.type === 'ArrayExpression') {
        for (const el of cur.elements) if (el) collectExprFns(el.type === 'SpreadElement' ? el.argument : el, out);
      } else if (cur.type === 'ClassExpression') {
        for (const m of cur.body?.body ?? []) if (m.type === 'MethodDefinition' && isFnNode(m.value)) out.push(m.value);
      } else if (cur.type === 'ConditionalExpression') {
        collectExprFns(cur.consequent, out);
        collectExprFns(cur.alternate, out);
      } else if (cur.type === 'LogicalExpression') {
        collectExprFns(cur.left, out);
        collectExprFns(cur.right, out);
      } else if (cur.type === 'SequenceExpression' && cur.expressions.length) {
        collectExprFns(cur.expressions.at(-1), out);
      }
    };
    let converged = false;
    for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
      let before = 0;
      for (const s of map.values()) before += s.size;
      walk(ast, node => {
        if (skipSet?.has(node)) return false;
        if (node.type === 'FunctionDeclaration' && node.id) {
          addFn(sc.resolve(node.id, node.id.name), node);
        } else if (node.type === 'ClassDeclaration' && node.id) {
          const b = sc.resolve(node.id, node.id.name);
          for (const m of node.body?.body ?? []) if (m.type === 'MethodDefinition' && isFnNode(m.value)) addFn(b, m.value);
        } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
          const b = sc.resolve(node.id, node.id.name);
          const fns = [];
          collectExprFns(node.init, fns);
          for (const f of fns) addFn(b, f);
        } else if (node.type === 'AssignmentExpression') {
          const r = node.left.type === 'Identifier' ? node.left : (node.left.type === 'MemberExpression' ? rootIdentifier(node.left.object) : null);
          if (r) {
            const b = sc.resolve(r, r.name);
            const fns = [];
            collectExprFns(node.right, fns);
            for (const f of fns) addFn(b, f);
          }
        }
      });
      let after = 0;
      for (const s of map.values()) after += s.size;
      if (after === before) { converged = true; break; }
    }
    if (!converged) failClosedErr = failClosedErr ?? 'function binding resolution exceeded fixed-point iteration limit';
    return map;
  };

  // 收集对象引用别名边（alias -> origin），仅在发生原地对象变更（成员写 / push / set / Object.assign / defineProperty / Reflect.set）时反向回传污点
  const buildAliasParents = (ast, sc, fnsByBinding, skipSet) => {
    const map = new Map();
    const link = (childB, parentB) => {
      if (!childB || !parentB || childB === parentB) return;
      let set = map.get(childB);
      if (!set) { set = new Set(); map.set(childB, set); }
      set.add(parentB);
    };
    const collectSourceBindings = (expr, out) => {
      const cur = unwrapChain(expr);
      if (!cur) return;
      if (cur.type === 'Identifier') {
        const b = sc.resolve(cur, cur.name);
        if (b) out.push(b);
      } else if (cur.type === 'MemberExpression') {
        const r = rootIdentifier(cur.object);
        if (r) { const b = sc.resolve(r, r.name); if (b) out.push(b); }
      } else if (cur.type === 'ConditionalExpression') {
        collectSourceBindings(cur.consequent, out);
        collectSourceBindings(cur.alternate, out);
      } else if (cur.type === 'LogicalExpression') {
        collectSourceBindings(cur.left, out);
        collectSourceBindings(cur.right, out);
      } else if (cur.type === 'SequenceExpression' && cur.expressions.length) {
        collectSourceBindings(cur.expressions.at(-1), out);
      }
    };
    const linkPat = (pat, rhs) => {
      if (!pat || !rhs) return;
      const srcs = [];
      collectSourceBindings(rhs, srcs);
      if (!srcs.length) return;
      for (const id of collectPatternIds(pat)) {
        const cb = sc.resolve(id, id.name);
        if (cb) for (const sb of srcs) link(cb, sb);
      }
    };
    walk(ast, node => {
      if (skipSet?.has(node)) return false;
      if (node.type === 'VariableDeclarator' && node.init) {
        linkPat(node.id, node.init);
      } else if (node.type === 'AssignmentExpression') {
        linkPat(node.left, node.right);
      } else if (node.type === 'CallExpression') {
        const callee = unwrapChain(node.callee);
        let fns = [];
        if (isFnNode(callee)) fns = [callee];
        else if (callee?.type === 'Identifier') {
          const b = sc.resolve(callee, callee.name);
          if (b && fnsByBinding.has(b)) fns = [...fnsByBinding.get(b)];
        } else if (callee?.type === 'MemberExpression') {
          const r = rootIdentifier(callee.object);
          const b = r ? sc.resolve(r, r.name) : null;
          if (b && fnsByBinding.has(b)) fns = [...fnsByBinding.get(b)];
        }
        for (const fn of fns) {
          for (let i = 0; i < fn.params.length && i < node.arguments.length; i++) {
            const p = fn.params[i];
            if (p.type === 'RestElement') continue;
            linkPat(p, node.arguments[i]);
          }
        }
      }
    });
    return map;
  };

  const entryFnsByBinding = buildFnsByBinding(entryAst, scopes, skippedSubtrees);
  const entryAliasParents = buildAliasParents(entryAst, scopes, entryFnsByBinding, skippedSubtrees);
  const entryPureSinkMap = collectPureEngineSinkMap(entryAst, scopes, entryKey);
  const domState = { domTampered: true, domElementBindings: new Set() };
  let entryNonReturnSinkNodes = new Set();

  // 正向白名单判定：表达式是否读取了未放行的 film.* 或受污染绑定（绝不因安全属性白名单丢弃 receiver 已有污点）
  const exprHit = (root, sc, safeSet, localTainted, winTainted, unresTainted, globalTracker, astParents, extraSkip = null) => {
    let hit = null;
    const isGlobalObj = globalTracker ? globalTracker.isGlobalRef : (n => isUnshadowedGlobal(n, sc));
    walk(root, (node, parent) => {
      if (hit || safeSet?.has(node) || skippedSubtrees.has(node) || extraSkip?.has(node)) return false;
      if (node.type === 'MemberExpression') {
        const obj = unwrapChain(node.object);
        const k = staticKey(node.property, node.computed);
        // 1) film.* 正向白名单：先检查 receiver 自身是否已被污染，已污染则严禁白名单早退！
        if (obj?.type === 'Identifier' && filmRoots.has(obj.name)) {
          const objB = sc.resolve(obj, obj.name);
          if ((objB && localTainted.has(objB)) || (!objB && (unresTainted.has(obj.name) || winTainted?.has(obj.name)))) {
            hit = obj.name;
            return false;
          }
          if (k && SAFE_FILM_PROPS.has(k)) return false;
          hit = k ? `film.${k}` : 'film[computed]';
          return false;
        }
        // 2) 全局对象（window/globalThis/self 及别名）属性若曾被污点写入，读回即命中
        if (winTainted && isGlobalObj(obj) && k && winTainted.has(k)) {
          hit = `window.${k}`;
          return false;
        }
        // 3) 通用时序属性名（用于捕获 import 模块或未命名源对象中如 cfg.frameCount / raw.events 等读取）
        if (k && TAINT_PROPS.has(k)) {
          hit = k;
          return false;
        }
        return;
      }
      const effectiveParent = parent ?? astParents.get(node);
      if (node.type !== 'Identifier' || isNonReadIdent(node, effectiveParent) || isPatternTarget(node, effectiveParent, astParents)) return;
      if (effectiveParent?.type === 'MemberExpression' && effectiveParent.object === node && filmRoots.has(node.name)) return;
      const b = sc.resolve(node, node.name);
      if (b && localTainted.has(b)) { hit = node.name; return false; }
      if (!b && (unresTainted.has(node.name) || winTainted?.has(node.name))) { hit = node.name; return false; }
      if (filmRoots.has(node.name)) { hit = node.name; return false; }
    });
    return hit;
  };

  // 构建 renderFn 可达 helper 集合（覆盖直接调用、别名调用与本地对象方法调用）
  const renderReachable = new Set([renderFn]);
  const rq = [renderFn];
  while (rq.length) {
    const cur = rq.shift();
    walk(cur, node => {
      if (skippedSubtrees.has(node)) return false;
      if (node !== cur && isFnNode(node)) return false;
      if (node.type === 'CallExpression' || node.type === 'TaggedTemplateExpression') {
        const callee = unwrapChain(node.type === 'CallExpression' ? node.callee : node.tag);
        let targets = null;
        if (callee?.type === 'Identifier') {
          const b = scopes.resolve(callee, callee.name);
          targets = b ? entryFnsByBinding.get(b) : null;
        } else if (callee?.type === 'MemberExpression') {
          const r = rootIdentifier(callee.object);
          const b = r ? scopes.resolve(r, r.name) : null;
          targets = b ? entryFnsByBinding.get(b) : null;
        }
        if (targets) {
          for (const target of targets) {
            if (!renderReachable.has(target)) { renderReachable.add(target); rq.push(target); }
          }
        }
      }
    });
  }

  // 仅当整份入口与 import 零编程式触发（无 .click / dispatchEvent / loseContext / restoreContext / 计算方法调用 / Reflect.apply / 改写 addEventListener）
  // 且回调位于 render 可达图之外、挂在未遮蔽 DOM EventTarget 上时，才隔离回调内对 render() 的交互重绘调用参数（回调体内所有外层写副作用仍全量审计）
  const protoOrBuiltinTampered = hasProtoOrBuiltinTampering(entryCtx, importCtxs);
  const nonProgrammaticRenderCallbacks = collectNonProgrammaticRenderCallbacks(entryCtx, importCtxs, renderReachable, domState, protoOrBuiltinTampered);
  const filmMutated = isFilmMutated(entryCtx, importCtxs, filmRoots, protoOrBuiltinTampered);
  entryNonReturnSinkNodes = collectNonReturnSinkNodes(entryAst, scopes, parents, entryPureSinkMap, domState.domElementBindings, domState.domTampered, filmRoots, filmMutated);
  const isInsideNonProgrammaticRenderCb = (node, astParents) => {
    if (!nonProgrammaticRenderCallbacks.size) return false;
    for (let cur = node; cur; cur = astParents.get(cur)) {
      if (nonProgrammaticRenderCallbacks.has(cur)) return true;
    }
    return false;
  };

  // 全作用域不动点污点传播（覆盖接收者保污 / 单语句 var 提升 / 成员解构目标 / for-in & for-of / 跨过程调用 / 对象别名回传 / generator yield / throw-catch / 属性与集合写 / class 静态块）
  // 传播只决定「哪些绑定与全局键带污」，整树终检再按读禁令拒证；传播追不到的隐式流不构成放行理由
  const runPropagation = (ast, sc, safeSet, guardGroups, localTainted, winTainted, unresTainted, globalTracker, reflTracker, fnsByBinding, aliasParents, astParents, isEntry) => {
    const isGlobalObj = globalTracker ? globalTracker.isGlobalRef : (n => isUnshadowedGlobal(n, sc));
    const isGlobalContainer = globalTracker?.isGlobalContainer ?? (() => false);
    const hitSafe = isEntry && entryNonReturnSinkNodes.size
      ? new Set([...(safeSet ?? []), ...entryNonReturnSinkNodes])
      : safeSet;
    const hit = expr => exprHit(expr, sc, hitSafe, localTainted, winTainted, unresTainted, globalTracker, astParents);
    let anyTaintedThrow = false;
    const addTaintedBinding = (b, backpropAliases = false) => {
      if (!b) return;
      localTainted.add(b);
      if (ast.sourceType === 'script' && b.scope === sc.root && b.kind === 'var' && winTainted) winTainted.add(b.name);
      if (!backpropAliases || !aliasParents?.size) return;
      const q = [b];
      const seen = new Set([b]);
      while (q.length) {
        const cur = q.shift();
        const parentsOfCur = aliasParents.get(cur);
        if (!parentsOfCur) continue;
        for (const pb of parentsOfCur) {
          if (seen.has(pb)) continue;
          seen.add(pb);
          localTainted.add(pb);
          if (ast.sourceType === 'script' && pb.scope === sc.root && pb.kind === 'var' && winTainted) winTainted.add(pb.name);
          q.push(pb);
        }
      }
    };
    const isUntaintedFilmRoot = node => {
      if (node?.type !== 'Identifier' || !filmRoots.has(node.name)) return false;
      const b = sc.resolve(node, node.name);
      if (b) return !localTainted.has(b);
      return !(unresTainted.has(node.name) || winTainted?.has(node.name));
    };
    const hasTaintedMemberKey = mem => {
      let cur = unwrapChain(mem);
      while (cur?.type === 'MemberExpression') {
        if (cur.computed && hit(cur.property)) return true;
        cur = unwrapChain(cur.object);
      }
      return false;
    };
    const taintEnclosingOwnerOfThis = startNode => {
      for (let cur = astParents.get(startNode); cur; cur = astParents.get(cur)) {
        if (cur.type === 'ClassDeclaration' || cur.type === 'ClassExpression') {
          if (cur.id) { const b = sc.resolve(cur.id, cur.id.name); if (b) { localTainted.add(b); return true; } }
          const p = astParents.get(cur);
          if (p?.type === 'VariableDeclarator' && p.id.type === 'Identifier') {
            const b = sc.resolve(p.id, p.id.name);
            if (b) { localTainted.add(b); return true; }
          }
          return false;
        }
        if (cur.type === 'ObjectExpression') {
          const p = astParents.get(cur);
          if (p?.type === 'VariableDeclarator' && p.id.type === 'Identifier') {
            const b = sc.resolve(p.id, p.id.name);
            if (b) { localTainted.add(b); return true; }
          }
          if (p?.type === 'AssignmentExpression' && p.left.type === 'Identifier') {
            const b = sc.resolve(p.left, p.left.name);
            if (b) { localTainted.add(b); return true; }
          }
          return false;
        }
      }
      return false;
    };
    const taintWriteTarget = (target, inheritedTaint, isMutation = false) => {
      if (!target) return;
      const t = unwrapChain(target);
      if (t.type === 'Identifier') {
        if (!inheritedTaint) return;
        const b = sc.resolve(t, t.name);
        if (b) {
          addTaintedBinding(b, isMutation);
        } else {
          unresTainted.add(t.name);
          if (winTainted) winTainted.add(t.name);
        }
        return;
      }
      if (t.type === 'MemberExpression') {
        const effectiveTaint = inheritedTaint || hasTaintedMemberKey(t);
        if (!effectiveTaint) return;
        let topGlobalMem = null;
        let cur = t;
        while (cur?.type === 'MemberExpression') {
          const obj = unwrapChain(cur.object);
          if (isGlobalObj(obj)) { topGlobalMem = cur; break; }
          cur = obj;
        }
        if (topGlobalMem) {
          const k = staticKey(topGlobalMem.property, topGlobalMem.computed);
          if (winTainted && k) winTainted.add(k);
          else if (winTainted) failClosedErr = failClosedErr ?? 'dynamic tainted property write on global object';
          return;
        }
        if (cur?.type === 'Identifier') {
          taintWriteTarget(cur, true, true);
        } else if (cur?.type === 'ConditionalExpression') {
          taintWriteTarget(cur.consequent, true, true);
          taintWriteTarget(cur.alternate, true, true);
        } else if (cur?.type === 'LogicalExpression') {
          taintWriteTarget(cur.left, true, true);
          taintWriteTarget(cur.right, true, true);
        } else if (cur?.type === 'SequenceExpression' && cur.expressions.length) {
          taintWriteTarget(cur.expressions.at(-1), true, true);
        } else if (cur?.type === 'ThisExpression') {
          if (!taintEnclosingOwnerOfThis(cur)) {
            failClosedErr = failClosedErr ?? 'unattributable tainted write via this';
          }
        } else {
          failClosedErr = failClosedErr ?? `unattributable tainted member write target '${cur?.type ?? 'unknown'}'`;
        }
        return;
      }
      if (inheritedTaint) {
        failClosedErr = failClosedErr ?? `unsupported tainted write target '${t.type}'`;
      }
    };

    const taintPattern = (pat, rhs, { forceTaint = false, allowCleanFilmDestruct = true } = {}) => {
      const rhsIsCleanFilm = allowCleanFilmDestruct && isUntaintedFilmRoot(rhs);
      const rhsTainted = forceTaint || Boolean(rhs && hit(rhs));
      // 随嵌套 ObjectPattern / ArrayPattern 同步下钻 curRhs，并在 AssignmentPattern 用默认表达式重建全局语境；
      // 遇到 globalContainers、带展开/动态键的包装容器或全局对象自引用时保守按全局语境污染受污键 / 动态键 / rest
      const walkPat = (p, curRhs, fromFilm, inheritedTaint, inGlobalCtx) => {
        if (!p) return;
        const r = unwrapChain(curRhs);
        if (r?.type === 'SequenceExpression' && r.expressions.length) {
          walkPat(p, r.expressions.at(-1), fromFilm, inheritedTaint, inGlobalCtx);
          return;
        }
        if (r?.type === 'ConditionalExpression') {
          walkPat(p, r.consequent, fromFilm, inheritedTaint, inGlobalCtx);
          walkPat(p, r.alternate, fromFilm, inheritedTaint, inGlobalCtx);
          return;
        }
        if (r?.type === 'LogicalExpression') {
          walkPat(p, r.left, fromFilm, inheritedTaint, inGlobalCtx);
          walkPat(p, r.right, fromFilm, inheritedTaint, inGlobalCtx);
          return;
        }
        const curIsGlobal = inGlobalCtx || Boolean(r && isGlobalObj(r));
        const curIsGlobalCont = inGlobalCtx || Boolean(r && isGlobalContainer(r));
        if (p.type === 'Identifier') {
          if (inheritedTaint || fromFilm) taintWriteTarget(p, true);
        } else if (p.type === 'MemberExpression') {
          taintWriteTarget(p, inheritedTaint || fromFilm);
        } else if (p.type === 'AssignmentPattern') {
          const defTainted = inheritedTaint || Boolean(hit(p.right));
          walkPat(p.left, curRhs, fromFilm && !defTainted, defTainted, inGlobalCtx);
          const defCleanFilm = allowCleanFilmDestruct && isUntaintedFilmRoot(p.right);
          walkPat(p.left, p.right, defCleanFilm && !defTainted, defTainted, inGlobalCtx);
        } else if (p.type === 'RestElement') {
          const restTaint = inheritedTaint || fromFilm || Boolean((curIsGlobal || curIsGlobalCont) && winTainted?.size);
          walkPat(p.argument, null, false, restTaint, curIsGlobalCont);
        } else if (p.type === 'ArrayPattern') {
          const rIsArr = r?.type === 'ArrayExpression';
          const hasSpread = rIsArr && r.elements.some(el => el?.type === 'SpreadElement');
          for (let i = 0; i < p.elements.length; i++) {
            const el = p.elements[i];
            if (!el) continue;
            if (el.type === 'RestElement') {
              walkPat(el, r, false, inheritedTaint || fromFilm, curIsGlobalCont);
            } else if (rIsArr && !hasSpread) {
              walkPat(el, r.elements[i] ?? null, false, inheritedTaint || fromFilm, inGlobalCtx);
            } else {
              walkPat(el, null, false, inheritedTaint || fromFilm, curIsGlobalCont);
            }
          }
        } else if (p.type === 'ObjectPattern') {
          const rIsObj = r?.type === 'ObjectExpression';
          const objHasUnknown = rIsObj && r.properties.some(rp => rp.type === 'SpreadElement' || (rp.type === 'Property' && staticKey(rp.key, rp.computed) === null));
          for (const prop of p.properties) {
            if (prop.type === 'RestElement') {
              walkPat(prop, r, false, inheritedTaint || fromFilm, curIsGlobal || curIsGlobalCont);
              continue;
            }
            const keyTainted = prop.computed && Boolean(hit(prop.key));
            const k = staticKey(prop.key, prop.computed);
            const globalPropHit = Boolean(curIsGlobal && winTainted?.size && (k === null || winTainted.has(k)));
            const propTainted = keyTainted || globalPropHit
              || (fromFilm && !inheritedTaint ? !(k && SAFE_FILM_PROPS.has(k)) : (inheritedTaint || (k && TAINT_PROPS.has(k))));
            let childRhs = null;
            let childGlobalCtx = inGlobalCtx;
            if (curIsGlobal && k && GLOBAL_REF_OBJECTS.has(k)) {
              childGlobalCtx = true;
            } else if (rIsObj && !objHasUnknown && k !== null) {
              let match = null;
              for (const rp of r.properties) if (rp.type === 'Property' && staticKey(rp.key, rp.computed) === k) match = rp;
              childRhs = match ? match.value : null;
            } else if (curIsGlobalCont) {
              childGlobalCtx = true;
            }
            walkPat(prop.value, childRhs, false, propTainted, childGlobalCtx);
          }
        } else {
          failClosedErr = failClosedErr ?? `unsupported destructuring pattern target '${p.type}'`;
        }
      };
      walkPat(pat, rhs, rhsIsCleanFilm, rhsTainted && !rhsIsCleanFilm, false);
    };

    const resolveCallTargets = expr => {
      const cur = unwrapChain(expr);
      if (!cur) return [];
      if (isFnNode(cur)) return [cur];
      if (cur.type === 'Identifier') {
        const b = sc.resolve(cur, cur.name);
        return b && fnsByBinding.has(b) ? [...fnsByBinding.get(b)] : [];
      }
      if (cur.type === 'MemberExpression') {
        const r = rootIdentifier(cur.object);
        const b = r ? sc.resolve(r, r.name) : null;
        return b && fnsByBinding.has(b) ? [...fnsByBinding.get(b)] : [];
      }
      return [];
    };

    const taintAllParams = fn => {
      for (const p of fn.params) taintPattern(p, null, { forceTaint: true, allowCleanFilmDestruct: false });
    };

    const propagateCallArgs = (fns, args) => {
      if (!fns.length || !args.length) return;
      const hasSpread = args.some(a => a?.type === 'SpreadElement');
      const anyTainted = hasSpread && args.some(a => a && hit(a));
      for (const fn of fns) {
        if (anyTainted) { taintAllParams(fn); continue; }
        for (let i = 0; i < fn.params.length; i++) {
          const p = fn.params[i];
          if (p.type === 'RestElement') {
            if (args.slice(i).some(a => a && hit(a))) taintPattern(p.argument, null, { forceTaint: true, allowCleanFilmDestruct: false });
          } else if (i < args.length && args[i]) {
            taintPattern(p, args[i]);
          }
        }
      }
    };

    const stateFingerprint = () => `${localTainted.size}:${winTainted?.size ?? 0}:${unresTainted.size}:${safeSet?.size ?? 0}:${anyTaintedThrow ? 1 : 0}`;
    let converged = false;
    for (let pass = 0; pass < MAX_FIXED_POINT_PASSES && !failClosedErr; pass++) {
      const before = stateFingerprint();

      // 一旦受保护的 safe-span 组所依赖的 film / shotSpec / shot 绑定被污染，立刻撤销对应 safeNodes 豁免
      if (safeSet && guardGroups?.length) {
        for (const g of guardGroups) {
          if (g.revoked) continue;
          if (g.guards.some(b => localTainted.has(b))) {
            g.revoked = true;
            for (const n of g.nodes) safeSet.delete(n);
          }
        }
      }

      const visitNode = node => {
        if (!node || typeof node !== 'object' || failClosedErr || skippedSubtrees.has(node) || safeSet?.has(node)) return;
        if (node.type === 'VariableDeclarator') {
          for (const id of collectPatternIds(node.id)) {
            if (!sc.resolve(id, id.name)) failClosedErr = failClosedErr ?? `unresolved variable declaration '${id.name}'`;
          }
          if (node.init) {
            if (isEntry && node === timingDecl && isPurePageTimingCall(node.init, sc)) return;
            taintPattern(node.id, node.init);
            visitNode(node.id);
            visitNode(node.init);
            return;
          }
        } else if (node.type === 'AssignmentExpression') {
          taintPattern(node.left, node.right);
          visitNode(node.left);
          visitNode(node.right);
          return;
        } else if (node.type === 'UpdateExpression') {
          taintWriteTarget(node.argument, false, true);
        } else if (node.type === 'UnaryExpression' && node.operator === 'delete') {
          taintWriteTarget(node.argument, false, true);
        } else if (node.type === 'ThrowStatement') {
          if (node.argument && hit(node.argument)) anyTaintedThrow = true;
        } else if (node.type === 'CatchClause') {
          if (node.param && anyTaintedThrow) taintPattern(node.param, null, { forceTaint: true, allowCleanFilmDestruct: false });
        } else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
          const pat = node.left?.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
          if (node.left?.type === 'VariableDeclaration') {
            for (const id of collectPatternIds(pat)) {
              if (!sc.resolve(id, id.name)) failClosedErr = failClosedErr ?? `unresolved loop declaration '${id.name}'`;
            }
          }
          const rhsTainted = Boolean(hit(node.right));
          if (pat) taintPattern(pat, null, { forceTaint: rhsTainted, allowCleanFilmDestruct: false });
          visitNode(node.left);
          visitNode(node.right);
          visitNode(node.body);
          return;
        } else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
          const callee = unwrapChain(node.callee);
          if (node.type === 'CallExpression') {
            const info = reflTracker.callInfo(node);
            if (info && REFLECTIVE_MUTATORS.has(info.method)) {
              const target = info.args[0], mName = info.method;
              if (info.dynamicArgs && node.arguments.some(a => a && hit(a))) failClosedErr = failClosedErr ?? `dynamic tainted ${mName} call`;
              else if (mName === 'setPrototypeOf' && info.args.length >= 2 && hit(info.args[1])) {
                if (isGlobalObj(target)) failClosedErr = failClosedErr ?? 'tainted setPrototypeOf on global object';
                else taintWriteTarget(target, true, true);
              } else if (isGlobalObj(target) && (mName === 'assign' || mName === 'defineProperty' || mName === 'defineProperties' || mName === 'set')) {
                eachReflWriteEntry(info, (k, v) => {
                  const keyHit = (mName === 'defineProperty' || mName === 'set') && Boolean(info.args[1] && hit(info.args[1]));
                  if (keyHit || (v ? hit(v) : info.args.slice(1).some(a => a && hit(a)))) {
                    if (winTainted && k) winTainted.add(k);
                    else if (winTainted) failClosedErr = failClosedErr ?? `dynamic tainted ${mName} on global object`;
                  }
                });
              } else if (mName === 'assign' && info.args.slice(1).some(a => a && hit(a))) taintWriteTarget(target, true, true);
              else if ((mName === 'defineProperty' || mName === 'set') && info.args.length >= 3 && (hit(info.args[1]) || hit(info.args[2]))) taintWriteTarget(target, true, true);
              else if (mName === 'defineProperties' && info.args.length >= 2 && hit(info.args[1])) taintWriteTarget(target, true, true);
            } else if (reflTracker.isReflectApply(node) && node.arguments.length >= 3 && hit(node.arguments[2])) {
              for (const fn of resolveCallTargets(node.arguments[0])) taintAllParams(fn);
            }
          }
          if (node.type === 'CallExpression' && callee?.type === 'MemberExpression') {
            const mName = staticKey(callee.property, callee.computed);
            if (mName && MUTATOR_METHODS.has(mName) && node.arguments.some(a => hit(a))) {
              taintWriteTarget(callee.object, true, true);
            }
            if ((mName === 'call' || mName === 'bind') && node.arguments.length >= 2) {
              propagateCallArgs(resolveCallTargets(callee.object), node.arguments.slice(1));
            } else if (mName === 'apply' && node.arguments.length >= 2 && hit(node.arguments[1])) {
              for (const fn of resolveCallTargets(callee.object)) taintAllParams(fn);
            }
            // 受污染接收者的方法回调（如 [film.output.frameCount].forEach(cb)、Promise.resolve(...).then(cb)）将污点注入回调形参
            if (hit(callee.object)) {
              for (const arg of node.arguments) {
                if (isFnNode(arg)) taintAllParams(arg);
                else if (arg?.type === 'Identifier') {
                  for (const fn of resolveCallTargets(arg)) taintAllParams(fn);
                }
              }
            }
          }
          const callTargets = resolveCallTargets(callee);
          const filteredTargets = isEntry && isInsideNonProgrammaticRenderCb(node, astParents)
            ? callTargets.filter(fn => fn !== renderFn)
            : callTargets;
          propagateCallArgs(filteredTargets, node.arguments);
        } else if (node.type === 'TaggedTemplateExpression') {
          propagateCallArgs(resolveCallTargets(node.tag), [null, ...node.quasi.expressions]);
        } else if (isFnNode(node)) {
          // 形参默认值与解构计算键：既污染形参自身，也完整传播默认值表达式内的赋值/变更副作用
          for (const p of node.params) {
            taintPattern(p, null);
            visitNode(p);
          }
          if (node.body?.type === 'BlockStatement') {
            for (const st of node.body.body) visitNode(st);
          } else {
            visitNode(node.body);
          }
          // 若函数返回或 yield 受污染表达式，污染该函数绑定
          let returnsTaint = node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement' && Boolean(hit(node.body));
          if (!returnsTaint && node.body?.type === 'BlockStatement') {
            walk(node.body, n => {
              if (returnsTaint || skippedSubtrees.has(n)) return false;
              if (n !== node && isFnNode(n)) return false;
              if ((n.type === 'ReturnStatement' || n.type === 'YieldExpression') && n.argument && hit(n.argument)) returnsTaint = true;
            });
          }
          if (returnsTaint) {
            if (node.id) { const b = sc.resolve(node.id, node.id.name); if (b) localTainted.add(b); }
            const p = astParents.get(node);
            if (p?.type === 'VariableDeclarator' && p.id.type === 'Identifier') { const b = sc.resolve(p.id, p.id.name); if (b) localTainted.add(b); }
          }
          return;
        } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
          if (hit(node.body) || (node.superClass && hit(node.superClass))) {
            if (node.id) { const b = sc.resolve(node.id, node.id.name); if (b) localTainted.add(b); }
            const p = astParents.get(node);
            if (p?.type === 'VariableDeclarator' && p.id.type === 'Identifier') { const b = sc.resolve(p.id, p.id.name); if (b) localTainted.add(b); }
          }
          if (node.superClass) visitNode(node.superClass);
          if (node.body) visitNode(node.body);
          return;
        }
        for (const key of Object.keys(node)) {
          if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
          const child = node[key];
          if (Array.isArray(child)) {
            for (const item of child) if (item && typeof item.type === 'string') visitNode(item);
          } else if (child && typeof child.type === 'string') {
            visitNode(child);
          }
        }
      };
      visitNode(ast);
      if (failClosedErr) break;
      if (stateFingerprint() === before) { converged = true; break; }
    }
    if (!failClosedErr && !converged) {
      failClosedErr = 'taint propagation exceeded fixed-point iteration limit';
    }
  };

  runPropagation(entryAst, scopes, safeNodes, guardedSafeGroups, taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker, entryCtx.reflTracker, entryFnsByBinding, entryAliasParents, parents, true);
  if (failClosedErr) return failClosedErr;

  // 先完成所有 import 模块的污点传播（共享 taintedWindowProps），以便后续整树受污全局键禁令同时覆盖跨模块写入的全局键
  const importRunStates = [];
  for (const impCtx of importCtxs) {
    const { ast: impAst, scopes: impScopes, parents: impParents, globalTracker: impGlobalTracker, reflTracker: impReflTracker } = impCtx;
    if (!impGlobalTracker.converged) return 'global alias propagation exceeded fixed-point iteration limit';
    const impFnsByBinding = buildFnsByBinding(impAst, impScopes, null);
    if (failClosedErr) return failClosedErr;
    const impAliasParents = buildAliasParents(impAst, impScopes, impFnsByBinding, null);
    const impTainted = new Set();
    const impUnres = new Set();
    runPropagation(impAst, impScopes, null, null, impTainted, taintedWindowProps, impUnres, impGlobalTracker, impReflTracker, impFnsByBinding, impAliasParents, impParents, false);
    if (failClosedErr) return failClosedErr;
    importRunStates.push({ impCtx, impFnsByBinding, impTainted, impUnres });
  }

  // 检查 renderFn 与其可达 helper 体内及形参默认值是否存在任何污点命中
  for (const fn of renderReachable) {
    if (isFnNode(fn)) {
      for (const p of fn.params) {
        const pHit = exprHit(p, scopes, safeNodes, taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker, parents);
        if (pHit) return `film timing source '${pHit}' in render() parameter default`;
      }
    }
    const body = fn === entryAst ? entryAst : fn.body;
    const rHit = exprHit(body, scopes, safeNodes, taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker, parents);
    if (rHit) return `film timing source '${rHit}' inside render()`;
  }
  for (const arg of callArgNodes) {
    const aHit = exprHit(arg, scopes, safeNodes, taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker, parents);
    if (aHit) return `film timing source '${aHit}' passed to update()`;
  }
  // 入口 -> 本地 import 模块（含别名/解构/返回值/对象与数组包装不动点派生）调用的参数污点检查
  const localImp = new Set();
  // 与采集器同源：解析后落在作品目录内的导入（含 ../engine/ 这种看着像引擎、其实在作品目录自造的目录）一律进跨模块审计
  for (const st of entryAst.body ?? []) if (st.type === 'ImportDeclaration' && requiredModuleKey(entryKey, st.source?.value) !== null) for (const sp of st.specifiers) { const b = scopes.resolve(sp.local, sp.local.name); if (b) localImp.add(b); }
  const isLocalImp = expr => {
    const c = unwrapChain(expr);
    if (!c) return false;
    if (c.type === 'Identifier') return localImp.has(scopes.resolve(c, c.name));
    if (c.type === 'MemberExpression') return isLocalImp(c.object);
    if (c.type === 'CallExpression' || c.type === 'NewExpression') return isLocalImp(c.callee);
    if (c.type === 'ObjectExpression') return c.properties.some(p => isLocalImp(p.type === 'SpreadElement' ? p.argument : p.value));
    if (c.type === 'ArrayExpression') return c.elements.some(el => el && isLocalImp(el.type === 'SpreadElement' ? el.argument : el));
    if (c.type === 'ConditionalExpression') return isLocalImp(c.consequent) || isLocalImp(c.alternate);
    if (c.type === 'LogicalExpression') return isLocalImp(c.left) || isLocalImp(c.right);
    return c.type === 'SequenceExpression' && c.expressions.length > 0 && isLocalImp(c.expressions.at(-1));
  };
  if (localImp.size) {
    let converged = false;
    for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
      const before = localImp.size;
      const link = (pat, rhs) => { if (isLocalImp(rhs)) for (const id of collectPatternIds(pat)) { const b = scopes.resolve(id, id.name); if (b) localImp.add(b); } };
      walk(entryAst, n => { if (n.type === 'VariableDeclarator' && n.init) link(n.id, n.init); else if (n.type === 'AssignmentExpression') link(n.left, n.right); });
      if (localImp.size === before) { converged = true; break; }
    }
    if (!converged) return 'local import alias propagation exceeded fixed-point iteration limit';
  }
  let impArgErr = null;
  if (localImp.size) walk(entryAst, node => {
    if (impArgErr || skippedSubtrees.has(node)) return false;
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression' && node.type !== 'TaggedTemplateExpression') return;
    if (!isLocalImp(node.type === 'TaggedTemplateExpression' ? node.tag : node.callee)) return;
    for (const a of (node.type === 'TaggedTemplateExpression' ? node.quasi.expressions : node.arguments)) {
      const h = exprHit(a, scopes, safeNodes, taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker, parents);
      if (h) { impArgErr = `film timing source '${h}' passed to imported function`; return false; }
    }
  });
  if (impArgErr) return impArgErr;
  for (const b of localImp) if (taintedBindings.has(b)) return `film timing source written to imported binding '${b.name}'`;

  // 整树非白名单读禁令：入口里任何位置——顶层副作用、控制流条件、辅助函数、回调——读非白名单 film.*、film 本身、
  // 带污局部绑定或受污全局键一律拒证，不再依赖调用图与隐式控制流的污点传播是否完备。例外只有无头不执行的守卫分支
  // 与仅由其引用的本地辅助函数、非编程触发事件回调、已校验的 safe 读、以及显式极小纯汇白名单（PURE_ENGINE_SINKS / window.DUR）
  // 的纯数据通路实参节点；任何未列举引擎导出与返回值承接后的消费一律由整树终检审计并拒证
  const headlessDisabledFns = collectHeadlessDisabledFns(entryAst, scopes, parents, renderFn, skippedSubtrees, nonProgrammaticRenderCallbacks);
  const wholeExtraSkip = new Set([...nonProgrammaticRenderCallbacks, ...headlessDisabledFns]);

  let sinkShapeErr = null;
  walk(entryAst, node => {
    if (sinkShapeErr || skippedSubtrees.has(node) || wholeExtraSkip.has(node)) return false;
    const rule = resolvePureSinkRule(node, scopes, entryPureSinkMap);
    if (!rule) return;
    const err = node.arguments.some(a => a?.type === 'SpreadElement')
      ? `${rule.name}() does not allow spread arguments`
      : pureSinkArg0Violation(node, rule.name, scopes, domState.domElementBindings, domState.domTampered, filmRoots, filmMutated);
    if (err) { sinkShapeErr = err; return false; }
  });
  if (sinkShapeErr) return sinkShapeErr;

  if (protoOrBuiltinTampered) return 'prototype or builtin tampering is not provable';
  if (taintedWindowProps.size) {
    const winErr = findTaintedGlobalViolation(entryCtx, importCtxs, taintedWindowProps, skippedSubtrees, wholeExtraSkip, filmRoots, filmMutated, protoOrBuiltinTampered);
    if (winErr) return winErr;
  }

  const sinkReads = collectSinkReads(entryAst, scopes, parents, entryPureSinkMap, filmRoots, taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker.isGlobalRef, domState.domElementBindings, domState.domTampered, filmMutated);
  const wholeHit = exprHit(entryAst, scopes, new Set([...safeNodes, ...sinkReads]), taintedBindings, taintedWindowProps, unresolvedTainted, entryGlobalTracker, parents, wholeExtraSkip);
  if (wholeHit) return `film timing source '${wholeHit}' read outside the shot-clock proof`;

  for (const { impCtx, impTainted, impUnres } of importRunStates) {
    const { ast: impAst, scopes: impScopes, parents: impParents, globalTracker: impGlobalTracker } = impCtx;
    const iHit = exprHit(impAst, impScopes, null, impTainted, taintedWindowProps, impUnres, impGlobalTracker, impParents);
    if (iHit) return `film timing source '${iHit}' in imported module`;
    const eTaint = importedExportTaint(impAst, impScopes, impTainted);
    if (eTaint) return `film timing source '${eTaint}' exported from an imported module`;
  }
  return null;
}

const REFL_READ_METHODS = new Set([...TIMELINE_REFL_METHODS, 'keys', 'getOwnPropertyNames', 'ownKeys', 'hasOwn', 'fromEntries']);
const REFL_ENUM_METHODS = new Set(['keys', 'values', 'entries', 'getOwnPropertyNames', 'getOwnPropertyDescriptors', 'fromEntries', 'ownKeys']);
const REFL_RO_CONTAINER_METHODS = new Set(['keys', 'values', 'entries', 'getOwnPropertyNames', 'getOwnPropertyDescriptors', 'ownKeys']);

// 单源保守 Fail-Closed 正向白名单（winTainted 非空时横跨入口与全部本地导入模块执行）：
// - 不变量 A：全局对象与 document 零值逃逸（仅放行顶层静态属性写、白名单只读属性/安全调用与 typeof；禁值逃逸 / 取窗 getter / 非实例 this / 原型篡改）
// - 不变量 B：受污全局键全树读禁令 + 动态读/展开/反射枚举/for..in 单源正向白名单
function findTaintedGlobalViolation(entryCtx, importCtxs, winTainted, skippedSubtrees, wholeExtraSkip, filmRoots, filmMutated, protoTampered = hasProtoOrBuiltinTampering(entryCtx, importCtxs)) {
  if (protoTampered) return 'prototype or builtin tampering not allowed while global keys are tainted';
  const { entryKey = 'entry.js', importCtxByKey = new Map() } = entryCtx;
  const isPureObjForGlobalAssign = obj => obj?.type === 'ObjectExpression' && obj.properties.every(p => p.type === 'Property' && !p.computed && p.kind === 'init' && !p.method && !GLOBAL_TAINT_FORBIDDEN_WRITE_KEYS.has(staticKey(p.key, false) ?? '__proto__'));
  const isInstanceThis = (node, parents) => { for (let p = parents.get(node); p; p = parents.get(p)) if (isFnNode(p) && p.type !== 'ArrowFunctionExpression') { const m = parents.get(p); return m?.type === 'MethodDefinition' && !m.static; } return false; };
  // 导入模块预检：仅放行未向外暴露 DOM 且导出函数不写形参的本地导入作为安全容器来源
  const impMeta = new Map();
  for (const impCtx of importCtxs) {
    const { ast: iAst, scopes: iSc, parents: iPar, reflTracker: iRefl } = impCtx, canvasIds = new Set(), expParams = new Set(), threeNs = new Set(), fnDecls = new Map(), expFns = [], mutatedIds = new Set();
    let domUnsafe = false, expParamMut = false;
    for (const st of iAst.body ?? []) { if (st.type === 'ImportDeclaration' && st.source?.value === 'three') for (const sp of st.specifiers) if (sp.type !== 'ImportSpecifier') threeNs.add(iSc.resolve(sp.local, sp.local.name)); if (st.type === 'FunctionDeclaration' && st.id) { const b = iSc.resolve(st.id, st.id.name); if (b) fnDecls.set(b, st); } if ((st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration') && st.declaration?.type === 'FunctionDeclaration') { const fn = st.declaration, b = fn.id && iSc.resolve(fn.id, fn.id.name); if (b) fnDecls.set(b, fn); if (st.type === 'ExportNamedDeclaration' && fn.id) expFns.push([fn.id.name, fn]); for (const p of fn.params) for (const id of collectPatternIds(p)) { const pb = iSc.resolve(id, id.name); if (pb) expParams.add(pb); } } }
    const markExpMut = tgt => { const r = tgt ? rootIdentifier(tgt) : null; if (r && expParams.has(iSc.resolve(r, r.name))) expParamMut = true; };
    walk(iAst, (n, p) => {
      const ep = p ?? iPar.get(n);
      if (n.type === 'Identifier' && n.name === 'document' && !isNonReadIdent(n, ep) && iSc.resolve(n, 'document') === null) {
        const call = ep?.type === 'MemberExpression' && ep.object === n && !ep.computed && staticKey(ep.property, false) === 'createElement' ? iPar.get(ep) : null;
        const decl = call?.type === 'CallExpression' && call.callee === ep && staticKey(call.arguments[0], true)?.toLowerCase() === 'canvas' ? iPar.get(call) : null;
        if (decl?.type === 'VariableDeclarator' && decl.id.type === 'Identifier' && iPar.get(decl)?.kind === 'const' && iPar.get(iPar.get(decl))?.type !== 'ExportNamedDeclaration') { const cb = iSc.resolve(decl.id, decl.id.name); if (cb) canvasIds.add(cb); } else domUnsafe = true;
      }
      eachStmtWriteLeaf(n, t => { if (t.type === 'Identifier') { const b = iSc.resolve(t, t.name); if (b) mutatedIds.add(b); } else if (t.type === 'MemberExpression') markExpMut(t.object); });
      if (n.type === 'CallExpression') {
        const cal = unwrapChain(n.callee), info = iRefl.callInfo(n);
        if (info && REFLECTIVE_MUTATORS.has(info.method)) markExpMut(info.args[0]);
        if (cal?.type === 'MemberExpression' && MUTATOR_METHODS.has(staticKey(cal.property, cal.computed))) markExpMut(cal.object);
      }
    });
    const canvasCtxIds = new Set(), canvasTexIds = new Set(), texMatIds = new Set(), texMeshIds = new Set(), texReturnExports = new Set(), texReturnFns = new Set(), texSinkExports = new Set(), isThreeNew = ne => ne?.type === 'NewExpression' && ne.callee?.type === 'MemberExpression' && !ne.callee.computed && ne.callee.object?.type === 'Identifier' && threeNs.has(iSc.resolve(ne.callee.object, ne.callee.object.name));
    const threeNewOf = n => { let cur = n, p = iPar.get(cur); while ((p?.type === 'Property' && p.value === cur && iPar.get(p)?.type === 'ObjectExpression') || (p?.type === 'ConditionalExpression' && (p.consequent === cur || p.alternate === cur))) { cur = p.type === 'Property' ? iPar.get(p) : p; p = iPar.get(cur); } return p?.type === 'NewExpression' && p.arguments.includes(cur) && isThreeNew(p) ? p : null; }, constBindOf = node => { const cp = iPar.get(node); return cp?.type === 'VariableDeclarator' && cp.init === node && cp.id.type === 'Identifier' && iPar.get(cp)?.kind === 'const' && iPar.get(iPar.get(cp))?.type !== 'ExportNamedDeclaration' ? iSc.resolve(cp.id, cp.id.name) : null; };
    const retNodeOf = n => { for (let c = n, p = iPar.get(c); p; c = p, p = iPar.get(c)) { if ((p.type === 'ReturnStatement' && p.argument === c) || (p.type === 'ArrowFunctionExpression' && p.body === c)) return p; if (!(p.type === 'ObjectExpression' || p.type === 'ArrayExpression' || (p.type === 'Property' && p.value === c) || p.type === 'ConditionalExpression' || p.type === 'LogicalExpression' || p.type === 'SequenceExpression' || p.type === 'ChainExpression' || ((p.type === 'MemberExpression' || p.type === 'OptionalMemberExpression') && p.object === c))) break; } return null; }, markTexExport = ret => { for (let cur = isFnNode(ret) ? ret : iPar.get(ret); cur; cur = iPar.get(cur)) if (isFnNode(cur)) { const fp = iPar.get(cur), id = fp?.type === 'ExportNamedDeclaration' ? cur.id : (fp?.type === 'VariableDeclarator' && fp.init === cur && fp.id?.type === 'Identifier' && iPar.get(iPar.get(fp))?.type === 'ExportNamedDeclaration' ? fp.id : null), name = id?.name ?? (fp?.type === 'ExportDefaultDeclaration' ? 'default' : null); if (!name) return false; texReturnExports.add(name); if (id) { const b = iSc.resolve(id, id.name); if (b) texReturnFns.add(b); } return true; } return false; };
    const checkMesh = (ne, allowMark, meshes) => { const rn = retNodeOf(ne); if (rn) return allowMark ? markTexExport(rn) : false; const fb = constBindOf(ne); if (fb) meshes.add(fb); return true; }, checkThreeNew = (n, allowMark, mats, meshes) => { const ne = threeNewOf(n); if (!ne) return false; const rn = retNodeOf(ne); if (rn) return allowMark ? markTexExport(rn) : false; const mb = constBindOf(ne); if (mb) { mats.add(mb); return true; } const ne2 = threeNewOf(ne); return Boolean(ne2) && checkMesh(ne2, allowMark, meshes); }, recordDerived = (callNode, isTex) => { const cp = iPar.get(callNode); if (cp?.type === 'ExpressionStatement' || (isTex && checkThreeNew(callNode, true, texMatIds, texMeshIds))) return true; const db = constBindOf(callNode); if (db) { (isTex ? canvasTexIds : canvasCtxIds).add(db); return true; } return false; };
    const checkMatsMeshes = (roots, mats, meshes, allowMark) => { let ok = true; if (mats.size) for (const rt of roots) walk(rt, (n, p) => { const ep = p ?? iPar.get(n), b = n.type === 'Identifier' && !isNonReadIdent(n, ep) ? iSc.resolve(n, n.name) : null; if (!ok || !b || !mats.has(b)) return; const rn = retNodeOf(n); if (rn) { if (!(allowMark && markTexExport(rn))) ok = false; return; } const ne2 = threeNewOf(n); if (ne2) { if (!checkMesh(ne2, allowMark, meshes)) ok = false; return; } let c = n, q = ep; while (q?.type === 'MemberExpression' && q.object === c && !q.computed) { c = q; q = iPar.get(c); } if (!(c !== n && ((q?.type === 'AssignmentExpression' && q.left === c) || (q?.type === 'CallExpression' && q.callee === c && iPar.get(q)?.type === 'ExpressionStatement')))) ok = false; }); if (ok && meshes.size) for (const rt of roots) walk(rt, (n, p) => { const ep = p ?? iPar.get(n), b = n.type === 'Identifier' && !isNonReadIdent(n, ep) ? iSc.resolve(n, n.name) : null; if (ok && b && meshes.has(b)) { const rn = retNodeOf(n); if (rn && !(allowMark && markTexExport(rn))) ok = false; } }); return ok; };
    const isSafeCanvasUse = (n, ep) => (ep?.type === 'MemberExpression' && ep.object === n && !ep.computed && (staticKey(ep.property, false) === 'width' || staticKey(ep.property, false) === 'height' || (staticKey(ep.property, false) === 'getContext' && iPar.get(ep)?.type === 'CallExpression' && iPar.get(ep).callee === ep && recordDerived(iPar.get(ep), false)))) || Boolean(ep?.type === 'NewExpression' && ep.arguments[0] === n && ep.arguments.every(a => a?.type !== 'SpreadElement') && isThreeNew(ep) && staticKey(ep.callee.property, false) === 'CanvasTexture' && recordDerived(ep, true));
    const isSafeDerivedUse = (n, ep, isTex) => { if (isTex && (checkThreeNew(n, true, texMatIds, texMeshIds) || (((ep?.type === 'ReturnStatement' && ep.argument === n) || (ep?.type === 'ArrowFunctionExpression' && ep.body === n)) && markTexExport(ep)))) return true; if (ep?.type !== 'MemberExpression' || ep.object !== n || ep.computed) return false; const k = staticKey(ep.property, false), p2 = iPar.get(ep); if (!k || k === 'canvas' || k === 'image' || k === 'source' || k === 'constructor' || k === '__proto__') return false; return (p2?.type === 'AssignmentExpression' && p2.left === ep) || (p2?.type === 'CallExpression' && p2.callee === ep && (!isTex || iPar.get(p2)?.type === 'ExpressionStatement')) || Boolean(p2?.type === 'MemberExpression' && p2.object === ep && !p2.computed && iPar.get(p2)?.type === 'CallExpression' && iPar.get(p2).callee === p2 && (!isTex || iPar.get(iPar.get(p2))?.type === 'ExpressionStatement')); };
    if (!domUnsafe && canvasIds.size) {
      walk(iAst, (n, p) => { const ep = p ?? iPar.get(n); if (domUnsafe) return false; if ((n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression') && (staticKey(n.property, n.computed) === 'canvas' || staticKey(n.property, n.computed) === 'image')) { domUnsafe = true; return false; } if (n.type === 'Identifier' && !isNonReadIdent(n, ep) && canvasIds.has(iSc.resolve(n, n.name)) && !isSafeCanvasUse(n, ep)) domUnsafe = true; });
      if (!domUnsafe && (canvasCtxIds.size || canvasTexIds.size)) walk(iAst, (n, p) => { const ep = p ?? iPar.get(n), b = n.type === 'Identifier' && !isNonReadIdent(n, ep) ? iSc.resolve(n, n.name) : null; if (!domUnsafe && b && ((canvasCtxIds.has(b) && !isSafeDerivedUse(n, ep, false)) || (canvasTexIds.has(b) && !isSafeDerivedUse(n, ep, true)))) domUnsafe = true; });
      if (!domUnsafe && !checkMatsMeshes([iAst], texMatIds, texMeshIds, true)) domUnsafe = true; else if (!domUnsafe && texReturnFns.size) walk(iAst, (n, p) => { const ep = p ?? iPar.get(n); if (!domUnsafe && n.type === 'Identifier' && !isNonReadIdent(n, ep) && texReturnFns.has(iSc.resolve(n, n.name))) domUnsafe = true; });
    }
    if (!domUnsafe) for (const [expName, fn] of expFns) if (!texReturnExports.has(expName) && fn.params.length && fn.params.every(p => p.type === 'Identifier')) { const tracked = new Set(fn.params.map(p => iSc.resolve(p, p.name)).filter(Boolean)), mats = new Set(), meshes = new Set(), q = [fn], seen = new Set([fn]); let ok = true; while (ok && q.length) walk(q.pop().body, (n, p) => { if (!ok) return false; const ep = p ?? iPar.get(n); if (n.type !== 'Identifier' || isNonReadIdent(n, ep)) return; if (n.name === 'arguments' && iSc.resolve(n, 'arguments') === null) { ok = false; return false; } const b = iSc.resolve(n, n.name); if (!tracked.has(b)) return; if (checkThreeNew(n, false, mats, meshes)) return; if (ep?.type === 'CallExpression' && ep.callee?.type === 'Identifier' && ep.arguments.every(a => a?.type !== 'SpreadElement')) { const fb = iSc.resolve(ep.callee, ep.callee.name), tf = fb && !mutatedIds.has(fb) ? fnDecls.get(fb) : null; if (tf) { let allOk = false; for (let i = 0; i < ep.arguments.length; i++) if (ep.arguments[i] === n) { const pb = tf.params[i]?.type === 'Identifier' ? iSc.resolve(tf.params[i], tf.params[i].name) : null; if (!pb) { allOk = false; break; } allOk = true; if (!tracked.has(pb)) { tracked.add(pb); if (seen.has(tf)) q.push(tf); } if (!seen.has(tf)) { seen.add(tf); q.push(tf); } } if (allOk) return; } } ok = false; return false; }); if (ok && checkMatsMeshes([...seen].map(f => f.body), mats, meshes, false)) texSinkExports.add(expName); }
    impMeta.set(impCtx, { domFree: !domUnsafe, roParams: !domUnsafe && !expParamMut, threeNs, texReturnExports, texSinkExports });
  }

  for (const ctx of [entryCtx, ...importCtxs]) {
    const { ast, scopes: sc, parents, reflTracker } = ctx, isEntry = ctx === entryCtx;
    if (!ctx.globalTracker.converged || !reflTracker.converged) return 'alias propagation failed to converge while global keys are tainted';
    const constInits = new Map(), mutated = new Set(), writtenProps = new Map(), wxAssetsBindings = new Set();
    const engineImports = new Set(), engineNamespaces = new Set(), localImports = new Set(), texReturnImports = new Set(), roLocalImports = new Set(), texSinkImports = new Set(), localFns = new Map(), pureFnSeen = new Set(), threeNs = impMeta.get(ctx)?.threeNs ?? new Set();
    const pendingPushes = [], pendingPropWrites = [], pendingCallArgs = [];
    let wxAssetsMutated = false;
    const markWrittenProp = (b, k) => { let s = writtenProps.get(b); if (!s) { s = new Set(); writtenProps.set(b, s); } s.add(k); };
    const touchesWxAssets = expr => { for (let c = unwrapChain(expr); c?.type === 'MemberExpression' || c?.type === 'OptionalMemberExpression'; c = unwrapChain(c.object)) if (!c.computed && staticKey(c.property, false) === '__WX_ASSETS' && isUnshadowedGlobal(unwrapChain(c.object), sc)) return true; return false; };
    for (const st of ast.body ?? []) {
      if (st.type !== 'ImportDeclaration') continue;
      const spec = st.source?.value, req = requiredModuleKey(isEntry ? entryKey : (ctx.moduleKey ?? ''), spec);
      const isEngine = req === null && classifyImportSpec(spec) === 'engine', impCtx = req !== null ? importCtxByKey.get(req) ?? null : null, meta = impCtx ? impMeta.get(impCtx) : null;
      for (const sp of st.specifiers) {
        const b = sc.resolve(sp.local, sp.local.name);
        if (b && isEngine) (sp.type === 'ImportNamespaceSpecifier' ? engineNamespaces : engineImports).add(b);
        else if (b && impCtx && sp.type === 'ImportSpecifier' && meta?.domFree) { const exp = staticKey(sp.imported, false), isTex = meta.texReturnExports?.has(exp); (isTex ? texReturnImports : localImports).add(b); if (!isTex && meta.roParams) roLocalImports.add(b); if (!isTex && meta.texSinkExports?.has(exp)) texSinkImports.add(b); }
      }
    }
    const skipEntry = n => isEntry && (skippedSubtrees.has(n) || wholeExtraSkip.has(n));
    walk(ast, node => {
      if (skipEntry(node)) return false;
      if (node.type === 'FunctionDeclaration' && node.id) { const b = sc.resolve(node.id, node.id.name); if (b) localFns.set(b, node); }
      else if (node.type === 'VariableDeclaration' && node.kind === 'const') for (const d of node.declarations) if (d.id.type === 'Identifier' && d.init) { const b = sc.resolve(d.id, d.id.name); if (b) { constInits.set(b, d.init); if (touchesWxAssets(d.init)) wxAssetsBindings.add(b); } }
    });
    const isSafeRoCallee = node => { const cal = node.type === 'CallExpression' ? unwrapChain(node.callee) : null, b = cal?.type === 'Identifier' ? sc.resolve(cal, cal.name) : (cal?.type === 'MemberExpression' && !cal.computed && cal.object?.type === 'Identifier' ? sc.resolve(cal.object, cal.object.name) : null); return Boolean(b && (cal.type === 'Identifier' ? (engineImports.has(b) || roLocalImports.has(b)) : engineNamespaces.has(b))); };
    walk(ast, node => {
      if (skipEntry(node)) return false;
      eachStmtWriteLeaf(node, t => {
        if (t.type === 'Identifier') { const b = sc.resolve(t, t.name); if (b) mutated.add(b); }
        else if (t.type === 'MemberExpression') {
          if (touchesWxAssets(t.object)) wxAssetsMutated = true;
          const r = rootIdentifier(t.object), b = r ? sc.resolve(r, r.name) : null, k = staticKey(t.property, t.computed);
          if (!b) return;
          if (t.computed || !k || node.type !== 'AssignmentExpression' || node.operator !== '=' || constInits.get(b)?.type === 'ObjectExpression' || constInits.get(b)?.type === 'ArrayExpression') mutated.add(b);
          else { markWrittenProp(b, k); pendingPropWrites.push({ b, rhs: node.right }); }
        }
      });
      if (node.type === 'VariableDeclarator' && node.init && unwrapChain(node.init)?.type === 'Identifier') { const c = unwrapChain(node.init), b = sc.resolve(c, c.name); if (b && !engineImports.has(b) && !localImports.has(b) && !texReturnImports.has(b)) mutated.add(b); }
      if (node.type !== 'CallExpression' && node.type !== 'NewExpression' && node.type !== 'TaggedTemplateExpression') return;
      const info = node.type === 'CallExpression' ? reflTracker.callInfo(node) : null, args = node.type === 'TaggedTemplateExpression' ? node.quasi.expressions : node.arguments;
      if (!(info && REFL_RO_CONTAINER_METHODS.has(info.method) && !info.dynamicArgs) && !(isEntry && isPurePageTimingCall(node, sc))) {
        const deferArgMut = isSafeRoCallee(node);
        for (const a of args) {
          const v = unwrapChain(a?.type === 'SpreadElement' ? a.argument : a);
          if (v?.type === 'Identifier') { const b = sc.resolve(v, v.name); if (b && !engineImports.has(b) && !localImports.has(b) && !texReturnImports.has(b)) { if (deferArgMut && a?.type !== 'SpreadElement') pendingCallArgs.push({ b, args }); else mutated.add(b); } }
          else if (v?.type === 'MemberExpression') { const r = rootIdentifier(v.object), b = r ? sc.resolve(r, r.name) : null, k = staticKey(v.property, v.computed); if (b && !engineImports.has(b) && !localImports.has(b) && !texReturnImports.has(b)) { if (k) markWrittenProp(b, k); else mutated.add(b); } }
        }
      }
      if (node.type !== 'CallExpression') return;
      if (info && REFLECTIVE_MUTATORS.has(info.method)) { if (touchesWxAssets(info.args[0])) wxAssetsMutated = true; const r = rootIdentifier(info.args[0]), b = r ? sc.resolve(r, r.name) : null; if (b) mutated.add(b); }
      const cal = unwrapChain(node.callee), m = cal?.type === 'MemberExpression' ? staticKey(cal.property, cal.computed) : null;
      if (m && MUTATOR_METHODS.has(m)) {
        if (touchesWxAssets(cal.object)) wxAssetsMutated = true;
        const r = rootIdentifier(cal.object), b = r ? sc.resolve(r, r.name) : null;
        if (b) { if (m === 'push' && constInits.get(b)?.type === 'ArrayExpression' && args.every(a => a && a.type !== 'SpreadElement')) pendingPushes.push({ b, args }); else mutated.add(b); }
      }
    });

    const isPurePrimitive = c => (c.type === 'Literal' && !c.regex) || c.type === 'TemplateLiteral' || (c.type === 'Identifier' && c.name === 'undefined' && sc.resolve(c, 'undefined') === null)
      || (c.type === 'UnaryExpression' && PRIMITIVE_UNARY_OPS.has(c.operator)) || (c.type === 'BinaryExpression' && PRIMITIVE_BINARY_OPS.has(c.operator));
    const isJsonFilmInit = (expr, seen) => { const c = unwrapChain(expr); return Boolean(c && (c.type === 'AwaitExpression' ? isJsonFilmInit(c.argument, seen) : (c.type === 'LogicalExpression' && (c.operator === '??' || c.operator === '||') ? (isJsonFilmInit(c.left, seen) || isSafeNode(c.left, seen, false)) && isJsonFilmInit(c.right, seen) : c.type === 'CallExpression' && c.callee?.type === 'MemberExpression' && !c.callee.computed && staticKey(c.callee.property, false) === 'json'))); };
    const isPureLocalFn = (b, seen = new Set()) => {
      const fn = !isEntry && b && !mutated.has(b) && !pureFnSeen.has(b) ? (localFns.get(b) ?? (isFnNode(constInits.get(b)) ? constInits.get(b) : null)) : null;
      if (!fn || fn.async || fn.generator) return false;
      pureFnSeen.add(b);
      let ok = true, hasRet = fn.type === 'ArrowFunctionExpression' && fn.body?.type !== 'BlockStatement';
      if (hasRet) ok = isSafeNode(fn.body, seen, false); else if (fn.body?.type === 'BlockStatement') walk(fn.body, (n, p) => {
        if (!ok || (n !== fn && isFnNode(n))) return false;
        const ep = p ?? parents.get(n);
        if (n.type === 'ThisExpression' || n.type === 'SpreadElement' || n.type === 'ForInStatement' || ((n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression') && n.computed && staticKey(n.property, true) === null) || (n.type === 'Identifier' && !isNonReadIdent(n, ep) && sc.resolve(n, n.name) === null && (GLOBAL_REF_OBJECTS.has(n.name) || LOCATION_OBJECTS.has(n.name) || HISTORY_OBJECTS.has(n.name) || DOCUMENT_GLOBAL.has(n.name) || n.name === 'arguments')) || (n.type === 'CallExpression' && !isSafeNode(n, seen, false)) || (n.type === 'ReturnStatement' && !(hasRet = Boolean(n.argument && isSafeNode(n.argument, seen, false))))) { ok = false; return false; }
      });
      return (pureFnSeen.delete(b), ok && hasRet);
    };
    const isSafeNode = (expr, seen = new Set(), allowPrim = false, allowTex = false) => {
      const c = unwrapChain(expr);
      if (!c) return false;
      if (allowPrim && (isPureStaticValue(c) || isPurePrimitive(c))) return true;
      if (c.type === 'AwaitExpression') return isSafeNode(c.argument, seen, allowPrim, allowTex);
      if (c.type === 'ConditionalExpression') return isSafeNode(c.consequent, seen, allowPrim, allowTex) && isSafeNode(c.alternate, seen, allowPrim, allowTex);
      if (c.type === 'LogicalExpression') return isSafeNode(c.left, seen, allowPrim, allowTex) && isSafeNode(c.right, seen, allowPrim, allowTex);
      if (c.type === 'SequenceExpression') return c.expressions.length > 0 && isSafeNode(c.expressions.at(-1), seen, allowPrim, allowTex);
      if (c.type === 'ArrayExpression') return c.elements.every(el => !el || (el.type !== 'SpreadElement' && isSafeNode(el, seen, true)));
      if (c.type === 'ObjectExpression') return c.properties.every(p => p.type === 'SpreadElement' ? isSafeNode(p.argument, seen, false) : (p.type === 'Property' && !p.computed && p.kind === 'init' && !p.method && staticKey(p.key, false) !== '__proto__' && !winTainted.has(staticKey(p.key, false)) && isSafeNode(p.value, seen, true)));
      if (c.type === 'NewExpression') { const cal = unwrapChain(c.callee), isThree = Boolean(cal?.type === 'MemberExpression' && !cal.computed && cal.object?.type === 'Identifier' && threeNs.has(sc.resolve(cal.object, cal.object.name))); return (isThree || (cal?.type === 'Identifier' && sc.resolve(cal, cal.name) === null && FRESH_CONTAINERS.has(cal.name))) && c.arguments.every(a => a && a.type !== 'SpreadElement' && isSafeNode(a, seen, true, isThree)); }
      if (c.type === 'Identifier') {
        if (GLOBAL_REF_OBJECTS.has(c.name) || LOCATION_OBJECTS.has(c.name) || HISTORY_OBJECTS.has(c.name) || DOCUMENT_GLOBAL.has(c.name)) return false;
        const b = sc.resolve(c, c.name);
        if (!b || seen.has(b) || mutated.has(b)) return false;
        if (engineImports.has(b) || localImports.has(b) || (allowTex && texReturnImports.has(b))) return true;
        if (b.kind !== 'const' || !constInits.has(b)) return false;
        seen.add(b); const ok = isSafeNode(constInits.get(b), seen, allowPrim, allowTex); seen.delete(b); return ok;
      }
      if (c.type === 'MemberExpression' || c.type === 'OptionalMemberExpression') {
        const obj = unwrapChain(c.object), k = staticKey(c.property, c.computed);
        if (!wxAssetsMutated && !c.computed && isUnshadowedGlobal(obj, sc) && k === '__WX_ASSETS') return true;
        if (isEntry && !filmMutated && !c.computed && obj?.type === 'Identifier' && filmRoots.has(obj.name) && (k === 'shots' || k === 'events' || SAFE_FILM_PROPS.has(k))) { const fb = sc.resolve(obj, obj.name); if (fb && !mutated.has(fb) && isJsonFilmInit(constInits.get(fb), seen)) return true; }
        if (!k || GLOBAL_REF_OBJECTS.has(k) || WINDOW_PATH_GETTERS.has(k) || k === 'ownerDocument' || k === 'image' || k === 'canvas' || k === 'source' || k === '__proto__' || k === 'constructor' || k === 'prototype' || winTainted.has(k)) return false;
        const rb = rootIdentifier(obj) ? sc.resolve(rootIdentifier(obj), rootIdentifier(obj).name) : null, ob = obj?.type === 'Identifier' ? sc.resolve(obj, obj.name) : null;
        return !(rb && writtenProps.get(rb)?.has(k)) && Boolean((ob && engineNamespaces.has(ob)) || isSafeNode(obj, seen, false));
      }
      if (c.type === 'CallExpression') {
        const cal = unwrapChain(c.callee), b = cal?.type === 'Identifier' ? sc.resolve(cal, cal.name) : (cal?.type === 'MemberExpression' && !cal.computed && cal.object?.type === 'Identifier' ? sc.resolve(cal.object, cal.object.name) : null);
        return Boolean(b && (cal.type === 'Identifier' ? (engineImports.has(b) || localImports.has(b) || (allowTex && texReturnImports.has(b)) || isPureLocalFn(b, seen)) : engineNamespaces.has(b))) && c.arguments.every(a => a && a.type !== 'SpreadElement' && isSafeNode(a, seen, true, cal.type === 'Identifier' && texSinkImports.has(b)));
      }
      return false;
    };
    const isSafeContainer = (expr, seen = new Set()) => isSafeNode(expr, seen, false);
    let pruneConverged = false;
    for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
      const before = mutated.size, beforeWx = wxAssetsMutated;
      for (const { b, args } of pendingPushes) if (!mutated.has(b) && !args.every(a => isSafeNode(a, new Set(), true))) mutated.add(b);
      for (const { b, rhs } of pendingPropWrites) if (!mutated.has(b) && !isSafeNode(rhs, new Set(), true) && !((unwrapChain(rhs)?.type === 'MemberExpression' || unwrapChain(rhs)?.type === 'OptionalMemberExpression') && isSafeContainer(unwrapChain(rhs).object))) mutated.add(b);
      for (const { b, args } of pendingCallArgs) if (!mutated.has(b) && !args.every(a => a && a.type !== 'SpreadElement' && isSafeNode(a, new Set(), true, true))) mutated.add(b);
      for (const wb of wxAssetsBindings) if (mutated.has(wb)) wxAssetsMutated = true;
      if (mutated.size === before && wxAssetsMutated === beforeWx) { pruneConverged = true; break; }
    }
    if (!pruneConverged) return 'safe-container mutation pruning failed to converge while global keys are tainted';

    const isAllowedRootPos = (node, p, isDoc) => {
      const owner = p?.type === 'ChainExpression' ? parents.get(p) : p;
      if (owner?.type === 'UnaryExpression' && owner.operator === 'typeof' && owner.argument === node) return true;
      if ((owner?.type === 'MemberExpression' || owner?.type === 'OptionalMemberExpression') && owner.object === node && !owner.computed) {
        const k = staticKey(owner.property, false), rawOp = parents.get(owner), op = rawOp?.type === 'ChainExpression' ? parents.get(rawOp) : rawOp;
        const asCallee = op && ((op.type === 'CallExpression' && directCallee(op, owner)) || (op.type === 'NewExpression' && op.callee === owner) || (op.type === 'TaggedTemplateExpression' && op.tag === owner));
        if (asCallee) {
          if (op.type !== 'CallExpression' || !k) return false;
          if (isDoc) return DOCUMENT_SAFE_CALL_KEYS.has(k) && (k !== 'createElement' || Boolean(staticKey(op.arguments[0], true) && !UNSAFE_DOM_TAGS.has(staticKey(op.arguments[0], true).toLowerCase())));
          return GLOBAL_TAINT_SAFE_CALL_KEYS.has(k) && (!GLOBAL_BARE_CALL_KEYS.has(k) || k === 'requestAnimationFrame' || parents.get(op)?.type === 'ExpressionStatement');
        }
        if (!isDoc && op?.type === 'AssignmentExpression' && op.operator === '=' && op.left === owner) return owner.type === 'MemberExpression' && !owner.optional && Boolean(k && !GLOBAL_TAINT_FORBIDDEN_WRITE_KEYS.has(k));
        if ((op?.type === 'AssignmentExpression' && op.left === owner) || op?.type === 'UpdateExpression' || (op?.type === 'UnaryExpression' && op.operator === 'delete') || isPatternTarget(owner, rawOp, parents)) return false;
        return isDoc ? Boolean(k && DOCUMENT_SAFE_READ_KEYS.has(k)) : Boolean(k && GLOBAL_TAINT_SAFE_READ_KEYS.has(k) && !winTainted.has(k));
      }
      if (!isDoc && owner?.type === 'CallExpression' && owner.arguments[0] && unwrapChain(owner.arguments[0]) === node && parents.get(owner)?.type === 'ExpressionStatement') {
        const info = reflTracker.callInfo(owner);
        if (!info || info.dynamicArgs || info.args !== owner.arguments) return false;
        if (info.method === 'assign') return info.args.slice(1).every(isPureObjForGlobalAssign);
        if (info.method === 'defineProperty' || info.method === 'defineProperties' || info.method === 'set') {
          let ok = true; eachReflWriteEntry(info, k => { if (!k || GLOBAL_TAINT_FORBIDDEN_WRITE_KEYS.has(k)) ok = false; }); return ok;
        }
      }
      return false;
    };

    const patternRhs = pat => { const p = parents.get(pat); return p?.type === 'VariableDeclarator' && p.id === pat ? p.init : ((p?.type === 'AssignmentExpression' || p?.type === 'AssignmentPattern') && p.left === pat ? p.right : null); };
    let err = null;
    walk(ast, (node, parent) => {
      if (err || skipEntry(node)) return false;
      const effParent = parent ?? parents.get(node);
      if (node.type === 'ThisExpression' && !isInstanceThis(node, parents)) { err = "non-instance 'this' not allowed while global keys are tainted"; return false; }
      if (node.type === 'Identifier' && !isNonReadIdent(node, effParent) && sc.resolve(node, node.name) === null) {
        if (GLOBAL_REF_OBJECTS.has(node.name) && !isAllowedRootPos(node, effParent, false)) { err = `global object '${node.name}' cannot escape as a value while global keys are tainted`; return false; }
        if (node.name === 'document' && !isAllowedRootPos(node, effParent, true)) { err = 'document cannot escape as a value while global keys are tainted'; return false; }
      }
      if (node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') {
        const k = staticKey(node.key, node.computed);
        if (k && (WINDOW_PATH_GETTERS.has(k) || k === 'ownerDocument')) { err = `window getter '${k}' not allowed while global keys are tainted`; return false; }
      }
      if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
        const k = staticKey(node.property, node.computed);
        if (k && (WINDOW_PATH_GETTERS.has(k) || k === 'ownerDocument')) { err = `window getter '${k}' not allowed while global keys are tainted`; return false; }
        if (k !== null && winTainted.has(k)) {
          const isGlobalWrite = effParent?.type === 'AssignmentExpression' && effParent.operator === '=' && effParent.left === node && !node.computed && isUnshadowedGlobal(unwrapChain(node.object), sc, GLOBAL_REF_OBJECTS);
          if (!isGlobalWrite) { err = `film timing source 'window.${k}' read outside the shot-clock proof`; return false; }
        }
        if (node.computed && k === null) {
          const isPureWrite = (effParent?.type === 'AssignmentExpression' && effParent.operator === '=' && effParent.left === node) || ((effParent?.type === 'ForInStatement' || effParent?.type === 'ForOfStatement') && effParent.left === node);
          if (!isPureWrite && !isSafeContainer(node.object)) { err = 'dynamic computed member read while global keys are tainted'; return false; }
        }
        if (node.type === 'MemberExpression' && reflTracker.nsOf(node.object) && REFL_READ_METHODS.has(k) && !isTrackedReflAccess(node, parents)) { err = `reflective method '${k}' carried outside tracked alias while global keys are tainted`; return false; }
      }
      if (node.type === 'ObjectPattern') {
        const rhs = patternRhs(node);
        for (const prop of node.properties) {
          if (prop.type === 'RestElement') { if (!rhs || !isSafeContainer(rhs)) { err = 'object rest destructuring while global keys are tainted'; return false; } continue; }
          const pk = staticKey(prop.key, prop.computed);
          if (pk !== null && winTainted.has(pk)) { err = `film timing source 'window.${pk}' destructured outside the shot-clock proof`; return false; }
          if (prop.computed && pk === null && (!rhs || !isSafeContainer(rhs))) { err = 'dynamic destructuring key while global keys are tainted'; return false; }
        }
      }
      if (node.type === 'SpreadElement' && effParent?.type === 'ObjectExpression' && !isSafeContainer(node.argument)) { err = 'object spread on unproven container while global keys are tainted'; return false; }
      if (node.type === 'ForInStatement' && !isSafeContainer(node.right)) { err = 'for..in enumeration on unproven container while global keys are tainted'; return false; }
      if (node.type === 'BinaryExpression' && node.operator === 'in') {
        const k = staticKey(node.left, true);
        if (k !== null && (winTainted.has(k) || WINDOW_PATH_GETTERS.has(k))) { err = `film timing source 'window.${k}' checked via 'in' outside the shot-clock proof`; return false; }
        if (k === null && !isSafeContainer(node.right)) { err = "dynamic 'in' check while global keys are tainted"; return false; }
      }
      if (node.type === 'CallExpression') {
        const info = reflTracker.callInfo(node), cal = unwrapChain(node.callee);
        const checkKeyed = (target, keyArg, label) => {
          const k = staticKey(keyArg, true);
          if (k !== null && (winTainted.has(k) || WINDOW_PATH_GETTERS.has(k))) err = `film timing source 'window.${k}' read via ${label}`;
          else if (k === null && !isSafeContainer(target)) err = `dynamic ${label} while global keys are tainted`;
        };
        if (info?.method === 'setPrototypeOf') { err = `${info.ns}.setPrototypeOf() not allowed while global keys are tainted`; return false; }
        if (info && ((info.ns === 'Reflect' && info.method === 'get') || info.method === 'getOwnPropertyDescriptor' || (info.ns === 'Object' && info.method === 'hasOwn'))) {
          if (info.dynamicArgs) { err = `dynamic ${info.ns}.${info.method}() while global keys are tainted`; return false; }
          checkKeyed(info.args[0], info.args[1], `${info.ns}.${info.method}()`);
        } else if (info && REFL_ENUM_METHODS.has(info.method) && ((info.ns === 'Object' && info.method !== 'ownKeys') || (info.ns === 'Reflect' && info.method === 'ownKeys'))) {
          if (info.dynamicArgs || !isSafeContainer(info.args[0])) { err = `${info.ns}.${info.method}() on unproven container while global keys are tainted`; return false; }
        } else if (info && info.ns === 'Object' && info.method === 'assign') {
          if (info.dynamicArgs || info.args.slice(1).some(src => unwrapChain(src)?.type !== 'ObjectExpression' && !isSafeContainer(src))) { err = 'Object.assign() from unproven source while global keys are tainted'; return false; }
        }
        if (!err && cal?.type === 'MemberExpression' && staticKey(cal.property, cal.computed) === 'hasOwnProperty' && !node.arguments.some(a => a?.type === 'SpreadElement')) checkKeyed(cal.object, node.arguments[0], 'hasOwnProperty()');
        if (err) return false;
      }
    });
    if (err) return err;
  }
  return null;
}

// import 模块的导出污点以「被导出的局部绑定是否受污」为准：解构 / 别名 / 重赋值后的绑定出现不是读取表达式，
// 扫描成员读取看不到它。转手再导出（export … from / export *）的模块源码不在审计范围内，追不到就拒证。
function importedExportTaint(ast, sc, tainted) {
  const taintedName = id => {
    if (id?.type !== 'Identifier') return null;
    const b = sc.resolve(id, id.name);
    return b && tainted.has(b) ? id.name : null;
  };
  for (const st of ast.body) {
    if (st.type === 'ExportAllDeclaration') return 're-export (export *)';
    if (st.type !== 'ExportNamedDeclaration' && st.type !== 'ExportDefaultDeclaration') continue;
    if (st.source) return 're-export (export … from)';
    const d = st.declaration;
    const ids = d?.type === 'VariableDeclaration' ? d.declarations.flatMap(decl => collectPatternIds(decl.id)) : [d?.id];
    for (const id of [...ids, ...(st.specifiers ?? []).map(sp => sp.local)]) {
      const n = taintedName(id);
      if (n) return n;
    }
  }
  return null;
}
