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

function parseLinearAtoms(source) {
  const atoms = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '(' || ch === ')' || ch === '|' || ch === '^' || ch === '$' || ch === '*' || ch === '+' || ch === '?' || ch === '{' || ch === '}') return null;
    let atom, lit = null;
    if (ch === '\\') {
      if (i + 1 >= source.length) return null;
      const esc = source[i + 1];
      if (/[1-9kKpPbBuUxXc]/.test(esc)) return null;
      atom = source.slice(i, i + 2);
      if (!/[dDwWsS]/.test(esc)) lit = esc;
      i += 2;
    } else if (ch === '[') {
      let j = i + 1;
      if (j < source.length && source[j] === '^') j++;
      if (j < source.length && source[j] === ']') j++;
      while (j < source.length && source[j] !== ']') {
        if (source[j] === '\\') j++;
        else if (source[j] === '[') return null;
        j++;
      }
      if (j >= source.length) return null;
      atom = source.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '.') {
      atom = '.';
      i += 1;
    } else {
      atom = ch;
      lit = ch;
      i += 1;
    }
    let quant = 'one';
    if (i < source.length) {
      const q = source[i];
      if (q === '?' || q === '*' || q === '+') {
        quant = q === '?' ? 'opt' : 'unbounded';
        i += 1;
      } else if (q === '{') {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i));
        if (!m) return null;
        quant = m[2] === '' ? 'unbounded' : 'bounded';
        i += m[0].length;
      }
      if (i < source.length && (source[i] === '?' || source[i] === '*' || source[i] === '+')) return null;
    }
    atoms.push({ atom, lit, quant });
  }
  return atoms;
}

const atomMatchesChar = (atom, ch) => new RegExp(`^(?:${atom})$`, 'u').test(ch);

function isLinearAtomSeq(source, { disallowChar = null } = {}) {
  const atoms = parseLinearAtoms(source);
  if (!atoms || !atoms.length) return null;
  for (let i = 0; i < atoms.length; i++) {
    const cur = atoms[i];
    if (disallowChar !== null && atomMatchesChar(cur.atom, disallowChar)) return null;
    if (cur.quant === 'unbounded' && i + 1 < atoms.length) {
      const next = atoms[i + 1];
      if (next.lit === null || next.quant === 'opt' || atomMatchesChar(cur.atom, next.lit)) return null;
    }
  }
  return atoms;
}

function isLinearAnchored(body) {
  if (isLinearAtomSeq(body)) return true;

  const seg = /^([^(|)]*?)\((?:\?:)?(\\\.|[/:_@-])([^(|)]+)\)(\*|\+)([^(|)]*)$/.exec(body);
  if (seg) {
    const [, headSrc, delimSrc, partSrc, , tailSrc] = seg;
    const delimChar = delimSrc.startsWith('\\') ? delimSrc[1] : delimSrc;
    const headAtoms = isLinearAtomSeq(headSrc);
    const partAtoms = isLinearAtomSeq(partSrc, { disallowChar: delimChar });
    const headDisjoint = headAtoms && headAtoms.every((a) => !atomMatchesChar(a.atom, delimChar));
    let tailOk = true;
    if (tailSrc && partAtoms) {
      const tailAtoms = isLinearAtomSeq(tailSrc);
      tailOk = Boolean(tailAtoms && tailAtoms[0].lit !== null && tailAtoms[0].quant !== 'opt'
        && tailAtoms[0].lit !== delimChar
        && !atomMatchesChar(partAtoms[partAtoms.length - 1].atom, tailAtoms[0].lit));
    }
    if (headDisjoint && partAtoms && tailOk) return true;
  }

  if (!body.includes('(')) return false;
  const parts = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] === '(') {
      if (body[i + 1] === '?' && body[i + 2] !== ':') return false;
      const start = body.startsWith('(?:', i) ? i + 3 : i + 1;
      let j = start;
      let inClass = false;
      while (j < body.length) {
        if (body[j] === '\\') { j += 2; continue; }
        if (inClass) { if (body[j] === ']') inClass = false; j++; continue; }
        if (body[j] === '[') { inClass = true; j++; continue; }
        if (body[j] === '(') return false;
        if (body[j] === ')') break;
        j++;
      }
      if (j >= body.length) return false;
      const groupBody = body.slice(start, j);
      i = j + 1;
      let optional = false;
      if (i < body.length && (body[i] === '*' || body[i] === '+' || body[i] === '{')) return false;
      if (i < body.length && body[i] === '?') { optional = true; i += 1; }
      const parsedBranches = groupBody.split('|').map((b) => isLinearAtomSeq(b));
      if (parsedBranches.some((a) => !a)) return false;
      parts.push({ kind: 'group', optional, branches: parsedBranches });
    } else {
      let j = i;
      let inClass = false;
      while (j < body.length) {
        if (body[j] === '\\') { j += 2; continue; }
        if (inClass) { if (body[j] === ']') inClass = false; j++; continue; }
        if (body[j] === '[') { inClass = true; j++; continue; }
        if (body[j] === '(' || body[j] === ')' || body[j] === '|') break;
        j++;
      }
      if (j === i || body[j] === ')' || body[j] === '|') return false;
      const seqAtoms = isLinearAtomSeq(body.slice(i, j));
      if (!seqAtoms) return false;
      parts.push({ kind: 'seq', atoms: seqAtoms });
      i = j;
    }
  }
  for (let p = 0; p < parts.length - 1; p++) {
    const cur = parts[p];
    const next = parts[p + 1];
    const tails = cur.kind === 'seq' ? [cur.atoms[cur.atoms.length - 1]] : cur.branches.map((b) => b[b.length - 1]);
    const needsBarrier = cur.optional || tails.some((a) => a.quant === 'unbounded' || a.quant === 'opt');
    if (needsBarrier) {
      if (next.kind !== 'seq' || next.atoms[0].lit === null || next.atoms[0].quant === 'opt') return false;
      const barrier = next.atoms[0].lit;
      if (tails.some((a) => atomMatchesChar(a.atom, barrier))) return false;
    }
  }
  return parts.length > 0;
}

function linearPattern(source) {
  const simple = SIMPLE_PATTERN.exec(source);
  if (simple) {
    const [, anchored, quantifier, end] = simple;
    return Boolean(anchored || !quantifier || (!end && quantifier.length === 1));
  }
  if (source.startsWith('^') && source.endsWith('$') && source.length > 2) {
    return isLinearAnchored(source.slice(1, -1));
  }
  return false;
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
    const check = build(document, root, '#', 0);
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
