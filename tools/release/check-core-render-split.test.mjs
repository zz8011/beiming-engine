// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCoreRenderSplit } from '../release/check-core-render-split.mjs';

function makeCargo(extra = '') {
  return `[package]
name = "beiming-core-path"
version = "0.1.0"
edition = "2021"

[[bin]]
name = "core-render"
path = "src/main.rs"

[dependencies]
wgpu = "30"
serde = { version = "1", features = ["derive"] }

[target.'cfg(not(target_arch = "wasm32"))'.dependencies]
pollster = "0.4"
oidn = { version = "2.5", optional = true }
rquickjs = { version = "0.12", optional = true }
base64 = { version = "0.23", optional = true }

[dev-dependencies]
base64 = "0.23"

[features]
default = []
script-runtime = ["dep:rquickjs", "dep:base64"]
oidn = ["dep:oidn"]
${extra}`;
}

function setup(tmp, { cargoExtra = '', src = 'fn main() {}' } = {}) {
  const srcDir = path.join(tmp, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'Cargo.toml'), makeCargo(cargoExtra));
  fs.writeFileSync(path.join(srcDir, 'lib.rs'), src);
  return { cargo: path.join(tmp, 'Cargo.toml'), srcDir };
}

function assertFail(result, includes) {
  assert.equal(result.ok, false);
  const text = result.errors.join('\n');
  assert.ok(text.includes(includes), `期望错误包含 "${includes}"，实际：${text}`);
}

test('通过：纯数据默认构建、可选脚本引擎、无仓外路径、无非测试 unwrap', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-ok-'));
  const { cargo, srcDir } = setup(tmp);
  const r = checkCoreRenderSplit(cargo, srcDir);
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.equal(r.checks.defaultFeatures.ok, true);
  assert.equal(r.checks.productionDeps.ok, true);
  assert.equal(r.checks.pathDeps.ok, true);
  assert.equal(r.checks.unwraps.ok, true);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('拦截：默认 feature 含 script-runtime', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-feat-'));
  const { cargo, srcDir } = setup(tmp, { cargoExtra: 'default = ["script-runtime"]\n' });
  const r = checkCoreRenderSplit(cargo, srcDir);
  assertFail(r, 'default features');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('拦截：生产依赖含非可选 rquickjs / base64 / web-time', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-dep-'));
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'Cargo.toml'), `[package]
name = "x"
version = "0.1.0"
edition = "2021"
[dependencies]
rquickjs = "0.12"
base64 = "0.23"
web-time = "1"
[features]
default = []
`);
  fs.writeFileSync(path.join(tmp, 'src', 'lib.rs'), 'fn main() {}');
  const r = checkCoreRenderSplit(path.join(tmp, 'Cargo.toml'), path.join(tmp, 'src'));
  assert.equal(r.ok, false);
  const text = r.errors.join('\n');
  assert.ok(text.includes('rquickjs') && text.includes('base64') && text.includes('web-time'), text);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('拦截：仓外相对 path 依赖', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-path-'));
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'Cargo.toml'), `[package]
name = "x"
version = "0.1.0"
edition = "2021"
[dependencies]
foo = { path = "../.." }
[features]
default = []
`);
  fs.writeFileSync(path.join(tmp, 'src', 'lib.rs'), 'fn main() {}');
  const r = checkCoreRenderSplit(path.join(tmp, 'Cargo.toml'), path.join(tmp, 'src'));
  assertFail(r, 'path = ../..');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('拦截：非测试 .unwrap()', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-unwrap-'));
  const src = `fn risky() { let x: Option<i32> = Some(1); x.unwrap(); }
#[cfg(test)] mod tests { #[test] fn ok() { let y = Some(2); y.unwrap(); } }`;
  const { cargo, srcDir } = setup(tmp, { src });
  const r = checkCoreRenderSplit(cargo, srcDir);
  assertFail(r, 'risky');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('拦截：同行 { .unwrap() } 在弹出块前命中', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-unwrap-inline-'));
  const src = `fn inline() { Some(1).unwrap(); }`;
  const { cargo, srcDir } = setup(tmp, { src });
  const r = checkCoreRenderSplit(cargo, srcDir);
  assertFail(r, 'inline');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('放行：注释与字符串中的 .unwrap() 不误报', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-unwrap-fake-'));
  const src = `fn clean() {
    // x.unwrap();
    let s = "foo.unwrap()";
    let raw = r#"bar.unwrap()"#;
    let c = '.';
  }`;
  const { cargo, srcDir } = setup(tmp, { src });
  const r = checkCoreRenderSplit(cargo, srcDir);
  assert.equal(r.ok, true, r.errors.join('\n'));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('放行：#[cfg(test)] mod tests; 不污染后续代码', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-unwrap-modsemi-'));
  const src = `#[cfg(test)] mod tests;
fn prod() { Some(1).unwrap(); }`;
  const { cargo, srcDir } = setup(tmp, { src });
  const r = checkCoreRenderSplit(cargo, srcDir);
  assertFail(r, 'prod');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('拦截：多行非测试块中的 .unwrap()', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-unwrap-multiline-'));
  const src = `fn multiline() {
    let x = Some(1);
    x /* multiline */ .unwrap();
}`;
  const { cargo, srcDir } = setup(tmp, { src });
  const r = checkCoreRenderSplit(cargo, srcDir);
  assertFail(r, 'multiline');
  fs.rmSync(tmp, { recursive: true, force: true });
});
