import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNamedRng } from '../../../core/kernel/rng.mjs';
import { SchemaRegistry } from '../../../core/kernel/schema.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const documents = new Map();
const seeds = new Map([
  ['time/fps.schema.json', ['24/1']],
  ['time/time-key.schema.json', [{ frame: 0, sub: 0 }]],
]);
for (const name of readdirSync(root).sort()) {
  const dir = join(root, name);
  if (!existsSync(join(dir, 'schema'))) continue;
  const formats = new Map();
  for (const file of readdirSync(join(dir, 'schema')).sort()) {
    const doc = read(join(dir, 'schema', file));
    documents.set(doc.$id, doc);
    if (doc.properties?.format?.const) formats.set(doc.properties.format.const, doc.$id);
  }
  const index = join(dir, 'examples', 'index.json');
  const mapped = new Map((existsSync(index) ? read(index) : []).map(entry => [entry.file, `${name}/${entry.schema}`]));
  const files = readdirSync(join(dir, 'examples')).sort().filter(file => file.endsWith('.json') && file !== 'index.json').map(file => join('examples', file));
  if (existsSync(join(dir, `${name}.json`))) files.push(`${name}.json`);
  for (const file of files) {
    const value = read(join(dir, file));
    const id = mapped.get(file.slice('examples/'.length)) ?? formats.get(value.format);
    assert.ok(documents.has(id), `${name}/${file}`);
    if (!seeds.has(id)) seeds.set(id, []);
    seeds.get(id).push(value);
  }
}
const registry = new SchemaRegistry({ schemas: documents.values() });

function mutations(definition, sample) {
  const groups = new Map();
  const legal = [];
  const add = (keyword, path, change) => {
    if (keyword && !groups.has(keyword)) groups.set(keyword, []);
    (keyword ? groups.get(keyword) : legal).push((rootValue, nonce) => {
      if (!path.length) return change(rootValue, nonce);
      const parent = path.slice(0, -1).reduce((node, key) => node[key], rootValue);
      const key = path.at(-1);
      parent[key] = change(parent[key], nonce);
      return rootValue;
    });
  };
  function walk(node, value, path, id, depth, independent) {
    if (!node || typeof node !== 'object' || depth > 48) return;
    independent &&= !['if', 'then', 'else', 'not', 'oneOf', 'anyOf', 'allOf', 'contains', 'uniqueItems', 'dependentRequired', 'dependentSchemas', 'dependencies', 'enum', 'const', 'patternProperties'].some(key => Object.hasOwn(node, key));
    if (node.$ref) {
      const url = new URL(node.$ref, `https://schema.invalid/${id}`);
      const documentId = url.pathname.slice(1);
      const dest = url.hash.slice(2).split('/').filter(Boolean).reduce((cursor, token) => cursor[token.replaceAll('~1', '/').replaceAll('~0', '~')], documents.get(documentId));
      walk(dest, value, path, documentId, depth + 1, independent && Object.keys(node).length === 1);
      independent = false;
    }
    for (const part of node.allOf ?? []) walk(part, value, path, id, depth + 1, false);
    if (node.type) {
      const allowed = [node.type].flat();
      if (!allowed.includes('string')) add('type', path, (_, nonce) => `bad-${nonce}`);
      else if (!allowed.includes('object')) add('type', path, (_, nonce) => ({ malformed: nonce }));
    }
    if (Object.hasOwn(node, 'const')) add('const', path, (_, nonce) => ({ constant: nonce }));
    if (node.enum) add('enum', path, (_, nonce) => ({ unknown: nonce }));
    if (typeof value === 'number') {
      if (independent && !node.multipleOf) {
        const edges = [node.minimum, node.maximum, 0, 1, -1].filter(edge => Number.isFinite(edge)
          && (node.type !== 'integer' || Number.isInteger(edge)) && !(edge < node.minimum || edge > node.maximum || edge <= node.exclusiveMinimum || edge >= node.exclusiveMaximum));
        if (edges.length) add(null, path, (_, nonce) => edges[nonce % edges.length]);
      }
      for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) if (Object.hasOwn(node, key)) {
        const sign = key.toLowerCase().includes('minimum') ? -1 : 1;
        add(key, path, (_, nonce) => node[key] + sign * Math.max(1, Math.abs(node[key])) * (1 + nonce % 1000));
      }
    }
    if (typeof value === 'string') {
      if (independent && !node.format && !node.pattern && (node.minLength ?? 0) < 1024) {
        const low = node.minLength ?? 0;
        add(null, path, (_, nonce) => '界'.repeat(nonce % 2 ? low : Math.min(node.maxLength ?? low + 8, low + 8)));
      }
      if (node.minLength > 0) add('minLength', path, () => '');
      if (node.pattern && !new RegExp(node.pattern, 'u').test('')) add('pattern', path, () => '');
    }
    if (Array.isArray(value)) {
      if (node.minItems > 0) add('minItems', path, () => []);
      if (node.maxItems < 128) add('maxItems', path, (_, nonce) => Array(node.maxItems + 1).fill(nonce));
      if (node.uniqueItems && value.length) add('uniqueItems', path, current => [...current, current[0]]);
      value.slice(0, 4).forEach((item, index) => walk(node.prefixItems?.[index] ?? node.items, item, [...path, index], id, depth + 1, independent));
    } else if (value !== null && typeof value === 'object') {
      for (const key of node.required ?? []) add('required', path, current => {
        delete current[key];
        return current;
      });
      if (node.additionalProperties === false && !node.patternProperties) add('additionalProperties', path, (current, nonce) => {
        current[`unexpected~/${nonce}`] = nonce;
        return current;
      });
      for (const [key, property] of Object.entries(node.properties ?? {})) {
        if (!Object.hasOwn(value, key)) continue;
        if (independent && !node.required?.includes(key) && Object.keys(value).length > (node.minProperties ?? 0)) add(null, path, current => {
          delete current[key];
          return current;
        });
        walk(property, value[key], [...path, key], id, depth + 1, independent);
      }
    }
  }
  walk(definition, sample, [], definition.$id, 0, true);
  return { groups, legal };
}

