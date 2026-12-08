//! Pictures given inline (a data: URL, raster or SVG) and a panel's, as RGBA, and the mip chain a panel's texture takes.

use super::*;

/// A picture given inline as a data: URL (`data:image/png;base64,...`, `data:image/svg+xml;utf8,<svg ...>`), decoded in
/// memory: a raster through `image`, an SVG drawn by usvg and vello_cpu at its own size (at least 512 px on its long
/// side, at most 4096). Before this a data: URL was read as a file path and failed ("map: .../data:image/svg+xml...: No
/// such file"), the way the legacy app's agent first wrote a label into a perfume shot.
pub fn data_picture(src: &str) -> Result<image::RgbaImage, String> {
    let (mime, bytes) = beiming_raea_io_net::data_url(src).ok_or("a data: URL that doesn't decode")?;
    let svg = mime == "image/svg+xml" || (mime.is_empty() && bytes.trim_ascii_start().starts_with(b"<svg"));
    if !svg {
        return image::load_from_memory(&bytes).map(|i| i.to_rgba8()).map_err(|e| format!("a {mime} picture: {e}"));
    }
    svg_picture(&bytes)
}

/// An SVG's bytes drawn by resvg, at least 512 px on its long side, at most 4096.
#[cfg(feature = "native")]
pub fn svg_picture(bytes: &[u8]) -> Result<image::RgbaImage, String> {
    let tree = resvg::usvg::Tree::from_data(bytes, &resvg::usvg::Options::default()).map_err(|e| format!("its SVG: {e}"))?;
    let (sw, sh) = (tree.size().width().max(1.0), tree.size().height().max(1.0));
    let k = (512.0 / sw.max(sh)).max(1.0).min(4096.0 / sw.max(sh));
    let (w, h) = ((sw * k).round().max(1.0) as u32, (sh * k).round().max(1.0) as u32);
    let mut pm = resvg::tiny_skia::Pixmap::new(w, h).ok_or("the SVG's size")?;
    resvg::render(&tree, resvg::tiny_skia::Transform::from_scale(k, k), &mut pm.as_mut());
    let mut px = pm.take();
    // resvg paints premultiplied alpha; a texture wants it straight
    for p in px.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a > 0 && a < 255 {
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    image::RgbaImage::from_raw(w, h, px).ok_or_else(|| "the SVG's pixels".to_string())
}

/// Without native the CPU's SVG renderer isn't linked (a browser build can draw an SVG in the page instead).
#[cfg(not(feature = "native"))]
pub fn svg_picture(_bytes: &[u8]) -> Result<image::RgbaImage, String> {
    Err("an SVG picture: SVG textures are drawn only in the native build".into())
}

#[cfg(all(test, feature = "native"))]
mod data_url_tests {
    /// data: URL pictures decode in memory: an SVG (utf8, percent-escaped) drawn at least 512 px wide with its fill, and
    /// a base64 PNG to its own pixels
    #[test]
    fn data_pictures_decode() {
        let svg = super::data_picture("data:image/svg+xml;utf8,<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"64\" height=\"32\"><rect width=\"64\" height=\"32\" fill=\"%23ff0000\"/></svg>").unwrap();
        assert_eq!(svg.dimensions(), (512, 256));
        assert_eq!(svg.get_pixel(100, 100).0, [255, 0, 0, 255]);
        let mut png = Vec::new();
        image::RgbaImage::from_pixel(3, 2, image::Rgba([0, 128, 255, 255])).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        use base64::Engine as _;
        let url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png));
        let pic = super::data_picture(&url).unwrap();
        assert_eq!((pic.dimensions(), pic.get_pixel(2, 1).0), ((3, 2), [0, 128, 255, 255]));
        assert!(super::data_picture("data:image/png;base64,!!!").is_err());
    }
}

