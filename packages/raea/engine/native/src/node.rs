//! Node's core for beiming_raea's own TypeScript tools on beiming_raea's JS engine (js::run_node): what bun gave @beiming_raea/data's scripts and
//! the legacy app's parts, with no bun process and no second engine. Imports resolve as Node does (builtins, relative files,
//! packages from node_modules through package.json's exports, module and main), CommonJS files load through a
//! synchronous require, and fs, path, os, crypto, child_process, process and Buffer are node.js over one native
//! (`__beiming_raea_node`, here). Trusted code only: the files and processes it reaches are the machine's, unlike js-exec's
//! sandbox for the agent's scripts.
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::{json, Value};

mod os;
use os::{mode_ctime, node_arch, parent_pid, signal};


/// The builtins node.js defines, by the names an import or require gives them (with or without `node:`)
pub const BUILTINS: &[&str] = &[
    "fs", "fs/promises", "path", "os", "crypto", "child_process", "process", "buffer", "url", "util", "events", "module", "perf_hooks",
    "inspector", "assert", "stream", "tty", "worker_threads", "readline",
];

/// A builtin's name, when `spec` names one
pub fn builtin(spec: &str) -> Option<&'static str> {
    let name = spec.strip_prefix("node:").unwrap_or(spec);
    BUILTINS.iter().copied().find(|b| *b == name)
}

const EXTS: &[&str] = &["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json"];

/// `spec` imported from a file in `dir` (`esm`: an import, else a require), to the file it names
pub fn resolve_file(spec: &str, dir: &Path, esm: bool) -> Result<PathBuf, String> {
    let raw = spec.strip_prefix("file://").unwrap_or(spec);
    // (a path whole on Windows too, `D:\..`: the React beiming_raea ships, found, was asked for again by its path and read as a package's name, #278)
    if raw.starts_with("./") || raw.starts_with("../") || raw.starts_with('/') || raw == "." || raw == ".." || Path::new(raw).is_absolute() {
        let want = if raw.starts_with('/') || Path::new(raw).is_absolute() { PathBuf::from(raw) } else { dir.join(raw) };
        return as_file(&want).ok_or_else(|| format!("Cannot find module '{spec}' from {}", dir.display()));
    }
    let mut parts = raw.splitn(if raw.starts_with('@') { 3 } else { 2 }, '/');
    let name = if raw.starts_with('@') { format!("{}/{}", parts.next().unwrap_or(""), parts.next().unwrap_or("")) } else { parts.next().unwrap_or("").to_string() };
    let sub = parts.next().map(|s| format!("./{s}")).unwrap_or_else(|| ".".into());
    let mut d = Some(dir);
    while let Some(here) = d {
        let pkg = here.join("node_modules").join(&name);
        if pkg.is_dir() {
            return package_entry(&pkg, &sub, esm).ok_or_else(|| format!("Cannot find module '{spec}': {} has no {sub}", pkg.display()));
        }
        d = here.parent();
    }
    // beiming_raea's own SDK names (`beiming_raea/check`, `beiming_raea/goal`, `@beiming_raea/task`), as tsc and the bundlers read them: sdk/tsconfig.base.json's
    // paths, in beiming_raea's tree. A project's brief.ts imports these, and `beiming_raea goal check` loads it here (MK32)
    if matches!(name.as_str(), "beiming-raea" | "beiming_raea") || name.starts_with("@beiming-raea/") || name.starts_with("@beiming_raea/") {
        if let Some(f) = beiming_raea_io_home::sdk::resolve(&beiming_raea_io_home::home().join("sdk"), raw) {
            return Ok(f);
        }
    }
    // a package beiming_raea ships, imported by a file with no node_modules of its own: beiming_raea's (sdk/app), or a project's brief.ts or scene (#278)
    let own = beiming_raea_io_home::home().join("sdk/react/js/node_modules").join(&name);
    if own.is_dir() {
        return package_entry(&own, &sub, esm).ok_or_else(|| format!("Cannot find module '{spec}': {} has no {sub}", own.display()));
    }
    Err(format!("Cannot find package '{name}' imported from {}", dir.display()))
}

