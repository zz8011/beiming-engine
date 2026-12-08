//! The shell's `js-exec` on beiming_raea's JS engine (beiming_raea-runtime-jsengine: JavaScriptCore on Apple, QuickJS elsewhere): a
//! script, or code given inline, run as an ES module in a fresh engine on its own thread. TypeScript and TSX are
//! transpiled in process by beiming_raea-modules (deno_ast: no bun, so the same on the iPhone); imports resolve only to files
//! inside the project; console goes to the command's stdout and stderr; native calls are limited to an allow-list (no
//! filesystem outside the shell's own project, no network); a run past its time is terminated.
//!
//! This is also the engine's module seam: `Loader` (beiming_raea-modules) resolves every import, rewritten into each module's
//! text as the URL the engine's module loader then fetches, so the agent's modules load live, file by file.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use beiming_raea_runtime_jsengine::{Arg, Engine, Fetch, Ret, clock, now_ms};
use crate::{R, s};

/// What a run printed and how it ended.
pub struct Js {
    pub exit: i32,
    pub stdout: String,
    pub stderr: String,
}

/// The module to run: a file in the project (a real path inside `root`), or code given inline (TypeScript when `ts`).
pub enum Entry {
    File(PathBuf),
    Code { text: String, ts: bool, dir: PathBuf },
}

thread_local! {
    static LOADER: RefCell<Option<beiming_raea_modules::Loader>> = const { RefCell::new(None) };
    /// each module's source by URL, loaded as an import naming it was resolved
    static SOURCES: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
    static OUT: RefCell<(String, String)> = const { RefCell::new((String::new(), String::new())) };
    /// js::run_node: imports resolve as Node does (node.rs), not inside a sandboxed project
    static NODE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

const PRELUDE: &str = r#"(function (g) {
  "use strict";
  const fmt = (a) => a.map((x) => typeof x === "string" ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })()).join(" ");
  const out = g.__beiming_raea_out; delete g.__beiming_raea_out;
  g.console = { log: (...a) => out(1, fmt(a) + "\n"), info: (...a) => out(1, fmt(a) + "\n"), debug: (...a) => out(1, fmt(a) + "\n"),
    error: (...a) => out(2, fmt(a) + "\n"), warn: (...a) => out(2, fmt(a) + "\n") };
  const timers = new Map(); let next = 1;
  const now = g.__beiming_raea_now; delete g.__beiming_raea_now;
  g.setTimeout = (fn, ms = 0, ...a) => { const id = next++; timers.set(id, { at: now() + Math.max(0, +ms || 0), fn: () => fn(...a) }); return id; };
  g.setInterval = (fn, ms = 0, ...a) => { const id = next++; const ev = Math.max(1, +ms || 0); const t = { at: now() + ev, fn: () => { t.at = now() + ev; timers.set(id, t); fn(...a); } }; timers.set(id, t); return id; };
  g.clearTimeout = g.clearInterval = (id) => { timers.delete(id); };
  g.queueMicrotask = (fn) => Promise.resolve().then(fn);
  g.__beiming_raea_timers = (t) => {
    if (g.__beiming_raea_exited !== undefined) return -1;
    for (const [id, x] of [...timers].sort((a, b) => a[1].at - b[1].at)) { if (x.at <= t) { timers.delete(id); x.fn(); } }
    let soon = -1; for (const x of timers.values()) soon = soon < 0 ? x.at - t : Math.min(soon, x.at - t);
    return soon;
  };
  const exitToken = "__beiming_raea_exit:";
  g.process = { argv: g.__beiming_raea_argv, env: g.__beiming_raea_env, platform: g.__beiming_raea_platform, cwd: () => g.__beiming_raea_cwd,
    exit: (c = 0) => { g.__beiming_raea_exited = c | 0; throw new Error(exitToken + (c | 0)); }, stdin: { text: g.__beiming_raea_stdin },
    stdout: { write: (s) => { out(1, String(s)); return true; } }, stderr: { write: (s) => { out(2, String(s)); return true; } } };
})(globalThis);
"#;

