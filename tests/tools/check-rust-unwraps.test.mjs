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
  tokenizeRust,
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

test('P2-1 谓词精度：any(test, ...) / not(test) 不视为 test-only，仅可证的 test / all(test, ...) 才跳过', () => {
  const sample = `
#[cfg(any(test, unix))]
fn any_gated() {
    let _ = Some(1).unwrap();
}

#[cfg(all(test, unix))]
fn all_gated() {
    let _ = Some(2).unwrap();
}

#[cfg(not(test))]
fn not_gated() {
    let _ = Some(3).unwrap();
}

pub fn prod(x: Option<i32>) -> i32 {
    x.unwrap()
}
`;
  const hits = findProductionUnwrapsInSource(sample);
  assert.equal(hits.length, 3, JSON.stringify(hits));
  assert.deepEqual(hits.map(h => h.line), [4, 14, 18]);
});

test('P2-2 逗号边界：#[cfg(test)] 修饰的 struct 字段 / enum variant / match arm 以顶层逗号终止，不吞后续生产代码', () => {
  const sample = `
struct S {
    #[cfg(test)]
    test_field: Option<u32>,
    prod_field: Option<u32>,
}

enum E {
    #[cfg(test)]
    TestVariant(u32),
    ProdVariant(u32),
}

pub fn choose(x: Option<u32>) -> u32 {
    match x {
        #[cfg(test)]
        Some(v) => v,
        None => x.unwrap(),
    }
}
`;
  const hits = findProductionUnwrapsInSource(sample);
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.deepEqual(hits.map(h => h.line), [18]);
});

test('泛型函数头中的逗号属于测试函数，生产泛型函数照常检查', () => {
  const source = `#[cfg(test)] fn helper<T: Into<Result<U, V>>, U, V>(x: Option<T>) { x.unwrap(); }
fn prod<T, U>(x: Option<T>) { x.unwrap(); }`;
  assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }]);
});

test('结构体解构后的分支体仍在测试属性范围内，下一条生产分支可见', () => {
  const source = `fn f(s: S) { match s {
    #[cfg(test)] S { v } => v.unwrap(),
    S { v } => v.unwrap(),
  } }`;
  assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 3 }]);
});

test('测试语句或声明闭合后独立的生产 if 必须可见', () => {
  for (const item of ['{ Some(1).unwrap(); }', 'fn helper() {}', 'if ready { Some(1).unwrap(); }']) {
    const source = `fn f() { #[cfg(test)] ${item}\nif cond { x.unwrap(); } }`;
    assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], item);
  }
  const arms = `match s { #[cfg(test)] S { v } | T { v } if ready => v.unwrap(),\n_ => x.unwrap() }`;
  assert.deepEqual(findProductionUnwrapsInSource(arms), [{ line: 2 }]);
});

test('宏参数内的内部属性保持后续生产代码可见', () => {
  for (const text of ['stringify!(#![cfg(test)])', 'stringify![{ #![cfg(test)] }]', 'stringify!{#![cfg(test)]}']) {
    const source = `fn f() { let _text = ${text};\nlet _v = Some(42).unwrap(); }`;
    assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], text);
  }
  assert.deepEqual(findProductionUnwrapsInSource('#![allow(dead_code)] #![cfg(test)] fn f() { x.unwrap(); }'), []);
});

test('声明头中的位移、泛型逗号和 where 子句均保留整项边界', () => {
  const items = [
    'fn helper<const N: usize = 1 << 2>() { x.unwrap(); }',
    'fn helper<const FLAG: bool = { 1 <= 2 }>() { x.unwrap(); }',
    'fn helper() -> Result<i32, i32> { x.unwrap() }',
    'impl<T, U> Foo<T, U> { fn f() { x.unwrap(); } }',
    'pub async fn helper<T>() where T: Into<Result<i32, i32>> { x.unwrap(); }',
  ];
  for (const item of items) {
    const source = `#[cfg(test)] ${item}\nfn prod() { x.unwrap(); }`;
    assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], item);
  }
});

test('元组结构体与变体的裸函数指针字段止于字段逗号', () => {
  for (const field of ['fn()', 'unsafe fn()', 'extern "C" fn()']) {
    const fields = `#[cfg(test)] ${field},\n [u8; Some(2usize).unwrap()]`;
    for (const source of [`struct S(${fields});`, `enum E { V(${fields}) }`]) {
      assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], source);
    }
  }
});

