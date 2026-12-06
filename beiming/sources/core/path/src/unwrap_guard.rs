// 北冥：REL-06 的守卫——生产代码里不许有 `.unwrap()`。这段测试按源码文本扫 `src/` 下的每个 `.rs` 文件，
// 把 `#[cfg(test)]` / `#[test]` 标注的条目（测试模块、测试函数、测试专用字段）整段排除，剩下的 `.unwrap()`
// 一处都不许有：以后谁在生产路径上写了 `.unwrap()`，这条测试直接红。

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                rust_files(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }

    /// 把注释、字符串（含原始字符串）与字符字面量换成空格，换行留着：行号不变，括号也才数得准。
    fn blank_literals(src: &str) -> String {
        let b: Vec<char> = src.chars().collect();
        let n = b.len();
        let mut out = b.clone();
        let mut blank = |from: usize, to: usize| {
            for k in from..to.min(n) {
                if out[k] != '\n' {
                    out[k] = ' ';
                }
            }
        };
        let mut i = 0;
        while i < n {
            let c = b[i];
            if c == '/' && i + 1 < n && b[i + 1] == '/' {
                let mut j = i;
                while j < n && b[j] != '\n' {
                    j += 1;
                }
                blank(i, j);
                i = j;
            } else if c == '/' && i + 1 < n && b[i + 1] == '*' {
                let (mut depth, mut j) = (1, i + 2);
                while j < n && depth > 0 {
                    if b[j] == '/' && j + 1 < n && b[j + 1] == '*' {
                        depth += 1;
                        j += 2;
                    } else if b[j] == '*' && j + 1 < n && b[j + 1] == '/' {
                        depth -= 1;
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
                blank(i, j);
                i = j;
            } else if c == 'r' && i + 1 < n && (b[i + 1] == '"' || b[i + 1] == '#') {
                let mut j = i + 1;
                let mut hashes = 0;
                while j < n && b[j] == '#' {
                    hashes += 1;
                    j += 1;
                }
                if j < n && b[j] == '"' {
                    let term: String = std::iter::once('"').chain(std::iter::repeat('#').take(hashes)).collect();
                    let rest: String = b[j + 1..].iter().collect();
                    let end = rest.find(&term).map_or(n, |k| j + 1 + k + term.len());
                    blank(i, end);
                    i = end;
                } else {
                    i += 1;
                }
            } else if c == '"' {
                let mut j = i + 1;
                while j < n {
                    if b[j] == '\\' {
                        j += 2;
                        continue;
                    }
                    if b[j] == '"' {
                        j += 1;
                        break;
                    }
                    j += 1;
                }
                blank(i, j);
                i = j;
            } else if c == '\'' {
                if i + 2 < n && b[i + 1] != '\\' && b[i + 2] == '\'' {
                    blank(i, i + 3);
                    i += 3;
                } else if i + 3 < n && b[i + 1] == '\\' && b[i + 3] == '\'' {
                    blank(i, i + 4);
                    i += 4;
                } else if i + 1 < n && b[i + 1] == '\\' {
                    let mut j = i + 2;
                    while j < n && b[j] != '\'' && b[j] != '\n' {
                        j += 1;
                    }
                    if j < n && b[j] == '\'' {
                        j += 1;
                    }
                    blank(i, j);
                    i = j;
                } else {
                    i += 1; // 生命周期标注，不是字符字面量
                }
            } else {
                i += 1;
            }
        }
        out.into_iter().collect()
    }

    /// 哪些行属于 `#[cfg(test)]` / `#[test]` 标注的条目（从属性行到条目的右花括号或分号）。
    fn test_lines(stripped: &str) -> Vec<bool> {
        let lines: Vec<&str> = stripped.lines().collect();
        let mut flags = vec![false; lines.len()];
        for (i, l) in lines.iter().enumerate() {
            let s = l.trim();
            if s != "#[cfg(test)]" && s != "#[test]" {
                continue;
            }
            let mut j = i + 1;
            while j < lines.len() && (lines[j].trim().is_empty() || lines[j].trim().starts_with("#[") || lines[j].trim().starts_with("//")) {
                j += 1;
            }
            if j >= lines.len() {
                continue;
            }
            let (mut depth, mut started, mut k) = (0i32, false, j);
            while k < lines.len() {
                for ch in lines[k].chars() {
                    if ch == '{' {
                        depth += 1;
                        started = true;
                    } else if ch == '}' {
                        depth -= 1;
                    }
                }
                if started && depth <= 0 {
                    break;
                }
                if !started && (depth < 0 || lines[k].trim_end().ends_with(';')) {
                    break;
                }
                k += 1;
            }
            for x in i..=k.min(lines.len() - 1) {
                flags[x] = true;
            }
        }
        flags
    }

    #[test]
    fn production_code_has_no_unwrap() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_files(&dir, &mut files);
        files.sort();
        assert!(!files.is_empty(), "没扫到任何 .rs 文件：{}", dir.display());
        let mut bad = Vec::new();
        for f in &files {
            let src = std::fs::read_to_string(f).unwrap();
            let stripped = blank_literals(&src);
            let in_test = test_lines(&stripped);
            let raw: Vec<&str> = src.lines().collect();
            for (i, line) in stripped.lines().enumerate() {
                if line.contains(".unwrap()") && !in_test[i] {
                    bad.push(format!("{}:{}: {}", f.display(), i + 1, raw.get(i).copied().unwrap_or("").trim()));
                }
            }
        }
        assert!(bad.is_empty(), "生产代码里还有 {} 处 .unwrap()（改用 Result 传播错误）：\n{}", bad.len(), bad.join("\n"));
    }

    /// 守卫自己先得认得出测试段：`#[cfg(test)] mod` 里的一行不算生产代码，`#[cfg(not(test))]` 下的一行算。
    #[test]
    fn scanner_separates_test_regions() {
        let src = "fn a() {\n    x.unwrap();\n}\n#[cfg(test)]\nmod t {\n    #[test]\n    fn b() {\n        y.unwrap();\n    }\n}\n#[cfg(not(test))]\nfn c() {\n    z.unwrap();\n}\n";
        let stripped = blank_literals(src);
        let in_test = test_lines(&stripped);
        let hit: Vec<usize> = stripped.lines().enumerate().filter(|(i, l)| l.contains(".unwrap()") && !in_test[*i]).map(|(i, _)| i + 1).collect();
        assert_eq!(hit, vec![2, 13], "扫描器把测试段算进了生产代码，或把生产代码算进了测试段");
    }

    /// 字符串与注释里的 `.unwrap()` 不是代码，括号配对也不该被它们带偏。
    #[test]
    fn scanner_ignores_strings_and_comments() {
        let stripped = blank_literals("let s = \".unwrap(){\"; // .unwrap()\nlet t = '}';\nlet u = 1;\n");
        assert!(!stripped.contains(".unwrap()"));
        // 字符串与字符字面量里的花括号也抹平了，括号配对才数得准。
        assert!(!stripped.contains('{') && !stripped.contains('}'));
        assert_eq!(stripped.lines().count(), 3);
    }
}
