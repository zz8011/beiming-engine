use super::*;
use std::path::Path;
use beiming_raea_core_program::eval::Tup;
use bevy::render::render_resource::TextureFormat;

// pictures given inline (data: URLs, SVG) and a panel's, with their mip chain
mod pictures;
pub use pictures::*;

/// A material's maps, made once per load (file or data: URL, colour or data, clamped or repeating): a floor of tiles
/// and its plinths share one texture each. Cleared at each load, so a reload frees the last one's.
#[derive(Resource, Default)]
pub struct Maps(pub HashMap<String, Handle<Image>>);

/// An image a texture source names instead of a file, by whoever draws it (beiming_raea-sys-screen's named_image: a UiTexture's
/// `beiming_raea-screen:name@WxH`, render_ui_to_texture); None for any other source.
#[derive(Resource)]
pub struct NamedImages(pub fn(&mut World, &str) -> Option<Handle<Image>>);

/// How a map's texels are read: colour (sRGB, the base colour) or data (linear: normals, roughness, occlusion).
#[derive(Clone, Copy, PartialEq)]
pub enum MapKind {
    Colour,
    Data,
}

/// A picture as a material's texture: a full mip chain (2x2 box averages, in linear light for colour) sampled
/// trilinearly and anisotropically, so a tiled floor going away from the camera doesn't shimmer; repeating when the
/// material tiles its maps, else clamped (a label's edge doesn't bleed into the other side).
pub fn map_image(pic: image::RgbaImage, kind: MapKind, repeat: bool, sampling: Option<&beiming_raea_sys_sampler::Sampling>) -> Image {
    let (w, h) = pic.dimensions();
    let srgb = kind == MapKind::Colour;
    // RM9: block-compressed (BC7) where the GPU reads it, a quarter of RGBA8's bytes; else RGBA8 with its mips
    let (data, levels, format, w, h) = match bc7_chain(&pic, srgb) {
        Some((data, levels, bw, bh)) => (data, levels, if srgb { TextureFormat::Bc7RgbaUnormSrgb } else { TextureFormat::Bc7RgbaUnorm }, bw, bh),
        None => {
            let (data, levels) = mips_rgba8(pic.into_raw(), w, h, srgb);
            (data, levels, if srgb { TextureFormat::Rgba8UnormSrgb } else { TextureFormat::Rgba8Unorm }, w, h)
        }
    };
    let mut img = Image::new(
        bevy::render::render_resource::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        bevy::render::render_resource::TextureDimension::D2,
        data,
        format,
        // RM1 (docs/render-memory.feature): the GPU's copy alone. Nothing on the CPU reads a material's map once it's
        // made (its mips are made here; texture arrays are beiming_raea-sys-sampler's own pictures), and the main-world copy
        // was the whole picture again for the render's length: 2.4 GB of halcyon r109's 21.5 as a sequence, where every
        // frame's pool maps (96 of each) are loaded at its start
        // BEIMING_RAEA_KEEP_CPU_ASSETS=1 keeps the main-world copy too (the A/B control, or a reader found to need it)
        if std::env::var_os("BEIMING_RAEA_KEEP_CPU_ASSETS").is_some() { bevy::asset::RenderAssetUsages::default() } else { bevy::asset::RenderAssetUsages::RENDER_WORLD },
    );
    img.texture_descriptor.mip_level_count = levels;
    let address = if repeat { bevy::image::ImageAddressMode::Repeat } else { bevy::image::ImageAddressMode::ClampToEdge };
    let d = bevy::image::ImageSamplerDescriptor {
        anisotropy_clamp: 16,
        address_mode_u: address,
        address_mode_v: address,
        ..bevy::image::ImageSamplerDescriptor::linear()
    };
    // a material's own `sampler` over that (beiming_raea-sys-sampler)
    img.sampler = bevy::image::ImageSampler::Descriptor(match sampling {
        Some(s) => s.over(d),
        None => d,
    });
    img
}