test('解构分支守卫中的 turbofish 逗号保留分支体边界', () => {
  const source = `match s { #[cfg(test)] S { v } if yes::<u8, Option<u16>>() => { v.unwrap(); }
    _ => y.unwrap() }`;
  assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }]);
});

test('vec! 的块表达式接受内属性，生产元素继续扫描', () => {
  const source = `vec![{ #![cfg(test)] x.unwrap() },
    { y.unwrap() }]`;
  assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }]);
});

test('逗号分隔的异步块保留后续生产元素', () => {
  const source = 'let pair = (#[cfg(test)] async move { x.unwrap() },\ny.unwrap());';
  assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }]);
});

test('原始标识符作为字段、简写值或参数时在列表逗号处终止', () => {
  for (const name of ['type', 'mod', 'pub', 'async', 'fn', 'const', 'unsafe', 'if', 'where', 'match']) {
    const [raw, plain] = tokenizeRust(`r#${name} ${name}`);
    assert.equal(raw.value, plain.value);
    assert.ok(raw.raw && !plain.raw);
    const source = `struct S { #[cfg(test)] r#${name}: u8,\n size: [u8; Some(2usize).unwrap()] }`;
    assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], source);
  }
  for (const source of [
    'S { #[cfg(test)] r#type: Some(1),\n prod: Some(2).unwrap() }',
    'S { #[cfg(test)] r#type,\n prod: Some(2).unwrap() }',
    'foo(#[cfg(test)] r#type,\n Some(2).unwrap())',
    '(#[cfg(test)] r#mod,\n Some(2).unwrap())',
  ]) assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], source);
  assert.deepEqual(findProductionUnwrapsInSource('x.r#unwrap()'), [{ line: 1 }]);
});

test('异步表达式、宏参数中的函数项和泛型中的 const 块有独立边界', () => {
  for (const source of [
    '(#[cfg(test)] async || x.unwrap(),\n y.unwrap())',
    '(#[cfg(test)] async || { x.unwrap() },\n y.unwrap())',
    'my_macro!(#[cfg(test)] fn foo() {},\n y.unwrap())',
    '#[cfg(test)] async unsafe fn foo<T, U>() { x.unwrap(); }\nfn g() { y.unwrap(); }',
    '#[cfg(test)] async unsafe extern "C" fn foo<T, U>() { x.unwrap(); }\nfn g() { y.unwrap(); }',
    '#[cfg(test)] fn foo<T>() where T: Trait<{1}, {2}> { x.unwrap(); }\nfn g() { y.unwrap(); }',
  ]) assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], source);
});

test('宏调用和宏定义的所有嵌套分隔符均保留内部属性后的 token', () => {
  const expansion = 'macro_rules! id { ({ #![cfg(test)] $v:expr }) => { $v }; }\nfn prod() -> i32 { id! { { #![cfg(test)] Some(1).unwrap() } } }';
  assert.deepEqual(findProductionUnwrapsInSource(expansion), [{ line: 2 }]);
  for (const source of [
    'stringify!({ #![cfg(test)] x.unwrap() })',
    'my_mac![{ #![cfg(test)] x.unwrap() }]',
    'my_mac!({ { #![cfg(test)] x.unwrap() } })',
    '宏!{ { #![cfg(test)] x.unwrap() } }',
    'macro_rules! m { () => {{ #![cfg(test)] x.unwrap() }} }',
    'macro_rules! r#mod [ () => {{ #![cfg(test)] x.unwrap() }} ];',
    'macro_rules! m ( () => {{ #![cfg(test)] x.unwrap() }} );',
  ]) assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 1 }], source);
});

test('真实花括号拥有独立的内属性起始位置和闭合位置', () => {
  const module = 'mod m { /* before */ #![allow(dead_code)] #![cfg(test)] fn h() { Some(1).unwrap(); } }';
  for (const source of [`fn f() { let _ = ({ ${module} }); }`, `fn f() { f({ ${module} }); }`, `fn f() { let _ = [{ ${module} }]; }`]) {
    assert.deepEqual(findProductionUnwrapsInSource(source), [], source);
  }
  for (const source of [
    'fn f() { let _ = ({ #![cfg(test)] Some(1).unwrap() });\nlet _ = Some(2).unwrap(); }',
    'fn f() { let _ = 0;\n#![cfg(test)] Some(2).unwrap(); }',
    'fn f() { return !{ #![cfg(test)] x.unwrap() }; }\nfn g() { y.unwrap(); }',
    'fn f() { r#return!{ #![cfg(test)]\n x.unwrap() } }',
  ]) assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }], source);
});

