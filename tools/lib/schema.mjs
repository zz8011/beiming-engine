// 北冥仓库 · 从子命令的参数声明生成对象输入、校验规则和命令行参数。
import fs from 'node:fs';
import path from 'node:path';
import { CliError, repoRel } from '../../core/foundation/cli.mjs';
import { camel } from '../film/lib/args.mjs';

export class SchemaError extends CliError {
  constructor(code, key, message) {
    super(`usage.${code}`, message, { data: { key } });
    this.name = 'SchemaError';
    this.details = this.data;
  }
}

function fields(spec) {
  return [
    ...(spec.positionals || []).map(def => ({ key: def.key || def.name, def })),
    ...Object.entries(spec.options || {}).map(([flag, def]) => ({ key: camel(flag), flag, def })),
  ];
}

function property(def) {
  const type = { bool: 'boolean', int: 'integer', enum: 'string', list: 'array' }[def.type] || def.type || 'string';
  const p = { type };
  if (type === 'array') p.items = { type: 'string' };
  if (def.values) (p.items || p).enum = def.values;
  if (def.path) (p.items || p).format = 'path';
  if (def.help || def.describe) p.description = def.help || def.describe;
  if (def.min !== undefined) p.minimum = def.min;
  if (def.max !== undefined) p.maximum = def.max;
  return p;
}

export function commandSchema(spec, { title, description } = {}) {
  const entries = fields(spec);
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title, description, type: 'object',
    properties: Object.fromEntries(entries.map(({ key, def }) => [key, property(def)])),
    required: entries.filter(({ def }) => def.required).map(({ key }) => key),
    additionalProperties: false,
  };
}

function checkPath(key, value, root) {
  const target = path.resolve(root, value);
  try {
    if (!path.isAbsolute(repoRel(root, target))) {
      let ancestor = target;
      while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
      if (!path.isAbsolute(repoRel(fs.realpathSync(root), fs.realpathSync(ancestor)))) return;
    }
  } catch {
    // 无法解析的链接或不可读取的祖先同样无法证明在根目录内。
  }
  throw new SchemaError('path-escape', key, `参数 ${key} 的路径必须位于根目录内`);
}

function checkValue(key, value, p, root) {
  const valid = {
    array: Array.isArray, integer: Number.isInteger, number: Number.isFinite,
    boolean: v => typeof v === 'boolean', string: v => typeof v === 'string' && !v.includes('\0'),
  };
  if (!valid[p.type](value) || (p.enum && !p.enum.includes(value)) ||
      (p.minimum !== undefined && value < p.minimum) || (p.maximum !== undefined && value > p.maximum)) {
    throw new SchemaError('bad-type', key, `参数 ${key} 不符合 ${p.type} 的取值要求`);
  }
  if (p.items) for (const item of value) checkValue(key, item, p.items, root);
  if (p.format === 'path' && root !== undefined) checkPath(key, value, root);
}

export function validateArgs(spec, input, { root } = {}) {
  if (!input || typeof input !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) {
    throw new SchemaError('bad-type', '', '命令输入必须是对象');
  }
  const { properties, required } = commandSchema(spec);
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(properties, key)) throw new SchemaError('unknown-key', key, `未知参数 ${key}`);
    checkValue(key, input[key], properties[key], root);
  }
  for (const key of required) {
    if (!Object.hasOwn(input, key)) throw new SchemaError('missing', key, `缺少必填参数 ${key}`);
  }
  const opts = {};
  const positionals = [];
  for (const { key, flag } of fields(spec)) {
    if (!flag) positionals.push(Object.hasOwn(input, key) ? input[key] : undefined);
    else if (Object.hasOwn(input, key)) opts[key] = input[key];
  }
  while (positionals.length && positionals.at(-1) === undefined) positionals.pop();
  return { positionals, opts };
}

export function toArgv(spec, input) {
  const { positionals, opts } = validateArgs(spec, input);
  const pos = positionals.map((value, i) => {
    if (value === undefined) {
      const p = spec.positionals[i];
      throw new SchemaError('missing', p.key || p.name, `不能跳过中间的位置参数 ${p.name}`);
    }
    return String(value);
  });
  const options = [];
  for (const flag of Object.keys(spec.options || {})) {
    const value = opts[camel(flag)];
    if (value === true) options.push(flag);
    else if (value !== undefined && value !== false) {
      if (Array.isArray(value)) {
        if (value.length === 0) continue;
        if (value.some(item => !item || item !== item.trim() || item.includes(','))) {
          throw new SchemaError('bad-type', camel(flag), `参数 ${flag} 的元素无法表示为逗号分隔的值`);
        }
      }
      const raw = Array.isArray(value) ? value.join(',') : String(value);
      if (raw.startsWith('-')) options.push(`${flag}=${raw}`);
      else options.push(flag, raw);
    }
  }
  // 字面值恰好长得像选项时，分隔符后的内容只能是位置参数。
  return pos.some(v => v.startsWith('-')) ? [...options, '--', ...pos] : [...pos, ...options];
}