function reorder(value, rng) {
  if (Array.isArray(value)) return value.map(item => reorder(item, rng));
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  for (let index = entries.length - 1; index > 0; index--) {
    const next = rng.u32() % (index + 1);
    [entries[index], entries[next]] = [entries[next], entries[index]];
  }
  return Object.fromEntries(entries.map(([key, child]) => [key, reorder(child, rng)]));
}

for (const [id, definition] of documents) {
  test(`${id} accepts 16 seeded legal samples and rejects 128 distinct structural mutations`, () => {
    const validate = registry.getSchema(id);
    const rng = createNamedRng(20261207, id);
    const corpus = seeds.get(id);
    assert.ok(corpus?.length, `Missing positive seed for ${id}`);
    const variants = corpus.map(sample => mutations(definition, sample));
    for (let index = 0; index < 16; index++) {
      const which = rng.u32() % corpus.length;
      let legal = reorder(corpus[which], rng);
      const edits = variants[which].legal;
      if (edits.length) legal = edits[rng.u32() % edits.length](legal, rng.u32());
      if (id === 'time/fps.schema.json') legal = `${1 + rng.u32()}/1`;
      if (id === 'time/time-key.schema.json') legal = { frame: index, sub: index / 16 };
      assert.ok(validate(legal), `${id} legal sample ${index}`);
    }
    const seen = new Set();
    let tries = 0;
    while (seen.size < 128 && tries++ < 4096) {
      const which = rng.u32() % corpus.length;
      const { groups } = variants[which];
      const keywords = [...groups.keys()];
      const keyword = keywords[tries % keywords.length];
      const choices = groups.get(keyword);
      const mutated = choices[rng.u32() % choices.length](structuredClone(corpus[which]), rng.u32());
      const bytes = JSON.stringify(mutated);
      if (seen.has(bytes)) continue;
      seen.add(bytes);
      assert.equal(validate(mutated), false, `${id} accepted ${keyword} mutation ${tries}`);
      assert.ok(validate.errors.some(error => error.keyword === keyword), `${id} failed to diagnose ${keyword} mutation ${tries}`);
    }
    assert.equal(seen.size, 128);
  });
}