/// `p` with its `.` and `..` parts taken out (without following links), as the module loader names URLs
pub(crate) fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

/// A path as a file: as given, with each extension, or a folder's package.json main or index
fn as_file(p: &Path) -> Option<PathBuf> {
    as_file_raw(&lexical(p))
}

fn as_file_raw(p: &Path) -> Option<PathBuf> {
    for e in EXTS {
        let c = PathBuf::from(format!("{}{e}", p.display()));
        if c.is_file() {
            return Some(c);
        }
    }
    if p.is_dir() {
        if let Some(m) = read_json(&p.join("package.json")).and_then(|j| j["main"].as_str().map(str::to_string)) {
            if let Some(f) = as_file(&p.join(m)) {
                return Some(f);
            }
        }
        for e in &EXTS[1..] {
            let c = p.join(format!("index{e}"));
            if c.is_file() {
                return Some(c);
            }
        }
    }
    None
}

fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()
}

/// A package's file for `sub` ("." or "./x"): its exports (conditions in Node's order for an import or a require),
/// else module or main, else the path itself
fn package_entry(pkg: &Path, sub: &str, esm: bool) -> Option<PathBuf> {
    let json = read_json(&pkg.join("package.json")).unwrap_or(Value::Null);
    let conditions: &[&str] = if esm { &["import", "module", "node", "default", "require"] } else { &["require", "node", "default", "import"] };
    if let Some(exports) = json.get("exports") {
        let target = match exports {
            Value::String(_) if sub == "." => Some(exports.clone()),
            Value::Object(m) if m.keys().any(|k| k.starts_with('.')) => m.get(sub).cloned().or_else(|| {
                // a pattern ("./*")
                m.iter().find_map(|(k, v)| {
                    let (pre, post) = k.split_once('*')?;
                    let mid = sub.strip_prefix(pre)?.strip_suffix(post)?;
                    Some(replace_star(v, mid))
                })
            }),
            Value::Object(_) if sub == "." => Some(exports.clone()),
            _ => None,
        };
        if let Some(t) = target.and_then(|t| pick(&t, conditions)) {
            return as_file(&pkg.join(t));
        }
    }
    if sub == "." {
        for key in if esm { ["module", "main"] } else { ["main", "main"] } {
            if let Some(m) = json.get(key).and_then(Value::as_str) {
                if let Some(f) = as_file(&pkg.join(m)) {
                    return Some(f);
                }
            }
        }
        return as_file(&pkg.join("index"));
    }
    as_file(&pkg.join(sub))
}

fn replace_star(v: &Value, mid: &str) -> Value {
    match v {
        Value::String(s) => Value::String(s.replace('*', mid)),
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), replace_star(x, mid))).collect()),
        Value::Array(a) => Value::Array(a.iter().map(|x| replace_star(x, mid)).collect()),
        other => other.clone(),
    }
}

/// An exports target's path for the first condition it has
fn pick(t: &Value, conditions: &[&str]) -> Option<String> {
    match t {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) => a.iter().find_map(|x| pick(x, conditions)),
        Value::Object(m) => conditions.iter().find_map(|c| m.get(*c).and_then(|x| pick(x, conditions))),
        _ => None,
    }
}

/// Whether a .js file is an ES module: .mjs, or the nearest package.json says "type": "module"
fn is_esm(p: &Path) -> bool {
    match p.extension().and_then(|e| e.to_str()) {
        Some("mjs" | "mts" | "ts" | "tsx") => true,
        Some("cjs") => false,
        _ => {
            let mut d = p.parent();
            while let Some(here) = d {
                if let Some(j) = read_json(&here.join("package.json")) {
                    return j["type"].as_str() == Some("module");
                }
                d = here.parent();
            }
            false
        }
    }
}

fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// A file's ES module source: TypeScript transpiled, JSON as its default export, an ES module as it is, a CommonJS
/// file through node.js's require (its module.exports the default export, its names named exports). JavaScriptCore's embedding API has no hook
/// for import.meta, so two of its fields are written into the text: import.meta.main (Bun's and Node 24's), true in
/// the entry (`entry`, js::run_node's) and false in what it imports, and import.meta.url, the file's own URL, which
/// macOS 15's JavaScriptCore left undefined (a newer one gives the module's key): createRequire(import.meta.url) then
/// looked for packages from "."
pub fn load(path: &Path, entry: bool) -> Result<String, String> {
    let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    // file:///C:/... on Windows (until 0.1.8 file://C:\..., a URL with no path a fileURLToPath could read)
    let url = js_string(&url::Url::from_file_path(&abs).map(String::from).unwrap_or_else(|_| format!("file://{}", abs.display())));
    load_module(path).map(|s| s.replace("import.meta.main", if entry { "true" } else { "false" }).replace("import.meta.url", &url))
}

fn load_module(path: &Path) -> Result<String, String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    if ext == "json" {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        return Ok(format!("export default {};\n", text.trim()));
    }
    if matches!(ext, "ts" | "tsx" | "mts") {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        return transpile(path, text);
    }
    if is_esm(path) {
        return std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()));
    }
    // its module.exports the default export, and each name it sets a named one (cjs.rs), as Node's interop gives them
    let required = format!("globalThis.__beiming_raea_node_require({})({})", js_string(&path.parent().unwrap_or(Path::new("/")).display().to_string()), js_string(&path.display().to_string()));
    let names = crate::cjs::names(path);
    // each bound to a name of the wrapper's own and exported as its own: `export { __cjs_0 as delete }` is valid where
    // `export const { delete }` isn't, so a reserved word needs no list
    let bound: Vec<String> = names.iter().enumerate().map(|(i, n)| format!("{n}: __cjs_{i}")).collect();
    let exported: Vec<String> = names.iter().enumerate().map(|(i, n)| format!("__cjs_{i} as {n}")).collect();
    let named = if names.is_empty() { String::new() } else { format!("const {{ {} }} = __cjs ?? {{}};\nexport {{ {} }};\n", bound.join(", "), exported.join(", ")) };
    Ok(format!("const __cjs = {required};\nexport default __cjs;\n{named}"))
}

#[cfg(feature = "modules")]
fn transpile(path: &Path, text: String) -> Result<String, String> {
    beiming_raea_modules::transpile(path, text).map(|m| m.source).map_err(|r| r.to_string())
}

#[cfg(not(feature = "modules"))]
fn transpile(path: &Path, _text: String) -> Result<String, String> {
    Err(format!("{}: TypeScript needs beiming_raea-native's modules feature", path.display()))
}

// ---- the native ---------------------------------------------------------------------------------------------------

fn err(code: &str, e: impl std::fmt::Display) -> Value {
    json!({"error": {"code": code, "message": e.to_string()}})
}

fn io_err(e: std::io::Error, what: &str, p: &str) -> Value {
    let code = match e.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::AlreadyExists => "EEXIST",
        std::io::ErrorKind::PermissionDenied => "EACCES",
        std::io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
        _ if e.raw_os_error() == Some(libc::ENOTDIR) => "ENOTDIR",
        _ if e.raw_os_error() == Some(libc::EISDIR) => "EISDIR",
        _ => "EIO",
    };
    err(code, format!("{code}: {e}, {what} '{p}'"))
}

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}

fn unb64(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(s).unwrap_or_default()
}

/// data as node.js hands it over: {"s": text} or {"b": base64}
fn bytes_of(v: &Value) -> Vec<u8> {
    match (v.get("s").and_then(Value::as_str), v.get("b").and_then(Value::as_str)) {
        (Some(s), _) => s.as_bytes().to_vec(),
        (_, Some(b)) => unb64(b),
        _ => Vec::new(),
    }
}

fn millis(t: std::io::Result<std::time::SystemTime>) -> f64 {
    t.ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1e3).unwrap_or(0.0)
}