/// Whether the device samples BC textures (wgpu's TEXTURE_COMPRESSION_BC): set by the engine from its RenderDevice
/// before an edit's maps are made (set_block_compression); off until then, so a map is RGBA8 where nothing said.
static BLOCK_COMPRESSION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The device's answer for BC textures, given once it's made.
pub fn set_block_compression(on: bool) {
    BLOCK_COMPRESSION.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// A map as BC7 with its mip chain (docs/render-memory.feature RM9): 16 bytes for each 4x4 texels, a quarter of
/// RGBA8's, on the GPU and in the bandwidth every sample reads. halcyon r109's 87 maps were 733 MB as RGBA8. BC7 keeps
/// all four channels, so a normal map or a metallic-roughness map is read as it was by Bevy's shaders and Solari's.
/// Encoded once (Intel's ISPC kernels, intel_tex_2, on every core) and kept in beiming_raea's caches by the picture's content
/// (maps/NAME.bc7), so a later run reads the blocks and makes no mips. BC's blocks need each side of the base level a
/// multiple of 4, so a picture that isn't is resampled to the next one up (8775 texels to 8776: the picture still
/// runs 0 to 1 across the part, so nothing moves; halcyon's two widest surfaces, 8775 and 5849 across, were 223 MB
/// of RGBA8 for this alone). The blocks and the size they're for; None where the device has no BC, or BEIMING_RAEA_NO_BC=1
/// (the A/B control).
fn bc7_chain(pic: &image::RgbaImage, srgb: bool) -> Option<(Vec<u8>, u32, u32, u32)> {
    let (w0, h0) = pic.dimensions();
    if !BLOCK_COMPRESSION.load(std::sync::atomic::Ordering::Relaxed) || std::env::var_os("BEIMING_RAEA_NO_BC").is_some() || w0 == 0 || h0 == 0 {
        return None;
    }
    let (w, h) = (w0.next_multiple_of(4), h0.next_multiple_of(4));
    let mut hasher = blake3::Hasher::new();
    hasher.update(&[srgb as u8, 1]); // 1: this encoding (opaque or alpha basic, box mips); bump to make them again
    hasher.update(&w.to_le_bytes());
    hasher.update(&h.to_le_bytes());
    hasher.update(&w0.to_le_bytes());
    hasher.update(&h0.to_le_bytes());
    hasher.update(pic.as_raw());
    let name = hasher.finalize().to_hex();
    let dir = beiming_raea_io_home::caches().map(|c| c.join("maps"));
    let path = dir.as_ref().map(|d| d.join(format!("{}.bc7", &name.as_str()[..32])));
    let levels = 32 - w.max(h).leading_zeros();
    let size: usize = (0..levels).map(|l| (((w >> l).max(1) + 3) / 4 * (((h >> l).max(1) + 3) / 4) * 16) as usize).sum();
    if let Some(p) = &path
        && let Ok(b) = std::fs::read(p)
        && b.len() == size
    {
        return Some((b, levels, w, h));
    }
    let resized;
    let pic = if (w, h) == (w0, h0) {
        pic
    } else {
        resized = image::imageops::resize(pic, w, h, image::imageops::FilterType::CatmullRom);
        &resized
    };
    let opaque = pic.as_raw().chunks_exact(4).all(|p| p[3] == 255);
    let settings = if opaque { intel_tex_2::bc7::opaque_basic_settings() } else { intel_tex_2::bc7::alpha_basic_settings() };
    let (data, mip_levels) = mips_rgba8(pic.as_raw().clone(), w, h, srgb);
    if mip_levels != levels {
        return None;
    }
    let mut out = Vec::with_capacity(size);
    let mut at = 0usize;
    for l in 0..levels {
        let (lw, lh) = ((w >> l).max(1), (h >> l).max(1));
        let texels = &data[at..at + (lw * lh * 4) as usize];
        at += (lw * lh * 4) as usize;
        out.extend_from_slice(&bc7_level(&settings, texels, lw, lh));
    }
    if out.len() != size {
        return None;
    }
    if let Some(p) = &path {
        let _ = beiming_raea_io_home::write_whole(p, &out);
    }
    Some((out, levels, w, h))
}

/// One mip level's BC7 blocks, row by row of blocks: a level under 4 texels a side padded out by its edge texels, and
/// a big one cut into bands of block rows encoded on as many threads as there are cores.
fn bc7_level(settings: &intel_tex_2::bc7::EncodeSettings, texels: &[u8], w: u32, h: u32) -> Vec<u8> {
    let (pw, ph) = ((w + 3) / 4 * 4, (h + 3) / 4 * 4);
    let padded: std::borrow::Cow<[u8]> = if (pw, ph) == (w, h) {
        std::borrow::Cow::Borrowed(texels)
    } else {
        let mut p = vec![0u8; (pw * ph * 4) as usize];
        for y in 0..ph {
            for x in 0..pw {
                let s = (((y.min(h - 1)) * w + x.min(w - 1)) * 4) as usize;
                let d = ((y * pw + x) * 4) as usize;
                p[d..d + 4].copy_from_slice(&texels[s..s + 4]);
            }
        }
        std::borrow::Cow::Owned(p)
    };
    let block_rows = ph / 4;
    let row_bytes = (pw / 4 * 16) as usize;
    let mut out = vec![0u8; block_rows as usize * row_bytes];
    let threads = std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(4).min(block_rows).max(1);
    let band = block_rows.div_ceil(threads);
    std::thread::scope(|sc| {
        for (i, chunk) in out.chunks_mut(band as usize * row_bytes).enumerate() {
            let y0 = i as u32 * band * 4;
            let rows = (chunk.len() / row_bytes) as u32 * 4;
            let src = &padded[(y0 * pw * 4) as usize..((y0 + rows) * pw * 4) as usize];
            sc.spawn(move || {
                let surface = intel_tex_2::RgbaSurface { data: src, width: pw, height: rows, stride: pw * 4 };
                intel_tex_2::bc7::compress_blocks_into(settings, &surface, chunk);
            });
        }
    });
    out
}

/// RGBA8 texels with every mip level after them (2x2 box averages; in linear light when `srgb`): the data and the
/// level count.
pub fn mips_rgba8(mut data: Vec<u8>, w: u32, h: u32, srgb: bool) -> (Vec<u8>, u32) {
    let to_lin: Vec<f32> = (0..256).map(|i| {
        let c = i as f32 / 255.0;
        if srgb { if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) } } else { c }
    }).collect();
    let enc = |l: f32| -> u8 {
        let c = if !srgb { l } else if l <= 0.0031308 { l * 12.92 } else { 1.055 * l.powf(1.0 / 2.4) - 0.055 };
        (c.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
    };
    let mut cur: Vec<[f32; 4]> = data[..(w * h * 4) as usize].chunks_exact(4).map(|p| [to_lin[p[0] as usize], to_lin[p[1] as usize], to_lin[p[2] as usize], p[3] as f32 / 255.0]).collect();
    let (mut cw, mut ch) = (w, h);
    let mut levels = 1;
    while cw > 1 || ch > 1 {
        let (nw, nh) = ((cw / 2).max(1), (ch / 2).max(1));
        let mut next = vec![[0.0f32; 4]; (nw * nh) as usize];
        for y in 0..nh {
            for x in 0..nw {
                let mut acc = [0.0f32; 4];
                for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                    let p = cur[((y * 2 + dy).min(ch - 1) * cw + (x * 2 + dx).min(cw - 1)) as usize];
                    for k in 0..4 {
                        acc[k] += p[k] * 0.25;
                    }
                }
                next[(y * nw + x) as usize] = acc;
            }
        }
        for p in &next {
            data.extend_from_slice(&[enc(p[0]), enc(p[1]), enc(p[2]), (p[3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8]);
        }
        cur = next;
        (cw, ch) = (nw, nh);
        levels += 1;
    }
    (data, levels)
}

/// A glTF's textures given their mip chains: Bevy's glTF loader makes none, so a stone's normal map, minified 4-16x
/// on a column across the street, aliased into per-pixel speckle wherever the sun lit it (worst along the terminator,
/// where N.L flips sign texel to texel), and the albedo shimmered as the camera moved. RGBA8 images still in main-world
/// memory only (compressed and float ones keep what they have); sampled trilinearly, 16x anisotropic, keeping the
/// file's address modes. An image two models share is done once.
pub fn mip_gltf_textures(g: &Gltf, mats: &Assets<bevy::gltf::GltfMaterial>, images: &mut Assets<Image>) {
    for mh in &g.materials {
        let Some(m) = mats.get(mh) else { continue };
        let texs = [&m.base_color_texture, &m.normal_map_texture, &m.metallic_roughness_texture, &m.occlusion_texture, &m.emissive_texture];
        for t in texs.into_iter().flatten() {
            let Some(img) = images.get(t) else { continue };
            let fmt = img.texture_descriptor.format;
            let srgb = fmt == TextureFormat::Rgba8UnormSrgb;
            if img.texture_descriptor.mip_level_count > 1 || !(srgb || fmt == TextureFormat::Rgba8Unorm) || img.data.is_none() || img.texture_descriptor.size.depth_or_array_layers != 1 {
                continue;
            }
            let Some(mut img) = images.get_mut(t) else { continue };
            let (w, h) = (img.texture_descriptor.size.width, img.texture_descriptor.size.height);
            let (data, levels) = mips_rgba8(img.data.take().unwrap_or_default(), w, h, srgb);
            img.data = Some(data);
            img.texture_descriptor.mip_level_count = levels;
            let mut d = match &img.sampler {
                bevy::image::ImageSampler::Descriptor(d) => d.clone(),
                _ => bevy::image::ImageSamplerDescriptor::default(),
            };
            d.mag_filter = bevy::image::ImageFilterMode::Linear;
            d.min_filter = bevy::image::ImageFilterMode::Linear;
            d.mipmap_filter = bevy::image::ImageFilterMode::Linear;
            d.anisotropy_clamp = 16;
            img.sampler = bevy::image::ImageSampler::Descriptor(d);
        }
    }
}

/// A map column's picture, decoded: a file (resolved as every media path is) or a data: URL.
pub fn map_picture(t: &Tup, inserted: &[Tup], dir: &Path, col: &str, src: &str) -> Result<image::RgbaImage, String> {
    if src.starts_with("data:") {
        return data_picture(src).map_err(|e| format!("mesh {}: {col} (a data: URL): {e}", t.id));
    }
    let path = resolve_src(inserted, src, dir).map_err(|e| format!("mesh {}: {col}: {e}", t.id))?;
    Ok(image::open(&path).map_err(|e| format!("mesh {}: {col}: {}: {e}", t.id, path.display()))?.to_rgba8())
}

/// A map's texture from the load's cache, or made: `make` builds the picture (one file, or two packed into one).
pub fn cached_map(world: &mut World, key: String, kind: MapKind, repeat: bool, sampling: Option<&beiming_raea_sys_sampler::Sampling>, make: impl FnOnce() -> Result<image::RgbaImage, String>) -> Result<Handle<Image>, String> {
    // one image per sampler: Bevy keeps the sampler on the Image
    let key = format!("{key}|{}|{}|{}", kind == MapKind::Colour, repeat, sampling.map_or("", |s| s.key.as_str()));
    if let Some(h) = world.get_resource::<Maps>().and_then(|m| m.0.get(&key)) {
        return Ok(h.clone());
    }
    let img = map_image(make()?, kind, repeat, sampling);
    let h = world.resource_mut::<Assets<Image>>().add(img);
    world.get_resource_or_insert_with(Maps::default).0.insert(key, h.clone());
    Ok(h)
}

/// Whether a mesh row has any texture map (it then needs texture coordinates; a normal map needs tangents too).
pub fn has_maps(vals: &BTreeMap<String, V>) -> bool {
    any_map(vals, &["map", "normal_map", "rough_map", "metal_map", "mr_map", "ao_map", "emissive_map", "clearcoat_normal_map"])
}

/// Whether a mesh row has a normal map, its own or its clearcoat's: its mesh then needs tangents.
pub fn needs_tangents(vals: &BTreeMap<String, V>) -> bool {
    any_map(vals, &["normal_map", "clearcoat_normal_map"])
}

fn any_map(vals: &BTreeMap<String, V>, keys: &[&str]) -> bool {
    keys.iter().any(|k| vals.get(*k).is_some_and(V::truthy))
}

/// A mesh row's surface: the standard material from its columns.
pub fn material(world: &mut World, t: &Tup, inserted: &[Tup], dir: &Path) -> Result<StandardMaterial, String> {
    let vals = &t.vals;
    let g = |k: &str, d: f32| num(vals, k, d);
    let mut base = colour(vals.get("color"), [0.8, 0.8, 0.8, 1.0]);
    if vals.contains_key("col_r") {
        base = Color::srgb(g("col_r", 0.8), g("col_g", 0.8), g("col_b", 0.8));
    }
    let opacity = g("opacity", 1.0).clamp(0.0, 1.0);
    base.set_alpha(opacity);
    let em = colour(vals.get("emissive"), [0.0, 0.0, 0.0, 1.0]).to_linear() * g("emissive_k", 1.0);
    let mut m = StandardMaterial {
        base_color: base,
        perceptual_roughness: g("rough", 0.45),
        metallic: g("metal", 0.0),
        emissive: LinearRgba::rgb(em.red, em.green, em.blue),
        unlit: flag(vals, "unlit", false),
        clearcoat: g("clearcoat", 0.0),
        clearcoat_perceptual_roughness: g("clearcoat_rough", 0.5),
        reflectance: g("reflectance", 0.5),
        // see-through below opacity 1, at 1 opaque and writing depth (sync_meshes switches it, #38); a fading picture blends
        alpha_mode: if opacity < 1.0 || vals.contains_key("opacity") && vals.contains_key("map") { AlphaMode::Blend } else { AlphaMode::Opaque },
        ..default()
    };
    // texture maps (Poly Haven's diff, nor_gl, rough, arm, ao), all tiled by repeat_u/repeat_v
    let src = |k: &str| match vals.get(k) { Some(V::S(s)) if !s.is_empty() => Some(s.clone()), _ => None };
    let (ru, rv) = (g("repeat_u", 1.0), g("repeat_v", 1.0));
    let repeat = ru != 1.0 || rv != 1.0;
    if repeat {
        m.uv_transform = bevy::math::Affine2::from_scale(Vec2::new(ru, rv));
    }
    // how each map is read (beiming_raea-sys-sampler): `samplers` per map by its prop name, over `sampler` for all of them
    let all = beiming_raea_sys_sampler::Sampling::col(vals, "sampler").map_err(|e| format!("mesh {}: {e}", t.id))?;
    let own: BTreeMap<String, beiming_raea_sys_sampler::Sampling> = match vals.get("samplers") {
        Some(V::S(js)) => {
            let o: serde_json::Map<String, serde_json::Value> = serde_json::from_str(js).map_err(|e| format!("mesh {}: samplers: {e}", t.id))?;
            o.iter().map(|(k, v)| beiming_raea_sys_sampler::Sampling::of(v).map(|s| (k.clone(), s)).map_err(|e| format!("mesh {}: samplers.{k}: {e}", t.id))).collect::<Result<_, _>>()?
        }
        _ => BTreeMap::new(),
    };
    let sam = |prop: &str| own.get(prop).or(all.as_ref());
    // a UiTexture's image (beiming_raea-screen:name@WxH) in any map: the screen image its UI is drawn into, as it is drawn
    // (a panel that glows: its UI as the emissive map, so it shows under Solari, which draws no unlit surface); a
    // camera's image ("render:NAME:WxH", R3F23a) as that camera draws it
    let named = world.get_resource::<NamedImages>().map(|n| n.0);
    let screen = |world: &mut World, s: &str| -> Result<Option<Handle<Image>>, String> {
        if s.starts_with("render:") {
            return RenderImages::image(world, s, None).map(Some).map_err(|e| format!("mesh {}: {e}", t.id));
        }
        Ok(named.and_then(|named| named(world, s)))
    };
    if let Some(s) = src("map") {
        m.base_color_texture = Some(match screen(world, &s)? {
            Some(h) => h,
            None => cached_map(world, s.clone(), MapKind::Colour, repeat, sam("map"), || map_picture(t, inserted, dir, "map", &s))?,
        });
    }
    if let Some(s) = src("normal_map") {
        m.normal_map_texture = Some(match screen(world, &s)? {
            Some(h) => h,
            None => cached_map(world, s.clone(), MapKind::Data, repeat, sam("normalMap"), || map_picture(t, inserted, dir, "normalMap", &s))?,
        });
    }
    // the clearcoat layer's own normals, data not colour (rotate_environment_map loads it with is_srgb false); Bevy
    // binds them only with its multi-layer textures (this crate's `multi-layer` feature)
    if let Some(s) = src("clearcoat_normal_map") {
        #[cfg(feature = "multi-layer")]
        {
            m.clearcoat_normal_texture = Some(cached_map(world, s.clone(), MapKind::Data, repeat, sam("clearcoatNormalMap"), || map_picture(t, inserted, dir, "clearcoatNormalMap", &s))?);
        }
        #[cfg(not(feature = "multi-layer"))]
        return Err(format!("{}: clearcoat_normal_texture {s}: this beiming_raea is built without Bevy's clearcoat textures (beiming_raea-sys-material's multi-layer feature, off by default: docs/control.feature FC0a)", t.id));
    }
    if let Some(s) = src("mr_map") {
        m.metallic_roughness_texture = Some(match screen(world, &s)? {
            Some(h) => h,
            None => cached_map(world, s.clone(), MapKind::Data, repeat, sam("metallicRoughnessMap"), || map_picture(t, inserted, dir, "metallicRoughnessMap", &s))?,
        });
    } else if src("rough_map").is_some() || src("metal_map").is_some() {
        // separate greyscale maps packed into glTF's layout: green roughness, blue metalness (white where there's no
        // map, so the factor alone sets it)
        let (rs, ms) = (src("rough_map"), src("metal_map"));
        let key = format!("pack:{}:{}", rs.clone().unwrap_or_default(), ms.clone().unwrap_or_default());
        m.metallic_roughness_texture = Some(cached_map(world, key, MapKind::Data, repeat, sam("roughnessMap").or(sam("metalnessMap")), || {
            let r = rs.as_ref().map(|s| map_picture(t, inserted, dir, "roughnessMap", s)).transpose()?;
            let mt = ms.as_ref().map(|s| map_picture(t, inserted, dir, "metalnessMap", s)).transpose()?;
            let (w, h) = r.as_ref().or(mt.as_ref()).map(|p| p.dimensions()).unwrap_or((1, 1));
            let at = |p: &Option<image::RgbaImage>, x: u32, y: u32| p.as_ref().map(|p| {
                let (pw, ph) = p.dimensions();
                p.get_pixel(x * pw / w, y * ph / h)[0]
            }).unwrap_or(255);
            Ok(image::RgbaImage::from_fn(w, h, |x, y| image::Rgba([255, at(&r, x, y), at(&mt, x, y), 255])))
        })?);
    }
    if let Some(s) = src("ao_map") {
        m.occlusion_texture = Some(match screen(world, &s)? {
            Some(h) => h,
            None => cached_map(world, s.clone(), MapKind::Data, repeat, sam("aoMap"), || map_picture(t, inserted, dir, "aoMap", &s))?,
        });
    }
    if let Some(s) = src("emissive_map") {
        m.emissive_texture = Some(match screen(world, &s)? {
            Some(h) => h,
            None => cached_map(world, s.clone(), MapKind::Colour, repeat, sam("emissiveMap"), || map_picture(t, inserted, dir, "emissiveMap", &s))?,
        });
    }
    // how its alpha and faces draw (alphaMode, alphaCutoff, side) and real transmission (transmission, ior, thickness)
    if let Some(V::S(a)) = vals.get("alpha") {
        m.alpha_mode = match a.as_str() {
            "mask" => AlphaMode::Mask(g("alpha_cutoff", 0.5)),
            "blend" => AlphaMode::Blend,
            "add" => AlphaMode::Add,
            "multiply" => AlphaMode::Multiply,
            "premultiplied" => AlphaMode::Premultiplied,
            // soft cut-outs from the alpha over MSAA's samples (hair cards, foliage); without MSAA Bevy draws it solid
            "coverage" => AlphaMode::AlphaToCoverage,
            _ => AlphaMode::Opaque,
        };
    }
    match vals.get("side") {
        Some(V::S(s)) if s == "double" => {
            m.double_sided = true;
            m.cull_mode = None;
        }
        Some(V::S(s)) if s == "back" => m.cull_mode = Some(bevy::render::render_resource::Face::Front),
        _ => {}
    }
    m.specular_transmission = g("transmission", 0.0);
    m.ior = g("ior", 1.5);
    m.thickness = g("thickness", 0.0);
    // a height map for parallax, and the rest of StandardMaterial's fields (docs/shaders.feature SH7: fields.rs)
    if let Some(s) = src("depth_map") {
        m.depth_map = Some(cached_map(world, s.clone(), MapKind::Data, repeat, sam("depthMap"), || map_picture(t, inserted, dir, "depthMap", &s))?);
    }
    super::fields::apply(&mut m, vals, &format!("mesh {}", t.id))?;
    Ok(m)
}