/// A panel's picture: inline (a data: URL, raster or SVG) or a file.
pub fn panel_picture(src: &str, inserted: &[Tup], dir: &Path) -> Result<image::RgbaImage, String> {
    if src.starts_with("data:") {
        return data_picture(src).map_err(|e| format!("src (a data: URL): {e}"));
    }
    let path = resolve_src(inserted, src, dir)?;
    Ok(image::open(&path).map_err(|e| format!("{}: {e}", path.display()))?.to_rgba8())
}

/// A panel's texture. A panel is usually drawn smaller than it was painted: a full mip chain and trilinear, anisotropic
/// sampling keep its text from shimmering as it moves (without them a 2x minified glyph flickers).
pub fn panel_image(pic: image::RgbaImage) -> Image {
    let (pw, ph) = pic.dimensions();
    let (data, levels) = mip_chain(pic.into_raw(), pw, ph);
    let mut img = Image::new(
        bevy::render::render_resource::Extent3d { width: pw, height: ph, depth_or_array_layers: 1 },
        bevy::render::render_resource::TextureDimension::D2,
        data,
        TextureFormat::Rgba8UnormSrgb,
        bevy::asset::RenderAssetUsages::default(),
    );
    img.texture_descriptor.mip_level_count = levels;
    img.sampler = bevy::image::ImageSampler::Descriptor(bevy::image::ImageSamplerDescriptor {
        anisotropy_clamp: 16,
        ..bevy::image::ImageSamplerDescriptor::linear()
    });
    img
}

