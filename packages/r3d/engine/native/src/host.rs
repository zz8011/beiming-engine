//! The native-call layer on a JS engine: `__beiming_r3d_call` (the registry, under this thread's allow list) and the web shims
//! bundles expect, on any engine beiming_r3d-runtime-jsengine has.

use beiming_r3d_runtime_jsengine::{JsEngine, Ret, arg};

/// `__beiming_r3d_call` on the engine's global, then the web shims run in it.
pub fn install(js: &mut dyn JsEngine) -> Result<(), String> {
    js.native("__beiming_r3d_call", Box::new(beiming_r3d_call))?;
    js.eval(crate::WEB_JS, "web.js").map_err(|e| format!("web.js: {e}"))
}

/// `__beiming_r3d_call(name, json)`: the call `name` with its JSON arguments, if this thread allows it; its JSON answer.
fn beiming_r3d_call(a: &[String]) -> Result<Ret, String> {
    let name = arg(a, 0);
    if !crate::allowed(name) {
        return Err(format!("{name}: not allowed here"));
    }
    let v: serde_json::Value = a.get(1).and_then(|j| serde_json::from_str(j).ok()).unwrap_or(serde_json::Value::Null);
    crate::call(name, &v).map(|out| Ret::Str(out.to_string())).map_err(|e| format!("{name}: {e}"))
}