/// One call from node.js: `op` with its arguments (a JSON array), its result as JSON ({"error": ...} when it fails)
pub fn call(op: &str, a: &[Value]) -> Value {
    let s = |i: usize| a.get(i).and_then(Value::as_str).unwrap_or("").to_string();
    let b = |i: usize| a.get(i).and_then(Value::as_bool).unwrap_or(false);
    match op {
        "exists" => json!(Path::new(&s(0)).exists()),
        "readFile" => {
            let p = s(0);
            match std::fs::read(&p) {
                Ok(bytes) if b(1) => json!({"s": String::from_utf8_lossy(&bytes)}),
                Ok(bytes) => json!({"b": b64(&bytes)}),
                Err(e) => io_err(e, "open", &p),
            }
        }
        "writeFile" => {
            let p = s(0);
            let data = bytes_of(a.get(1).unwrap_or(&Value::Null));
            let r = if b(2) {
                use std::io::Write;
                std::fs::OpenOptions::new().create(true).append(true).open(&p).and_then(|mut f| f.write_all(&data))
            } else {
                std::fs::write(&p, data)
            };
            r.map(|_| Value::Null).unwrap_or_else(|e| io_err(e, "open", &p))
        }
        "mkdir" => {
            let p = s(0);
            let r = if b(1) { std::fs::create_dir_all(&p) } else { std::fs::create_dir(&p) };
            r.map(|_| Value::Null).unwrap_or_else(|e| io_err(e, "mkdir", &p))
        }
        "readdir" => {
            let p = s(0);
            match std::fs::read_dir(&p) {
                Ok(rd) => {
                    let out: Vec<Value> = rd
                        .flatten()
                        .map(|e| {
                            let t = e.file_type().ok();
                            json!({"name": e.file_name().to_string_lossy(), "dir": t.is_some_and(|t| t.is_dir()), "file": t.is_some_and(|t| t.is_file()), "link": t.is_some_and(|t| t.is_symlink())})
                        })
                        .collect();
                    // in the directory's own order, as Node and bun list it (readdir(3), unsorted)
                    Value::Array(out)
                }
                Err(e) => io_err(e, "scandir", &p),
            }
        }
        "stat" => {
            let p = s(0);
            let m = if b(1) { std::fs::symlink_metadata(&p) } else { std::fs::metadata(&p) };
            match m {
                Ok(m) => {
                    let (mode, ctime) = mode_ctime(&m);
                    json!({"dir": m.is_dir(), "file": m.is_file(), "link": m.file_type().is_symlink(), "size": m.len(), "mode": mode,
                        "mtimeMs": millis(m.modified()), "atimeMs": millis(m.accessed()), "birthtimeMs": millis(m.created()), "ctimeMs": ctime})
                }
                Err(e) => io_err(e, if b(1) { "lstat" } else { "stat" }, &p),
            }
        }
        "rm" => {
            let p = s(0);
            let path = Path::new(&p);
            let r = match std::fs::symlink_metadata(path) {
                Ok(m) if m.is_dir() && b(1) => std::fs::remove_dir_all(path),
                Ok(m) if m.is_dir() => std::fs::remove_dir(path),
                Ok(_) => std::fs::remove_file(path),
                Err(e) if b(2) && e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            };
            r.map(|_| Value::Null).unwrap_or_else(|e| io_err(e, "rm", &p))
        }
        "rename" => std::fs::rename(s(0), s(1)).map(|_| Value::Null).unwrap_or_else(|e| io_err(e, "rename", &s(0))),
        "copyFile" => std::fs::copy(s(0), s(1)).map(|_| Value::Null).unwrap_or_else(|e| io_err(e, "copyfile", &s(0))),
        "realpath" => dunce::canonicalize(s(0)).map(|p| json!(p.display().to_string())).unwrap_or_else(|e| io_err(e, "realpath", &s(0))),
        "mkdtemp" => {
            let prefix = s(0);
            for _ in 0..100 {
                let mut r = [0u8; 6];
                let _ = getrandom::fill(&mut r);
                let tail: String = r.iter().map(|x| (b'a' + x % 26) as char).collect();
                let p = format!("{prefix}{tail}");
                match std::fs::create_dir(&p) {
                    Ok(()) => return json!(p),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return io_err(e, "mkdtemp", &prefix),
                }
            }
            err("EEXIST", "mkdtemp: no free name")
        }
        "hash" => {
            use sha2::Digest;
            let data = unb64(&s(1));
            let out: Vec<u8> = match s(0).to_ascii_lowercase().as_str() {
                "sha256" => sha2::Sha256::digest(&data).to_vec(),
                "sha512" => sha2::Sha512::digest(&data).to_vec(),
                "sha384" => sha2::Sha384::digest(&data).to_vec(),
                "sha1" => sha1::Sha1::digest(&data).to_vec(),
                other => return err("ERR_OSSL_EVP_UNSUPPORTED", format!("Digest method not supported: {other}")),
            };
            json!(b64(&out))
        }
        "random" => {
            let mut v = vec![0u8; a.first().and_then(Value::as_u64).unwrap_or(0) as usize];
            let _ = getrandom::fill(&mut v);
            json!(b64(&v))
        }
        "spawn" => spawn(&s(0), a.get(1), a.get(2).unwrap_or(&Value::Null)),
        // without its last separator, as Node's (Windows' TEMP ends in \\)
        "tmpdir" => json!(std::env::temp_dir().display().to_string().trim_end_matches(['/', '\\'])),
        // process.arch and process.pid, in Node's words (x64, arm64)
        "process" => json!({"arch": node_arch(), "pid": std::process::id()}),
        "ppid" => parent_pid().map(Value::from).unwrap_or(Value::Null),
        "homedir" => json!(beiming_raea_io_home::user_home().unwrap_or_default().display().to_string()),
        "cwd" => json!(std::env::current_dir().map(|p| p.display().to_string()).unwrap_or_default()),
        "resolve" => resolve_file(&s(0), Path::new(&s(1)), false).map(|p| json!(p.display().to_string())).unwrap_or_else(|e| err("MODULE_NOT_FOUND", e)),
        // a CommonJS file's source for require (JSON as an expression, TypeScript transpiled to CommonJS)
        "source" => {
            let p = PathBuf::from(s(0));
            let text = match std::fs::read_to_string(&p) {
                Ok(t) => t,
                Err(e) => return io_err(e, "open", &s(0)),
            };
            match p.extension().and_then(|e| e.to_str()) {
                Some("json") => json!({"json": text}),
                Some("ts" | "tsx" | "mts") => match transpile_cjs(&p, text) {
                    Ok(js) => json!({"js": js}),
                    Err(e) => err("ERR_TRANSPILE", e),
                },
                _ => json!({"js": text}),
            }
        }
        other => err("ERR_UNKNOWN_OP", format!("node: no op {other}")),
    }
}

