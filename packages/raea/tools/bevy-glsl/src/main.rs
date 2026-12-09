//! Bevy's PBR programs for a playable (docs/playables.feature PA11). Bevy's own ShaderCache composes them, from Bevy's
//! shader files (beiming_raea's vendored bevy_pbr, and bevy_render and bevy_core_pipeline at the version beiming_raea builds), with the
//! defs Bevy's mesh and prepass pipelines give a WebGL2 device; naga translates each entry point to GLSL ES 3.00 for
//! WebGL. Beside the sources, bevy.json says for each program which uniform block and sampler is which binding and
//! lays out each block's struct (offsets, sizes, strides), so the host fills them as Bevy's render world does.
//!
//!   cargo run --release --manifest-path tools/bevy-glsl/Cargo.toml -- BEIMING_RAEA_ROOT OUT_DIR

use bevy_asset::AssetId;
use bevy_shader::{Shader, ShaderCache, ShaderCacheError, ShaderCacheSource, ShaderDefVal, ValidateShader};
use naga::back::glsl;
use naga::proc::{BoundsCheckPolicies, Layouter};
use naga::{AddressSpace, ShaderStage, TypeInner};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn keep(_: &(), source: ShaderCacheSource, _: &ValidateShader) -> Result<String, ShaderCacheError> {
    match source {
        ShaderCacheSource::Wgsl(s) => Ok(s),
        ShaderCacheSource::SpirV(_) => panic!("a SPIR-V shader in the pbr program"),
    }
}

fn def(name: &str) -> ShaderDefVal {
    ShaderDefVal::Bool(name.to_string().into(), true)
}
fn uint(name: &str, v: u32) -> ShaderDefVal {
    ShaderDefVal::UInt(name.to_string().into(), v)
}

/// WebGL2's limits as Bevy reads them (render/light.rs under `webgl`, gpu_array_buffer.rs's batch size: a 16 KB
/// uniform binding over the 176-byte MeshUniform)
fn per_file_defs(path: &str) -> Vec<ShaderDefVal> {
    match path {
        "bevy_pbr/render/mesh_view_types.wesl" => vec![uint("MAX_DIRECTIONAL_LIGHTS", 10), uint("MAX_CASCADES_PER_LIGHT", 1), uint("MAX_RECT_LIGHTS", 8)],
        "bevy_pbr/render/mesh_bindings.wesl" => vec![uint("PER_OBJECT_BUFFER_BATCH_SIZE", 93)],
        _ => vec![],
    }
}

/// What every program on a WebGL2 device gets (mesh.rs specialize, view and device parts)
fn webgl_defs() -> Vec<ShaderDefVal> {
    vec![
        def("WEBGL2"),
        def("NO_ARRAY_TEXTURES_SUPPORT"),
        def("NO_CUBE_ARRAY_TEXTURES_SUPPORT"),
        def("SIXTEEN_BYTE_ALIGNMENT"),
        uint("AVAILABLE_STORAGE_BUFFER_BINDINGS", 0),
        uint("MAX_DIRECTIONAL_LIGHTS", 10),
        uint("MAX_CASCADES_PER_LIGHT", 1),
        uint("PER_OBJECT_BUFFER_BATCH_SIZE", 93),
        def("MESH_PIPELINE"),
        def("VERTEX_OUTPUT_INSTANCE_INDEX"),
        def("VERTEX_POSITIONS"),
        def("VERTEX_NORMALS"),
        def("VERTEX_UVS"),
        def("VERTEX_UVS_A"),
        def("METADATA_USE_UNIFORM_BUFFERS"),
        // no VIEW_PROJECTION_PERSPECTIVE: the shader reads the projection's kind from the view, so an orthographic
        // camera shades as it does natively
        // material.rs: the material's bind group
        uint("MATERIAL_BIND_GROUP", 3),
    ]
}

