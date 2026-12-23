import { URL } from 'node:url';
import { isIP } from 'node:net';
import { createContext, Script } from 'node:vm';

const base = 'https://schema.invalid/';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pointer = (path, key) => `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
const annotations = new Set('$schema $id $comment title description default examples deprecated readOnly writeOnly contentEncoding contentMediaType'.split(' '));
const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const childSchemas = new Set(['items', 'contains', 'propertyNames', 'additionalProperties', 'if', 'then', 'else', 'not']);
const counts = new Set('minLength maxLength minItems maxItems minProperties maxProperties minContains maxContains'.split(' '));
const bounds = new Map([
  ['minimum', ['>=', (value, limit) => value >= limit]],
  ['maximum', ['<=', (value, limit) => value <= limit]],
  ['exclusiveMinimum', ['>', (value, limit) => value > limit]],
  ['exclusiveMaximum', ['<', (value, limit) => value < limit]],
]);
const types = new Map(Object.entries({
  object, array: Array.isArray, string: value => typeof value === 'string',
  boolean: value => typeof value === 'boolean', null: value => value === null,
  number: value => typeof value === 'number', integer: Number.isInteger,
}));
const stringList = value => Array.isArray(value) && value.every(key => typeof key === 'string') && new Set(value).size === value.length;
const expect = (ok, path) => { if (!ok) throw new TypeError(`Invalid schema at ${path}`); };
const boundedRegex = new Script('expression.test(text)');
const sharedContext = createContext({ expression: null, text: '' });
const TRIAL_FAILED = Object.freeze({});

function codePointLength(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    count++;
    const code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) i++;
    }
  }
  return count;
}

const symbolIds = new WeakMap();
let symbolId = 0;
const functionIds = new WeakMap();
let functionId = 0;

function jsonKey(value, depth = 0) {
  if (depth > 256) throw new RangeError('schema validation depth exceeded');
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i) out += ',';
      out += i in value ? jsonKey(value[i], depth + 1) : 'empty';
    }
    return out + ']';
  }
  if (object(value)) {
    const keys = Object.keys(value).sort();
    let out = '{';
    for (let i = 0; i < keys.length; i++) {
      if (i) out += ',';
      const key = keys[i];
      out += `${JSON.stringify(key)}:${jsonKey(value[key], depth + 1)}`;
    }
    return out + '}';
  }
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return String(value);
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (Number.isNaN(value)) return 'num:NaN';
    if (!Number.isFinite(value)) return value > 0 ? 'num:Inf' : 'num:-Inf';
    return `num:${value === 0 ? 0 : value}`;
  }
  if (type === 'undefined') return 'u';
  if (type === 'bigint') return `bi:${value}`;
  if (type === 'symbol') {
    const regKey = Symbol.keyFor(value);
    if (regKey !== undefined) return `sym:reg:${JSON.stringify(regKey)}`;
    if (!symbolIds.has(value)) symbolIds.set(value, ++symbolId);
    return `sym:${symbolIds.get(value)}`;
  }
  if (type === 'function') {
    if (!functionIds.has(value)) functionIds.set(value, ++functionId);
    return `fn:${functionIds.get(value)}`;
  }
  return JSON.stringify(value);
}

const equal = (left, right) => left === right || (Number.isNaN(left) && Number.isNaN(right)) || (left !== null && typeof left === 'object' && right !== null && typeof right === 'object' && jsonKey(left) === jsonKey(right));

function checkDepth(value, state, depth) {
  if (value === null || typeof value !== 'object') return;
  if (depth > 256 || ++state.visits > 2000000) throw new RangeError('schema input limit exceeded');
  for (const key of Object.keys(value)) checkDepth(value[key], state, depth + 1);
}

function validDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(text);
}

const formats = new Map([
  ['date', validDate],
  ['date-time', text => validDate(text.slice(0, 10)) && /^[Tt](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(text.slice(10))],
  ['ipv4', text => isIP(text) === 4], ['ipv6', text => isIP(text) === 6],
  ['uuid', text => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(text)],
  ['uri', text => !/\s/.test(text) && URL.canParse(text)],
]);

function multiple(value, divisor) {
  if (!Number.isFinite(value)) return false;
  if (Number.isInteger(divisor)) return value % divisor === 0;
  const decimal = number => {
    const [digits, exponent = 0] = String(number).split('e');
    return [BigInt(digits.replace('.', '')), Number(exponent) - (digits.split('.')[1]?.length ?? 0)];
  };
  const [left, leftScale] = decimal(value);
  const [right, rightScale] = decimal(divisor);
  return (left * 10n ** BigInt(Math.max(0, leftScale - rightScale))) % (right * 10n ** BigInt(Math.max(0, rightScale - leftScale))) === 0n;
}

const SIMPLE_PATTERN = /^(\^)?(?:[a-zA-Z0-9._:/@-]|\\[.dwSs-]|\[[^\]\\[]+\])+(?:([+*?]|\{\d+(?:,\d*)?\}))?(\$)?$/;

// Explicit allowlist of audited backtrack-free patterns exempt from 100ms VM execution.
const AUDITED_LINEAR_PATTERNS = Object.freeze(new Set([
  '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$',
  '^(blender|three|core|legacy-page|ext\\.[a-z0-9][a-z0-9-]*)$',
  '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$',
  '^[a-z0-9][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)*$',
  '^asset:[a-z0-9][a-z0-9-]*@[1-9][0-9]*$',
  '^pack:[a-z0-9][a-z0-9-]*@[1-9][0-9]*$',
  '^[1-9][0-9]*/[1-9][0-9]*$',
  '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+@[1-9][0-9]*$',
  '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+@[0-9]+$',
  '^[a-z][a-z0-9-]*/[0-9]+\\.[0-9]+$',
  '^[0-9]+\\.[0-9]+\\.[0-9]+$',
  '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',
  '^\\d{4}-\\d{2}-\\d{2}$',
  '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$',
  '^[1-9][0-9]*-[1-9][0-9]*$',
  '^[A-Z]+-[0-9]+$',
  // film 契约常用模式：首尾锚定、单遍可判定；分隔符（句点、@、#、右括号、空格）都不在它前面的字符类里，
  // 各分支首字符互不相交或只是先试的定长字面量，最坏回溯步数 O(n)，无 lookahead、无歧义嵌套量词。
  // 带回溯风险的 lookahead 写法不入名单：要出 vm，先在 schema JSON 里等价改写成线性形式。
  '^#[0-9A-F]{6}$',
  '^[^/#\\s]+$',
  '^[a-z][a-z0-9-]*\\.[A-Za-z0-9_.-]+$',
  '^(floor|template:[a-z][a-z0-9-]*)@[1-9][0-9]*$',
  '^(screen|[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*#[A-Za-z0-9_]+)$',
  '^(cut\\((0|[1-9][0-9]*)\\)|event\\([a-z][a-z0-9-]*\\))( [+-] [1-9][0-9]*)?$',
  // 分段路径用分隔符确定段边界，逐段排除 `..`，包括行终止符后的路径段。
  '^(?:[^/\\\\.][^/\\\\]*|\\.[^/\\\\.][^/\\\\]*|\\.\\.[^/\\\\]+|\\.)(?:/(?:[^/\\\\.][^/\\\\]*|\\.[^/\\\\.][^/\\\\]*|\\.\\.[^/\\\\]+|\\.)?)*$',  // 相对路径：不含反斜杠、无 `..` 段（card ×3 / question / layer-ref）
  '^(?:[^/\\\\:.][^/\\\\:]*|\\.[^/\\\\:.][^/\\\\:]*|\\.\\.[^/\\\\:]+|\\.)(?:/(?:[^/\\\\:.][^/\\\\:]*|\\.[^/\\\\:.][^/\\\\:]*|\\.\\.[^/\\\\:]+|\\.)?)*$',  // 同上且禁冒号（film / lock 的 entry）
  '^(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)(?:/(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)?)*$',  // 同上且禁行终止符（scene-pack 路径 ×2）
  '^(?:(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)(?:/(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)?)*/[^/\\n\\r\\u2028\\u2029]*|[^/\\n\\r\\u2028\\u2029]+)\\.exr$',  // 同上且以 .exr 结尾，末段不限（ref-pack）
  '^[^/\\\\:]+(?:/[^/\\\\:]+)*\\.f32$',  // .f32 路径：不含反斜杠、冒号、空段
  '^[a-z][a-z0-9-]*(?:/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*|\\.[A-Za-z0-9_-][A-Za-z0-9._-]*|\\.\\.[A-Za-z0-9._-]+))*$',  // ownership：段 ≠ `.` / `..`
  // B. 其余由 lookahead 改写而来。
  '^[^/\\\\:\\u0000]*[^/\\\\:\\u0000. ]$',  // comp-job：非 `.` / `..`（末字符非点非空格已覆盖），非空
  '^\\s*[^\\s\\u0000][^\\u0000]*$',  // material library：非空且含非空白字符，不含 NUL
  // C. 极简前瞻，原样入名单：前瞻体是锚定字面量或纯尾锚 `(?![\s\S])`，定长尝试、不回溯。
  '^(?!(color|meta)$)[a-z][A-Za-z0-9]*$',
  '^(?!meta$)[a-z][A-Za-z0-9]*$',
  '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![\\s\\S])',
  '^[A-Za-z0-9_]+(?![\\s\\S])',
  '^[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)*(?![\\s\\S])',
  // D. 无 lookahead 的线性写法，原样入名单：枚举 alternation、单字符类加量词、字面量分隔。
  '\\u0000',
  '^#[0-9A-Fa-f]{6}$',
  '^(?:[a-z]+:)?[A-Za-z0-9][A-Za-z0-9._/-]*(?:@v?\\d+)?$',
  '^(DF-[A-Z]|S[0-9]|DR-[A-Z])$',
  '^(GET|POST|PUT|DELETE) /v1/\\S+$',
  '^([0-9a-f]{64}|待补.*)$',
  '^([1-9][0-9]*-[1-9][0-9]*|cal:[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+)$',
  '^([a-z][A-Za-z0-9]*|lightgroup:[a-z0-9][a-z0-9-]*)$',
  '^(\\.|[a-z][a-z0-9-]*(/[a-z][a-z0-9-]*)*)$',
  '^(cas://sha256/[0-9a-f]{64}|file://.+)$',
  '^(cas://sha256/[0-9a-f]{64}|file://\\S+)$',
  '^(color|depth|objectId|normal|motion|denoiseAlbedo|denoiseNormal|diffuseDirect|diffuseIndirect|glossyDirect|glossyIndirect|transmissionDirect|transmissionIndirect|emission|environment|lightgroup:[a-z0-9][a-z0-9-]*)$',
  '^(scene-linear-rgba|depth-view|object-id|normal-view|events|frame-meta|bbox-world|tracks\\.[a-z][A-Za-z0-9.]*)$',
  '^[A-Za-z0-9._-]+\\.json$',
  '^[A-Za-z0-9._-]+\\.md$',
  '^[A-Za-z0-9][A-Za-z0-9_]*\\.png$',
  '^[A-Za-z0-9_-]+\\.(glb|stl)$',
  '^[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*(\\.\\*)?$',
  '^[A-Za-z][A-Za-z0-9]*(-[A-Za-z0-9]+)*$',
  '^[^/#\\s]+(/[^/#\\s]+)*$',
  '^[^/].*/$',
  '^[^@]+@[^@]+$',
  '^[^\\s/]+/[^\\s]+$',
  '^[a-z0-9]+(-[a-z0-9]+)*(\\.[a-z0-9]+(-[a-z0-9]+)*)+$',
  '^[a-z0-9][a-z0-9.-]*(/[a-z0-9][a-z0-9.-]*)*$',
  '^[a-z<][a-z0-9<>-]*(/[a-z<][a-z0-9<>-]*)*$',
  '^[a-z]+\\.$',
  '^[a-z][A-Za-z0-9_]*(\\.[a-z][A-Za-z0-9_]*)*$',
  '^films/([a-z0-9][a-z0-9-]*/)?$',
  '^/?[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$',
  '^https?://',
  '^https?://(?:(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)|(?:[A-Za-z0-9]+(?:-+[A-Za-z0-9]+)*\\.)*(?:[0-9][0-9-]*)?[A-Za-z][A-Za-z0-9]*(?:-+[A-Za-z0-9]+)*)(?::(?:[1-9]\\d{0,3}|[1-5]\\d{4}|6[0-4]\\d{3}|65[0-4]\\d{2}|655[0-2]\\d|6553[0-5]))?/[A-Za-z0-9._~/-]*$',
  '^https?://[A-Za-z0-9.-]+\\.[A-Za-z]{2,}(?:/[^\\s]*)?$',
  '^https?://[^\\s]+$',
  '^lightgroup:\\*$',
  '^pred\\.[a-z][A-Za-z0-9_]*(\\.[a-z][A-Za-z0-9_]*)*$',
  '^v?\\d+(\\.\\d+)*$',
]));

function linearPattern(source) {
  if (AUDITED_LINEAR_PATTERNS.has(source)) return true;
  const simple = SIMPLE_PATTERN.exec(source);
  if (simple) {
    const [, anchored, quantifier, end] = simple;
    return Boolean(anchored || !quantifier || (!end && quantifier.length === 1));
  }
  const segments = /^\^(\[[A-Za-z0-9_-]+\])\+\((?:\?:)?(\\\.|[/:_-])(\[[A-Za-z0-9_-]+\])\+\)\*\$$/.exec(source);
  if (!segments) return false;
  const [, first, delimiter, repeated] = segments;
  const separator = delimiter.at(-1);
  return !new RegExp(first, 'u').test(separator) && !new RegExp(repeated, 'u').test(separator);
}

/** 只读分类（审计用）：'linear' = 原生执行，'vm' = 100ms 有界沙箱。与 matcher() 同一判定，不改变路由。 */
export function patternRoute(source) {
  expect(typeof source === 'string' && source.length <= 2048, '/pattern');
  return linearPattern(source) ? 'linear' : 'vm';
}

function matcher(source, path) {
  expect(typeof source === 'string' && source.length <= 2048, path);
  const expression = new RegExp(source, 'u');
  if (linearPattern(source)) {
    return text => expression.test(text);
  }
  return text => {
    sharedContext.expression = expression;
    sharedContext.text = text;
    try {
      return boundedRegex.runInContext(sharedContext, { timeout: 100 });
    } finally {
      sharedContext.text = '';
      sharedContext.expression = null;
    }
  };
}

export const schema = Object.freeze({
  object: (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false }),
  array: (items, constraints = {}) => ({ type: 'array', items, ...constraints }),
  string: (constraints = {}) => ({ type: 'string', ...constraints }),
  integer: (constraints = {}) => ({ type: 'integer', ...constraints }),
});

export function defineSchema(definition, registry = new SchemaRegistry()) {
  const document = structuredClone(definition);
  return Object.freeze({ validate: registry.compile(document), toJsonSchema: () => structuredClone(document) });
}

export class SchemaRegistry {
  #documents = new Map();
  #compiled = new Map();
  #strictNumbers;

  constructor({ schemas = [], strictNumbers = true } = {}) {
    this.#strictNumbers = strictNumbers;
    for (const document of schemas) this.addSchema(document);
  }

  addSchema(document) {
    expect(typeof document?.$id === 'string', '$id');
    const id = new URL(document.$id, base).href;
    expect(!this.#documents.has(id), `duplicate ${id}`);
    this.#documents.set(id, document);
    return this;
  }

  getSchema(id) {
    const key = new URL(id, base).href;
    if (!this.#documents.has(key)) return undefined;
    if (!this.#compiled.has(key)) this.#compiled.set(key, this.compile(this.#documents.get(key)));
    return this.#compiled.get(key);
  }

  errorsText(errors) {
    return errors?.map(error => `data${error.instancePath} ${error.message}`).join(', ') || 'No errors';
  }

  compile(document) {
    const root = new URL(document?.$id ?? '', base).href;
    const documents = this.#documents;
    const cache = new Map();
    const strictNumbers = this.#strictNumbers;

    function resolveRef(ref, baseUri, where) {
      expect(typeof ref === 'string', where);
      const target = new URL(ref, baseUri);
      const fragment = decodeURIComponent(target.hash.slice(1));
      target.hash = '';
      let dest = target.href === root ? document : documents.get(target.href);
      expect(dest !== undefined && (!fragment || fragment.startsWith('/')), where);
      for (const token of fragment ? fragment.slice(1).split('/') : []) {
        const prop = token.replaceAll('~1', '/').replaceAll('~0', '~');
        expect(dest != null && Object.hasOwn(dest, prop), where);
        dest = dest[prop];
      }
      return { dest, uri: target.href, path: '#' + fragment };
    }

    function propertyNameParams(schemaNode, baseUri, seen = new Set(), depth = 0) {
      const params = {};
      if (typeof schemaNode === 'boolean') return params;
      if (depth < 64 && Object.hasOwn(schemaNode, '$ref')) {
        const { dest, uri, path } = resolveRef(schemaNode.$ref, baseUri, 'propertyNames/$ref');
        const key = uri + path;
        if (!seen.has(key)) {
          seen.add(key);
          Object.assign(params, propertyNameParams(dest, uri, seen, depth + 1));
        }
      }
      if (Object.hasOwn(schemaNode, 'pattern')) params.pattern = schemaNode.pattern;
      if (Object.hasOwn(schemaNode, 'minLength')) params.minLength = schemaNode.minLength;
      if (Object.hasOwn(schemaNode, 'maxLength')) params.maxLength = schemaNode.maxLength;
      if (Object.hasOwn(schemaNode, 'enum')) params.allowedValues = schemaNode.enum;
      if (Object.hasOwn(schemaNode, 'const')) params.allowedValue = schemaNode.const;
      return params;
    }

    function build(node, uri, path, depth) {
      expect(depth <= 256 && (typeof node === 'boolean' || object(node)), path);
      const cacheKey = uri + path;
      if (cache.has(cacheKey)) return cache.get(cacheKey);
      const rules = [];
      function check(value, at, state, errors, level) {
        if (level > 256 || ++state.visits > 2000000) throw new RangeError('schema validation limit exceeded');
        const start = errors?.length ?? 0;
        const fail = (keyword, message, params = {}) => {
          if (errors === null) throw TRIAL_FAILED;
          if (errors.length >= 4096) throw new RangeError('schema diagnostic limit exceeded');
          errors.push({ keyword, message, params, instancePath: at, schemaPath: pointer(path, keyword) });
        };
        try {
          for (const rule of rules) rule(value, at, state, errors, level + 1, fail);
        } catch (error) {
          if (error === TRIAL_FAILED) return false;
          throw error;
        }
        return start === (errors?.length ?? 0);
      }
      cache.set(cacheKey, check);
      const child = (key, sub, name) => build(sub, uri, name === undefined ? pointer(path, key) : pointer(pointer(path, key), name), depth + 1);
      const sub = new Map();
      if (typeof node === 'boolean') {
        if (!node) rules.push((value, at, state, errors, level, fail) => fail('false schema', 'boolean schema is false'));
        return check;
      }
      node = Object.assign(Object.create(null), node);
      const patterns = new Map();
      for (const [key, arg] of Object.entries(node)) {
        const where = pointer(path, key);
        if (schemaMaps.has(key)) {
          expect(object(arg), where);
          sub.set(key, new Map(Object.entries(arg).map(([name, item]) => {
            if (key === 'patternProperties') patterns.set(name, matcher(name, where));
            return [name, child(key, item, name)];
          })));
        } else if (schemaLists.has(key)) {
          expect(Array.isArray(arg) && arg.length > 0, where);
          sub.set(key, arg.map((item, index) => child(key, item, index)));
        } else if (childSchemas.has(key)) {
          sub.set(key, child(key, arg));
          if (key === 'propertyNames') sub.set('propertyNamesParams', propertyNameParams(arg, uri));
        }
        else if (counts.has(key)) expect(Number.isSafeInteger(arg) && arg >= 0, where);
        else if (bounds.has(key)) expect(Number.isFinite(arg), where);
        else if (key === 'multipleOf') expect(Number.isFinite(arg) && arg > 0, where);
        else if (key === 'uniqueItems') expect(typeof arg === 'boolean', where);
        else if (key === 'required') expect(stringList(arg), where);
        else if (key === 'type') {
          const list = [arg].flat();
          expect(list.length && list.every(type => types.has(type)), where);
          rules.push((value, at, state, errors, level, fail) => {
            if (!list.some(type => types.get(type)(value) && (!strictNumbers || typeof value !== 'number' || Number.isFinite(value)))) {
              fail(key, `must be ${list.join(',')}`, { type: arg });
            }
          });
        } else if (key === 'const' || key === 'enum') {
          if (key === 'enum') expect(Array.isArray(arg) && arg.length, where);
          rules.push((value, at, state, errors, level, fail) => {
            if (key === 'enum' && !arg.some(item => equal(value, item))) fail(key, 'must be equal to one of the allowed values', { allowedValues: arg });
            if (key === 'const' && !equal(value, arg)) fail(key, 'must be equal to constant', { allowedValue: arg });
          });
        } else if (key === 'format') {
          expect(formats.has(arg), where);
          rules.push((value, at, state, errors, level, fail) => {
            if (typeof value === 'string' && !formats.get(arg)(value)) fail(key, `must match format "${arg}"`, { format: arg });
          });
        } else if (key === 'pattern') {
          const matches = matcher(arg, where);
          rules.push((value, at, state, errors, level, fail) => {
            if (typeof value === 'string' && !matches(value)) fail(key, `must match pattern "${arg}"`, { pattern: arg });
          });
        } else if (key === '$ref') {
          const target = resolveRef(arg, uri, where);
          const resolved = build(target.dest, target.uri, target.path, depth + 1);
          rules.push((value, at, state, errors, level) => {
            if (!resolved(value, at, state, errors, level) && errors === null) throw TRIAL_FAILED;
          });
        } else if (key === 'dependentRequired' || key === 'dependencies') {
          expect(object(arg), where);
          for (const [prop, dep] of Object.entries(arg)) {
            if (key === 'dependencies' && !Array.isArray(dep)) {
              const validate = child(key, dep, prop);
              rules.push((value, at, state, errors, level) => {
                if (object(value) && Object.hasOwn(value, prop) && !validate(value, at, state, errors, level) && errors === null) throw TRIAL_FAILED;
              });
            } else {
              expect(stringList(dep), where);
              rules.push((value, at, state, errors, level, fail) => {
                if (object(value) && Object.hasOwn(value, prop)) for (const other of dep) {
                  if (!Object.hasOwn(value, other)) fail(key, `must have property ${other} when property ${prop} is present`, { property: prop, missingProperty: other });
                }
              });
            }
          }
        } else expect(annotations.has(key), where);
      }
      const props = sub.get('properties') ?? new Map();
      const numericBounds = [...bounds].filter(([key]) => Object.hasOwn(node, key));
      rules.push((value, at, state, errors, level, fail) => {
        const run = (validate, item, location) => {
          const ok = validate(item, location, state, errors, level);
          if (errors === null && !ok) throw TRIAL_FAILED;
        };
        const trial = (validate, item) => validate(item, at, state, null, level);
        const size = (length, min, max) => {
          if (length < node[min]) fail(min, `must have at least ${node[min]} (${min})`, { limit: node[min] });
          if (length > node[max]) fail(max, `must have at most ${node[max]} (${max})`, { limit: node[max] });
        };
        if (typeof value === 'number') {
          for (const [key, [comparison, accepts]] of numericBounds) {
            if (!accepts(value, node[key])) fail(key, `must be ${comparison} ${node[key]}`, { comparison, limit: node[key] });
          }
          if (Object.hasOwn(node, 'multipleOf') && !multiple(value, node.multipleOf)) fail('multipleOf', `must be multiple of ${node.multipleOf}`, { multipleOf: node.multipleOf });
        }
        if (typeof value === 'string' && ('minLength' in node || 'maxLength' in node)) size(codePointLength(value), 'minLength', 'maxLength');
        if (Array.isArray(value)) {
          size(value.length, 'minItems', 'maxItems');
          const prefix = sub.get('prefixItems') ?? [];
          for (let index = 0; index < value.length; index++) {
            const item = prefix[index] ?? sub.get('items');
            if (item) run(item, value[index], pointer(at, index));
          }
          if (sub.has('contains')) {
            const matches = value.filter(item => trial(sub.get('contains'), item)).length;
            if (matches < (node.minContains ?? 1) || matches > (node.maxContains ?? Infinity)) fail('contains', 'must contain the required number of matching items');
          }
          if (node.uniqueItems) {
            const seen = new Map();
            const objects = new Map();
            for (const [index, item] of value.entries()) {
              const composite = item !== null && typeof item === 'object';
              const map = composite ? objects : seen;
              const key = composite ? jsonKey(item) : item;
              const prior = map.get(key);
              if (prior !== undefined) {
                fail('uniqueItems', 'must NOT have duplicate items', { i: index, j: prior });
                break;
              }
              map.set(key, index);
            }
          }
        }
        if (object(value)) {
          const keys = Object.keys(value);
          size(keys.length, 'minProperties', 'maxProperties');
          for (const key of node.required ?? []) {
            if (!Object.hasOwn(value, key)) fail('required', `must have required property '${key}'`, { missingProperty: key });
          }
          for (const key of keys) {
            if (sub.has('propertyNames') && !trial(sub.get('propertyNames'), key)) fail('propertyNames', 'property name must be valid', { propertyName: key, ...sub.get('propertyNamesParams') });
            let matched = props.has(key);
            if (matched) run(props.get(key), value[key], pointer(at, key));
            for (const [name, matches] of patterns) if (matches(key)) {
              matched = true;
              run(sub.get('patternProperties').get(name), value[key], pointer(at, key));
            }
            if (!matched && node.additionalProperties === false) fail('additionalProperties', 'must NOT have additional properties', { additionalProperty: key });
            else if (!matched && sub.has('additionalProperties')) run(sub.get('additionalProperties'), value[key], pointer(at, key));
          }
          for (const [key, validate] of sub.get('dependentSchemas') ?? []) if (Object.hasOwn(value, key)) run(validate, value, at);
        }
        for (const validate of sub.get('allOf') ?? []) run(validate, value, at);
        if (sub.has('anyOf') && !sub.get('anyOf').some(validate => trial(validate, value))) fail('anyOf', 'must match a schema in anyOf');
        if (sub.has('oneOf') && sub.get('oneOf').filter(validate => trial(validate, value)).length !== 1) fail('oneOf', 'must match exactly one schema in oneOf');
        if (sub.has('not') && trial(sub.get('not'), value)) fail('not', 'must NOT be valid');
        if (sub.has('if')) {
          const branch = trial(sub.get('if'), value) ? 'then' : 'else';
          if (sub.has(branch)) run(sub.get(branch), value, at);
        }
      });
      return check;
    }
    // 做法参考 pascalorg/editor@470a4857:packages/core/src/schema/base.ts:11-56
    // 显式禁止递归 metadata schema，阻断通用递归 JSON 定义导致的校验器编译退化与深度放大。
    function assertNoRecursiveMetadata() {
      const visited = new Set();
      function visitChildren(node, uri, path, onChild) {
        if (!object(node)) return;
        if (typeof node.$ref === 'string') {
          const target = resolveRef(node.$ref, uri, pointer(path, '$ref'));
          onChild(target.dest, target.uri, target.path, false);
        }
        for (const key of schemaMaps) {
          if (!object(node[key])) continue;
          for (const [name, item] of Object.entries(node[key])) {
            onChild(item, uri, pointer(pointer(path, key), name), key === 'properties' && name === 'metadata');
          }
        }
        for (const key of schemaLists) {
          if (!Array.isArray(node[key])) continue;
          node[key].forEach((item, index) => onChild(item, uri, pointer(pointer(path, key), index), false));
        }
        for (const key of childSchemas) {
          if (Object.hasOwn(node, key)) onChild(node[key], uri, pointer(path, key), false);
        }
        if (object(node.dependencies)) {
          for (const [prop, dep] of Object.entries(node.dependencies)) {
            if (!Array.isArray(dep)) onChild(dep, uri, pointer(pointer(path, 'dependencies'), prop), false);
          }
        }
      }
      function checkMetadataAcyclic(node, uri, path, active, clean) {
        if (!object(node)) return;
        const key = uri + path;
        if (active.has(key)) throw new TypeError(`Invalid schema: recursive metadata schema is forbidden at ${path}`);
        if (clean.has(key)) return;
        active.add(key);
        visitChildren(node, uri, path, (subNode, subUri, subPath) => {
          checkMetadataAcyclic(subNode, subUri, subPath, active, clean);
        });
        active.delete(key);
        clean.add(key);
      }
      function scan(node, uri, path) {
        if (!object(node)) return;
        const key = uri + path;
        if (visited.has(key)) return;
        visited.add(key);
        visitChildren(node, uri, path, (subNode, subUri, subPath, isMetadataProp) => {
          if (isMetadataProp) checkMetadataAcyclic(subNode, subUri, subPath, new Set(), new Set());
          scan(subNode, subUri, subPath);
        });
      }
      scan(document, root, '#');
    }

    const check = build(document, root, '#', 0);
    assertNoRecursiveMetadata();
    function validate(value) {
      const errors = [];
      try {
        const state = { visits: 0 };
        checkDepth(value, state, 0);
        check(value, '', state, errors, 0);
      } catch (error) {
        if (!(error instanceof RangeError) && error.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
        errors.push({ keyword: 'limit', message: error.message, params: {}, instancePath: '', schemaPath: '#' });
      }
      validate.errors = errors.length ? errors : null;
      return errors.length === 0;
    }
    return validate;
  }
}