test('内部 cfg 属性作用于整文件或当前模块，包括其中的嵌套项', () => {
  const body = 'mod sub { fn a() { Some(1).unwrap(); } } fn b() { Some(2).unwrap(); }';
  assert.deepEqual(findProductionUnwrapsInSource(`#![cfg(test)] ${body}`), []);
  const source = `mod tests { #![cfg(test)] ${body} }\nmod prod { #![cfg(not(test))] ${body} }`;
  assert.deepEqual(findProductionUnwrapsInSource(source), [{ line: 2 }, { line: 2 }]);
});

test('P1-1 无尾随逗号末项：#[cfg(test)] 末项遇到外层 } ) ] 时不消耗、深度不变负，后续生产 .unwrap() 100% 检出', () => {
  const tail = `
pub fn after(x: Option<i32>) -> i32 {
    Some(42).unwrap()
}
`;
  // [源码, 其后生产 .unwrap() 的行号]：末项均无尾随逗号，test-only item 以外层闭合符收尾。
  const cases = [
    // 结构字面量末字段（真仓 gpu.rs:2123 的形态，外层 }）
    [`pub fn build() -> Result<Gpu, E> {
    Ok(Gpu { a: 1, b: 2, #[cfg(test)] keep_blases: false })
}
`, 6],
    // struct 末字段（外层 }）
    [`pub struct S {
    a: u32,
    #[cfg(test)] last: u32
}
`, 7],
    // match 末分支（外层 }）
    [`pub fn choose(x: Option<u32>) -> u32 {
    match x {
        Some(v) => v,
        #[cfg(test)] None => 0
    }
}
`, 9],
    // 数组末元素（外层 ]）
    [`pub const A: [u32; 2] = [1, #[cfg(test)] 2];
`, 4],
    // 元组 struct 末字段（外层 )）
    [`pub struct T(u32, #[cfg(test)] u32);
`, 4],
  ];
  let detected = 0;
  for (const [src, line] of cases) {
    const hits = findProductionUnwrapsInSource(src + tail);
    // 只命中 tail 里的那 1 处生产 .unwrap()：test-only 末项自身被跳过，其后的生产代码不再被吞。
    assert.deepEqual(hits.map(h => h.line), [line], src);
    detected += hits.length;
  }
  assert.equal(detected, cases.length);
});

test("P1-2 字符字面量：'\\'' 与非 BMP '😀' 不再遗留孤立 '，后续生产 .unwrap() 100% 检出", () => {
  // 词法层：'\'' 整体归为一个 char token，不产生孤立 sym '
  const tokens = tokenizeRust("let ch = '\\'';");
  assert.equal(tokens.filter(t => t.kind === 'sym' && t.value === "'").length, 0);
  assert.deepEqual(tokens.map(t => `${t.kind}:${t.value}`), ['ident:let', 'ident:ch', 'sym:=', "char:''", 'sym:;']);
  assert.equal(tokenizeRust("let e = '😀';").some(t => t.kind === 'sym' && t.value === "'"), false);
  // 生命周期不受影响：'a 仍是 lifetime，不会被当成字符字面量
  assert.deepEqual(tokenizeRust("fn f<'a>(s: &'a str) {}").filter(t => t.kind === 'lifetime' || t.kind === 'char').map(t => t.value), ["'a", "'a"]);

  const tail = `
pub fn after(x: Option<i32>) -> i32 {
    x.unwrap()
}
`;
  // [源码, 其后生产 .unwrap() 的行号]：孤立 ' 会与下一个 ' 错配，把 " 当成未闭合字符串起点而吞掉后续全部 .unwrap()
  const cases = [
    [`const Q: [char; 2] = ['\\'','"'];\n`, 4],
    [`pub fn is_quote(c: char) -> bool {
    matches!(c, '\\''|'"')
}
`, 6],
    [`const E: [char; 2] = ['😀','"'];\n`, 4],
  ];
  let detected = 0;
  for (const [src, line] of cases) {
    const hits = findProductionUnwrapsInSource(src + tail);
    assert.deepEqual(hits.map(h => h.line), [line], src);
    detected += hits.length;
  }
  assert.equal(detected, cases.length);
});