/// The forward pass of a lit StandardMaterial mesh into an HDR target: Bevy tone-maps after it (the host's tone pass,
/// with Bevy's TonyMcMapface table), as it does natively with an HDR camera. Distance fog is in, off (its mode 0) where
/// the scene has none
fn forward_defs() -> Vec<ShaderDefVal> {
    let mut d = webgl_defs();
    d.extend([
        def("MULTISAMPLED"),
        def("SHADOW_FILTER_METHOD_GAUSSIAN"),
        def("DISTANCE_FOG"),
        ShaderDefVal::Int("SCREEN_SPACE_SPECULAR_TRANSMISSION_BLUR_TAPS".into(), 4),
        uint("RENDER_PHASE_TYPE", 1),
    ]);
    d
}

/// A directional light's shadow pass (prepass/mod.rs for a shadow view: depth only, positions, and on WebGL2 the
/// orthographic depth clamp emulated, as it has no unclipped depth)
fn shadow_defs() -> Vec<ShaderDefVal> {
    let mut d = webgl_defs();
    d.retain(|v| !matches!(v, ShaderDefVal::Bool(n, _) if n == "VERTEX_NORMALS" || n == "VERTEX_UVS" || n == "VERTEX_UVS_A" || n == "VIEW_PROJECTION_PERSPECTIVE"));
    d.extend([def("PREPASS_PIPELINE"), def("DEPTH_PREPASS"), def("UNCLIPPED_DEPTH_ORTHO_EMULATION"), def("VIEW_PROJECTION_ORTHOGRAPHIC")]);
    d
}

fn files(root: &Path, under: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(under) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            files(root, &p, out);
        } else if p.extension().is_some_and(|x| x == "wesl" || x == "wgsl") {
            out.push((p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"), p));
        }
    }
}

/// A type's layout in a uniform block, as naga lays it out (WGSL's uniform rules, std140's)
fn layout(m: &naga::Module, l: &Layouter, ty: naga::Handle<naga::Type>) -> Value {
    let t = &m.types[ty];
    let size = l[ty].size;
    let scalar = |s: naga::Scalar| match s.kind {
        naga::ScalarKind::Float => "f32",
        naga::ScalarKind::Uint => "u32",
        naga::ScalarKind::Sint => "i32",
        naga::ScalarKind::Bool => "bool",
        _ => "?",
    };
    match &t.inner {
        TypeInner::Scalar(s) => json!({ "k": scalar(*s), "size": size }),
        TypeInner::Atomic(s) => json!({ "k": scalar(*s), "size": size }),
        TypeInner::Vector { size: n, scalar: s } => json!({ "k": "vec", "n": *n as u32, "s": scalar(*s), "size": size }),
        TypeInner::Matrix { columns, rows, .. } => {
            let col = if *rows as u32 == 2 { 8 } else { 16 };
            json!({ "k": "mat", "c": *columns as u32, "r": *rows as u32, "stride": col, "size": size })
        }
        TypeInner::Array { base, size: n, stride } => {
            let count = match n {
                naga::ArraySize::Constant(c) => c.get(),
                _ => 0,
            };
            json!({ "k": "array", "of": layout(m, l, *base), "count": count, "stride": stride, "size": size })
        }
        TypeInner::Struct { members, span } => {
            let fields: Vec<Value> = members
                .iter()
                .map(|f| json!({ "name": f.name.clone().unwrap_or_default(), "offset": f.offset, "type": layout(m, l, f.ty) }))
                .collect();
            json!({ "k": "struct", "name": t.name.clone().unwrap_or_default(), "fields": fields, "size": span })
        }
        other => json!({ "k": format!("{other:?}").split([' ', '{', '(']).next().unwrap_or("?"), "size": size }),
    }
}

