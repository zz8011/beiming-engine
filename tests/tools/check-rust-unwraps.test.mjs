import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findProductionUnwrapsInSource,
  scanRustUnwraps,
} from '../../tools/check-rust-unwraps.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'check-rust-unwraps.mjs');

test('Rust 词法与花括号扫描：跳过注释、字符串、原始字符串与 #[cfg(test)]，精确计数生产 .unwrap()', () => {
  const sample = `
// x.unwrap() in line comment
/* nested /* a.unwrap() */ b.unwrap() */
pub fn prod<'a>(s: &'a str, opt: Option<i32>) -> i32 {
    let lit = "not.unwrap()";
    let raw = r#"also.unwrap() "#;
    let bytes = br##"still.unwrap()"##;
    let ch = '\\'';
    let safe = opt.unwrap_or(0) + opt.unwrap_or_else(|| 1) + opt.unwrap_or_default();
    let bad1 = opt.unwrap();
    #[cfg(not(test))]
    let bad2 = Some(safe).unwrap();
    let _ = (lit, raw, bytes, ch, s);
    bad1 + bad2
}

#[cfg(test)]
#[allow(dead_code)]
mod tests {
    use super::*;
    #[test]
    fn it_works() {
        let _ = Some(1).unwrap();
        let _ = Some(2).unwrap();
    }
}

#[cfg(all(unix, test))]
fn test_helper() {
    let _ = Some(3).unwrap();
}

#[test]
fn standalone_unit_test() {
    let _ = Some(4).unwrap();
}

pub fn after_tests(x: Option<i32>) -> i32 {
    x.unwrap()
}
`;
  const hits = findProductionUnwrapsInSource(sample);
  assert.equal(hits.length, 3, JSON.stringify(hits));
  assert.deepEqual(hits.map(h => h.line), [10, 12, 39]);
});

test('目录过滤、--zero 与 --baseline 只减不增门禁（含过期基线报错）', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-rust-unwrap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };

  write('packages/forma/crates/demo/src/lib.rs', 'pub fn f(x: Option<i32>) -> i32 { x.unwrap() }\n');
  write('packages/forma/crates/demo/tests/integration.rs', 'fn t() { Some(1).unwrap(); }\n');
  write('packages/forma/crates/demo/benches/bench.rs', 'fn b() { Some(1).unwrap(); }\n');
  write('packages/forma/crates/demo/examples/ex.rs', 'fn e() { Some(1).unwrap(); }\n');
  write('beiming/sources/core/path/src/ok.rs', 'pub fn g(x: Option<i32>) -> i32 { x.unwrap_or(0) }\n');

  const scan = scanRustUnwraps({ root: dir });
  assert.equal(scan.ok, true);
  assert.equal(scan.totalFiles, 2);
  assert.equal(scan.totalUnwraps, 1);
  assert.deepEqual(Object.keys(scan.byFile), ['packages/forma/crates/demo/src/lib.rs']);

  // --zero 门禁：存在 1 处生产 .unwrap() 必退 4
  const zeroScan = scanRustUnwraps({ root: dir, zero: true });
  assert.equal(zeroScan.ok, false);
  assert.equal(zeroScan.violations[0].kind, 'nonzero-unwrap');

  // 基线匹配 -> 通过
  const exactBaseline = { files: { 'packages/forma/crates/demo/src/lib.rs': 1 } };
  assert.equal(scanRustUnwraps({ root: dir, baseline: exactBaseline }).ok, true);

  // 基线超限 -> 失败
  const lowerBaseline = { files: { 'packages/forma/crates/demo/src/lib.rs': 0 } };
  const exceeded = scanRustUnwraps({ root: dir, baseline: lowerBaseline });
  assert.equal(exceeded.ok, false);
  assert.equal(exceeded.violations[0].kind, 'baseline-exceeded');

  // 基线过期 -> 失败
  const staleBaseline = { files: { 'packages/forma/crates/demo/src/lib.rs': 2 } };
  const stale = scanRustUnwraps({ root: dir, baseline: staleBaseline });
  assert.equal(stale.ok, false);
  assert.equal(stale.violations[0].kind, 'stale-baseline');
});

test('CLI 契约与真实仓库零 unwrap 门禁（--help / --zero --json）', () => {
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);

  const run = spawnSync(process.execPath, [CLI, '--zero', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const env = JSON.parse(run.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, true);
  assert.ok(env.data.totalFiles > 0);
  assert.equal(env.data.totalUnwraps, 0);
});
