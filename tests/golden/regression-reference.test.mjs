import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { loadReference, verify } from '../../tools/baseline/regression-reference.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const manifestName = 'docs/quality/three-regression-reference.json';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const source = readJson(path.join(root, manifestName));
const sha = raw => createHash('sha256').update(raw).digest('hex');
const byteView = view => Buffer.from(view.buffer, view.byteOffset, view.byteLength);

test('all archived bytes round-trip through the consumer API with their original layout and type', () => {
  const reference = loadReference();
  assert.deepEqual(verify(), { items: 31, compressedBytes: 1991980, rawBytes: 28704367 });
  for (const entry of source.entries) {
    const compressed = fs.readFileSync(path.join(root, source.store, entry.file));
    const original = brotliDecompressSync(compressed);
    const [scene, group, name] = entry.id.split('.');
    assert.equal(sha(compressed), entry.compressedSha256, entry.id);
    assert.equal(sha(original), entry.rawSha256, entry.id);
    let actual;
    if (entry.dtype === 'json-utf8') {
      actual = Buffer.from(JSON.stringify(reference[scene][group]));
    } else {
      const pixels = group === 'thumb' ? reference.toon.thumb[name] : reference[scene].frames[group][name];
      assert(entry.dtype === 'float16' ? pixels instanceof Uint16Array : Buffer.isBuffer(pixels), entry.id);
      assert.equal(pixels.length, entry.width * entry.height * entry.channels, entry.id);
      actual = byteView(pixels);
    }
    assert(actual.equals(original), entry.id);
  }
  assert.equal(Object.keys(reference.look.frames.base).length, 18);
  assert.equal(Object.keys(reference.toon.frames.idref).length, 4);
  assert.equal(reference.look.frames.base.id.length, 640 * 480 * 4);
});

test('material and WebGL shader inventories agree with the independent historical anchors', () => {
  const { toon, look } = loadReference();
  const toonAnchor = readJson(path.join(root, 'engine/shade/r187-toon-regression.golden.json'));
  const lookAnchor = readJson(path.join(root, 'engine/look/r187-look-regression.golden.json'));
  const materials = Object.entries(toon.materials.cases);
  assert.equal(materials.length, 16);
  for (const [name, sample] of materials) {
    const [vertex, fragment, depthVertex, depthFragment] = sample.stages.map(stage => toon.materials.sources[stage]);
    assert.equal(sha(JSON.stringify([vertex, fragment, sample.defines[0], depthVertex, depthFragment, sample.defines[1]])), toonAnchor.shaders[name].shaders, name);
    assert.equal(sha(JSON.stringify(sample.initial)), toonAnchor.shaders[name].uniforms, name);
  }
  assert.deepEqual(look.shaders.map(sha).sort(), lookAnchor.shaders);
  for (const [side, shaders, programs, uniforms] of [[toon, 23, 23, 1141], [look, 49, 36, 529]]) {
    assert.equal(side.shaders.length, shaders);
    assert.equal(side.programs.programs.length, programs);
    assert.equal(side.programs.programs.reduce((sum, program) => sum + program.uniforms.length, 0), uniforms);
  }
});

function fixture(context) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'r170-reference-'));
  context.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const manifestPath = path.join(temp, manifestName);
  const store = path.join(temp, source.store);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.cpSync(path.join(root, source.store), store, { recursive: true });
  const manifest = structuredClone(source);
  const save = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  save();
  return { manifest, store, manifestPath, save };
}

