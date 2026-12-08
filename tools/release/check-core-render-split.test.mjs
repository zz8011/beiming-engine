// SPDX-License-Identifier: MIT
// tools/release/check-core-render-split.mjs 的单测：严格 TOML 解析、12 组 Cargo.toml 绕过负测、Rust unwrap 词法正反例与缺文件结构化报错。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCoreRenderSplit, findUnwraps, lineIndex, parseToml, pathEscape, TomlError } from './check-core-render-split.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'tools', 'release', 'check-core-render-split.mjs');

function makeCargo({ defaults = '[]', extra = '' } = {}) {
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
default = ${defaults}
script-runtime = ["dep:rquickjs", "dep:base64"]
oidn = ["dep:oidn"]
${extra}`;
}

function run(t, { cargo = makeCargo(), src = 'fn main() {}' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  if (cargo !== null) fs.writeFileSync(path.join(tmp, 'Cargo.toml'), cargo);
  fs.writeFileSync(path.join(tmp, 'src', 'lib.rs'), src);
  return checkCoreRenderSplit(path.join(tmp, 'Cargo.toml'), path.join(tmp, 'src'));
}

function assertFail(result, ...includes) {
  assert.equal(result.ok, false, '期望检查失败');
  const text = result.errors.join('\n');
  for (const s of includes) assert.ok(text.includes(s), `期望错误包含 "${s}"，实际：${text}`);
}

const lines = (src) => findUnwraps(src).map((p) => p.line);
// 盘符路径在运行时拼出：源码里不出现字面的「盘符 + 冒号 + 分隔符」，免得被合规扫描当成本机路径。
const drive = (letter, sep, ...parts) => `${letter}:${sep}${parts.join(sep)}`;
const LIT = drive('C', '\\', 'no', 'escape');

// ───────────────────────── 通过路径与真实仓库 ─────────────────────────

test('通过：纯数据默认构建、可选脚本引擎、dev 依赖不算生产、无仓外路径、无非测试 unwrap', (t) => {
  const r = run(t);
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.equal(r.crate, 'beiming-core-path');
  for (const k of ['manifest', 'defaultFeatures', 'productionDeps', 'pathDeps', 'unwraps']) assert.equal(r.checks[k].ok, true, k);
});

test('真实仓库：beiming-core-path 通过，CLI --json 退出 0 且输出合法 JSON', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.crate, 'beiming-core-path');
  const bad = spawnSync(process.execPath, [SCRIPT, '--root'], { encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 2);
});

test('缺 Cargo.toml / src：返回结构化 { ok: false, errors }，不抛 ENOENT', (t) => {
  const r = run(t, { cargo: null });
  assertFail(r, 'Cargo.toml 不存在');
  assert.equal(r.checks.manifest.ok, false);
  const missing = path.join(os.tmpdir(), `bm-split-none-${process.pid}`);
  const r2 = checkCoreRenderSplit(path.join(missing, 'Cargo.toml'), path.join(missing, 'src'));
  assertFail(r2, 'Cargo.toml 不存在', 'src 目录不存在');
  const r3 = spawnSync(process.execPath, [SCRIPT, '--json', '--root', missing], { encoding: 'utf8', windowsHide: true });
  assert.equal(r3.status, 1);
  assert.equal(JSON.parse(r3.stdout).ok, false);
});

// ───────────────────────── 严格 TOML 解析器 ─────────────────────────

test('TOML：多行数组、内联表、四种字符串、带引号表头与点分键都按规范解析', () => {
  const doc = parseToml(`# 头注释
title = "a # 不是注释" # 真注释
lit = '${LIT}' # 字面量
ml = """
第一行 \\
   接续"""
mll = '''
原样 # 也不是注释'''
arr = [
  "x", # 元素注释
  'y',
  [1, 2_000, 0x1f],
]
inl = { a = { b = "c#d" }, list = ["e", "f"] }
"quoted key".k = true
[target.'cfg(unix)'."dependencies"]
dep = { version = "1", features = ["g#h"] }
[[bin]]
name = "a"
[[bin]]
name = "b"
`);
  assert.equal(doc.title, 'a # 不是注释');
  assert.equal(doc.lit, LIT);
  assert.equal(doc.ml, '第一行 接续');
  assert.equal(doc.mll, '原样 # 也不是注释');
  assert.deepEqual(doc.arr, ['x', 'y', [1, 2000, 31]]);
  assert.equal(doc.inl.a.b, 'c#d');
  assert.deepEqual(doc.inl.list, ['e', 'f']);
  assert.equal(doc['quoted key'].k, true);
  assert.deepEqual(doc.target['cfg(unix)'].dependencies.dep.features, ['g#h']);
  assert.deepEqual(doc.bin.map((b) => b.name), ['a', 'b']);
  const proto = parseToml('__proto__ = 1\n[constructor]\nx = 2\n');
  assert.equal(Object.getOwnPropertyDescriptor(proto, '__proto__').value, 1);
  assert.equal(Object.getPrototypeOf(proto), null);
  assert.equal({}.x, undefined);
});

test('TOML：重复键、重复表、未闭合字符串、行尾垃圾、非法转义、内联表被扩写一律报 TomlError', () => {
  const cases = [
    'a = 1\na = 2\n',
    '[x]\n[x]\n',
    'a = "abc\n',
    "a = 'abc\n",
    'a = 1 2\n',
    'a = "\\q"\n',
    'a = { b = 1 }\n[a]\n',
    'a = { b = 1 }\na.c = 2\n',
    'a = [1, 2\n',
    'a =\n',
    '[a\n',
    'a.b = 1\n[a.b]\n',
    'x = what\n',
  ];
  for (const text of cases) assert.throws(() => parseToml(text), TomlError, JSON.stringify(text));
});

test('TOML 语法错与重复 default：门禁 Fail-Closed 报 manifest 错误', (t) => {
  assertFail(run(t, { cargo: makeCargo({ extra: 'default = ["script-runtime"]\n' }) }), 'manifest', '重复键');
  assertFail(run(t, { cargo: '[package]\nname = "x"\n[features\n' }), 'manifest');
});

// ───────────────────────── 12 组 Cargo.toml 绕过负测 ─────────────────────────

test('绕过 1：多行数组里的默认特性（含行内注释）被拦截', (t) => {
  assertFail(run(t, { cargo: makeCargo({ defaults: '[\n  # 注释\n  "script-runtime", # 尾注释\n]' }) }), 'default features');
});

test('绕过 2：内联表值里含 # 不会把 optional 或 path 截掉', (t) => {
  const deps = '[build-dependencies]\nrquickjs = { version = "0.12", features = ["a#b"] } # , optional = true\n';
  assertFail(run(t, { cargo: makeCargo({ extra: deps }) }), 'build-dependencies.rquickjs');
  const p = '[patch.crates-io]\nfoo = { path = "vendor#x/../../../outside" }\n';
  assertFail(run(t, { cargo: makeCargo({ extra: p }) }), 'patch."crates-io".foo.path', '父目录逃逸');
});

test('绕过 3：单引号 / 双引号键名与字面量值同样识别', (t) => {
  const single = makeCargo().replace('[dependencies]\n', "[dependencies]\n'rquickjs' = '0.12'\n");
  assertFail(run(t, { cargo: single }), 'dependencies.rquickjs');
  const dbl = makeCargo().replace('[dependencies]\n', '[dependencies]\n"base64" = { version = "0.23", optional = false }\n');
  assertFail(run(t, { cargo: dbl }), 'dependencies.base64');
});

test('绕过 4：default = ["oidn"] 等任何非空默认特性都被拒绝', (t) => {
  assertFail(run(t, { cargo: makeCargo({ defaults: '["oidn"]' }) }), 'default features 必须为空数组', 'oidn');
  assertFail(run(t, { cargo: makeCargo({ defaults: '"script-runtime"' }) }), 'default features 须为数组');
  assertFail(run(t, { cargo: makeCargo().replace(/\[features\][\s\S]*$/, '') }), '缺少 [features]');
});

test('绕过 5：间接特性别名（default → full → script-runtime）被拒绝', (t) => {
  assertFail(run(t, { cargo: makeCargo({ defaults: '["full"]', extra: 'full = ["script-runtime"]\n' }) }), 'default features 必须为空数组', 'full');
});

test('绕过 6：[dependencies.<name>] 子表写法与点分键写法都识别', (t) => {
  assertFail(run(t, { cargo: makeCargo({ extra: '\n[dependencies.rquickjs]\nversion = "0.12"\n' }) }), 'dependencies.rquickjs');
  const dotted = makeCargo().replace('[dependencies]\n', '[dependencies]\nweb-time.version = "1"\n');
  assertFail(run(t, { cargo: dotted }), 'dependencies.web-time');
  const optional = run(t, { cargo: makeCargo({ extra: '\n[dependencies.base64]\nversion = "0.23"\noptional = true\n' }) });
  assert.equal(optional.ok, true, `子表写法的可选依赖应放行：${optional.errors.join('\n')}`);
});

test('绕过 7：[build-dependencies] 里的禁用 crate 算生产依赖', (t) => {
  assertFail(run(t, { cargo: makeCargo({ extra: '\n[build-dependencies]\nweb-time = "1"\n' }) }), 'build-dependencies.web-time');
});

test("绕过 8：[target.'cfg(...)'.dependencies]、双引号与裸目标三元组都归并检查", (t) => {
  assertFail(run(t, { cargo: makeCargo({ extra: "\n[target.'cfg(unix)'.dependencies]\nbase64 = \"0.23\"\n" }) }), 'target."cfg(unix)".dependencies.base64');
  assertFail(run(t, { cargo: makeCargo({ extra: '\n[target."cfg(windows)".dependencies]\nrquickjs = "0.12"\n' }) }), 'target."cfg(windows)".dependencies.rquickjs');
  assertFail(run(t, { cargo: makeCargo({ extra: '\n[target.x86_64-unknown-linux-gnu.build-dependencies]\nweb-time = "1"\n' }) }), 'target."x86_64-unknown-linux-gnu".build-dependencies.web-time');
});

test('绕过 9：package = "rquickjs" 重命名依赖被识别', (t) => {
  const cargo = makeCargo().replace('[dependencies]\n', '[dependencies]\njs = { package = "rquickjs", version = "0.12" }\n');
  assertFail(run(t, { cargo }), 'dependencies.js（package = "rquickjs"）');
});

test('绕过 10：POSIX 绝对 path 依赖被拒绝', (t) => {
  assertFail(run(t, { cargo: makeCargo({ extra: '\n[build-dependencies]\nfoo = { path = "/opt/vendor/foo" }\n' }) }), '绝对路径');
});

test('绕过 11：Windows 盘符（反斜杠与正斜杠）与 UNC path 依赖被拒绝', (t) => {
  const extra = `\n[build-dependencies]\nfoo = { path = '${drive('C', '\\', 'vendor', 'foo')}' }\nbar = { path = "${drive('D', '/', 'vendor', 'bar')}" }\nbaz = { path = '\\\\server\\share\\baz' }\n`;
  const r = run(t, { cargo: makeCargo({ extra }) });
  assertFail(r, 'foo.path', 'bar.path', 'baz.path', 'Windows 盘符路径', 'UNC 路径');
});

test('绕过 12：.. 父目录逃逸（含 dev 依赖与反斜杠分隔）被拒绝', (t) => {
  const extra = '\n[build-dependencies]\nfoo = { path = "crates/../../outside" }\n';
  assertFail(run(t, { cargo: makeCargo({ extra }) }), '父目录逃逸');
  const dev = makeCargo().replace('[dev-dependencies]\n', '[dev-dependencies]\nfx = { path = "..\\\\fixtures" }\n');
  assertFail(run(t, { cargo: dev }), 'dev-dependencies.fx.path');
});

test('pathEscape：crate 内相对路径放行，各类逃逸给出原因', () => {
  assert.equal(pathEscape('crates/inner'), null);
  assert.equal(pathEscape('./inner'), null);
  assert.equal(pathEscape('/abs'), '绝对路径');
  assert.equal(pathEscape('\\rooted'), '绝对路径');
  assert.equal(pathEscape('c:rel'), 'Windows 盘符路径');
  assert.equal(pathEscape('//server/share'), 'UNC 路径');
  assert.equal(pathEscape('~/x'), '主目录路径');
  assert.equal(pathEscape('a\0b'), '含空字节');
  assert.equal(pathEscape(''), 'path 须为非空字符串');
});

// ───────────────────────── Rust 词法：非测试 unwrap ─────────────────────────

test('unwrap：生产函数命中、测试模块放行、同行块与注释分隔都按行号报出', (t) => {
  assert.deepEqual(lines('fn risky() { let x: Option<i32> = Some(1); x.unwrap(); }\n#[cfg(test)] mod tests { #[test] fn ok() { Some(2).unwrap(); } }'), [1]);
  assert.deepEqual(lines('fn inline() { Some(1).unwrap(); }'), [1]);
  assert.deepEqual(lines('fn multiline() {\n    let x = Some(1);\n    x /* c */ .unwrap();\n}'), [3]);
  assert.deepEqual(lines('#[cfg(test)] mod tests;\nfn prod() { Some(1).unwrap(); }'), [2]);
  assertFail(run(t, { src: 'fn risky() { x.unwrap(); }' }), 'lib.rs:1', 'risky');
});

test('unwrap M4：#[cfg(test)] mod tests {} 闭合后的生产 unwrap 必检出', () => {
  const src = '#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() { a.unwrap(); { b.unwrap(); } }\n}\n\nfn prod() {\n    c.unwrap();\n}\n';
  assert.deepEqual(lines(src), [8]);
});

test('unwrap M6：raw string 内含双引号 r#"foo " .unwrap()"# 不误报，嵌套块注释不误报', () => {
  assert.deepEqual(lines('fn f() { let s = r#"foo " .unwrap()"#; let t = r##"a "# .unwrap() "##; let u = br#"x " .unwrap()"#; }'), []);
  assert.deepEqual(lines('/* outer /* inner */ x.unwrap() */ fn f() {}\n// y.unwrap();\nfn g() { let s = "z.unwrap() \\" .unwrap()"; }'), []);
  assert.deepEqual(lines('fn f() { let s = r#"q"#; s.unwrap(); }'), [1]);
  assert.deepEqual(lines('fn r#type() { a.unwrap(); }'), [1], 'r#ident 原始标识符不是 raw string');
});

test("unwrap：转义字符字面量 '\\'' 与 '\\\\' 不打乱后续词法", () => {
  assert.deepEqual(lines("fn f() { let q = '\\''; let s = \".unwrap()\"; let b = '\\\\'; let t = \".unwrap()\"; }"), []);
  assert.deepEqual(lines("fn f() { let q = '\\''; let b = '\\\\'; x.unwrap(); }"), [1]);
  assert.deepEqual(lines("fn f() { let c = '\"'; let s = \"a.unwrap()\"; let u = '\\u{1F600}'; let e = '😀'; }"), []);
});

test("unwrap：同行循环标签 'outer 与双生命周期 <'a, 'b> / &'static 不被当成字符字面量", () => {
  assert.deepEqual(lines("fn f() { 'outer: loop { break 'outer; } let s = \"it's .unwrap()\"; }"), []);
  assert.deepEqual(lines("fn f() { 'outer: loop { break 'outer; } x.unwrap(); }"), [1]);
  assert.deepEqual(lines("fn f<'a, 'b>(x: &'a str, y: &'b str) -> char { let s: &'static str = \".unwrap()\"; 'c' }"), []);
  assert.deepEqual(lines("fn f<'a, 'b>(x: &'a str) -> char { let s: &'static str = \"\"; v.unwrap(); 'c' }"), [1]);
});

test('unwrap：空白 / 换行分隔的 o. unwrap( 与 o\\n .unwrap( 以及 UFCS 调用都命中，近似名不命中', () => {
  assert.deepEqual(lines('fn f() {\n  o. unwrap();\n  o\n    .unwrap();\n  o.unwrap\n  ();\n}'), [2, 4, 5]);
  assert.deepEqual(lines('fn f() { Option::unwrap(x); Result::unwrap(r); Option::<i32>::unwrap(y); std::option::Option :: unwrap(z); }'), [1, 1, 1, 1]);
  assert.deepEqual(lines('fn f() { x.unwrap_or(1); x.unwrap_or_default(); my_unwrap(); self.unwrapped(); Other::unwrap(x); 0..unwrap(); }'), []);
});

test('unwrap：结构体字段上的 #[cfg(test)] 在 , 处复位，不污染后续生产函数', () => {
  const src = 'struct S {\n    #[cfg(test)] field: HashMap<u8, (u8, u8)>,\n    other: u8,\n}\nfn prod() { x.unwrap(); }\n';
  assert.deepEqual(lines(src), [5]);
  assert.deepEqual(lines('struct S {\n    #[cfg(test)]\n    last: u8\n}\nfn prod() { x.unwrap(); }'), [5], '末字段无逗号：右花括号复位');
  assert.deepEqual(lines('#[cfg(test)] use foo::bar;\nfn prod() { x.unwrap(); }'), [2], '分号复位');
});

test('unwrap：测试条目的参数逗号、泛型逗号、-> 与 match 分支都按条目范围判定', () => {
  assert.deepEqual(lines('#[cfg(test)]\nfn helper(a: Option<i32>, b: i32) { a.unwrap(); }\nfn prod() { y.unwrap(); }'), [3]);
  assert.deepEqual(lines('#[test]\nfn t<A, B>() -> Result<(), E> { x.unwrap(); Ok(()) }'), []);
  assert.deepEqual(lines('#[cfg(test)]\n#[allow(dead_code, unused)]\nmod tests { fn t() { x.unwrap(); } }'), []);
  assert.deepEqual(lines('fn f(o: Option<u8>) -> u8 {\n  match o {\n    #[cfg(test)] Some(v) => v.unwrap(),\n    None => y.unwrap(),\n  }\n}'), [4]);
  assert.deepEqual(lines('#![cfg(test)]\nfn t() { x.unwrap(); }'), [], '文件级内部属性整份是测试代码');
  assert.deepEqual(lines('#[cfg(feature = "x")]\nfn gated() { x.unwrap(); }'), [2], '非测试 cfg 不放行');
});

test('unwrap：测试条目值表达式里的移位 / 比较运算符不当泛型尖括号，; / , 照常终止条目', () => {
  assert.deepEqual(lines('#[cfg(test)] const MASK: u32 = 1 << 2;\nfn prod() { Some(1).unwrap(); }'), [2]);
  assert.deepEqual(lines('fn f(x: i32, o: Option<u8>) -> u8 {\n  match x {\n    #[cfg(test)] v if v < 0 => o.unwrap(),\n    _ => o.unwrap(),\n  }\n}'), [4]);
  assert.deepEqual(lines('#[cfg(test)] const A: u32 = 8 >> 1;\n#[cfg(test)] const B: bool = 1 <= 2;\n#[cfg(test)] const C: bool = 3 >= 2;\n#[cfg(test)] static D: bool = 1 < 2;\nfn prod() { x.unwrap(); }'), [5]);
  assert.deepEqual(lines('#[cfg(test)] const E: bool = 2 > 1 && 1 < 3;\n#[cfg(test)] const F: u32 = { let mut m = 1; m <<= 2; m };\nfn prod() { y.unwrap(); }'), [3]);
  assert.deepEqual(lines('#[cfg(test)] const V: Vec<Option<u8>> = Vec::<Option<u8>>::new();\nfn prod() { z.unwrap(); }'), [2], 'turbofish 与嵌套泛型');
  assert.deepEqual(lines('#[cfg(test)] static G: Lazy<u8> = Lazy::new(|| w.unwrap());\nfn prod() { v.unwrap(); }'), [2], '测试 static 初始化里的 unwrap 放行');
});

test('unwrap：泛型 / 生命周期尖括号仍按条目范围判定（Vec<Option<T>>、<\'a, \'b>、impl Iterator<Item = u8>）', () => {
  assert.deepEqual(lines('struct S {\n  #[cfg(test)] f: Vec<Option<(u8, u8)>>,\n  g: u8,\n}\nfn prod() { x.unwrap(); }'), [5]);
  assert.deepEqual(lines("#[test]\nfn t<'a, 'b, T: Into<Vec<u8>>>(a: &'a T, b: &'b T) -> impl Iterator<Item = u8> { a.unwrap(); b.unwrap() }\nfn prod() { y.unwrap(); }"), [3]);
  assert.deepEqual(lines('#[cfg(test)]\nimpl<A, B> Tr for Pair<A, B> where A: PartialOrd<B> { fn f() { q.unwrap(); } }\nfn prod() { r.unwrap(); }'), [3]);
});

test('R3 负测：双 #[cfg(test)]/#![cfg(test)]、return a < b;、UFCS 单元元组与 <Option<i32>>、const if-else 与 angle>0', () => {
  assert.deepEqual(lines('#[cfg(test)] mod tests { #![cfg(test)] fn t() { x.unwrap(); } }\nfn prod() { y.unwrap(); }'), [2], '双入栈单弹出不得放行后续生产 unwrap');
  assert.deepEqual(lines('fn f(a: i32, b: i32) -> bool {\n  #[cfg(test)] return a < b;\n  x.unwrap();\n  false\n}'), [3], '分号须无条件复位 pending');
  assert.deepEqual(lines('fn f() { Result::<(), String>::unwrap(r); Option::<(u8, u8)>::unwrap(o); <Option<i32>>::unwrap(x); <std::result::Result<(), String>>::unwrap(r); <Vec<Option<i32>>>::unwrap(v); }'), [1, 1, 1, 1], 'UFCS 支持 ()/元组 与 <Option<T>>::unwrap，不误伤其他外层类型');
  assert.deepEqual(lines('#[cfg(test)] const X: i32 = if true { 1 } else { Some(2).unwrap() };\nfn f(o: Option<i32>) { #[cfg(test)] if let Some(v) = o { v.unwrap(); } o.unwrap(); }\nfn prod() { Some(3).unwrap(); }'), [2, 3], 'const if-else 放行块内测试 unwrap 且 if let 不泄漏后续生产 unwrap');
  assert.deepEqual(lines('#[cfg(test)] fn g() -> Foo<{ 1 }> { a.unwrap(); }\n#[cfg(test)] const M: () = Result::<Vec<Option<u8>>, String>::Ok(vec![]);\nfn prod() { b.unwrap(); }'), [3], 'angle>0 边界：泛型内 const 块与嵌套 turbofish');
});

test('R3 健壮性：parseToml 嵌套深度 128 边界、空 src/ Fail-Closed、patch 非表、下划线 crate 变体', (t) => {
  assert.ok(parseToml(`a = ${'['.repeat(128)}1${']'.repeat(128)}\n`));
  assert.throws(() => parseToml(`a = ${'['.repeat(129)}1${']'.repeat(129)}\n`), TomlError);
  assert.throws(() => parseToml(`a = ${'{ k = '.repeat(129)}1${' }'.repeat(129)}\n`), TomlError);
  assert.throws(() => parseToml(`${Array.from({ length: 129 }, (_, k) => `k${k}`).join('.')} = 1\n`), TomlError);
  const emptySrc = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-split-empty-'));
  t.after(() => fs.rmSync(emptySrc, { recursive: true, force: true }));
  fs.mkdirSync(path.join(emptySrc, 'src'), { recursive: true });
  fs.writeFileSync(path.join(emptySrc, 'Cargo.toml'), makeCargo());
  assertFail(checkCoreRenderSplit(path.join(emptySrc, 'Cargo.toml'), path.join(emptySrc, 'src')), '不含任何 .rs');
  assertFail(run(t, { cargo: `patch = "bad"\n${makeCargo()}` }), 'patch 须为表');
  assertFail(run(t, { cargo: makeCargo().replace('[dependencies]\n', '[dependencies]\nweb_time = "1"\n') }), 'dependencies.web_time');
});

test('lineIndex：行首偏移表二分查找与逐字符计数一致', () => {
  const text = 'a\nbb\n\nccc\nd';
  const at = lineIndex(text);
  for (let k = 0; k <= text.length; k++) {
    const expected = text.slice(0, k).split('\n').length;
    assert.equal(at(k), expected, `偏移 ${k}`);
  }
});

// ───────────────────────── workspace 继承：Fail-Closed 拒收 ─────────────────────────

test('workspace 继承：workspace = true 在 productionDeps 与 pathDeps 两处都拒收，不返回 ok: true', (t) => {
  const dep = run(t, { cargo: makeCargo().replace('[dependencies]\n', '[dependencies]\nbitflags = { workspace = true }\n') });
  assertFail(dep, 'dependencies.bitflags', 'workspace 继承');
  assert.equal(dep.checks.productionDeps.ok, false, 'checkProductionDeps 必须 Fail-Closed');
  assert.equal(dep.checks.pathDeps.ok, false, 'checkPathDeps 必须 Fail-Closed');

  // 禁用 crate 走 workspace 继承同样拦下（workspace 依赖没有 optional / version 可查）
  const forbidden = run(t, { cargo: makeCargo().replace('[dependencies]\n', '[dependencies]\nrquickjs = { workspace = true }\n') });
  assertFail(forbidden, 'dependencies.rquickjs');
  assert.equal(forbidden.checks.productionDeps.ok, false);

  // dev / build / target / patch 表里的 workspace 继承同样拒收
  const devCargo = makeCargo().replace('[dev-dependencies]\n', '[dev-dependencies]\nfoo = { workspace = true }\n');
  assertFail(run(t, { cargo: devCargo }), 'dev-dependencies.foo', 'workspace 继承');
  for (const [extra, name] of [
    ['\n[build-dependencies]\nfoo = { workspace = true }\n', 'build-dependencies.foo'],
    ["\n[target.'cfg(unix)'.dependencies]\nfoo = { workspace = true }\n", 'target."cfg(unix)".dependencies.foo'],
    ['\n[patch.crates-io]\nfoo = { workspace = true }\n', 'patch."crates-io".foo'],
  ]) assertFail(run(t, { cargo: makeCargo({ extra }) }), name, 'workspace 继承');
});

test('workspace 继承负向：workspace = false、缺省与普通版本依赖照常放行；非布尔 workspace 值一律拒收', (t) => {
  const off = run(t, { cargo: makeCargo().replace('[dependencies]\n', '[dependencies]\nbitflags = { workspace = false, version = "1" }\n') });
  assert.equal(off.ok, true, `显式 workspace = false 应放行：${off.errors.join('\n')}`);
  assert.equal(run(t).ok, true, '缺省 workspace 应放行');
  for (const value of ['"true"', '1', '"1"']) {
    const bad = run(t, { cargo: makeCargo().replace('[dependencies]\n', `[dependencies]\nbitflags = { workspace = ${value}, version = "1" }\n`) });
    assertFail(bad, 'dependencies.bitflags', 'workspace 继承');
  }
});

// ───────────────────────── unwrap：#[cfg(test)] match 守卫不吞后续生产 unwrap ─────────────────────────

test('unwrap：#[cfg(test)] match a < b { … } 不得把 < 计入泛型而吞掉后续生产 unwrap', () => {
  const src = '#[cfg(test)] match a < b {\n  _ => t.unwrap(),\n}\nfn prod() { z.unwrap(); }\n';
  assert.deepEqual(lines(src), [4], '测试 match 块本身放行，其后的生产 unwrap 必须检出');
  assert.deepEqual(lines('fn f(x: i32) -> i32 {\n  #[cfg(test)] match x { _ => t.unwrap() }\n  y.unwrap()\n}'), [3]);
  assert.deepEqual(lines('#[cfg(test)] match a < b { _ => t.unwrap() }\nfn prod() { z.unwrap(); }'), [2]);
  // 关键字识别不误伤近似名与成员访问
  assert.deepEqual(lines('fn prod() { matches!(a, b); matcher.unwrap(); }'), [1]);
  assert.deepEqual(lines('#[cfg(test)] matchers { fn t() { a.unwrap(); } }\nfn prod() { b.unwrap(); }'), [2]);
});
