//! Layers hidden by key (BEIMING_RAEA_HIDE_LAYERS), as the layer pass's oracle needs them (bench/layers/oracle.sh): a page
//! element as CSS (this), a 3D part as its Visibility (runtime/scene). And the footage hidden (BEIMING_RAEA_HIDE_MEDIA), for
//! the CapCut export (docs/capcut.feature CC2b): `1` hides every <Video> drawn from a file and the backgrounds of what
//! holds one, so what's left is what beiming_raea draws over the footage; `under` keeps only those backgrounds, what beiming-raea
//! draws under it. And one layer of an export in layers (BEIMING_RAEA_LAYER, docs/layers.feature LA2a): `captions` draws only
//! what is marked data-beiming-raea-role="caption", `graphics` and `under` what BEIMING_RAEA_HIDE_MEDIA's `1` and `under` draw, less
//! the captions.

use crate::Layer;

/// What a caption is marked with (docs/layers.feature LA1a): its element and everything inside it.
pub const CAPTION: &str = r#"[data-beiming-raea-role="caption"], [data-beiming-raea-role="caption"] *"#;

/// What holds a caption, outside it: drawn in the captions layer only so the caption inside it is.
const HOLDS: &str = r#":has([data-beiming-raea-role="caption"]):not([data-beiming-raea-role="caption"] *)"#;

/// BEIMING_RAEA_HIDE_LAYERS: the layers keyed (a key a line or comma) drawn hidden, each element with its stamps and all
/// inside it; BEIMING_RAEA_HIDE_MEDIA: the footage (the page's only elements with data-beiming-raea-src) and what's over it or under
/// it, as above; BEIMING_RAEA_LAYER: one layer of an export (captions, graphics, under, or behind:FILE, what's drawn behind
/// the footage of FILE where it's a picture in picture), which wins over BEIMING_RAEA_HIDE_MEDIA; as page CSS. None when none
/// of them hides anything.
pub fn hidden_css() -> Option<String> {
    let var = |k: &str| std::env::var(k).ok();
    hiding_css(&var("BEIMING_RAEA_HIDE_LAYERS").unwrap_or_default(), var("BEIMING_RAEA_HIDE_MEDIA").as_deref(), var("BEIMING_RAEA_LAYER").as_deref())
}

/// `hidden_css` from its three settings' values, read from nowhere else. A BEIMING_RAEA_LAYER it doesn't know draws the page
/// as it is, and says so.
pub fn hiding_css(keys: &str, media: Option<&str>, layer: Option<&str>) -> Option<String> {
    let mut hide: Vec<String> = keys.split([',', '\n']).filter(|k| !k.trim().is_empty()).map(|k| layer_selector(k.trim())).collect();
    let mut css = String::new();
    // the footage hidden as BEIMING_RAEA_HIDE_MEDIA's `1` or `under` hides it
    fn footage(hide: &mut Vec<String>, css: &mut String, mode: &str) {
        match mode {
            // an element holding footage paints its background before it, under it
            "1" => {
                hide.push("[data-beiming-raea-src]".into());
                css.push_str(":has([data-beiming-raea-src]) { background: transparent !important; box-shadow: none !important; }\n");
            }
            "under" => {
                hide.extend(["[data-beiming-raea-src]".into(), ":not(:has([data-beiming-raea-src]))".into()]);
                css.push_str(":has([data-beiming-raea-src]) { color: transparent !important; text-shadow: none !important; }\n");
            }
            _ => {}
        }
    }
    match layer {
        Some("captions") => {
            // the page draws nothing inside a hidden element (vendor/blitz-paint render.rs), so what holds a caption is
            // cleared rather than hidden, as BEIMING_RAEA_HIDE_MEDIA's `under` clears what holds footage, and everything else
            // is hidden; the root's background is cleared too, which the canvas takes from it
            css.push_str("html, body { background: transparent !important; }\n");
            css.push_str(&format!("{HOLDS} {{ background: transparent !important; border-color: transparent !important; box-shadow: none !important; outline: none !important; }}\n"));
            hide.push(format!(":not({HOLDS}, [data-beiming-raea-role=\"caption\"], [data-beiming-raea-role=\"caption\"] *)"));
        }
        // what's drawn behind one picture in picture (docs/layers.feature LA2c): the backgrounds of what holds that
        // file and no other footage (its card); what also holds other footage is cleared, not hidden, since the page
        // draws nothing inside a hidden element; the footage and everything else hidden
        Some(l) if l.starts_with("behind:") => {
            let src = serde_json::to_string(&l["behind:".len()..]).unwrap_or_default();
            let holds = format!(":has([data-beiming-raea-src={src}])");
            css.push_str("html, body { background: transparent !important; }\n");
            css.push_str(&format!("{holds} {{ color: transparent !important; text-shadow: none !important; }}\n"));
            css.push_str(&format!("{holds}:has([data-beiming-raea-src]:not([data-beiming-raea-src={src}])) {{ background: transparent !important; border-color: transparent !important; box-shadow: none !important; outline: none !important; }}\n"));
            hide.push(format!(":not({holds})"));
        }
        Some(mode @ ("graphics" | "under")) => {
            footage(&mut hide, &mut css, if mode == "graphics" { "1" } else { "under" });
            hide.push(CAPTION.into());
        }
        Some(other) => eprintln!("beiming_raea: BEIMING_RAEA_LAYER={other} isn't a layer (captions, graphics, under or behind:FILE); the page is drawn whole"),
        None => footage(&mut hide, &mut css, media.unwrap_or_default()),
    }
    if !hide.is_empty() {
        css.push_str(&format!("{} {{ visibility: hidden !important; }}", hide.join(", ")));
    }
    (!css.is_empty()).then_some(css)
}

/// Whether an export's layer (BEIMING_RAEA_LAYER's value) draws the composition's 3D: only the layer under the page does
/// (docs/layers.feature LA2a). The 3D is drawn first and the whole page over it, footage included, so it's under
/// everything the page draws. It's drawn by Bevy, not the page, so the page's CSS can't hide it: runtime/scene leaves
/// its parts out of the captions and graphics layers instead.
pub fn draws_3d(layer: Option<&str>) -> bool {
    !matches!(layer, Some("captions" | "graphics")) && !layer.is_some_and(|l| l.starts_with("behind:"))
}

/// Whether an export's layer draws a part of the 3D of `kind` (runtime/scene's): every part, or in a layer that draws
/// none of the 3D (draws_3d) only its cameras, so its view still renders, empty.
pub fn draws_part(layer: Option<&str>, kind: &str) -> bool {
    draws_3d(layer) || matches!(kind, "camera" | "rendercam")
}

/// The CSS selector of the element a layer key names, and of everything inside it: "loc[#index][|use|use…]" as its
/// data-beiming-raea-loc, data-beiming-raea-idx and data-beiming-raea-use (engine/bundle stamp.rs)
pub fn layer_selector(key: &str) -> String {
    let l = Layer::of(key.to_string(), "element", String::new(), None, None);
    let q = |v: &str| serde_json::to_string(v).unwrap_or_default();
    let mut sel = format!("[data-beiming-raea-loc={}]", q(&l.loc));
    sel.push_str(&l.index.map_or_else(|| ":not([data-beiming-raea-idx])".to_string(), |i| format!("[data-beiming-raea-idx={}]", q(&i))));
    sel.push_str(&Some(l.uses.join("|")).filter(|u| !u.is_empty()).map_or_else(|| ":not([data-beiming-raea-use])".to_string(), |u| format!("[data-beiming-raea-use={}]", q(&u))));
    format!("{sel}, {sel} *")
}
