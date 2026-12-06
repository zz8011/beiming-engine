// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT
// 北冥：REL-06 的守卫——生产代码里不许有 unwrap 调用：按源码文本扫 `src/` 下每个 `.rs` 文件，把 `#[cfg(test)]` / `#[test]` 标注的条目整段排除，剩下的方法调用与 `Option::` / `Result::` 的 UFCS 调用一处都不许有。

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    /// Fail-closed：目录或条目读不出来就报错中断，不静默跳过（漏扫的文件等于没守卫）。
    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).expect("读取源码目录失败") {
            let p = e.expect("读取源码目录条目失败").path();
            if p.is_dir() { rust_files(&p, out); } else if p.extension().is_some_and(|x| x == "rs") { out.push(p); }
        }
    }

    /// 把注释、字符串（含原始字符串）与字符字面量按字节换成空格，换行留着（行号不变，括号才数得准）；全程只在字节上走（起止点都是 ASCII 分隔符），多字节字符不会被拆开。
    fn blank_literals(src: &str) -> String {
        let b = src.as_bytes();
        let n = b.len();
        let mut out = b.to_vec();
        let at = |k: usize| *b.get(k).unwrap_or(&0);
        let mut i = 0;
        while i < n {
            let (c, d) = (b[i], at(i + 1));
            let mut j = i + 1;
            let lit = if c == b'/' && d == b'/' {
                j = i + b[i..].iter().position(|x| *x == b'\n').unwrap_or(n - i);
                true
            } else if c == b'/' && d == b'*' {
                let (mut depth, mut k) = (1i32, i + 2);
                while k < n && depth > 0 {
                    let step = if b[k] == b'/' && at(k + 1) == b'*' { depth += 1; 2 } else if b[k] == b'*' && at(k + 1) == b'/' { depth -= 1; 2 } else { 1 };
                    k += step;
                }
                j = k;
                true
            } else if c == b'r' && (d == b'"' || d == b'#') {
                j = i + 1;
                while at(j) == b'#' { j += 1; }
                let term = [b'"'].into_iter().chain(std::iter::repeat(b'#').take(j - i - 1)).collect::<Vec<u8>>();
                if at(j) != b'"' { false } else { j = b[j + 1..].windows(term.len()).position(|w| w == term.as_slice()).map_or(n, |k| j + 1 + k + term.len()); true }
            } else if c == b'"' {
                j = i + 1;
                while j < n && b[j] != b'"' { j += if b[j] == b'\\' { 2 } else { 1 }; }
                j += 1;
                true
            } else if c == b'\'' && (d == b'\\' || at(i + 2) == b'\'') {
                j = if d == b'\\' { i + 2 } else { i + 1 };
                while !matches!(at(j), 0 | b'\'' | b'\n') { j += 1; }
                j += 1;
                true
            } else {
                false // 撇号只是生命周期标注时不是字面量
            };
            if lit { out[i..j.min(n)].iter_mut().for_each(|x| if *x != b'\n' { *x = b' '; }); }
            i = if lit { j } else { i + 1 };
        }
        String::from_utf8(out).expect("抹平字面量后应当仍是合法 UTF-8")
    }

    /// 哪些行属于 `#[cfg(test)]` / `#[test]` 标注的条目（从属性行到条目的右花括号、分号或逗号）；逗号结尾的条目（`match` 分支、结构体字段）到此为止，不把外层的生产代码一并吞成测试区。
    fn test_lines(stripped: &str) -> Vec<bool> {
        let lines: Vec<&str> = stripped.lines().collect();
        let mut flags = vec![false; lines.len()];
        for (i, l) in lines.iter().enumerate() {
            let Some(rest) = l.trim().strip_prefix("#[cfg(test)]").or_else(|| l.trim().strip_prefix("#[test]")) else { continue };
            let mut j = if rest.trim().is_empty() { i + 1 } else { i };
            while j > i && j < lines.len() && { let t = lines[j].trim(); t.is_empty() || t.starts_with("#[") || t.starts_with("//") } { j += 1; }
            if j >= lines.len() { continue; }
            let (mut depth, mut open, mut started, mut k) = (0i32, 0i32, false, j);
            while k < lines.len() {
                for ch in lines[k].chars() { if ch == '{' { depth += 1; started = true; } else if ch == '}' { depth -= 1; } else if ch == '(' || ch == '[' { open += 1; } else if ch == ')' || ch == ']' { open -= 1; } }
                let t = lines[k].trim_end();
                if started && depth <= 0 { break; }
                if !started && (depth < 0 || (depth == 0 && open <= 0 && (t.ends_with(';') || t.ends_with(',')))) { break; }
                k += 1;
            }
            flags[i..=k.min(lines.len() - 1)].fill(true);
        }
        flags
    }

    /// 抹平字面量之后，unwrap 调用落在哪几行：方法调用与 `Option::` / `Result::` 的 UFCS 调用都算，`unwrap` 与 `(` 之间可以有空白甚至换行；`unwrap_or` 之类后面不是 `(` 的名字不算。
    fn unwrap_hits(stripped: &str) -> Vec<usize> {
        let b = stripped.as_bytes();
        let mut hits = Vec::new();
        for (i, _) in stripped.match_indices("unwrap") {
            let before = &b[..i];
            let called = before.ends_with(b".") || before.ends_with(b"Option::") || before.ends_with(b"Result::");
            let opened = b[i + 6..].iter().position(|c| !c.is_ascii_whitespace()).is_some_and(|k| b[i + 6 + k] == b'(');
            if called && opened { hits.push(1 + before.iter().filter(|c| **c == b'\n').count()); }
        }
        hits
    }

    #[test]
    fn production_code_has_no_unwrap() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_files(&dir, &mut files);
        files.sort();
        assert!(!files.is_empty(), "没扫到任何 .rs 文件：{}", dir.display());
        let bad: Vec<String> = files.iter().flat_map(|f| {
            let src = std::fs::read_to_string(f).expect("读取源文件失败");
            let stripped = blank_literals(&src);
            let in_test = test_lines(&stripped);
            unwrap_hits(&stripped).into_iter().filter(|n| !in_test[n - 1]).map(|n| format!("{}:{}: {}", f.display(), n, src.lines().nth(n - 1).unwrap_or("").trim())).collect::<Vec<String>>()
        }).collect();
        assert!(bad.is_empty(), "生产代码里还有 {} 处 unwrap 调用（改用 Result 传播错误）：\n{}", bad.len(), bad.join("\n"));
    }

    /// 守卫自己先得认得出测试段、字面量与各种写法的 unwrap：普通调用、多字节原始字符串之后的调用、带空白与 UFCS 的调用、逗号结尾的 `#[cfg(test)]` 条目之后的生产代码都要拦下；测试段、注释与字符串里的不算。
    #[test]
    fn scanner_separates_test_regions_and_catches_every_form() {
        let cases: [(&str, &[usize]); 6] = [
            ("fn a() {\n    x.unwrap();\n}\n#[cfg(test)]\nmod t {\n    #[test]\n    fn b() {\n        y.unwrap();\n    }\n}\n#[cfg(not(test))]\nfn c() {\n    z.unwrap();\n}\n", &[2, 13]),
            ("const S: &str = r#\"二十个中文字符的中文原始字符串\"#;\nlet v = S.parse::<u32>().unwrap();\n", &[2]),
            ("let a = x.unwrap ();\nlet b = Option::unwrap(y);\nlet c = Result::unwrap(z);\nlet d = w.unwrap_or(1);\n", &[1, 2, 3]),
            ("fn f(v: u8) -> u8 {\n    match v {\n        #[cfg(test)]\n        0 => 1,\n        _ => g(v).unwrap(),\n    }\n}\n", &[5]),
            ("fn f(v: u8) -> u8 {\n    match v {\n        #[cfg(test)] 0 => 1,\n        _ => g(v).unwrap(),\n    }\n}\n", &[4]),
            ("// .unwrap()\nconst S: &str = \".unwrap(\";\nlet t = '}';\nlet u = 1;\n", &[]),
        ];
        for (src, want) in cases {
            let stripped = blank_literals(src);
            let in_test = test_lines(&stripped);
            let got: Vec<usize> = unwrap_hits(&stripped).into_iter().filter(|n| !in_test[n - 1]).collect();
            assert_eq!(got, want, "源码：{src}");
        }
        // 目录读不出来必须报错中断，不能静默跳过（漏扫的文件等于没守卫）
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| rust_files(Path::new("/nonexistent-beiming-src"), &mut Vec::new()))).is_err());
    }
}