/// `__beiming_raea_out(fd, text)`: console and process.stdout/stderr, to the run's output
fn out(a: &[String]) -> Result<Ret, String> {
    let text = beiming_raea_runtime_jsengine::arg(a, 1);
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        if beiming_raea_runtime_jsengine::arg(a, 0) == "2" { o.1.push_str(text) } else { o.0.push_str(text) }
    });
    Ok(Ret::Undefined)
}

/// A module's text with each import rewritten to the URL beiming_raea-modules resolves it to (the module it names loaded and
/// kept for JavaScriptCore's fetch); an import that doesn't resolve stays, and fails as JavaScriptCore loads it.
fn rewrite(url: &str, js: &str) -> String {
    if NODE.with(|n| n.get()) {
        return rewrite_node(url, js);
    }
    beiming_raea_modules::rewrite_specifiers(url, js, |spec| {
        LOADER.with(|l| {
            let mut l = l.borrow_mut();
            let l = l.as_mut()?;
            // a refusal travels as a URL of its own, which fetch answers with the reason
            let refused = |e: beiming_raea_modules::Refusal| format!("beiming-raea:refused/{}", url::form_urlencoded::byte_serialize(e.to_string().as_bytes()).collect::<String>());
            let id = match l.resolve(spec, url) {
                Ok(id) => id,
                Err(e) => return Some(refused(e)),
            };
            let m = match l.load(&id) {
                Ok(m) => m,
                Err(e) => return Some(refused(e)),
            };
            SOURCES.with(|s| s.borrow_mut().insert(m.url.clone(), m.source));
            Some(m.url)
        })
    })
    .unwrap_or_else(|_| js.to_string())
}

/// js::run_node's rewrite: a builtin to its module, anything else resolved from the importing file's folder as Node
/// resolves an import (node.rs), each module loaded as it's named; one that doesn't resolve fails as JavaScriptCore loads it
fn rewrite_node(url: &str, js: &str) -> String {
    // the importing file's folder, with %20 and the like decoded and a query (`?v=2`) left off
    let parsed = url::Url::parse(url).ok().filter(|u| u.scheme() == "file").and_then(|u| u.to_file_path().ok());
    let file = parsed.or(url.strip_prefix("file://").map(PathBuf::from));
    let dir = file.as_deref().and_then(Path::parent).unwrap_or(Path::new("/")).to_path_buf();
    beiming_raea_modules::rewrite_specifiers(url, js, |spec| {
        let refused = |e: String| format!("beiming-raea:refused/{}", url::form_urlencoded::byte_serialize(e.as_bytes()).collect::<String>());
        if let Some(name) = crate::node::builtin(spec) {
            let u = crate::node::builtin_url(name);
            SOURCES.with(|s| {
                s.borrow_mut().entry(u.clone()).or_insert_with(|| crate::node::builtin_module(name));
            });
            return Some(u);
        }
        let path = match crate::node::resolve_file(spec, &dir, true) {
            Ok(p) => p,
            Err(e) => return Some(refused(e)),
        };
        let u = format!("file://{}", path.display());
        if SOURCES.with(|s| s.borrow().contains_key(&u)) {
            return Some(u);
        }
        match crate::node::load(&path, false) {
            Ok(src) => {
                SOURCES.with(|s| s.borrow_mut().insert(u.clone(), src));
                Some(u)
            }
            Err(e) => Some(refused(e)),
        }
    })
    .unwrap_or_else(|_| js.to_string())
}

