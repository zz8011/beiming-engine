//! The page's fonts as the native render draws them (docs/playables.feature PA8). A composition's page draws with
//! beiming_raea's bundled faces (core/fonts: Fontsource latin subsets, a few weights a family), each family the page names
//! aliased onto one (Helvetica, Arial and SF Pro draw as Inter, Times as EB Garamond, ...) and each weight drawn by the
//! nearest face (core/fonts `face`). A phone has none of them, so brick-rush's Inter fell back to a serif. The export
//! inlines, for every family the game's script names that beiming_raea aliases, its faces as @font-face data URLs under that
//! name, each face's weight a range that makes the browser's choice the native one (Inter 400/700/900: 1-550, 551-800,
//! 801-1000; a weight halfway between two faces takes the lighter, as `face`'s first-found minimum does). The page's
//! own default family is Inter, the native page's.

use base64::Engine;
use std::collections::BTreeMap;

/// The family a page with no family of its own draws in
const DEFAULT: &str = "Inter";

/// Each family name the script writes (fontFamily values and CSS font-family declarations), as written, with the
/// bundled family beiming_raea draws it as; the default first
pub fn families(script: &str) -> Vec<(String, &'static str)> {
    let mut out: Vec<(String, &'static str)> = vec![(DEFAULT.into(), "inter")];
    let res = [
        r#"fontFamily["']?\s*:\s*["'`]([^"'`]+)["'`]"#,
        r#"font-family\s*:\s*([^;"'`}]+)"#,
    ];
    for re in res {
        let re = regex::Regex::new(re).expect("a valid pattern");
        for cap in re.captures_iter(script) {
            for name in cap[1].split(',') {
                let name = name.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                if let Some(c) = beiming_raea_core_fonts::canonical(name) {
                    if !out.iter().any(|(n, _)| n.eq_ignore_ascii_case(name)) {
                        out.push((name.to_string(), c));
                    }
                }
            }
        }
    }
    out
}

/// A bundled family's faces as (weight range, style, woff2): each style's weights split halfway between neighbours,
/// the halfway weight to the lighter face
pub fn faces(canonical: &str) -> Vec<((u16, u16), &'static str, &'static [u8])> {
    let mut by_style: BTreeMap<&str, Vec<(u16, &'static [u8])>> = BTreeMap::new();
    for (f, w, st, bytes) in beiming_raea_core_fonts::BUNDLED {
        if *f == canonical {
            by_style
                .entry(st)
                .or_default()
                .push((w.parse().unwrap_or(400), bytes));
        }
    }
    let mut out = Vec::new();
    for (st, mut ws) in by_style {
        ws.sort_by_key(|(w, _)| *w);
        let mut lo = 1u16;
        for (i, (w, bytes)) in ws.iter().enumerate() {
            let hi = ws.get(i + 1).map_or(1000, |(next, _)| (w + next) / 2);
            out.push(((lo, hi), st, *bytes));
            lo = hi + 1;
        }
    }
    out
}

/// The page's <style>: each family the script names that beiming_raea aliases, its faces inlined under that name, and the
/// page's default family
pub fn style(script: &str) -> String {
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut css = String::from("<style>\n");
    for (name, canonical) in families(script) {
        for ((lo, hi), st, bytes) in faces(canonical) {
            css.push_str(&format!(
                "@font-face{{font-family:\"{}\";font-style:{st};font-weight:{lo} {hi};src:url(data:font/woff2;base64,{}) format(\"woff2\")}}\n",
                name.replace('"', ""),
                b64.encode(bytes)
            ));
        }
    }
    css.push_str(&format!("html,body{{font-family:\"{DEFAULT}\"}}\n</style>"));
    css
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_family_the_game_names_is_aliased_as_the_native_page_does() {
        let script = r#"h("div",{style:{fontFamily:"Inter, system-ui, sans-serif",fontWeight:900}});x={fontFamily:'Helvetica Neue'};y="b{font-family: Georgia, serif;}""#;
        let f = families(script);
        assert_eq!(
            f,
            [
                ("Inter".to_string(), "inter"),
                ("Helvetica Neue".into(), "inter"),
                ("Georgia".into(), "eb-garamond")
            ]
        );
    }

    #[test]
    fn a_weight_takes_the_face_the_native_page_takes() {
        let r: Vec<(u16, u16)> = faces("inter").iter().map(|(r, _, _)| *r).collect();
        assert_eq!(r, [(1, 550), (551, 800), (801, 1000)]);
        // the native pick for each weight is the face whose range holds it
        for w in [100u16, 400, 550, 551, 700, 800, 801, 900] {
            let native = beiming_raea_core_fonts::face("Inter", w, false).unwrap();
            let ours = faces("inter")
                .into_iter()
                .find(|((lo, hi), _, _)| (*lo..=*hi).contains(&w))
                .unwrap()
                .2;
            assert!(native == ours, "weight {w}");
        }
    }

    #[test]
    fn the_style_holds_inter_and_sets_the_default() {
        let css = style("var x=1;");
        assert_eq!(css.matches("@font-face").count(), 3);
        assert!(
            css.contains("font-weight:801 1000")
                && css.contains("html,body{font-family:\"Inter\"}")
        );
        assert!(css.len() < 110_000, "{} bytes", css.len());
    }
}