test('verify works in a standalone fixture with no engine, Three packages or browser installation', context => {
  const { manifestPath } = fixture(context);
  const standalone = path.resolve(path.dirname(manifestPath), '../..');
  const cli = 'tools/baseline/regression-reference.mjs';
  for (const file of [cli, 'tools/lib/cli.mjs']) {
    fs.mkdirSync(path.join(standalone, path.dirname(file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(standalone, file));
  }
  const result = execFileSync(process.execPath, [cli, 'verify'], { cwd: standalone, encoding: 'utf8' });
  assert.match(result, /31 items, 1991980 compressed bytes, 28704367 raw bytes/);
});

const rejects = (name, change, error) => test(name, context => {
  const sample = fixture(context);
  change(sample, sample.manifest.entries[0]);
  sample.save();
  assert.throws(() => loadReference(sample.manifestPath), error);
});

rejects('missing blob fails closed', ({ store }, entry) => fs.unlinkSync(path.join(store, entry.file)), /ENOENT/);
rejects('one changed compressed byte fails before decompression', ({ store }, entry) => {
  const file = path.join(store, entry.file), bytes = fs.readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(file, bytes);
}, /compressedSha256/);

for (const field of ['rawSha256', 'compressedSha256']) {
  rejects(`incorrect ${field} is rejected`, (sample, entry) => { entry[field] = '0'.repeat(64); }, new RegExp(field));
}
rejects('big-endian half-float declaration fails before loading', ({ manifest }) => {
  manifest.entries.find(entry => entry.id === 'look.base.id').endianness = 'BE';
}, /endianness/);
for (const [field, bad] of [['revision', '187'], ['threeVersion', '0.187.0'], ['sourceCommit', 'f'.repeat(40)], ['schema', 'unknown']]) {
  rejects(`incorrect ${field} is rejected`, ({ manifest }) => { manifest[field] = bad; }, new RegExp(field));
}
rejects('a different browser version cannot claim the same frozen capture', ({ manifest }) => {
  manifest.platform.chrome = '100.0.0.0';
}, /frozen r170 capture identity/);
for (const value of ['../escape.br', '/outside.br', '..\\other.br', '%2e%2e/escape.br']) {
  rejects(`blob path must match the registered basename (${value})`, (sample, entry) => { entry.file = value; }, /blob path/);
}
rejects('alternate store is rejected', ({ manifest }) => { manifest.store = '../outside'; }, /store path/);
rejects('a symlinked blob store cannot escape the fixture tree', ({ store }) => {
  const other = `${store}-other`;
  fs.renameSync(store, other);
  fs.symlinkSync(other, store, 'junction');
}, /symlinked blob directory/);
rejects('a symlinked blob is rejected (O_NOFOLLOW)', ({ store }, entry) => {
  const file = path.join(store, entry.file);
  const real = `${file}-real`;
  fs.writeFileSync(real, fs.readFileSync(file));
  fs.unlinkSync(file);
  fs.symlinkSync(real, file, 'file');
}, /ELOOP|symbolic|symlink|符号链接|非普通文件/i);
for (const [field, bad] of [['width', 320], ['channels', 3], ['dtype', 'float32'], ['byteLength', 100]]) {
  rejects(`wrong pixel ${field} cannot change the frame layout`, (sample, entry) => { entry[field] = bad; }, new RegExp(field));
}
rejects('dropping a required pass is rejected', ({ manifest }) => { manifest.entries.pop(); }, /complete inventory/);
rejects('duplicating a pass cannot satisfy the count', ({ manifest }) => { manifest.entries[1] = manifest.entries[0]; }, /complete inventory/);
rejects('missing metadata fails schema validation', (sample, entry) => { delete entry.compressedByteLength; }, /toon.base.color/);
rejects('compressed length has to match the file', (sample, entry) => { entry.compressedByteLength++; }, /blob type or size/);
rejects('an oversized blob is rejected before reading', ({ store }, entry) => {
  fs.appendFileSync(path.join(store, entry.file), Buffer.alloc(8));
}, /blob type or size/);
rejects('an oversized manifest is rejected before parsing', ({ manifest }) => {
  manifest._pad = 'x'.repeat(1_100_000);
}, /manifest size budget/);

function replaceCompressed(store, entry, bytes) {
  fs.writeFileSync(path.join(store, entry.file), bytes);
  entry.compressedByteLength = bytes.length;
  entry.compressedSha256 = sha(bytes);
}

rejects('invalid Brotli with matching compressed hash fails decompression', ({ store }, entry) => {
  replaceCompressed(store, entry, Buffer.alloc(10, 255));
}, /decompress|brotli|padding/i);
rejects('extra bytes after a valid Brotli stream are rejected', ({ store }, entry) => {
  replaceCompressed(store, entry, Buffer.concat([fs.readFileSync(path.join(store, entry.file)), Buffer.alloc(2)]));
}, /trailing Brotli|trailing data/i);
rejects('decompressed output cannot exceed the expected buffer', ({ store }, entry) => {
  replaceCompressed(store, entry, brotliCompressSync(Buffer.alloc(entry.byteLength + 1)));
}, /larger|length|size/i);
rejects('replacing a frame and both manifest hashes cannot substitute a candidate oracle', ({ store }, entry) => {
  const bytes = brotliDecompressSync(fs.readFileSync(path.join(store, entry.file)));
  bytes[0] ^= 1;
  entry.rawSha256 = sha(bytes);
  replaceCompressed(store, entry, brotliCompressSync(bytes));
}, /frozen r170 capture identity/);

test('a symlinked manifest is rejected (O_NOFOLLOW)', context => {
  const { manifestPath } = fixture(context);
  const real = `${manifestPath}-real`;
  fs.writeFileSync(real, fs.readFileSync(manifestPath));
  fs.unlinkSync(manifestPath);
  fs.symlinkSync(real, manifestPath, 'file');
  assert.throws(() => loadReference(manifestPath), /ELOOP|symbolic|symlink|符号链接|非普通文件/i);
});

test('a FIFO blob with no writer is rejected immediately (O_NONBLOCK)', { skip: process.platform === 'win32' && 'POSIX 才有 FIFO' }, context => {
  const sample = fixture(context);
  const file = path.join(sample.store, sample.manifest.entries[0].file);
  fs.rmSync(file);
  execFileSync('mkfifo', [file]);
  context.after(() => fs.rmSync(file, { force: true }));
  assert.throws(() => loadReference(sample.manifestPath), /非普通文件/);
});