#[cfg(feature = "modules")]
fn transpile_cjs(path: &Path, text: String) -> Result<String, String> {
    let m = beiming_raea_modules::transpile(path, text).map_err(|r| r.to_string())?;
    beiming_raea_modules::to_commonjs(&format!("file://{}", path.display()), m.source).map_err(|r| r.to_string())
}

#[cfg(not(feature = "modules"))]
fn transpile_cjs(path: &Path, _text: String) -> Result<String, String> {
    Err(format!("{}: TypeScript needs beiming_raea-native's modules feature", path.display()))
}

/// child_process.spawnSync: the program run to its end, its output whole
fn spawn(cmd: &str, args: Option<&Value>, o: &Value) -> Value {
    let mut c = std::process::Command::new(cmd);
    if let Some(args) = args.and_then(Value::as_array) {
        c.args(args.iter().map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())));
    }
    if let Some(cwd) = o.get("cwd").and_then(Value::as_str) {
        c.current_dir(cwd);
    }
    if let Some(env) = o.get("env").and_then(Value::as_object) {
        c.env_clear();
        c.envs(env.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))));
    }
    let input = o.get("input").map(bytes_of).unwrap_or_default();
    c.stdin(if input.is_empty() { std::process::Stdio::null() } else { std::process::Stdio::piped() });
    c.stdout(std::process::Stdio::piped());
    c.stderr(std::process::Stdio::piped());
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => return json!({"error": {"code": if e.kind() == std::io::ErrorKind::NotFound { "ENOENT" } else { "EIO" }, "message": format!("spawnSync {cmd} {e}")}, "status": Value::Null}),
    };
    if !input.is_empty() {
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            let _ = std::thread::spawn(move || stdin.write_all(&input));
        }
    }
    // node's `timeout` (ms): past it the program is killed, and the answer says ETIMEDOUT with what it had printed
    let Some(ms) = o.get("timeout").and_then(Value::as_u64).filter(|ms| *ms > 0) else {
        return match child.wait_with_output() {
            Ok(out) => json!({"status": out.status.code(), "signal": signal(&out.status), "stdout": b64(&out.stdout), "stderr": b64(&out.stderr)}),
            Err(e) => json!({"error": {"code": "EIO", "message": e.to_string()}, "status": Value::Null}),
        };
    };
    let (status, stdout, stderr) = crate::deadline::wait(&mut child, std::time::Duration::from_millis(ms));
    match status {
        Some(st) => json!({"status": st.code(), "signal": signal(&st), "stdout": b64(&stdout), "stderr": b64(&stderr)}),
        None => json!({"error": {"code": "ETIMEDOUT", "message": format!("spawnSync {cmd} ETIMEDOUT")}, "status": Value::Null, "signal": "SIGTERM", "stdout": b64(&stdout), "stderr": b64(&stderr)}),
    }
}