/// Runs one of beiming_raea's own TypeScript tools (`script`, with `args`) as Node would, on JavaScriptCore, on its own thread:
/// Node's core (node.rs: fs, path, os, crypto, child_process, process, Buffer), packages from node_modules, CommonJS
/// through require, the process's whole environment. Trusted code: no sandbox, unlike `run`.
pub fn run_node(script: &Path, args: &[String], stdin: String, timeout: Duration) -> Js {
    // absolute and without `.` or `..` parts: JavaScriptCore names the entry by its normalized URL
    let script = crate::node::lexical(&std::path::absolute(script).unwrap_or_else(|_| script.to_path_buf()));
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let argv: Vec<String> = ["beiming_raea".to_string(), script.display().to_string()].into_iter().chain(args.iter().cloned()).collect();
    let env: serde_json::Map<String, Value> = std::env::vars().map(|(k, v)| (k, Value::String(v))).collect();
    let root = PathBuf::from("/");
    let worker = std::thread::spawn(move || {
        NODE.with(|n| n.set(true));
        run_here(&root, &cwd, Entry::File(script), argv, env, stdin, Vec::new(), timeout)
    });
    worker.join().unwrap_or(Js { exit: 1, stdout: String::new(), stderr: "node: the run panicked\n".into() })
}

/// Runs `entry` in a fresh context on its own thread; `allow` lists the native calls (by name or "prefix.*") it may make.
pub fn run(root: &Path, cwd: &Path, entry: Entry, argv: Vec<String>, env: serde_json::Map<String, Value>, stdin: String, allow: Vec<String>, timeout: Duration) -> Js {
    let root = root.to_path_buf();
    let cwd = cwd.to_path_buf();
    let worker = std::thread::spawn(move || run_here(&root, &cwd, entry, argv, env, stdin, allow, timeout));
    worker.join().unwrap_or(Js { exit: 1, stdout: String::new(), stderr: "js-exec: the run panicked\n".into() })
}

