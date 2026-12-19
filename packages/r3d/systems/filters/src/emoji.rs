//! Bitmap emoji whose PNG Vello doesn't draw: grey ones. Apple Color Emoji keeps 52 of its glyphs as grey + alpha PNGs
//! (💬 and 🗨 among them), and Vello's glyph run asks png for RGBA with a transformation that adds alpha and leaves
//! grey as it is, logs "Unsupported `output_color_type`" and skips the glyph: its space was kept and nothing drawn
//! (#262). Those glyphs are taken out of the run and drawn here, as images placed the way Vello places a bitmap glyph.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use anyrender::Glyph;
use skrifa::bitmap::{BitmapData, BitmapFormat, Origin};
use skrifa::raw::TableProvider;
use skrifa::{GlyphId, MetadataProvider, instance::Size};
use vello::kurbo::{Affine, Vec2};
use vello::peniko::{Blob, FontData, ImageAlphaType, ImageData, ImageFormat};

thread_local! {
    /// a font (its data's id and index) with bitmap strikes: its units per em, and whether it's Apple Color Emoji; None for a font with none
    static FONTS: RefCell<HashMap<(u64, u32), Option<(f32, bool)>>> = RefCell::new(HashMap::new());
    /// a glyph's picture once decoded (font, glyph, strike), so the same image is drawn each frame
    static PICTURES: RefCell<HashMap<(u64, u32, u32, u32), Option<ImageData>>> = RefCell::new(HashMap::new());
}

/// A PNG's colour type Vello's glyph run draws: truecolour, with alpha or without (2 and 6); grey and palette ones it skips.
fn vello_draws(png: &[u8]) -> bool {
    png.get(25).is_none_or(|t| matches!(t, 2 | 6))
}

/// A PNG as RGBA8, grey and palette ones expanded.
pub(crate) fn rgba(data: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(data));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16 | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    buf.truncate(info.buffer_size());
    if info.color_type == png::ColorType::Indexed {
        return None;
    }
    // each pixel's samples as four: grey (1 or 2 samples) spread over the three colours, and alpha the last sample
    // of an even count, opaque otherwise
    let n = info.color_type.samples();
    let mut px = Vec::with_capacity(buf.len() / n * 4);
    for p in buf.chunks_exact(n) {
        let a = if n % 2 == 0 { p[n - 1] } else { 255 };
        px.extend_from_slice(&if n < 3 { [p[0], p[0], p[0], a] } else { [p[0], p[1], p[2], a] });
    }
    (px.len() as u64 == u64::from(info.width) * u64::from(info.height) * 4).then_some((info.width, info.height, px))
}

/// The glyphs of a run Vello would skip, each as its picture and where it goes in the run's space, and the rest of the
/// run for Vello; None when the run has none (every font without bitmaps, nearly every emoji).
pub(crate) fn skipped(font: &FontData, font_size: f32, glyph_transform: Option<Affine>, glyphs: impl Iterator<Item = Glyph> + Clone) -> Option<(Vec<Glyph>, Vec<(ImageData, Affine)>)> {
    let key = (font.data.id(), font.index);
    let known = FONTS.with_borrow(|f| f.get(&key).copied());
    if known == Some(None) {
        return None;
    }
    let face = skrifa::FontRef::from_index(font.data.as_ref(), font.index).ok()?;
    let strikes = face.bitmap_strikes();
    let (upem, apple) = match known {
        Some(Some(k)) => k,
        _ => {
            let k = strikes.format().and_then(|format| {
                let upem = f32::from(face.head().ok()?.units_per_em());
                let apple = format == BitmapFormat::Sbix && face.localized_strings(skrifa::string::StringId::POSTSCRIPT_NAME).any(|n| n.chars().eq("AppleColorEmoji".chars()));
                Some((upem, apple))
            });
            FONTS.with(|f| f.borrow_mut().insert(key, k));
            k?
        }
    };
    let png_of = |g: &Glyph| match strikes.glyph_for_size(Size::new(font_size), GlyphId::new(g.id)) {
        Some(b) => match b.data {
            BitmapData::Png(d) if !vello_draws(d) => Some((b, d)),
            _ => None,
        },
        None => None,
    };
    if !glyphs.clone().any(|g| png_of(&g).is_some()) {
        return None;
    }
    let (mut rest, mut ours) = (Vec::new(), Vec::new());
    for g in glyphs {
        let Some((b, data)) = png_of(&g) else {
            rest.push(g);
            continue;
        };
        let pic = PICTURES.with(|p| {
            p.borrow_mut()
                .entry((key.0, key.1, g.id, b.ppem_y.to_bits()))
                .or_insert_with(|| rgba(data).filter(|&(w, h, _)| w == b.width && h == b.height).map(|(width, height, px)| ImageData { data: Blob::new(Arc::new(px)), format: ImageFormat::Rgba8, alpha_type: ImageAlphaType::Alpha, width, height }))
                .clone()
        });
        // one png can't read is left out, as Vello leaves it
        let Some(pic) = pic else { continue };
        // Vello's placement of a bitmap glyph (scene.rs, after Skia's): Apple Color Emoji an eighth of the size down
        let outer = if apple { Vec2::new(0.0, f64::from(font_size) / 8.0) } else { Vec2::new(f64::from(b.bearing_x * font_size / upem), -f64::from(b.bearing_y * font_size / upem)) };
        let mut at = Affine::translate((f64::from(g.x), f64::from(g.y))) * Affine::translate(outer) * Affine::scale(f64::from(font_size / b.ppem_y)) * Affine::translate((f64::from(b.inner_bearing_x), -f64::from(b.inner_bearing_y)));
        if matches!(b.placement_origin, Origin::BottomLeft) {
            at *= Affine::translate((0.0, -f64::from(pic.height)));
        }
        if let Some(t) = glyph_transform {
            at *= t;
        }
        ours.push((pic, at));
    }
    Some((rest, ours))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a 2 x 1 PNG of colour type `kind`, 8 bits a channel, its rows given unfiltered
    fn png_of(kind: png::ColorType, row: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = png::Encoder::new(&mut out, 2, 1);
        e.set_color(kind);
        e.set_depth(png::BitDepth::Eight);
        e.write_header().unwrap().write_image_data(row).unwrap();
        out
    }

    #[test]
    fn a_grey_png_is_the_one_vello_skips_and_reads_as_rgba() {
        // #262: 💬 in Apple Color Emoji is grey + alpha
        let grey = png_of(png::ColorType::GrayscaleAlpha, &[200, 255, 10, 128]);
        assert!(!vello_draws(&grey));
        assert_eq!(rgba(&grey), Some((2, 1, vec![200, 200, 200, 255, 10, 10, 10, 128])));
        let colour = png_of(png::ColorType::Rgba, &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert!(vello_draws(&colour) && vello_draws(&png_of(png::ColorType::Rgb, &[1, 2, 3, 4, 5, 6])));
        assert_eq!(rgba(&colour), Some((2, 1, vec![1, 2, 3, 4, 5, 6, 7, 8])));
        assert_eq!(rgba(&png_of(png::ColorType::Grayscale, &[7, 9])), Some((2, 1, vec![7, 7, 7, 255, 9, 9, 9, 255])));
    }
}
