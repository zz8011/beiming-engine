//! The ecs.* calls as a wasm module (docs/playables.feature PA12): a playable carries Bevy's own world, so a game on
//! beiming_raea/ecs keeps the tables, queries and parent/child it has natively. sdk/playable/ecs/build.sh builds it as a
//! cdylib for wasm32-unknown-unknown; the page's host/ecs.ts calls `beiming_raea_call` the way beiming_raea's V8 calls `__beiming_raea_call`.
//! Strings cross as UTF-8 in memory the page asks for with `beiming_raea_alloc`; the answer is `o` and the value's JSON, or
//! `e` and the message, where `beiming_raea_call` returns (its address in the high 32 bits, its length in the low), until the
//! next call.

use std::cell::RefCell;

thread_local! {
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// `len` bytes the page writes a call's name or arguments into, freed by `beiming_raea_free`
#[unsafe(no_mangle)]
pub extern "C" fn beiming_raea_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `p` came from `beiming_raea_alloc(len)` and isn't used after
#[unsafe(no_mangle)]
pub unsafe extern "C" fn beiming_raea_free(p: *mut u8, len: usize) {
    // SAFETY: beiming_raea_alloc made it with this capacity
    drop(unsafe { Vec::from_raw_parts(p, 0, len.max(1)) });
}

/// # Safety
/// each pointer holds that many bytes of UTF-8 the page wrote (beiming_raea_alloc's)
#[unsafe(no_mangle)]
pub unsafe extern "C" fn beiming_raea_call(
    name: *const u8,
    name_len: usize,
    args: *const u8,
    args_len: usize,
) -> u64 {
    // SAFETY: the page wrote these bytes where beiming_raea_alloc said
    let (name, args) = unsafe {
        (
            std::slice::from_raw_parts(name, name_len),
            std::slice::from_raw_parts(args, args_len),
        )
    };
    let answer = match (
        std::str::from_utf8(name),
        serde_json::from_slice::<serde_json::Value>(args),
    ) {
        (Ok(n), Ok(a)) => super::call(n, &a).map(|v| v.to_string()),
        _ => Err("a call's name and arguments are UTF-8 JSON".into()),
    };
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        *o = match answer {
            Ok(v) => format!("o{v}"),
            Err(e) => format!("e{e}"),
        }
        .into_bytes();
        ((o.as_ptr() as u64) << 32) | o.len() as u64
    })
}