#[allow(clippy::too_many_arguments)]
fn run_here(root: &Path, cwd: &Path, entry: Entry, argv: Vec<String>, env: serde_json::Map<String, Value>, stdin: String, allow: Vec<String>, timeout: Duration) -> Js {
    // js::run_node's tools are trusted: every native call (None); a sandboxed run, only those allowed
    let trusted = NODE.with(|n| n.get());
    crate::ALLOW.with(|a| *a.borrow_mut() = if trusted { None } else { Some(allow) });
    OUT.with(|o| *o.borrow_mut() = (String::new(), String::new()));
    SOURCES.with(|s| s.borrow_mut().clear());
    let loader = match beiming_raea_modules::Loader::new(root, Vec::new()) {
        Ok(l) => l,
        Err(e) => return Js { exit: 1, stdout: String::new(), stderr: format!("js-exec: {e}\n") },
    };
    LOADER.with(|l| *l.borrow_mut() = Some(loader));
    let t0 = Instant::now();
    let mut c = match Engine::default().start() {
        Ok(c) => c,
        Err(e) => return Js { exit: 1, stdout: String::new(), stderr: format!("js-exec: {e}\n") },
    };
    // a script running past the time is stopped by the engine (JavaScriptCore's watchdog, QuickJS's interrupt); the
    // loop below checks the rest
    c.time_limit(timeout);
    let natives: [(&str, beiming_raea_runtime_jsengine::Native); 2] = [("__beiming_raea_out", Box::new(out)), ("__beiming_raea_now", clock())];
    for (name, f) in natives {
        if let Err(e) = c.native(name, f) {
            return Js { exit: 1, stdout: String::new(), stderr: format!("js-exec: {e}\n") };
        }
    }
    let globals = [
        ("__beiming_raea_argv", json!(argv)),
        ("__beiming_raea_env", Value::Object(env)),
        // process.platform in Node's words (darwin, win32, linux): until 0.1.8 Rust's (macos, windows), so the agent
        // shell's every test for a Mac or a Windows PC was false (#169)
        ("__beiming_raea_platform", json!(match std::env::consts::OS { "macos" => "darwin", "windows" => "win32", os => os })),
        ("__beiming_raea_stdin", json!(stdin)),
        ("__beiming_raea_cwd", json!(cwd.display().to_string())),
    ];
    for (k, v) in globals {
        let _ = c.eval(&format!("globalThis.{k} = {v};"), "js-exec");
    }
    if let Err(e) = c.eval(PRELUDE, "prelude") {
        return Js { exit: 1, stdout: String::new(), stderr: format!("js-exec: prelude: {e}\n") };
    }
    let node = NODE.with(|n| n.get());
    if let Err(e) = crate::host::install(&mut *c) {
        return Js { exit: 1, stdout: String::new(), stderr: format!("js-exec: {e}\n") };
    }
    if node {
        if let Err(e) = c.native("__beiming_raea_node", Box::new(crate::node::native)).and_then(|_| c.eval(crate::node::NODE_JS, "node")) {
            return Js { exit: 1, stdout: String::new(), stderr: format!("node: {e}\n") };
        }
    }
    // the entry module
    let (url, js) = match &entry {
        // import.meta.main (Bun's and Node 24's): true in the entry, false in the modules it imports (node.rs)
        Entry::File(p) if node => crate::node::load(p, true).map(|src| (format!("file://{}", p.display()), src)),
        Entry::File(p) => LOADER.with(|l| {
            let mut l = l.borrow_mut();
            let l = l.as_mut().unwrap();
            l.resolve(&p.display().to_string(), &format!("file://{}/", cwd.display())).and_then(|id| l.load(&id)).map(|m| (m.url, m.source)).map_err(|r| r.to_string())
        }),
        Entry::Code { text, ts, dir } => {
            // without `.` or `..` parts: JavaScriptCore names the entry by its normalized URL
            let p = crate::node::lexical(&dir.join(if *ts { "[eval].ts" } else { "[eval].mjs" }));
            if *ts {
                beiming_raea_modules::transpile(&p, text.clone()).map(|m| (format!("file://{}", p.display()), m.source)).map_err(|r| r.to_string())
            } else {
                Ok((format!("file://{}", p.display()), text.clone()))
            }
        }
    }
    .unwrap_or_else(|e| ("file:///[js-exec].mjs".to_string(), format!("throw new Error({:?});", e)));
    // the URL as JavaScriptCore takes it ([eval].ts has brackets)
    let url = url.replace('[', "%5B").replace(']', "%5D");
    let fetch: Fetch = Box::new(|url| {
        if let Some(why) = url.strip_prefix("beiming-raea:refused/") {
            return Err(url::form_urlencoded::parse(format!("x={why}").as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default());
        }
        let url = url.replace("%5B", "[").replace("%5D", "]");
        let js = match SOURCES.with(|s| s.borrow().get(&url).cloned()) {
            Some(js) => js,
            // a file a run_node tool imports by a URL it makes (`await import(pathToFileURL(brief))`: beiming_raea goal reading
            // a project's brief.ts), loaded when it's asked for; a query (`?v=2`, to read a file again) names the same file
            None if NODE.with(|n| n.get()) && url.starts_with("file://") => {
                let path = url::Url::parse(&url).ok().and_then(|u| u.to_file_path().ok()).ok_or_else(|| format!("{url}: not a file"))?;
                let src = crate::node::load(&path, false)?;
                SOURCES.with(|s| s.borrow_mut().insert(url.clone(), src.clone()));
                src
            }
            None => return Err(format!("{url}: not loaded")),
        };
        Ok(rewrite(&url, &js))
    });
    let js = rewrite(&url.replace("%5B", "[").replace("%5D", "]"), &js);
    let result: Result<(), String> = (|| {
        c.module(&url, &js, fetch, "__beiming_raea_entry")?;
        let entry = beiming_raea_runtime_jsengine::watch(&mut *c, "__beiming_raea_entry")?;
        // the loop: due timers (microtasks drain after each call), until the module has settled and nothing is pending
        loop {
            if t0.elapsed() > timeout {
                return Err("__beiming_raea_timeout".into());
            }
            let next = match c.call("__beiming_raea_timers", &[Arg::Num(now_ms())]) {
                Some(Ok(n)) if n.is_finite() => n,
                Some(Err(e)) => return Err(e),
                _ => -1.0,
            };
            if next < 0.0 {
                // done, or nothing scheduled can settle it: a few more turns for the module loader's own jobs (an
                // import fetched and failed settles over several)
                for _ in 0..8 {
                    if entry.borrow().is_some() {
                        break;
                    }
                    let _ = c.eval("0", "turn");
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(next.clamp(0.0, 50.0) as u64));
        }
        let settled = entry.borrow().clone();
        match settled {
            Some(Err(reason)) => Err(reason),
            _ => Ok(()),
        }
    })();
    let mut exit = 0;
    // process.exit called where its throw can't reach the entry (a promise's callback: `main().then((c) => process.exit(c))`)
    // still ends the run with its code: the prelude kept it, and the timers stopped
    let _ = c.eval("globalThis.__beiming_raea_exited_code = () => globalThis.__beiming_raea_exited ?? -999999;", "exited");
    let exited = match c.call("__beiming_raea_exited_code", &[]) {
        Some(Ok(n)) if n != -999999.0 => Some(n as i32),
        _ => None,
    };
    if let (Ok(()), Some(code)) = (&result, exited) {
        exit = code;
    } else if let Err(e) = result {
        if e == "__beiming_raea_timeout" || beiming_raea_runtime_jsengine::stopped(&e) {
            exit = 124;
            OUT.with(|o| o.borrow_mut().1.push_str(&format!("js-exec: stopped after {} ms\n", timeout.as_millis())));
        } else if let Some(code) = e.split("__beiming_raea_exit:").nth(1).and_then(|c| c.split(|ch: char| !ch.is_ascii_digit() && ch != '-').next()).and_then(|c| c.parse::<i32>().ok()) {
            exit = code;
        } else {
            exit = 1;
            OUT.with(|o| o.borrow_mut().1.push_str(&format!("{e}\n")));
        }
    } else if node {
        // Node's process.exitCode: the status a script that ends on its own leaves (engine/cli's native.ts sets it, so a
        // shell verb's refusal exits 1)
        let _ = c.eval("globalThis.__beiming_raea_exit_code = () => { const n = Number(globalThis.process?.exitCode ?? 0); return Number.isInteger(n) ? n : 1; };", "exit-code");
        if let Some(Ok(n)) = c.call("__beiming_raea_exit_code", &[]) {
            exit = n as i32;
        }
    }
    drop(c);
    SOURCES.with(|s| s.borrow_mut().clear());
    let (stdout, stderr) = OUT.with(|o| std::mem::take(&mut *o.borrow_mut()));
    Js { exit, stdout, stderr }
}

/// `js.run`: the call the shell's js-exec makes.
pub(crate) fn call(v: &Value) -> R<Value> {
    let root = PathBuf::from(s(v, "root")?);
    let cwd = PathBuf::from(s(v, "cwd")?);
    let entry = match (v.get("file").and_then(Value::as_str), v.get("code").and_then(Value::as_str)) {
        (Some(f), _) => Entry::File(PathBuf::from(f)),
        (None, Some(c)) => Entry::Code { text: c.to_string(), ts: v.get("ts").and_then(Value::as_bool).unwrap_or(true), dir: cwd.clone() },
        _ => return Err("js.run: a file or code".into()),
    };
    let argv: Vec<String> = v.get("argv").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let env = v.get("env").and_then(Value::as_object).cloned().unwrap_or_default();
    let stdin = v.get("stdin").and_then(Value::as_str).unwrap_or("").to_string();
    let allow: Vec<String> = v.get("allow").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_else(|| vec!["web.*".into(), "url.*".into(), "zlib.*".into(), "host.platform".into()]);
    let ms = v.get("timeoutMs").and_then(Value::as_u64).unwrap_or(30_000);
    let r = run(&root, &cwd, entry, argv, env, stdin, allow, Duration::from_millis(ms));
    Ok(json!({"exit": r.exit, "stdout": r.stdout, "stderr": r.stderr}))
}