test('P2-3 Fail-Closed：--root / --roots 指向不存在或非目录路径时显式报错且非零退出', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-rust-unwrap-root-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 仓库根不存在
  const missing = path.join(dir, 'does-not-exist');
  assert.throws(() => scanRustUnwraps({ root: missing }), /不存在/);

  // 仓库根是文件而非目录
  const aFile = path.join(dir, 'root.txt');
  fs.writeFileSync(aFile, 'not a dir', 'utf8');
  assert.throws(() => scanRustUnwraps({ root: aFile }), /不是目录/);

  // --roots 中某个目录不存在（或不是目录）
  const scanDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(scanDir, 'packages/forma/crates/demo/src'), { recursive: true });
  fs.writeFileSync(path.join(scanDir, 'packages/forma/crates/demo/src/lib.rs'), 'pub fn ok(x: Option<i32>) -> i32 { x.unwrap_or(0) }\n', 'utf8');
  assert.throws(() => scanRustUnwraps({ root: scanDir, roots: ['packages/forma', 'missing-dir'] }), /不存在/);

  // CLI 契约：不存在的 --root 非零退出（usage.bad-root → 2），绝不静默返回 0
  const cli = spawnSync(process.execPath, [CLI, '--root', missing, '--zero', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 2, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /不存在/);
});

test('P2-4 Fail-Closed：baseline 条目值必须为有限非负整数，拒绝字符串 / NaN / 负数 / 小数 / 对象', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-rust-unwrap-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  write('packages/forma/crates/demo/src/lib.rs', 'pub fn f(x: Option<i32>) -> i32 { x.unwrap() }\n');
  write('beiming/sources/core/path/src/ok.rs', 'pub fn g(x: Option<i32>) -> i32 { x.unwrap_or(0) }\n');

  for (const bad of ['2', NaN, -1, 1.5, { n: 1 }, Infinity]) {
    const baseline = { files: { 'packages/forma/crates/demo/src/lib.rs': bad } };
    assert.throws(() => scanRustUnwraps({ root: dir, baseline }), /非负整数/);
  }

  // 顶层 baseline 不是对象也要 Fail-Closed
  assert.throws(() => scanRustUnwraps({ root: dir, baseline: [] }), /须为对象/);
  assert.throws(() => scanRustUnwraps({ root: dir, baseline: 'nope' }), /须为对象/);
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

test('CLI 契约：--help 与 --zero --json 门禁（合规 fixture 退 0，违规 fixture 退 4）', t => {
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);

  // 当前 origin/main 尚未清零既有 Rust 违例，故 CLI 门禁只在合规/违规 fixture 上校验契约，
  // 不对真实仓库断言 totalUnwraps === 0（详见任务 Guarantee：仅校验扫描逻辑与合规 fixture）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-rust-unwrap-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };

  // 合规 fixture：生产路径无 .unwrap()，tests/ 被跳过 → 门禁退 0。
  // 默认扫描根之一 beiming/sources/core/path/src 也必须存在（Fail-Closed：根目录缺失会报错），此处建空目录。
  write('packages/forma/crates/demo/src/lib.rs', 'pub fn ok(x: Option<i32>) -> i32 { x.unwrap_or(0) }\n');
  write('packages/forma/crates/demo/tests/skip.rs', 'fn t() { Some(1).unwrap(); }\n');
  fs.mkdirSync(path.join(dir, 'beiming/sources/core/path/src'), { recursive: true });
  const zero = spawnSync(process.execPath, [CLI, '--root', dir, '--zero', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(zero.status, 0, zero.stdout + zero.stderr);
  const env = JSON.parse(zero.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, true);
  assert.equal(env.data.totalFiles, 1);
  assert.equal(env.data.totalUnwraps, 0);

  // 违规 fixture：生产路径出现 .unwrap() → --zero 门禁退 4（CLI Exit Contract）
  write('packages/forma/crates/demo/src/lib.rs', 'pub fn bad(x: Option<i32>) -> i32 { x.unwrap() }\n');
  const bad = spawnSync(process.execPath, [CLI, '--root', dir, '--zero', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 4, bad.stdout + bad.stderr);
  const badEnv = JSON.parse(bad.stdout);
  assert.equal(badEnv.exitCode, 4);
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.error.code, 'contract.rust-unwraps');
});
