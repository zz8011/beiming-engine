import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const read = file => JSON.parse(readFileSync(file, 'utf8'));

export function counterexample(dir, entry) {
  const filename = name => typeof name === 'string' && name.endsWith('.json') && !name.includes('\\') && basename(name) === name;
  if (!filename(entry.file)) throw new Error(`Invalid counterexample name ${entry.file}`);
  const edits = entry.edits ?? [];
  if (!Array.isArray(edits)) throw new Error(`Invalid edits in ${entry.file}`);
  if (!entry.seed) return structuredClone(read(join(dir, 'counterexamples', entry.file)));
  if (!filename(entry.seed)) throw new Error(`Invalid sample name ${entry.seed}`);
  const sample = structuredClone(read(join(dir, 'examples', entry.seed)));
  for (const [path, ...replacement] of edits) {
    if (!Array.isArray(path) || !path.length || replacement.length > 1 || !path.every(key => typeof key === 'string' || (Number.isSafeInteger(key) && key >= 0))) throw new Error('Invalid sample edit');
    let parent = sample;
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(parent, key)) throw new Error(`Missing sample path ${path}`);
      parent = parent[key];
    }
    const key = path.at(-1);
    if (replacement.length) {
      Object.defineProperty(parent, key, { value: structuredClone(replacement[0]), writable: true, enumerable: true, configurable: true });
    } else {
      if (!Object.hasOwn(parent, key)) throw new Error(`Missing sample path ${path}`);
      if (Array.isArray(parent)) parent.splice(key, 1);
      else delete parent[key];
    }
  }
  return sample;
}
