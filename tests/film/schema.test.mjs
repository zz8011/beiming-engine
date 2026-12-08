import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandSchema, SchemaError, toArgv, validateArgs } from '../../tools/lib/schema.mjs';
import { jobStatusSpec } from '../../tools/film/commands/job.mjs';
import { newSpec } from '../../tools/film/commands/new.mjs';
import { parseArgs } from '../../tools/film/lib/args.mjs';

test('真实命令声明决定属性名、必填、路径和数值类型', () => {
  const status = commandSchema(jobStatusSpec, { title: '任务', description: '查看任务' });
  assert.equal(status.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(status.title, '任务');
  assert.equal(status.description, '查看任务');
  assert.equal(status.additionalProperties, false);
  assert.deepEqual(status.required, ['filmDir']);
  assert.deepEqual(Object.keys(status.properties), ['filmDir', 'jobId', 'events', 'cursor', 'wait', 'timeout']);
  assert.equal(status.properties.filmDir.format, 'path');
  assert.equal(status.properties.events.type, 'boolean');
  assert.equal(status.properties.timeout.type, 'number');
  assert.equal(status.properties.cursor.minimum, 0);

  const create = commandSchema(newSpec);
  assert.equal(create.additionalProperties, false);
  assert.deepEqual(create.required, ['路线', '名字']);
  assert.equal(create.properties.dryRun.type, 'boolean');
  assert.equal(create.properties.checkTimeout.type, 'integer');
  assert.equal(create.properties['路线'].description, newSpec.positionals[0].describe);
  assert.equal(create.properties.title.description, newSpec.options['--title'].help);
});

const schemaError = (code, key) => e => e instanceof SchemaError && e.exitCode === 2 && e.code === 'usage.' + code && e.details.key === key;

test('对象校验逐项拒绝未知、缺失和错误类型', () => {
  const validate = input => validateArgs(jobStatusSpec, input);
  for (const key of ['surprise', 'constructor', '__proto__']) {
    assert.throws(() => validate({ filmDir: '.', [key]: 'x' }), schemaError('unknown-key', key));
  }
  for (const [key, value] of [['events', 'true'], ['cursor', 0.5], ['cursor', -1], ['timeout', Infinity], ['filmDir', null]]) {
    assert.throws(() => validate({ filmDir: '.', [key]: value }), schemaError('bad-type', key));
  }
  assert.throws(() => validate({}), schemaError('missing', 'filmDir'));
  assert.throws(() => validate([]), schemaError('bad-type', ''));
  assert.deepEqual(validate({ filmDir: '.', events: true }), { positionals: ['.'], opts: { events: true } });
});

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.mkdirSync(path.join(dir, 'root'), { recursive: true });
}

test('路径可含待建目录，词法解析后必须在根内', t => {
  const root = tempRoot(t);
  const validate = filmDir => validateArgs(jobStatusSpec, { filmDir }, { root });
  assert.throws(() => validate(path.join('..', 'root-other')), schemaError('path-escape', 'filmDir'));
  for (const value of ['.', '..film', path.join('new', 'film')]) assert.deepEqual(validate(value).positionals, [value]);
});

test('最近的已存在祖先经过目录链接时按真实路径校验', t => {
  const root = tempRoot(t);
  const link = path.join(root, 'link');
  // Windows 上用目录联接：不需要额外权限，同样是通往别处的目录链接
  fs.symlinkSync(path.dirname(root), link, process.platform === 'win32' ? 'junction' : 'dir');
  const spec = { options: { '--output-dir': { type: 'string', path: true } } };
  assert.equal(commandSchema(spec).properties.outputDir.format, 'path');
  assert.throws(() => validateArgs(spec, { outputDir: path.join('link', 'new', 'file') }, { root }), schemaError('path-escape', 'outputDir'));
});

test('对象参数转为 argv 后由现有 film 解析器还原', () => {
  const input = { 路线: 'c', 名字: 'my-film', title: '--title', dryRun: true, checkTimeout: 5 };
  const argv = toArgv(newSpec, input);
  assert.deepEqual(argv.slice(0, 2), ['c', 'my-film']);
  assert.deepEqual(parseArgs(argv, newSpec), validateArgs(newSpec, input));
  assert.deepEqual(toArgv(jobStatusSpec, { filmDir: '.', wait: false }), ['.']);
  const literal = { filmDir: '--help', jobId: '--wait', cursor: 3 };
  assert.deepEqual(parseArgs(toArgv(jobStatusSpec, literal), jobStatusSpec), validateArgs(jobStatusSpec, literal));

  const spec = { options: { '--steps': { type: 'list', values: ['a', 'b'] } } };
  assert.deepEqual(commandSchema(spec).properties.steps.items, { type: 'string', enum: ['a', 'b'] });
  assert.deepEqual(parseArgs(toArgv(spec, { steps: ['a', 'b'] }), spec).opts.steps, ['a', 'b']);
  assert.throws(() => validateArgs(spec, { steps: [1] }), schemaError('bad-type', 'steps'));
});