/// Straight-alpha RGBA8 (sRGB) as premultiplied-alpha RGBA8 (the colour premultiplied in linear light, then encoded), with
/// every mip level after it (2x2 box averages of the premultiplied linear values): the data and the level count, for a
/// texture sampled trilinearly and blended premultiplied.
pub fn mip_chain(data: Vec<u8>, w: u32, h: u32) -> (Vec<u8>, u32) {
    let to_lin: Vec<f32> = (0..256).map(|i| {
        let c = i as f32 / 255.0;
        if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    }).collect();
    let to_srgb = |l: f32| -> u8 {
        let c = if l <= 0.0031308 { l * 12.92 } else { 1.055 * l.powf(1.0 / 2.4) - 0.055 };
        (c.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
    };
    // level 0, premultiplied, kept in linear floats for the averages
    let mut cur: Vec<[f32; 4]> = data.chunks_exact(4).map(|p| {
        let a = p[3] as f32 / 255.0;
        [to_lin[p[0] as usize] * a, to_lin[p[1] as usize] * a, to_lin[p[2] as usize] * a, a]
    }).collect();
    let encode = |px: &[[f32; 4]], out: &mut Vec<u8>| {
        for p in px {
            out.extend_from_slice(&[to_srgb(p[0]), to_srgb(p[1]), to_srgb(p[2]), (p[3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8]);
        }
    };
    let mut out = Vec::with_capacity(data.len() * 4 / 3 + 16);
    encode(&cur, &mut out);
    let (mut cw, mut ch) = (w as usize, h as usize);
    let mut levels = 1;
    while cw > 1 || ch > 1 {
        let (nw, nh) = ((cw / 2).max(1), (ch / 2).max(1));
        let mut next = vec![[0f32; 4]; nw * nh];
        for y in 0..nh {
            for x in 0..nw {
                let mut acc = [0f32; 4];
                for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                    let p = cur[(y * 2 + dy).min(ch - 1) * cw + (x * 2 + dx).min(cw - 1)];
                    for c in 0..4 {
                        acc[c] += p[c] / 4.0;
                    }
                }
                next[y * nw + x] = acc;
            }
        }
        encode(&next, &mut out);
        cur = next;
        (cw, ch) = (nw, nh);
        levels += 1;
    }
    (out, levels)
}

#[cfg(test)]
mod screen_map_tests {
    use super::*;

    #[derive(Resource)]
    struct Panel(Handle<Image>);

    fn named(world: &mut World, src: &str) -> Option<Handle<Image>> {
        (src == "beiming_raea-screen:panel@8x4").then(|| world.resource::<Panel>().0.clone())
    }

    /// A UiTexture's image (beiming_raea-screen:name@WxH) is the texture of whichever map names it, the same handle its UI is
    /// drawn into: as the emissive map a panel glows, and shows under Solari, which draws no unlit surface. Before, only
    /// the base colour looked it up and an emissive one was refused as a missing file.
    #[test]
    fn a_screen_image_is_the_texture_of_any_map() {
        let mut world = World::new();
        world.init_resource::<Assets<Image>>();
        let h = world.resource_mut::<Assets<Image>>().add(Image::default());
        world.insert_resource(Panel(h.clone()));
        world.insert_resource(NamedImages(named));
        let mut vals = BTreeMap::new();
        for k in ["map", "emissive_map", "normal_map", "ao_map", "mr_map"] {
            vals.insert(k.to_string(), V::S("beiming_raea-screen:panel@8x4".into()));
        }
        let t = Tup { kind: "mesh".into(), id: "panel".into(), vals };
        let m = material(&mut world, &t, &[], Path::new(".")).unwrap();
        for (slot, tex) in [("map", &m.base_color_texture), ("emissive", &m.emissive_texture), ("normal", &m.normal_map_texture), ("ao", &m.occlusion_texture), ("mr", &m.metallic_roughness_texture)] {
            assert_eq!(tex.as_ref(), Some(&h), "{slot}");
        }
        // a screen nobody draws is still a file name, and a missing file is refused
        let mut vals = BTreeMap::new();
        vals.insert("emissive_map".to_string(), V::S("beiming_raea-screen:other@8x4".into()));
        let t = Tup { kind: "mesh".into(), id: "panel".into(), vals };
        assert!(material(&mut world, &t, &[], Path::new(".")).is_err());
    }

    /// A camera's image ("render:NAME:WxH", docs/r3f.feature R3F23a) is the texture of a map that names it: the image
    /// that camera draws into, whichever of them names it first.
    #[test]
    fn a_render_image_is_the_texture_of_a_map() {
        let mut world = World::new();
        world.init_resource::<Assets<Image>>();
        let mut vals = BTreeMap::new();
        vals.insert("map".to_string(), V::S("render:fbo:64x32".into()));
        let t = Tup { kind: "mesh".into(), id: "plane".into(), vals };
        let m = material(&mut world, &t, &[], Path::new(".")).unwrap();
        let drawn = RenderImages::image(&mut world, "render:fbo:64x32", None).unwrap();
        assert_eq!(m.base_color_texture, Some(drawn));
    }

    /// RM9: a map's BC7 chain is 16 bytes a block on every level (a level under 4 texels a side is one block), is
    /// the same blocks read back from the cache, and a picture whose sides aren't multiples of 4 is resampled to whole blocks
    #[test]
    fn a_map_is_bc7_with_its_mips_and_read_back_the_same() {
        super::set_block_compression(true);
        let pic = image::RgbaImage::from_fn(64, 16, |x, y| image::Rgba([(x * 4) as u8, (y * 16) as u8, ((x ^ y) * 9) as u8, 255]));
        let Some((a, levels, ..)) = super::bc7_chain(&pic, true) else { panic!("no BC7 chain") };
        assert_eq!(levels, 7, "64x16 to 1x1");
        // 16x4 blocks, 8x2, 4x1, 2x1, 1x1, 1x1, 1x1
        assert_eq!(a.len(), (64 + 16 + 4 + 2 + 1 + 1 + 1) * 16);
        let (b, ..) = super::bc7_chain(&pic, true).unwrap();
        assert_eq!(a, b, "the kept blocks are the ones made");
        let odd = image::RgbaImage::from_pixel(30, 15, image::Rgba([9, 9, 9, 255]));
        let (_, _, w, h) = super::bc7_chain(&odd, false).unwrap();
        assert_eq!((w, h), (32, 16), "resampled up to whole blocks");
        let img = super::map_image(pic, super::MapKind::Data, true, None);
        assert_eq!(img.texture_descriptor.format, TextureFormat::Bc7RgbaUnorm);
        assert_eq!(img.texture_descriptor.mip_level_count, 7);
    }
}