/// One entry point in GLSL ES 3.00 for WebGL, and what its names bind to
fn translate(wgsl: &str, stage: ShaderStage, entry: &str) -> Result<(String, Value), String> {
    let module = naga::front::wgsl::parse_str(wgsl).map_err(|e| e.emit_to_string(wgsl))?;
    let info = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all())
        .validate(&module)
        .map_err(|e| e.emit_to_string(wgsl))?;
    let options = glsl::Options {
        version: glsl::Version::Embedded { version: 300, is_webgl: true },
        writer_flags: glsl::WriterFlags::ADJUST_COORDINATE_SPACE | glsl::WriterFlags::FORCE_POINT_SIZE,
        binding_map: Default::default(),
        zero_initialize_workgroup_memory: false,
    };
    let pipeline = glsl::PipelineOptions { shader_stage: stage, entry_point: entry.to_string(), multiview: None };
    let mut out = String::new();
    let mut w = glsl::Writer::new(&mut out, &module, &info, &options, &pipeline, BoundsCheckPolicies::default()).map_err(|e| format!("{e:?}"))?;
    let reflection = w.write().map_err(|e| format!("{e:?}"))?;
    let mut lay = Layouter::default();
    lay.update(module.to_ctx()).map_err(|e| format!("{e:?}"))?;
    let mut uniforms = Map::new();
    for (h, name) in &reflection.uniforms {
        let g = &module.global_variables[*h];
        let b = g.binding.as_ref().map(|b| json!({ "group": b.group, "binding": b.binding })).unwrap_or(Value::Null);
        let kind = match g.space {
            AddressSpace::Uniform => "uniform",
            AddressSpace::Storage { .. } => "storage",
            _ => "other",
        };
        uniforms.insert(name.clone(), json!({ "var": g.name, "space": kind, "at": b, "type": layout(&module, &lay, g.ty) }));
    }
    let mut textures = Map::new();
    for (name, m) in &reflection.texture_mapping {
        let t = &module.global_variables[m.texture];
        let s = m.sampler.map(|s| &module.global_variables[s]);
        let at = |g: &naga::GlobalVariable| g.binding.as_ref().map(|b| json!({ "group": b.group, "binding": b.binding }));
        textures.insert(name.clone(), json!({ "texture": t.name, "at": at(t), "sampler": s.map(|s| s.name.clone()), "sampler_at": s.and_then(at), "kind": format!("{:?}", module.types[t.ty].inner).split([' ', '{', '(']).next().unwrap_or("?").to_string(), "dim": dim(&module.types[t.ty].inner) }));
    }
    let varyings: Vec<String> = reflection.varying.keys().cloned().collect();
    Ok((out, json!({ "uniforms": uniforms, "textures": textures, "varyings": varyings })))
}

/// A binding's name as Bevy's files give it (`..._bindings__1clustered_lights` -> clustered_lights)
fn short(var: &str) -> String {
    var.rsplit("bindings_").next().unwrap_or(var).trim_start_matches('_').trim_start_matches(|c: char| c.is_ascii_digit()).to_string()
}

/// A block's fields at their offsets by dotted path, each from its own struct's start; an array's stride as `path[]`
fn flatten(t: &Value, prefix: &str, out: &mut Map<String, Value>) {
    match t["k"].as_str() {
        Some("struct") => {
            for f in t["fields"].as_array().into_iter().flatten() {
                let name = f["name"].as_str().unwrap_or_default();
                let path = if prefix.is_empty() { name.to_string() } else { format!("{prefix}.{name}") };
                out.insert(path.clone(), f["offset"].clone());
                flatten(&f["type"], &path, out);
            }
        }
        Some("array") => {
            out.insert(format!("{prefix}[]"), t["stride"].clone());
            flatten(&t["of"], prefix, out);
        }
        _ => {}
    }
}

fn dim(t: &TypeInner) -> Value {
    match t {
        TypeInner::Image { dim, arrayed, class } => json!({ "dim": format!("{dim:?}"), "arrayed": arrayed, "class": format!("{class:?}") }),
        _ => Value::Null,
    }
}

fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().collect();
    let (Some(root), Some(out)) = (args.get(1), args.get(2)) else {
        return Err("usage: bevy-glsl BEIMING_RAEA_ROOT OUT_DIR".into());
    };
    let root = PathBuf::from(root);
    let reg = std::env::var("CARGO_HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".cargo"));
    let registry = std::fs::read_dir(reg.join("registry/src"))
        .map_err(|e| format!("cargo's registry: {e}"))?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.join("bevy_render-0.20.0").is_dir())
        .ok_or("bevy_render 0.20.0 isn't in cargo's registry: build beiming_raea first")?;
    let crates: Vec<(&str, PathBuf)> = vec![
        ("bevy_pbr", root.join("vendor/bevy_pbr/src")),
        ("bevy_render", registry.join("bevy_render-0.20.0/src")),
        ("bevy_core_pipeline", registry.join("bevy_core_pipeline-0.20.0/src")),
    ];
    let mut cache: ShaderCache<String, ()> = ShaderCache::new((), keep);
    let mut ids: BTreeMap<String, AssetId<Shader>> = BTreeMap::new();
    for (name, src) in &crates {
        let mut fs = Vec::new();
        files(src, src, &mut fs);
        for (rel, p) in fs {
            let path = format!("{name}/{rel}");
            let text = std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?;
            let mut shader = if rel.ends_with(".wesl") { Shader::from_wesl(text, format!("embedded://{path}")) } else { Shader::from_wgsl(text, format!("embedded://{path}")) };
            shader.shader_defs = per_file_defs(&path);
            let id = AssetId::Uuid { uuid: uuid::Uuid::new_v4() };
            cache.set_shader(id, shader);
            ids.insert(path, id);
        }
    }
    let id = |p: &str| ids.get(p).copied().ok_or(format!("{p} isn't among Bevy's shaders"));
    let out = PathBuf::from(out);
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let programs: [(&str, &str, ShaderStage, &str, Vec<ShaderDefVal>); 3] = [
        ("pbr.vert", "bevy_pbr/render/mesh.wesl", ShaderStage::Vertex, "vertex", forward_defs()),
        ("pbr.frag", "bevy_pbr/render/pbr.wesl", ShaderStage::Fragment, "fragment", forward_defs()),
        ("shadow.vert", "bevy_pbr/prepass/prepass.wesl", ShaderStage::Vertex, "vertex", shadow_defs()),
    ];
    let mut meta = Map::new();
    let mut ts = String::from("// Bevy's PBR programs for a playable, as tools/bevy-glsl makes them (docs/playables.feature PA11): generated by\n// sdk/playable/bevy/build.sh, not edited. Each program's GLSL ES 3.00; which of Bevy's bindings each uniform block\n// and sampler is; each binding's fields at their byte offsets (nested fields from their struct's start, an array's\n// stride under `name[]`).\n");
    let (mut blocks, mut samplers, mut layouts) = (Map::new(), Map::new(), Map::new());
    for (name, file, stage, entry, defs) in programs {
        let wgsl = cache.get(0, id(file)?, &defs).map_err(|e| format!("{file}: {e}"))?;
        std::fs::write(out.join(format!("{name}.wgsl")), wgsl.as_str()).map_err(|e| e.to_string())?;
        let (glsl, info) = translate(&wgsl, stage, entry).map_err(|e| format!("{file} ({name}): {e}"))?;
        std::fs::write(out.join(format!("{name}.glsl")), &glsl).map_err(|e| e.to_string())?;
        eprintln!("{name}: {} lines, {} bytes", glsl.lines().count(), glsl.len());
        // leading spaces and blank lines carry nothing in GLSL
        let tight: String = glsl.lines().map(str::trim_start).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n");
        ts.push_str(&format!("export const {} = {};\n", name.replace('.', "_").to_uppercase(), Value::from(tight)));
        for (block, u) in info["uniforms"].as_object().into_iter().flatten() {
            let short = short(u["var"].as_str().unwrap_or_default());
            blocks.insert(block.clone(), Value::from(short.clone()));
            let mut flat = Map::new();
            flat.insert("$size".into(), u["type"]["size"].clone());
            flatten(&u["type"], "", &mut flat);
            layouts.insert(short, Value::Object(flat));
        }
        for (sampler, t) in info["textures"].as_object().into_iter().flatten() {
            samplers.insert(sampler.clone(), Value::from(short(t["texture"].as_str().unwrap_or_default())));
        }
        meta.insert(name.into(), info);
    }
    ts.push_str(&format!("export const BLOCKS: Record<string, string> = {};\n", Value::Object(blocks)));
    ts.push_str(&format!("export const SAMPLERS: Record<string, string> = {};\n", Value::Object(samplers)));
    ts.push_str(&format!("export const LAYOUT: Record<string, Record<string, number>> = {};\n", Value::Object(layouts)));
    std::fs::write(out.join("programs.ts"), ts).map_err(|e| e.to_string())?;
    std::fs::write(out.join("bevy.json"), serde_json::to_string_pretty(&Value::Object(meta)).unwrap()).map_err(|e| e.to_string())?;
    Ok(())
}