/// `__beiming_raea_node(op, argsJson)`: node.js's one native
pub(crate) fn native(a: &[String]) -> Result<beiming_raea_runtime_jsengine::Ret, String> {
    let op = beiming_raea_runtime_jsengine::arg(a, 0);
    let args: Vec<Value> = a.get(1).and_then(|j| serde_json::from_str(j).ok()).unwrap_or_default();
    Ok(beiming_raea_runtime_jsengine::Ret::Str(call(op, &args).to_string()))
}

/// node.js: the builtins, installed before the entry runs
pub const NODE_JS: &str = include_str!("node.js");

/// each builtin's ES module: its exports from node.js's object (its keys as named exports, the object as default)
pub fn builtin_module(name: &str) -> String {
    let keys: &[&str] = match name {
        "fs" => &["existsSync", "readFileSync", "writeFileSync", "appendFileSync", "mkdirSync", "readdirSync", "statSync", "lstatSync", "rmSync", "unlinkSync", "rmdirSync", "renameSync", "copyFileSync", "realpathSync", "mkdtempSync", "promises", "constants", "createWriteStream"],
        "fs/promises" => &["readFile", "writeFile", "appendFile", "mkdir", "readdir", "stat", "lstat", "rm", "unlink", "rename", "copyFile", "realpath", "mkdtemp", "access"],
        "path" => &["join", "resolve", "dirname", "basename", "extname", "relative", "normalize", "isAbsolute", "parse", "format", "sep", "delimiter", "posix"],
        "os" => &["tmpdir", "homedir", "platform", "arch", "EOL", "cpus", "type", "release", "hostname", "endianness"],
        "crypto" => &["createHash", "randomUUID", "randomBytes", "getRandomValues", "webcrypto"],
        "child_process" => &["spawnSync", "execSync", "execFileSync"],
        "process" => &["argv", "env", "exit", "cwd", "platform", "stdout", "stderr", "nextTick", "hrtime", "versions", "version"],
        "buffer" => &["Buffer"],
        "url" => &["fileURLToPath", "pathToFileURL", "URL", "URLSearchParams"],
        "util" => &["inspect", "format", "promisify", "inherits", "types", "TextEncoder", "TextDecoder"],
        "events" => &["EventEmitter"],
        "module" => &["createRequire", "builtinModules"],
        "perf_hooks" => &["performance"],
        _ => &[],
    };
    let mut src = format!("const m = globalThis.__beiming_raea_node_builtins[{}];\nexport default m;\n", js_string(name));
    if !keys.is_empty() {
        src += &format!("export const {{ {} }} = m;\n", keys.join(", "));
    }
    src
}

/// a builtin's URL (`beiming-raea:node/<name>`) as rewrite hands it to the module loader
pub fn builtin_url(name: &str) -> String {
    format!("beiming-raea:node/{name}")
}
