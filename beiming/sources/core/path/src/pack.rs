// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT
// 北冥新写的文件，不是上游 ThreeRT 的。三种灯的换算是辐射度量学的式子，没有搬 Cycles 的代码；为了和 Cycles 的口径一致，
// 逐条对过 Cycles（Blender v5.2.3）的源码，出处写在 `kernel_light` 的注释里。
//! 北冥：场景包读入器（场景包契约 `scene-pack/0.1`，在 beiming/kernel/contracts/scene-pack/）。读一个场景包目录：
//! 清单 `pack.json`、几何文件（GLB）、实例表（u32）、每帧状态表（f32），全部校验；选一帧建成内核的 `World`，
//! 再走现有的 `scene::build`。读入方是信任边界：一切错都报成带错误码的 `PackError`，不 panic、不越界读。
//!
//! 只做到「读对、读全、读不对就报清楚」。图案节点照契约逐字段解析、校验，编成图案节点表（`pattern_table`），内核在材质求值时
//! 照 Cycles 的 svm_bevel、svm_ao 与两个算式求值（shader.wgsl `shader_eval_pattern`）。灯光链接与分灯组生效：见 `Pack::light_links`、`Pack::lightgroups`。没登记参数的三种闭包、正交相机、动态网格、材质逐帧表都报 `contract.unsupported-input`。

use crate::{desc, scene, world};
use anyhow::Result;
use glam::{Mat4, Vec3, Vec3A};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 结构不合契约（过不了结构定义，或违反了没有专用码的条文）。错误码表里没有场景包专用的通用码，借用这一个。
pub const BAD_VALUE: &str = "contract.bad-value";
/// 出现了契约没定义的键。
pub const UNKNOWN_KEY: &str = "contract.unknown-key";
/// 图案节点名不在节点登记表里（SP17）。
pub const UNKNOWN_NODE: &str = "contract.unknown-node";
/// 契约允许、这个读入器装不了的东西（参数还没登记的闭包、正交相机、动态网格、材质逐帧表）。
pub const UNSUPPORTED: &str = "contract.unsupported-input";
/// 调用参数出了值域（例如帧号不在包里）。
pub const BAD_ARGUMENT: &str = "usage.bad-argument";
/// 北冥：core-render 以 `--pack-only`（纯数据模式）或没有编特性 script-runtime 运行时，收到脚本 / 场景包之外的请求（错误码表
/// `contract.pack-only-violation`，退出码 4）。见 main.rs `pack_only_violation`。
pub const PACK_ONLY_VIOLATION: &str = "contract.pack-only-violation";

/// 读入场景包时的一个错：错误码、出错字段的路径（如 `lights[2].watts`，整个包的毛病是空串）、说明。
#[derive(Debug, Clone, PartialEq)]
pub struct PackError {
    pub code: &'static str,
    pub at: String,
    pub message: String,
}

impl std::fmt::Display for PackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.at.is_empty() {
            write!(f, "{}: {}", self.code, self.message)
        } else {
            write!(f, "{} at {}: {}", self.code, self.at, self.message)
        }
    }
}

impl std::error::Error for PackError {}

impl PackError {
    pub fn json(&self) -> Value {
        json!({ "error": { "code": self.code, "at": self.at, "message": self.message } })
    }
}

/// 错误码表契约 5.1：退出码只由前缀定。
pub fn exit_code(code: &str) -> i32 {
    match code.split('.').next().unwrap_or("") {
        "usage" => 2,
        "env" => 3,
        "contract" | "auth" => 4,
        "busy" => 5,
        "timeout" => 124,
        _ => 1,
    }
}

type R<T> = std::result::Result<T, PackError>;

fn fail(code: &'static str, at: &str, message: impl Into<String>) -> PackError {
    PackError { code, at: at.to_string(), message: message.into() }
}
fn bad(at: &str, message: impl Into<String>) -> PackError {
    fail(BAD_VALUE, at, message)
}
fn join(at: &str, k: &str) -> String {
    if at.is_empty() { k.to_string() } else { format!("{at}.{k}") }
}
fn idx(at: &str, i: usize) -> String {
    format!("{at}[{i}]")
}

// ------------------------------------------------------------------------------------------ JSON 的几样小工具

fn object<'a>(v: &'a Value, at: &str) -> R<&'a Map<String, Value>> {
    v.as_object().ok_or_else(|| bad(at, "必须是对象"))
}
/// 只许出现这些键：别的键报 contract.unknown-key，路径写到那个键。
fn only(m: &Map<String, Value>, at: &str, keys: &[&str]) -> R<()> {
    match m.keys().find(|k| !keys.contains(&k.as_str())) {
        Some(k) => Err(fail(UNKNOWN_KEY, &join(at, k), format!("契约没定义这个键（这里只能有 {}）", keys.join("、")))),
        None => Ok(()),
    }
}
/// 必填字段：缺了报 contract.bad-value，路径写到缺的那个字段。
fn need<'a>(m: &'a Map<String, Value>, at: &str, k: &str) -> R<&'a Value> {
    m.get(k).ok_or_else(|| bad(&join(at, k), "缺必填字段"))
}
fn string<'a>(v: &'a Value, at: &str) -> R<&'a str> {
    v.as_str().ok_or_else(|| bad(at, "必须是字符串"))
}
fn nonempty<'a>(v: &'a Value, at: &str) -> R<&'a str> {
    let s = string(v, at)?;
    if s.is_empty() {
        return Err(bad(at, "不能是空串"));
    }
    Ok(s)
}
/// 双精度数（serde_json 读不出非有限的数：`1e400` 这类在解析整份清单时就报错）。
fn number(v: &Value, at: &str) -> R<f64> {
    v.as_f64().filter(|x| x.is_finite()).ok_or_else(|| bad(at, "必须是数"))
}
fn positive(v: &Value, at: &str) -> R<f64> {
    let x = number(v, at)?;
    if x > 0.0 { Ok(x) } else { Err(bad(at, format!("必须大于 0，现在是 {x}"))) }
}
fn non_negative(v: &Value, at: &str) -> R<f64> {
    let x = number(v, at)?;
    if x >= 0.0 { Ok(x) } else { Err(bad(at, format!("不能小于 0，现在是 {x}"))) }
}
fn check_f32_finite(x: f64, at: &str) -> R<()> {
    if (x as f32).is_finite() {
        Ok(())
    } else {
        Err(fail(UNSUPPORTED, at, format!("数值 {x} 超过内核单精度有限范围")))
    }
}
fn check_rgb_f32_finite(c: [f64; 3], at: &str) -> R<()> {
    for (i, &x) in c.iter().enumerate() {
        check_f32_finite(x, &idx(at, i))?;
    }
    Ok(())
}
fn check_rgb_mul_f32_finite(c: [f64; 3], s: f64, at: &str, desc: &str) -> R<()> {
    for (i, &x) in c.iter().enumerate() {
        let p = (x as f32) * (s as f32);
        if !p.is_finite() {
            return Err(fail(UNSUPPORTED, &idx(at, i), format!("{desc}的单精度乘积超出有限范围（{x} × {s}）")));
        }
    }
    Ok(())
}
/// 高光等级上限：着色器按 `2.0 * specular_ior_level` 算电介质 F0 倍数，必须留在 f32 有限范围内。
const SPECULAR_IOR_LEVEL_MAX: f64 = 1e38;
fn specular_ior_level(v: &Value, at: &str) -> R<f64> {
    let x = non_negative(v, at)?;
    if x <= SPECULAR_IOR_LEVEL_MAX { Ok(x) } else { Err(bad(at, format!("必须在 [0, 1e38] 里，现在是 {x}"))) }
}
const IOR_MAX: f64 = 1000.0;
fn ior_val(v: &Value, at: &str) -> R<f64> {
    let x = positive(v, at)?;
    if x <= IOR_MAX { Ok(x) } else { Err(bad(at, format!("必须在 (0, 1000] 里，现在是 {x}"))) }
}
fn unit(v: &Value, at: &str) -> R<f64> {
    let x = number(v, at)?;
    if (0.0..=1.0).contains(&x) { Ok(x) } else { Err(bad(at, format!("必须在 [0, 1] 里，现在是 {x}"))) }
}
fn signed_unit(v: &Value, at: &str) -> R<f64> {
    let x = number(v, at)?;
    if (-1.0..=1.0).contains(&x) { Ok(x) } else { Err(bad(at, format!("必须在 [-1, 1] 里，现在是 {x}"))) }
}
/// 整数（JSON 里写成 `3.0` 也算），不小于 `min`，不超过 2^53。
fn integer(v: &Value, at: &str, min: u64) -> R<u64> {
    let x = v.as_f64().filter(|x| x.fract() == 0.0 && *x >= 0.0 && *x <= 9007199254740992.0).ok_or_else(|| bad(at, "必须是不小于 0 的整数"))? as u64;
    if x < min {
        return Err(bad(at, format!("必须不小于 {min}，现在是 {x}")));
    }
    Ok(x)
}
fn boolean(v: &Value, at: &str) -> R<bool> {
    v.as_bool().ok_or_else(|| bad(at, "必须是 true 或 false"))
}
fn array<'a>(v: &'a Value, at: &str) -> R<&'a Vec<Value>> {
    v.as_array().ok_or_else(|| bad(at, "必须是数组"))
}
fn numbers<const N: usize>(v: &Value, at: &str) -> R<[f64; N]> {
    let a = array(v, at)?;
    if a.len() != N {
        return Err(bad(at, format!("必须正好 {N} 个数，现在有 {} 个", a.len())));
    }
    let mut out = [0.0; N];
    for (i, x) in a.iter().enumerate() {
        out[i] = number(x, &idx(at, i))?;
    }
    Ok(out)
}
fn rgb(v: &Value, at: &str, max_one: bool) -> R<[f64; 3]> {
    let c = numbers::<3>(v, at)?;
    for (i, x) in c.iter().enumerate() {
        if *x < 0.0 || (max_one && *x > 1.0) {
            return Err(bad(&idx(at, i), format!("必须在 {} 里，现在是 {x}", if max_one { "[0, 1]" } else { "[0, ∞)" })));
        }
    }
    Ok(c)
}
fn unique<'a>(names: impl IntoIterator<Item = (usize, &'a str)>, at: &str, what: &str) -> R<()> {
    let mut seen = BTreeSet::new();
    for (i, n) in names {
        if !seen.insert(n) {
            return Err(bad(&idx(at, i), format!("{what} {n} 重复了")));
        }
    }
    Ok(())
}

// ------------------------------------------------------------------------------------------ 写法（契约里的正则，手写）

fn segments_ok(s: &str, ok: impl Fn(char) -> bool) -> bool {
    !s.is_empty() && s.split('.').all(|seg| !seg.is_empty() && seg.chars().all(&ok))
}
/// 实体名（镜头契约 5.2）：`^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$`。
pub fn entity_name_ok(s: &str) -> bool {
    segments_ok(s, |c| c.is_ascii_alphanumeric() || c == '_')
}
/// 灯光链接的一项（帧源接口契约 5.5）：实体名，或实体名加 `.*`。
pub fn link_ok(s: &str) -> bool {
    entity_name_ok(s.strip_suffix(".*").unwrap_or(s))
}
fn link_matches(pattern: &str, name: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => name == pattern,
    }
}
/// 分灯组名：`^[a-z0-9][a-z0-9-]*$`。
fn group_ok(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit()) && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}
/// 值名：`^[a-z][A-Za-z0-9]*$`。
fn value_name_ok(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_ascii_lowercase()) && s.chars().all(|c| c.is_ascii_alphanumeric())
}
/// 包的标识：`^pack:[a-z0-9][a-z0-9-]*@[1-9][0-9]*$`。
fn id_ok(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("pack:") else { return false };
    let Some((name, ver)) = rest.split_once('@') else { return false };
    group_ok(name) && ver.chars().next().is_some_and(|c| ('1'..='9').contains(&c)) && ver.chars().all(|c| c.is_ascii_digit())
}
/// `ext` 的键：`^[a-z][a-z0-9-]*\.[A-Za-z0-9_.-]+$`。
fn ext_key_ok(s: &str) -> bool {
    let Some((head, tail)) = s.split_once('.') else { return false };
    head.chars().next().is_some_and(|c| c.is_ascii_lowercase()) && head.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && !tail.is_empty() && tail.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
}

/// 包里的相对路径：不空、不以 `/` 开头、没有反斜杠与冒号（Windows 的盘符与路径分隔）、没有空段与 `..` 段，以 `ext` 结尾。
fn rel_path(v: &Value, at: &str, ext: &str) -> R<String> {
    let s = string(v, at)?;
    let fine = !s.is_empty() && !s.starts_with('/') && !s.contains('\\') && !s.contains(':') && s.split('/').all(|seg| !seg.is_empty() && seg != "..");
    if !fine {
        return Err(bad(at, format!("{s:?} 不是包目录里的相对路径（不许绝对路径、..、反斜杠、盘符、空段）")));
    }
    if !s.ends_with(ext) {
        return Err(bad(at, format!("{s:?} 必须以 {ext} 结尾")));
    }
    Ok(s.to_string())
}

// ------------------------------------------------------------------------------------------ 读出来的包

/// 场景包材质的闭包种类（本读入器支持的几种）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Closure {
    #[default]
    Surface,
    Emission,
    Transparent,
    Graph,
    Glass,
    Refraction,
    SubsurfaceScattering,
    Translucent,
    VolumeOnly,
    /// 卡通（场景包契约 3.5、5.14）：相机与镜面看到的是照 engine/shade/toon.js 分档的外观脸，别的射线看到的是代理反照率的漫反射。
    Toon,
}

/// 卡通闭包才收的参数（场景包契约 3.5）。别的闭包写了报不支持，卡通闭包只收这些加 `baseColor` 与两项自发光。
const TOON_KEYS: [&str; 15] = [
    "shade1Color", "shade2Color", "step1", "feather1", "step2", "feather2", "shadowDepth", "castShade",
    "rimColor", "rimAmt", "rimPower", "rimInside", "rimDirK", "indirectGain", "proxyAlbedo",
];

/// 均质体积种类（对应 Cycles Volume Absorption / Volume Scatter / Principled Volume 均质子集）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VolumeKind {
    Absorption,
    Scatter,
    Principled,
}

/// 场景包均质体积参数（`materials[].volume` 或 `world.volume`）。
#[derive(Clone, Debug, PartialEq)]
pub struct Volume {
    pub kind: VolumeKind,
    pub color: [f64; 3],
    pub density: f64,
    pub anisotropy: f64,
    pub absorption_color: [f64; 3],
    pub emission_strength: f64,
    pub emission_color: [f64; 3],
}

/// 均质体积转 GPU 表项（照 Cycles `kernel/svm/closure.h:1219-1384` 与 `kernel/closure/volume_henyey_greenstein.h:27`）。
pub fn gpu_cycles_volume(v: &Volume) -> scene::GpuCyclesVolume {
    let density = (v.density as f32).max(0.0);
    let color = v.color.map(|c| (c as f32).max(0.0));
    let (sigma_t, sigma_s, emission, g) = match v.kind {
        VolumeKind::Absorption => {
            let st = color.map(|c| (1.0 - c).max(0.0) * density);
            (st, [0.0; 3], [0.0; 3], 0.0)
        }
        VolumeKind::Scatter => {
            let ss = color.map(|c| c * density);
            let g = (v.anisotropy as f32).clamp(-0.999, 0.999);
            (ss, ss, [0.0; 3], g)
        }
        VolumeKind::Principled => {
            let ss = color.map(|c| c * density);
            let abs_sqrt = v.absorption_color.map(|c| (c as f32).max(0.0).sqrt().max(0.0));
            let sa = [
                (1.0 - color[0]).max(0.0) * (1.0 - abs_sqrt[0]).max(0.0) * density,
                (1.0 - color[1]).max(0.0) * (1.0 - abs_sqrt[1]).max(0.0) * density,
                (1.0 - color[2]).max(0.0) * (1.0 - abs_sqrt[2]).max(0.0) * density,
            ];
            let st = [ss[0] + sa[0], ss[1] + sa[1], ss[2] + sa[2]];
            let em_s = (v.emission_strength as f32).max(0.0);
            let em = v.emission_color.map(|c| (c as f32).max(0.0) * em_s);
            let g = (v.anisotropy as f32).clamp(-0.999, 0.999);
            (st, ss, em, g)
        }
    };
    scene::GpuCyclesVolume {
        sigma_t_g: [sigma_t[0], sigma_t[1], sigma_t[2], g],
        sigma_s_f: [sigma_s[0], sigma_s[1], sigma_s[2], 0.0],
        emission_p: [emission[0], emission[1], emission[2], 0.0],
    }
}

/// 材质参数（参数登记表）；`mix` 的 `set` 只列其中几个（底色、金属度、粗糙度及两项自发光）。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Params {
    pub base_color: Option<[f64; 3]>,
    pub metallic: Option<f64>,
    pub roughness: Option<f64>,
    pub emission_color: Option<[f64; 3]>,
    pub emission_strength: Option<f64>,
    pub specular_ior_level: Option<f64>,
    pub anisotropic: Option<f64>,
    pub anisotropic_rotation: Option<f64>,
    pub ior: Option<f64>,
    pub transmission_weight: Option<f64>,
    pub thin_wall: Option<bool>,
    pub specular_tint: Option<[f64; 3]>,
    pub color: Option<[f64; 3]>,
    pub strength: Option<f64>,
    pub distribution: Option<String>,
    pub subsurface_weight: Option<f64>,
    pub subsurface_radius: Option<[f64; 3]>,
    pub subsurface_scale: Option<f64>,
    pub subsurface_ior: Option<f64>,
    pub subsurface_anisotropy: Option<f64>,
    pub subsurface_method: Option<String>,
    /// 卡通闭包的参数（场景包契约 3.5），名字与默认值照 engine/shade/toon.js 的 TOON_BASE。
    pub shade1_color: Option<[f64; 3]>,
    pub shade2_color: Option<[f64; 3]>,
    pub step1: Option<f64>,
    pub feather1: Option<f64>,
    pub step2: Option<f64>,
    pub feather2: Option<f64>,
    pub shadow_depth: Option<f64>,
    pub cast_shade: Option<f64>,
    pub rim_color: Option<[f64; 3]>,
    pub rim_amt: Option<f64>,
    pub rim_power: Option<f64>,
    pub rim_inside: Option<f64>,
    pub rim_dir_k: Option<f64>,
    pub indirect_gain: Option<f64>,
    pub proxy_albedo: Option<[f64; 3]>,
}

/// 这个材质会不会各向异性：参数 `anisotropic` 大于 0，或节点图接了 `anisotropic`（场景包契约 3.5：这时节点图必须接 `tangent`）。
pub fn anisotropic(m: &Material) -> bool {
    m.closure == Closure::Surface && (m.params.anisotropic.is_some_and(|a| a > 0.0) || m.graph.as_ref().is_some_and(|g| g.outputs.contains_key("anisotropic")))
}

fn sss_method_code(method: Option<&str>) -> u32 {
    match method {
        Some("burley") => scene::MATERIAL_SSS_BURLEY,
        Some("random_walk_skin") => scene::MATERIAL_SSS_RANDOM_WALK_SKIN,
        _ => scene::MATERIAL_SSS_RANDOM_WALK,
    }
}

/// 场景包材质的参数里材质记录另写的几格（`world_at` 经场景描述建出的记录上再写）：高光等级、各向异性、旋转、IOR、
/// Cycles 透射权重、次表面散射槽位 21–22、薄壁标志、边缘染色及独立 `glass`/`refraction`/`subsurface_scattering`/`translucent` 闭包大类。
/// 绝不写 `layer[0]`（`layer[0]` 专属 ThreeRT 旧玻璃，与 Cycles 透射 100% 物理隔离）；不写新参数时记录逐位不变。
pub fn material_record(g: &mut scene::GpuMaterial, m: &Material) {
    match m.closure {
        Closure::Surface => {
            if let Some(level) = m.params.specular_ior_level {
                g.specular_ior_level = level as f32;
            }
            if let Some(a) = m.params.anisotropic {
                g.anisotropic = a as f32;
            }
            if let Some(r) = m.params.anisotropic_rotation {
                g.anisotropic_rotation = r as f32;
            }
            if anisotropic(m) {
                g.flags |= scene::MATERIAL_FLAG_ANISOTROPIC;
            }
            if let Some(ior) = m.params.ior {
                g.layer[1] = (ior as f32).max(1e-5);
            }
            if let Some(tint) = m.params.specular_tint {
                g.specular_tint = tint.map(|x| x as f32);
            }
            let has_trans = m.params.transmission_weight.is_some_and(|w| w > 0.0) || m.graph.as_ref().is_some_and(|gr| gr.outputs.contains_key("transmissionWeight"));
            if let Some(tw) = m.params.transmission_weight {
                g.cycles_transmission = tw as f32;
            }
            if has_trans {
                g.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION;
                if m.params.thin_wall == Some(true) {
                    g.flags |= scene::MATERIAL_FLAG_THIN_WALLED;
                }
            }
            let has_sss = m.params.subsurface_weight.is_some_and(|w| w > 0.0) || m.graph.as_ref().is_some_and(|gr| gr.outputs.contains_key("subsurfaceWeight"));
            if has_sss {
                let rad = m.params.subsurface_radius.unwrap_or([1.0, 0.2, 0.1]);
                let scale = m.params.subsurface_scale.unwrap_or(0.005).max(0.0);
                g.subsurface_radius = [
                    (rad[0] * scale).max(0.0) as f32,
                    (rad[1] * scale).max(0.0) as f32,
                    (rad[2] * scale).max(0.0) as f32,
                ];
                g.subsurface_weight = m.params.subsurface_weight.unwrap_or(0.0) as f32;
                g.subsurface_ior = (m.params.subsurface_ior.unwrap_or(1.4) as f32).max(1e-5);
                g.subsurface_anisotropy = m.params.subsurface_anisotropy.unwrap_or(0.0).clamp(-1.0, 1.0) as f32;
                let method = sss_method_code(m.params.subsurface_method.as_deref());
                g.flags = (g.flags & !scene::MATERIAL_FLAG_SSS_METHOD_MASK)
                    | (method << scene::MATERIAL_FLAG_SSS_METHOD_SHIFT)
                    | scene::MATERIAL_FLAG_SUBSURFACE;
                if m.params.thin_wall == Some(true) {
                    g.flags |= scene::MATERIAL_FLAG_THIN_WALLED;
                }
            }
            if material_has_emission(m) {
                g.flags |= scene::MATERIAL_FLAG_HAS_EMISSION;
            }
        }
        Closure::Emission => {
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_EMISSION << scene::MATERIAL_FLAG_CLASS_SHIFT);
            if material_has_emission(m) {
                g.flags |= scene::MATERIAL_FLAG_HAS_EMISSION;
            }
        }
        Closure::Transparent => {
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_TRANSPARENT << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_HAS_TRANSPARENT;
        }
        Closure::Graph => {
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_CLOSURE_GRAPH << scene::MATERIAL_FLAG_CLASS_SHIFT);
        }
        Closure::Glass => {
            g.layer[1] = (m.params.ior.unwrap_or(1.5) as f32).max(1e-5);
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_GLASS << scene::MATERIAL_FLAG_CLASS_SHIFT);
            if m.params.distribution.as_deref() != Some("ggx") {
                g.flags |= scene::MATERIAL_FLAG_MULTISCATTER;
            }
        }
        Closure::Refraction => {
            g.layer[1] = (m.params.ior.unwrap_or(1.45) as f32).max(1e-5);
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_REFRACTION << scene::MATERIAL_FLAG_CLASS_SHIFT);
        }
        Closure::SubsurfaceScattering => {
            let rad = m.params.subsurface_radius.unwrap_or([1.0, 0.2, 0.1]);
            let scale = m.params.subsurface_scale.unwrap_or(0.005).max(0.0);
            g.subsurface_radius = [
                (rad[0] * scale).max(0.0) as f32,
                (rad[1] * scale).max(0.0) as f32,
                (rad[2] * scale).max(0.0) as f32,
            ];
            g.subsurface_weight = 1.0;
            g.subsurface_ior = (m.params.subsurface_ior.unwrap_or(1.4) as f32).max(1e-5);
            g.subsurface_anisotropy = m.params.subsurface_anisotropy.unwrap_or(0.0).clamp(-1.0, 1.0) as f32;
            let method = sss_method_code(m.params.subsurface_method.as_deref());
            g.flags = (g.flags & !(scene::MATERIAL_FLAG_CLASS_MASK | scene::MATERIAL_FLAG_SSS_METHOD_MASK | scene::MATERIAL_FLAG_THIN_WALLED))
                | (scene::MATERIAL_CLASS_SUBSURFACE << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | (method << scene::MATERIAL_FLAG_SSS_METHOD_SHIFT)
                | scene::MATERIAL_FLAG_SUBSURFACE;
        }
        Closure::Translucent => {
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_SUBSURFACE << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_SUBSURFACE
                | scene::MATERIAL_FLAG_THIN_WALLED;
        }
        Closure::VolumeOnly => {
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_VOLUME_ONLY << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_VOLUME_ONLY
                | scene::MATERIAL_FLAG_HAS_VOLUME;
        }
        Closure::Toon => {
            // 记录本身是代理脸（world_at 建成代理反照率的漫反射）；外观脸的参数在卡通参数表（toon_record）
            g.flags = (g.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_TOON << scene::MATERIAL_FLAG_CLASS_SHIFT);
            if material_has_emission(m) {
                g.flags |= scene::MATERIAL_FLAG_HAS_EMISSION;
            }
        }
    }
    if m.volume.is_some() {
        g.flags |= scene::MATERIAL_FLAG_HAS_VOLUME;
    }
}

fn graph_nodes_may_emit(g: &crate::nodegraph::Graph) -> bool {
    g.nodes.iter().any(|n| match n.kind.as_str() {
        "emission" => !matches!(n.inputs.get("strength"), Some(crate::nodegraph::Input::Float(s)) if *s <= 0.0),
        "principled_bsdf" => !matches!(n.inputs.get("emissionStrength"), Some(crate::nodegraph::Input::Float(s)) if *s <= 0.0),
        _ => false,
    })
}

/// 单个场景包材质是否可能产生表面自发光（静态参数、图案节点、值节点图或闭包组合图）。
pub fn material_has_emission(m: &Material) -> bool {
    match m.closure {
        Closure::Surface => {
            m.params.emission_strength.is_some_and(|s| s > 0.0)
                || m.pattern.iter().any(|n| matches!(n, Node::Mix { set, .. } if set.emission_strength.is_some_and(|s| s > 0.0)))
                || m.graph.as_ref().is_some_and(|g| {
                    g.outputs.contains_key("emissionStrength")
                        || (g.outputs.contains_key("emissionColor") && m.params.emission_strength.is_some_and(|s| s > 0.0))
                })
        }
        Closure::Emission => {
            m.params.strength.is_some_and(|s| s > 0.0)
                || m.graph.as_ref().is_some_and(|g| {
                    g.outputs.contains_key("strength")
                        || (g.outputs.contains_key("color") && m.params.strength.is_some_and(|s| s > 0.0))
                })
        }
        Closure::Graph => m.graph.as_ref().is_some_and(|g| {
            crate::nodegraph::compile_closure_graph(g, &m.name, "materials")
                .map(|c| c.has_emission)
                .unwrap_or_else(|_| graph_nodes_may_emit(g))
        }),
        Closure::Toon => m.params.emission_strength.is_some_and(|s| s > 0.0),
        _ => false,
    }
}

/// 卡通闭包外观脸的参数表项（内核 shader.wgsl 的 `toon_camera_face` 读）。没写的参数取 engine/shade/toon.js 的默认值（TOON_BASE）；
/// 两道羽化照 toon.js 的 make 不小于 0.015；二档暗面色没写时是底色乘 toon.js 的默认色调 [0.36, 0.38, 0.58]。直接给的暗面色照
/// toon.js 换成色调再乘底色（tintFrom：色调 = 暗面色 ÷ max(底色, 1e-4)），底色某个分量小于 1e-4 时暗面色的这个分量跟着按比例
/// 变小（底色是 0 时是 0），别的时候就是给的值。`key`：主光在内核灯表里的下标（`scene::TOON_NO_KEY`：没有；渲染准备重排灯表时
/// 跟着换，lib.rs 的 `prepare_inner`）。
pub fn toon_record(p: &Params, key: u32) -> scene::GpuToonMaterial {
    let base = p.base_color.unwrap_or([0.8; 3]);
    // 底色 × (给的暗面色 ÷ max(底色, 1e-4))，写成 给的暗面色 × (底色 ÷ max(底色, 1e-4))：底色不小于 1e-4 时因子正好是 1
    let given = |c: [f64; 3]| [0, 1, 2].map(|i| c[i] * (base[i] / base[i].max(1e-4)));
    let shade1 = p.shade1_color.map_or([base[0] * 0.62, base[1] * 0.64, base[2] * 0.8], given);
    let shade2 = p.shade2_color.map_or([base[0] * 0.36, base[1] * 0.38, base[2] * 0.58], given);
    let rim = p.rim_color.unwrap_or([1.0; 3]);
    let f = |x: f64| x as f32;
    let feather = |x: Option<f64>, d: f64| f(x.unwrap_or(d).max(0.015));
    scene::GpuToonMaterial {
        lit: [f(base[0]), f(base[1]), f(base[2]), f(p.step1.unwrap_or(0.55))],
        shade1: [f(shade1[0]), f(shade1[1]), f(shade1[2]), feather(p.feather1, 0.02)],
        shade2: [f(shade2[0]), f(shade2[1]), f(shade2[2]), f(p.step2.unwrap_or(0.3))],
        rim: [f(rim[0]), f(rim[1]), f(rim[2]), feather(p.feather2, 0.03)],
        shape: [f(p.shadow_depth.unwrap_or(0.5)), f(p.cast_shade.unwrap_or(1.0)), f(p.rim_amt.unwrap_or(1.0)), f(p.rim_power.unwrap_or(0.2))],
        more: [f(p.rim_inside.unwrap_or(0.42)).to_bits(), f(p.rim_dir_k.unwrap_or(0.3)).to_bits(), f(p.indirect_gain.unwrap_or(0.0)).to_bits(), key],
    }
}

/// 卡通的主光（场景包契约 3.6 的 `toonRole`）：标了 key 的那一盏；没有就是第一盏平行光；再没有就是第 `k` 帧功率最大的本地灯
/// （一样大取靠前的）。标了 none 的灯不当主光。返回灯在 `lights[]` 里的下标；没有能当主光的灯时返回 None（内核照 toon.js 取
/// 固定的主光方向、不投影）。
pub fn toon_key_light(p: &Pack, k: usize) -> Option<usize> {
    let auto = |j: &usize| p.lights[*j].toon_role == ToonRole::Auto;
    (0..p.lights.len())
        .find(|&j| p.lights[j].toon_role == ToonRole::Key)
        .or_else(|| (0..p.lights.len()).filter(auto).find(|&j| matches!(p.lights[j].kind, LightKind::Sun { .. })))
        .or_else(|| (0..p.lights.len()).filter(auto).fold(None, |best: Option<usize>, j| if best.is_some_and(|b| p.watts(k, b) >= p.watts(k, j)) { best } else { Some(j) }))
}

/// 发光面要不要做直接光采样。场景包材质有自发光时不做：照 Cycles 材质的 emission_sampling = NONE，不进灯的列表，只在相机射线或
/// 材质采样的射线打中时计入（STRUCTURES.md 第 62 条）。没有时照旧采样：对相机可见的矩形灯是发光面片（scene.rs 的 `card_material`），
/// 靠它在灯的列表里照亮，这样的包和加自发光之前逐位相同。
// shortcut: 材质自发光与对相机可见的矩形灯同在一个包里时，灯面片也不采样（无偏，只是噪声大），要两样都对时把灯的列表按材质拆开
pub fn samples_emission(p: &Pack) -> bool {
    !p.materials.iter().any(material_has_emission)
}

/// 一个图案节点（节点登记表的四种）。读入时校验，`pattern_table` 编成内核的图案节点表。
#[derive(Clone, Debug, PartialEq)]
pub enum Node {
    Bevel { radius: f64, samples: u64 },
    Ao { distance: f64, samples: u64, only_local: bool, out: String },
    Smoothstep { input: String, edges: [f64; 2], out: String },
    Mix { by: String, set: Params },
}

/// 图案节点表（内核 pathtrace.wgsl `pattern_node_at`、shader.wgsl `shader_eval_pattern`）：每个节点两个 vec4。
/// 第一个按 u32 读：x 节点种类，其余见下面各种类；第二个按 f32 读。值名编成材质内的下标（0 到 `PATTERN_VALUES` − 1）。
///   倒角      [PATTERN_BEVEL, 采样数, 0, 0]          [半径, 0, 0, 0]
///   遮蔽      [PATTERN_AO, 采样数, 输出, onlyLocal]   [探测距离, 0, 0, 0]
///   平滑阶梯  [PATTERN_SMOOTHSTEP, 输入, 输出, 0]     [e0, e1, 0, 0]
///   混合      [PATTERN_MIX, 系数, 设了哪几个, 粗糙度的位]  [底色 r, g, b, 金属度]（「设了哪几个」：第 0 位底色、第 1 位金属度、第 2 位粗糙度）
pub const PATTERN_NODE_VEC4: u32 = 2;
pub const PATTERN_BEVEL: u32 = 1;
pub const PATTERN_AO: u32 = 2;
pub const PATTERN_SMOOTHSTEP: u32 = 3;
pub const PATTERN_MIX: u32 = 4;
/// 一个材质里最多几个值名（内核里存它们的数组长度）。
pub const PATTERN_VALUES: usize = 8;

/// 一个材质的图案节点编成图案节点表的若干项（每个节点 `PATTERN_NODE_VEC4` 个 vec4）。值名超过 `PATTERN_VALUES` 个时报
/// `contract.unsupported-input`。`in`、`by` 都已由读入时的 SP13 保证指向前面节点的 `out`。
pub fn pattern_table(m: &Material, at: &str) -> R<Vec<[u32; 4]>> {
    let mut names: Vec<&str> = vec![];
    let slot = |names: &Vec<&str>, n: &str| names.iter().position(|x| *x == n).expect("SP13 已校验") as u32;
    let mut t = vec![];
    for node in &m.pattern {
        let f = |x: f64| (x as f32).to_bits();
        let (a, b) = match node {
            Node::Bevel { radius, samples } => ([PATTERN_BEVEL, *samples as u32, 0, 0], [f(*radius), 0, 0, 0]),
            Node::Ao { distance, samples, only_local, out } => {
                names.push(out);
                ([PATTERN_AO, *samples as u32, slot(&names, out), *only_local as u32], [f(*distance), 0, 0, 0])
            }
            Node::Smoothstep { input, edges, out } => {
                let i = slot(&names, input);
                names.push(out);
                ([PATTERN_SMOOTHSTEP, i, slot(&names, out), 0], [f(edges[0]), f(edges[1]), 0, 0])
            }
            Node::Mix { by, set } => {
                let c = set.base_color.unwrap_or([0.0; 3]);
                let mask = set.base_color.is_some() as u32 | (set.metallic.is_some() as u32) << 1 | (set.roughness.is_some() as u32) << 2;
                ([PATTERN_MIX, slot(&names, by), mask, f(set.roughness.unwrap_or(0.0))], [f(c[0]), f(c[1]), f(c[2]), f(set.metallic.unwrap_or(0.0))])
            }
        };
        if names.len() > PATTERN_VALUES {
            return Err(fail(UNSUPPORTED, at, format!("材质 {} 的图案节点有 {} 个值名，内核最多 {PATTERN_VALUES} 个", m.name, names.len())));
        }
        t.push(a);
        t.push(b);
    }
    Ok(t)
}

#[derive(Clone, Debug)]
pub struct Material {
    pub name: String,
    pub closure: Closure,
    pub params: Params,
    pub pattern: Vec<Node>,
    /// 节点图（场景包契约 3.5「节点图」；表示与编译见 nodegraph.rs）。与 `pattern` 不同时出现。
    pub graph: Option<crate::nodegraph::Graph>,
    /// 物体均质体积介质（`materials[].volume`）。
    pub volume: Option<Volume>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LightKind {
    Rect { size: [f64; 2], watts: f64 },
    Point { watts: f64 },
    /// `dir` 指向光来的方向。`angle`：张角（角直径，弧度）；包里没写是 `None`，读法见 `SUN_ANGLE_DEG`。
    Sun { dir: [f64; 3], irradiance: f64, angle: Option<f64> },
}

#[derive(Clone, Debug)]
pub struct Light {
    pub name: String,
    pub kind: LightKind,
    pub color: [f64; 3],
    pub visible: bool,
    /// 灯光链接（`Pack::light_links`）。
    pub link: Option<Vec<String>>,
    /// 分灯组名（不写时就是灯名；`Pack::lightgroups`）。
    pub group: String,
    /// 卡通的主光标记（`toonRole`，场景包契约 3.6；`toon_key_light`）。
    pub toon_role: ToonRole,
}

/// 灯对卡通材质的角色：没写（Auto，按 `toon_key_light` 的规矩挑）、`"key"`（就是主光）、`"none"`（Ignore：不当主光）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ToonRole {
    #[default]
    Auto,
    Key,
    Ignore,
}

#[derive(Clone, Debug)]
pub struct Mesh {
    pub name: String,
    pub tris: usize,
}

/// 一张每帧状态表：形状、列，与解出来的数（行主序）。
#[derive(Clone, Debug)]
pub struct Table {
    pub file: String,
    pub shape: Vec<usize>,
    pub fields: Vec<String>,
    pub data: Vec<f32>,
}

/// 列的宽度（列登记表）。
fn field_width(f: &str) -> Option<usize> {
    match f {
        "mat16" => Some(16),
        "fovY" | "focusDist" | "fstop" | "watts" => Some(1),
        "position" | "cornerNormal" => Some(3),
        _ => None,
    }
}

impl Table {
    fn width(&self) -> usize {
        self.fields.iter().filter_map(|f| field_width(f)).sum()
    }
    /// 一帧有几行：第一维（帧）与最后一维（列）之间各维之积（二维的表是 1）。
    fn rows(&self) -> usize {
        self.shape[1..self.shape.len() - 1].iter().product()
    }
    /// 第 `frame` 帧第 `row` 行（二维的表 `row` 取 0；四维的表中间两维按行主序数）。
    pub fn row(&self, frame: usize, row: usize) -> &[f32] {
        let w = self.width();
        let at = (frame * self.rows() + row) * w;
        &self.data[at..at + w]
    }
    /// 第 `frame` 帧的全部行在 `data` 里的范围。
    fn frame_range(&self, frame: usize) -> std::ops::Range<usize> {
        let n = self.width() * self.rows();
        frame * n..(frame + 1) * n
    }
    /// 这一行里某一列的数。
    pub fn field<'a>(&self, row: &'a [f32], name: &str) -> Option<&'a [f32]> {
        let mut at = 0;
        for f in &self.fields {
            let w = field_width(f)?;
            if f == name {
                return row.get(at..at + w);
            }
            at += w;
        }
        None
    }
}

/// 场景包可选等距柱状环境贴图声明（`world.env`）。
#[derive(Clone, Debug, PartialEq)]
pub struct WorldEnvSpec {
    pub file: String,
    pub width: u32,
    pub height: u32,
    pub strength: f64,
}

/// 校验并读入后的等距柱状环境贴图（线性 RGB f32 已乘 `strength`，扩展为 GPU 用的 RGBA f32）。
#[derive(Clone, Debug)]
pub struct WorldEnv {
    pub spec: WorldEnvSpec,
    pub texels: Vec<[f32; 4]>,
    pub brightest: f32,
}

/// 等距环境贴图单边上限，防止恶意清单申请过大纹理。
const ENV_MAX_DIM: u64 = 16384;
/// GPU `env_tex` 使用 `Rgba16Float` 纹理（见 `gpu::Gpu::write_env_texels`），单通道最大可表示辐射度 65000.0；
/// 超限时显式拒收而非静默削平，且加载时经 `f16` 往返量化，确保重要性采样 CDF 与 GPU 纹理完全一致。
pub const ENV_MAX_TEXEL: f32 = 65000.0;

/// 一个读进来、校验过的场景包。
#[derive(Clone, Debug)]
pub struct Pack {
    pub dir: PathBuf,
    /// 场景包清单原样（核对记录要整份收进去）。
    pub manifest: Value,
    pub id: String,
    pub meshes: Vec<Mesh>,
    /// 每个网格的几何（与 `meshes` 同次序）：位置、每角法线、下标，读到的原样。
    pub geometry: Vec<world::Geometry>,
    /// 长度为 0 的每角法线有几个（按三角形的角数，内核平铺时回退成面法线）。
    pub zero_normals: usize,
    /// 实例表的行：网格下标、材质下标、实体编号、是否镜像。
    pub rows: Vec<[u32; 4]>,
    pub names: Vec<String>,
    pub class: Vec<String>,
    pub materials: Vec<Material>,
    pub lights: Vec<Light>,
    pub world_color: [f64; 3],
    pub world_visible: bool,
    /// 世界的分灯组名（`world.group`）；没写：世界不进任何灯组。
    pub world_group: Option<String>,
    /// 场景包 `integrator` 的两项关焦散（Cycles 的 caustics_reflective、caustics_refractive）；没写是开着。render-pack 在请求
    /// 没给时取它们（main.rs `CyclesFilm::resolve_caustics`）
    pub caustics_reflective: bool,
    pub caustics_refractive: bool,
    pub world_volume: Option<Volume>,
    pub world_env_spec: Option<WorldEnvSpec>,
    pub world_env: Option<Arc<WorldEnv>>,
    pub near: f64,
    pub far: f64,
    pub sensor_height: Option<f64>,
    pub count: usize,
    pub frames_instances: Table,
    pub frames_camera: Table,
    pub frames_lights: Table,
    /// 北冥：每个网格（与 `meshes` 同次序）的变形表（场景包契约 3.3 `geometry.meshes[].deform`、5.13）：第 k 帧第 i 行是几何文件里
    /// 这个网格第 i 个顶点在第 k 帧起点的位置与每角法线；没有这张表的网格不变形。
    pub deform: Vec<Option<Table>>,
    /// 北冥：快门里的子帧状态（场景包契约 3.8 `frames.shutter`）；没有这一段的包快门里只在整帧之间插值。
    pub shutter: Option<Shutter>,
    /// 北冥：开着快门渲的这一帧里每行实例在快门窗口里动不动（`rows_in_motion`）；不开快门时空的。动的那一行的网格只被它用时
    /// 也不把法线烘进世界空间（`kernel_geometry`）。
    pub in_motion: Vec<bool>,
}

/// 北冥：快门里的子帧状态（场景包契约 3.8 `frames.shutter`、SP20）：第 k 帧第 j 个偏移那一行是 k + `offsets[j]` 这一时刻的状态，
/// 偏移相对这一帧（帧），升序、不重复、不是 0、都在 (−1, 1) 里。实例表 `[count, 偏移个数, 实例数, 16]`，相机表
/// `[count, 偏移个数, 17]`（mat16、fovY）；对焦距离、f 值与灯只有整帧那一行（Cycles 只在快门正中取）。
#[derive(Clone, Debug)]
pub struct Shutter {
    pub offsets: Vec<f64>,
    pub instances: Table,
    pub camera: Table,
}

// ------------------------------------------------------------------------------------------ 清单

/// 只看清单（不碰文件）的解析与校验。`Pack` 里与文件有关的部分先留空，`load` 再填。
pub fn parse_manifest(v: &Value) -> R<Pack> {
    let top = object(v, "")?;
    only(top, "", &["format", "id", "units", "geometry", "instances", "materials", "lights", "world", "camera", "frames", "dynamic", "source", "integrator", "ext"])?;
    for k in ["format", "id", "units", "geometry", "instances", "materials", "lights", "world", "camera", "frames", "source"] {
        need(top, "", k)?;
    }
    if string(&top["format"], "format")? != "scene-pack/0.1" {
        return Err(bad("format", "必须是 scene-pack/0.1"));
    }
    let id = string(&top["id"], "id")?;
    if !id_ok(id) {
        return Err(bad("id", format!("{id:?} 不合 pack:<名字>@<版本> 的写法")));
    }

    // units（SP2：必须正好是 1、Y、right）
    let u = object(&top["units"], "units")?;
    only(u, "units", &["meter", "up", "hand"])?;
    let meter = number(need(u, "units", "meter")?, "units.meter")?;
    let up = string(need(u, "units", "up")?, "units.up")?;
    let hand = string(need(u, "units", "hand")?, "units.hand")?;
    if meter != 1.0 {
        return Err(bad("units.meter", format!("必须是 1，现在是 {meter}（SP2）")));
    }
    if up != "Y" {
        return Err(bad("units.up", format!("必须是 \"Y\"，现在是 {up:?}（SP2）")));
    }
    if hand != "right" {
        return Err(bad("units.hand", format!("必须是 \"right\"，现在是 {hand:?}（SP2）")));
    }

    // geometry
    let g = object(&top["geometry"], "geometry")?;
    only(g, "geometry", &["file", "meshes"])?;
    rel_path(need(g, "geometry", "file")?, "geometry.file", ".glb")?;
    let ms = array(need(g, "geometry", "meshes")?, "geometry.meshes")?;
    if ms.is_empty() {
        return Err(bad("geometry.meshes", "至少要有 1 项"));
    }
    let (mut meshes, mut deform) = (vec![], vec![]);
    for (i, m) in ms.iter().enumerate() {
        let at = idx("geometry.meshes", i);
        let o = object(m, &at)?;
        only(o, &at, &["name", "tris", "attrs", "deform"])?;
        let name = nonempty(need(o, &at, "name")?, &join(&at, "name"))?;
        let tris = integer(need(o, &at, "tris")?, &join(&at, "tris"), 1)? as usize;
        let attrs = array(need(o, &at, "attrs")?, &join(&at, "attrs"))?;
        let mut seen = vec![];
        for (k, a) in attrs.iter().enumerate() {
            let s = string(a, &idx(&join(&at, "attrs"), k))?;
            if !["position", "cornerNormal"].contains(&s) || seen.contains(&s) {
                return Err(bad(&idx(&join(&at, "attrs"), k), format!("{s:?} 不是登记过的属性，或重复了")));
            }
            seen.push(s);
        }
        for need_attr in ["position", "cornerNormal"] {
            if !seen.contains(&need_attr) {
                return Err(bad(&join(&at, "attrs"), format!("没有 {need_attr}（SP11）")));
            }
        }
        meshes.push(Mesh { name: name.to_string(), tris });
        let d = o.get("deform").map(|t| table(t, &join(&at, "deform"))).transpose()?;
        if let Some(t) = &d {
            if t.fields != ["position", "cornerNormal"] {
                return Err(bad(&join(&at, "deform.fields"), "必须正好是 [\"position\", \"cornerNormal\"]"));
            }
        }
        deform.push(d);
    }
    unique(meshes.iter().enumerate().map(|(i, m)| (i, m.name.as_str())), "geometry.meshes", "网格名")?;

    // instances
    let ins = object(&top["instances"], "instances")?;
    only(ins, "instances", &["file", "shape", "names", "class"])?;
    rel_path(need(ins, "instances", "file")?, "instances.file", ".u32")?;
    let shape = shape_of(need(ins, "instances", "shape")?, "instances.shape", 2, 2)?;
    let names_v = array(need(ins, "instances", "names")?, "instances.names")?;
    let class_v = array(need(ins, "instances", "class")?, "instances.class")?;
    let names = names_v.iter().enumerate().map(|(i, s)| nonempty(s, &idx("instances.names", i)).map(String::from)).collect::<R<Vec<_>>>()?;
    let class = class_v.iter().enumerate().map(|(i, s)| nonempty(s, &idx("instances.class", i)).map(String::from)).collect::<R<Vec<_>>>()?;
    let n = shape[0];
    if shape[1] != 4 {
        return Err(bad("instances.shape", format!("必须是 [实例数, 4]，现在是 {shape:?}（SP8）")));
    }
    if names.len() != n || class.len() != n {
        return Err(bad("instances", format!("names 有 {} 项、class 有 {} 项，实例数是 {n}（SP8）", names.len(), class.len())));
    }
    for (i, nm) in names.iter().enumerate() {
        if !entity_name_ok(nm) {
            return Err(bad(&idx("instances.names", i), format!("{nm:?} 不是合法的实体名（SP19）")));
        }
    }
    // 查每个名字在「.」处截出的前缀是不是也在表里：总量与名字总长度成正比，实例多也不卡
    let leaf: HashSet<&str> = names.iter().map(String::as_str).collect();
    for b in &names {
        if let Some(a) = b.match_indices('.').map(|(i, _)| &b[..i]).find(|a| leaf.contains(a)) {
            return Err(bad("instances.names", format!("{a} 是装配体（{b} 以它加点开头），实例表只能列叶子实体（SP14）")));
        }
    }
    let mut class_of: HashMap<&str, &str> = HashMap::new();
    for (i, (nm, c)) in names.iter().zip(&class).enumerate() {
        if let Some(prev) = class_of.insert(nm, c) {
            if prev != c {
                return Err(bad(&idx("instances.class", i), format!("实体 {nm} 的各行 class 不同：{prev}、{c}（SP15）")));
            }
        }
    }

    // materials
    let mats = array(&top["materials"], "materials")?;
    if mats.is_empty() {
        return Err(bad("materials", "至少要有 1 项"));
    }
    let mut materials = vec![];
    for (i, m) in mats.iter().enumerate() {
        materials.push(material(m, &idx("materials", i))?);
    }
    unique(materials.iter().enumerate().map(|(i, m)| (i, m.name.as_str())), "materials", "材质名")?;

    // lights
    let ls = array(&top["lights"], "lights")?;
    let mut lights = vec![];
    for (i, l) in ls.iter().enumerate() {
        lights.push(light(l, &idx("lights", i), &names)?);
    }
    unique(lights.iter().enumerate().map(|(i, l)| (i, l.name.as_str())), "lights", "灯名")?;
    if let Some(j) = lights.iter().enumerate().filter(|(_, l)| l.toon_role == ToonRole::Key).map(|(j, _)| j).nth(1) {
        return Err(bad(&join(&idx("lights", j), "toonRole"), "卡通的主光（toonRole 为 key）至多一盏"));
    }

    // world
    let w = object(&top["world"], "world")?;
    only(w, "world", &["color", "visibleToCamera", "volume", "env", "group"])?;
    let world_color = rgb(need(w, "world", "color")?, "world.color", false)?;
    let world_visible = boolean(need(w, "world", "visibleToCamera")?, "world.visibleToCamera")?;
    let world_volume = w.get("volume").map(|v| parse_volume(v, "world.volume")).transpose()?;
    let world_env_spec = w.get("env").map(|v| parse_world_env(v, "world.env")).transpose()?;
    let world_group = match w.get("group") {
        None => None,
        Some(g) => {
            let g = string(g, "world.group")?;
            if !group_ok(g) {
                return Err(bad("world.group", format!("{g:?} 不合分灯组名的写法")));
            }
            Some(g.to_string())
        }
    };

    // integrator：可选，照 Cycles 的积分器设置（场景包契约 3.12）。现在只有两项关焦散，没写的开着
    let (caustics_reflective, caustics_refractive) = match top.get("integrator") {
        None => (true, true),
        Some(i) => {
            let i = object(i, "integrator")?;
            only(i, "integrator", &["causticsReflective", "causticsRefractive"])?;
            let flag = |k: &str| i.get(k).map(|v| boolean(v, &format!("integrator.{k}"))).transpose().map(|b| b.unwrap_or(true));
            (flag("causticsReflective")?, flag("causticsRefractive")?)
        }
    };

    // camera
    let c = object(&top["camera"], "camera")?;
    only(c, "camera", &["type", "near", "far", "sensorHeight"])?;
    let ctype = string(need(c, "camera", "type")?, "camera.type")?;
    let near = positive(need(c, "camera", "near")?, "camera.near")?;
    let far = positive(need(c, "camera", "far")?, "camera.far")?;
    let sensor_height = c.get("sensorHeight").map(|v| positive(v, "camera.sensorHeight")).transpose()?;
    if !["persp", "ortho"].contains(&ctype) {
        return Err(bad("camera.type", format!("{ctype:?} 不是 persp 或 ortho")));
    }
    if far <= near {
        return Err(bad("camera.far", format!("必须大于 near（{near}），现在是 {far}")));
    }

    // frames
    let f = object(&top["frames"], "frames")?;
    only(f, "frames", &["count", "instances", "camera", "lights", "materials", "shutter"])?;
    let count = integer(need(f, "frames", "count")?, "frames.count", 1)? as usize;
    let frames_instances = table(need(f, "frames", "instances")?, "frames.instances")?;
    let frames_camera = table(need(f, "frames", "camera")?, "frames.camera")?;
    let frames_lights = table(need(f, "frames", "lights")?, "frames.lights")?;
    if let Some(t) = f.get("materials") {
        table(t, "frames.materials")?;
    }
    let fi = &frames_instances.fields;
    if fi.len() != 1 || fi[0] != "mat16" {
        return Err(bad("frames.instances.fields", "必须正好是 [\"mat16\"]"));
    }
    let fc = &frames_camera.fields;
    for (k, x) in fc.iter().enumerate() {
        if !["mat16", "fovY", "focusDist", "fstop"].contains(&x.as_str()) {
            return Err(bad(&idx("frames.camera.fields", k), format!("{x:?} 不是相机表的列")));
        }
    }
    for want in ["mat16", "fovY"] {
        if !fc.iter().any(|x| x == want) {
            return Err(bad("frames.camera.fields", format!("必须有 {want}")));
        }
    }
    let dof = fc.iter().any(|x| x == "focusDist");
    if dof != fc.iter().any(|x| x == "fstop") {
        return Err(bad("frames.camera.fields", "focusDist、fstop 要么都有，要么都没有"));
    }
    if dof && sensor_height.is_none() {
        return Err(bad("camera.sensorHeight", "相机表带 focusDist、fstop 两列时必填（SP16）"));
    }
    let fl = &frames_lights.fields;
    for (k, x) in fl.iter().enumerate() {
        if !["mat16", "watts"].contains(&x.as_str()) {
            return Err(bad(&idx("frames.lights.fields", k), format!("{x:?} 不是灯表的列")));
        }
    }
    if !fl.iter().any(|x| x == "mat16") {
        return Err(bad("frames.lights.fields", "必须有 mat16"));
    }
    let want: [(&Table, Vec<usize>, &str); 3] = [
        (&frames_instances, vec![count, n, frames_instances.width()], "frames.instances.shape"),
        (&frames_camera, vec![count, frames_camera.width()], "frames.camera.shape"),
        (&frames_lights, vec![count, lights.len(), frames_lights.width()], "frames.lights.shape"),
    ];
    for (t, w, at) in want {
        if t.shape != w {
            return Err(bad(at, format!("是 {:?}，照清单必须是 {w:?}（SP8）", t.shape)));
        }
    }
    // 变形表的第二维是几何文件里的顶点数，读几何文件时（`load`）再对
    for (i, t) in deform.iter().enumerate().filter_map(|(i, t)| t.as_ref().map(|t| (i, t))) {
        if t.shape.len() != 3 || t.shape[0] != count || t.shape[2] != t.width() {
            return Err(bad(&join(&idx("geometry.meshes", i), "deform.shape"), format!("是 {:?}，照清单必须是 [{count}, 顶点数, {}]（SP8）", t.shape, t.width())));
        }
    }
    let shutter = f.get("shutter").map(|v| shutter_states(v, count, n)).transpose()?;
    if let (Some(_), Some(i)) = (&shutter, deform.iter().position(Option::is_some)) {
        return Err(bad("frames.shutter", format!("网格 {} 带变形表；变形网格的子帧状态还没定，带变形表的包不能有这一段（SP20）", meshes[i].name)));
    }

    // dynamic
    if let Some(d) = top.get("dynamic") {
        let a = array(d, "dynamic")?;
        if a.is_empty() {
            return Err(bad("dynamic", "至少要有 1 项"));
        }
        for (i, x) in a.iter().enumerate() {
            let at = idx("dynamic", i);
            let o = object(x, &at)?;
            only(o, &at, &["name", "files"])?;
            nonempty(need(o, &at, "name")?, &join(&at, "name"))?;
            nonempty(need(o, &at, "files")?, &join(&at, "files"))?;
        }
    }

    // source
    let s = object(&top["source"], "source")?;
    only(s, "source", &["exporter", "blender", "sha256"])?;
    let exporter = string(need(s, "source", "exporter")?, "source.exporter")?;
    nonempty(need(s, "source", "blender")?, "source.blender")?;
    let sha = string(need(s, "source", "sha256")?, "source.sha256")?;
    if exporter.split('@').count() != 2 || exporter.split('@').any(str::is_empty) {
        return Err(bad("source.exporter", format!("{exporter:?} 不合 <名字>@<版本> 的写法")));
    }
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)) {
        return Err(bad("source.sha256", "必须是 64 位小写十六进制"));
    }

    // ext
    if let Some(e) = top.get("ext") {
        for k in object(e, "ext")?.keys() {
            if !ext_key_ok(k) {
                return Err(bad(&join("ext", k), "ext 的键必须带点分前缀"));
            }
        }
    }

    // 结构都对了，才报装不了的东西
    if ctype == "ortho" {
        return Err(fail(UNSUPPORTED, "camera.type", "正交相机：契约里没有画面宽度的列，写不全，这个读入器不收"));
    }
    if top.contains_key("dynamic") {
        return Err(fail(UNSUPPORTED, "dynamic", "动态网格的文件写法契约还没定，这个读入器不收"));
    }
    if f.contains_key("materials") {
        return Err(fail(UNSUPPORTED, "frames.materials", "材质逐帧表的列词汇契约还没定，这个读入器不收"));
    }

    Ok(Pack {
        dir: PathBuf::new(),
        manifest: v.clone(),
        id: id.to_string(),
        meshes,
        geometry: vec![],
        zero_normals: 0,
        rows: vec![],
        names,
        class,
        materials,
        lights,
        world_color,
        world_visible,
        world_group,
        world_volume,
        world_env_spec,
        world_env: None,
        caustics_reflective,
        caustics_refractive,
        near,
        far,
        sensor_height,
        count,
        frames_instances,
        frames_camera,
        frames_lights,
        deform,
        shutter,
        in_motion: vec![],
    })
}

/// `frames.shutter`：偏移照 SP20，两张表的列与形状照 3.8（第二维是偏移个数，其余同整帧的表）。
fn shutter_states(v: &Value, count: usize, n: usize) -> R<Shutter> {
    let at = "frames.shutter";
    let o = object(v, at)?;
    only(o, at, &["offsets", "instances", "camera"])?;
    let a = array(need(o, at, "offsets")?, "frames.shutter.offsets")?;
    if a.is_empty() {
        return Err(bad("frames.shutter.offsets", "至少要有 1 项"));
    }
    let mut offsets = Vec::with_capacity(a.len());
    for (j, x) in a.iter().enumerate() {
        let at = idx("frames.shutter.offsets", j);
        let x = number(x, &at)?;
        if !(x > -1.0 && x < 1.0) || x == 0.0 {
            return Err(bad(&at, format!("是 {x}，必须在 (−1, 1) 里且不是 0（SP20）")));
        }
        if offsets.last().is_some_and(|&p| x <= p) {
            return Err(bad(&at, format!("是 {x}，偏移必须升序、不重复（SP20）")));
        }
        offsets.push(x);
    }
    let instances = table_upto(need(o, at, "instances")?, "frames.shutter.instances", 4)?;
    let camera = table(need(o, at, "camera")?, "frames.shutter.camera")?;
    if instances.fields != ["mat16"] {
        return Err(bad("frames.shutter.instances.fields", "必须正好是 [\"mat16\"]"));
    }
    if camera.fields != ["mat16", "fovY"] {
        return Err(bad("frames.shutter.camera.fields", "必须正好是 [\"mat16\", \"fovY\"]"));
    }
    let m = offsets.len();
    for (t, want, at) in [(&instances, vec![count, m, n, 16], "frames.shutter.instances.shape"), (&camera, vec![count, m, 17], "frames.shutter.camera.shape")] {
        if t.shape != want {
            return Err(bad(at, format!("是 {:?}，照清单必须是 {want:?}（SP8）", t.shape)));
        }
    }
    Ok(Shutter { offsets, instances, camera })
}

fn shape_of(v: &Value, at: &str, min: usize, max: usize) -> R<Vec<usize>> {
    let a = array(v, at)?;
    if a.len() < min || a.len() > max {
        return Err(bad(at, format!("必须是 {min} 到 {max} 个整数，现在有 {} 个", a.len())));
    }
    a.iter().enumerate().map(|(i, x)| integer(x, &idx(at, i), 0).map(|x| x as usize)).collect()
}

fn table(v: &Value, at: &str) -> R<Table> {
    table_upto(v, at, 3)
}

/// 同 `table`，形状最多 `dims` 维（快门子帧的实例表是四维）。
fn table_upto(v: &Value, at: &str, dims: usize) -> R<Table> {
    let o = object(v, at)?;
    only(o, at, &["file", "shape", "fields"])?;
    let file = rel_path(need(o, at, "file")?, &join(at, "file"), ".f32")?;
    let shape = shape_of(need(o, at, "shape")?, &join(at, "shape"), 2, dims)?;
    let fa = array(need(o, at, "fields")?, &join(at, "fields"))?;
    if fa.is_empty() {
        return Err(bad(&join(at, "fields"), "至少要有 1 项"));
    }
    let fields = fa.iter().enumerate().map(|(i, x)| nonempty(x, &idx(&join(at, "fields"), i)).map(String::from)).collect::<R<Vec<_>>>()?;
    unique(fields.iter().enumerate().map(|(i, s)| (i, s.as_str())), &join(at, "fields"), "列")?;
    Ok(Table { file, shape, fields, data: vec![] })
}

fn params(v: &Value, at: &str, min_one: bool) -> R<Params> {
    let o = object(v, at)?;
    let keys = [
        "baseColor", "metallic", "roughness", "emissionColor", "emissionStrength",
        "specularIorLevel", "anisotropic", "anisotropicRotation",
        "ior", "transmissionWeight", "thinWall", "specularTint", "color", "strength", "distribution",
        "subsurfaceWeight", "subsurfaceRadius", "subsurfaceScale", "subsurfaceIor", "subsurfaceAnisotropy", "subsurfaceMethod",
    ];
    only(o, at, &[&keys[..], &TOON_KEYS[..]].concat())?;
    if min_one && o.is_empty() {
        return Err(bad(at, "至少要有 1 个参数"));
    }
    // `mix` 的 set（min_one）：图案节点只混底色、金属度、粗糙度（与两项自发光），其余参数混不了，不丢、报不支持
    if min_one {
        if let Some(k) = [
            "specularIorLevel", "anisotropic", "anisotropicRotation",
            "ior", "transmissionWeight", "thinWall", "specularTint", "color", "strength", "distribution",
            "subsurfaceWeight", "subsurfaceRadius", "subsurfaceScale", "subsurfaceIor", "subsurfaceAnisotropy", "subsurfaceMethod",
        ].into_iter().chain(TOON_KEYS).find(|k| o.contains_key(*k)) {
            return Err(fail(UNSUPPORTED, &join(at, k), format!("图案节点 mix 混不了 {k}，内核不求值这一项")));
        }
    }
    let distribution = match o.get("distribution") {
        None => None,
        Some(v) => {
            let s = string(v, &join(at, "distribution"))?;
            match s {
                "multi_ggx" | "ggx" => Some(s.to_string()),
                "beckmann" => return Err(fail(UNSUPPORTED, &join(at, "distribution"), "微表面分布 beckmann 核心不支持（仅支持 multi_ggx 与 ggx）")),
                _ => return Err(bad(&join(at, "distribution"), format!("{s:?} 不是 multi_ggx 或 ggx"))),
            }
        }
    };
    let subsurface_method = match o.get("subsurfaceMethod") {
        None => None,
        Some(v) => {
            let s = string(v, &join(at, "subsurfaceMethod"))?;
            match s {
                "random_walk" | "burley" | "random_walk_skin" => Some(s.to_string()),
                "random_walk_legacy" | "random_walk_fixed_radius" | "cubic" | "gaussian" => {
                    return Err(fail(UNSUPPORTED, &join(at, "subsurfaceMethod"), format!("次表面散射模式 {s} 核心不支持（仅支持 random_walk、burley 与 random_walk_skin）")))
                }
                _ => return Err(bad(&join(at, "subsurfaceMethod"), format!("{s:?} 不是 random_walk、burley 或 random_walk_skin"))),
            }
        }
    };
    let out = Params {
        base_color: o.get("baseColor").map(|c| rgb(c, &join(at, "baseColor"), true)).transpose()?,
        metallic: o.get("metallic").map(|x| unit(x, &join(at, "metallic"))).transpose()?,
        roughness: o.get("roughness").map(|x| unit(x, &join(at, "roughness"))).transpose()?,
        emission_color: o.get("emissionColor").map(|c| rgb(c, &join(at, "emissionColor"), false)).transpose()?,
        emission_strength: o.get("emissionStrength").map(|x| non_negative(x, &join(at, "emissionStrength"))).transpose()?,
        specular_ior_level: o.get("specularIorLevel").map(|x| specular_ior_level(x, &join(at, "specularIorLevel"))).transpose()?,
        anisotropic: o.get("anisotropic").map(|x| unit(x, &join(at, "anisotropic"))).transpose()?,
        anisotropic_rotation: o.get("anisotropicRotation").map(|x| unit(x, &join(at, "anisotropicRotation"))).transpose()?,
        ior: o.get("ior").map(|x| ior_val(x, &join(at, "ior"))).transpose()?,
        transmission_weight: o.get("transmissionWeight").map(|x| unit(x, &join(at, "transmissionWeight"))).transpose()?,
        thin_wall: o.get("thinWall").map(|x| boolean(x, &join(at, "thinWall"))).transpose()?,
        specular_tint: o.get("specularTint").map(|c| rgb(c, &join(at, "specularTint"), false)).transpose()?,
        color: o.get("color").map(|c| rgb(c, &join(at, "color"), false)).transpose()?,
        strength: o.get("strength").map(|x| non_negative(x, &join(at, "strength"))).transpose()?,
        distribution,
        subsurface_weight: o.get("subsurfaceWeight").map(|x| unit(x, &join(at, "subsurfaceWeight"))).transpose()?,
        subsurface_radius: o.get("subsurfaceRadius").map(|c| rgb(c, &join(at, "subsurfaceRadius"), false)).transpose()?,
        subsurface_scale: o.get("subsurfaceScale").map(|x| non_negative(x, &join(at, "subsurfaceScale"))).transpose()?,
        subsurface_ior: o.get("subsurfaceIor").map(|x| ior_val(x, &join(at, "subsurfaceIor"))).transpose()?,
        subsurface_anisotropy: o.get("subsurfaceAnisotropy").map(|x| signed_unit(x, &join(at, "subsurfaceAnisotropy"))).transpose()?,
        subsurface_method,
        shade1_color: o.get("shade1Color").map(|c| rgb(c, &join(at, "shade1Color"), true)).transpose()?,
        shade2_color: o.get("shade2Color").map(|c| rgb(c, &join(at, "shade2Color"), true)).transpose()?,
        step1: o.get("step1").map(|x| unit(x, &join(at, "step1"))).transpose()?,
        feather1: o.get("feather1").map(|x| unit(x, &join(at, "feather1"))).transpose()?,
        step2: o.get("step2").map(|x| unit(x, &join(at, "step2"))).transpose()?,
        feather2: o.get("feather2").map(|x| unit(x, &join(at, "feather2"))).transpose()?,
        shadow_depth: o.get("shadowDepth").map(|x| unit(x, &join(at, "shadowDepth"))).transpose()?,
        cast_shade: o.get("castShade").map(|x| unit(x, &join(at, "castShade"))).transpose()?,
        rim_color: o.get("rimColor").map(|c| rgb(c, &join(at, "rimColor"), true)).transpose()?,
        rim_amt: o.get("rimAmt").map(|x| unit(x, &join(at, "rimAmt"))).transpose()?,
        rim_power: o.get("rimPower").map(|x| unit(x, &join(at, "rimPower"))).transpose()?,
        rim_inside: o.get("rimInside").map(|x| unit(x, &join(at, "rimInside"))).transpose()?,
        rim_dir_k: o.get("rimDirK").map(|x| unit(x, &join(at, "rimDirK"))).transpose()?,
        indirect_gain: o.get("indirectGain").map(|x| unit(x, &join(at, "indirectGain"))).transpose()?,
        proxy_albedo: o.get("proxyAlbedo").map(|c| rgb(c, &join(at, "proxyAlbedo"), true)).transpose()?,
    };
    if let Some(c) = out.emission_color { check_rgb_f32_finite(c, &join(at, "emissionColor"))?; }
    if let Some(s) = out.emission_strength { check_f32_finite(s, &join(at, "emissionStrength"))?; }
    if let Some(c) = out.specular_tint { check_rgb_f32_finite(c, &join(at, "specularTint"))?; }
    if let Some(c) = out.color { check_rgb_f32_finite(c, &join(at, "color"))?; }
    if let Some(s) = out.strength { check_f32_finite(s, &join(at, "strength"))?; }
    if let Some(c) = out.subsurface_radius { check_rgb_f32_finite(c, &join(at, "subsurfaceRadius"))?; }
    if let Some(s) = out.subsurface_scale { check_f32_finite(s, &join(at, "subsurfaceScale"))?; }
    if out.emission_color.is_some() || out.emission_strength.is_some() {
        check_rgb_mul_f32_finite(out.emission_color.unwrap_or([1.0; 3]), out.emission_strength.unwrap_or(0.0), &join(at, "emissionColor"), "自发光色与强度")?;
    }
    if let (Some(c), Some(s)) = (out.color, out.strength) {
        check_rgb_mul_f32_finite(c, s, &join(at, "color"), "自发光色与强度")?;
    }
    if out.subsurface_radius.is_some() || out.subsurface_scale.is_some() {
        check_rgb_mul_f32_finite(out.subsurface_radius.unwrap_or([1.0, 0.2, 0.1]), out.subsurface_scale.unwrap_or(0.005), &join(at, "subsurfaceRadius"), "次表面半径与缩放")?;
    }
    Ok(out)
}

fn value_name(v: &Value, at: &str) -> R<String> {
    let s = string(v, at)?;
    if !value_name_ok(s) {
        return Err(bad(at, format!("{s:?} 不是值名（小写字母开头的字母和数字）")));
    }
    Ok(s.to_string())
}

fn parse_world_env(v: &Value, at: &str) -> R<WorldEnvSpec> {
    let o = object(v, at)?;
    only(o, at, &["file", "size", "strength"])?;
    let file = rel_path(need(o, at, "file")?, &join(at, "file"), ".f32")?;
    let sz_at = join(at, "size");
    let sz = array(need(o, at, "size")?, &sz_at)?;
    if sz.len() != 2 {
        return Err(bad(&sz_at, format!("必须正好 2 个正整数 [宽, 高]，现在有 {} 个", sz.len())));
    }
    let width = integer(&sz[0], &idx(&sz_at, 0), 1)?;
    let height = integer(&sz[1], &idx(&sz_at, 1), 1)?;
    if width > ENV_MAX_DIM || height > ENV_MAX_DIM {
        return Err(fail(UNSUPPORTED, &sz_at, format!("环境贴图尺寸 {width}×{height} 超过单边上限 {ENV_MAX_DIM}")));
    }
    let bytes = width.checked_mul(height).and_then(|n| n.checked_mul(12)).ok_or_else(|| bad(&sz_at, "环境贴图字节数溢出"))?;
    if bytes > FILE_MAX {
        return Err(bad(&sz_at, format!("环境贴图按尺寸计 {bytes} 字节，超过单个文件上限 {FILE_MAX}")));
    }
    let strength = match o.get("strength") {
        Some(x) => non_negative(x, &join(at, "strength"))?,
        None => 1.0,
    };
    check_f32_finite(strength, &join(at, "strength"))?;
    Ok(WorldEnvSpec { file, width: width as u32, height: height as u32, strength })
}

fn parse_volume(v: &Value, at: &str) -> R<Volume> {
    let o = object(v, at)?;
    only(o, at, &["homogeneous", "kind", "color", "density", "anisotropy", "absorptionColor", "emissionStrength", "emissionColor"])?;
    let homo = boolean(need(o, at, "homogeneous")?, &join(at, "homogeneous"))?;
    if !homo {
        return Err(fail(UNSUPPORTED, &join(at, "homogeneous"), "仅支持均质体积（homogeneous 必须为 true）"));
    }
    let kind_s = string(need(o, at, "kind")?, &join(at, "kind"))?;
    let kind = match kind_s {
        "absorption" => VolumeKind::Absorption,
        "scatter" => VolumeKind::Scatter,
        "principled" => VolumeKind::Principled,
        _ => return Err(fail(UNSUPPORTED, &join(at, "kind"), format!("体积种类 {kind_s:?} 不受支持，仅支持 absorption、scatter、principled"))),
    };
    let color = rgb(need(o, at, "color")?, &join(at, "color"), false)?;
    let density = number(need(o, at, "density")?, &join(at, "density"))?;
    if density < 0.0 {
        return Err(bad(&join(at, "density"), format!("必须在 [0, ∞) 里，现在是 {density}")));
    }
    if kind == VolumeKind::Absorption {
        for k in ["anisotropy", "absorptionColor", "emissionStrength", "emissionColor"] {
            if o.contains_key(k) {
                return Err(fail(UNSUPPORTED, &join(at, k), format!("absorption 体积不收 {k} 参数")));
            }
        }
    } else if kind == VolumeKind::Scatter {
        for k in ["absorptionColor", "emissionStrength", "emissionColor"] {
            if o.contains_key(k) {
                return Err(fail(UNSUPPORTED, &join(at, k), format!("scatter 体积不收 {k} 参数")));
            }
        }
    }
    let anisotropy = match o.get("anisotropy") {
        Some(x) => {
            let g = number(x, &join(at, "anisotropy"))?;
            if !(-1.0..=1.0).contains(&g) {
                return Err(bad(&join(at, "anisotropy"), format!("必须在 [-1, 1] 里，现在是 {g}")));
            }
            g
        }
        None => 0.0,
    };
    let absorption_color = match o.get("absorptionColor") {
        Some(x) => rgb(x, &join(at, "absorptionColor"), false)?,
        None => [0.0; 3],
    };
    let emission_strength = match o.get("emissionStrength") {
        Some(x) => {
            let s = number(x, &join(at, "emissionStrength"))?;
            if s < 0.0 {
                return Err(bad(&join(at, "emissionStrength"), format!("必须在 [0, ∞) 里，现在是 {s}")));
            }
            s
        }
        None => 0.0,
    };
    let emission_color = match o.get("emissionColor") {
        Some(x) => rgb(x, &join(at, "emissionColor"), false)?,
        None => [1.0; 3],
    };
    check_rgb_f32_finite(color, &join(at, "color"))?;
    check_f32_finite(density, &join(at, "density"))?;
    check_rgb_mul_f32_finite(color, density, &join(at, "color"), "体积颜色与密度")?;
    check_rgb_f32_finite(absorption_color, &join(at, "absorptionColor"))?;
    check_f32_finite(emission_strength, &join(at, "emissionStrength"))?;
    check_rgb_f32_finite(emission_color, &join(at, "emissionColor"))?;
    check_rgb_mul_f32_finite(emission_color, emission_strength, &join(at, "emissionColor"), "体积自发光色与强度")?;
    Ok(Volume { kind, color, density, anisotropy, absorption_color, emission_strength, emission_color })
}

fn material(v: &Value, at: &str) -> R<Material> {
    let o = object(v, at)?;
    only(o, at, &["name", "closure", "params", "pattern", "graph", "volume"])?;
    let name = nonempty(need(o, at, "name")?, &join(at, "name"))?.to_string();
    let closure_str = string(need(o, at, "closure")?, &join(at, "closure"))?;
    if !["surface", "toon", "emission", "transparent", "graph", "glass", "refraction", "subsurface_scattering", "translucent", "volume_only"].contains(&closure_str) {
        return Err(bad(&join(at, "closure"), format!("{closure_str:?} 不是 surface、toon、emission、transparent、graph、glass、refraction、subsurface_scattering、translucent、volume_only")));
    }
    let p = params(need(o, at, "params")?, &join(at, "params"), false)?;
    let pat_at = join(at, "params");
    let given = object(need(o, at, "params")?, &pat_at)?;
    let volume = o.get("volume").map(|vv| parse_volume(vv, &join(at, "volume"))).transpose()?;
    match closure_str {
        "volume_only" => {
            if volume.is_none() {
                return Err(bad(&join(at, "volume"), "volume_only 闭包必须提供 volume"));
            }
            if p != Params::default() {
                return Err(bad(&pat_at, "volume_only 闭包的 params 必须为空对象 {}"));
            }
        }
        "graph" => {
            if p != Params::default() {
                return Err(bad(&pat_at, "graph 闭包的 params 必须为空对象 {}"));
            }
        }
        "emission" => {
            for (k, has) in [("color", p.color.is_some()), ("strength", p.strength.is_some())] {
                if !has {
                    return Err(bad(&join(&pat_at, k), "缺必填字段（emission 闭包 color 与 strength 必填）"));
                }
            }
            for (k, has) in [
                ("baseColor", p.base_color.is_some()), ("metallic", p.metallic.is_some()), ("roughness", p.roughness.is_some()),
                ("emissionColor", p.emission_color.is_some()), ("emissionStrength", p.emission_strength.is_some()),
                ("specularIorLevel", p.specular_ior_level.is_some()), ("anisotropic", p.anisotropic.is_some()),
                ("anisotropicRotation", p.anisotropic_rotation.is_some()), ("ior", p.ior.is_some()),
                ("transmissionWeight", p.transmission_weight.is_some()), ("thinWall", p.thin_wall.is_some()),
                ("specularTint", p.specular_tint.is_some()), ("distribution", p.distribution.is_some()),
                ("subsurfaceWeight", p.subsurface_weight.is_some()), ("subsurfaceRadius", p.subsurface_radius.is_some()),
                ("subsurfaceScale", p.subsurface_scale.is_some()), ("subsurfaceIor", p.subsurface_ior.is_some()),
                ("subsurfaceAnisotropy", p.subsurface_anisotropy.is_some()), ("subsurfaceMethod", p.subsurface_method.is_some()),
            ] {
                if has {
                    return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 emission 闭包，不收 {k} 参数")));
                }
            }
        }
        "transparent" => {
            if p.color.is_none() {
                return Err(bad(&join(&pat_at, "color"), "缺必填字段（transparent 闭包 color 必填）"));
            }
            for (k, has) in [
                ("baseColor", p.base_color.is_some()), ("metallic", p.metallic.is_some()), ("roughness", p.roughness.is_some()),
                ("emissionColor", p.emission_color.is_some()), ("emissionStrength", p.emission_strength.is_some()),
                ("specularIorLevel", p.specular_ior_level.is_some()), ("anisotropic", p.anisotropic.is_some()),
                ("anisotropicRotation", p.anisotropic_rotation.is_some()), ("ior", p.ior.is_some()),
                ("transmissionWeight", p.transmission_weight.is_some()), ("thinWall", p.thin_wall.is_some()),
                ("specularTint", p.specular_tint.is_some()), ("strength", p.strength.is_some()), ("distribution", p.distribution.is_some()),
                ("subsurfaceWeight", p.subsurface_weight.is_some()), ("subsurfaceRadius", p.subsurface_radius.is_some()),
                ("subsurfaceScale", p.subsurface_scale.is_some()), ("subsurfaceIor", p.subsurface_ior.is_some()),
                ("subsurfaceAnisotropy", p.subsurface_anisotropy.is_some()), ("subsurfaceMethod", p.subsurface_method.is_some()),
            ] {
                if has {
                    return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 transparent 闭包，不收 {k} 参数")));
                }
            }
        }
        "surface" => {
            for (k, has) in [("baseColor", p.base_color.is_some()), ("metallic", p.metallic.is_some()), ("roughness", p.roughness.is_some())] {
                if !has {
                    return Err(bad(&join(&pat_at, k), "缺必填字段（surface 闭包三个参数都必填）"));
                }
            }
            for (k, has) in [("color", p.color.is_some()), ("strength", p.strength.is_some()), ("distribution", p.distribution.is_some())] {
                if has {
                    return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 surface 闭包，不收 {k} 参数")));
                }
            }
        }
        "glass" | "refraction" => {
            for (k, has) in [("color", p.color.is_some()), ("roughness", p.roughness.is_some()), ("ior", p.ior.is_some())] {
                if !has {
                    return Err(bad(&join(&pat_at, k), format!("缺必填字段（{closure_str} 闭包 color、roughness、ior 必填）")));
                }
            }
            if closure_str == "refraction" && p.distribution.as_deref().is_some_and(|d| d != "ggx") {
                return Err(fail(UNSUPPORTED, &join(&pat_at, "distribution"), format!("材质 {name} 的 refraction 闭包仅支持 ggx 分布")));
            }
            for (k, has) in [
                ("baseColor", p.base_color.is_some()), ("metallic", p.metallic.is_some()),
                ("emissionColor", p.emission_color.is_some()), ("emissionStrength", p.emission_strength.is_some()),
                ("specularIorLevel", p.specular_ior_level.is_some()), ("anisotropic", p.anisotropic.is_some()),
                ("anisotropicRotation", p.anisotropic_rotation.is_some()), ("transmissionWeight", p.transmission_weight.is_some()),
                ("thinWall", p.thin_wall.is_some()), ("specularTint", p.specular_tint.is_some()), ("strength", p.strength.is_some()),
                ("subsurfaceWeight", p.subsurface_weight.is_some()), ("subsurfaceRadius", p.subsurface_radius.is_some()),
                ("subsurfaceScale", p.subsurface_scale.is_some()), ("subsurfaceIor", p.subsurface_ior.is_some()),
                ("subsurfaceAnisotropy", p.subsurface_anisotropy.is_some()), ("subsurfaceMethod", p.subsurface_method.is_some()),
            ] {
                if has {
                    return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 {closure_str} 闭包，不收 {k} 参数")));
                }
            }
        }
        "subsurface_scattering" => {
            if p.color.is_none() {
                return Err(bad(&join(&pat_at, "color"), "缺必填字段（subsurface_scattering 闭包 color 必填）"));
            }
            for (k, has) in [
                ("baseColor", p.base_color.is_some()), ("metallic", p.metallic.is_some()),
                ("emissionColor", p.emission_color.is_some()), ("emissionStrength", p.emission_strength.is_some()),
                ("specularIorLevel", p.specular_ior_level.is_some()), ("anisotropic", p.anisotropic.is_some()),
                ("anisotropicRotation", p.anisotropic_rotation.is_some()), ("ior", p.ior.is_some()),
                ("transmissionWeight", p.transmission_weight.is_some()), ("thinWall", p.thin_wall.is_some()),
                ("specularTint", p.specular_tint.is_some()), ("strength", p.strength.is_some()), ("distribution", p.distribution.is_some()),
                ("subsurfaceWeight", p.subsurface_weight.is_some()),
            ] {
                if has {
                    return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 subsurface_scattering 闭包，不收 {k} 参数")));
                }
            }
        }
        "translucent" => {
            if p.color.is_none() {
                return Err(bad(&join(&pat_at, "color"), "缺必填字段（translucent 闭包 color 必填）"));
            }
            for (k, has) in [
                ("baseColor", p.base_color.is_some()), ("metallic", p.metallic.is_some()), ("roughness", p.roughness.is_some()),
                ("emissionColor", p.emission_color.is_some()), ("emissionStrength", p.emission_strength.is_some()),
                ("specularIorLevel", p.specular_ior_level.is_some()), ("anisotropic", p.anisotropic.is_some()),
                ("anisotropicRotation", p.anisotropic_rotation.is_some()), ("ior", p.ior.is_some()),
                ("transmissionWeight", p.transmission_weight.is_some()), ("thinWall", p.thin_wall.is_some()),
                ("specularTint", p.specular_tint.is_some()), ("strength", p.strength.is_some()), ("distribution", p.distribution.is_some()),
                ("subsurfaceWeight", p.subsurface_weight.is_some()), ("subsurfaceRadius", p.subsurface_radius.is_some()),
                ("subsurfaceScale", p.subsurface_scale.is_some()), ("subsurfaceIor", p.subsurface_ior.is_some()),
                ("subsurfaceAnisotropy", p.subsurface_anisotropy.is_some()), ("subsurfaceMethod", p.subsurface_method.is_some()),
            ] {
                if has {
                    return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 translucent 闭包，不收 {k} 参数")));
                }
            }
        }
        "toon" => {
            for k in ["baseColor", "shade1Color"] {
                if !given.contains_key(k) {
                    return Err(bad(&join(&pat_at, k), "缺必填字段（toon 闭包 baseColor 与 shade1Color 必填）"));
                }
            }
            if let Some(k) = given.keys().find(|k| !TOON_KEYS.contains(&k.as_str()) && !["baseColor", "emissionColor", "emissionStrength"].contains(&k.as_str())) {
                return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 toon 闭包，不收 {k} 参数")));
            }
        }
        _ => {}
    }
    if closure_str != "toon" {
        if let Some(k) = TOON_KEYS.into_iter().find(|k| given.contains_key(*k)) {
            return Err(fail(UNSUPPORTED, &join(&pat_at, k), format!("材质 {name} 是 {closure_str} 闭包，不收卡通参数 {k}")));
        }
    }
    let mut pattern = vec![];
    if let Some(pv) = o.get("pattern") {
        let pat = join(at, "pattern");
        let a = array(pv, &pat)?;
        if a.is_empty() {
            return Err(bad(&pat, "至少要有 1 项"));
        }
        let mut outs: Vec<String> = vec![];
        for (j, n) in a.iter().enumerate() {
            let nat = idx(&pat, j);
            let node = pattern_node(n, &nat)?;
            // SP13：in、by 必须是前面某个节点的 out
            let (refkey, refname) = match &node {
                Node::Smoothstep { input, .. } => ("in", Some(input)),
                Node::Mix { by, .. } => ("by", Some(by)),
                _ => ("", None),
            };
            if let Some(r) = refname {
                if !outs.contains(r) {
                    return Err(bad(&join(&nat, refkey), format!("{r:?} 前面没有节点的 out 叫这个名字（SP13）")));
                }
            }
            let out = match &node {
                Node::Bevel { .. } => Some("normal".to_string()),
                Node::Ao { out, .. } | Node::Smoothstep { out, .. } => Some(out.clone()),
                Node::Mix { .. } => None,
            };
            if let Some(out) = out {
                if outs.contains(&out) {
                    return Err(bad(&join(&nat, "out"), format!("{out:?} 在这个材质里重复了")));
                }
                outs.push(out);
            }
            pattern.push(node);
        }
    }
    let closure = match closure_str {
        "surface" => Closure::Surface,
        "emission" => Closure::Emission,
        "transparent" => Closure::Transparent,
        "graph" => Closure::Graph,
        "glass" => Closure::Glass,
        "refraction" => Closure::Refraction,
        "subsurface_scattering" => Closure::SubsurfaceScattering,
        "translucent" => Closure::Translucent,
        "volume_only" => Closure::VolumeOnly,
        "toon" => Closure::Toon,
        _ => return Err(fail(UNSUPPORTED, &join(at, "closure"), format!("材质 {name} 的闭包 {closure_str}：契约还没登记它的参数，这个读入器不收"))),
    };
    if closure == Closure::Toon {
        if let Some(k) = ["pattern", "graph", "volume"].into_iter().find(|k| o.contains_key(*k)) {
            return Err(fail(UNSUPPORTED, &join(at, k), format!("材质 {name} 是 toon 闭包，不支持 {k}")));
        }
    }
    if closure != Closure::Surface && !pattern.is_empty() {
        return Err(fail(UNSUPPORTED, &join(at, "pattern"), format!("材质 {name} 是 {closure_str} 闭包，不支持图案节点 pattern（请用 graph）")));
    }
    let graph = match o.get("graph") {
        Some(_) if closure == Closure::VolumeOnly => return Err(fail(UNSUPPORTED, &join(at, "graph"), format!("材质 {name} 是 volume_only 闭包，不支持节点图 graph"))),
        Some(_) if !pattern.is_empty() => return Err(fail(UNSUPPORTED, &join(at, "graph"), format!("材质 {name} 同时带图案节点与节点图，内核只求值其中一样"))),
        Some(g) => Some(crate::nodegraph::Graph::parse(g, &join(at, "graph"))?),
        None if closure == Closure::Graph => return Err(bad(&join(at, "graph"), format!("材质 {name} 是 graph 闭包，必须提供 graph"))),
        None => None,
    };
    if let Some(g) = &graph {
        match closure {
            Closure::Surface => {
                for bad_out in ["color", "strength", "surface"] {
                    if g.outputs.contains_key(bad_out) {
                        return Err(fail(UNSUPPORTED, &join(&join(at, "graph"), &format!("outputs.{bad_out}")), format!("材质 {name} 是 surface 闭包，不支持节点图输出 {bad_out}")));
                    }
                }
            }
            Closure::Emission => {
                for k in g.outputs.keys() {
                    if !matches!(k.as_str(), "color" | "strength") {
                        return Err(fail(UNSUPPORTED, &join(&join(at, "graph"), &format!("outputs.{k}")), format!("材质 {name} 是 emission 闭包，不支持节点图输出 {k}")));
                    }
                }
            }
            Closure::Transparent => {
                for k in g.outputs.keys() {
                    if k != "color" {
                        return Err(fail(UNSUPPORTED, &join(&join(at, "graph"), &format!("outputs.{k}")), format!("材质 {name} 是 transparent 闭包，不支持节点图输出 {k}")));
                    }
                }
            }
            Closure::Graph => {
                if g.outputs.len() != 1 || !g.outputs.contains_key("surface") {
                    return Err(bad(&join(&join(at, "graph"), "outputs"), format!("材质 {name} 是 graph 闭包，outputs 必须且仅能包含 surface")));
                }
            }
            Closure::Glass | Closure::Refraction => {
                for k in g.outputs.keys() {
                    if !matches!(k.as_str(), "color" | "roughness" | "ior" | "normal") {
                        return Err(fail(UNSUPPORTED, &join(&join(at, "graph"), &format!("outputs.{k}")), format!("材质 {name} 是 {closure_str} 闭包，不支持节点图输出 {k}")));
                    }
                }
            }
            Closure::SubsurfaceScattering => {
                for k in g.outputs.keys() {
                    if !matches!(k.as_str(), "color" | "subsurfaceRadius" | "subsurfaceScale" | "subsurfaceIor" | "subsurfaceAnisotropy" | "roughness" | "normal") {
                        return Err(fail(UNSUPPORTED, &join(&join(at, "graph"), &format!("outputs.{k}")), format!("材质 {name} 是 subsurface_scattering 闭包，不支持节点图输出 {k}")));
                    }
                }
            }
            Closure::Translucent => {
                for k in g.outputs.keys() {
                    if !matches!(k.as_str(), "color" | "normal") {
                        return Err(fail(UNSUPPORTED, &join(&join(at, "graph"), &format!("outputs.{k}")), format!("材质 {name} 是 translucent 闭包，不支持节点图输出 {k}")));
                    }
                }
            }
            // （卡通闭包带节点图在上面已经报了不支持）
            Closure::VolumeOnly | Closure::Toon => {}
        }
    }
    let m = Material { name, closure, params: p, pattern, graph, volume };
    // 各向异性要切线（契约 3.5）：Cycles 的原理化 BSDF 在各向异性不为 0 时总有切线（没接线时自动接几何节点的切线），
    // 场景包写不出那个缺省的切线，由导出器补成节点图；没接 tangent 就读不出 Cycles 的样子，报不支持，不退回各向同性
    if anisotropic(&m) && !m.graph.as_ref().is_some_and(|g| g.outputs.contains_key("tangent")) {
        let where_ = if m.graph.as_ref().is_some_and(|g| g.outputs.contains_key("anisotropic")) { join(&join(at, "graph"), "outputs") } else { join(&join(at, "params"), "anisotropic") };
        return Err(fail(UNSUPPORTED, &where_, format!("材质 {} 各向异性，节点图却没接 tangent：内核不猜切线", m.name)));
    }
    validate_material_graph(&m, &join(at, "graph"))?;
    Ok(m)
}

/// 校验并预编译单个材质的节点图，确保 `parse_manifest` / `pack::load` / `pack-info` 与 `pack::build` 使用同一套静态校验（含 6 槽上限与代码字节预算）。
fn validate_material_graph(m: &Material, at: &str) -> R<()> {
    let Some(g) = &m.graph else { return Ok(()) };
    match m.closure {
        Closure::Graph => {
            crate::nodegraph::compile_closure_graph(g, &m.name, at)?;
        }
        Closure::Emission => {
            let ctx = crate::nodegraph::ValueGraphContext {
                is_emission: true,
                static_emission_color: m.params.color.unwrap_or([1.0; 3]),
                static_emission_strength: m.params.strength.unwrap_or(1.0),
                ..Default::default()
            };
            crate::nodegraph::compile_value_graph(g, &m.name, at, ctx)?;
        }
        Closure::Transparent => {
            crate::nodegraph::compile_value_graph(g, &m.name, at, crate::nodegraph::ValueGraphContext::default())?;
            crate::nodegraph::compile_transparent_shadow_graph(g, &m.name, at)?;
        }
        _ => {
            let ctx = crate::nodegraph::ValueGraphContext {
                is_emission: false,
                static_radius: m.params.subsurface_radius.unwrap_or([1.0, 0.2, 0.1]),
                static_scale: m.params.subsurface_scale.unwrap_or(0.005),
                static_emission_color: m.params.emission_color.unwrap_or([1.0; 3]),
                static_emission_strength: m.params.emission_strength.unwrap_or(0.0),
            };
            crate::nodegraph::compile_value_graph(g, &m.name, at, ctx)?;
        }
    }
    Ok(())
}

fn pattern_node(v: &Value, at: &str) -> R<Node> {
    let o = object(v, at)?;
    let node = nonempty(need(o, at, "node")?, &join(at, "node"))?;
    let f = |k: &str| join(at, k);
    Ok(match node {
        "bevel" => {
            only(o, at, &["node", "radius", "samples", "out"])?;
            let radius = positive(need(o, at, "radius")?, &f("radius"))?;
            let samples = integer(need(o, at, "samples")?, &f("samples"), 1)?;
            if string(need(o, at, "out")?, &f("out"))? != "normal" {
                return Err(bad(&f("out"), "bevel 的 out 只能是 \"normal\""));
            }
            Node::Bevel { radius, samples }
        }
        "ao" => {
            only(o, at, &["node", "distance", "samples", "onlyLocal", "out"])?;
            let distance = positive(need(o, at, "distance")?, &f("distance"))?;
            let samples = integer(need(o, at, "samples")?, &f("samples"), 1)?;
            let only_local = boolean(need(o, at, "onlyLocal")?, &f("onlyLocal"))?;
            let out = non_normal(need(o, at, "out")?, &f("out"))?;
            Node::Ao { distance, samples, only_local, out }
        }
        "smoothstep" => {
            only(o, at, &["node", "in", "edges", "out"])?;
            let input = value_name(need(o, at, "in")?, &f("in"))?;
            let edges = numbers::<2>(need(o, at, "edges")?, &f("edges"))?;
            let out = non_normal(need(o, at, "out")?, &f("out"))?;
            if edges[0] >= edges[1] {
                return Err(bad(&f("edges"), format!("必须 e0 < e1，现在是 {edges:?}")));
            }
            Node::Smoothstep { input, edges, out }
        }
        "mix" => {
            only(o, at, &["node", "by", "set"])?;
            let by = value_name(need(o, at, "by")?, &f("by"))?;
            let set = params(need(o, at, "set")?, &f("set"), true)?;
            Node::Mix { by, set }
        }
        other => return Err(fail(UNKNOWN_NODE, &f("node"), format!("图案节点 {other:?} 不在节点登记表里（bevel、ao、smoothstep、mix）"))),
    })
}

fn non_normal(v: &Value, at: &str) -> R<String> {
    let s = value_name(v, at)?;
    if s == "normal" {
        return Err(bad(at, "\"normal\" 只能当 bevel 的 out"));
    }
    Ok(s)
}

fn light(v: &Value, at: &str, names: &[String]) -> R<Light> {
    let o = object(v, at)?;
    only(o, at, &["name", "type", "size", "watts", "dir", "irradiance", "angle", "color", "visibleToCamera", "link", "group", "toonRole"])?;
    let name = nonempty(need(o, at, "name")?, &join(at, "name"))?.to_string();
    let ty = string(need(o, at, "type")?, &join(at, "type"))?;
    let color = rgb(need(o, at, "color")?, &join(at, "color"), false)?;
    let visible = boolean(need(o, at, "visibleToCamera")?, &join(at, "visibleToCamera"))?;
    let forbid = |k: &str| if o.contains_key(k) { Err(bad(&join(at, k), format!("{ty} 灯不得有 {k}"))) } else { Ok(()) };
    let kind = match ty {
        "area-rect" => {
            let s = numbers::<2>(need(o, at, "size")?, &join(at, "size"))?;
            if s[0] <= 0.0 || s[1] <= 0.0 {
                return Err(bad(&join(at, "size"), format!("宽和高都必须大于 0，现在是 {s:?}")));
            }
            let watts = non_negative(need(o, at, "watts")?, &join(at, "watts"))?;
            forbid("dir")?;
            forbid("irradiance")?;
            forbid("angle")?;
            LightKind::Rect { size: s, watts }
        }
        "point" => {
            let watts = non_negative(need(o, at, "watts")?, &join(at, "watts"))?;
            forbid("size")?;
            forbid("dir")?;
            forbid("irradiance")?;
            forbid("angle")?;
            LightKind::Point { watts }
        }
        "sun" => {
            let dir = numbers::<3>(need(o, at, "dir")?, &join(at, "dir"))?;
            let irradiance = non_negative(need(o, at, "irradiance")?, &join(at, "irradiance"))?;
            forbid("size")?;
            forbid("watts")?;
            let len = (dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]).sqrt();
            if (len - 1.0).abs() > 1e-6 {
                return Err(bad(&join(at, "dir"), format!("必须是单位向量，长度现在是 {len}")));
            }
            let angle = match o.get("angle") {
                None => None,
                Some(a) => {
                    let a = non_negative(a, &join(at, "angle"))?;
                    if a > std::f64::consts::PI {
                        return Err(bad(&join(at, "angle"), format!("张角不得超过 π 弧度，现在是 {a}")));
                    }
                    Some(a)
                }
            };
            LightKind::Sun { dir, irradiance, angle }
        }
        other => return Err(bad(&join(at, "type"), format!("{other:?} 不是 area-rect、point、sun"))),
    };
    let link = match o.get("link") {
        None => None,
        Some(l) => {
            let la = join(at, "link");
            let a = array(l, &la)?;
            if a.is_empty() {
                return Err(bad(&la, "至少要有 1 项"));
            }
            let mut out = vec![];
            for (k, x) in a.iter().enumerate() {
                let s = nonempty(x, &idx(&la, k))?;
                if !link_ok(s) {
                    return Err(bad(&idx(&la, k), format!("{s:?} 不是合法的实体名或带通配的实体名（SP19）")));
                }
                if !names.iter().any(|n| link_matches(s, n)) {
                    return Err(bad(&idx(&la, k), format!("{s:?} 一个实体名都配不到（SP12）")));
                }
                out.push(s.to_string());
            }
            Some(out)
        }
    };
    let group = match o.get("group") {
        Some(g) => {
            let g = string(g, &join(at, "group"))?;
            if !group_ok(g) {
                return Err(bad(&join(at, "group"), format!("{g:?} 不合分灯组名的写法")));
            }
            g.to_string()
        }
        None => {
            if !group_ok(&name) {
                return Err(bad(&join(at, "name"), format!("没写 group 时组名就是灯名，{name:?} 不合分灯组名的写法")));
            }
            name.clone()
        }
    };
    let toon_role = match o.get("toonRole") {
        None => ToonRole::Auto,
        Some(r) => match string(r, &join(at, "toonRole"))? {
            "key" => ToonRole::Key,
            "none" => ToonRole::Ignore,
            other => return Err(bad(&join(at, "toonRole"), format!("{other:?} 不是 key 或 none"))),
        },
    };
    Ok(Light { name, kind, color, visible, link, group, toon_role })
}

// ------------------------------------------------------------------------------------------ 文件

/// pack.json 的上限。
const MANIFEST_MAX: u64 = 64 << 20;

/// 包里的文件：路径要落在包目录里（按真实路径比，符号链接指出去的不收），字节数等于 `want`（给了的话）。
fn read_file(dir: &Path, rel: &str, at: &str, want: Option<u64>) -> R<Vec<u8>> {
    let root = dir.canonicalize().map_err(|e| bad("", format!("包目录打不开：{e}")))?;
    let p = root.join(rel).canonicalize().map_err(|e| bad(at, format!("{rel} 打不开：{e}")))?;
    if !p.starts_with(&root) || !p.is_file() {
        return Err(bad(at, format!("{rel} 不是包目录里的文件")));
    }
    let len = std::fs::metadata(&p).map_err(|e| bad(at, format!("{rel}：{e}")))?.len();
    if let Some(w) = want {
        if len != w {
            return Err(bad(at, format!("{rel} 是 {len} 字节，照 shape 必须是 {w} 字节（SP8）")));
        }
    }
    if len > FILE_MAX {
        return Err(bad(at, format!("{rel} 是 {len} 字节，超过单个文件的上限 {FILE_MAX}")));
    }
    std::fs::read(&p).map_err(|e| bad(at, format!("{rel} 读不出来：{e}")))
}

/// 单个文件（几何、任一张每帧状态表）与三张每帧状态表合计的字节上限。读入器把文件整个读进内存（表还要再解成 f32），
/// 不设上限的话，一个只声明了大 shape 的清单、或磁盘上几乎不占地方的稀疏文件，就能让进程占掉几 GB 内存。上限在读之前查。
/// 取值对现实场景宽裕：1 GiB 的实例表够一万个实例跑一千六百多帧（每帧每行 64 字节），1 GiB 的 GLB 是千万量级的三角形。
const FILE_MAX: u64 = 1 << 30;
const TABLES_MAX: u64 = 2 << 30;

fn bytes_of(shape: &[usize], at: &str) -> R<u64> {
    shape.iter().try_fold(4u64, |a, &x| a.checked_mul(x as u64)).ok_or_else(|| bad(at, "shape 各项之积太大"))
}

/// 三张每帧状态表照 shape 的字节数（实例、相机、灯）；单张超过 `file_max` 或累计超过 `total_max` 时报在那张表的 shape 上。
fn table_bytes(p: &Pack, file_max: u64, total_max: u64) -> R<[u64; 3]> {
    let mut out = [0; 3];
    let mut total = 0;
    for (k, (t, at)) in [(&p.frames_instances, "frames.instances.shape"), (&p.frames_camera, "frames.camera.shape"), (&p.frames_lights, "frames.lights.shape")].into_iter().enumerate() {
        let b = bytes_of(&t.shape, at)?;
        if b > file_max {
            return Err(bad(at, format!("照 shape 是 {b} 字节，超过单个文件的上限 {file_max}")));
        }
        total += b;
        if total > total_max {
            return Err(bad(at, format!("三张每帧状态表照 shape 合计到这张已是 {total} 字节，超过上限 {total_max}")));
        }
        out[k] = b;
    }
    Ok(out)
}

/// 读一个场景包目录：清单、几何、实例表、三张每帧状态表，全部校验。
/// 照契约通则「重复的键」（kernel/contracts/CONVENTIONS.md）：同一个对象里两个同名的键（转义解码以后比），整份不合法。
/// serde_json 读进 Value 时取最后一个，这里逐层读、遇到重复就报错；别的读法（数、字符串、空值）与 serde_json 的 Value 相同。
fn json_without_duplicate_keys(text: &[u8]) -> std::result::Result<Value, String> {
    use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};
    struct Strict;
    impl<'de> DeserializeSeed<'de> for Strict {
        type Value = Value;
        fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> std::result::Result<Value, D::Error> {
            d.deserialize_any(Strict)
        }
    }
    impl<'de> Visitor<'de> for Strict {
        type Value = Value;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("JSON 值")
        }
        fn visit_bool<E>(self, b: bool) -> std::result::Result<Value, E> {
            Ok(Value::Bool(b))
        }
        fn visit_i64<E>(self, n: i64) -> std::result::Result<Value, E> {
            Ok(Value::Number(n.into()))
        }
        fn visit_u64<E>(self, n: u64) -> std::result::Result<Value, E> {
            Ok(Value::Number(n.into()))
        }
        fn visit_f64<E>(self, n: f64) -> std::result::Result<Value, E> {
            Ok(serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number))
        }
        fn visit_str<E>(self, s: &str) -> std::result::Result<Value, E> {
            Ok(Value::String(s.to_owned()))
        }
        fn visit_string<E>(self, s: String) -> std::result::Result<Value, E> {
            Ok(Value::String(s))
        }
        fn visit_unit<E>(self) -> std::result::Result<Value, E> {
            Ok(Value::Null)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> std::result::Result<Value, A::Error> {
            let mut out = Vec::new();
            while let Some(x) = a.next_element_seed(Strict)? {
                out.push(x);
            }
            Ok(Value::Array(out))
        }
        fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> std::result::Result<Value, A::Error> {
            let mut out = Map::new();
            while let Some(k) = a.next_key::<String>()? {
                let v = a.next_value_seed(Strict)?;
                if out.contains_key(&k) {
                    return Err(serde::de::Error::custom(format!("同一个对象里有两个键 {k:?}")));
                }
                out.insert(k, v);
            }
            Ok(Value::Object(out))
        }
    }
    let mut de = serde_json::Deserializer::from_slice(text);
    let v = Strict.deserialize(&mut de).map_err(|e| e.to_string())?;
    de.end().map_err(|e| e.to_string())?;
    Ok(v)
}

pub fn load(dir: &Path) -> R<Pack> {
    let root = dir.canonicalize().map_err(|e| bad("", format!("包目录 {} 打不开：{e}", dir.display())))?;
    let mp = root.join("pack.json");
    let len = std::fs::metadata(&mp).map_err(|e| bad("pack.json", format!("包目录里没有 pack.json：{e}")))?.len();
    if len > MANIFEST_MAX {
        return Err(bad("pack.json", format!("{len} 字节，超过上限 {MANIFEST_MAX}")));
    }
    let text = std::fs::read(&mp).map_err(|e| bad("pack.json", format!("读不出来：{e}")))?;
    let v = json_without_duplicate_keys(&text).map_err(|e| bad("pack.json", format!("不是合法的 JSON：{e}")))?;
    let mut p = parse_manifest(&v)?;
    p.dir = root.clone();
    let m = &v;

    // 实例表
    let n = p.names.len();
    let ifile = m["instances"]["file"].as_str().unwrap_or_default().to_string();
    let raw = read_file(&root, &ifile, "instances.file", Some(n as u64 * 16))?;
    p.rows = raw.chunks_exact(16).map(|c| [0, 1, 2, 3].map(|k| u32::from_le_bytes([c[k * 4], c[k * 4 + 1], c[k * 4 + 2], c[k * 4 + 3]]))).collect();
    let mut name_of: HashMap<u32, &str> = HashMap::new();
    let mut id_of: HashMap<&str, u32> = HashMap::new();
    for (i, r) in p.rows.iter().enumerate() {
        let at = format!("{ifile} 第 {i} 行");
        if r[0] as usize >= p.meshes.len() {
            return Err(bad("instances.file", format!("{at}：网格下标 {} 不小于网格数 {}（SP9）", r[0], p.meshes.len())));
        }
        if r[1] as usize >= p.materials.len() {
            return Err(bad("instances.file", format!("{at}：材质下标 {} 不小于材质数 {}（SP9）", r[1], p.materials.len())));
        }
        if r[2] < 1 {
            return Err(bad("instances.file", format!("{at}：实体编号是 0，必须不小于 1（SP9）")));
        }
        if r[3] > 1 {
            return Err(bad("instances.file", format!("{at}：第四列是 {}，必须是 0 或 1（SP9）", r[3])));
        }
        if r[2] >= 1 << 24 {
            return Err(fail(UNSUPPORTED, "instances.file", format!("{at}：实体编号 {} 不小于 2^24，内核的物体扩展表按浮点存，装不下", r[2])));
        }
        let nm = p.names[i].as_str();
        if *name_of.entry(r[2]).or_insert(nm) != nm || *id_of.entry(nm).or_insert(r[2]) != r[2] {
            return Err(bad("instances.file", format!("{at}：实体编号 {} 与实体名 {nm} 不是一一对应（SP10）", r[2])));
        }
    }

    // 每帧状态表
    let sizes = table_bytes(&p, FILE_MAX, TABLES_MAX)?;
    for (key, at, want) in [("instances", "frames.instances", sizes[0]), ("camera", "frames.camera", sizes[1]), ("lights", "frames.lights", sizes[2])] {
        let t = match key {
            "instances" => &mut p.frames_instances,
            "camera" => &mut p.frames_camera,
            _ => &mut p.frames_lights,
        };
        read_table(&root, t, at, want)?;
    }
    // 快门里的子帧状态表（可选）：与三张每帧状态表一起计入上限
    let mut total: u64 = sizes.iter().sum();
    if let Some(s) = p.shutter.as_mut() {
        for (t, at) in [(&mut s.instances, "frames.shutter.instances"), (&mut s.camera, "frames.shutter.camera")] {
            let want = bytes_of(&t.shape, &join(at, "shape"))?;
            total += want;
            if want > FILE_MAX || total > TABLES_MAX {
                return Err(bad(&join(at, "shape"), format!("照 shape 是 {want} 字节，单张上限 {FILE_MAX}、各表合计上限 {TABLES_MAX}")));
            }
            read_table(&root, t, at, want)?;
        }
    }
    check_tables(&p)?;

    // 几何
    let gfile = m["geometry"]["file"].as_str().unwrap_or_default().to_string();
    let glb = read_file(&root, &gfile, "geometry.file", None)?;
    let (geometry, zero) = read_glb(&glb, &p.meshes)?;
    p.geometry = geometry;
    p.zero_normals = zero;

    // 变形表（可选）：第二维对几何文件里这个网格的顶点数；单张与三张每帧状态表一起计入上限
    for i in 0..p.deform.len() {
        let verts = p.geometry[i].positions.len() / 3;
        let Some(t) = p.deform[i].as_mut() else { continue };
        let at = join(&idx("geometry.meshes", i), "deform");
        if t.shape[1] != verts {
            return Err(bad(&join(&at, "shape"), format!("第二维是 {}，几何文件里网格 {} 有 {verts} 个顶点（SP8）", t.shape[1], p.meshes[i].name)));
        }
        let want = bytes_of(&t.shape, &join(&at, "shape"))?;
        total += want;
        if want > FILE_MAX || total > TABLES_MAX {
            return Err(bad(&join(&at, "shape"), format!("照 shape 是 {want} 字节，单张上限 {FILE_MAX}、各表合计上限 {TABLES_MAX}")));
        }
        read_table(&root, t, &at, want)?;
        // 每角法线长度是 1（契约 3.8）：32 位浮点归一化过的差不到 1e-4，零向量与没归一化的拒收
        if let Some(j) = t.data.chunks_exact(6).position(|v| (v[3..].iter().map(|&x| f64::from(x).powi(2)).sum::<f64>().sqrt() - 1.0).abs() > 1e-4) {
            return Err(bad(&join(&at, "file"), format!("{} 第 {} 帧第 {} 个顶点的每角法线 {:?} 长度不是 1", t.file, j / verts, j % verts, &t.data[j * 6 + 3..j * 6 + 6])));
        }
    }

    // 等距柱状环境贴图（可选 world.env）
    if let Some(spec) = p.world_env_spec.clone() {
        p.world_env = Some(Arc::new(load_world_env(&root, &spec)?));
    }
    Ok(p)
}

/// 照 shape 的 `want` 字节读一张表进 `t.data`（小端 f32），表里不得有 NaN 与无穷；`at` 是这张表在清单里的路径。
fn read_table(root: &Path, t: &mut Table, at: &str, want: u64) -> R<()> {
    let raw = read_file(root, &t.file, &join(at, "file"), Some(want))?;
    t.data = raw.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
    if let Some(k) = t.data.iter().position(|x| !x.is_finite()) {
        return Err(bad(&join(at, "file"), format!("{} 的第 {k} 个数是 {}，表里不得有 NaN 与无穷", t.file, t.data[k])));
    }
    Ok(())
}

/// 读入并校验 `world.env` 等距柱状线性 RGB f32 文件（行主序 `[height, width, 3]`，无文件头），
/// 逐像素校验有限非负并乘以 `strength`，构建 GPU 纹理所需的 RGBA f32 数组与最亮亮度。
fn load_world_env(root: &Path, spec: &WorldEnvSpec) -> R<WorldEnv> {
    let pixels = (spec.width as u64).checked_mul(spec.height as u64).ok_or_else(|| bad("world.env.size", "环境贴图像素数溢出"))?;
    let want = pixels.checked_mul(12).ok_or_else(|| bad("world.env.size", "环境贴图字节数溢出"))?;
    let raw = read_file(root, &spec.file, "world.env.file", Some(want))?;
    let s = spec.strength as f32;
    let mut texels = Vec::with_capacity(pixels as usize);
    let mut brightest = 0.0f32;
    for (pi, chunk) in raw.chunks_exact(12).enumerate() {
        let mut rgb = [0.0f32; 3];
        for c in 0..3 {
            let b = &chunk[c * 4..c * 4 + 4];
            let v = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            if !v.is_finite() || v < 0.0 {
                return Err(bad("world.env.file", format!("{} 第 {pi} 像素分量 {c} 是 {v}，必须是有限非负 f32", spec.file)));
            }
            let scaled = v * s;
            if !scaled.is_finite() || scaled > ENV_MAX_TEXEL {
                return Err(fail(
                    UNSUPPORTED,
                    "world.env.file",
                    format!(
                        "{} 第 {pi} 像素分量 {c} 乘以强度 {s} 后为 {scaled}，超出 GPU 环境纹理（Rgba16Float）上限 {ENV_MAX_TEXEL}",
                        spec.file
                    ),
                ));
            }
            rgb[c] = half::f16::from_f32(scaled).to_f32();
        }
        let lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
        if lum > brightest {
            brightest = lum;
        }
        texels.push([rgb[0], rgb[1], rgb[2], 1.0]);
    }
    Ok(WorldEnv { spec: spec.clone(), texels, brightest })
}

/// 每帧状态表的值域：矩阵的第 4、8、12 个数是 0、第 16 个是 1，fovY 在 (0, π)，focusDist、fstop 大于 0，watts 不小于 0；
/// 镜像标记与行列式的符号一致（SP3，行列式为 0 的不判）。sun 在灯表里那一行读入方不读，也不判。快门里子帧时刻的实例与相机
/// （`frames.shutter`）照整帧的同一套查。
/// 相机与灯的矩阵只查实际要用的那几列（`used_axes_ok`）：用到的方向压扁成 0 或共线、单位化不出有限值的，契约没禁但这里装不了。
fn check_tables(p: &Pack) -> R<()> {
    let mat_ok = |m: &[f32]| m[3] == 0.0 && m[7] == 0.0 && m[11] == 0.0 && m[15] == 1.0;
    // 一行实例、一行相机：整帧的与快门里子帧时刻的（`frames.shutter`）照同一套查，`when` 说是哪一帧哪一刻
    let instance = |m: &[f32], i: usize, at: &str, when: &str| -> R<()> {
        if !mat_ok(m) {
            return Err(bad(at, format!("{when}第 {i} 行的 mat16 第 4、8、12 个数必须是 0、第 16 个是 1")));
        }
        let (d, flag) = (det3(m), p.rows[i][3]);
        if (d < 0.0 && flag != 1) || (d > 0.0 && flag != 0) {
            return Err(bad("instances.file", format!("{when}实例表第 {i} 行的行列式是 {d}，第四列是 {flag}（SP3）")));
        }
        Ok(())
    };
    let camera = |t: &Table, c: &[f32], at: &str, when: &str| -> R<()> {
        if !mat_ok(t.field(c, "mat16").unwrap_or(&[0.0; 16])) {
            return Err(bad(at, format!("{when}的 mat16 第 4、8、12 个数必须是 0、第 16 个是 1")));
        }
        if !used_axes_ok(t.field(c, "mat16").unwrap_or(&[0.0; 16]), None) {
            return Err(fail(UNSUPPORTED, at, format!("{when}的 mat16 的 -Z 列、Y 列有压扁成 0 的或两列共线，定不出相机的朝向，这个读入器不收")));
        }
        let fov = t.field(c, "fovY").map_or(0.0, |x| x[0]);
        if !(fov > 0.0 && (fov as f64) < std::f64::consts::PI) {
            return Err(bad(at, format!("{when}的 fovY 是 {fov}，必须在 (0, π) 里")));
        }
        for col in ["focusDist", "fstop"] {
            if let Some(x) = t.field(c, col) {
                if x[0] <= 0.0 {
                    return Err(bad(at, format!("{when}的 {col} 是 {}，必须大于 0", x[0])));
                }
            }
        }
        Ok(())
    };
    for k in 0..p.count {
        let when = format!("第 {k} 帧");
        for i in 0..p.rows.len() {
            instance(p.frames_instances.row(k, i), i, "frames.instances.file", &when)?;
        }
        camera(&p.frames_camera, p.frames_camera.row(k, 0), "frames.camera.file", &when)?;
        for (j, s) in p.shutter.iter().flat_map(|s| (0..s.offsets.len()).map(move |j| (j, s))) {
            let when = format!("第 {k} 帧第 {j} 个子帧时刻");
            for i in 0..p.rows.len() {
                instance(s.instances.row(k, j * p.rows.len() + i), i, "frames.shutter.instances.file", &when)?;
            }
            camera(&s.camera, s.camera.row(k, j), "frames.shutter.camera.file", &when)?;
        }
        for (j, l) in p.lights.iter().enumerate() {
            if matches!(l.kind, LightKind::Sun { .. }) {
                continue;
            }
            let t = &p.frames_lights;
            let row = t.row(k, j);
            if !mat_ok(t.field(row, "mat16").unwrap_or(&[0.0; 16])) {
                return Err(bad("frames.lights.file", format!("第 {k} 帧灯 {} 的 mat16 第 4、8、12 个数必须是 0、第 16 个是 1", l.name)));
            }
            if !used_axes_ok(t.field(row, "mat16").unwrap_or(&[0.0; 16]), Some(l)) {
                let cols = if l.visible { "X、Y、Z 列有压扁成 0 的" } else { "-Z 列、X 列有压扁成 0 的或两列共线" };
                return Err(fail(UNSUPPORTED, "frames.lights.file", format!("第 {k} 帧灯 {} 的 mat16 的 {cols}，定不出面光的朝向，这个读入器不收", l.name)));
            }
            if let Some(w) = t.field(row, "watts") {
                if w[0] < 0.0 {
                    return Err(bad("frames.lights.file", format!("第 {k} 帧灯 {} 的 watts 是 {}，不能小于 0", l.name, w[0])));
                }
            }
        }
    }
    Ok(())
}

/// 相机（`light` 为 None）或一盏非平行光的灯，内核从矩阵里实际要用的那几列单位化得出有限值（与内核一样按单精度算）：
/// - 相机：-Z 列（前方）、Y 列（上方）与两者的叉积（右方；scene.rs `camera_data`、motion.rs `Cam::new`）；X 列不用。
/// - 点光：只用平移列（表里的数都已查过是有限的），不查。
/// - 面光（对不对相机可见都一样，都建成解析的矩形纯光）：-Z 列（法线）、X 列（一条边）与两者的叉积（另一条边；scene.rs
///   `gpu_light`、light.wgsl）；Y 列不用。
fn used_axes_ok(m: &[f32], light: Option<&Light>) -> bool {
    let m = Mat4::from_cols_slice(m);
    let axis = |v: Vec3| m.transform_vector3(v).try_normalize();
    let pair = |a: Vec3, b: Vec3| matches!((axis(a), axis(b)), (Some(a), Some(b)) if a.cross(b).try_normalize().is_some());
    match light.map(|l| &l.kind) {
        None => pair(Vec3::NEG_Z, Vec3::Y),
        Some(LightKind::Point { .. } | LightKind::Sun { .. }) => true,
        Some(LightKind::Rect { .. }) => pair(Vec3::NEG_Z, Vec3::X),
    }
}

/// 契约 5.4 的左上 3×3 行列式：表里的 32 位浮点原样拿来按双精度算。
pub fn det3(m: &[f32]) -> f64 {
    let m: Vec<f64> = m.iter().map(|x| *x as f64).collect();
    m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5])
}

/// 一个访问器的数：只认 GLB 自带的二进制块，每一个读取都先查边界。北冥：直接解成原生的类型（`f32` 或 `u32`），不经双精度中转
/// （值不变：单精度与 32 位以内的无符号整数换成双精度再换回来本来就逐位相同）。
fn accessor_values<T: Copy>(a: &gltf::Accessor, blob: &[u8], at: &str, what: &str, comps: usize, float: bool, get: fn(&[u8]) -> T) -> R<Vec<T>> {
    use gltf::accessor::{DataType, Dimensions};
    let dims_ok = matches!((comps, a.dimensions()), (3, Dimensions::Vec3) | (1, Dimensions::Scalar));
    let size = match (a.data_type(), float) {
        (DataType::F32, true) => 4,
        (DataType::U32, false) => 4,
        (DataType::U16, false) => 2,
        (DataType::U8, false) => 1,
        _ => 0,
    };
    if !dims_ok || size == 0 || a.normalized() || a.sparse().is_some() {
        return Err(bad(at, format!("{what} 的访问器类型不对（要 {}，不许归一化与稀疏存储）", if float { "VEC3 的 32 位浮点" } else { "无符号整数的标量" })));
    }
    let view = a.view().ok_or_else(|| bad(at, format!("{what} 的访问器没有缓冲视图")))?;
    if !matches!(view.buffer().source(), gltf::buffer::Source::Bin) {
        return Err(bad(at, format!("{what} 不在 GLB 的二进制块里（只认自带的二进制块）")));
    }
    let elem = size * comps;
    let stride = view.stride().unwrap_or(elem);
    let end = view.offset().checked_add(view.length()).filter(|e| *e <= blob.len()).ok_or_else(|| bad(at, format!("{what} 的缓冲视图越出了二进制块")))?;
    let count = a.count();
    let start = view.offset().checked_add(a.offset()).ok_or_else(|| bad(at, "偏移太大"))?;
    // 每一步都 checked：坏文件的 byteOffset 可以接近 2^64，普通加法会回绕成小数骗过检查
    let last = count.checked_sub(1).and_then(|c| c.checked_mul(stride)).and_then(|x| x.checked_add(elem)).and_then(|x| x.checked_add(start));
    if stride < elem || (count > 0 && last.is_none_or(|last| last > end)) {
        return Err(bad(at, format!("{what} 的访问器越出了它的缓冲视图")));
    }
    let mut out = Vec::with_capacity(count * comps);
    for i in 0..count {
        for c in 0..comps {
            let o = start + i * stride + c * size;
            let b = o.checked_add(size).and_then(|e| blob.get(o..e)).ok_or_else(|| bad(at, format!("{what} 的访问器越出了二进制块")))?;
            out.push(get(b));
        }
    }
    Ok(out)
}

/// 读 GLB：清单里每个网格是文件里一个同名网格、只有一个三角形图元，带 POSITION 与 NORMAL；三角形数与清单相等。
/// 文件里不得有蒙皮、动画、变形目标（SP1）。返回每个网格的几何，与长度为 0 的每角法线的个数（按角数）。
pub fn read_glb(bytes: &[u8], meshes: &[Mesh]) -> R<(Vec<world::Geometry>, usize)> {
    let at = "geometry.file";
    let g = gltf::Gltf::from_slice(bytes).map_err(|e| bad(at, format!("不是合法的 GLB：{e}")))?;
    let blob = g.blob.as_deref().ok_or_else(|| bad(at, "GLB 没有二进制块"))?;
    let doc = &g.document;
    if doc.skins().count() > 0 || doc.animations().count() > 0 {
        return Err(bad(at, format!("几何文件带了 {} 个蒙皮、{} 个动画，必须都是 0（SP1）", doc.skins().count(), doc.animations().count())));
    }
    let mut out = vec![];
    let mut zero = 0;
    for (i, m) in meshes.iter().enumerate() {
        let mat = idx("geometry.meshes", i);
        let found: Vec<gltf::Mesh> = doc.meshes().filter(|x| x.name() == Some(m.name.as_str())).collect();
        if found.len() != 1 {
            return Err(bad(&join(&mat, "name"), format!("几何文件里名叫 {} 的网格有 {} 个，必须正好 1 个", m.name, found.len())));
        }
        let prims: Vec<gltf::Primitive> = found[0].primitives().collect();
        if prims.len() != 1 || prims[0].mode() != gltf::mesh::Mode::Triangles {
            return Err(bad(&mat, format!("网格 {} 必须正好一个三角形图元（现在 {} 个图元）", m.name, prims.len())));
        }
        let pr = &prims[0];
        if pr.morph_targets().count() > 0 {
            return Err(bad(&mat, format!("网格 {} 带变形目标（SP1）", m.name)));
        }
        let pos_a = pr.get(&gltf::Semantic::Positions).ok_or_else(|| bad(&mat, format!("网格 {} 没有 POSITION", m.name)))?;
        let nrm_a = pr.get(&gltf::Semantic::Normals).ok_or_else(|| bad(&mat, format!("网格 {} 没有 NORMAL", m.name)))?;
        let f32s = |b: &[u8]| f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        let pos = accessor_values(&pos_a, blob, &mat, "POSITION", 3, true, f32s)?;
        let nrm = accessor_values(&nrm_a, blob, &mat, "NORMAL", 3, true, f32s)?;
        let n = pos.len() / 3;
        if nrm.len() != pos.len() {
            return Err(bad(&mat, format!("网格 {} 的 NORMAL 有 {} 个、POSITION 有 {n} 个", m.name, nrm.len() / 3)));
        }
        let indices: Vec<u32> = match pr.indices() {
            Some(ia) => {
                let get: fn(&[u8]) -> u32 = match ia.data_type() {
                    gltf::accessor::DataType::U32 => |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
                    gltf::accessor::DataType::U16 => |b| u16::from_le_bytes([b[0], b[1]]) as u32,
                    _ => |b| b[0] as u32,
                };
                accessor_values(&ia, blob, &mat, "下标", 1, false, get)?
            }
            None => (0..n as u32).collect(),
        };
        if indices.len() % 3 != 0 {
            return Err(bad(&mat, format!("网格 {} 的下标个数 {} 不是 3 的倍数", m.name, indices.len())));
        }
        if let Some(k) = indices.iter().find(|&&k| k as usize >= n) {
            return Err(bad(&mat, format!("网格 {} 的下标 {k} 越界（只有 {n} 个顶点）", m.name)));
        }
        if pos.iter().chain(&nrm).any(|x| !x.is_finite()) {
            return Err(bad(&mat, format!("网格 {} 的顶点里有 NaN 或无穷", m.name)));
        }
        let tris = indices.len() / 3;
        if tris != m.tris {
            return Err(bad(&join(&mat, "tris"), format!("清单写 {} 个三角形，几何文件里的网格 {} 是 {tris} 个", m.tris, m.name)));
        }
        zero += indices.iter().filter(|&&k| nrm[k as usize * 3..k as usize * 3 + 3] == [0.0; 3]).count();
        // 北冥：场景包没有贴图坐标，`uvs` 留空（不分配一份全 0）
        out.push(world::Geometry { positions: pos.into(), normals: nrm, uvs: vec![], indices: indices.into(), groups: vec![], colors: vec![] });
    }
    Ok((out, zero))
}

// ------------------------------------------------------------------------------------------ 建 World

/// 一盏灯在第 `k` 帧换成内核的灯描述。功率照 Cycles 的口径换（`size`、`watts` 照契约：瓦，场景线性；Cycles 的灯强度是
/// 功率乘灯色，再乘下面的 eval_fac 就是它渲染时用的量）。行号是 Blender v5.2.3 的 intern/cycles/ 下的：
/// - 矩形面光：辐亮度 L = P / (π·宽·高)。scene/light.cpp:224 面积是宽乘高（`AreaLight::area`），:238 `invarea = 1 / area`
///   （normalize 默认开），kernel/light/area.h:313 `eval_fac = M_1_PI_F * invarea`。内核的矩形纯光收的就是辐亮度
///   （light.wgsl 的 `bm_rect_le` 一段：在里面乘回 π·面积，area_light.wgsl 再乘 1 / (π·面积)），与第 2 级对过解析值的
///   那条换算是同一个式子。
/// - 点光（半径 0）：辐射强度 I = P / (4π)。scene/light.cpp:135 半径 0 时 `PointLight::area` 取 4，:142 `invarea = 1 / area`，
///   :145 `eval_fac = invarea * M_1_PI_F`，即 1 / (4π)；kernel/light/point.h:32 取用它。内核的点光收的是辐射强度（按 1 / d² 衰减）。
/// - 平行光（夹角 0）：辐照度 E 原样。scene/light.cpp:298 夹角 0 时 `SunLight::area` 取 1，:316 `eval_fac = 1 / area`，即 1；
///   kernel/light/sun.h:46 取用它。内核的平行光收的是垂直于光线的面上的辐照度。
/// 包里没有的几样照 Blender 的默认取：normalize 开、面光不聚拢（spread 180°）、点光半径 0；平行光的张角没写时见 `SUN_ANGLE_DEG`。
/// 上面的式子有前提：Blender 一侧同步给 Cycles 的 strength = 灯色 × energy × 2^exposure（开色温时还乘色温色），所以这里
/// 假定灯的曝光为 0、不开色温、normalize 开、面光是矩形（不是圆、椭圆）、灯矩阵不带缩放（Cycles 的面积会乘缩放）。
/// 这些前提由导出器保证（export_pack.py 的 `_light_refuse_unsupported`：离了默认值的灯报错、不导出），读入器不查。
/// 平行光的张角（全角，度）：场景包没写 `lights[].angle` 时取 Blender 新建灯的默认值（DNA_light_types.h 的
/// `sun_angle = DEG2RADF(0.526f)`）；写了就照包里的（弧度）。张角进内核之后的锥内均匀采样、概率密度与多重重要性采样照 Cycles
/// （scene.rs 的 `sun_cy`、area_light.wgsl 的 `sun_light_sample`、light.wgsl 的 `sun_disks`）；张角 0 是没有面积的平行光。
pub const SUN_ANGLE_DEG: f32 = 0.526;

pub fn kernel_light(l: &Light, watts: f64) -> desc::Light {
    let color = l.color.map(|c| c as f32);
    match l.kind {
        LightKind::Rect { size, .. } => desc::Light::Rect {
            color,
            cast_shadow: true,
            intensity: (watts / (std::f64::consts::PI * size[0] * size[1])) as f32,
            width: size[0] as f32,
            height: size[1] as f32,
            range: 0.0,
            barn_door_angle: 90.0,
            volumetric_scattering: 1.0,
            specular_scale: 1.0,
            // 相机看得见的矩形灯也照解析的矩形纯光建（不建发光卡片）：灯光链接、分灯组、材质采样打中它的多重重要性采样都照纯光的
            // 那一路走，与 Cycles 一样灯就是灯、只多一个相机可见的标志（`build` 清掉 SHADER_EXCLUDE_CAMERA）。建成发光卡片时它是
            // 发光三角形，链接与灯组都不认
            visible: false,
        },
        LightKind::Point { .. } => desc::Light::Point { color, cast_shadow: true, intensity: (watts / (4.0 * std::f64::consts::PI)) as f32, radius: 0.0, range: 0.0, volumetric_scattering: 1.0, specular_scale: 1.0 },
        // shortcut: 内核的灯描述按度收张角，弧度换成度再换回去可能差单精度的最后一位；要逐位照 Cycles 时给灯描述加弧度的口
        LightKind::Sun { irradiance, angle, .. } => desc::Light::Directional { color, cast_shadow: true, intensity: irradiance as f32, angular_diameter: angle.map_or(SUN_ANGLE_DEG, |a| (a as f32).to_degrees()), volumetric_scattering: 1.0, specular_scale: 1.0 },
    }
}

/// 灯光链接的接收者集合号只到这个数（灯记录的成员掩码是 32 位；Cycles 到 63）。
pub const MAX_RECEIVER_SET: u32 = 31;
/// 物体的阴影终止几何偏移：Blender 新建物体的默认值（scene/object.cpp:91-92；标准答案机没改这项设置）。
pub const SHADOW_TERMINATOR_GEOMETRY_OFFSET: f32 = 0.1;

/// 灯光链接照 Blender 的建法（source/blender/depsgraph/intern/depsgraph_light_linking.cc 的 `LinkingData::link_object`、
/// `end_build`、`EmitterSetMembership::get_mask`）落成的两样：每一行实例的接收者集合号，与每盏灯的成员掩码。
pub struct LightLinks {
    /// 按实例行：接收者集合号，0 是不在任何灯的链接名单里（Blender 的 `LightSet::DEFAULT_ID`）。
    pub receiver_set: Vec<u32>,
    /// 按灯：第 s 位是 1，集合号为 s 的接收者受它照。没写链接的灯全 1（`LIGHT_LINK_MASK_ALL`）。
    pub membership: Vec<u32>,
}

impl Pack {
    /// 分灯组：组名按它在灯清单里第一次出现的次序，下标就是灯组槽位（输出通道 `lightgroup:<名>` 也按这个次序）。世界写了
    /// `world.group` 时它的组排在灯的各组之后；与某盏灯同名就并进那一组，不另占槽位。
    pub fn lightgroups(&self) -> Vec<String> {
        let mut out: Vec<String> = vec![];
        for g in self.lights.iter().map(|l| &l.group).chain(&self.world_group) {
            if !out.contains(g) {
                out.push(g.clone());
            }
        }
        out
    }
    /// 世界（环境、背景）的灯组槽位加 1，进 `KernelN2Ext::world_lightgroup`；没写 `world.group` 是 0（世界不进任何灯组）。
    pub fn world_lightgroup(&self) -> u32 {
        self.world_group.as_ref().and_then(|g| self.lightgroups().iter().position(|x| x == g)).map_or(0, |i| i as u32 + 1)
    }
    /// 第 `j` 盏灯的灯组槽位。
    pub fn lightgroup_slot(&self, j: usize) -> u32 {
        self.lightgroups().iter().position(|g| *g == self.lights[j].group).unwrap_or(scene::LIGHTGROUP_SLOT_NONE as usize) as u32
    }
    /// 灯光链接。每盏写了链接的灯是一个「链接集合」（它名单里的实体）；一行实例的集合是「把它列进名单的那些灯」（只有包含，
    /// 没有排除），相同的集合合成一个号，从 1 起按实例行的次序编；灯的成员掩码是名单里有它的那些集合号（一个都没有时视为全部，
    /// Blender 的 `get_mask`）。集合号超过 `MAX_RECEIVER_SET` 报 `contract.unsupported-input`。
    pub fn light_links(&self) -> std::result::Result<LightLinks, PackError> {
        let linked: Vec<usize> = (0..self.lights.len()).filter(|&j| self.lights[j].link.is_some()).collect();
        // （一个集合记成把它列进名单的那些灯的序号，不用按位的整数：写了链接的灯可以多于 64 盏）
        let mut sets: Vec<Vec<usize>> = vec![];
        let mut receiver_set = vec![0u32; self.rows.len()];
        for (i, name) in self.names.iter().enumerate().take(self.rows.len()) {
            let include: Vec<usize> = (0..linked.len()).filter(|&k| self.lights[linked[k]].link.as_ref().is_some_and(|ls| ls.iter().any(|pat| link_matches(pat, name)))).collect();
            if include.is_empty() {
                continue;
            }
            let id = match sets.iter().position(|s| *s == include) {
                Some(at) => at + 1,
                None => {
                    sets.push(include);
                    sets.len()
                }
            };
            if id as u32 > MAX_RECEIVER_SET {
                return Err(fail(UNSUPPORTED, "lights", format!("灯光链接要 {id} 个接收者集合，内核的成员掩码只有 32 位（集合号到 {MAX_RECEIVER_SET}）")));
            }
            receiver_set[i] = id as u32;
        }
        let membership = (0..self.lights.len())
            .map(|j| match linked.iter().position(|&x| x == j) {
                None => u32::MAX,
                Some(k) => {
                    let m = sets.iter().enumerate().filter(|(_, s)| s.contains(&k)).fold(0u32, |m, (at, _)| m | 1 << (at + 1));
                    if m == 0 { u32::MAX } else { m }
                }
            })
            .collect();
        Ok(LightLinks { receiver_set, membership })
    }
    /// 第 `k` 帧这盏灯的功率：灯表有 watts 列取表里的，没有取清单里的（契约 5.5）。
    pub fn watts(&self, k: usize, j: usize) -> f64 {
        let t = &self.frames_lights;
        match (t.field(t.row(k, j), "watts"), &self.lights[j].kind) {
            (Some(w), _) => w[0] as f64,
            (None, LightKind::Rect { watts, .. } | LightKind::Point { watts }) => *watts,
            (None, LightKind::Sun { .. }) => 0.0,
        }
    }
    pub fn instance_matrix(&self, k: usize, i: usize) -> Mat4 {
        Mat4::from_cols_slice(self.frames_instances.row(k, i))
    }
    fn camera_matrix(&self, k: usize) -> Mat4 {
        self.key_camera(Key { frame: k, sub: None })
    }
    /// 关键时刻（`Key`）那一行：整帧的表，或快门里子帧的表（`frames.shutter`）。
    fn key_instance(&self, key: Key, i: usize) -> Mat4 {
        match (key.sub, &self.shutter) {
            (Some(j), Some(s)) => Mat4::from_cols_slice(s.instances.row(key.frame, j * self.rows.len() + i)),
            _ => self.instance_matrix(key.frame, i),
        }
    }
    fn key_camera_row(&self, key: Key) -> (&Table, &[f32]) {
        match (key.sub, &self.shutter) {
            (Some(j), Some(s)) => (&s.camera, s.camera.row(key.frame, j)),
            _ => (&self.frames_camera, self.frames_camera.row(key.frame, 0)),
        }
    }
    fn key_camera(&self, key: Key) -> Mat4 {
        let (t, row) = self.key_camera_row(key);
        Mat4::from_cols_slice(t.field(row, "mat16").unwrap_or(&[0.0; 16]))
    }
    fn key_fov(&self, key: Key) -> f32 {
        let (t, row) = self.key_camera_row(key);
        t.field(row, "fovY").map_or(1.0, |x| x[0])
    }
    fn light_matrix(&self, k: usize, j: usize) -> Mat4 {
        let t = &self.frames_lights;
        Mat4::from_cols_slice(t.field(t.row(k, j), "mat16").unwrap_or(&[0.0; 16]))
    }
    /// 第 `k` 帧的相机描述（fovY 弧度换成度；有景深时 sensor_width 按画面宽高比从 sensorHeight 换，见 `sensor_width_mm`）。
    pub fn camera_desc(&self, k: usize, aspect: f64) -> desc::Camera {
        let t = &self.frames_camera;
        let row = t.row(k, 0);
        let fov = t.field(row, "fovY").map_or(1.0, |x| x[0]);
        let dof = match (t.field(row, "focusDist"), t.field(row, "fstop"), self.sensor_height) {
            (Some(fd), Some(fs), Some(sh)) => Some(desc::Dof { focus_distance: fd[0], f_stop: fs[0], sensor_width: sensor_width_mm(sh, aspect) }),
            _ => None,
        };
        desc::Camera { fov: fov.to_degrees(), near: self.near as f32, far: self.far as f32, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof }
    }
}

/// 契约 5.11 的孔径直径是 sensorHeight ÷ (2 tan(fovY / 2)) ÷ fstop（米）；内核（lib.rs 的 `prepare_as`）从毫米的传感器宽度、
/// 按画面宽高比反推传感器高度，算出半径 0.5 · 焦距 ÷ fstop。两边一致要 sensor_width = sensorHeight × 1000 × 宽高比。
pub fn sensor_width_mm(sensor_height_m: f64, aspect: f64) -> f32 {
    (sensor_height_m * 1000.0 * aspect) as f32
}

/// 实例表一行在内核里落到了哪：物体表的下标、这一帧画不画、画出来的三角形数（几何文件里这个网格实际读到的三角形数，不画是 0），和用来查法线的那个三角形。
#[derive(Clone, Debug)]
pub struct Placed {
    pub row: usize,
    pub object: Option<u32>,
    pub drawn: bool,
    pub triangles: usize,
    /// (网格里的三角形下标, 由顶点直接叉乘出的方向 raw, 内核平铺后实际用的几何法线 used)，都是世界坐标。
    pub probe: Option<(usize, [f64; 3], [f64; 3])>,
}

pub struct Built {
    pub scene: scene::Scene,
    pub placed: Vec<Placed>,
}

const ROW_ID: u32 = 1;

fn row_id(i: usize) -> u32 {
    ROW_ID + i as u32
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn tri_normal(p: [[f64; 3]; 3]) -> [f64; 3] {
    let s = |a: [f64; 3], b: [f64; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    cross(s(p[1], p[0]), s(p[2], p[0]))
}

/// 第 `k` 帧建成内核的 `World`。网格、材质、每行实例（一行一个 `Instanced` 物体，矩阵原样进实例表，不经平移-旋转-缩放
/// 分解）、灯、相机、背景。缩放全为 0 的那一行这一帧不建。灯与相机的物体变换由矩阵分解得来，`build` 之后再按原样的
/// 矩阵重算一次（矩形纯光、点光、平行光、相机）。
/// 法线照 Cycles 的存储精度过一遍（`crate::packed_normal`）。关掉只给负对照用
pub const CYCLES_NORMAL_PACKING: bool = true;

/// 第 `k` 帧给内核的几何：法线照 Cycles 过一遍存储精度。每个顶点法线编成 `packed_normal` 的码（blender/mesh.cpp:672、:765）；
/// 只被一行实例用的网格（Cycles 的 `apply_static_transforms`，scene/object.cpp:1172-1238：几何只有一个使用者、没有次表面、
/// 没有真位移、不细分，场景包都满足；开着运动模糊时快门里动的物体不烘（`Pack::in_motion`）；变换是恒等时 Object::apply_transform 直接返回）再照 `Mesh::apply_transform`
/// 把码烘进世界空间（解码、乘逆转置、归一化、再编码）。内核拿到的是 SIMD 版解码出来的法线（Cycles 在处理器上取法线用它）。
/// 内核仍按实例矩阵在渲染时变换法线，所以烘过的世界空间法线 nw 换回模型空间存：n′ = normalize(Lᵀ·nw)（L 是实例矩阵的线性
/// 部分），内核的法线矩阵 (L⁻¹)ᵀ 乘回去就是 nw（只差单精度的舍入，远小于编码的步长）。位置不烘（照旧由实例矩阵变换）：
/// 照 Cycles 把位置也烘进世界空间试过，第 4 级读数只在第四位有效数字上动，没有可见改善
fn kernel_geometry(p: &Pack, k: usize) -> Vec<world::Geometry> {
    let mut users = vec![0usize; p.geometry.len()];
    let mut user = vec![0usize; p.geometry.len()];
    for (i, r) in p.rows.iter().enumerate() {
        if let Some(u) = users.get_mut(r[0] as usize) {
            *u += 1;
            user[r[0] as usize] = i;
        }
    }
    p.geometry
        .iter()
        .enumerate()
        .map(|(gi, g)| {
            // 北冥：顶点与下标共享包里的那一份（`Arc`），只有法线每帧另算一份；变形的网格位置与法线取变形表第 k 帧那一行
            let mut g = world::Geometry { positions: g.positions.clone(), normals: g.normals.clone(), uvs: g.uvs.clone(), indices: g.indices.clone(), groups: g.groups.clone(), colors: g.colors.clone() };
            if let Some(t) = p.deform.get(gi).and_then(Option::as_ref) {
                let rows = &t.data[t.frame_range(k)];
                g.positions = rows.chunks_exact(6).flat_map(|v| [v[0], v[1], v[2]]).collect();
                g.normals = rows.chunks_exact(6).flat_map(|v| [v[3], v[4], v[5]]).collect();
            }
            if !CYCLES_NORMAL_PACKING {
                return g;
            }
            // 没有哪一行用这个网格（实例表可以是 0 行）：没有矩阵可读，照不烘的那一支走
            const UNIT: [f32; 16] = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0];
            let m = if users[gi] == 0 { &UNIT[..] } else { p.frames_instances.row(k, user[gi]) };
            let l = glam::DMat3::from_cols_array(&[m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]].map(|x| x as f64));
            let bake = users[gi] == 1 && !p.in_motion.get(user[gi]).copied().unwrap_or(false) && l.determinant() != 0.0 && m.iter().zip(&UNIT).any(|(a, b)| a != b);
            // 逆转置的行（transform_direction 按行乘），双精度求再存成单精度
            let nt = l.inverse().transpose();
            let ntfm = [0, 1, 2].map(|r| [0, 1, 2].map(|c| nt.col(c)[r] as f32));
            for n in g.normals.chunks_exact_mut(3) {
                // 零向量不过编码，原样留给建场景时退成面法线（scene.rs 的 append_arrays）：八面体编码把它编成约 +Z 的码，
                // 回退就失效了。Cycles 那一侧见不到零法线（Blender 的法线不会是零，导出器也把零法线换成面法线，见
                // ../../blender/export_pack.py 的 mesh_parts），所以退成面法线就是与 Cycles 一致的那个结果
                if n == [0.0; 3] {
                    continue;
                }
                let mut code = crate::packed_normal::encode([n[0], n[1], n[2]]);
                if bake {
                    code = crate::packed_normal::apply_transform(code, ntfm);
                }
                let d = crate::packed_normal::decode_simd(code);
                let out = if bake {
                    let v = (l.transpose() * glam::DVec3::new(d[0] as f64, d[1] as f64, d[2] as f64)).normalize();
                    [v.x as f32, v.y as f32, v.z as f32]
                } else {
                    d
                };
                n.copy_from_slice(&out);
            }
            g
        })
        .collect()
}

pub fn world_at(p: &Pack, k: usize, size: (u32, u32)) -> Result<world::World> {
    let mut w = world::World::default();
    // 镜像件的镜像位由 `build` 写进物体扩展表，镜像件与原件共用网格（STRUCTURES 第 56 条）
    w.mirror_flag_by_caller = true;
    // 关闭发光面灯光采样（emission_sampling = NONE）时，自发光网格保持实例化以保留实例矩阵供物体坐标/切线求值
    w.keep_emissive_instanced = !samples_emission(p);
    for (i, g) in kernel_geometry(p, k).into_iter().enumerate() {
        w.set_geometry(1 + i as u32, g)?;
    }
    w.deforming_geometry = p.deform.iter().enumerate().filter(|(_, t)| t.is_some()).map(|(i, _)| 1 + i as u32).collect();
    for (i, m) in p.materials.iter().enumerate() {
        let (c, metalness, roughness, emissive, emissive_intensity) = match m.closure {
            Closure::Surface => (
                m.params.base_color.unwrap_or([0.8; 3]).map(|x| x as f32),
                m.params.metallic.unwrap_or(0.0) as f32,
                m.params.roughness.unwrap_or(0.5) as f32,
                m.params.emission_color.unwrap_or([1.0; 3]).map(|x| x as f32),
                m.params.emission_strength.unwrap_or(0.0) as f32,
            ),
            Closure::Emission => (
                [0.0; 3],
                0.0,
                1.0,
                m.params.color.unwrap_or([1.0; 3]).map(|x| x as f32),
                m.params.strength.unwrap_or(1.0) as f32,
            ),
            Closure::Transparent => (
                m.params.color.unwrap_or([1.0; 3]).map(|x| x as f32),
                0.0,
                1.0,
                [1.0; 3],
                0.0,
            ),
            Closure::Graph => (
                [0.0; 3],
                0.0,
                1.0,
                [1.0; 3],
                0.0,
            ),
            Closure::Glass | Closure::Refraction => (
                m.params.color.unwrap_or([1.0; 3]).map(|x| x as f32),
                0.0,
                m.params.roughness.unwrap_or(0.0) as f32,
                [1.0; 3],
                0.0,
            ),
            Closure::SubsurfaceScattering => (
                m.params.color.unwrap_or([0.8; 3]).map(|x| x as f32),
                0.0,
                m.params.roughness.unwrap_or(1.0) as f32,
                [1.0; 3],
                0.0,
            ),
            Closure::Translucent => (
                m.params.color.unwrap_or([0.8; 3]).map(|x| x as f32),
                0.0,
                1.0,
                [1.0; 3],
                0.0,
            ),
            Closure::VolumeOnly => (
                [0.0; 3],
                0.0,
                1.0,
                [1.0; 3],
                0.0,
            ),
            // 卡通的代理脸：代理反照率（不写时是底色夹到 0.85 以内）的朗伯漫反射，高光等级 0（见下面的 specular_intensity）
            Closure::Toon => (
                m.params.proxy_albedo.unwrap_or(m.params.base_color.unwrap_or([0.8; 3]).map(|x| x.min(0.85))).map(|x| x as f32),
                0.0,
                1.0,
                m.params.emission_color.unwrap_or([1.0; 3]).map(|x| x as f32),
                m.params.emission_strength.unwrap_or(0.0) as f32,
            ),
        };
        w.set_material(1 + i as u32, desc::Material {
            name: m.name.clone(),
            color: c,
            opacity: 1.0,
            metalness,
            roughness,
            // 场景包材质的自发光（场景包契约 3.5）：辐亮度 = emissionColor × emissionStrength，不写时颜色是 [1, 1, 1]、强度是 0。
            // 强度是 0 时这两格乘出来是 0，与没有这两个参数时逐位相同
            emissive,
            emissive_intensity,
            map: None,
            normal_map: None,
            normal_scale: None,
            roughness_map: None,
            metalness_map: None,
            ao_map: None,
            emissive_map: None,
            specular_intensity: (m.closure == Closure::Toon).then_some(0.0),
            clearcoat: None,
            clearcoat_roughness: None,
            transmission: None,
            transmission_map: None,
            ior: None,
            // Cycles 不剔背面
            double_sided: true,
            alpha_test: None,
            transparent: false,
            shader: None,
            unlit: false,
            vertex_colors: false,
        });
    }
    for (i, r) in p.rows.iter().enumerate() {
        let m = p.frames_instances.row(k, i);
        if [0, 1, 2, 4, 5, 6, 8, 9, 10].iter().all(|&j| m[j] == 0.0) {
            continue;
        }
        let id = row_id(i);
        let kind = world::Kind::Instanced { geometry: 1 + r[0], procedural: false, materials: vec![1 + r[1]], capacity: 1 };
        w.set_object(id, format!("{}#{i}", p.names[i]), None, kind, true, false)?;
        w.set_instances(id, 1, Some(m.to_vec()), None, None)?;
    }
    let light0 = row_id(p.rows.len());
    for (j, l) in p.lights.iter().enumerate() {
        let id = light0 + j as u32;
        w.set_object(id, format!("light:{}", l.name), None, world::Kind::Light(kernel_light(l, p.watts(k, j))), true, false)?;
        // （sun 在灯表里那一行写什么不定、读入方不读：它的方向在 build 里直接从 dir 填）
        if !matches!(l.kind, LightKind::Sun { .. }) {
            let (s, r, t) = p.light_matrix(k, j).to_scale_rotation_translation();
            w.set_transform(id, t, r, s)?;
        }
    }
    let cam = light0 + p.lights.len() as u32;
    let aspect = size.0 as f64 / size.1.max(1) as f64;
    w.set_object(cam, "camera".into(), None, world::Kind::Camera(p.camera_desc(k, aspect)), false, false)?;
    let (s, r, t) = p.camera_matrix(k).to_scale_rotation_translation();
    w.set_transform(cam, t, r, s)?;
    w.set_environment(desc::Environment {
        sky: desc::Sky::Color { color: p.world_color.map(|x| x as f32), intensity: 1.0, sky_light_intensity: 1.0 },
        fog: None,
        // 背景对相机不可见：常量世界沿用既有语义；使用 world.env 时由 background_transparent 处理相机射线，
        // 避免 F_BACKGROUND 截断光滑镜面（pdf == 0）对环境贴图的反射
        background: (!p.world_visible && p.world_env_spec.is_none()).then_some([0.0; 3]),
        wetness: 0.0,
        rain: 0.0,
        cloud_cover: 0.0,
    });
    // 场景包照 Cycles 原理化 BSDF 的默认分布（多重散射 GGX，intern/cycles/scene/shader_nodes.cpp 的 PrincipledBsdfNode 默认
    // distribution = MULTI_GGX）开能量补偿：预设 cinematic 自己是 0（单次散射），粗糙金属比 Cycles 暗得多（粗糙度 1.0 约暗 54%）。
    // 写在场景的设置里，命令行与请求的 --override 在它之后合并，照旧能改回 0
    let overrides = Some(serde_json::json!({ "native": { "energyCompensation": 1 } }));
    w.set_settings(world::Settings { name: p.id.clone(), preset: "cinematic".into(), overrides, width: size.0, height: size.1, time: 0.0, camera: Some(cam) });
    Ok(w)
}

/// 第 `k` 帧建成内核的场景：`world_at` 之后走现有的 `scene::build`，再按原样的矩阵重算相机与灯，填物体扩展表的实体编号
/// 与镜像位，并找出每一行实例在内核里的三角形。
pub fn build(p: &Pack, k: usize, size: (u32, u32), preset: Option<&str>, presets: &Path, overrides: Option<&Value>) -> Result<Built> {
    if k >= p.count {
        return Err(fail(BAD_ARGUMENT, "frame", format!("帧号 {k} 不在 [0, {}) 里", p.count)).into());
    }
    let mut w = world_at(p, k, size)?;
    if let Some(name) = preset {
        w.settings.preset = name.to_string();
    }
    let mut sc = scene::build(&w, Path::new("."), presets, overrides)?;
    sc.sample_emission = samples_emission(p);
    // 图案节点表：每个带图案节点的材质一段，材质记录的 pattern_first、pattern_count 指过去（以节点计）
    for (i, m) in p.materials.iter().enumerate().filter(|(_, m)| !m.pattern.is_empty()) {
        let t = pattern_table(m, &format!("materials[{i}].pattern"))?;
        if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
            let g = &mut sc.materials[slot as usize];
            g.pattern_first = sc.patterns.len() as u32 / PATTERN_NODE_VEC4;
            g.pattern_count = m.pattern.len() as u32;
            sc.patterns.extend(t);
        }
    }
    // 高光等级、各向异性、旋转、透射/次表面与均质体积（场景描述里没有这几项，建好记录之后另写）
    for (i, m) in p.materials.iter().enumerate() {
        if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
            material_record(&mut sc.materials[slot as usize], m);
            if let Some(vol) = &m.volume {
                let vol_idx = sc.cycles_volumes.len() as u32;
                sc.cycles_volumes.push(gpu_cycles_volume(vol));
                sc.materials[slot as usize].volume_index = vol_idx;
                sc.materials[slot as usize].flags |= scene::MATERIAL_FLAG_HAS_VOLUME;
                sc.has_object_volumes = true;
            }
        }
    }
    if let Some(wvol) = &p.world_volume {
        let vol_idx = sc.cycles_volumes.len() as u32;
        sc.cycles_volumes.push(gpu_cycles_volume(wvol));
        sc.world_volume = vol_idx;
    }
    sc.world_lightgroup = p.world_lightgroup();
    // 节点图：值节点图进 sc.graphs，闭包组合图进 sc.closure_graphs，含透明阴影的进 sc.shadow_graphs
    for (i, m) in p.materials.iter().enumerate() {
        let Some(g) = &m.graph else { continue };
        let at = format!("materials[{i}].graph");
        match m.closure {
            Closure::Graph => {
                let cg = crate::nodegraph::compile_closure_graph(g, &m.name, &at)?;
                if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
                    let gm = &mut sc.materials[slot as usize];
                    if cg.has_emission {
                        gm.flags |= scene::MATERIAL_FLAG_HAS_EMISSION;
                    }
                    if cg.has_transparent {
                        gm.flags |= scene::MATERIAL_FLAG_HAS_TRANSPARENT;
                    }
                    if cg.has_cycles_transmission {
                        gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION;
                    }
                    if cg.has_anisotropic {
                        gm.flags |= scene::MATERIAL_FLAG_ANISOTROPIC;
                    }
                    sc.closure_graphs.push((slot, cg.closure_body));
                    if let Some(sh) = cg.shadow_body {
                        sc.shadow_graphs.push((slot, sh));
                    }
                }
            }
            Closure::Emission => {
                let ctx = crate::nodegraph::ValueGraphContext {
                    is_emission: true,
                    static_emission_color: m.params.color.unwrap_or([1.0; 3]),
                    static_emission_strength: m.params.strength.unwrap_or(1.0),
                    ..Default::default()
                };
                let body = crate::nodegraph::compile_value_graph(g, &m.name, &at, ctx)?;
                if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
                    sc.graphs.push((slot, body));
                }
            }
            Closure::Transparent => {
                let body = crate::nodegraph::compile_value_graph(g, &m.name, &at, crate::nodegraph::ValueGraphContext::default())?;
                let sh = crate::nodegraph::compile_transparent_shadow_graph(g, &m.name, &at)?;
                if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
                    sc.graphs.push((slot, body));
                    sc.shadow_graphs.push((slot, sh));
                }
            }
            _ => {
                let ctx = crate::nodegraph::ValueGraphContext {
                    is_emission: false,
                    static_radius: m.params.subsurface_radius.unwrap_or([1.0, 0.2, 0.1]),
                    static_scale: m.params.subsurface_scale.unwrap_or(0.005),
                    static_emission_color: m.params.emission_color.unwrap_or([1.0; 3]),
                    static_emission_strength: m.params.emission_strength.unwrap_or(0.0),
                };
                let body = crate::nodegraph::compile_value_graph(g, &m.name, &at, ctx)?;
                if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
                    sc.graphs.push((slot, body));
                }
            }
        }
    }
    let aspect = size.0 as f64 / size.1.max(1) as f64;
    sc.camera = scene::camera_data(p.camera_matrix(k), &p.camera_desc(k, aspect));
    let links = p.light_links()?;
    let light0 = row_id(p.rows.len());
    let toon_key = toon_key_light(p, k);
    let mut toon_key_slot = scene::TOON_NO_KEY;
    for (slot, id) in sc.retained.light_nodes.clone().iter().enumerate() {
        let Some(j) = id.checked_sub(light0).map(|j| j as usize).filter(|j| *j < p.lights.len()) else { continue };
        if toon_key == Some(j) {
            toon_key_slot = slot as u32;
        }
        let l = &p.lights[j];
        let Some(mut gl) = scene::gpu_light(&kernel_light(l, p.watts(k, j)), p.light_matrix(k, j), 1.0) else { continue };
        if let LightKind::Sun { dir, .. } = l.kind {
            // 内核的平行光沿 dir 射出；契约的 dir 指向光来的方向
            let d = -Vec3::new(dir[0] as f32, dir[1] as f32, dir[2] as f32).normalize();
            gl.pos = [0.0, 0.0, 0.0, 0.0];
            gl.dir = [d.x, d.y, d.z, gl.dir[3]];
        }
        gl.cy[2] = links.membership[j];
        gl.cy[3] = (gl.cy[3] & !scene::LIGHTGROUP_SLOT_MASK) | p.lightgroup_slot(j);
        if l.visible && matches!(l.kind, LightKind::Rect { .. }) {
            gl.cy[3] &= !scene::SHADER_EXCLUDE_CAMERA;
        }
        sc.lights[slot] = gl;
    }
    // 卡通参数表：每个材质记录一项（内核按命中的材质号读），只在包里有卡通材质时建
    if p.materials.iter().any(|m| m.closure == Closure::Toon) {
        sc.toon_materials = vec![scene::GpuToonMaterial::default(); sc.materials.len()];
        for (i, m) in p.materials.iter().enumerate().filter(|(_, m)| m.closure == Closure::Toon) {
            if let Some(&slot) = sc.retained.materials.get(&(1 + i as u32)) {
                sc.toon_materials[slot as usize] = toon_record(&m.params, toon_key_slot);
            }
        }
    }

    let mut placed = vec![];
    let mut ext = vec![scene::GpuObjectExt::default(); sc.objects.len() / sc.object_stride()];
    for (i, r) in p.rows.iter().enumerate() {
        let id = row_id(i);
        let name = format!("{}#{i}", p.names[i]);
        let g = &p.geometry[r[0] as usize];
        // 内核的三角形 t：共享网格的实例（镜像的也是）在模型空间的池里按实例矩阵变；镜像的实例内核按物体扩展表的镜像位把
        // 几何法线取反（shader.wgsl `shader_setup_from_hit`），这里照样换成第 2、3 个顶点对调的次序。发光、玻璃这类在建场景时
        // 平铺（镜像的已换绕序）
        let flips = r[3] == 1;
        let (object, drawn, kernel_tri): (Option<u32>, bool, Box<dyn Fn(usize) -> [Vec3A; 3]>) = match sc.retained.instanced(id) {
            Some(ip) if ip.mesh.is_some() => {
                let inst = &sc.instances[ip.first as usize];
                let first = sc.meshes[ip.mesh.unwrap_or(0) as usize].first as usize;
                let pool = &sc.pool_tris;
                (Some(ip.object), !inst.hidden, Box::new(move |t| { let [a, b, c] = inst.tri(&pool[first + t]); if flips { [a, c, b] } else { [a, b, c] } }))
            }
            _ => match sc.tri_nodes.iter().find(|n| n.0 == name) {
                Some(&(_, start, _)) => {
                    let tris = &sc.tris;
                    (Some(sc.attrs[start as usize].x[1].to_bits()), true, Box::new(move |t| tris[start as usize + t]))
                }
                None => (None, false, Box::new(|_| [Vec3A::ZERO; 3])),
            },
        };
        let mut probe = None;
        if drawn {
            let m = p.frames_instances.row(k, i);
            let md: Vec<f64> = m.iter().map(|x| *x as f64).collect();
            // 带变形表的网格取这一帧变形之后的顶点（契约 5.13），和内核建场景用的同一份
            let deformed = p.deform.get(r[0] as usize).and_then(Option::as_ref).map(|t| &t.data[t.frame_range(k)]);
            let world_p = |v: u32| {
                let v = v as usize;
                let q = match deformed {
                    Some(d) => [d[v * 6] as f64, d[v * 6 + 1] as f64, d[v * 6 + 2] as f64],
                    None => [g.positions[v * 3] as f64, g.positions[v * 3 + 1] as f64, g.positions[v * 3 + 2] as f64],
                };
                [0, 1, 2].map(|c| md[c] * q[0] + md[4 + c] * q[1] + md[8 + c] * q[2] + md[12 + c])
            };
            for (t, ix) in g.indices.chunks_exact(3).enumerate() {
                let raw = tri_normal([world_p(ix[0]), world_p(ix[1]), world_p(ix[2])]);
                if raw.iter().map(|x| x * x).sum::<f64>() > 0.0 {
                    let kt = kernel_tri(t).map(|v| [v.x as f64, v.y as f64, v.z as f64]);
                    probe = Some((t, raw, tri_normal(kt)));
                    break;
                }
            }
        }
        if let Some(o) = object.filter(|o| (*o as usize) < ext.len()) {
            ext[o as usize].entity_id = r[2] as f32;
            ext[o as usize].object_flag = if r[3] == 1 { scene::SD_OBJECT_NEGATIVE_SCALE } else { 0 };
            ext[o as usize].receiver_light_set = links.receiver_set[i];
            // 场景包的网格都带逐角法线，照平滑着色算（标准答案机导入时全部 use_smooth）
            ext[o as usize].shadow_terminator_geometry_offset = SHADOW_TERMINATOR_GEOMETRY_OFFSET;
        }
        placed.push(Placed { row: i, object, drawn, triangles: if drawn { g.indices.len() / 3 } else { 0 }, probe });
        // 物体坐标（节点图的 texture_coordinate）靠放置三角形的实例记录的逆变换。矩阵是单位阵时物体坐标就是世界坐标，怎么画都对；
        // 不是时：建场景时就摊平在世界空间里的（发光材质、关了实例化）拿不到矩阵，报错；共用网格的，硬件求交对，软件求交时
        // 实例同样被摊平（lib.rs `prepare`），记下来由 `check_traversal` 在渲染前报
        let mat = &p.materials[r[1] as usize];
        // 切线节点（tangent）同样：切线从物体空间经实例的逆转置换到世界空间
        if drawn && mat.graph.as_ref().is_some_and(|g| g.nodes.iter().any(|n| n.kind == "texture_coordinate" || n.kind == "tangent")) && p.frames_instances.row(k, i) != &Mat4::IDENTITY.to_cols_array()[..] {
            let what = format!("材质 {} 的节点图用了物体坐标或切线，实例 {}（第 {i} 行）的矩阵不是单位阵", mat.name, p.names[i]);
            if !sc.retained.instanced(id).is_some_and(|ip| ip.mesh.is_some()) {
                return Err(fail(UNSUPPORTED, &format!("materials[{}].graph", r[1]), format!("{what}，而内核建场景时把它摊平在世界空间里（发光材质，或关了实例化），拿不到实例的矩阵")).into());
            }
            sc.object_space.push(what);
        }
    }
    sc.object_ext = ext;
    Ok(Built { scene: sc, placed })
}

/// 若场景包带 `world.env`，把已校验的等距柱状环境贴图与重要性采样 CDF 写入 `Prepared` 与 `Params`，
/// 直接复用内核既有 `env_tex + env_cdf` MIS 通道（零着色器改动、零 FEAT 位）。
pub fn apply_world_env(env: Option<&WorldEnv>, prep: &mut crate::Prepared, params: &mut crate::gpu::Params) {
    let Some(env) = env else { return };
    let map = crate::gpu::EnvMap {
        width: env.spec.width,
        height: env.spec.height,
        texels: env.texels.clone(),
    };
    let cdf = crate::build_env_cdf(&map);
    let baked = crate::SkyBaked {
        env: map,
        color: Vec3::ZERO,
        has_env: true,
        sun: None,
    };
    baked.write(params, prep.env_nee_floor);
    if env.brightest <= 0.0 {
        params.counts2[1] = 0;
    }
    prep.env = baked.env;
    prep.env_cdf = cdf;
}

/// 渲染/上传前校验 `world.env` 尺寸不超过当前显卡设备的 2D 纹理单边上限，避免创建纹理时驱动报错。
pub fn check_world_env_limits(env: Option<&WorldEnv>, max_texture_dimension_2d: u32) -> std::result::Result<(), PackError> {
    let Some(env) = env else { return Ok(()) };
    if env.spec.width > max_texture_dimension_2d || env.spec.height > max_texture_dimension_2d {
        return Err(fail(
            UNSUPPORTED,
            "world.env.size",
            format!(
                "环境贴图尺寸 {}×{} 超出当前显卡 2D 纹理上限 {max_texture_dimension_2d}",
                env.spec.width, env.spec.height
            ),
        ));
    }
    Ok(())
}

/// 渲染前查一次：软件求交（`hwrt` 为假）把实例摊平成世界空间的三角形，节点图的物体坐标拿不到实例的矩阵，会悄悄算成世界坐标，
/// 噪声与凹凸在物体表面上滑动。`build` 记下了这种实例（`Scene::object_space`）时报 `contract.unsupported-input`。
pub fn check_traversal(sc: &scene::Scene, hwrt: bool) -> std::result::Result<(), PackError> {
    match sc.object_space.first() {
        Some(what) if !hwrt => Err(fail(UNSUPPORTED, "materials", format!("{what}；这台机器走软件求交，实例被摊平成世界空间的三角形，物体坐标核心还算不对（共 {} 处）", sc.object_space.len()))),
        _ => Ok(()),
    }
}

/// 北冥：快门在帧里的位置（时间键契约 5.5）：从帧起点打开（缺省）、以帧起点为中心、在帧起点关上。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ShutterPosition {
    Start,
    Center,
    End,
}

impl ShutterPosition {
    pub const NAMES: &'static str = "start、center、end";

    pub fn parse(s: &str) -> Option<ShutterPosition> {
        match s {
            "start" => Some(ShutterPosition::Start),
            "center" => Some(ShutterPosition::Center),
            "end" => Some(ShutterPosition::End),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            ShutterPosition::Start => "start",
            ShutterPosition::Center => "center",
            ShutterPosition::End => "end",
        }
    }

    /// 快门打开的时刻，相对第 F 帧起点（帧）：开着 `w`（快门角 ÷ 360）帧的窗口是 [打开, 打开 + w)。
    pub fn open(self, w: f64) -> f64 {
        match self {
            ShutterPosition::Start => 0.0,
            ShutterPosition::Center => -w / 2.0,
            ShutterPosition::End => -w,
        }
    }
}

fn before_first() -> PackError {
    fail(BAD_ARGUMENT, "frame", "快门窗口伸到第 0 帧之前（以帧起点为中心或在帧起点关上），要读第 −1 帧的状态，包从第 0 帧起")
}

fn after_last(k: usize, count: usize) -> PackError {
    fail(BAD_ARGUMENT, "frame", format!("开着快门渲第 {k} 帧要读第 {} 帧的状态，包只有 {count} 帧", k + 1))
}

/// 北冥：开着快门（窗口 `w` 帧，快门角 ÷ 360）渲第 `k` 帧，窗口两端要的关键时刻包里都有（`moment_rows`）：没有子帧行时，窗口伸到这一帧
/// 之前（以帧起点为中心、在帧起点关上）要第 k − 1 行，伸到之后（从帧起点、以帧为中心）要第 k + 1 行；子帧行盖住了窗口的就不要。
/// 缺了报 `usage.bad-argument`（`at` 是 `frame`）。渲之前查，不等取到那个时刻。
pub fn check_shutter_window(p: &Pack, k: usize, w: f64, position: ShutterPosition) -> std::result::Result<(), PackError> {
    if k >= p.count {
        return Err(fail(BAD_ARGUMENT, "frame", format!("帧号 {k} 不在 [0, {}) 里", p.count)));
    }
    moment_rows(p, k, position.open(w))?;
    moment_rows(p, k, position.open(w) + w)?;
    Ok(())
}

/// 北冥：开着快门渲第 `k` 帧时每行实例在快门窗口里动不动：窗口要插值的关键时刻（`keys`：最后一个不晚于快门打开的，到第一个不早于
/// 关上的）里相邻两个都没被隐藏、又不逐位相同，就是动的（Cycles 的 `Object::use_motion`）。
pub fn rows_in_motion(p: &Pack, k: usize, w: f64, position: ShutterPosition) -> Vec<bool> {
    let keys = keys(p, k);
    let (open, close) = (position.open(w), position.open(w) + w);
    let a = keys.iter().rposition(|x| x.0 <= open).unwrap_or(0);
    let b = keys.iter().position(|x| x.0 >= close).unwrap_or(keys.len() - 1);
    (0..p.rows.len()).map(|i| keys[a..=b].windows(2).any(|ab| {
        let (ma, mb) = (p.key_instance(ab[0].1, i), p.key_instance(ab[1].1, i));
        !hidden(ma) && !hidden(mb) && ma != mb
    })).collect()
}

/// 北冥：快门里的一个关键时刻：第 `frame` 帧整帧那一行（`sub` 是 None），或它第 `sub` 个子帧偏移那一行（`frames.shutter`）。
#[derive(Clone, Copy, Debug, PartialEq)]
struct Key {
    frame: usize,
    sub: Option<usize>,
}

impl std::fmt::Display for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self.sub {
            None => write!(f, "第 {} 帧", self.frame),
            Some(j) => write!(f, "第 {} 帧第 {j} 个子帧时刻", self.frame),
        }
    }
}

/// 第 `k` 帧快门里能取到状态的关键时刻（相对第 k 帧起点的帧数，升序）：第 k − 1、k、k + 1 帧的整帧行，与落在 (−1, 1) 里的子帧行
/// （第 k 帧的全部、第 k − 1 帧偏移为正的、第 k + 1 帧偏移为负的）。相邻帧的子帧行与这一帧的落在同一刻时留这一帧的：Cycles 渲这一帧
/// 只在这一帧的场景里求快门里的状态。没有子帧行的包就是第 k − 1、k、k + 1 三行（包里有的）。
fn keys(p: &Pack, k: usize) -> Vec<(f64, Key)> {
    let offsets = p.shutter.as_ref().map_or(&[][..], |s| &s.offsets[..]);
    let sub = |frame: usize, base: f64, keep: fn(f64) -> bool| offsets.iter().enumerate().filter(move |x| keep(*x.1)).map(move |(j, o)| (base + o, Key { frame, sub: Some(j) }));
    let mut keys = vec![];
    if k > 0 {
        keys.push((-1.0, Key { frame: k - 1, sub: None }));
        keys.extend(sub(k - 1, -1.0, |o| o > 0.0));
    }
    keys.extend(sub(k, 0.0, |_| true));
    keys.push((0.0, Key { frame: k, sub: None }));
    if k + 1 < p.count {
        keys.extend(sub(k + 1, 1.0, |o| o < 0.0));
        keys.push((1.0, Key { frame: k + 1, sub: None }));
    }
    keys.sort_by(|a, b| a.0.total_cmp(&b.0).then((a.1.frame != k).cmp(&(b.1.frame != k))));
    keys.dedup_by_key(|x| x.0);
    keys
}

/// 快门窗口的端点在最早的关键时刻之前、最晚的之后不到这么多帧、那个关键时刻又是子帧行的，当作就落在它上面：Blender 的快门时长是
/// 32 位浮点（0.7 帧存成 0.699999988），导出的子帧偏移照它算，渲染时给的快门角换成帧数是双精度，同一个快门两边差在 1e-8 帧的量级。
/// 整帧行在整数时刻上，两边没有这个舍入，不吸：没有子帧行的包窗口伸出首末行多少都照旧报错。
const KEY_SLACK: f64 = 1e-6;

/// 快门里第 `k` 帧起点之后 `t` 帧（[−1, 1]，负的在这一帧之前）那一刻要插值的两个关键时刻（`keys`）与插值的位置：t < 0 取不晚于它的
/// 最后一个与下一个，t > 0 取不早于它的第一个与上一个；t 是 0 就是第 k 行，不插值（None）。没有子帧行时就是 t < 0 取第 k − 1、k 行
/// （位置 1 + t），t > 0 取第 k、k + 1 行（位置 t），和只按整帧插值时逐位相同。夹不住 t 的（第 0 帧之前、最后一帧之后）报
/// `usage.bad-argument`；在最早、最晚的关键时刻外不到 `KEY_SLACK`、那个关键时刻是子帧行的取它。
fn moment_rows(p: &Pack, k: usize, t: f64) -> std::result::Result<Option<(Key, Key, f64)>, PackError> {
    if t == 0.0 {
        return Ok(None);
    }
    let keys = keys(p, k);
    let (first, last) = (keys[0], keys[keys.len() - 1]);
    let t = if t < first.0 && first.0 - t <= KEY_SLACK && first.1.sub.is_some() {
        first.0
    } else if t > last.0 && t - last.0 <= KEY_SLACK && last.1.sub.is_some() {
        last.0
    } else {
        t
    };
    let lo = if t < 0.0 { keys.iter().rposition(|x| x.0 <= t).ok_or_else(before_first)? } else { keys.iter().position(|x| x.0 >= t).ok_or_else(|| after_last(k, p.count))? - 1 };
    let ((ta, a), (tb, b)) = (keys[lo], keys[lo + 1]);
    Ok(Some((a, b, (t - ta) / (tb - ta))))
}

/// 北冥：快门里某一刻的矩阵：就是某一行的，或照 Cycles 在两行之间 s 处变换分解后插值（`cycles_transform::interpolate`）。
/// 颜色样本的快门用 32 位浮点的插值（和 Cycles 一样，`f32`），motion 层用双精度的同一种（`f64`）。
#[derive(Clone, Copy, Debug)]
pub enum Moment {
    Row(Mat4),
    Between(Mat4, Mat4, f64),
}

impl Moment {
    pub fn f32(self) -> Mat4 {
        match self {
            Moment::Row(m) => m,
            Moment::Between(a, b, s) => crate::cycles_transform::interpolate(a, b, s as f32),
        }
    }

    pub fn f64(self) -> glam::DMat4 {
        match self {
            Moment::Row(m) => m.as_dmat4(),
            Moment::Between(a, b, s) => crate::cycles_transform::double::interpolate(a.as_dmat4(), b.as_dmat4(), s),
        }
    }
}

/// 关键时刻 `fa`、`fb` 的矩阵 `a`、`b` 之间 `s` 处：两行逐位相同的、`s` 落在关键时刻上（0 或 1）的原样用那一行；要插值的矩阵拆了再
/// 合回不到原样（`cycles_transform::recomposes`）报不支持，`at` 是报错的路径。
fn between_rows(a: Mat4, b: Mat4, (fa, fb): (Key, Key), s: f64, at: &str) -> Result<Moment> {
    if a == b || s == 0.0 {
        return Ok(Moment::Row(a));
    }
    if s == 1.0 {
        return Ok(Moment::Row(b));
    }
    if let Some(f) = [(a, fa), (b, fb)].into_iter().find(|(m, _)| !crate::cycles_transform::recomposes(*m)).map(|(_, f)| f) {
        return Err(fail(UNSUPPORTED, at, format!("{f}的矩阵拆成旋转、缩放与切变后合不回原样（行列式为负又带切变，或某一轴缩放为 0），Cycles 的运动模糊在这里本来就渲错，不支持")).into());
    }
    Ok(Moment::Between(a, b, s))
}

fn hidden(m: Mat4) -> bool {
    [m.x_axis, m.y_axis, m.z_axis].iter().all(|c| c.truncate() == Vec3::ZERO)
}

/// 北冥：快门里第 `k` 帧起点之后 `t` 帧那一刻第 `i` 行实例的矩阵（取法见 `build_at`）。相邻两个关键时刻有一个被隐藏的取第 k 行的：
/// 显隐不插值。
pub fn instance_at(p: &Pack, k: usize, i: usize, t: f64) -> Result<Moment> {
    let here = p.instance_matrix(k, i);
    let Some((a, b, s)) = moment_rows(p, k, t)? else { return Ok(Moment::Row(here)) };
    let (ma, mb) = (p.key_instance(a, i), p.key_instance(b, i));
    if hidden(ma) || hidden(mb) {
        return Ok(Moment::Row(here));
    }
    between_rows(ma, mb, (a, b), s, &format!("frames.instances[{i}]"))
}

/// 北冥：快门里那一刻相机的矩阵（取法见 `build_at`）。两行各自合法、插值出的却压扁的（比如前后两帧镜像相反时窗口正中左上 3×3
/// 全 0），相机的朝向会算出非数值，报不支持。
pub fn camera_at(p: &Pack, k: usize, t: f64) -> Result<Moment> {
    let Some((a, b, s)) = moment_rows(p, k, t)? else { return Ok(Moment::Row(p.camera_matrix(k))) };
    let cam = between_rows(p.key_camera(a), p.key_camera(b), (a, b), s, "frames.camera")?;
    if !used_axes_ok(&cam.f32().to_cols_array(), None) {
        return Err(fail(UNSUPPORTED, "frames.camera", format!("{a}与{b}之间快门里位置 {s} 处插值出的相机矩阵 -Z 列、Y 列有压扁成 0 的或两列共线，定不出相机的朝向，这个读入器不收")).into());
    }
    Ok(cam)
}

/// 北冥：快门里 fovY 为 `a`、`b` 的两个关键时刻之间 `s` 处（[0, 1]）半视角的正切 tan(fovY / 2)：在两个正切之间线性插值。照 Cycles
/// 的透视运动（kernel/camera/camera.h 第 53 到 69 行）：光栅点按快门打开、正中、关上三个时刻的投影各变成相机空间近裁面上的一个点，
/// 在相邻两个之间按时刻线性插值；光栅点在屏幕上的坐标不随时刻变，这个点离光轴的距离与半视角的正切成正比，插值的就是这个正切。
/// motion 层（`fov_at`）与颜色样本的快门（`build_at`）都用它。
pub fn half_tan_between(a: f64, b: f64, s: f64) -> f64 {
    let (ta, tb) = ((a * 0.5).tan(), (b * 0.5).tan());
    ta + (tb - ta) * s
}

/// 北冥：motion 层在快门里那一刻的 fovY：相邻两个关键时刻之间按半视角的正切线性插值（`half_tan_between`），落在关键时刻上就是那一行的，所以
/// 360 度从帧起点打开的读数等于整帧差分。颜色样本的快门取同一个正切（`build_at`）。
fn fov_at(p: &Pack, k: usize, t: f64) -> Result<f64> {
    let fov = |key: Key| f64::from(p.key_fov(key));
    Ok(match moment_rows(p, k, t)? {
        None => fov(Key { frame: k, sub: None }),
        Some((a, _, s)) if s == 0.0 => fov(a),
        Some((_, b, s)) if s == 1.0 => fov(b),
        Some((a, b, s)) => 2.0 * half_tan_between(fov(a), fov(b), s).atan(),
    })
}

/// 北冥：运动模糊的一个时刻（快门开着时颜色样本用的场景）：第 `k` 帧起点之后 `t` 帧（[−1, 1)，以帧起点为中心、在帧起点关上的快门窗口
/// 伸到这一帧之前，t 是负的）的状态建成内核的场景。每帧状态表的第 k 行是第 k 帧起点的状态（场景包契约第 6 节），快门里的子帧状态表
/// （3.8 `frames.shutter`，可选）给出整帧之间几个时刻的状态；t 取它前后相邻的两个关键时刻插值（`moment_rows`：整帧行与子帧行按时刻排，
/// 没有子帧行时 t > 0 取第 k、k + 1 行，t < 0 取第 k − 1、k 行）：实例与相机的矩阵照 Cycles 变换分解后插值
/// （`cycles_transform::interpolate`：旋转走球面插值、平移与缩放线性，不是矩阵逐项线性插值）。Cycles 自己的关键帧是快门打开、
/// 正中、关闭三个时刻各求一次场景（blender/object.cpp 第 601 到 688 行，物体的运动步数默认 1），在它们之间用同一个插值；场景包带着
/// 这几个时刻的子帧行时两边的关键帧相同。只有整帧行时关键帧是相邻的整帧：匀速的平移与绕定轴的转动两边相同，一帧之内有加速度的运动
/// 两边不同。
/// - t 是 0、两个关键时刻的状态逐位相同的不插值，原样用那一行的：不动的东西和不开快门时逐位相同。
/// - 相邻两个关键时刻有一个被隐藏（左上 3×3 九个数全 0）的实例整个快门窗口取第 k 行的：显隐不插值。
/// - 相邻两个关键时刻有一个的 fovY 和第 k 行的不同（快门里在变焦）：相机半视角的正切在两个关键时刻之间线性插值（`half_tan_between`，Cycles 的透视运动，和 motion
///   层同一个值；Blender 在快门打开、关上两刻的视角与正中不同时才开它，blender/camera.cpp 第 888 到 900 行）。光圈与对焦距离不跟着
///   变：Cycles 的光圈由这一帧的焦距与 f 值算一次（blender/camera.cpp 第 290 到 297 行），透视运动只换投影（scene/camera.cpp 第 411
///   到 420 行），所以传感器跟正切同比缩放，内核算出的焦距与光圈（lib.rs `prepare_as`）仍是第 k 行的。和 Cycles 不一样的一处：内核
///   的光线锥张角跟着这一刻的正切，Cycles 的光线微分取正中那一刻的像素步长（kernel/camera/camera.h 第 116 行），快门两端两边差
///   快门时长一半里的变焦比例（一帧变焦 1%、快门 180 度时 0.25%），只影响贴图与凹凸取的锥宽。两个关键时刻的 fovY 都和第 k 行的相同时
///   不碰，和不变焦逐位相同。
/// - 景深两列、灯、材质取第 k 行的。
/// - 变形网格的顶点（变形表，场景包契约 5.13）：位置在相邻两行之间线性插值，每角法线线性插值后归一化（`deform_rows`），同 Cycles
///   变形运动模糊在两个关键时刻之间的取法（kernel/geom/motion_triangle.h）。
/// - 要读的行包里没有（第 0 帧最早的关键时刻之前、最后一帧最晚的之后；那个关键时刻是子帧行、差得不到 `KEY_SLACK` 的除外），报
///   `usage.bad-argument`。
/// - 要插值的矩阵拆了再合回不到原样（`cycles_transform::recomposes`），报 `contract.unsupported-input`。
/// 做法是把第 k 帧那一行临时换成插值的结果、走 `build`、再换回来，包别的地方不动。
pub fn build_at(p: &mut Pack, k: usize, t: f64, size: (u32, u32), preset: Option<&str>, presets: &Path, overrides: Option<&Value>) -> Result<Built> {
    let rows = moment_rows(p, k, t)?;
    let fov = |key: Key| p.key_fov(key);
    // 两个关键时刻的 fovY 都和第 k 行的相同才不碰（没有子帧行时两个里总有一个是第 k 行）：子帧行里变焦后停住的一段两个关键时刻
    // 相同、却和第 k 行不同，照样换
    let here = fov(Key { frame: k, sub: None });
    let zoom = rows.filter(|&(a, b, _)| fov(a) != here || fov(b) != here).map(|(a, b, s)| half_tan_between(f64::from(fov(a)), f64::from(fov(b)), s) as f32);
    // 带变形表的包没有子帧行（SP20），关键时刻都是整帧
    let verts: Vec<(usize, Vec<f32>)> = rows.map_or(vec![], |(a, b, s)| p.deform.iter().enumerate().filter_map(|(i, d)| Some((i, deform_rows(d.as_ref()?, a.frame, b.frame, s)))).collect());
    let mats = (0..p.rows.len()).map(|i| Ok(instance_at(p, k, i, t)?.f32())).collect::<Result<Vec<_>>>()?;
    let cam = camera_at(p, k, t)?.f32();
    let (ri, rc) = (p.frames_instances.frame_range(k), p.frames_camera.frame_range(k));
    let saved = (p.frames_instances.data[ri.clone()].to_vec(), p.frames_camera.data[rc.clone()].to_vec());
    for (i, m) in mats.iter().enumerate() {
        p.frames_instances.data[ri.start + i * 16..][..16].copy_from_slice(&m.to_cols_array());
    }
    let at: usize = p.frames_camera.fields.iter().take_while(|f| *f != "mat16").filter_map(|f| field_width(f)).sum();
    p.frames_camera.data[rc.start + at..][..16].copy_from_slice(&cam.to_cols_array());
    let saved_verts: Vec<(usize, Vec<f32>)> = verts
        .into_iter()
        .map(|(i, v)| {
            let d = p.deform[i].as_mut().expect("有变形表的网格");
            let r = d.frame_range(k);
            let old = d.data[r.clone()].to_vec();
            d.data[r].copy_from_slice(&v);
            (i, old)
        })
        .collect();
    let mut built = build(p, k, size, preset, presets, overrides);
    p.frames_instances.data[ri].copy_from_slice(&saved.0);
    p.frames_camera.data[rc].copy_from_slice(&saved.1);
    for (i, old) in saved_verts {
        let d = p.deform[i].as_mut().expect("有变形表的网格");
        let r = d.frame_range(k);
        d.data[r].copy_from_slice(&old);
    }
    if let (Ok(b), Some(tan)) = (built.as_mut(), zoom) {
        let c = &mut b.scene.camera;
        if let Some(d) = c.dof.as_mut() {
            d.sensor_width *= tan / c.tan_half_fov;
        }
        c.tan_half_fov = tan;
    }
    built
}

/// 北冥：变形表在第 `a`、`b` 两行之间 `s` 处（[0, 1]）的一整帧：位置线性插值，每角法线线性插值后归一化（长度是 0 的留 0，建场景时
/// 退成面法线）；s 是 0 或 1 时原样取那一行。32 位浮点，给颜色样本的场景；motion 层用双精度的 `deform_verts`。
fn deform_rows(t: &Table, a: usize, b: usize, s: f64) -> Vec<f32> {
    let (ra, rb) = (&t.data[t.frame_range(a)], &t.data[t.frame_range(b)]);
    if s == 0.0 || s == 1.0 {
        return if s == 0.0 { ra } else { rb }.to_vec();
    }
    let s = s as f32;
    ra.chunks_exact(6)
        .zip(rb.chunks_exact(6))
        .flat_map(|(x, y)| {
            let l = |c: usize| x[c] + (y[c] - x[c]) * s;
            let n = Vec3::new(l(3), l(4), l(5)).normalize_or_zero();
            [l(0), l(1), l(2), n.x, n.y, n.z]
        })
        .collect()
}

/// 北冥：变形网格在第 `k` 帧起点之后 `t` 帧那一刻的顶点（网格自己的坐标，双精度）：t 是 0 就是第 k 行，否则在相邻两行之间线性插值
/// （行照 `moment_rows`）。motion 层用。
fn deform_verts(p: &Pack, d: &Table, k: usize, t: f64) -> Result<Arc<Vec<glam::DVec3>>> {
    let row = |f: usize| d.data[d.frame_range(f)].chunks_exact(6).map(|v| glam::DVec3::new(v[0] as f64, v[1] as f64, v[2] as f64)).collect::<Vec<_>>();
    Ok(Arc::new(match moment_rows(p, k, t)? {
        None => row(k),
        Some((a, _, s)) if s == 0.0 => row(a.frame),
        Some((_, b, s)) if s == 1.0 => row(b.frame),
        Some((a, b, s)) => row(a.frame).into_iter().zip(row(b.frame)).map(|(x, y)| x + (y - x) * s).collect(),
    }))
}

/// 北冥：第 `k` 帧的 motion 要的东西（输出通道契约 5.6）。快门角为 0（`shutter` 是 None）：另一帧取第 k + 1 帧，第 k 帧是最后一帧时
/// 取第 k − 1 帧（向后差分），只有一帧的包返回 None（motion 全 0）；最后一帧按场景包的帧号（`frames.count`）判，不看镜头的 `out`。
/// 开着快门（`shutter` 是快门角 ÷ 360 与快门位置）：两个时刻是快门打开与关上的那一刻（时间键契约 5.5），实例与相机的矩阵照颜色
/// 样本的快门取（`instance_at`、`camera_at`，插值用双精度的同一种），fovY 照 `fov_at`，两个屏幕位置之差除以快门角 ÷ 360；夹住一端
/// 的两个关键时刻有一个被隐藏时，实例在那一端和颜色一样取第 k 行（两端都这样时只剩相机的运动），端点正好落在它被隐藏的那一帧（或子帧
/// 时刻）时和整帧差分一样写 0。每个这一帧画出来的实例行：它在内核物体表里的下标 → 命中点到两个时刻
/// 的刚体变换（快门角为 0 时另一帧里被隐藏的是 None，motion 写 0，见 `motion::rigid`）；两行落到同一个物体上时分不出命中的是哪一行，报错。
/// 网格有变形表的行另记它的网格在辅助样本那一刻与两个时刻的顶点（`motion::Deform`，双精度的 `deform_verts`），两个时刻的实例矩阵
/// 照 `instance_at` 取。
pub fn motion_step(p: &Pack, k: usize, size: (u32, u32), b: &Built, shutter: Option<(f64, ShutterPosition)>) -> Result<Option<crate::motion::Step>> {
    let aspect = size.0 as f64 / size.1.max(1) as f64;
    let cam = |m: glam::DMat4, fov: f64| crate::motion::Cam::new(m, fov, aspect);
    let drawn = || b.placed.iter().filter(|x| x.drawn).filter_map(|x| x.object.map(|o| (o, x.row)));
    let mut objects = HashMap::new();
    let (here, there, forward, window) = match shutter {
        Some((w, position)) => {
            let (open, close) = (position.open(w), position.open(w) + w);
            // 端点正好落在另一个关键时刻（整帧行或快门里的子帧行）上、这个实例在那一刻被隐藏：和整帧差分一样没有定义，写 0
            let on_key = |t: f64| -> Result<Option<Key>> {
                Ok(match moment_rows(p, k, t)? {
                    Some((a, _, s)) if s == 0.0 => Some(a),
                    Some((_, b, s)) if s == 1.0 => Some(b),
                    _ => None,
                })
            };
            let ends = [on_key(open)?, on_key(close)?];
            let hidden_at = |row: usize| ends.iter().flatten().any(|&key| hidden(p.key_instance(key, row)));
            for (o, row) in drawn() {
                let f = p.instance_matrix(k, row);
                let moved = match (crate::motion::rigid(f, instance_at(p, k, row, open)?.f64()), crate::motion::rigid(f, instance_at(p, k, row, close)?.f64())) {
                    (Some(a), Some(b)) if !hidden_at(row) => Some((Some(a), b)),
                    _ => None,
                };
                if objects.insert(o, moved).is_some() {
                    return Err(anyhow::anyhow!("实例表第 {row} 行与另一行落到了内核的同一个物体 {o} 上，motion 分不出命中的是哪一行"));
                }
            }
            (cam(camera_at(p, k, open)?.f64(), fov_at(p, k, open)?), cam(camera_at(p, k, close)?.f64(), fov_at(p, k, close)?), true, Some(w))
        }
        None => {
            let Some(g) = (if k + 1 < p.count { Some(k + 1) } else { k.checked_sub(1) }) else { return Ok(None) };
            for (o, row) in drawn() {
                if objects.insert(o, crate::motion::rigid(p.instance_matrix(k, row), p.instance_matrix(g, row).as_dmat4()).map(|d| (None, d))).is_some() {
                    return Err(anyhow::anyhow!("实例表第 {row} 行与另一行落到了内核的同一个物体 {o} 上，motion 分不出命中的是哪一行"));
                }
            }
            (cam(p.camera_matrix(k).as_dmat4(), fov_at(p, k, 0.0)?), cam(p.camera_matrix(g).as_dmat4(), fov_at(p, g, 0.0)?), g > k, None)
        }
    };
    // 两个时刻相对第 k 帧起点的帧数：快门打开、关上；快门角为 0 时 here 是命中点原样，there 是另一帧
    let (ta, tb) = match shutter {
        Some((w, position)) => (Some(position.open(w)), position.open(w) + w),
        None => (None, if forward { 1.0 } else { -1.0 }),
    };
    let mut verts: HashMap<(usize, u64), Arc<Vec<glam::DVec3>>> = HashMap::new();
    let mut deform = HashMap::new();
    for (o, row) in drawn() {
        let gi = p.rows[row][0] as usize;
        let Some(d) = p.deform.get(gi).and_then(Option::as_ref) else { continue };
        let mut at = |t: f64| -> Result<Arc<Vec<glam::DVec3>>> {
            if let Some(v) = verts.get(&(gi, t.to_bits())) {
                return Ok(v.clone());
            }
            let v = deform_verts(p, d, k, t)?;
            verts.insert((gi, t.to_bits()), v.clone());
            Ok(v)
        };
        let here = (p.instance_matrix(k, row).as_dmat4().inverse(), at(0.0)?);
        let a = match ta {
            Some(t) => Some((instance_at(p, k, row, t)?.f64(), at(t)?)),
            None => None,
        };
        let b = (instance_at(p, k, row, tb)?.f64(), at(tb)?);
        deform.insert(o, crate::motion::Deform { row, indices: p.geometry[gi].indices.clone(), here, at: (a, b) });
    }
    Ok(Some(crate::motion::Step { here, there, forward, window, objects, deform }))
}

/// 北冥：变形网格的 motion 要从辅助样本命中的三角形（`FILM_AUX_PRIM`，内核的全局号）找回它是几何文件里这个网格的第几个三角形。
/// 内核的三角形先是平铺的（遍历的次序），后是实例共用的网格池（硬件求交才有）；建场景时网格里的三角形照几何文件的次序排
/// （场景包一个实例一个材质，不按材质分开），平铺的按实例一段（`Scene::tri_nodes`，名字是「实体名#行号」）。
pub struct DeformTris {
    pool_first: u32,
    /// 硬件求交：变形网格的实例（物体表下标）→ 它的网格在池里的首个三角形（全局号）与个数。
    pool: HashMap<u32, (u32, u32)>,
    /// 平铺的变形网格：（首、尾，建场景时的次序），按首排好。
    flat: Vec<(u32, u32)>,
    /// 遍历的次序 → 建场景时的次序（`Prepared::tri_order`）；没有平铺的变形网格时空的。
    order: Vec<u32>,
}

impl DeformTris {
    /// 准备好（`prepare`）之后的场景里，`rows`（网格有变形表的实例行）的三角形在哪。
    pub fn new(rows: &std::collections::HashSet<usize>, sc: &scene::Scene, prep: &crate::Prepared) -> DeformTris {
        let row_of = |name: &str| name.rsplit_once('#').and_then(|(_, r)| r.parse::<usize>().ok()).filter(|r| rows.contains(r));
        let pool_first = prep.groups.iter().sum::<usize>() as u32;
        let pool = sc.instances.iter().filter(|i| row_of(&i.name).is_some()).filter_map(|i| sc.meshes.get(i.mesh as usize).map(|m| (i.object, (pool_first + m.first, m.count)))).collect();
        let mut flat: Vec<(u32, u32)> = sc.tri_nodes.iter().filter(|(n, _, _)| row_of(n).is_some()).map(|&(_, a, b)| (a, b)).collect();
        flat.sort_unstable();
        let order = if flat.is_empty() { vec![] } else { prep.tri_order.clone() };
        DeformTris { pool_first, pool, flat, order }
    }

    /// 物体 `object` 上的全局三角形 `tri` 是它的网格的第几个三角形；不是变形网格的三角形时 None。
    pub fn locate(&self, object: u32, tri: u32) -> Option<usize> {
        if tri >= self.pool_first {
            let &(first, count) = self.pool.get(&object)?;
            return (first..first + count).contains(&tri).then(|| (tri - first) as usize);
        }
        let i = *self.order.get(tri as usize)?;
        let k = self.flat.partition_point(|&(a, _)| a <= i).checked_sub(1)?;
        let (a, b) = self.flat[k];
        (i < b).then(|| (i - a) as usize)
    }
}

// ------------------------------------------------------------------------------------------ 统计与核对记录

/// `pack-info` 的统计。三角形数是从几何文件实际读到的每个网格的三角形数，乘以这一帧画出来的实例（不是抄清单的 tris）。
/// `drawn` 与 `triangles` 只算这一帧画出来的实例：九个数全为 0 的不建；行列式为 0（九个数不全为 0，压扁成面或线）的，内核建场景时
/// 也不画（`scene::instance_world` 把它藏起来），即行列式为 0 的那一帧这个实例不画。
pub fn info(p: &Pack, k: usize, b: &Built) -> Value {
    let entities: BTreeSet<u32> = p.rows.iter().map(|r| r[2]).collect();
    let mut types: std::collections::BTreeMap<&str, usize> = Default::default();
    for l in &p.lights {
        let t = match l.kind {
            LightKind::Rect { .. } => "area-rect",
            LightKind::Point { .. } => "point",
            LightKind::Sun { .. } => "sun",
        };
        *types.entry(t).or_default() += 1;
    }
    let patterned: Vec<Value> = p.materials.iter().filter(|m| !m.pattern.is_empty()).map(|m| json!({ "material": m.name, "nodes": m.pattern.len() })).collect();
    let linked: Vec<Value> = p.lights.iter().filter_map(|l| l.link.as_ref().map(|ls| json!({ "light": l.name, "link": ls }))).collect();
    json!({
        "format": "core-pack-info/0.1",
        "id": p.id,
        "frame": k,
        "frames": p.count,
        "meshes": p.meshes.len(),
        "meshTriangles": p.geometry.iter().map(|g| g.indices.len() / 3).sum::<usize>(),
        "triangles": b.placed.iter().map(|x| x.triangles).sum::<usize>(),
        "instances": p.rows.len(),
        "drawn": b.placed.iter().filter(|x| x.drawn).count(),
        "entities": entities.len(),
        "mirrored": p.rows.iter().filter(|r| r[3] == 1).count(),
        "materials": p.materials.len(),
        "lights": p.lights.len(),
        "lightTypes": types,
        "patternNodes": p.materials.iter().map(|m| m.pattern.len()).sum::<usize>(),
        "lightLinks": linked.len(),
        "zeroCornerNormals": p.zero_normals,
        "patternMaterials": patterned,
        "notApplied": { "pattern": [] },
        "lightGroups": p.lightgroups(),
        "kernel": { "objects": b.scene.objects.len() / b.scene.object_stride(), "flatTriangles": b.scene.tris.len(), "instances": b.scene.instances.len(), "lights": b.scene.lights.len() },
    })
}

/// 场景包核对记录（契约 3.11）：清单、解出来的实例表、这一帧每个画出来的实例一个 normalProbes。`raw` 由读入器从包里的
/// 顶点与矩阵直接算，`used` 是内核平铺后实际用的那个三角形的几何法线。
pub fn record(p: &Pack, k: usize, b: &Built) -> Value {
    let probes: Vec<Value> = b.placed.iter().filter_map(|x| x.probe.map(|(t, raw, used)| json!({ "row": x.row, "frame": k, "raw": raw, "used": used, "ext": { "core.triangle": t } }))).collect();
    json!({
        "format": "scene-pack-check/0.1",
        "pack": p.manifest,
        "tables": { "instances": p.rows },
        "loads": [{ "status": "ok" }],
        "normalProbes": probes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一个最小的包：两个网格（一块斜板、地面），三行实例（地面、原件、镜像件），每种灯一盏，带景深的相机。
    fn manifest() -> Value {
        json!({
            "format": "scene-pack/0.1", "id": "pack:unit@1", "units": { "meter": 1, "up": "Y", "hand": "right" },
            "geometry": { "file": "g.glb", "meshes": [{ "name": "ramp", "tris": 1, "attrs": ["position", "cornerNormal"] }] },
            "instances": { "file": "i.u32", "shape": [2, 4], "names": ["kit.a", "kit.b"], "class": ["part", "part"] },
            "materials": [{ "name": "m", "closure": "surface", "params": { "baseColor": [0.5, 0.5, 0.5], "metallic": 0, "roughness": 1 },
                "pattern": [{ "node": "ao", "distance": 0.1, "samples": 2, "onlyLocal": false, "out": "ao" }, { "node": "mix", "by": "ao", "set": { "roughness": 0.2 } }] }],
            "lights": [
                { "name": "key", "type": "area-rect", "size": [1, 2], "watts": 100, "color": [1, 1, 1], "visibleToCamera": false, "link": ["kit.*"] },
                { "name": "bulb", "type": "point", "watts": 40, "color": [1, 1, 1], "visibleToCamera": false },
                { "name": "sun", "type": "sun", "dir": [0, 1, 0], "irradiance": 3, "color": [1, 1, 1], "visibleToCamera": false }],
            "world": { "color": [0, 0, 0], "visibleToCamera": true },
            "camera": { "type": "persp", "near": 0.1, "far": 100, "sensorHeight": 0.024 },
            "frames": { "count": 1,
                "instances": { "file": "f/i.f32", "shape": [1, 2, 16], "fields": ["mat16"] },
                "camera": { "file": "f/c.f32", "shape": [1, 19], "fields": ["mat16", "fovY", "focusDist", "fstop"] },
                "lights": { "file": "f/l.f32", "shape": [1, 3, 17], "fields": ["mat16", "watts"] } },
            "source": { "exporter": "unit@1", "blender": "5.2.3", "sha256": "0".repeat(64) }
        })
    }

    #[test]
    fn a_good_manifest_parses() {
        let p = parse_manifest(&manifest()).unwrap();
        assert_eq!((p.meshes.len(), p.names.len(), p.lights.len(), p.materials[0].pattern.len()), (1, 2, 3, 2));
        assert_eq!(p.lights[0].link.as_deref(), Some(&["kit.*".to_string()][..]));
        assert_eq!(p.lights[1].group, "bulb");
    }

    /// 图案节点表：值名编成下标、数照原样（f32 的位）进表，四个种类号与每个节点的 vec4 数两侧相同；值名太多报不支持。
    #[test]
    fn pattern_nodes_compile_to_the_kernels_table() {
        let mut v = manifest();
        v["materials"][0]["pattern"] = json!([
            { "node": "bevel", "radius": 0.0035, "samples": 4, "out": "normal" },
            { "node": "ao", "distance": 0.006, "samples": 8, "onlyLocal": true, "out": "ao" },
            { "node": "smoothstep", "in": "ao", "edges": [0.52, 0.88], "out": "line" },
            { "node": "mix", "by": "line", "set": { "baseColor": [0.76, 0.76, 0.74], "roughness": 0.36 } }]);
        let p = parse_manifest(&v).unwrap();
        let t = pattern_table(&p.materials[0], "materials[0].pattern").unwrap();
        let f = |x: f32| x.to_bits();
        assert_eq!(t, vec![
            [PATTERN_BEVEL, 4, 0, 0], [f(0.0035), 0, 0, 0],
            [PATTERN_AO, 8, 0, 1], [f(0.006), 0, 0, 0],
            [PATTERN_SMOOTHSTEP, 0, 1, 0], [f(0.52), f(0.88), 0, 0],
            [PATTERN_MIX, 1, 0b101, f(0.36)], [f(0.76), f(0.76), f(0.74), 0],
        ]);
        let wgsl = include_str!("../shaders/pathtrace.wgsl");
        for (name, n) in [("PATTERN_NODE_VEC4", PATTERN_NODE_VEC4), ("PATTERN_BEVEL", PATTERN_BEVEL), ("PATTERN_AO", PATTERN_AO), ("PATTERN_SMOOTHSTEP", PATTERN_SMOOTHSTEP), ("PATTERN_MIX", PATTERN_MIX), ("PATTERN_VALUES", PATTERN_VALUES as u32)] {
            assert!(wgsl.contains(&format!("const {name}: u32 = {n}u;")), "{name}: pathtrace.wgsl 与 pack.rs 不同");
        }
        // 9 个值名：超过内核的数组长度
        let mut many = vec![json!({ "node": "ao", "distance": 0.1, "samples": 1, "onlyLocal": false, "out": "a0" })];
        for k in 1..9 {
            many.push(json!({ "node": "smoothstep", "in": format!("a{}", k - 1), "edges": [0, 1], "out": format!("a{k}") }));
        }
        v["materials"][0]["pattern"] = json!(many);
        let p = parse_manifest(&v).unwrap();
        assert_eq!(pattern_table(&p.materials[0], "materials[0].pattern").unwrap_err().code, UNSUPPORTED);
    }

    #[test]
    fn light_links_and_groups_follow_blender() {
        let mut v = manifest();
        v["lights"][1]["link"] = json!(["kit.b"]);
        v["lights"][2]["group"] = json!("key");
        let mut p = parse_manifest(&v).unwrap();
        p.names = vec!["kit.a".into(), "kit.b".into(), "ground".into()];
        p.rows = vec![[0; 4]; 3];
        // kit.a 只在 key 的名单里（集合 1），kit.b 在 key 与 bulb 的名单里（集合 2），ground 不在任何名单里（集合 0）
        let l = p.light_links().unwrap();
        assert_eq!(l.receiver_set, [1, 2, 0]);
        assert_eq!(l.membership, [0b110, 0b100, u32::MAX]);
        // 组名按第一次出现的次序；sun 并进 key 那一组
        assert_eq!(p.lightgroups(), ["key", "bulb"]);
        assert_eq!((0..3).map(|j| p.lightgroup_slot(j)).collect::<Vec<_>>(), [0, 1, 0]);
        // 集合号超过 31 不收
        p.lights = (0..33).map(|k| Light { link: Some(vec![format!("e{k}")]), ..p.lights[0].clone() }).collect();
        p.names = (0..33).map(|k| format!("e{k}")).collect();
        p.rows = vec![[0; 4]; 33];
        assert_eq!(p.light_links().err().map(|e| e.code), Some(UNSUPPORTED));
    }

    /// 写了链接的灯多于 64 盏也照常算：第 0 盏只照 kit.a，第 64 盏只照 kit.b，中间 63 盏两个都照。两个实体的集合不同，
    /// 第 0 盏与第 64 盏的掩码各只有自己那一位（不许因为盏数多串到一起）。
    #[test]
    fn light_links_take_more_than_64_linked_lights() {
        let mut p = parse_manifest(&manifest()).unwrap();
        let link = |k: usize| match k {
            0 => "kit.a",
            64 => "kit.b",
            _ => "kit.*",
        };
        p.lights = (0..65).map(|k| Light { link: Some(vec![link(k).to_string()]), ..p.lights[0].clone() }).collect();
        p.names = vec!["kit.a".into(), "kit.b".into()];
        p.rows = vec![[0; 4]; 2];
        let l = p.light_links().unwrap();
        assert_eq!(l.receiver_set, [1, 2]);
        assert_eq!((l.membership[0], l.membership[1], l.membership[64]), (0b010, 0b110, 0b100));
    }

    fn err_of(f: impl FnOnce(&mut Value)) -> PackError {
        let mut v = manifest();
        f(&mut v);
        parse_manifest(&v).unwrap_err()
    }

    #[test]
    fn missing_fields_name_their_path() {
        let e = err_of(|v| { v["lights"][1].as_object_mut().unwrap().remove("watts"); });
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "lights[1].watts"));
        let e = err_of(|v| { v["frames"]["camera"].as_object_mut().unwrap().remove("fields"); });
        assert_eq!(e.at, "frames.camera.fields");
        let e = err_of(|v| { v["materials"][0]["params"].as_object_mut().unwrap().remove("roughness"); });
        assert_eq!(e.at, "materials[0].params.roughness");
        let e = err_of(|v| { v.as_object_mut().unwrap().remove("source"); });
        assert_eq!(e.at, "source");
    }

    #[test]
    fn bad_packs_get_codes() {
        assert_eq!(err_of(|v| v["materials"][0]["pattern"][0]["node"] = json!("toon-line")).code, UNKNOWN_NODE);
        assert_eq!(err_of(|v| v["camera"]["fov"] = json!(1)).code, UNKNOWN_KEY);
        for p in ["../g.glb", "/abs/g.glb", "\\x\\g.glb", "a//g.glb", "C:g.glb"] {
            let e = err_of(|v| v["geometry"]["file"] = json!(p));
            assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "geometry.file"), "{p}");
        }
        assert_eq!(err_of(|v| v["camera"]["type"] = json!("ortho")).code, UNSUPPORTED);
        let e = err_of(|v| v["materials"][0]["closure"] = json!("toon"));
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "materials[0].params.shade1Color"), "卡通闭包登记了参数：缺必填的一档暗面色");
        assert_eq!(err_of(|v| v["frames"]["lights"]["shape"] = json!([1, 2, 17])).at, "frames.lights.shape");
        assert_eq!(err_of(|v| v["lights"][0]["link"] = json!(["nobody"])).at, "lights[0].link[0]");
        assert_eq!(err_of(|v| v["materials"][0]["pattern"][1]["by"] = json!("line")).at, "materials[0].pattern[1].by");
        assert_eq!(err_of(|v| v["instances"]["names"] = json!(["kit", "kit.b"])).at, "instances.names");
        assert_eq!(err_of(|v| v["instances"]["names"] = json!(["kit.a.b", "kit"])).at, "instances.names");
        let mut v = manifest();
        v["instances"]["names"] = json!(["kit.ab", "kit.a"]);
        assert!(parse_manifest(&v).is_ok(), "kit.ab 不以「kit.a.」开头，两个都是叶子");
        assert_eq!(err_of(|v| { v["camera"].as_object_mut().unwrap().remove("sensorHeight"); }).at, "camera.sensorHeight");
    }

    /// 卡通闭包（场景包契约 3.5、3.6、5.14）：没写的参数取 engine/shade/toon.js 的默认值进卡通参数表，两道羽化不小于 0.015；
    /// 必填、别的闭包的参数、图案节点 / 节点图 / 体积、卡通参数写在别的闭包上、值域、toonRole 的写法与两盏主光都报错；
    /// 主光照 toonRole、第一盏平行光、功率最大的本地灯的次序挑，标了 none 的不挑。
    #[test]
    fn toon_materials_and_their_key_light() {
        let toon = |params: Value| {
            let mut v = manifest();
            v["materials"][0] = json!({ "name": "m", "closure": "toon", "params": params });
            v
        };
        let p = parse_manifest(&toon(json!({ "baseColor": [0.9, 0.5, 0.2], "shade1Color": [0.5, 0.2, 0.1] }))).unwrap();
        assert_eq!(p.materials[0].closure, Closure::Toon);
        let f = |x: f64| x as f32;
        let r = toon_record(&p.materials[0].params, 7);
        assert_eq!(r.lit, [f(0.9), f(0.5), f(0.2), f(0.55)]);
        assert_eq!(r.shade1, [f(0.5), f(0.2), f(0.1), f(0.02)]);
        assert_eq!(r.shade2, [f(0.9 * 0.36), f(0.5 * 0.38), f(0.2 * 0.58), f(0.3)]);
        assert_eq!(r.rim, [1.0, 1.0, 1.0, f(0.03)]);
        assert_eq!(r.shape, [0.5, 1.0, 1.0, f(0.2)]);
        assert_eq!(r.more, [f(0.42).to_bits(), f(0.3).to_bits(), 0f32.to_bits(), 7]);
        // 直接给的暗面色照 toon.js 的 tintFrom 换算（色调 = 暗面色 ÷ max(底色, 1e-4)，再乘底色）：底色是 0 的分量暗面色也是 0
        let p0 = parse_manifest(&toon(json!({ "baseColor": [0.0, 0.6, 0.2], "shade1Color": [0.4, 0.2, 0.1], "shade2Color": [0.3, 0.1, 0.05] }))).unwrap();
        let r0 = toon_record(&p0.materials[0].params, 7);
        assert_eq!((&r0.shade1[..3], &r0.shade2[..3]), (&[0.0, f(0.2), f(0.1)][..], &[0.0, f(0.1), f(0.05)][..]));
        let all = json!({ "baseColor": [0.9, 0.5, 0.2], "shade1Color": [0.5, 0.2, 0.1], "shade2Color": [0.2, 0.1, 0.3], "step1": 0.6, "feather1": 0.001,
            "step2": 0.25, "feather2": 0.1, "shadowDepth": 0.75, "castShade": 0.5, "rimColor": [1, 0.9, 0.8], "rimAmt": 0.4, "rimPower": 0.5, "rimInside": 0.3,
            "rimDirK": 0.1, "indirectGain": 0.2, "proxyAlbedo": [0.3, 0.3, 0.3], "emissionColor": [1, 1, 1], "emissionStrength": 0.5 });
        let p = parse_manifest(&toon(all)).unwrap();
        let r = toon_record(&p.materials[0].params, scene::TOON_NO_KEY);
        assert_eq!((r.lit[3], r.shade1[3], r.shade2, r.rim), (f(0.6), 0.015, [f(0.2), f(0.1), f(0.3), f(0.25)], [1.0, f(0.9), f(0.8), f(0.1)]));
        assert_eq!((r.shape, r.more), ([f(0.75), 0.5, f(0.4), 0.5], [f(0.3).to_bits(), f(0.1).to_bits(), f(0.2).to_bits(), scene::TOON_NO_KEY]));
        assert!(material_has_emission(&p.materials[0]));
        let mut g = scene::GpuMaterial::default();
        material_record(&mut g, &p.materials[0]);
        assert_eq!((g.flags & scene::MATERIAL_FLAG_CLASS_MASK) >> scene::MATERIAL_FLAG_CLASS_SHIFT, scene::MATERIAL_CLASS_TOON);
        assert_ne!(g.flags & scene::MATERIAL_FLAG_HAS_EMISSION, 0);

        let err = |v: Value| { let e = parse_manifest(&v).unwrap_err(); (e.code, e.at) };
        let base = || json!({ "baseColor": [0.9, 0.5, 0.2], "shade1Color": [0.5, 0.2, 0.1] });
        assert_eq!(err(toon(json!({ "baseColor": [0.9, 0.5, 0.2] }))), (BAD_VALUE, "materials[0].params.shade1Color".into()));
        let mut q = base();
        q["metallic"] = json!(0);
        assert_eq!(err(toon(q)), (UNSUPPORTED, "materials[0].params.metallic".into()));
        let mut q = base();
        q["step1"] = json!(1.5);
        assert_eq!(err(toon(q)), (BAD_VALUE, "materials[0].params.step1".into()));
        for k in ["pattern", "graph", "volume"] {
            let mut v = toon(base());
            v["materials"][0][k] = manifest()["materials"][0]["pattern"].clone();
            if k == "graph" { v["materials"][0][k] = json!({ "nodes": [], "outputs": {} }); }
            if k == "volume" { v["materials"][0][k] = json!({ "homogeneous": true, "kind": "absorption", "color": [1, 1, 1], "density": 1 }); }
            assert_eq!(err(v), (UNSUPPORTED, format!("materials[0].{k}")), "{k}");
        }
        let e = err_of(|v| v["materials"][0]["params"]["rimAmt"] = json!(0.5));
        assert_eq!((e.code, e.at.as_str()), (UNSUPPORTED, "materials[0].params.rimAmt"), "卡通参数写在 surface 上");
        let e = err_of(|v| v["materials"][0]["pattern"][1]["set"]["step1"] = json!(0.5));
        assert_eq!((e.code, e.at.as_str()), (UNSUPPORTED, "materials[0].pattern[1].set.step1"), "图案节点混不了卡通参数");
        let e = err_of(|v| v["lights"][0]["toonRole"] = json!("rim"));
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "lights[0].toonRole"));
        let e = err_of(|v| { v["lights"][0]["toonRole"] = json!("key"); v["lights"][1]["toonRole"] = json!("key"); });
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "lights[1].toonRole"));

        // 主光：灯是 [矩形 100 W, 点光 40 W, 平行光]；功率读每帧的灯表（形状 [1, 3, 17]，watts 在第 16 列）
        let key = |roles: [Option<&str>; 3], watts: [f32; 2]| {
            let mut v = manifest();
            for (j, r) in roles.iter().enumerate() {
                if let Some(r) = r { v["lights"][j]["toonRole"] = json!(r); }
            }
            let mut p = parse_manifest(&v).unwrap();
            p.frames_lights.data = vec![0.0; 3 * 17];
            p.frames_lights.data[16] = watts[0];
            p.frames_lights.data[17 + 16] = watts[1];
            toon_key_light(&p, 0)
        };
        assert_eq!(key([None, None, None], [100.0, 40.0]), Some(2), "没标时取第一盏平行光");
        assert_eq!(key([None, Some("key"), None], [100.0, 40.0]), Some(1), "标了 key 的优先");
        assert_eq!(key([None, None, Some("none")], [100.0, 40.0]), Some(0), "平行光标了 none：功率最大的本地灯");
        assert_eq!(key([None, None, Some("none")], [10.0, 40.0]), Some(1), "功率读这一帧的灯表");
        assert_eq!(key([None, None, Some("none")], [40.0, 40.0]), Some(0), "一样大取靠前的");
        assert_eq!(key([Some("none"), Some("none"), Some("none")], [100.0, 40.0]), None, "都标了 none：没有主光");
    }

    /// 卡通闭包建成内核的场景：材质记录是代理脸（底色是夹到 0.85 以内的底色、金属度 0、高光等级 0、闭包大类卡通），卡通参数表
    /// 与材质表一样长、只有卡通材质那一项有数，主光登记的是内核灯表里的下标（没标时是平行光，标了 key 的是那一盏）；
    /// 场景特性带 F_TOON。没有卡通材质的包没有这张表、特性也不带它。
    #[test]
    fn toon_packs_build_the_proxy_face_and_the_table() {
        let plain = build(&pack(0, false), 0, (32, 32), None, &presets(), None).unwrap();
        assert!(plain.scene.toon_materials.is_empty());
        assert_eq!(crate::gpu::features_of(&plain.scene.materials, 0, false, false, [0; crate::GROUPS], 0) & crate::gpu::F_TOON, 0);
        for key_on_bulb in [false, true] {
            let mut v = manifest();
            v["materials"][0] = json!({ "name": "m", "closure": "toon", "params": { "baseColor": [0.9, 0.5, 0.2], "shade1Color": [0.5, 0.2, 0.1] } });
            if key_on_bulb {
                v["lights"][1]["toonRole"] = json!("key");
            }
            let parsed = parse_manifest(&v).unwrap();
            let mut p = pack(0, false);
            p.materials[0] = parsed.materials[0].clone();
            p.lights = parsed.lights.clone();
            let b = build(&p, 0, (32, 32), None, &presets(), None).unwrap();
            let slot = b.scene.retained.materials[&1] as usize;
            let gm = b.scene.materials[slot];
            assert_eq!(gm.base_color[..3], [0.85, 0.5, 0.2], "代理反照率：底色夹到 0.85 以内");
            assert_eq!((gm.params[0], gm.specular_ior_level), (0.0, 0.0), "代理脸是纯朗伯：金属度 0、高光等级 0");
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_CLASS_MASK) >> scene::MATERIAL_FLAG_CLASS_SHIFT, scene::MATERIAL_CLASS_TOON);
            assert_ne!(crate::gpu::features_of(&b.scene.materials, 0, false, false, [0; crate::GROUPS], 0) & crate::gpu::F_TOON, 0);
            let t = &b.scene.toon_materials;
            assert_eq!(t.len(), b.scene.materials.len());
            assert!(t.iter().enumerate().all(|(i, r)| (i == slot) != (*r == scene::GpuToonMaterial::default())), "只有卡通材质那一项有数");
            let key = t[slot].more[3] as usize;
            // 灯记录 pos.w 是种类：0 平行光、1 点光
            assert_eq!(b.scene.lights[key].pos[3], if key_on_bulb { 1.0 } else { 0.0 }, "主光：{}", if key_on_bulb { "标了 key 的点光" } else { "没标时取平行光" });
            // 渲染准备把灯表重排（平行光排到最前，`crate::light_order`）：登记的下标跟着换，指的还是同一盏灯
            let want = b.scene.lights[key];
            let mut sc = b.scene;
            crate::prepare_as(false, &mut sc, &mut vec![]).unwrap();
            let now = sc.toon_materials[slot].more[3] as usize;
            assert_eq!(bytemuck::bytes_of(&sc.lights[now]), bytemuck::bytes_of(&want), "重排之后的主光（下标 {key} 换成 {now}）");
        }
    }

    #[test]
    fn emission_params_are_read() {
        let mut v = manifest();
        v["materials"][0]["params"]["emissionColor"] = json!([2, 1, 0]);
        v["materials"][0]["params"]["emissionStrength"] = json!(3);
        v["materials"][0]["pattern"][1]["set"]["emissionStrength"] = json!(0.5);
        let p = parse_manifest(&v).unwrap();
        assert_eq!((p.materials[0].params.emission_color, p.materials[0].params.emission_strength), (Some([2.0, 1.0, 0.0]), Some(3.0)));
        let e = err_of(|v| v["materials"][0]["params"]["emissionStrength"] = json!(-1));
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "materials[0].params.emissionStrength"));
        let e = err_of(|v| v["materials"][0]["params"]["emissionColor"] = json!([0.2, -0.1, 0.5]));
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "materials[0].params.emissionColor[1]"));
    }

    #[test]
    fn emission_sampling_off_only_with_material_emission() {
        // 没有材质自发光的包照旧采样发光面（对相机可见的矩形灯靠它照亮）；强度 0 也算没有
        assert!(samples_emission(&parse_manifest(&manifest()).unwrap()));
        let mut v = manifest();
        v["materials"][0]["params"]["emissionStrength"] = json!(0);
        assert!(samples_emission(&parse_manifest(&v).unwrap()));
        v["materials"][0]["params"]["emissionStrength"] = json!(2);
        assert!(!samples_emission(&parse_manifest(&v).unwrap()));
    }

    #[test]
    fn specular_anisotropic_and_tangent_params_are_read_and_checked() {
        // 1. 高光等级：非负即收，缺省是 0.5；负值报 BAD_VALUE；mix.set 不支持
        let mut v = manifest();
        v["materials"][0]["params"]["specularIorLevel"] = json!(2.5);
        let p = parse_manifest(&v).unwrap();
        assert_eq!(p.materials[0].params.specular_ior_level, Some(2.5));
        assert_eq!(err_of(|v| v["materials"][0]["params"]["specularIorLevel"] = json!(-0.1)).code, BAD_VALUE);
        assert_eq!(err_of(|v| v["materials"][0]["params"]["specularIorLevel"] = json!(2e38)).code, BAD_VALUE);
        assert_eq!(err_of(|v| v["materials"][0]["params"]["specularIorLevel"] = json!(1e39)).code, BAD_VALUE);
        let mut v_max = manifest();
        v_max["materials"][0]["params"]["specularIorLevel"] = json!(1e38);
        let p_max = parse_manifest(&v_max).unwrap();
        let mut gm_max = scene::GpuMaterial::default();
        material_record(&mut gm_max, &p_max.materials[0]);
        assert!((2.0 * gm_max.specular_ior_level).is_finite());
        assert_eq!(err_of(|v| v["materials"][0]["pattern"][1]["set"]["specularIorLevel"] = json!(0.2)).code, UNSUPPORTED);
        assert_eq!(err_of(|v| v["materials"][0]["pattern"][1]["set"]["anisotropic"] = json!(0.5)).code, UNSUPPORTED);
        assert_eq!(err_of(|v| v["materials"][0]["pattern"][1]["set"]["anisotropicRotation"] = json!(0.25)).code, UNSUPPORTED);

        // 2. 各向异性必须带 graph.outputs.tangent：没图或图里没接 tangent 都报 UNSUPPORTED；anisotropic == 0 允许不带
        let mut v0 = manifest();
        v0["materials"][0]["params"]["anisotropic"] = json!(0.0);
        assert!(parse_manifest(&v0).is_ok());
        assert_eq!(err_of(|v| v["materials"][0]["params"]["anisotropic"] = json!(0.5)).code, UNSUPPORTED);
        assert_eq!(err_of(|v| v["materials"][0]["params"]["anisotropic"] = json!(1.2)).code, BAD_VALUE);
        assert_eq!(err_of(|v| v["materials"][0]["params"]["anisotropicRotation"] = json!(-0.1)).code, BAD_VALUE);

        let no_tan_graph = json!({
            "nodes": [{ "id": "a", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.4, "b": 0.2, "c": 0.0 } }],
            "outputs": { "anisotropic": { "node": "a", "output": "value" } }
        });
        let e = err_of(|v| {
            v["materials"][0].as_object_mut().unwrap().remove("pattern");
            v["materials"][0]["graph"] = no_tan_graph;
        });
        assert_eq!((e.code, e.at.as_str()), (UNSUPPORTED, "materials[0].graph.outputs"));

        // 3. 带 tangent 输出的材质读入成功；material_record 写进对应格子与 MATERIAL_FLAG_ANISOTROPIC，建场景开 F_ANISOTROPIC
        let tan_graph = crate::nodegraph::tests::anisotropic();
        let mut va = manifest();
        va["materials"][0].as_object_mut().unwrap().remove("pattern");
        va["materials"][0]["params"]["specularIorLevel"] = json!(0.8);
        va["materials"][0]["params"]["anisotropic"] = json!(0.75);
        va["materials"][0]["params"]["anisotropicRotation"] = json!(0.25);
        va["materials"][0]["graph"] = tan_graph;
        let pa = parse_manifest(&va).unwrap();
        assert_eq!(pa.materials[0].params.anisotropic, Some(0.75));
        assert_eq!(pa.materials[0].params.anisotropic_rotation, Some(0.25));
        let mut gm = scene::GpuMaterial::default();
        material_record(&mut gm, &pa.materials[0]);
        assert_eq!((gm.specular_ior_level, gm.anisotropic, gm.anisotropic_rotation), (0.8, 0.75, 0.25));
        assert_ne!(gm.flags & scene::MATERIAL_FLAG_ANISOTROPIC, 0);
        assert_ne!(crate::gpu::features_of(&[gm], 0, false, false, [0; crate::GROUPS], 0) & crate::gpu::F_ANISOTROPIC, 0);
        // 没写这三项时材质记录不变，F_ANISOTROPIC 不开
        let mut plain_gm = scene::GpuMaterial::default();
        material_record(&mut plain_gm, &parse_manifest(&manifest()).unwrap().materials[0]);
        assert_eq!(bytemuck::bytes_of(&plain_gm), bytemuck::bytes_of(&scene::GpuMaterial::default()));
        assert_eq!(crate::gpu::features_of(&[plain_gm], 0, false, false, [0; crate::GROUPS], 0) & crate::gpu::F_ANISOTROPIC, 0);
    }

    /// 一个带一个三角形的 GLB（JSON 块加二进制块），用来测几何的读法与越界检查。
    fn glb(index: u32) -> Vec<u8> {
        glb_with(index, |_| {})
    }

    /// 同上，JSON 块先交给 `f` 改一改（造坏文件用）。
    fn glb_with(index: u32, f: impl FnOnce(&mut Value)) -> Vec<u8> {
        let mut bin = vec![];
        for x in [0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0] {
            bin.extend_from_slice(&x.to_le_bytes());
        }
        for i in [0u32, 1, index] {
            bin.extend_from_slice(&i.to_le_bytes());
        }
        let mut j = json!({ "asset": { "version": "2.0" }, "buffers": [{ "byteLength": bin.len() }],
            "bufferViews": [{ "buffer": 0, "byteOffset": 0, "byteLength": 36 }, { "buffer": 0, "byteOffset": 36, "byteLength": 36 }, { "buffer": 0, "byteOffset": 72, "byteLength": 12 }],
            "accessors": [{ "bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [1, 1, 0] }, { "bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC3" }, { "bufferView": 2, "componentType": 5125, "count": 3, "type": "SCALAR" }],
            "meshes": [{ "name": "ramp", "primitives": [{ "attributes": { "POSITION": 0, "NORMAL": 1 }, "indices": 2 }] }] });
        f(&mut j);
        let mut js = serde_json::to_vec(&j).unwrap();
        while js.len() % 4 != 0 {
            js.push(b' ');
        }
        let mut out = b"glTF".to_vec();
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&((12 + 8 + js.len() + 8 + bin.len()) as u32).to_le_bytes());
        out.extend_from_slice(&(js.len() as u32).to_le_bytes());
        out.extend_from_slice(b"JSON");
        out.extend_from_slice(&js);
        out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
        out.extend_from_slice(b"BIN\0");
        out.extend_from_slice(&bin);
        out
    }

    #[test]
    fn geometry_is_read_and_checked() {
        let meshes = [Mesh { name: "ramp".into(), tris: 1 }];
        let (g, zero) = read_glb(&glb(2), &meshes).unwrap();
        assert_eq!((g[0].indices.to_vec(), g[0].positions.len(), zero), (vec![0, 1, 2], 9, 1), "第二个角的法线长度是 0");
        assert_eq!(read_glb(&glb(7), &meshes).unwrap_err().code, BAD_VALUE, "下标越界");
        assert_eq!(read_glb(&glb(2), &[Mesh { name: "ramp".into(), tris: 2 }]).unwrap_err().at, "geometry.meshes[0].tris");
        let mut cut = glb(2);
        cut.truncate(cut.len() - 8);
        assert!(read_glb(&cut, &meshes).is_err(), "截短的文件报错，不越界读");
        for off in [u64::MAX - 11, u64::MAX, 1 << 63] {
            let e = read_glb(&glb_with(2, |j| j["accessors"][0]["byteOffset"] = json!(off)), &meshes).unwrap_err();
            assert_eq!(e.code, BAD_VALUE, "byteOffset = {off}：报错，不 panic");
        }
    }

    /// 一个装好的包（不经文件）：一块朝 +z 的三角板，原件在 x = -1，镜像件（x 取反）在 x = +1。
    fn pack(flip_flag: u32, mirror: bool) -> Pack {
        let mut p = parse_manifest(&manifest()).unwrap();
        let meshes = [Mesh { name: "ramp".into(), tris: 1 }];
        let mut bytes = glb(2);
        // 第二个角的法线长度是 0 的那份只拿来测回退；这里换成三个角都朝 +z
        let at = bytes.len() - 12 - 36 + 12;
        bytes[at..at + 12].copy_from_slice(&[0.0f32, 0.0, 1.0].iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>());
        p.geometry = read_glb(&bytes, &meshes).unwrap().0;
        p.rows = vec![[0, 0, 1, 0], [0, 0, 2, flip_flag]];
        let sx = if mirror { -1.0 } else { 1.0 };
        let mut inst = vec![];
        inst.extend_from_slice(&Mat4::from_translation(Vec3::new(-1.0, 0.0, 0.0)).to_cols_array());
        inst.extend_from_slice(&(Mat4::from_translation(Vec3::new(1.0, 0.0, 0.0)) * Mat4::from_scale(Vec3::new(sx, 1.0, 1.0))).to_cols_array());
        p.frames_instances.data = inst;
        let mut cam = Mat4::from_translation(Vec3::new(0.0, 0.0, 5.0)).to_cols_array().to_vec();
        cam.extend_from_slice(&[0.8, 5.0, 2.8]);
        p.frames_camera.data = cam;
        p.frames_lights.data = (0..3).flat_map(|j| {
            let mut r = Mat4::from_translation(Vec3::new(0.0, 0.0, 3.0)).to_cols_array().to_vec();
            r.push(10.0 * (j + 1) as f32);
            r
        }).collect();
        p
    }

    fn presets() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("presets")
    }

    /// 静止的 BLAS 建完就压缩（gpu.rs `upload`，要硬件求交，没有就跳过）：包里原件与镜像件共用的网格的 BLAS 压缩之后，渲出来的颜色、
    /// 降噪特征与辅助层与不压缩的逐位相同，同一个 Gpu 再传一次（全部复用压缩过的）也相同
    #[test]
    fn compacted_blases_render_as_the_built_ones() {
        // 原件与镜像件共用的网格换成一块 128×128 格、3 万多个三角形的起伏板
        let mut p = pack(1, true);
        let n = 128usize;
        let at = |i: usize, j: usize| [i as f32 / n as f32 - 0.5, j as f32 / n as f32 - 0.5, 0.02 * ((i * 7 + j * 13) % 17) as f32 / 17.0];
        let (mut positions, mut normals, mut indices) = (vec![], vec![], vec![]);
        for i in 0..=n {
            for j in 0..=n {
                positions.extend_from_slice(&at(i, j));
                normals.extend_from_slice(&[0.0, 0.0, 1.0]);
            }
        }
        let v = |i: usize, j: usize| (i * (n + 1) + j) as u32;
        for i in 0..n {
            for j in 0..n {
                indices.extend_from_slice(&[v(i, j), v(i + 1, j), v(i + 1, j + 1), v(i, j), v(i + 1, j + 1), v(i, j + 1)]);
            }
        }
        p.geometry[0] = world::Geometry { positions: positions.into(), normals, uvs: vec![], indices: indices.into(), groups: vec![], colors: vec![] };
        let render = |g: &crate::gpu::Gpu| {
            let mut sc = build(&p, 0, (64, 32), None, &presets(), None).unwrap().scene;
            let prep = crate::prepare(g, &mut sc, &mut vec![]).unwrap();
            let mut timings = vec![];
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, true, &mut timings).unwrap();
            let aux = f.aux.as_ref().unwrap();
            let bits = |v: &[[f32; 3]]| v.iter().flatten().map(|x| x.to_bits()).collect::<Vec<u32>>();
            let compacted = timings.iter().find(|t| t.0 == "blas_compacted").map_or(0.0, |t| t.1);
            ((bits(&f.color), bits(&f.albedo), bits(&f.normal), bits(&aux.normal), aux.id.clone(), aux.depth.iter().map(|x| x.to_bits()).collect::<Vec<u32>>()), compacted)
        };
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) if g.hwrt => g,
            Ok(_) => return eprintln!("skipped: 没有硬件求交"),
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let (packed, compacted) = render(&g);
        assert!(compacted > 0.0, "静止的网格 BLAS 要压缩");
        assert!(packed.0.iter().any(|b| f32::from_bits(*b) > 0.0), "画面不是全黑");
        let mut plain = crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()).unwrap();
        plain.keep_blases = true;
        let (built, none) = render(&plain);
        assert_eq!(none, 0.0);
        assert!(packed == built, "压缩过的 BLAS 渲出来与不压缩的不同");
        assert!(render(&g).0 == built, "再传一次（复用压缩过的 BLAS）不同");
    }

    /// 紧凑的三角形属性（gpu.rs `compact_attrs`）只省掉这样的内核不读的几格（要显卡，没有就跳过）：包里镜像实例、图案节点（倒角、
    /// 遮蔽要查同一个物体）、三种灯都有，没有贴图与材质函数，走紧凑的存法；把补进省掉那几格的 0 换成随三角形变的 NaN，渲出来的颜色、
    /// 降噪特征与辅助层逐位相同
    #[test]
    fn compact_attrs_leave_out_only_what_the_kernel_does_not_read() {
        let p = pack(1, true);
        let sc0 = build(&p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        assert!(crate::gpu::compact_attrs(crate::gpu::Kernel::new(&sc0, [0; crate::GROUPS]).features), "这个包要走紧凑的存法");
        assert!(sc0.materials.iter().any(|m| m.pattern_count > 0), "要有图案节点");
        let render = |g: &crate::gpu::Gpu| {
            let mut sc = build(&p, 0, (64, 32), None, &presets(), None).unwrap().scene;
            let prep = crate::prepare(g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, true, &mut vec![]).unwrap();
            let aux = f.aux.as_ref().unwrap();
            let bits = |v: &[[f32; 3]]| v.iter().flatten().map(|x| x.to_bits()).collect::<Vec<u32>>();
            (bits(&f.color), bits(&f.albedo), bits(&f.normal), bits(&aux.normal), aux.id.clone(), aux.depth.iter().map(|x| x.to_bits()).collect::<Vec<u32>>())
        };
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let plain = render(&g);
        assert!(plain.0.iter().any(|b| f32::from_bits(*b) > 0.0), "画面不是全黑");
        let zeros = "    var a = TriAttr();\n    a.n0 = vec4<f32>(c.n0.xyz, 0.0);\n    a.n1 = vec4<f32>(c.n1.xyz, 0.0);\n    a.n2 = vec4<f32>(c.n2.xyz, 0.0);\n";
        let nans = "    let q = bitcast<f32>(0x7fc00000u + i % 7u);\n    var a = TriAttr(vec4<f32>(q), vec4<f32>(q), vec4<f32>(q), vec4<f32>(q), vec4<f32>(q), vec4<f32>(q));\n    a.n0 = vec4<f32>(c.n0.xyz, q);\n    a.n1 = vec4<f32>(c.n1.xyz, q);\n    a.n2 = vec4<f32>(c.n2.xyz, q);\n";
        let template = crate::gpu::kernel_template();
        assert_eq!(template.matches(zeros).count(), 1, "紧凑存法的读法改了，这条测试跟着改");
        let poisoned = crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()).unwrap().with_template(template.replace(zeros, nans));
        assert!(plain == render(&poisoned), "紧凑的内核读了省掉的格子");
    }

    /// 按功率挑灯的测试场景：一块 4 × 2.4 米、朝 +z 的漫反射板（两个实例拼成），上方 0.5 米处 12 盏 0.6 米见方、朝下的矩形面光，
    /// 功率从 1 瓦到 100 瓦按对数等分、强弱交错摆；相机在 3 米外正对着板。`glass`：多一个用不到的透射材质（内核换成 n2_closures
    /// 那一套函数）；`fog`：世界加均质散射体积（体积的直接光与 bm_rect_hits_range_vol）
    fn lamp_pick_pack(glass: bool, fog: bool) -> Pack {
        const N: usize = 12;
        let lights: Vec<Value> = (0..N).map(|k| json!({ "name": format!("l{k}"), "type": "area-rect", "size": [0.6, 0.6], "watts": 1, "color": [1, 1, 1], "visibleToCamera": false })).collect();
        let mut materials = vec![json!({ "name": "board", "closure": "surface", "params": { "baseColor": [0.5, 0.5, 0.5], "metallic": 0, "roughness": 1 } })];
        if glass {
            materials.push(json!({ "name": "glass", "closure": "surface", "params": { "baseColor": [1, 1, 1], "metallic": 0, "roughness": 0, "transmissionWeight": 1 } }));
        }
        let mut world = json!({ "color": [0, 0, 0], "visibleToCamera": true });
        if fog {
            world["volume"] = json!({ "homogeneous": true, "kind": "scatter", "color": [0.8, 0.8, 0.8], "density": 0.2 });
        }
        let mut p = parse_manifest(&json!({
            "format": "scene-pack/0.1", "id": "pack:lamp-pick@1", "units": { "meter": 1, "up": "Y", "hand": "right" },
            "geometry": { "file": "g.glb", "meshes": [{ "name": "board", "tris": 2, "attrs": ["position", "cornerNormal"] }] },
            "instances": { "file": "i.u32", "shape": [2, 4], "names": ["kit.a", "kit.b"], "class": ["part", "part"] },
            "materials": materials, "lights": lights, "world": world,
            "camera": { "type": "persp", "near": 0.1, "far": 100, "sensorHeight": 0.024 },
            "frames": { "count": 1,
                "instances": { "file": "f/i.f32", "shape": [1, 2, 16], "fields": ["mat16"] },
                "camera": { "file": "f/c.f32", "shape": [1, 17], "fields": ["mat16", "fovY"] },
                "lights": { "file": "f/l.f32", "shape": [1, N, 17], "fields": ["mat16", "watts"] } },
            "source": { "exporter": "unit@1", "blender": "5.2.3", "sha256": "0".repeat(64) }
        })).unwrap();
        let positions = vec![-1.0f32, -1.2, 0.0, 1.0, -1.2, 0.0, 1.0, 1.2, 0.0, -1.0, 1.2, 0.0];
        p.geometry = vec![world::Geometry { positions: positions.into(), normals: [0.0f32, 0.0, 1.0].repeat(4), uvs: vec![], indices: vec![0u32, 1, 2, 0, 2, 3].into(), groups: vec![], colors: vec![] }];
        p.rows = vec![[0, 0, 1, 0], [0, 0, 2, 0]];
        p.frames_instances.data = [-1.0f32, 1.0].iter().flat_map(|&x| Mat4::from_translation(Vec3::new(x, 0.0, 0.0)).to_cols_array()).collect();
        let mut cam = Mat4::from_translation(Vec3::new(0.0, 0.0, 3.0)).to_cols_array().to_vec();
        cam.push(0.8);
        p.frames_camera.data = cam;
        let rank = [0, 7, 3, 10, 5, 1, 8, 11, 2, 9, 4, 6];
        p.frames_lights.data = (0..N).flat_map(|k| {
            let mut r = Mat4::from_translation(Vec3::new(-1.5 + (k % 4) as f32, -0.8 + 0.8 * (k / 4) as f32, 0.5)).to_cols_array().to_vec();
            r.push(100f32.powf(rank[k] as f32 / 11.0));
            r
        }).collect();
        p
    }

    /// 世界进灯组的测试场景：一块朝 +z 的漫反射板，板前一小片不进灯组的自发光面片，上方一盏进 key 组、朝下的矩形面光，世界是
    /// 一张左亮右暗的 8 × 4 环境贴图（开环境的光源采样）。相机在 3 米外正对着板，板外看得到背景。`world`、`watts`、`glow`：世界的
    /// 亮度倍数、灯的功率、面片的自发光强度（0 就是关掉这一样）；`group`：`world.group`；`glass`：多一个用不到的透射材质（内核换成
    /// n2_closures 那一套函数）；`cloud`：板前多一个只有均质散射体积的方块（体积里对环境的直接光采样）
    fn world_group_pack(glass: bool, cloud: bool, world: f32, watts: f32, glow: f64, group: Option<&str>) -> Pack {
        let mut materials = vec![
            json!({ "name": "board", "closure": "surface", "params": { "baseColor": [0.5, 0.5, 0.5], "metallic": 0, "roughness": 0.6 } }),
            json!({ "name": "glow", "closure": "surface", "params": { "baseColor": [0, 0, 0], "metallic": 0, "roughness": 1, "emissionColor": [1, 0.6, 0.3], "emissionStrength": glow } }),
        ];
        if glass {
            materials.push(json!({ "name": "glass", "closure": "surface", "params": { "baseColor": [1, 1, 1], "metallic": 0, "roughness": 0, "transmissionWeight": 1 } }));
        }
        let mut w = json!({ "color": [0, 0, 0], "visibleToCamera": true, "env": { "file": "env.f32", "size": [8, 4] } });
        if cloud {
            materials.push(json!({ "name": "cloud", "closure": "volume_only", "params": {}, "volume": { "kind": "scatter", "homogeneous": true, "color": [0.9, 0.9, 0.9], "density": 2.0 } }));
        }
        let cloud_material = materials.len() as u32 - 1;
        let n = if cloud { 3 } else { 2 };
        let mut meshes = vec![json!({ "name": "board", "tris": 2, "attrs": ["position", "cornerNormal"] })];
        if cloud {
            meshes.push(json!({ "name": "cube", "tris": 12, "attrs": ["position", "cornerNormal"] }));
        }
        if let Some(g) = group {
            w["group"] = json!(g);
        }
        let mut p = parse_manifest(&json!({
            "format": "scene-pack/0.1", "id": "pack:world-group@1", "units": { "meter": 1, "up": "Y", "hand": "right" },
            "geometry": { "file": "g.glb", "meshes": meshes },
            "instances": { "file": "i.u32", "shape": [n, 4], "names": &["board", "glow", "cloud"][..n], "class": &["part"; 3][..n] },
            "materials": materials,
            "lights": [{ "name": "lamp", "type": "area-rect", "size": [0.6, 0.6], "watts": 1, "color": [1, 1, 1], "visibleToCamera": true, "group": "key" }],
            "world": w,
            "camera": { "type": "persp", "near": 0.1, "far": 100, "sensorHeight": 0.024 },
            "frames": { "count": 1,
                "instances": { "file": "f/i.f32", "shape": [1, n, 16], "fields": ["mat16"] },
                "camera": { "file": "f/c.f32", "shape": [1, 17], "fields": ["mat16", "fovY"] },
                "lights": { "file": "f/l.f32", "shape": [1, 1, 17], "fields": ["mat16", "watts"] } },
            "source": { "exporter": "unit@1", "blender": "5.2.3", "sha256": "0".repeat(64) }
        })).unwrap();
        let positions = vec![-1.0f32, -1.2, 0.0, 1.0, -1.2, 0.0, 1.0, 1.2, 0.0, -1.0, 1.2, 0.0];
        p.geometry = vec![world::Geometry { positions: positions.into(), normals: [0.0f32, 0.0, 1.0].repeat(4), uvs: vec![], indices: vec![0u32, 1, 2, 0, 2, 3].into(), groups: vec![], colors: vec![] }];
        p.rows = vec![[0, 0, 1, 0], [0, 1, 2, 0]];
        let mut placed = vec![Mat4::IDENTITY, Mat4::from_translation(Vec3::new(0.5, -0.4, 0.3)) * Mat4::from_scale(Vec3::splat(0.2))];
        if cloud {
            // 边长 1 的方块：六个面各四个顶点，面法线朝外
            let (mut positions, mut normals, mut indices) = (vec![], vec![], vec![]);
            for (k, nrm) in [Vec3::X, Vec3::NEG_X, Vec3::Y, Vec3::NEG_Y, Vec3::Z, Vec3::NEG_Z].into_iter().enumerate() {
                let (u, v) = (Vec3::new(nrm.y, nrm.z, nrm.x), Vec3::new(nrm.z, nrm.x, nrm.y));
                let (u, v) = if u.cross(v).dot(nrm) > 0.0 { (u, v) } else { (v, u) };
                for (a, b) in [(-0.5, -0.5), (0.5, -0.5), (0.5, 0.5), (-0.5, 0.5)] {
                    positions.extend((nrm * 0.5 + u * a + v * b).to_array());
                    normals.extend(nrm.to_array());
                }
                indices.extend([0u32, 1, 2, 0, 2, 3].map(|i| i + 4 * k as u32));
            }
            p.geometry.push(world::Geometry { positions: positions.into(), normals, uvs: vec![], indices: indices.into(), groups: vec![], colors: vec![] });
            p.rows.push([1, cloud_material, 3, 0]);
            placed.push(Mat4::from_translation(Vec3::new(-0.3, -0.5, 0.6)) * Mat4::from_scale(Vec3::splat(0.5)));
        }
        p.frames_instances.data = placed.iter().flat_map(|m| m.to_cols_array()).collect();
        let mut cam = Mat4::from_translation(Vec3::new(0.0, 0.0, 3.0)).to_cols_array().to_vec();
        cam.push(0.8);
        p.frames_camera.data = cam;
        let mut lamp = Mat4::from_translation(Vec3::new(-0.4, 0.3, 0.6)).to_cols_array().to_vec();
        lamp.push(watts);
        p.frames_lights.data = lamp;
        let spec = p.world_env_spec.clone().unwrap();
        let texels: Vec<[f32; 4]> = (0..32).map(|k| { let v = world * if k % 8 < 4 { 1.5 } else { 0.25 }; [v, v * 0.8, v * 0.6, 1.0] }).collect();
        p.world_env = Some(Arc::new(WorldEnv { brightest: texels.iter().map(|t| t[0]).fold(0.0, f32::max), spec, texels }));
        p
    }

    /// `world.group`：世界（相机直接看到的背景、反弹后逃逸到背景的光、对环境做的直接光采样）进它自己的灯组。场景同时有环境光、
    /// 一盏进 key 组的灯、一片不进灯组的自发光面片；普通、n2_closures、带物体均质体积三套内核各验四样：
    /// 一、写了 `world.group` 的颜色层与没写的在浮点容差内相同；二、世界组 + key 组 + 只留自发光那一张的颜色 = 颜色；
    /// 三、世界组那一层 = 关掉灯与自发光之后的颜色；四、key 组那一层 = 只留灯的那一张的颜色。同一个种子下各张的路径相同，
    /// 所以二到四按逐像素比。夹取全关（夹取之后各份不可加）。要显卡，没有就跳过
    #[test]
    fn world_group_collects_background_and_environment_light() {
        const SIZE: (u32, u32) = (48, 24);
        const SPP: u32 = 64;
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let render = |p: &Pack| {
            let mut sc = build(p, 0, SIZE, None, &presets(), None).unwrap().scene;
            let mut prep = crate::prepare_with_seed(g.hwrt, &mut sc, &mut vec![], Some(7)).unwrap();
            let mut params = prep.params;
            apply_world_env(p.world_env.as_deref(), &mut prep, &mut params);
            params.misc[0] = f32::MAX;
            params.integrator.sample_clamp_direct = 0.0;
            params.integrator.sample_clamp_indirect = 0.0;
            params.film = crate::gpu::KernelFilm::new(p.lightgroups().len() as u32);
            g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, params, SPP, false, &mut vec![]).unwrap()
        };
        // 两层逐像素之差的最大值，除以参照那一层的均值
        let apart = |a: &[[f32; 3]], b: &[[f32; 3]]| {
            let worst = a.iter().zip(b).flat_map(|(x, y)| (0..3).map(move |c| (x[c] as f64 - y[c] as f64).abs())).fold(0.0, f64::max);
            let mean = b.iter().flat_map(|y| y.iter().map(|v| *v as f64)).sum::<f64>() / (3 * b.len()) as f64;
            assert!(mean > 1e-3, "参照的那一层是黑的（均值 {mean}），这一项什么都没验到");
            worst / mean
        };
        for (glass, cloud) in [(false, false), (true, false), (false, true)] {
            let tag = format!("glass={glass} cloud={cloud}");
            let p = world_group_pack(glass, cloud, 1.0, 30.0, 4.0, Some("world"));
            assert_eq!((p.lightgroups(), p.world_lightgroup()), (vec!["key".to_string(), "world".to_string()], 2));
            let full = render(&p);
            let (key, world) = (&full.lightgroups[0], &full.lightgroups[1]);
            let plain = render(&world_group_pack(glass, cloud, 1.0, 30.0, 4.0, None));
            assert_eq!(plain.lightgroups.len(), 1, "{tag}：没写 world.group 时只有灯的那一组");
            let glow_only = render(&world_group_pack(glass, cloud, 0.0, 0.0, 4.0, Some("world")));
            let world_only = render(&world_group_pack(glass, cloud, 1.0, 0.0, 0.0, Some("world")));
            let key_only = render(&world_group_pack(glass, cloud, 0.0, 30.0, 0.0, Some("world")));
            let sum: Vec<[f32; 3]> = (0..full.color.len()).map(|i| [0, 1, 2].map(|c| world[i][c] + key[i][c] + glow_only.color[i][c])).collect();
            let got = [apart(&full.color, &plain.color), apart(&sum, &full.color), apart(world, &world_only.color), apart(key, &key_only.color)];
            eprintln!("{tag}：颜色层写与不写之差 {:.3e}，三份之和与颜色之差 {:.3e}，世界组与只留世界之差 {:.3e}，key 组与只留灯之差 {:.3e}", got[0], got[1], got[2], got[3]);
            assert!(got.iter().all(|d| *d < 1e-4), "{tag}：{got:?}");
            // 没写 world.group 时灯的那一组与写了的逐位相同（世界没有混进别的组）
            assert!(plain.lightgroups[0].iter().zip(key).all(|(a, b)| a.map(f32::to_bits) == b.map(f32::to_bits)), "{tag}：key 组变了");
        }
    }

    /// `world.group` 的解析：组名的写法同灯的 group；与灯同名就并进那一组，不同名排在灯的各组之后；没写时世界不进任何灯组
    #[test]
    fn world_group_takes_a_lightgroup_slot() {
        let mut v = manifest();
        assert_eq!(parse_manifest(&v).unwrap().world_lightgroup(), 0);
        let groups = parse_manifest(&v).unwrap().lightgroups();
        v["world"]["group"] = json!("env");
        let p = parse_manifest(&v).unwrap();
        assert_eq!(p.lightgroups(), groups.iter().cloned().chain(["env".to_string()]).collect::<Vec<_>>());
        assert_eq!(p.world_lightgroup() as usize, groups.len() + 1);
        v["world"]["group"] = json!(groups[1]);
        let p = parse_manifest(&v).unwrap();
        assert_eq!((p.lightgroups(), p.world_lightgroup()), (groups, 2));
        v["world"]["group"] = json!("no space");
        assert!(parse_manifest(&v).unwrap_err().to_string().contains("world.group"));
    }

    /// 12 盏本地灯（多于 RIS_EXACT：每个着色点挑一盏）功率差 100 倍时，按功率挑（灯表 x.w 是累积分布）与均匀挑（同一份灯表把 x.w
    /// 清成 0）收敛到同一个均值：两张图逐像素之差的均值在 4 个标准误以内，分成 8 块每块在 5 个标准误以内；按功率挑同一个种子两遍
    /// 逐位相同。普通、n2_closures、均质体积三套内核各跑一遍。把挑中概率从多重重要性采样的权重里拿掉，光源一侧（direct_light 与
    /// 体积的直接光）或材质一侧（bm_rect_hits 那三个）只拿一侧，两侧权重之和就不再是 1：普通内核上均值偏出 8 个标准误以上，这条
    /// 测试拦得住（实测偏约 36%）。夹取全关（夹取之后的期望随两侧权重变）。要显卡，没有就跳过
    #[test]
    fn power_picked_lamps_converge_to_the_uniform_mean() {
        const SIZE: (u32, u32) = (64, 32);
        const SPP: u32 = 256;
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let template = crate::gpu::kernel_template();
        let nee = [("select(ls.pdf, ls.pdf * pick_mis, k == lamp_end)", "ls.pdf"), ("power_heuristic(ls.pdf * pick_mis, phase_pdf_mis)", "power_heuristic(ls.pdf, phase_pdf_mis)")];
        let fwd = ("if (pick_on) { e.pdf *= lamp_pick_share(i); }", "");
        assert_eq!((template.matches(nee[0].0).count(), template.matches(nee[1].0).count(), template.matches(fwd.0).count()), (2, 1, 3), "挑中概率进权重的写法改了，这条测试跟着改");
        let mutant = |src: String| crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()).unwrap().with_template(src);
        let no_nee = mutant(nee.iter().fold(template.clone(), |s, (a, b)| s.replace(a, b)));
        let no_fwd = mutant(template.replace(fwd.0, fwd.1));
        // 每个像素三个通道的平均
        let render = |g: &crate::gpu::Gpu, p: &Pack, uniform: bool, seed: u64| -> Vec<f64> {
            let mut sc = build(p, 0, SIZE, None, &presets(), None).unwrap().scene;
            let prep = crate::prepare_with_seed(g.hwrt, &mut sc, &mut vec![], Some(seed)).unwrap();
            assert!(sc.lights.iter().any(|l| l.x[3] > 0.0), "功率不全相同，灯表要写累积分布");
            if uniform {
                sc.lights.iter_mut().for_each(|l| l.x[3] = 0.0);
            }
            let mut params = prep.params;
            params.misc[0] = f32::MAX;
            params.integrator.sample_clamp_direct = 0.0;
            params.integrator.sample_clamp_indirect = 0.0;
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, params, SPP, false, &mut vec![]).unwrap();
            f.color.iter().map(|c| (c[0] as f64 + c[1] as f64 + c[2] as f64) / 3.0).collect()
        };
        // 两张图逐像素之差的均值与它的标准误（各像素的随机数互不相关，两张图的种子不同）
        let diff = |a: &[f64], b: &[f64]| {
            let d: Vec<f64> = a.iter().zip(b).map(|(x, y)| x - y).collect();
            let n = d.len() as f64;
            let m = d.iter().sum::<f64>() / n;
            (m, (d.iter().map(|x| (x - m) * (x - m)).sum::<f64>() / (n - 1.0) / n).sqrt())
        };
        for (glass, fog, switch) in [(false, false, 0), (true, false, crate::gpu::F_TRANSMISSION), (false, true, crate::gpu::F_VOL_HOMO)] {
            let p = lamp_pick_pack(glass, fog);
            let features = crate::gpu::Kernel::new(&build(&p, 0, SIZE, None, &presets(), None).unwrap().scene, [0; crate::GROUPS]).features;
            assert!(features & crate::gpu::F_MANY_LOCAL != 0 && features & switch == switch, "内核特性 {features:#x}");
            let uniform = render(&g, &p, true, 1);
            let mean = uniform.iter().sum::<f64>() / uniform.len() as f64;
            let power = render(&g, &p, false, 2);
            assert!(power == render(&g, &p, false, 2), "按功率挑灯同一个种子两遍不同");
            let (d, se) = diff(&power, &uniform);
            eprintln!("glass {glass} fog {fog}：均匀挑的均值 {mean:.5}，按功率挑减均匀挑 {d:.6}（标准误 {se:.6}）");
            assert!(se < 0.01 * mean, "标准误 {se} 对均值 {mean} 太大，判不出几个百分点的偏差");
            assert!(d.abs() < 4.0 * se, "按功率挑与均匀挑的均值差 {d}，超过 4 个标准误（{se}）");
            // 分块再比一遍（4 × 2 块，每块底下主要是一两盏灯）：挑灯的概率与补偿对不上时，光会在灯与灯之间挪，整幅的和不一定变
            for (bx, by) in (0..8).map(|k| (k % 4, k / 4)) {
                let block = |img: &[f64]| (0..16 * 16).map(|k| img[(by * 16 + k / 16) * SIZE.0 as usize + bx * 16 + k % 16]).collect::<Vec<f64>>();
                let (db, sb) = diff(&block(&power), &block(&uniform));
                assert!(db.abs() < 5.0 * sb, "第 ({bx}, {by}) 块按功率挑与均匀挑的均值差 {db}，超过 5 个标准误（{sb}）");
            }
            if switch != 0 {
                continue;
            }
            for (side, bad) in [("光源一侧", &no_nee), ("材质一侧", &no_fwd)] {
                let (d, se) = diff(&render(bad, &p, false, 2), &uniform);
                eprintln!("  {side}的权重不乘挑中概率：差 {d:.6}（标准误 {se:.6}）");
                assert!(d.abs() > 8.0 * se, "{side}的权重不乘挑中概率，均值只偏了 {d}（标准误 {se}）：这条测试拦不住");
            }
        }
    }

    /// 软件求交（THREERT_HWRT=0）的设备不开光追特性，上传与出图不能用只有开了它才许的缓冲用途（如 BLAS_INPUT）。开设备之前就要
    /// 设好环境变量，所以在子进程里只跑这一条（要显卡，没有就跳过）
    #[test]
    fn software_traversal_renders_without_ray_tracing_features() {
        const NAME: &str = "pack::tests::software_traversal_renders_without_ray_tracing_features";
        if std::env::var("THREERT_HWRT").as_deref() != Ok("0") {
            let out = std::process::Command::new(std::env::current_exe().unwrap()).args([NAME, "--exact"]).env("THREERT_HWRT", "0").output().unwrap();
            let (stdout, stderr) = (String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            assert!(out.status.success() && stdout.contains("1 passed"), "软件求交没跑通：\n{stdout}\n{stderr}");
            return;
        }
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        assert!(!g.hwrt, "THREERT_HWRT=0 开的是软件求交的设备");
        let p = pack(1, true);
        let mut sc = build(&p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
        let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
        assert!(f.color.iter().flatten().any(|x| *x > 0.0), "画面不是全黑");
    }

    /// 同一份全是实例的场景用 `prepare_as` 准备两次，两次的顶点、三角形属性与实例记录逐位相同；`prepare_once` 准备出的也一样，
    /// 之后网格池放掉了
    #[test]
    fn preparing_a_scene_twice_gives_the_same_arrays() {
        let p = pack(1, true);
        let mut sc = build(&p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        assert!(sc.tris.is_empty() && !sc.instances.is_empty() && !sc.pool_tris.is_empty(), "全是实例的场景");
        let bits = |p: &crate::Prepared, sc: &crate::scene::Scene| {
            (bytemuck::cast_slice::<_, u32>(&p.tri_verts).to_vec(), bytemuck::cast_slice::<_, u32>(&sc.attrs).to_vec(), bytemuck::cast_slice::<_, u32>(&sc.gpu_instances).to_vec())
        };
        let first = crate::prepare_as(true, &mut sc, &mut vec![]).unwrap();
        let a = bits(&first, &sc);
        let again = crate::prepare_as(true, &mut sc, &mut vec![]).unwrap();
        assert!(a == bits(&again, &sc), "再准备一次，数组不同");
        let once = crate::prepare_once(true, &mut sc, &mut vec![], None).unwrap();
        assert!(a == bits(&once, &sc), "prepare_once 准备出的数组不同");
        assert!(sc.pool_tris.is_empty() && sc.pool_attrs.is_empty(), "prepare_once 之后网格池放掉了");
    }

    /// 拼进内核的几何函数、体积函数与材质函数是游戏自己写的 WGSL，可能直接读 `attrs`：带它们的场景三角形属性照完整的存法，读
    /// `uv` 的函数编得过（要显卡，没有就跳过）
    #[test]
    fn scenes_with_their_own_wgsl_keep_the_full_attrs() {
        let scene = || build(&pack(1, true), 0, (64, 32), None, &presets(), None).unwrap().scene;
        assert!(crate::gpu::Kernel::new(&scene(), [0; crate::GROUPS]).compact_attrs(), "这个包本来走紧凑的存法");
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let geometry = "fn gf_probe(i: GIn) -> GOut { var o = GOut(-1.0, vec3<f32>(0.0, 1.0, 0.0), 0u, vec2<f32>(0.0)); if attrs[0].uv.x > 0.5 { o.t = i.tmin; } return o; }";
        let volume = "fn vf_probe(i: VIn, p: array<vec4<f32>, 8>) -> VOut { return VOut(attrs[0].uv.x, vec3<f32>(1.0), vec3<f32>(0.0)); }";
        for (geometry_fns, volume_fns) in [(vec![("probe".to_string(), geometry.to_string(), String::new())], vec![]), (vec![], vec![("probe".to_string(), volume.to_string(), String::new())])] {
            let mut sc = scene();
            (sc.geometry_fns, sc.volume_fns) = (geometry_fns, volume_fns);
            let k = crate::gpu::Kernel::new(&sc, [0; crate::GROUPS]);
            assert!(!k.compact_attrs(), "带自己的 WGSL 的场景照完整的存法");
            let v = g.kernel_variant(&k, crate::gpu::FilmSwitches::default());
            assert!(v.flags().contains(&("compact_attrs", false)), "内核的编译开关与上传的格式不一致");
            crate::gpu::try_kernel_wgsl(&crate::gpu::kernel_source(&crate::gpu::kernel_template(), &k).unwrap(), &v).unwrap();
        }
        let material = "fn material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { var o = base; o.roughness = attrs[0].uv.x; return o; }";
        g.check_wgsl(Some(material), crate::gpu::KernelSwitches::default(), g.hwrt).unwrap();
    }

    /// 节点图端到端（要显卡，没有就跳过）：一张算出常数的图渲出来，与把那几个常数直接写进材质参数的包逐字节相同；
    /// 拿掉图、参数不动就不同（图确实改了材质）。图里的数都取二进制下精确的，两边的浮点结果相同。
    /// 没有节点图的包编出的内核不带节点图的代码；清单里的 graph 读得出来，带了图而又带图案节点的材质读入时就不收。
    #[test]
    fn a_node_graph_that_computes_constants_renders_like_those_constants() {
        let graph = serde_json::json!({
            "nodes": [
                { "id": "r", "type": "math", "operation": "multiply_add", "clamp": false, "inputs": { "a": 0.5, "b": 0.5, "c": 0.25 } },
                { "id": "c", "type": "mix", "blend": "mix", "clamp": false, "inputs": { "fac": 0.5, "color1": [1.0, 0.5, 0.25], "color2": [0.0, 0.0, 0.0] } }
            ],
            "outputs": { "roughness": { "node": "r", "output": "value" }, "baseColor": { "node": "c", "output": "color" } }
        });
        let mut plain = pack(0, false);
        plain.materials[0].pattern.clear();
        plain.materials[0].params = Params { base_color: Some([0.5, 0.25, 0.125]), metallic: Some(0.0), roughness: Some(0.5), ..Default::default() };
        let mut bare = plain.clone();
        bare.materials[0].params = Params { base_color: Some([0.9, 0.9, 0.9]), metallic: Some(0.0), roughness: Some(0.1), ..Default::default() };
        let mut graphed = bare.clone();
        graphed.materials[0].graph = Some(crate::nodegraph::Graph::parse(&graph, "g").unwrap());

        let scene = |p: &Pack| build(p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        let none = crate::gpu::Kernel::new(&scene(&plain), [0; crate::GROUPS]);
        assert!(none.graph_functions.is_empty() && none.graph_dispatch.is_empty());
        let some = crate::gpu::Kernel::new(&scene(&graphed), [0; crate::GROUPS]);
        assert!(some.graph_functions.contains("fn svm_math(") && some.graph_functions.contains("fn node_graph_0(") && some.graph_dispatch.contains("node_graph_0(sd, r.inputs, width)"));
        assert_ne!(none.hash, some.hash);
        // 编译缓存按内核的哈希取（gpu.rs `cached`，封顶后整个清掉）：同一张图哈希相同，图里只差一个常数哈希就不同
        assert_eq!(crate::gpu::Kernel::new(&scene(&graphed), [0; crate::GROUPS]).hash, some.hash);
        let mut other = bare.clone();
        let g2 = serde_json::to_string(&graph).unwrap().replace("0.25", "0.375");
        other.materials[0].graph = Some(crate::nodegraph::Graph::parse(&serde_json::from_str(&g2).unwrap(), "g").unwrap());
        assert_ne!(crate::gpu::Kernel::new(&scene(&other), [0; crate::GROUPS]).hash, some.hash);

        let m = |extra: serde_json::Value| {
            let mut v = serde_json::json!({ "name": "m", "closure": "surface", "params": { "baseColor": [0.5, 0.5, 0.5], "metallic": 0.0, "roughness": 0.5 }, "graph": graph });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            material(&v, "materials[0]")
        };
        assert_eq!(m(serde_json::json!({})).unwrap().graph, graphed.materials[0].graph, "清单里的 graph 读出来就是这张图");
        let e = m(serde_json::json!({ "pattern": [{ "node": "bevel", "radius": 0.01, "samples": 4, "out": "normal" }] })).unwrap_err();
        assert_eq!((e.code, e.at.as_str()), (UNSUPPORTED, "materials[0].graph"));

        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let render = |p: &Pack| {
            let mut sc = scene(p);
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            bytemuck::cast_slice::<[f32; 3], u8>(&f.color).to_vec()
        };
        let want = render(&plain);
        assert!(want.chunks(4).any(|x| f32::from_le_bytes(x.try_into().unwrap()) > 0.0), "场景是黑的，比不出东西");
        assert_eq!(render(&graphed), want, "节点图算出的常数与写进参数的常数应渲得逐字节相同");
        assert_ne!(render(&bare), want, "拿掉节点图画面应不同");

        // Blender 5.2.3 bakes samples at k/256. At the interior tie, sample 128 takes the last tied stop.
        let mut step = json!({
            "nodes": [{"id": "step", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb",
                "elements": [
                    {"position": 0, "color": [1, 0, 0]}, {"position": 0.5, "color": [1, 0, 0]},
                    {"position": 0.5, "color": [0, 1, 0]}, {"position": 1, "color": [0, 1, 0]}],
                "inputs": {"fac": 0.5}}],
            "outputs": {"baseColor": {"node": "step", "output": "color"}}
        });
        for (fac, color) in [(127.0/256.0, [1.0, 0.0, 0.0]), (127.5/256.0, [0.5, 0.5, 0.0]), (0.5, [0.0, 1.0, 0.0])] {
            step["nodes"][0]["inputs"]["fac"] = json!(fac);
            let mut expected = plain.clone();
            expected.materials[0].params.base_color = Some(color);
            let mut from_graph = plain.clone();
            from_graph.materials[0].graph = Some(crate::nodegraph::Graph::parse(&step, "g").unwrap());
            assert_eq!(render(&from_graph), render(&expected), "ColorRamp fac={fac}");
        }
    }

    /// 北冥：节点图的代码在内核里只内联一份，同时带薄壁与 Cycles 透射标志的材质的图另外进阴影求值（shader.wgsl `shader_eval_inputs_thin`）。
    /// 阴影求值在内核里内联十来处，别的材质的图走不到那里，拼进去却让整张分发复制十来份：二十张图的场景，驱动编译的时间与内存
    /// 翻了几倍（Windows 上编到十几 GB 还没编完）。不用显卡：照拼好的内核（naga 读进来）的调用图数每张图被内联几份。
    /// 顺带查那一份与 `shader_eval_inputs` 除了标记（注释）逐字相同。
    #[test]
    fn node_graphs_inline_once_and_thin_glass_graphs_also_into_shadows() {
        use std::collections::HashMap;
        let graph = |c: f64| crate::nodegraph::Graph::parse(&json!({
            "nodes": [{ "id": "r", "type": "math", "operation": "multiply_add", "clamp": false, "inputs": { "a": 0.5, "b": 0.5, "c": c } }],
            "outputs": { "roughness": { "node": "r", "output": "value" } }
        }), "g").unwrap();
        let mut p = pack(0, false);
        p.materials[0].pattern.clear();
        p.materials[0].graph = Some(graph(0.25));
        let mut sc = build(&p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        // 再加三个带图的材质（函数体不同，各编一个 node_graph_<k>，k 按材质号排）：只带薄壁、薄壁与 Cycles 透射都带、只带 Cycles 透射
        let m = sc.materials[sc.graphs[0].0 as usize];
        for (c, flags) in [(0.375, scene::MATERIAL_FLAG_THIN_WALLED), (0.5, scene::MATERIAL_FLAG_CYCLES_TRANSMISSION | scene::MATERIAL_FLAG_THIN_WALLED), (0.625, scene::MATERIAL_FLAG_CYCLES_TRANSMISSION)] {
            sc.materials.push(scene::GpuMaterial { flags: m.flags | flags, ..m });
            sc.graphs.push((sc.materials.len() as u32 - 1, crate::nodegraph::compile(&graph(c), "m", "g").unwrap()));
        }
        let k = crate::gpu::Kernel::new(&sc, [0; crate::GROUPS]);
        assert_ne!(k.features & crate::gpu::F_TRANSMISSION, 0, "阴影求值只编进带透射的内核");
        let src = crate::gpu::kernel_source(&crate::gpu::kernel_template(), &k).unwrap();
        for hwrt in [false, true] {
            let wgsl = crate::gpu::kernel_wgsl(&src, &crate::gpu::KernelVariant::new(hwrt, crate::gpu::KernelSwitches::default(), k.features));
            let module = naga::front::wgsl::parse_str(&wgsl).unwrap();
            fn calls(b: &naga::Block, out: &mut Vec<naga::Handle<naga::Function>>) {
                for s in b.iter() {
                    match s {
                        naga::Statement::Call { function, .. } => out.push(*function),
                        naga::Statement::Block(b) => calls(b, out),
                        naga::Statement::If { accept, reject, .. } => [accept, reject].into_iter().for_each(|b| calls(b, out)),
                        naga::Statement::Switch { cases, .. } => cases.iter().for_each(|c| calls(&c.body, out)),
                        naga::Statement::Loop { body, continuing, .. } => [body, continuing].into_iter().for_each(|b| calls(b, out)),
                        _ => {}
                    }
                }
            }
            let callees = |f: &naga::Function| {
                let mut v = vec![];
                calls(&f.body, &mut v);
                v
            };
            let by_name: HashMap<&str, naga::Handle<naga::Function>> = module.functions.iter().filter_map(|(h, f)| Some((f.name.as_deref()?, h))).collect();
            // 从 `f` 内联到 `to` 的份数：调用路径的条数（这门语言没有递归）
            fn copies(m: &naga::Module, f: naga::Handle<naga::Function>, to: naga::Handle<naga::Function>, memo: &mut HashMap<naga::Handle<naga::Function>, usize>) -> usize {
                if let Some(&n) = memo.get(&f) {
                    return n;
                }
                let mut v = vec![];
                calls(&m.functions[f].body, &mut v);
                let n = v.into_iter().map(|c| usize::from(c == to) + copies(m, c, to, memo)).sum();
                memo.insert(f, n);
                n
            }
            for ep in &module.entry_points {
                let in_entry = |to: &str| callees(&ep.function).into_iter().map(|c| usize::from(c == by_name[to]) + copies(&module, c, by_name[to], &mut HashMap::new())).sum::<usize>();
                let shadows = in_entry("shader_eval_shadow_cycles");
                assert!(shadows > 1, "入口 {} 里阴影求值只内联了 {shadows} 份，这条测试量不出复制", ep.name);
                for (name, want) in [("node_graph_0", 1), ("node_graph_1", 1), ("node_graph_2", 1 + shadows), ("node_graph_3", 1)] {
                    assert_eq!(in_entry(name), want, "入口 {} 里 {name} 内联的份数（硬件求交 {hwrt}）：阴影求值只许调得到同时带薄壁与透射标志的材质的图", ep.name);
                }
            }
        }
        let shader = crate::gpu::without_comments(include_str!("../shaders/shader.wgsl"));
        let text = |name: &str| {
            let at = shader.find(&format!("fn {name}(")).unwrap() + 3 + name.len();
            let mut depth = 0;
            let end = at + shader[at..].char_indices().find(|&(_, c)| {
                depth += i32::from(c == '{') - i32::from(c == '}');
                c == '}' && depth == 0
            }).unwrap().0;
            shader[at..=end].lines().filter(|l| !l.trim().is_empty()).collect::<Vec<_>>().join("\n")
        };
        assert_eq!(text("shader_eval_inputs_thin"), text("shader_eval_inputs"), "阴影求值用的那一份要与 shader_eval_inputs 逐字相同");
    }

    #[test]
    fn exported_bump_width_reaches_both_height_offsets_and_normal_reconstruction() {
        let mut graph = crate::nodegraph::tests::grainy();
        let bump = graph["nodes"].as_array().unwrap().iter().position(|n| n["type"] == "bump").unwrap();
        for (width, invert) in [(0.05, false), (0.1, true), (0.5, false)] {
            graph["nodes"][bump]["inputs"]["filterWidth"] = json!(width);
            graph["nodes"][bump]["invert"] = json!(invert);
            let parsed = crate::nodegraph::Graph::parse(&graph, "graph").unwrap();
            let code = crate::nodegraph::compile(&parsed, "ball", "graph").unwrap();
            for offset in [1, 2] {
                assert!(code.contains(&format!("node_graph_texco_object(sd, width, {offset}u, {width})")));
            }
            let normal = code.lines().find(|line| line.contains("svm_node_set_bump(")).unwrap();
            assert!(normal.ends_with(&format!("0.01, {invert}, {width});")), "{normal}");
        }
    }

    /// 高光等级与各向异性/切线端到端（要显卡，没有就跳过）：
    /// 1. 节点图算出的常数高光等级与写进 params.specularIorLevel 的包逐字节相同，改回 0 时画面变暗（电介质高光关闭）；
    /// 2. 金属面开各向异性 + 径向切线：同一包渲两遍逐字节相同，切线轴从 x 换到 z 画面不同，且各向异性金属与各向同性不同。
    #[test]
    fn specular_ior_level_and_anisotropic_tangent_render_end_to_end() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let scene = |p: &Pack| build(p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        let render = |p: &Pack| {
            let mut sc = scene(p);
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            bytemuck::cast_slice::<[f32; 3], u8>(&f.color).to_vec()
        };

        // 1. 高光等级（非金属、底色 0，只剩电介质高光）
        let mut s_hi = pack(0, false);
        s_hi.materials[0].pattern.clear();
        s_hi.materials[0].params = Params { base_color: Some([0.0, 0.0, 0.0]), metallic: Some(0.0), roughness: Some(0.3), specular_ior_level: Some(1.0), ..Default::default() };
        let mut s_zero = s_hi.clone();
        s_zero.materials[0].params.specular_ior_level = Some(0.0);
        let mut s_graph = s_zero.clone();
        s_graph.materials[0].graph = Some(crate::nodegraph::Graph::parse(&json!({
            "nodes": [{ "id": "s", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.5, "b": 0.5, "c": 0.0 } }],
            "outputs": { "specularIorLevel": { "node": "s", "output": "value" } }
        }), "g").unwrap());
        let img_hi = render(&s_hi);
        let img_zero = render(&s_zero);
        assert_eq!(render(&s_graph), img_hi, "节点图算出的高光等级应与常数 params 逐字节相同");
        assert_ne!(img_hi, img_zero, "高光等级 1.0 与 0.0 的电介质高光画面应不同");

        // 2. 各向异性 + 切线（纯金属、粗糙度 0.35，点光偏斜照亮）
        let aniso_pack = |axis: &str, aniso: f64| {
            let mut p = pack(0, false);
            p.materials[0].pattern.clear();
            p.materials[0].params = Params { base_color: Some([0.9, 0.9, 0.9]), metallic: Some(1.0), roughness: Some(0.35), anisotropic: Some(aniso), ..Default::default() };
            let tan = json!({
                "nodes": [
                    { "id": "co", "type": "texture_coordinate", "inputs": {} },
                    { "id": "tan", "type": "tangent", "directionType": "radial", "axis": axis, "inputs": { "generated": { "node": "co", "output": "object" } } }
                ],
                "outputs": { "tangent": { "node": "tan", "output": "tangent" } }
            });
            p.materials[0].graph = Some(crate::nodegraph::Graph::parse(&tan, "g").unwrap());
            p
        };
        let ax = aniso_pack("x", 0.85);
        let az = aniso_pack("z", 0.85);
        let iso = aniso_pack("x", 0.0);
        let img_ax = render(&ax);
        assert_eq!(render(&ax), img_ax, "各向异性场景渲两遍应逐字节相同");
        assert_ne!(img_ax, render(&az), "切线轴 x 与 z 应渲出不同高光");
        assert_ne!(img_ax, render(&iso), "各向异性 0.85 与 0.0 应渲出不同高光");
    }

    /// 噪声那一条链的端到端（要显卡，没有就跳过）：底色接「物体坐标 → Mapping → 噪声 → 色带」，图从清单的 JSON 读进来。
    /// 同一个包渲两遍颜色逐字节相同；底色换成等价的常数（色带在噪声取 0.5 时的颜色）画面不同，说明图真的在起作用。
    /// 颗粒凹凸的图同样渲两遍相同、改了画面。发光的材质带物体坐标的图建场景时就拒（内核把它摊平在世界空间里，拿不到实例的矩阵）。
    #[test]
    fn a_noise_graph_on_object_coordinates_renders_the_same_twice() {
        let graph = serde_json::json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "map", "type": "mapping", "vectorType": "point",
                  "inputs": { "vector": { "node": "co", "output": "object" }, "location": [0.1, 0.2, 0.3], "rotation": [0.0, 0.0, 0.5], "scale": [8.0, 8.0, 8.0] } },
                { "id": "grain", "type": "noise_texture", "dimensions": "3d", "noiseType": "fbm", "normalize": true,
                  "inputs": { "vector": { "node": "map", "output": "vector" }, "scale": 2.0, "detail": 3.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                { "id": "ramp", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb",
                  "elements": [{ "position": 0.3, "color": [0.9, 0.2, 0.1] }, { "position": 0.7, "color": [0.1, 0.3, 0.9] }],
                  "inputs": { "fac": { "node": "grain", "output": "fac" } } }
            ],
            "outputs": { "baseColor": { "node": "ramp", "output": "color" } }
        });
        let read = |params: serde_json::Value, graph: Option<&serde_json::Value>| {
            let mut v = serde_json::json!({ "name": "grain", "closure": "surface", "params": params });
            if let Some(g) = graph {
                v["graph"] = g.clone();
            }
            material(&v, "materials[0]").unwrap()
        };
        let params = serde_json::json!({ "baseColor": [0.5, 0.25, 0.5], "metallic": 0.0, "roughness": 0.5 });
        let mut constant = pack(0, false);
        constant.materials[0] = read(params.clone(), None);
        let mut graphed = constant.clone();
        graphed.materials[0] = read(params, Some(&graph));
        let scene = |p: &Pack| build(p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        let k = crate::gpu::Kernel::new(&scene(&graphed), [0; crate::GROUPS]);
        assert!(k.graph_functions.contains("fn node_graph_texco_object(") && k.graph_functions.contains("svm_node_tex_noise_fbm_3d("));

        // 自发光场景（emission_sampling = NONE）下，带非单位变换的发光实例保持实例化（保留逆变换供切线/物体坐标求值）
        let mut glowing = graphed.clone();
        glowing.materials[0].params.emission_strength = Some(1.0);
        let glowing_sc = build(&glowing, 0, (64, 32), None, &presets(), None).unwrap().scene;
        assert!(!glowing_sc.sample_emission);
        assert!(!glowing_sc.instances.is_empty(), "非单位变换自发光实例应保持实例化而非摊平");
        check_traversal(&glowing_sc, true).unwrap();
        assert_eq!(check_traversal(&glowing_sc, false).unwrap_err().code, UNSUPPORTED);

        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let render = |p: &Pack| {
            let mut sc = scene(p);
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            bytemuck::cast_slice::<[f32; 3], u8>(&f.color).to_vec()
        };
        let once = render(&graphed);
        assert!(once.chunks(4).any(|x| f32::from_le_bytes(x.try_into().unwrap()) > 0.0), "场景是黑的，比不出东西");
        assert_eq!(render(&graphed), once, "同一个包渲两遍应逐字节相同");
        assert_ne!(render(&constant), once, "底色换成常数画面应不同");
        // 颗粒凹凸（噪声当高度，三遍求值）同样渲两遍相同、与不带凹凸的不同
        let mut bumpy = constant.clone();
        bumpy.materials[0].graph = Some(crate::nodegraph::Graph::parse(&crate::nodegraph::tests::grainy(), "g").unwrap());
        let b = render(&bumpy);
        assert_eq!(render(&bumpy), b);
        assert_ne!(b, render(&constant), "凹凸应改了画面");
    }

    /// 物体坐标的图：底色接「物体坐标 → Mapping → 噪声 → 色带」，两个实例各平移了 ±1。
    fn object_noise(location: [f64; 3]) -> Pack {
        let graph = serde_json::json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "map", "type": "mapping", "vectorType": "point",
                  "inputs": { "vector": { "node": "co", "output": "object" }, "location": location, "rotation": [0.0, 0.0, 0.0], "scale": [8.0, 8.0, 8.0] } },
                { "id": "grain", "type": "noise_texture", "dimensions": "3d", "noiseType": "fbm", "normalize": true,
                  "inputs": { "vector": { "node": "map", "output": "vector" }, "scale": 1.0, "detail": 2.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                { "id": "ramp", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb",
                  "elements": [{ "position": 0.3, "color": [0.9, 0.2, 0.1] }, { "position": 0.7, "color": [0.1, 0.3, 0.9] }],
                  "inputs": { "fac": { "node": "grain", "output": "fac" } } }
            ],
            "outputs": { "baseColor": { "node": "ramp", "output": "color" } }
        });
        let mut p = pack(0, false);
        p.materials[0] = material(&serde_json::json!({ "name": "grain", "closure": "surface", "params": { "baseColor": [0.5, 0.5, 0.5], "metallic": 0.0, "roughness": 0.5 }, "graph": graph }), "materials[0]").unwrap();
        p
    }

    /// 整个场景（两个实例、相机、灯）一起平移 d：矩阵第 12 到 14 个数是平移
    fn shifted(mut p: Pack, d: [f32; 3]) -> Pack {
        for (t, stride) in [(&mut p.frames_instances, 16), (&mut p.frames_camera, 19), (&mut p.frames_lights, 17)] {
            for row in t.data.chunks_mut(stride) {
                for c in 0..3 {
                    row[12 + c] += d[c];
                }
            }
        }
        p
    }

    /// 两帧的包：第 1 帧是第 0 帧整个（实例、相机、灯）平移 d。
    fn two_frames(p: Pack, d: [f32; 3]) -> Pack {
        let next = shifted(p.clone(), d);
        let mut p = p;
        p.count = 2;
        for (t, n) in [(&mut p.frames_instances, &next.frames_instances), (&mut p.frames_camera, &next.frames_camera), (&mut p.frames_lights, &next.frames_lights)] {
            t.shape[0] = 2;
            t.data.extend_from_slice(&n.data);
        }
        check_tables(&p).unwrap();
        p
    }

    /// 快门里的物体坐标：每个时刻的场景照那一刻插值后的实例矩阵建（`build_at`），软件求交的检查对每个时刻的场景照样生效
    /// （读入时是单位阵、快门里才被移开的实例也拦得住）；硬件求交下（要显卡，没有就跳过）每个时刻用那一刻的实例记录，
    /// 整个场景在快门里匀速平移时，开快门渲出的画面与不动时几乎一样（平均差远小于噪声滑半段的画面与不动时的差）。
    #[test]
    fn object_coordinates_follow_the_object_inside_the_shutter() {
        let scene = |p: &Pack| build(p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        // 第 0 行在第 0 帧是单位阵、第 1 帧平移：读入（第 0 帧）不记，快门里的时刻要记
        let mut p = two_frames(object_noise([0.0; 3]), [0.5, 0.0, 0.0]);
        p.frames_instances.data[..16].copy_from_slice(&Mat4::IDENTITY.to_cols_array());
        let at_open = scene(&p);
        assert!(at_open.object_space.iter().all(|w| !w.contains("第 0 行")), "{:?}", at_open.object_space);
        let mid = build_at(&mut p, 0, 0.5, (64, 32), None, &presets(), None).unwrap().scene;
        assert!(mid.object_space.iter().any(|w| w.contains("第 0 行")), "{:?}", mid.object_space);
        assert_eq!(check_traversal(&mid, false).unwrap_err().code, UNSUPPORTED);

        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        if !g.hwrt {
            return eprintln!("skipped: 这块显卡没有硬件求交，上面已核对软件求交报错");
        }
        let spp = 16;
        let still = |p: &Pack| {
            let mut sc = scene(p);
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, spp, false, &mut vec![]).unwrap().color
        };
        // 快门里灯不插值（取第 k 帧的），所以这里只靠均匀的背景光照亮：整个场景平移时光照不变
        let lit = |mut p: Pack| {
            for row in p.frames_lights.data.chunks_mut(17) {
                row[16] = 0.0;
            }
            p.world_color = [1.0, 1.0, 1.0];
            p
        };
        let d = [0.37f32, 0.21, 0.0];
        let mut moving = two_frames(lit(object_noise([0.0; 3])), d);
        let mut sc = scene(&moving);
        let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
        let (steps, mut i) = (4u32, 0u32);
        let mut next = || -> Result<Option<crate::gpu::ShutterStep>> {
            if i == steps {
                return Ok(None);
            }
            let mut sc = build_at(&mut moving, 0, (f64::from(i) + 0.5) / f64::from(steps), (64, 32), None, &presets(), None)?.scene;
            check_traversal(&sc, true)?;
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let params = prep.params;
            i += 1;
            Ok(Some(crate::gpu::ShutterStep { scene: sc, prep, params, samples: spp / steps }))
        };
        let blurred = g.render_shutter(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, spp, false, &mut vec![], Some(&mut next)).unwrap().color;
        let a = still(&lit(object_noise([0.0; 3])));
        // 噪声在物体上滑了半段（快门里平均的位移）的画面
        let slid = still(&lit(object_noise([(d[0] * 4.0) as f64, (d[1] * 4.0) as f64, 0.0])));
        let diff = |x: &[[f32; 3]], y: &[[f32; 3]]| x.iter().zip(y).map(|(p, q)| (0..3).map(|c| (p[c] - q[c]).abs()).sum::<f32>()).sum::<f32>() / x.len() as f32;
        let (same, wrong) = (diff(&a, &blurred), diff(&a, &slid));
        assert!(wrong > 0.0 && same < 0.1 * wrong, "开快门与不动的平均差 {same}，噪声滑半段时 {wrong}");
    }

    /// 物体坐标跟着物体走：软件求交拿不到实例的矩阵，带非单位变换的实例在渲染前就报错（不悄悄算成世界坐标）；矩阵是单位阵的、
    /// 发光而被摊平的实例照样能渲。硬件求交下（要显卡，没有就跳过）整个场景平移一段之后，画面与平移前几乎一样
    /// （平均差远小于「噪声在物体表面上滑了同样一段」的画面与平移前的差）。
    #[test]
    fn object_coordinates_follow_the_object() {
        let scene = |p: &Pack| build(p, 0, (64, 32), None, &presets(), None).unwrap().scene;
        let moved = scene(&object_noise([0.0; 3]));
        assert_eq!(moved.object_space.len(), 2, "两个实例都平移了");
        let e = check_traversal(&moved, false).unwrap_err();
        assert!(e.code == UNSUPPORTED && e.message.contains("材质 grain") && e.message.contains("软件求交"), "{}", e.message);
        check_traversal(&moved, true).unwrap();
        // 矩阵是单位阵：软件求交也对；发光的材质建场景时摊平，单位阵时同样能渲，平移了就报错
        let mut still = object_noise([0.0; 3]);
        still.rows.truncate(1);
        still.names.truncate(1);
        still.frames_instances.data = Mat4::IDENTITY.to_cols_array().to_vec();
        still.frames_instances.shape = vec![1, 1, 16];
        let sc = scene(&still);
        assert!(sc.object_space.is_empty());
        check_traversal(&sc, false).unwrap();
        let mut glowing = still.clone();
        glowing.materials[0].params.emission_strength = Some(1.0);
        build(&glowing, 0, (64, 32), None, &presets(), None).unwrap();
        let mut glowing = object_noise([0.0; 3]);
        glowing.materials[0].params.emission_strength = Some(1.0);
        let glowing_sc = build(&glowing, 0, (64, 32), None, &presets(), None).unwrap().scene;
        assert!(!glowing_sc.sample_emission && !glowing_sc.instances.is_empty());
        assert_eq!(glowing_sc.object_space.len(), 2, "带物体坐标的非单位阵自发光实例应保持实例化并受软件求交拦截");
        check_traversal(&glowing_sc, true).unwrap();
        assert_eq!(check_traversal(&glowing_sc, false).unwrap_err().code, UNSUPPORTED);

        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        if !g.hwrt {
            return eprintln!("skipped: 这块显卡没有硬件求交，上面已核对软件求交报错");
        }
        let render = |p: &Pack| {
            let mut sc = scene(p);
            check_traversal(&sc, g.hwrt).unwrap();
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            f.color
        };
        let d = [0.37f32, 0.21, 0.0];
        let a = render(&object_noise([0.0; 3]));
        let b = render(&shifted(object_noise([0.0; 3]), d));
        // 噪声滑了 d 的画面：物体坐标若错成世界坐标，平移后看到的就是它。Mapping 先乘 scale 再加 location
        let slid = render(&shifted(object_noise([(d[0] * 8.0) as f64, (d[1] * 8.0) as f64, 0.0]), d));
        let diff = |x: &[[f32; 3]], y: &[[f32; 3]]| x.iter().zip(y).map(|(p, q)| (0..3).map(|c| (p[c] - q[c]).abs()).sum::<f32>()).sum::<f32>() / x.len() as f32;
        let (same, wrong) = (diff(&a, &b), diff(&a, &slid));
        assert!(wrong > 0.0 && same < 0.1 * wrong, "平移后与平移前的平均差 {same}，噪声滑动时 {wrong}");
    }

    #[test]
    fn mirrored_instances_have_flipped_geometric_normals_and_their_ids() {
        let p = pack(1, true);
        check_tables(&p).unwrap();
        let b = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        for x in &b.placed {
            let (_, raw, used) = x.probe.unwrap();
            let d: f64 = (0..3).map(|c| raw[c] * used[c]).sum();
            assert!(if p.rows[x.row][3] == 1 { d < 0.0 } else { d > 0.0 }, "第 {} 行：used·raw = {d}", x.row);
            let o = x.object.unwrap() as usize;
            assert_eq!(b.scene.object_ext[o].entity_id, p.rows[x.row][2] as f32);
            assert_eq!(b.scene.object_ext[o].object_flag, if p.rows[x.row][3] == 1 { scene::SD_OBJECT_NEGATIVE_SCALE } else { 0 });
        }
        assert_eq!(b.placed.iter().map(|x| x.triangles).sum::<usize>(), 2);
        // 镜像标记与行列式不一致的包不收（SP3）
        assert_eq!(check_tables(&pack(0, true)).unwrap_err().at, "instances.file");
    }

    /// 核对记录的 raw 照这一帧变形之后的顶点算（SP7、契约 5.13）：第 1、2 帧变形把板绕 x 轴翻过来半圈，raw 跟着翻，和内核用的几何法线
    /// 同向；拿几何文件里的顶点算 raw 时这里点积是负的，SP7 会把没镜像的行错判成取反了。
    #[test]
    fn normal_probes_follow_the_deformed_vertices() {
        let p = deforming(2, |_| glam::DMat4::IDENTITY, |k, v| if k == 0.0 { (v, Vec3::Z) } else { (Vec3::new(v.x, -v.y, -v.z), -Vec3::Z) });
        for k in 0..3 {
            let b = build(&p, k, (64, 32), None, &presets(), None).unwrap();
            for x in b.placed.iter().filter(|x| x.drawn) {
                let (_, raw, used) = x.probe.unwrap();
                let d: f64 = (0..3).map(|c| raw[c] * used[c]).sum();
                assert!(if p.rows[x.row][3] == 1 { d < 0.0 } else { d > 0.0 }, "第 {k} 帧第 {} 行：used·raw = {d}", x.row);
            }
        }
    }

    #[test]
    fn zero_scale_rows_are_not_drawn() {
        let mut p = pack(0, false);
        for x in &mut p.frames_instances.data[16..16 + 12] {
            *x = 0.0;
        }
        let b = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        assert_eq!(b.placed.iter().map(|x| (x.drawn, x.triangles)).collect::<Vec<_>>(), vec![(true, 1), (false, 0)]);
        // 九个数不全为 0、行列式为 0（压扁成 yz 平面上的一个面）：建了，但内核不画
        let mut p = pack(0, false);
        for x in &mut p.frames_instances.data[16..16 + 3] {
            *x = 0.0;
        }
        let b = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        assert_eq!(b.placed.iter().map(|x| (x.drawn, x.triangles)).collect::<Vec<_>>(), vec![(true, 1), (false, 0)]);
    }

    /// 实例表 0 行的包是合法的（契约的 shape 两个数都只要求不小于 0）：建得出来，什么都不画，不越界。
    #[test]
    fn a_pack_without_instances_builds() {
        let mut v = manifest();
        v["instances"] = json!({ "file": "i.u32", "shape": [0, 4], "names": [], "class": [] });
        v["frames"]["instances"]["shape"] = json!([1, 0, 16]);
        v["lights"][0].as_object_mut().unwrap().remove("link");
        let mut p = parse_manifest(&v).unwrap();
        let base = pack(0, false);
        p.geometry = base.geometry.clone();
        p.frames_camera.data = base.frames_camera.data.clone();
        p.frames_lights.data = base.frames_lights.data.clone();
        check_tables(&p).unwrap();
        let b = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        assert!(b.placed.is_empty() && b.scene.instances.is_empty());
    }

    /// 相机与灯的矩阵只查实际要用的列：用到的列压扁成 0、共线，或小到单精度单位化不出（行列式按双精度算并不是 0）的，
    /// 报「这里装不了」并指出是哪张表；用不到的列压扁成 0 的照收。相机用 -Z、Y；面光（可见不可见一样）用 -Z、X；点光一列都
    /// 不用；平行光那一行不读。
    #[test]
    fn camera_and_lights_refuse_only_the_axes_they_use() {
        // 第 c 列（0 是 X、1 是 Y、2 是 Z）的三个数
        fn col(m: &mut [f32], c: usize) -> &mut [f32] {
            &mut m[c * 4..c * 4 + 3]
        }
        let refused = |p: &Pack, at: &str| {
            let e = check_tables(p).unwrap_err();
            assert_eq!((e.code, e.at.as_str()), (UNSUPPORTED, at), "{}", e.message);
        };
        let camera = |f: &dyn Fn(&mut [f32])| {
            let mut p = pack(0, false);
            f(&mut p.frames_camera.data[..16]);
            p
        };
        let light = |j: usize, visible: bool, f: &dyn Fn(&mut [f32])| {
            let mut p = pack(0, false);
            p.lights[j].visible = visible;
            f(&mut p.frames_lights.data[j * 17..j * 17 + 16]);
            p
        };
        let zero = |c: usize| move |m: &mut [f32]| col(m, c).fill(0.0);
        let tiny = |c: usize| move |m: &mut [f32]| col(m, c).iter_mut().for_each(|x| *x *= 1e-30);
        let same = |a: usize, b: usize| move |m: &mut [f32]| {
            let v = col(m, b).to_vec();
            col(m, a).copy_from_slice(&v);
        };
        assert_ne!(det3(&camera(&tiny(2)).frames_camera.data), 0.0);
        for f in [&zero(2) as &dyn Fn(&mut [f32]), &zero(1), &same(1, 2), &tiny(2)] {
            refused(&camera(f), "frames.camera.file");
        }
        check_tables(&camera(&zero(0))).unwrap();
        // 第 0 盏是面光
        for visible in [false, true] {
            for f in [&zero(2) as &dyn Fn(&mut [f32]), &zero(0), &same(0, 2), &tiny(0)] {
                refused(&light(0, visible, f), "frames.lights.file");
            }
            check_tables(&light(0, visible, &zero(1))).unwrap();
        }
        // 第 1 盏是点光，第 2 盏是平行光
        check_tables(&light(1, false, &|m: &mut [f32]| m[..12].fill(0.0))).unwrap();
        check_tables(&light(2, false, &|m: &mut [f32]| m.fill(0.0))).unwrap();
    }

    /// 点光跟着父物体沿一个轴压成 0（行列式是 0）：照收，建出来的灯在原来的位置、功率不变，与没压扁的一样。
    #[test]
    fn a_point_light_squashed_flat_still_lights() {
        let point = |p: &Pack| {
            let b = build(p, 0, (64, 32), None, &presets(), None).unwrap();
            let l: Vec<_> = b.scene.lights.iter().filter(|l| l.pos[3] == 1.0).map(|l| (l.pos, l.color)).collect();
            assert_eq!(l.len(), 1);
            l[0]
        };
        let mut p = pack(0, false);
        p.frames_lights.data[17 + 4..17 + 7].fill(0.0);
        assert_eq!(det3(&p.frames_lights.data[17..17 + 16]), 0.0);
        check_tables(&p).unwrap();
        let (pos, color) = point(&p);
        assert_eq!(pos, [0.0, 0.0, 3.0, 1.0]);
        assert_eq!((pos, color), point(&pack(0, false)));
    }

    #[test]
    fn normals_take_cycles_storage_precision() {
        use crate::packed_normal::{apply_transform, decode_simd, encode};
        // 两行共用一个网格：只编码再解码，朝 +z 的法线解码后偏开约 2^-16
        let p = pack(0, false);
        let g = kernel_geometry(&p, 0);
        for (a, b) in p.geometry[0].normals.chunks_exact(3).zip(g[0].normals.chunks_exact(3)) {
            assert_eq!(b, decode_simd(encode([a[0], a[1], a[2]])));
            assert_ne!(a, b);
        }
        // 只剩一行、绕 x 转 90°：码烘进世界空间，存回模型空间，实例矩阵乘回去等于世界空间的码解出来的法线
        let mut p = pack(0, false);
        p.rows.truncate(1);
        let m = Mat4::from_rotation_x(std::f32::consts::FRAC_PI_2);
        p.frames_instances.data[..16].copy_from_slice(&m.to_cols_array());
        let g = kernel_geometry(&p, 0);
        let r = glam::Mat3::from_mat4(m);
        let ntfm = [0, 1, 2].map(|i| [0, 1, 2].map(|j| r.col(j)[i]));
        for (a, b) in p.geometry[0].normals.chunks_exact(3).zip(g[0].normals.chunks_exact(3)) {
            let want = decode_simd(apply_transform(encode([a[0], a[1], a[2]]), ntfm));
            let got = r * Vec3::from_slice(b);
            assert!((got - Vec3::from(want)).abs().max_element() < 1e-6, "{got:?} ≠ {want:?}");
        }
    }

    /// 景深：内核算出的孔径直径等于契约 5.11 的 sensorHeight ÷ (2 tan(fovY / 2)) ÷ fstop，画面宽高比变了也一样。
    #[test]
    fn the_aperture_is_the_contracts() {
        let p = pack(1, true);
        for size in [(64u32, 32u32), (40, 60)] {
            let mut b = build(&p, 0, size, None, &presets(), None).unwrap();
            b.scene.width = size.0;
            b.scene.height = size.1;
            let prep = crate::prepare_as(false, &mut b.scene, &mut vec![]).unwrap();
            let want = 0.024 / (2.0 * (0.8f64 / 2.0).tan()) / 2.8;
            let got = 2.0 * prep.params.cam_right[3] as f64;
            assert!((got / want - 1.0).abs() < 1e-5, "{size:?}: {got} vs {want}");
            assert_eq!(prep.params.cam_up[3], 5.0);
        }
    }

    /// 三种灯的换算照 Cycles：矩形 P / (π·面积)，点光 P / (4π)，平行光辐照度原样；功率取灯表的 watts 列。
    #[test]
    fn lights_are_converted_as_cycles_does() {
        let p = pack(1, true);
        assert_eq!(p.watts(0, 1), 20.0);
        let b = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        let by_type = |t: f32| b.scene.lights.iter().find(|l| l.pos[3] == t).unwrap().color[0] as f64;
        assert!((by_type(3.0) / (10.0 / (std::f64::consts::PI * 2.0)) - 1.0).abs() < 1e-6);
        assert!((by_type(1.0) / (20.0 / (4.0 * std::f64::consts::PI)) - 1.0).abs() < 1e-6);
        assert_eq!(by_type(0.0), 3.0);
        let sun = b.scene.lights.iter().find(|l| l.pos[3] == 0.0).unwrap();
        assert_eq!(&sun.dir[..3], &[0.0, -1.0, 0.0]);
    }

    /// 平行光的张角 `lights[].angle`（弧度）：写了的进内核的灯记录，量照 Cycles 的 `SunLight::copy_to_kernel`
    /// （one_minus_cosangle = 2·sin²(半角 / 2)，eval_fac = 1 / (π·sin²(半角))，张角大于 0 才做多重重要性采样）；没写的与加这个
    /// 字段之前逐位相同（Blender 新建灯的 0.526°）；张角 0 与小于 1e-6 弧度的是没有面积的平行光；别的灯不得带，负的、超过 π 的不收。
    #[test]
    fn a_sun_takes_its_angle_from_the_pack() {
        let sun_of = |angle: Option<f64>| {
            let mut v = manifest();
            let j = v["lights"].as_array().unwrap().iter().position(|l| l["type"] == "sun").unwrap();
            if let Some(a) = angle {
                v["lights"][j]["angle"] = json!(a);
            }
            let l = parse_manifest(&v).unwrap().lights.swap_remove(j);
            assert_eq!(l.kind, LightKind::Sun { dir: [0.0, 1.0, 0.0], irradiance: 3.0, angle });
            scene::gpu_light(&kernel_light(&l, 0.0), Mat4::IDENTITY, 1.0).unwrap()
        };
        let before = scene::gpu_light(&desc::Light::Directional { color: [1.0; 3], cast_shadow: true, intensity: 3.0, angular_diameter: 0.526, volumetric_scattering: 1.0, specular_scale: 1.0 }, Mat4::IDENTITY, 1.0).unwrap();
        let absent = sun_of(None);
        assert_eq!((absent.cy, absent.dir, absent.color), (before.cy, before.dir, before.color), "没写张角：与原来逐位相同");
        let two = sun_of(Some(2f64.to_radians()));
        let half = 1f64.to_radians();
        let rel = |bits: u32, want: f64| (f32::from_bits(bits) as f64 / want - 1.0).abs();
        assert!(rel(two.cy[1], 2.0 * (half / 2.0).sin().powi(2)) < 1e-5, "one_minus_cosangle");
        assert!(rel(two.cy[0], 1.0 / (std::f64::consts::PI * half.sin().powi(2))) < 1e-5, "eval_fac");
        assert_ne!(two.cy[3] & scene::SHADER_USE_MIS, 0);
        assert_ne!(two.cy, absent.cy);
        let zero = sun_of(Some(0.0));
        assert_eq!((f32::from_bits(zero.cy[0]), f32::from_bits(zero.cy[1]), zero.cy[3] & scene::SHADER_USE_MIS), (1.0, 0.0, 0));
        // 极小的正张角按 0：单精度下圆锥的概率密度在平衡启发式里平方会溢出（1e-10），再小 eval_fac 溢出、标志却还开着（1e-20）
        for tiny in [1e-10, 1e-20, 9e-7] {
            assert_eq!(sun_of(Some(tiny)).cy, zero.cy, "{tiny}");
        }
        // 张角 π：半角不越出半球，各个量有限，做多重重要性采样
        let full = sun_of(Some(std::f64::consts::PI));
        let (eval_fac, omc) = (f32::from_bits(full.cy[0]), f32::from_bits(full.cy[1]));
        assert!(eval_fac.is_finite() && (eval_fac as f64 * std::f64::consts::PI - 1.0).abs() < 1e-6, "{eval_fac}");
        assert!(omc.is_finite() && omc > 0.0 && omc <= 1.0, "{omc}");
        assert_ne!(full.cy[3] & scene::SHADER_USE_MIS, 0);
        assert_ne!(sun_of(Some(2e-6)).cy[3] & scene::SHADER_USE_MIS, 0, "门槛以上照常");
        let e = err_of(|v| v["lights"][0]["angle"] = json!(0.1));
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "lights[0].angle"));
        for bad in [-0.1, 3.2] {
            let e = err_of(|v| { let j = v["lights"].as_array().unwrap().iter().position(|l| l["type"] == "sun").unwrap(); v["lights"][j]["angle"] = json!(bad); });
            assert_eq!(e.code, BAD_VALUE, "{bad}");
        }
    }

    /// 每帧状态表按帧取行：两帧的包，第 1 帧的灯功率、第 1 行实例的矩阵、相机位置都与第 0 帧不同；相机表与灯表的列次序
    /// 故意和登记表的次序不一样。选第 1 帧建出来的场景取到的是第 1 帧的值。
    #[test]
    fn each_frame_reads_its_own_rows() {
        let mut v = manifest();
        v["frames"]["count"] = json!(2);
        v["frames"]["instances"]["shape"] = json!([2, 2, 16]);
        v["frames"]["camera"] = json!({ "file": "f/c.f32", "shape": [2, 19], "fields": ["fstop", "fovY", "mat16", "focusDist"] });
        v["frames"]["lights"] = json!({ "file": "f/l.f32", "shape": [2, 3, 17], "fields": ["watts", "mat16"] });
        let mut p = parse_manifest(&v).unwrap();
        let base = pack(0, false);
        p.geometry = base.geometry.clone();
        p.rows = base.rows.clone();
        let mut inst = base.frames_instances.data.clone();
        inst.extend_from_slice(&base.frames_instances.data[..16]);
        inst.extend_from_slice(&Mat4::from_translation(Vec3::new(1.0, 2.0, 0.0)).to_cols_array());
        p.frames_instances.data = inst;
        let cam = |z: f32| [&[2.8, 0.8][..], &Mat4::from_translation(Vec3::new(0.0, 0.0, z)).to_cols_array(), &[5.0]].concat();
        p.frames_camera.data = [cam(5.0), cam(7.0)].concat();
        let light = |w: f32| [&[w][..], &Mat4::from_translation(Vec3::new(0.0, 0.0, 3.0)).to_cols_array()].concat();
        p.frames_lights.data = [light(10.0), light(20.0), light(0.0), light(30.0), light(60.0), light(0.0)].concat();
        check_tables(&p).unwrap();
        let b = build(&p, 1, (64, 32), None, &presets(), None).unwrap();
        assert_eq!(b.scene.camera.position, Vec3::new(0.0, 0.0, 7.0));
        let by_type = |t: f32| b.scene.lights.iter().find(|l| l.pos[3] == t).unwrap().color[0] as f64;
        assert!((by_type(3.0) / (30.0 / (std::f64::consts::PI * 2.0)) - 1.0).abs() < 1e-6, "矩形灯取第 1 帧的 30 瓦");
        assert!((by_type(1.0) / (60.0 / (4.0 * std::f64::consts::PI)) - 1.0).abs() < 1e-6, "点光取第 1 帧的 60 瓦");
        let ip = b.scene.retained.instanced(row_id(1)).unwrap();
        assert_eq!(b.scene.instances[ip.first as usize].world.w_axis, glam::Vec4::new(1.0, 2.0, 0.0, 1.0));
        // motion：第 1 帧里把第 1 行藏起来（左上 3×3 九个数全 0，平移留着）。第 0 帧对第 1 帧，第 1 行那一项没有定义，第 0 行照常
        for x in &mut p.frames_instances.data[48..48 + 12] {
            *x = 0.0;
        }
        let b0 = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        let s = motion_step(&p, 0, (64, 32), &b0, None).unwrap().unwrap();
        let obj = |r: usize| b0.placed[r].object.unwrap();
        assert!(s.forward && s.objects[&obj(0)].is_some() && s.objects[&obj(1)].is_none(), "{:?}", s.objects);
        // 第 1 帧是场景包的最后一帧：向后差分
        let b1 = build(&p, 1, (64, 32), None, &presets(), None).unwrap();
        assert!(!motion_step(&p, 1, (64, 32), &b1, None).unwrap().unwrap().forward);
    }

    /// 运动模糊的一个时刻（`build_at`）：实例与相机取第 k、k + 1 两行的插值，旋转沿圆弧；不动的、被隐藏的实例原样用第 k 行的；
    /// 建完之后包的状态表逐位复原；最后一帧没有下一行，报帧号出界。
    #[test]
    fn a_moment_in_the_shutter_is_between_two_rows() {
        let mut v = manifest();
        v["frames"]["count"] = json!(2);
        v["frames"]["instances"]["shape"] = json!([2, 2, 16]);
        v["frames"]["camera"] = json!({ "file": "f/c.f32", "shape": [2, 19], "fields": ["fstop", "fovY", "mat16", "focusDist"] });
        v["frames"]["lights"] = json!({ "file": "f/l.f32", "shape": [2, 3, 17], "fields": ["watts", "mat16"] });
        let mut p = parse_manifest(&v).unwrap();
        let base = pack(0, false);
        p.geometry = base.geometry.clone();
        p.rows = base.rows.clone();
        // 第 0 行不动；第 1 行绕 z 轴从 0 转到 2 弧度，同时从原点挪到 (4, 0, 0)
        let turned = Mat4::from_translation(Vec3::new(4.0, 0.0, 0.0)) * Mat4::from_rotation_z(2.0);
        p.frames_instances.data = [&base.frames_instances.data[..16], &Mat4::IDENTITY.to_cols_array(), &base.frames_instances.data[..16], &turned.to_cols_array()].concat();
        let cam = |z: f32| [&[2.8, 0.8][..], &Mat4::from_translation(Vec3::new(0.0, 0.0, z)).to_cols_array(), &[5.0]].concat();
        p.frames_camera.data = [cam(5.0), cam(7.0)].concat();
        let light = |w: f32| [&[w][..], &Mat4::from_translation(Vec3::new(0.0, 0.0, 3.0)).to_cols_array()].concat();
        p.frames_lights.data = [light(10.0), light(20.0), light(0.0), light(30.0), light(60.0), light(0.0)].concat();
        check_tables(&p).unwrap();
        let before = (p.frames_instances.data.clone(), p.frames_camera.data.clone());
        let world = |b: &Built, row: usize| b.scene.instances[b.scene.retained.instanced(row_id(row)).unwrap().first as usize].world;
        let b = build_at(&mut p, 0, 0.25, (64, 32), None, &presets(), None).unwrap();
        assert_eq!((&p.frames_instances.data, &p.frames_camera.data), (&before.0, &before.1), "建完要把状态表复原");
        assert_eq!(b.scene.camera.position, Vec3::new(0.0, 0.0, 5.5));
        assert_eq!(world(&b, 0), build(&p, 0, (64, 32), None, &presets(), None).map(|s| world(&s, 0)).unwrap(), "不动的实例逐位相同");
        let x = world(&b, 1).transform_point3(Vec3::X);
        let want = Vec3::new(1.0 + 0.5f32.cos(), 0.5f32.sin(), 0.0);
        assert!((x - want).length() < 1e-5, "转了四分之一：{x:?} vs {want:?}");
        // 灯取第 0 帧的 10 瓦，不插值
        let rect = b.scene.lights.iter().find(|l| l.pos[3] == 3.0).unwrap().color[0] as f64;
        assert!((rect / (10.0 / (std::f64::consts::PI * 2.0)) - 1.0).abs() < 1e-6);
        // 第 1 帧里把第 1 行藏起来：整个快门窗口取第 0 帧的
        for x in &mut p.frames_instances.data[48..48 + 12] {
            *x = 0.0;
        }
        assert_eq!(world(&build_at(&mut p, 0, 0.9, (64, 32), None, &presets(), None).unwrap(), 1), Mat4::IDENTITY);
        let e = build_at(&mut p, 1, 0.5, (64, 32), None, &presets(), None).map(|_| ()).unwrap_err();
        assert_eq!(e.downcast_ref::<PackError>().map(|e| (e.code, e.at.as_str())), Some((BAD_ARGUMENT, "frame")));
        // 相机前后两帧镜像相反：两行各自合法，窗口正中插值出的左上 3×3 全 0，报不支持，不让非数值进相机
        p.frames_camera.data[2..18].copy_from_slice(&Mat4::from_scale(Vec3::new(1.0, -1.0, 1.0)).to_cols_array());
        check_tables(&p).unwrap();
        let e = build_at(&mut p, 0, 0.5, (64, 32), None, &presets(), None).map(|_| ()).unwrap_err();
        assert_eq!(e.downcast_ref::<PackError>().map(|e| (e.code, e.at.as_str())), Some((UNSUPPORTED, "frames.camera")));
        p.frames_camera.data.copy_from_slice(&before.1);
        // 镜像又带切变的实例在快门内平移：Cycles 的分解合不回原样，报不支持，状态表不动
        let ms = |x: f32| Mat4::from_cols(glam::Vec4::new(-1.0, 0.0, 0.0, 0.0), glam::Vec4::new(1.0, 1.0, 0.0, 0.0), glam::Vec4::Z, glam::Vec4::new(x, 0.0, 0.0, 1.0));
        p.frames_instances.data[16..32].copy_from_slice(&ms(0.0).to_cols_array());
        p.frames_instances.data[48..64].copy_from_slice(&ms(1.0).to_cols_array());
        let before = p.frames_instances.data.clone();
        let e = build_at(&mut p, 0, 0.5, (64, 32), None, &presets(), None).map(|_| ()).unwrap_err();
        assert_eq!(e.downcast_ref::<PackError>().map(|e| (e.code, e.at.as_str())), Some((UNSUPPORTED, "frames.instances[1]")));
        assert_eq!(p.frames_instances.data, before);
    }

    /// 三帧的包：第 0 行不动，第 1 行第 k 帧的矩阵是 `moving(k)`，相机与灯不动。
    fn three_frames(moving: impl Fn(f64) -> glam::DMat4) -> Pack {
        let mut p = pack(0, false);
        let rows = |k: f64| [Mat4::from_translation(Vec3::new(-1.0, 0.0, 0.0)), moving(k).as_mat4()].map(|m| m.to_cols_array()).concat();
        p.count = 3;
        p.frames_instances.data = (0..3).flat_map(|k| rows(f64::from(k))).collect();
        for t in [&mut p.frames_instances, &mut p.frames_camera, &mut p.frames_lights] {
            t.shape[0] = 3;
        }
        p.frames_camera.data = p.frames_camera.data.repeat(3);
        p.frames_lights.data = p.frames_lights.data.repeat(3);
        check_tables(&p).unwrap();
        p
    }

    /// 快门位置（时间键契约 5.5）：以帧起点为中心、在帧起点关上的窗口伸到这一帧之前，那一段取第 k − 1、k 两行插值（和第 k − 1 帧的同一时刻
    /// 逐位相同）；t 是 0 就是第 k 行。窗口要的行包里没有时，渲之前就报 `usage.bad-argument`。
    #[test]
    fn a_moment_before_the_frame_takes_the_rows_before_it() {
        let mut p = three_frames(|k| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0)) * glam::DMat4::from_rotation_z(0.3 * k));
        let world = |b: &Built| b.scene.instances[b.scene.retained.instanced(row_id(1)).unwrap().first as usize].world;
        let at = |p: &mut Pack, k: usize, t: f64| world(&build_at(p, k, t, (64, 32), None, &presets(), None).unwrap());
        assert_eq!(at(&mut p, 2, -0.75), at(&mut p, 1, 0.25), "第 2 帧之前 0.75 帧就是第 1 帧之后 0.25 帧");
        assert_eq!(at(&mut p, 1, 0.0), p.instance_matrix(1, 1), "t 是 0 就是第 k 行，不插值");
        let e = build_at(&mut p, 0, -0.25, (64, 32), None, &presets(), None).map(|_| ()).unwrap_err();
        assert_eq!(e.downcast_ref::<PackError>().map(|e| (e.code, e.at.as_str())), Some((BAD_ARGUMENT, "frame")));
        use ShutterPosition::{Center, End, Start};
        let ok = |k: usize, pos: ShutterPosition| check_shutter_window(&p, k, 0.5, pos).is_ok();
        assert_eq!([Start, Center, End].map(|pos| ok(0, pos)), [true, false, false], "第 0 帧之前没有行");
        assert_eq!([Start, Center, End].map(|pos| ok(1, pos)), [true, true, true]);
        assert_eq!([Start, Center, End].map(|pos| ok(2, pos)), [false, false, true], "最后一帧之后没有行");
        assert_eq!(check_shutter_window(&p, 2, 0.5, Start).unwrap_err().code, BAD_ARGUMENT);
        assert_eq!([Start, Center, End].map(|pos| pos.open(0.5)), [0.0, -0.25, -0.5]);
        assert_eq!(["start", "center", "end", "middle"].map(ShutterPosition::parse), [Some(Start), Some(Center), Some(End), None]);
    }

    /// 开着快门的 motion（输出通道契约 5.6）：命中点在快门关上那一刻的屏幕位置减打开那一刻的，除以快门角 ÷ 360。第 1 行匀速平移、
    /// 绕 z 轴（视线）匀速转，相机不动：Cycles 的插值在这种运动下就是解析的运动，三种快门位置、四分之一帧到整帧的窗口，读数都在解析值的
    /// 1e-4 像素以内；每帧只转 0.06 弧度、离转轴近千像素的点也是（Cycles 这里走四元数线性插值，motion 层的双精度插值不走）。拿从帧起点
    /// 打开的读数当以帧为中心的（窗口放错位置）对不上。
    #[test]
    fn motion_with_the_shutter_open_spans_the_window() {
        use glam::{DMat4, DVec2, DVec3};
        let mut got_of = std::collections::HashMap::new();
        for spin in [0.3, 0.06] {
            let moving = |k: f64| DMat4::from_translation(DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0)) * DMat4::from_rotation_z(spin * k);
            let p = three_frames(moving);
            let size = (1280u32, 640u32);
            let b = build(&p, 1, size, None, &presets(), None).unwrap();
            let o = b.placed[1].object.unwrap();
            let fov = p.frames_camera.field(p.frames_camera.row(1, 0), "fovY").unwrap()[0] as f64;
            let cam = crate::motion::Cam::new(p.camera_matrix(1).as_dmat4(), fov, 2.0);
            let mf = p.instance_matrix(1, 1).as_dmat4();
            for (pos, w) in [(ShutterPosition::Start, 0.5), (ShutterPosition::Center, 0.5), (ShutterPosition::End, 0.5), (ShutterPosition::Center, 1.0), (ShutterPosition::End, 1.0), (ShutterPosition::Start, 0.25)] {
                let s = motion_step(&p, 1, size, &b, Some((w, pos))).unwrap().unwrap();
                let mut worst = 0.0f64;
                for local in [DVec3::new(0.3, -0.2, 0.0), DVec3::new(-0.4, 0.5, 0.1), DVec3::new(0.0, 0.0, 0.0), DVec3::new(-5.0, 0.0, 0.0)] {
                    let hit = moving(1.0).transform_point3(local).as_vec3();
                    let x = hit.as_dvec3();
                    let screen = |t: f64| cam.screen((moving(1.0 + t) * mf.inverse()).transform_point3(x), size.0, size.1).unwrap();
                    let want = (screen(pos.open(w) + w) - screen(pos.open(w))) / w;
                    let got = s.motion([hit.x, hit.y, hit.z, (o + 1) as f32], size.0, size.1).unwrap();
                    worst = worst.max((DVec2::new(got[0] as f64, got[1] as f64) - want).abs().max_element());
                    got_of.insert((spin.to_bits(), pos, (w * 4.0) as u32, (local * 10.0).as_ivec3().to_array()), want);
                }
                assert!(worst < 1e-4, "每帧转 {spin} 弧度，{pos:?} 快门 {w} 帧：和解析值最多差 {worst} 像素");
            }
        }
        // 负对照：窗口放错位置，读数差出来远大于 1e-4 像素
        let key = |pos| (0.3f64.to_bits(), pos, 2u32, [3, -2, 0]);
        let shift: f64 = (got_of[&key(ShutterPosition::Start)] - got_of[&key(ShutterPosition::Center)]).abs().max_element();
        assert!(shift > 1e-2, "从帧起点打开与以帧为中心的读数只差 {shift} 像素");
    }

    /// 快门开满一整帧时，motion 的两个端点落在整帧上，取的就是那两行（矩阵与 fovY）：360 度从帧起点打开等于往后差分，在帧起点关上
    /// 的最后一帧等于向后差分（输出通道契约 5.6），相邻两帧变焦时也是。
    #[test]
    fn shutter_motion_over_a_whole_frame_is_the_frame_difference() {
        let moving = |k: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0)) * glam::DMat4::from_rotation_z(0.3 * k);
        let mut p = three_frames(moving);
        for (k, fov) in [0.8f32, 0.9, 1.05].into_iter().enumerate() {
            p.frames_camera.data[k * 19 + 16] = fov;
        }
        let size = (640u32, 320u32);
        for (k, position) in [(1, ShutterPosition::Start), (2, ShutterPosition::End)] {
            let b = build(&p, k, size, None, &presets(), None).unwrap();
            let o = b.placed[1].object.unwrap();
            let (whole, diff) = (motion_step(&p, k, size, &b, Some((1.0, position))).unwrap().unwrap(), motion_step(&p, k, size, &b, None).unwrap().unwrap());
            for local in [glam::DVec3::new(0.3, -0.2, 0.0), glam::DVec3::new(-0.4, 0.5, 0.1)] {
                let x = moving(k as f64).transform_point3(local).as_vec3();
                let hit = [x.x, x.y, x.z, (o + 1) as f32];
                let (a, b) = (whole.motion(hit, size.0, size.1).unwrap(), diff.motion(hit, size.0, size.1).unwrap());
                assert!((a[0] - b[0]).abs() < 1e-4 && (a[1] - b[1]).abs() < 1e-4, "第 {k} 帧 {position:?}：{a:?} 对整帧差分 {b:?}");
            }
        }
    }

    /// 快门端点正好落在实例被隐藏的那一帧：motion 和整帧差分一样写 0，不只剩相机的运动。第 1 行第 2 帧被隐藏、相机第 2 帧横移，
    /// 第 1 帧 360 度从帧起点打开的快门在第 2 帧关上；半帧的窗口碰不到第 2 帧，实例照颜色样本整个窗口取第 1 帧的，只剩相机的运动。
    #[test]
    fn a_shutter_ending_on_a_frame_that_hides_the_row_gives_no_motion() {
        let moving = |k: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0));
        let mut p = three_frames(moving);
        for x in &mut p.frames_instances.data[2 * 32 + 16..2 * 32 + 16 + 12] {
            *x = 0.0;
        }
        p.frames_camera.data[2 * 19 + 12] += 0.3;
        let size = (640u32, 320u32);
        let b = build(&p, 1, size, None, &presets(), None).unwrap();
        let o = b.placed[1].object.unwrap();
        let x = moving(1.0).transform_point3(glam::DVec3::new(0.3, -0.2, 0.0)).as_vec3();
        let read = |shutter| motion_step(&p, 1, size, &b, shutter).unwrap().unwrap().motion([x.x, x.y, x.z, (o + 1) as f32], size.0, size.1).unwrap();
        assert_eq!(read(None), [0.0, 0.0], "整帧差分：第 2 帧被隐藏");
        assert_eq!(read(Some((1.0, ShutterPosition::Start))), [0.0, 0.0], "关上那一刻落在第 2 帧");
        assert!(read(Some((0.5, ShutterPosition::Start)))[0].abs() > 1.0, "半帧的窗口只剩相机的运动");
    }

    /// 快门里变焦：motion 层那一刻的 fovY 在相邻两行之间按半视角的正切线性插值（`fov_at`），落在整帧上就是那一行的。第 1 帧 180 度从
    /// 帧起点打开，关上那一刻在两行正中：不动的点的读数等于两个 fovY 下屏幕位置之差除以 0.5；照角度线性插值的 fovY 差得开。
    #[test]
    fn zoom_inside_the_shutter_interpolates_the_half_angle_tangent() {
        let mut p = three_frames(|_| glam::DMat4::from_translation(glam::DVec3::new(1.0, 0.0, 0.0)));
        for (k, fov) in [0.8f32, 0.9, 1.05].into_iter().enumerate() {
            p.frames_camera.data[k * 19 + 16] = fov;
        }
        let (f1, f2) = (f64::from(0.9f32), f64::from(1.05f32));
        let half = 2.0 * (((f1 * 0.5).tan() + (f2 * 0.5).tan()) * 0.5).atan();
        assert_eq!([fov_at(&p, 1, 0.0).unwrap(), fov_at(&p, 1, 1.0).unwrap(), fov_at(&p, 2, -1.0).unwrap()], [f1, f2, f1]);
        assert!((fov_at(&p, 1, 0.5).unwrap() - half).abs() < 1e-12 && (fov_at(&p, 2, -0.5).unwrap() - half).abs() < 1e-12);
        assert!((half - (f1 + f2) * 0.5).abs() > 1e-4, "照角度线性插值差得开");
        let size = (640u32, 320u32);
        let b = build(&p, 1, size, None, &presets(), None).unwrap();
        let o = b.placed[1].object.unwrap();
        let x = glam::DVec3::new(1.3, -0.2, 0.0);
        let got = motion_step(&p, 1, size, &b, Some((0.5, ShutterPosition::Start))).unwrap().unwrap().motion([x.x as f32, x.y as f32, x.z as f32, (o + 1) as f32], size.0, size.1).unwrap();
        let at = |fov: f64| crate::motion::Cam::new(p.camera_matrix(1).as_dmat4(), fov, 2.0).screen(x, size.0, size.1).unwrap();
        let want = (at(half) - at(f1)) / 0.5;
        assert!((f64::from(got[0]) - want.x).abs() < 1e-4 && (f64::from(got[1]) - want.y).abs() < 1e-4 && want.length() > 1.0, "{got:?} 对 {want:?}");
    }

    /// 快门里变焦也进颜色样本（`build_at`）：那一刻内核拿到的半视角正切和 motion 层同一个值（`fov_at`），光圈与对焦距离仍是第 k 行的
    /// （Cycles 的光圈由这一帧的焦距与 f 值算一次）；落在整帧上、相邻两行 fovY 相同时和不插值逐位相同。三行的对焦距离、f 值也各不相同，
    /// 误取了相邻行的景深两列也报得出来。
    #[test]
    fn zoom_inside_the_shutter_reaches_the_color_samples() {
        let mut p = three_frames(|_| glam::DMat4::from_translation(glam::DVec3::new(1.0, 0.0, 0.0)));
        for (k, (fov, focus, fstop)) in [(0.8f32, 2.0f32, 2.0f32), (0.9, 3.0, 2.8), (1.05, 4.5, 4.0)].into_iter().enumerate() {
            p.frames_camera.data[k * 19 + 16..k * 19 + 19].copy_from_slice(&[fov, focus, fstop]);
        }
        let kernel = |b: Built| {
            let mut sc = b.scene;
            let prep = crate::prepare_as(false, &mut sc, &mut vec![]).unwrap();
            (prep.params.cam_pos[3], prep.params.cam_right[3], prep.params.cam_up[3])
        };
        let at = |p: &mut Pack, k: usize, t: f64| kernel(build_at(p, k, t, (64, 32), None, &presets(), None).unwrap());
        let row = |p: &Pack, k: usize| kernel(build(p, k, (64, 32), None, &presets(), None).unwrap());
        assert_eq!(at(&mut p, 1, 0.0), row(&p, 1), "t 是 0 就是第 k 行");
        for (k, t) in [(1, 0.25), (1, 0.5), (2, -0.5), (2, -0.25)] {
            let (tan, lens, focus) = at(&mut p, k, t);
            let want = (fov_at(&p, k, t).unwrap() * 0.5).tan();
            assert!((f64::from(tan) / want - 1.0).abs() < 1e-6, "第 {k} 帧 {t}：{tan} 对 {want}");
            let (row_tan, row_lens, row_focus) = row(&p, k);
            assert!((f64::from(tan) / f64::from(row_tan) - 1.0).abs() > 1e-3, "这一刻的视角和第 k 行的差得开");
            assert!((lens / row_lens - 1.0).abs() < 1e-6 && focus == row_focus, "第 {k} 帧 {t}：光圈 {lens} 对 {row_lens}");
        }
        // 第 0、1 两行 fovY 相同：快门里不变焦，相机逐位是第 k 行的
        p.frames_camera.data[16] = 0.9;
        assert_eq!(at(&mut p, 1, -0.5), row(&p, 1));
    }

    /// 窗口里动不动（`rows_in_motion`）：窗口要插值的相邻两行不同就动，有一行被隐藏的不动。只被一行用的网格，照 Cycles 开着运动模糊时
    /// 动的不把法线烘进世界空间：快门里两个时刻的三角形属性相同；没标动的照旧按那一刻的矩阵烘，两个时刻不同。
    #[test]
    fn rows_moving_in_the_shutter_keep_their_normals_unbaked() {
        let moving = |k: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0)) * glam::DMat4::from_rotation_z(0.3 * k);
        let mut p = three_frames(moving);
        assert_eq!(rows_in_motion(&p, 1, 0.5, ShutterPosition::Center), [false, true], "第 0 行不动");
        assert_eq!(rows_in_motion(&p, 0, 0.5, ShutterPosition::End), [false, false], "第 0 帧之前没有行可读");
        for x in &mut p.frames_instances.data[32 + 16..32 + 16 + 12] {
            *x = 0.0;
        }
        assert_eq!(rows_in_motion(&p, 1, 0.5, ShutterPosition::End), [false, false], "第 1 行在第 1 帧被隐藏");
        let mut p = three_frames(moving);
        p.rows[0][0] = 1;
        p.geometry.push(p.geometry[0].clone());
        p.meshes.push(Mesh { name: "ramp2".into(), tris: 1 });
        let attrs = |p: &mut Pack, t: f64| {
            let mut sc = build_at(p, 1, t, (64, 32), None, &presets(), None).unwrap().scene;
            crate::prepare_as(true, &mut sc, &mut vec![]).unwrap();
            bytemuck::cast_slice::<_, u8>(&sc.attrs).to_vec()
        };
        assert_ne!(attrs(&mut p, -0.25), attrs(&mut p, 0.25), "烘进世界空间的法线跟着那一刻的矩阵变");
        p.in_motion = rows_in_motion(&p, 1, 0.5, ShutterPosition::Center);
        assert_eq!(attrs(&mut p, -0.25), attrs(&mut p, 0.25), "动的不烘，两个时刻相同");
    }

    /// `three_frames` 加快门里的子帧行（`frames.shutter`）：第 k 帧第 j 个子帧时刻（k + `offsets[j]`）第 1 行的矩阵是 `moving` 在那一刻的，
    /// 第 0 行同整帧；相机矩阵是第 k 行的沿 x 挪 `offsets[j]`，fovY 是 `zoom` 在那一刻的。
    fn with_shutter(mut p: Pack, offsets: &[f64], moving: impl Fn(f64) -> glam::DMat4, zoom: impl Fn(f64) -> f32) -> Pack {
        let (mut inst, mut cam) = (vec![], vec![]);
        for k in 0..p.count {
            for &o in offsets {
                inst.extend_from_slice(p.frames_instances.row(k, 0));
                inst.extend_from_slice(&moving(k as f64 + o).as_mat4().to_cols_array());
                let mut m = p.camera_matrix(k).to_cols_array();
                m[12] += o as f32;
                cam.extend_from_slice(&m);
                cam.push(zoom(k as f64 + o));
            }
        }
        let table = |file: &str, shape: Vec<usize>, fields: &[&str], data| Table { file: file.into(), shape, fields: fields.iter().map(|f| f.to_string()).collect(), data };
        let m = offsets.len();
        p.shutter = Some(Shutter { offsets: offsets.to_vec(), instances: table("f/si.f32", vec![p.count, m, 2, 16], &["mat16"], inst), camera: table("f/sc.f32", vec![p.count, m, 17], &["mat16", "fovY"], cam) });
        check_tables(&p).unwrap();
        p
    }

    /// 没有子帧行的包：快门里的关键时刻就是第 k − 1、k、k + 1 三行，插值位置和只按整帧插值时逐位相同（t < 0 是 1 + t，t > 0 是 t）。
    #[test]
    fn without_sub_frame_rows_the_moments_are_the_whole_rows() {
        let p = three_frames(|k| glam::DMat4::from_translation(glam::DVec3::new(k, 0.0, 0.0)));
        let w = |f: usize| Key { frame: f, sub: None };
        assert_eq!(keys(&p, 1), [(-1.0, w(0)), (0.0, w(1)), (1.0, w(2))]);
        assert_eq!(keys(&p, 0), [(0.0, w(0)), (1.0, w(1))]);
        assert_eq!(moment_rows(&p, 1, 0.0).unwrap(), None);
        for t in [-1.0, -0.75, -0.3, -0.25, -1e-9, 1e-9, 0.1, 0.25, 0.3, 0.7, 1.0] {
            let want = if t < 0.0 { (w(0), w(1), 1.0 + t) } else { (w(1), w(2), t) };
            let got = moment_rows(&p, 1, t).unwrap().unwrap();
            assert!(got.0 == want.0 && got.1 == want.1 && got.2.to_bits() == want.2.to_bits(), "t = {t}：{got:?} 对 {want:?}");
        }
    }

    /// 快门里的子帧行（`frames.shutter`）：关键时刻是整帧行加子帧行，快门里那一刻取夹住它的两个（`moment_rows`）。第 1 行带加速度地运动、
    /// 相机带加速度地变焦：落在子帧时刻上的取子帧那一行（实例、相机矩阵与 fovY 都是），子帧时刻之间照常插值；去掉这一段只能在整帧之间
    /// 插值，读数不同。颜色样本的场景（`build_at`）与 motion 的两个端点也取子帧行。
    #[test]
    fn a_moment_in_the_shutter_takes_the_sub_frame_rows() {
        use glam::{DMat4, DVec3};
        let accel = |t: f64| DMat4::from_translation(DVec3::new(1.0 + 0.2 * t + 0.3 * t * t, 0.1 * t, 0.0)) * DMat4::from_rotation_z(0.3 * t);
        let zoom = |t: f64| (0.8 + 0.1 * t + 0.08 * t * t) as f32;
        let mut p = three_frames(accel);
        for k in 0..3 {
            p.frames_camera.data[k * 19 + 16] = zoom(k as f64);
        }
        let whole = p.clone();
        let mut p = with_shutter(p, &[-0.25, 0.25], accel, zoom);
        let (w, sub) = (|f: usize| Key { frame: f, sub: None }, |f: usize, j: usize| Key { frame: f, sub: Some(j) });
        assert_eq!(keys(&p, 1), [(-1.0, w(0)), (-0.75, sub(0, 1)), (-0.25, sub(1, 0)), (0.0, w(1)), (0.25, sub(1, 1)), (0.75, sub(2, 0)), (1.0, w(2))]);
        for (t, want) in [(-0.25, (sub(1, 0), w(1), 0.0)), (-0.125, (sub(1, 0), w(1), 0.5)), (0.25, (w(1), sub(1, 1), 1.0)), (0.5, (sub(1, 1), sub(2, 0), 0.5)), (-0.875, (w(0), sub(0, 1), 0.5)), (1.0, (sub(2, 0), w(2), 1.0))] {
            assert_eq!(moment_rows(&p, 1, t).unwrap(), Some(want), "t = {t}");
        }
        let row = |t: f64| accel(t).as_mat4();
        assert_eq!(instance_at(&p, 1, 1, -0.25).unwrap().f32(), row(0.75), "落在子帧时刻上就是子帧那一行");
        assert_eq!(instance_at(&p, 1, 1, 0.25).unwrap().f32(), row(1.25));
        assert_eq!(instance_at(&p, 1, 1, 0.5).unwrap().f32(), crate::cycles_transform::interpolate(row(1.25), row(1.75), 0.5));
        assert_ne!(instance_at(&whole, 1, 1, -0.25).unwrap().f32(), row(0.75), "只在整帧之间插值，加速度丢了");
        assert_eq!(camera_at(&p, 1, 0.25).unwrap().f32().w_axis.x, p.camera_matrix(1).w_axis.x + 0.25, "相机矩阵也取子帧那一行");
        assert_eq!(fov_at(&p, 1, 0.25).unwrap(), f64::from(zoom(1.25)));
        assert_eq!(fov_at(&p, 1, 0.125).unwrap(), 2.0 * half_tan_between(f64::from(zoom(1.0)), f64::from(zoom(1.25)), 0.5).atan());
        assert_ne!(fov_at(&whole, 1, 0.25).unwrap(), f64::from(zoom(1.25)));
        // 颜色样本的场景：那一刻的实例是子帧那一行，建完包的表逐位复原
        let before = (p.frames_instances.data.clone(), p.frames_camera.data.clone());
        let b = build_at(&mut p, 1, -0.25, (64, 32), None, &presets(), None).unwrap();
        assert_eq!(b.scene.instances[b.scene.retained.instanced(row_id(1)).unwrap().first as usize].world, row(0.75));
        assert_eq!((&p.frames_instances.data, &p.frames_camera.data), (&before.0, &before.1));
        // motion：以帧为中心 180 度的快门，两个端点正好是第 1 帧的两个子帧时刻，读数是两个子帧行下屏幕位置之差除以 0.5
        let size = (640u32, 320u32);
        let x = row(1.0).as_dmat4().transform_point3(DVec3::new(0.3, -0.2, 0.0));
        let screen = |t: f64| {
            let cam = DMat4::from_translation(DVec3::new(t - 1.0, 0.0, 0.0)) * p.camera_matrix(1).as_dmat4();
            let at = row(t).as_dmat4() * row(1.0).as_dmat4().inverse();
            crate::motion::Cam::new(cam, f64::from(zoom(t)), 2.0).screen(at.transform_point3(x), size.0, size.1).unwrap()
        };
        let want = (screen(1.25) - screen(0.75)) / 0.5;
        let read = |p: &Pack| {
            let b = build(p, 1, size, None, &presets(), None).unwrap();
            let o = b.placed[1].object.unwrap();
            let s = motion_step(p, 1, size, &b, Some((0.5, ShutterPosition::Center))).unwrap().unwrap();
            let got = s.motion([x.x as f32, x.y as f32, x.z as f32, (o + 1) as f32], size.0, size.1).unwrap();
            glam::DVec2::new(f64::from(got[0]), f64::from(got[1]))
        };
        assert!((read(&p) - want).abs().max_element() < 1e-3, "{:?} 对 {want:?}", read(&p));
        assert!((read(&whole) - want).abs().max_element() > 1e-2, "只在整帧之间插值的读数差得开");
    }

    /// 子帧行盖住了快门窗口的，第 0 帧、最后一帧以帧为中心也渲得了，不再要包外的行；窗口比子帧行宽的照旧报错。窗口里动不动只看窗口
    /// 要插值的关键时刻：第 1 行整帧不动、只在第 1 帧之后 0.25 帧那个子帧时刻挪开，第 1 帧以帧为中心的窗口里是动的，去掉子帧行不动，
    /// 第 2 帧的窗口碰不到那一刻也不动。
    #[test]
    fn sub_frame_rows_cover_the_shutter_window() {
        let still = |_: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0, 0.0, 0.0));
        let nudged = |t: f64| glam::DMat4::from_translation(glam::DVec3::new(if t == 1.25 { 1.1 } else { 1.0 }, 0.0, 0.0));
        let whole = three_frames(still);
        let p = with_shutter(whole.clone(), &[-0.25, 0.25], nudged, |_| 0.9);
        use ShutterPosition::{Center, End, Start};
        let ok = |k: usize, w: f64, pos: ShutterPosition| check_shutter_window(&p, k, w, pos).map_err(|e| (e.code, e.at));
        let refused = Err((BAD_ARGUMENT, "frame".to_string()));
        assert_eq!([Start, Center, End].map(|pos| ok(0, 0.5, pos)), [Ok(()), Ok(()), refused.clone()], "第 0 帧");
        assert_eq!([Start, Center, End].map(|pos| ok(2, 0.5, pos)), [refused.clone(), Ok(()), Ok(())], "最后一帧");
        assert_eq!([ok(0, 0.75, Center), ok(2, 0.75, Center)], [refused.clone(), refused], "窗口比子帧行宽");
        assert_eq!(rows_in_motion(&p, 1, 0.5, Center), [false, true]);
        assert_eq!(rows_in_motion(&whole, 1, 0.5, Center), [false, false]);
        assert_eq!(rows_in_motion(&p, 2, 0.5, Center), [false, false], "窗口外的那一刻不算");
        assert_eq!(rows_in_motion(&p, 1, 0.5, Start), [false, true]);
        assert_eq!(rows_in_motion(&p, 1, 0.5, End), [false, false]);
    }

    /// 子帧行里变焦后停住（从帧起点打开 180 度的快门，整帧行 fovY 都是 1.0，两个子帧时刻都是 0.8）：后半段两个关键时刻的 fovY 相同、
    /// 却和第 1 行的不同，颜色样本那一刻的半视角正切照样换成 0.8 的，和 motion 层同一个值；前半段在第 1 行与第一个子帧时刻之间插值。
    #[test]
    fn zoom_that_stops_inside_the_shutter_reaches_the_color_samples() {
        let still = |_: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0, 0.0, 0.0));
        let mut p = three_frames(still);
        for k in 0..3 {
            p.frames_camera.data[k * 19 + 16] = 1.0;
        }
        let mut p = with_shutter(p, &[0.25, 0.5], still, |_| 0.8);
        let tan = |p: &mut Pack, t: f64| build_at(p, 1, t, (64, 32), None, &presets(), None).unwrap().scene.camera.tan_half_fov;
        let (whole, zoomed) = (f64::from(1.0f32), f64::from(0.8f32));
        assert_eq!(tan(&mut p, 0.375), half_tan_between(zoomed, zoomed, 0.5) as f32, "后半段：两个子帧时刻都是 0.8");
        assert_ne!(tan(&mut p, 0.375), tan(&mut p, 0.0), "不是第 1 行的 1.0");
        assert_eq!(tan(&mut p, 0.125), half_tan_between(whole, zoomed, 0.5) as f32, "前半段：第 1 行与第一个子帧时刻之间");
        for t in [0.125, 0.375] {
            assert!((f64::from(tan(&mut p, t)) - (fov_at(&p, 1, t).unwrap() * 0.5).tan()).abs() < 1e-6, "t = {t}：和 motion 层同一个值");
        }
    }

    /// 快门时长在 Blender 里是 32 位浮点：0.7 帧存成 0.699999988，以帧为中心的子帧偏移是 ±0.349999994；渲染时给 252 度，窗口两端是
    /// ±0.35，比第 0 帧最早、最后一帧最晚的子帧时刻多出 6e-9 帧。差得不到 `KEY_SLACK` 的当作落在那个子帧时刻上：两帧都渲得了，端点取的
    /// 就是那一行；窗口再宽一点照旧报错。
    #[test]
    fn a_window_end_rounded_past_a_sub_frame_row_lands_on_it() {
        let moving = |t: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * t, 0.0, 0.0));
        let half = f64::from(0.7f32) / 2.0;
        let p = with_shutter(three_frames(moving), &[-half, half], moving, |_| 0.9);
        let w = 252.0 / 360.0;
        assert!(w / 2.0 > half && w / 2.0 - half < 1e-8, "两边的换算差一点");
        let ok = |k: usize, w: f64| check_shutter_window(&p, k, w, ShutterPosition::Center).map_err(|e| (e.code, e.at));
        assert_eq!([ok(0, w), ok(2, w)], [Ok(()), Ok(())]);
        assert_eq!(instance_at(&p, 0, 1, -w / 2.0).unwrap().f32(), moving(-half).as_mat4());
        assert_eq!(instance_at(&p, 2, 1, w / 2.0).unwrap().f32(), moving(2.0 + half).as_mat4());
        let refused = Err((BAD_ARGUMENT, "frame".to_string()));
        assert_eq!([ok(0, w + 1e-4), ok(2, w + 1e-4)], [refused.clone(), refused], "窗口再宽一点");
    }

    /// 没有子帧行的包：窗口伸到第 0 帧之前、最后一帧之后，差得再少也照旧报错（`KEY_SLACK` 只吸到子帧行上，整帧行在整数时刻，没有
    /// 舍入）；伸不出去的照旧渲得了。
    #[test]
    fn an_old_pack_window_past_its_first_or_last_row_is_refused_however_close() {
        let p = three_frames(|t: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * t, 0.0, 0.0)));
        let w = 1e-6;
        let ok = |k: usize, position| check_shutter_window(&p, k, w, position).map_err(|e| (e.code, e.at));
        let refused = Err((BAD_ARGUMENT, "frame".to_string()));
        assert_eq!([ok(0, ShutterPosition::Center), ok(2, ShutterPosition::Start)], [refused.clone(), refused]);
        assert_eq!([ok(1, ShutterPosition::Center), ok(0, ShutterPosition::Start), ok(2, ShutterPosition::End)], [Ok(()), Ok(()), Ok(())]);
    }

    /// 快门端点正好落在实例被隐藏的子帧时刻（子帧行左上 3×3 九个数全 0）：motion 和整帧差分一样写 0，不只剩相机的运动。第 1 帧从帧起点
    /// 打开 180 度，关上那一刻是偏移 0.5 的子帧时刻，第 1 行在那一刻被隐藏，相机在快门里横移；0.4 帧的窗口碰不到那一刻，只剩相机的运动。
    #[test]
    fn a_shutter_ending_on_a_hidden_sub_frame_row_gives_no_motion() {
        use glam::{DMat4, DVec4};
        let moving = |t: f64| DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * t, 0.1 * t, 0.0));
        let gone = |t: f64| if t == 1.5 { DMat4::from_cols(DVec4::ZERO, DVec4::ZERO, DVec4::ZERO, moving(t).w_axis) } else { moving(t) };
        let p = with_shutter(three_frames(moving), &[0.25, 0.5], gone, |_| 0.9);
        let size = (640u32, 320u32);
        let b = build(&p, 1, size, None, &presets(), None).unwrap();
        let o = b.placed[1].object.unwrap();
        let x = moving(1.0).transform_point3(glam::DVec3::new(0.3, -0.2, 0.0)).as_vec3();
        let read = |w: f64| motion_step(&p, 1, size, &b, Some((w, ShutterPosition::Start))).unwrap().unwrap().motion([x.x, x.y, x.z, (o + 1) as f32], size.0, size.1).unwrap();
        assert_eq!(read(0.5), [0.0, 0.0], "关上那一刻落在被隐藏的子帧时刻");
        assert!(read(0.4)[0].abs() > 1.0, "碰不到那一刻：只剩相机的运动");
    }

    /// 快门里的子帧状态（`frames.shutter`，SP20）：清单里偏移在 (−1, 1) 里、不是 0、升序不重复，两张表的列与形状照 3.8；带变形表的
    /// 包不能有这一段。读文件时两张表的值照整帧的同一套查（有限、矩阵末行、SP3 镜像标记、fovY）。
    #[test]
    fn shutter_states_are_read_and_checked() {
        let seg = |offsets: Value, si: Value, sc: Value| json!({ "offsets": offsets, "instances": { "file": "f/si.f32", "shape": si, "fields": ["mat16"] }, "camera": { "file": "f/sc.f32", "shape": sc, "fields": ["mat16", "fovY"] } });
        let with = |s: Value| {
            let mut v = manifest();
            v["frames"]["shutter"] = s;
            v
        };
        let at = |v: &Value| parse_manifest(v).map(|_| ()).unwrap_err().at;
        let good = seg(json!([-0.25, 0.25]), json!([1, 2, 2, 16]), json!([1, 2, 17]));
        assert_eq!(parse_manifest(&with(good.clone())).unwrap().shutter.map(|s| s.offsets), Some(vec![-0.25, 0.25]));
        for (offsets, bad_at) in [(json!([]), "frames.shutter.offsets"), (json!([0.0]), "frames.shutter.offsets[0]"), (json!([-1.0]), "frames.shutter.offsets[0]"), (json!([1.0]), "frames.shutter.offsets[0]"), (json!([0.25, -0.25]), "frames.shutter.offsets[1]"), (json!([0.25, 0.25]), "frames.shutter.offsets[1]")] {
            let m = offsets.as_array().unwrap().len();
            assert_eq!(at(&with(seg(offsets.clone(), json!([1, m, 2, 16]), json!([1, m, 17])))), bad_at, "{offsets}");
        }
        assert_eq!(at(&with(seg(json!([0.25]), json!([1, 2, 2, 16]), json!([1, 1, 17])))), "frames.shutter.instances.shape");
        assert_eq!(at(&with(seg(json!([0.25]), json!([1, 1, 2, 16]), json!([1, 1, 19])))), "frames.shutter.camera.shape");
        assert_eq!(at(&with(seg(json!([0.25]), json!([1, 1, 2, 16, 1]), json!([1, 1, 17])))), "frames.shutter.instances.shape");
        let mut v = with(good.clone());
        v["frames"]["shutter"]["camera"]["fields"] = json!(["mat16", "fovY", "fstop"]);
        assert_eq!(at(&v), "frames.shutter.camera.fields");
        let mut v = with(good.clone());
        v["frames"]["shutter"]["lights"] = json!({});
        assert_eq!(parse_manifest(&v).map(|_| ()).unwrap_err().code, UNKNOWN_KEY);
        let mut v = with(good.clone());
        v["frames"]["instances"]["shape"] = json!([1, 1, 2, 16]);
        assert_eq!(at(&v), "frames.instances.shape", "整帧的表还是最多三维");
        let mut v = with(good.clone());
        v["geometry"]["meshes"][0]["deform"] = json!({ "file": "f/d.f32", "shape": [1, 3, 6], "fields": ["position", "cornerNormal"] });
        assert_eq!(at(&v), "frames.shutter");
        // 读文件
        let p = pack(0, false);
        let cam: Vec<f32> = [&p.frames_camera.data[..16], &[0.9]].concat();
        let (si, sc) = (p.frames_instances.data.repeat(2), cam.repeat(2));
        let write = |name: &str, si: &[f32], sc: &[f32]| {
            let d = scratch(name);
            std::fs::write(d.join("pack.json"), serde_json::to_vec(&with(good.clone())).unwrap()).unwrap();
            std::fs::write(d.join("i.u32"), [0u32, 0, 1, 0, 0, 0, 2, 0].map(|x| x.to_le_bytes()).concat()).unwrap();
            std::fs::write(d.join("f/i.f32"), f32_bytes(&p.frames_instances.data)).unwrap();
            std::fs::write(d.join("f/c.f32"), f32_bytes(&p.frames_camera.data)).unwrap();
            std::fs::write(d.join("f/l.f32"), f32_bytes(&p.frames_lights.data)).unwrap();
            std::fs::write(d.join("g.glb"), glb(2)).unwrap();
            std::fs::write(d.join("f/si.f32"), f32_bytes(si)).unwrap();
            std::fs::write(d.join("f/sc.f32"), f32_bytes(sc)).unwrap();
            d
        };
        let d = write("shutter-ok", &si, &sc);
        let q = load(&d).unwrap();
        assert_eq!(q.shutter.as_ref().map(|s| (&s.instances.data, &s.camera.data)), Some((&si, &sc)));
        std::fs::remove_dir_all(&d).unwrap();
        let mirrored = Mat4::from_scale(Vec3::new(-1.0, 1.0, 1.0)).to_cols_array();
        for (name, si, sc, bad_at) in [
            ("shutter-short", si[..60].to_vec(), sc.clone(), "frames.shutter.instances.file"),
            ("shutter-nan", [&si[..5], &[f32::NAN], &si[6..]].concat(), sc.clone(), "frames.shutter.instances.file"),
            ("shutter-row", [&si[..15], &[2.0], &si[16..]].concat(), sc.clone(), "frames.shutter.instances.file"),
            ("shutter-mirror", [&si[..48], &mirrored[..]].concat(), sc.clone(), "instances.file"),
            ("shutter-fov", si.clone(), [&sc[..33], &[0.0]].concat(), "frames.shutter.camera.file"),
        ] {
            let d = write(name, &si, &sc);
            let e = load(&d).unwrap_err();
            assert_eq!(e.at, bad_at, "{name}：{}", e.message);
            std::fs::remove_dir_all(&d).unwrap();
        }
    }

    /// 三帧的包（`three_frames`），网格换成 n × n 格的板（模型空间 [0, 1]²、z = 0、法线 +z），加变形表：第 k 帧顶点 v 的位置与
    /// 每角法线是 `shape(k, v)`。两行实例共用这个网格，都变形。
    fn deforming(n: usize, moving: impl Fn(f64) -> glam::DMat4, shape: impl Fn(f64, Vec3) -> (Vec3, Vec3)) -> Pack {
        let mut p = three_frames(moving);
        let (mut verts, mut idx) = (vec![], vec![]);
        for i in 0..=n {
            for j in 0..=n {
                verts.push(Vec3::new(i as f32 / n as f32, j as f32 / n as f32, 0.0));
            }
        }
        let v = |i: usize, j: usize| (i * (n + 1) + j) as u32;
        for i in 0..n {
            for j in 0..n {
                idx.extend([v(i, j), v(i + 1, j), v(i + 1, j + 1), v(i, j), v(i + 1, j + 1), v(i, j + 1)]);
            }
        }
        p.meshes[0].tris = idx.len() / 3;
        p.geometry[0] = world::Geometry { positions: verts.iter().flat_map(|v| v.to_array()).collect::<Vec<f32>>().into(), normals: [0.0, 0.0, 1.0].repeat(verts.len()), uvs: vec![], indices: idx.into(), groups: vec![], colors: vec![] };
        let mut data = vec![];
        for k in 0..3 {
            for &x in &verts {
                let (q, m) = shape(f64::from(k), x);
                data.extend([q.x, q.y, q.z, m.x, m.y, m.z]);
            }
        }
        p.deform = vec![Some(Table { file: "f/d.f32".into(), shape: vec![3, verts.len(), 6], fields: vec!["position".into(), "cornerNormal".into()], data })];
        p
    }

    /// 板沿 x 随 y 斜切、整体往 z 鼓（第 k 帧斜切 0.1k、鼓 0.05k），法线跟着斜：位置与法线都随帧变。
    fn shear(k: f64, v: Vec3) -> (Vec3, Vec3) {
        let s = 0.1 * k as f32;
        (Vec3::new(v.x + s * v.y, v.y, 0.05 * k as f32 * (1.0 + v.x)), Vec3::new(-0.05 * k as f32, -0.03 * k as f32, 1.0).normalize())
    }

    /// 变形表（场景包契约 3.3 `deform`、5.13）：清单里列错、形状不对报在那张表上；读包时第二维对几何文件里的顶点数，表里有非有限的数
    /// 报在文件上；读进来的就是文件里的数。
    #[test]
    fn deform_tables_are_read_and_checked() {
        let table = |shape: serde_json::Value, fields: serde_json::Value| json!({ "file": "f/d.f32", "shape": shape, "fields": fields });
        let with = |t: serde_json::Value| {
            let mut v = manifest();
            v["geometry"]["meshes"][0]["deform"] = t;
            v
        };
        let at = |v: &Value| parse_manifest(v).map(|_| ()).unwrap_err().at;
        assert!(parse_manifest(&with(table(json!([1, 3, 6]), json!(["position", "cornerNormal"])))).is_ok());
        assert_eq!(at(&with(table(json!([1, 3, 6]), json!(["cornerNormal", "position"])))), "geometry.meshes[0].deform.fields");
        assert_eq!(at(&with(table(json!([2, 3, 6]), json!(["position", "cornerNormal"])))), "geometry.meshes[0].deform.shape");
        assert_eq!(at(&with(table(json!([1, 18]), json!(["position", "cornerNormal"])))), "geometry.meshes[0].deform.shape");
        let p = pack(0, false);
        let write = |name: &str, shape: serde_json::Value, rows: &[f32]| {
            let d = scratch(name);
            std::fs::write(d.join("pack.json"), serde_json::to_vec(&with(table(shape, json!(["position", "cornerNormal"])))).unwrap()).unwrap();
            std::fs::write(d.join("i.u32"), [0u32, 0, 1, 0, 0, 0, 2, 0].map(|x| x.to_le_bytes()).concat()).unwrap();
            std::fs::write(d.join("f/i.f32"), f32_bytes(&p.frames_instances.data)).unwrap();
            std::fs::write(d.join("f/c.f32"), f32_bytes(&p.frames_camera.data)).unwrap();
            std::fs::write(d.join("f/l.f32"), f32_bytes(&p.frames_lights.data)).unwrap();
            std::fs::write(d.join("g.glb"), glb(2)).unwrap();
            std::fs::write(d.join("f/d.f32"), f32_bytes(rows)).unwrap();
            d
        };
        // 三个顶点：位置随便取，每角法线是单位向量
        let rows: Vec<f32> = (0..3).flat_map(|v| [v as f32 * 0.1, 0.2, -0.3 * v as f32, 0.6, 0.0, -0.8]).collect();
        let d = write("deform-ok", json!([1, 3, 6]), &rows);
        assert_eq!(load(&d).unwrap().deform[0].as_ref().map(|t| t.data.clone()), Some(rows.clone()));
        std::fs::remove_dir_all(&d).unwrap();
        let d = write("deform-verts", json!([1, 4, 6]), &[rows.clone(), vec![0.0; 6]].concat());
        assert_eq!(load(&d).unwrap_err().at, "geometry.meshes[0].deform.shape");
        std::fs::remove_dir_all(&d).unwrap();
        let mut bad = rows.clone();
        bad[7] = f32::NAN;
        let d = write("deform-nan", json!([1, 3, 6]), &bad);
        assert_eq!(load(&d).unwrap_err().at, "geometry.meshes[0].deform.file");
        std::fs::remove_dir_all(&d).unwrap();
        // 每角法线是零向量、没归一化：报在文件上，说是第几帧第几个顶点
        for (name, n) in [("deform-zero-normal", [0.0, 0.0, 0.0]), ("deform-long-normal", [0.0, 0.0, 1.001])] {
            let mut bad = rows.clone();
            bad[6 + 3..6 + 6].copy_from_slice(&n);
            let d = write(name, json!([1, 3, 6]), &bad);
            let e = load(&d).unwrap_err();
            assert_eq!(e.at, "geometry.meshes[0].deform.file");
            assert!(e.message.contains("第 0 帧第 1 个顶点"), "{}", e.message);
            std::fs::remove_dir_all(&d).unwrap();
        }
    }

    /// 变形的网格每一帧用变形表那一行的顶点，快门里的时刻取相邻两行之间线性插值的；它在内核里标成变形（`InstMesh::deforms`，BLAS
    /// 快建、快门里各步只重建它）。
    #[test]
    fn a_deforming_mesh_takes_its_frames_vertices() {
        let p = &mut deforming(3, |k| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.0, 0.0)), shear);
        let pool = |b: &Built| {
            let mesh = b.scene.retained.instanced(row_id(1)).unwrap().mesh.unwrap() as usize;
            let m = b.scene.meshes[mesh];
            assert!(m.deforms);
            b.scene.pool_tris[m.first as usize..(m.first + m.count) as usize].to_vec()
        };
        let g = p.geometry[0].clone();
        let want = |at: &dyn Fn(Vec3) -> Vec3| g.indices.iter().map(|&i| at(Vec3::from_slice(&g.positions[i as usize * 3..]))).collect::<Vec<_>>();
        let flat = |t: Vec<[Vec3A; 3]>| t.into_iter().flatten().map(Vec3::from).collect::<Vec<_>>();
        let b = build(p, 1, (64, 32), None, &presets(), None).unwrap();
        assert_eq!(flat(pool(&b)), want(&|v| shear(1.0, v).0));
        let half = flat(pool(&build_at(p, 1, 0.5, (64, 32), None, &presets(), None).unwrap()));
        let lerp = want(&|v| shear(1.0, v).0.lerp(shear(2.0, v).0, 0.5));
        assert!(half.iter().zip(&lerp).all(|(a, b)| (*a - *b).abs().max_element() < 1e-6), "快门里的时刻在相邻两行之间线性插值");
        assert_eq!(flat(pool(&build(p, 1, (64, 32), None, &presets(), None).unwrap())), want(&|v| shear(1.0, v).0), "换回原样");
        // 没有变形表的网格照旧不标
        p.deform = vec![None];
        let b = build(p, 1, (64, 32), None, &presets(), None).unwrap();
        assert!(!b.scene.meshes[b.scene.retained.instanced(row_id(1)).unwrap().mesh.unwrap() as usize].deforms);
    }

    /// 变形网格的 motion（输出通道契约 5.6）：命中点跟着命中三角形的三个顶点走，在另一时刻取同一个重心坐标的点，再用那一刻的实例
    /// 矩阵变过去；整帧差分与快门两个时刻都照解析值（命中点是单精度的，差在 1e-4 像素以内）。拿刚体的式子算（只跟着矩阵走）差得开。
    #[test]
    fn motion_follows_the_deforming_triangle() {
        let moving = |k: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0)) * glam::DMat4::from_rotation_z(0.3 * k);
        let p = &mut deforming(3, moving, shear);
        let size = (640u32, 320u32);
        let b = build(p, 1, size, None, &presets(), None).unwrap();
        let o = b.placed[1].object.unwrap();
        let tri = |k: f64, t: usize| [0, 1, 2].map(|c| shear(k, Vec3::from_slice(&p.geometry[0].positions[p.geometry[0].indices[t * 3 + c] as usize * 3..])).0.as_dvec3());
        let lerp = |a: [glam::DVec3; 3], b: [glam::DVec3; 3], s: f64| [0, 1, 2].map(|c| a[c] + (b[c] - a[c]) * s);
        let cam = |m: glam::DMat4| crate::motion::Cam::new(m, f64::from(p.frames_camera.data[16]), 2.0);
        let screen = |m: glam::DMat4, x: glam::DVec3| cam(m).screen(x, size.0, size.1).unwrap();
        let cam_m = p.camera_matrix(1).as_dmat4();
        for (t, l) in [(0usize, [0.2, 0.3, 0.5]), (7, [0.6, 0.1, 0.3]), (17, [1.0 / 3.0; 3])] {
            let at = |q: [glam::DVec3; 3]| q[0] * l[0] + q[1] * l[1] + q[2] * l[2];
            let x = moving(1.0).transform_point3(at(tri(1.0, t))).as_vec3();
            let hit = [x.x, x.y, x.z, (o + 1) as f32];
            let read = |shutter| motion_step(p, 1, size, &b, shutter).unwrap().unwrap().motion_prim(hit, 99, size.0, size.1, &|obj, prim| (obj == o && prim == 99).then_some(t)).unwrap();
            // 整帧差分：第 2 帧同一个重心坐标的点，减命中点
            let want = screen(cam_m, moving(2.0).transform_point3(at(tri(2.0, t)))) - screen(cam_m, x.as_dvec3());
            let got = read(None);
            assert!((f64::from(got[0]) - want.x).abs() < 1e-4 && (f64::from(got[1]) - want.y).abs() < 1e-4 && want.length() > 1.0, "整帧差分 {got:?} 对 {want:?}");
            // 快门 180 度从帧起点打开：关上那一刻是第 1、2 两行正中，顶点线性插值，矩阵照颜色样本的插值
            let close = instance_at(p, 1, 1, 0.5).unwrap().f64().transform_point3(at(lerp(tri(1.0, t), tri(2.0, t), 0.5)));
            let want = (screen(camera_at(p, 1, 0.5).unwrap().f64(), close) - screen(cam_m, x.as_dvec3())) / 0.5;
            let got = read(Some((0.5, ShutterPosition::Start)));
            assert!((f64::from(got[0]) - want.x).abs() < 1e-4 && (f64::from(got[1]) - want.y).abs() < 1e-4, "快门 {got:?} 对 {want:?}");
            // 只跟着矩阵走的刚体式子差得开
            let mut s = motion_step(p, 1, size, &b, None).unwrap().unwrap();
            s.deform.clear();
            let rigid = s.motion(hit, size.0, size.1).unwrap();
            let want = screen(cam_m, moving(2.0).transform_point3(at(tri(2.0, t)))) - screen(cam_m, x.as_dvec3());
            assert!((f64::from(rigid[0]) - want.x).abs().max((f64::from(rigid[1]) - want.y).abs()) > 0.1, "刚体 {rigid:?} 对 {want:?}");
        }
        // 找不到命中的三角形：报错，不编一个数
        let x = moving(1.0).transform_point3(tri(1.0, 0)[0]).as_vec3();
        assert!(motion_step(p, 1, size, &b, None).unwrap().unwrap().motion_prim([x.x, x.y, x.z, (o + 1) as f32], 0, size.0, size.1, &|_, _| None).is_err());
    }

    /// 从内核的三角形（全局号）找回网格里的三角形（`DeformTris`）：硬件求交（实例共用网格池）、软件求交（实例摊平）、镜像件（摊平时
    /// 换了绕序）、建场景时就摊平的（玻璃一类）都对：找回的三角形在这一帧的顶点照实例矩阵变过去，就是内核里那个三角形的三个顶点。
    #[test]
    fn deform_tris_find_the_mesh_triangles() {
        let moving = |k: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0));
        for (hwrt, mirror, glass) in [(true, false, false), (false, false, false), (true, true, false), (false, true, false), (true, false, true)] {
            let p = &mut deforming(3, moving, shear);
            if mirror {
                p.rows[1][3] = 1;
                for k in 0..3usize {
                    let m = moving(k as f64).as_mat4() * Mat4::from_scale(Vec3::new(-1.0, 1.0, 1.0));
                    p.frames_instances.data[(k * 2 + 1) * 16..][..16].copy_from_slice(&m.to_cols_array());
                }
            }
            if glass {
                p.materials[0].closure = Closure::Glass;
            }
            let Built { scene: mut sc, placed } = build(p, 1, (64, 32), None, &presets(), None).unwrap();
            let prep = crate::prepare_as(hwrt, &mut sc, &mut vec![]).unwrap();
            let tris = DeformTris::new(&HashSet::from([0, 1]), &sc, &prep);
            let pool_first: usize = prep.groups.iter().sum();
            let corners = |t: usize| [0, 1, 2].map(|c| Vec3::from_slice(&prep.tri_verts[t * 3 + c][..3]));
            let want = |row: usize, t: usize| {
                let m = p.instance_matrix(1, row);
                let mut v = [0, 1, 2].map(|c| m.transform_point3(shear(1.0, Vec3::from_slice(&p.geometry[0].positions[p.geometry[0].indices[t * 3 + c] as usize * 3..])).0).to_array());
                v.sort_by(|a, b| a.partial_cmp(b).unwrap());
                v
            };
            let mut seen = 0;
            for k in 0..prep.tri_verts.len() / 3 {
                // 平铺的三角形在世界坐标里，物体从属性里读；池里的在模型坐标里，用它的每个实例各查一遍
                let cands: Vec<(u32, Mat4)> = if k < pool_first {
                    vec![(sc.attrs[k].x[1].to_bits(), Mat4::IDENTITY)]
                } else {
                    sc.instances.iter().filter(|i| { let m = sc.meshes[i.mesh as usize]; (pool_first + m.first as usize..pool_first + (m.first + m.count) as usize).contains(&k) }).map(|i| (i.object, i.world)).collect()
                };
                for (object, w) in cands {
                    let row = placed.iter().find(|x| x.object == Some(object)).unwrap().row;
                    let t = tris.locate(object, k as u32).unwrap_or_else(|| panic!("{hwrt} {mirror} {glass}：三角形 {k}（物体 {object}）找不回来"));
                    let mut got = corners(k).map(|v| w.transform_point3(v).to_array());
                    got.sort_by(|a, b| a.partial_cmp(b).unwrap());
                    let e = want(row, t);
                    assert!(got.iter().flatten().zip(e.iter().flatten()).all(|(a, b)| (a - b).abs() < 1e-5), "{hwrt} {mirror} {glass}：三角形 {k} 找成了第 {t} 个：{got:?} 对 {e:?}");
                    seen += 1;
                }
            }
            assert_eq!(seen, 2 * p.meshes[0].tris, "{hwrt} {mirror} {glass}：两行的三角形都找过");
        }
    }

    /// 快门的各步原位改（gpu.rs `update_shutter_step`）与每步整份重传逐字节相同（要显卡，没有就跳过）：第 1 行在快门里匀速平移并
    /// 转动，八个样本分四步，中间两步故意让三角形属性不同、整份重传，之后接着和重传的那一份比、原位改。软件求交摊平的三角形挪了，
    /// 每步照旧整份重传。
    #[test]
    fn shutter_steps_updated_in_place_render_as_full_uploads() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let moving = |k: f64| glam::DMat4::from_translation(glam::DVec3::new(1.0 + 0.2 * k, 0.1 * k, 0.0)) * glam::DMat4::from_rotation_z(0.3 * k);
        let (spp, steps, size) = (8u32, 4u32, (64u32, 32u32));
        let render = |keyed: bool| {
            // 只留动的那一行：它的网格只被它用，照 Cycles 开着运动模糊时不烘法线，各个时刻的三角形属性才相同
            let mut p = three_frames(moving);
            p.rows.truncate(1);
            p.rows[0] = [0, 0, 2, 0];
            p.frames_instances.shape[1] = 1;
            p.frames_instances.data = (0..3).flat_map(|k| moving(f64::from(k)).as_mat4().to_cols_array()).collect();
            check_tables(&p).unwrap();
            p.in_motion = rows_in_motion(&p, 1, 0.5, ShutterPosition::Center);
            assert_eq!(p.in_motion, [true]);
            let mut sc = build(&p, 1, size, None, &presets(), None).unwrap().scene;
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let mut up = g.upload(&sc, &g.film_buffer(size.0, size.1, &prep.params.film).unwrap(), &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, &mut vec![]).unwrap();
            let (mut sc, mut prep) = (sc, prep);
            if keyed {
                up.shutter = Some(crate::gpu::ShutterCopy::take(&mut sc, &mut prep));
            }
            let mut i = 0u32;
            let mut next = || -> Result<Option<crate::gpu::ShutterStep>> {
                if i == steps {
                    return Ok(None);
                }
                // 第 1 步把法线照旧烘进世界空间：三角形属性和前一份不同，整份重传；第 2 步又和重传的那一份不同；第 3 步接着原位改
                let saved = std::mem::take(&mut p.in_motion);
                if i != 1 {
                    p.in_motion = saved.clone();
                }
                let built = build_at(&mut p, 1, -0.25 + (f64::from(i) + 0.5) / f64::from(steps) * 0.5, size, None, &presets(), None);
                p.in_motion = saved;
                let mut sc = built?.scene;
                let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
                let params = prep.params;
                i += 1;
                Ok(Some(crate::gpu::ShutterStep { scene: sc, prep, params, samples: spp / steps }))
            };
            let mut timings = vec![];
            let color = g.render_uploaded(&mut up, size.0, size.1, prep.params, spp, false, &mut timings, Some(&mut next)).unwrap().color;
            (bytemuck::cast_slice::<_, u8>(&color).to_vec(), timings.iter().find(|t| t.0 == "shutter_in_place").map(|t| t.1))
        };
        let (fast, in_place) = render(true);
        let (full, none) = render(false);
        assert!(bytemuck::cast_slice::<_, f32>(&fast).iter().any(|c| *c > 0.0), "画面是黑的，比不出东西");
        assert!(fast == full, "原位改与整份重传的颜色应逐字节相同");
        // 第 0、3 步原位改，第 1、2 步整份重传（软件求交摊平的三角形挪了，每步都重传）
        assert_eq!((in_place, none), (Some(if g.hwrt { 2.0 } else { 0.0 }), Some(0.0)));
    }

    /// 快门里只有网格在变形（两行实例都不动）：各步原位改（重写变形那一段三角形、只新建它的 BLAS）与每步整份重传逐字节相同，
    /// 硬件求交时各步都原位改（要显卡，没有就跳过）；软件求交摊平的三角形变了，每步整份重传。变形确实进了画面：去掉变形表画面就不同。
    #[test]
    fn deforming_steps_updated_in_place_render_as_full_uploads() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let still = |_: f64| glam::DMat4::from_translation(glam::DVec3::new(0.6, -0.4, 0.0));
        let (spp, steps, size) = (8u32, 4u32, (64u32, 32u32));
        let render = |keyed: bool, deform: bool| {
            let mut p = deforming(8, still, shear);
            if !deform {
                p.deform = vec![None];
            }
            let mut sc = build(&p, 1, size, None, &presets(), None).unwrap().scene;
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let mut up = g.upload(&sc, &g.film_buffer(size.0, size.1, &prep.params.film).unwrap(), &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, &mut vec![]).unwrap();
            let (mut sc, mut prep) = (sc, prep);
            if keyed {
                up.shutter = Some(crate::gpu::ShutterCopy::take(&mut sc, &mut prep));
            }
            let mut i = 0u32;
            let mut next = || -> Result<Option<crate::gpu::ShutterStep>> {
                if i == steps {
                    return Ok(None);
                }
                let mut sc = build_at(&mut p, 1, (f64::from(i) + 0.5) / f64::from(steps) * 0.5, size, None, &presets(), None)?.scene;
                let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
                let params = prep.params;
                i += 1;
                Ok(Some(crate::gpu::ShutterStep { scene: sc, prep, params, samples: spp / steps }))
            };
            let mut timings = vec![];
            let color = g.render_uploaded(&mut up, size.0, size.1, prep.params, spp, false, &mut timings, Some(&mut next)).unwrap().color;
            (bytemuck::cast_slice::<_, u8>(&color).to_vec(), timings.iter().find(|t| t.0 == "shutter_in_place").map(|t| t.1))
        };
        let (fast, in_place) = render(true, true);
        let (full, none) = render(false, true);
        assert!(bytemuck::cast_slice::<_, f32>(&fast).iter().any(|c| *c > 0.0), "画面是黑的，比不出东西");
        assert!(fast == full, "原位改与整份重传的颜色应逐字节相同");
        assert_eq!((in_place, none), (Some(if g.hwrt { f64::from(steps) } else { 0.0 }), Some(0.0)));
        assert!(render(true, false).0 != fast, "去掉变形表画面应当不同");
    }

    /// 查「只列叶子实体」（SP14）的耗时与名字总长度成正比：二十万个实例的清单也在几秒内校验完。
    #[test]
    fn many_instances_are_checked_quickly() {
        let n = 200_000;
        let mut v = manifest();
        v["instances"]["shape"] = json!([n, 4]);
        v["instances"]["names"] = json!((0..n).map(|i| format!("kit.p{i}")).collect::<Vec<_>>());
        v["instances"]["class"] = json!(vec!["part"; n]);
        v["frames"]["instances"]["shape"] = json!([1, n, 16]);
        let t = std::time::Instant::now();
        assert_eq!(parse_manifest(&v).unwrap().names.len(), n);
        assert!(t.elapsed().as_secs_f64() < 10.0, "{:?}", t.elapsed());
    }

    /// 一个空的临时包目录（系统临时目录下，按测试名与进程号分开）。
    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("beiming-pack-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("f")).unwrap();
        d
    }

    fn f32_bytes(x: &[f32]) -> Vec<u8> {
        x.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    /// 内存上限在读之前查：表的 shape 声明了 2 GiB（文件根本不存在）、几何文件是 1 GiB 多一个字节的稀疏文件，都报带码的错。
    #[test]
    fn oversized_files_are_refused_before_reading() {
        let c = 1usize << 24;
        let mut v = manifest();
        v["frames"]["count"] = json!(c);
        v["frames"]["instances"]["shape"] = json!([c, 2, 16]);
        v["frames"]["camera"]["shape"] = json!([c, 19]);
        v["frames"]["lights"]["shape"] = json!([c, 3, 17]);
        let d = scratch("big-table");
        std::fs::write(d.join("pack.json"), serde_json::to_vec(&v).unwrap()).unwrap();
        std::fs::write(d.join("i.u32"), [0u32, 0, 1, 0, 0, 0, 2, 0].map(|x| x.to_le_bytes()).concat()).unwrap();
        let e = load(&d).unwrap_err();
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "frames.instances.shape"), "{}", e.message);
        std::fs::remove_dir_all(&d).unwrap();

        let p = pack(0, false);
        let d = scratch("big-glb");
        std::fs::write(d.join("pack.json"), serde_json::to_vec(&manifest()).unwrap()).unwrap();
        std::fs::write(d.join("i.u32"), [0u32, 0, 1, 0, 0, 0, 2, 0].map(|x| x.to_le_bytes()).concat()).unwrap();
        std::fs::write(d.join("f/i.f32"), f32_bytes(&p.frames_instances.data)).unwrap();
        std::fs::write(d.join("f/c.f32"), f32_bytes(&p.frames_camera.data)).unwrap();
        std::fs::write(d.join("f/l.f32"), f32_bytes(&p.frames_lights.data)).unwrap();
        std::fs::File::create(d.join("g.glb")).unwrap().set_len(FILE_MAX + 1).unwrap();
        let e = load(&d).unwrap_err();
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "geometry.file"));
        assert!(e.message.contains("上限"), "{}", e.message);
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// 单张表与三张表合计的上限（这里换成小数，免得造大清单）：超了报在让它超的那张表的 shape 上。
    #[test]
    fn table_limits_name_the_shape() {
        let p = parse_manifest(&manifest()).unwrap();
        assert_eq!(table_bytes(&p, 1000, 1000).unwrap(), [128, 76, 204]);
        assert_eq!(table_bytes(&p, 200, 1000).unwrap_err().at, "frames.lights.shape");
        assert_eq!(table_bytes(&p, 1000, 150).unwrap_err().at, "frames.camera.shape");
    }

    #[test]
    fn n2a_transmission_glass_refraction_and_rejections() {
        // 1. Principled 透射 + 薄壁 + IOR + specularTint：写入独立槽，layer[0] 恒 0（与 ThreeRT F_GLASS 隔离）
        let mut p = pack(0, false);
        let mut m0 = p.materials[0].clone();
        m0.params.ior = Some(1.6);
        m0.params.transmission_weight = Some(0.8);
        m0.params.thin_wall = Some(true);
        m0.params.specular_tint = Some([0.8, 0.9, 1.0]);
        p.materials[0] = m0;
        let built = build(&p, 0, (32, 32), None, &presets(), None).unwrap();
        let slot = built.scene.retained.materials[&1] as usize;
        let gm = built.scene.materials[slot];
        assert_eq!(gm.layer[0], 0.0, "Cycles 透射绝不污染 layer[0]（ThreeRT 旧玻璃）");
        assert!((gm.layer[1] - 1.6).abs() < 1e-6);
        assert!((gm.cycles_transmission - 0.8).abs() < 1e-6);
        assert_eq!(gm.specular_tint, [0.8, 0.9, 1.0]);
        assert_ne!(gm.flags & scene::MATERIAL_FLAG_CYCLES_TRANSMISSION, 0);
        assert_ne!(gm.flags & scene::MATERIAL_FLAG_THIN_WALLED, 0);
        let feats = crate::gpu::features_of(&built.scene.materials, 0, false, false, [0; crate::GROUPS], 0);
        assert_eq!(feats & crate::gpu::F_GLASS, 0, "绝不触发 ThreeRT F_GLASS");
        assert_ne!(feats & crate::gpu::F_TRANSMISSION, 0);
        assert_ne!(feats & crate::gpu::F_SPECULAR_TINT, 0);

        // 2. 独立 glass（multi_ggx / ggx）与 refraction 闭包
        for (closure, dist, want_class, want_ms) in [
            ("glass", Some("multi_ggx"), scene::MATERIAL_CLASS_GLASS, true),
            ("glass", Some("ggx"), scene::MATERIAL_CLASS_GLASS, false),
            ("refraction", Some("ggx"), scene::MATERIAL_CLASS_REFRACTION, false),
        ] {
            let mut v = manifest();
            let mut mp = json!({ "color": [0.9, 0.95, 1.0], "roughness": 0.15, "ior": 1.5 });
            if let Some(d) = dist { mp["distribution"] = json!(d); }
            v["materials"][0] = json!({ "name": "g", "closure": closure, "params": mp });
            let parsed = parse_manifest(&v).unwrap();
            let mut p2 = pack(0, false);
            p2.materials[0] = parsed.materials[0].clone();
            let b = build(&p2, 0, (32, 32), None, &presets(), None).unwrap();
            let gm = b.scene.materials[b.scene.retained.materials[&1] as usize];
            assert_eq!(gm.layer[0], 0.0);
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_CLASS_MASK) >> scene::MATERIAL_FLAG_CLASS_SHIFT, want_class);
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_MULTISCATTER) != 0, want_ms);
            let f2 = crate::gpu::features_of(&b.scene.materials, 0, false, false, [0; crate::GROUPS], 0);
            assert_ne!(f2 & crate::gpu::F_TRANSMISSION, 0);
        }

        // 3. 节点图驱动 glass.color / ior / roughness 与 surface.transmissionWeight
        let mut vg = manifest();
        vg["materials"][0] = json!({
            "name": "g",
            "closure": "glass",
            "params": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.5 },
            "graph": {
                "nodes": [{ "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 1.2, "b": 0.3, "c": 0.0 } }],
                "outputs": { "ior": { "node": "m", "output": "value" }, "color": { "node": "m", "output": "value" } }
            }
        });
        let parsed = parse_manifest(&vg).unwrap();
        let mut p3 = pack(0, false);
        p3.materials[0] = parsed.materials[0].clone();
        let b3 = build(&p3, 0, (32, 32), None, &presets(), None).unwrap();
        assert_eq!(b3.scene.graphs.len(), 1);

        // 4. 显式拒收：beckmann、refraction+multi_ggx、跨闭包参数与端口、mix.set 混新参数
        for (edit, want_code) in [
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "g", "closure": "glass", "params": { "color": [1, 1, 1], "roughness": 0.1, "ior": 1.5, "distribution": "beckmann" } }); }) as Box<dyn Fn(&mut Value)>, UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "g", "closure": "refraction", "params": { "color": [1, 1, 1], "roughness": 0.1, "ior": 1.45, "distribution": "multi_ggx" } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["color"] = json!([1, 1, 1]); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "g", "closure": "glass", "params": { "color": [1, 1, 1], "roughness": 0.1, "ior": 1.5, "metallic": 0.5 } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "g", "closure": "glass", "params": { "color": [1, 1, 1], "roughness": 0.1, "ior": 1.5 }, "graph": { "nodes": [{ "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.5, "b": 0.0, "c": 0.0 } }], "outputs": { "metallic": { "node": "m", "output": "value" } } } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["graph"] = json!({ "nodes": [{ "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.5, "b": 0.0, "c": 0.0 } }], "outputs": { "color": { "node": "m", "output": "value" } } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["ior"] = json!(0.0); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["ior"] = json!(1001.0); }), BAD_VALUE),
        ] {
            let mut v = manifest();
            edit(&mut v);
            let e = parse_manifest(&v).unwrap_err();
            assert_eq!(e.code, want_code, "{}", e.message);
        }
    }

    #[test]
    fn n2a_thin_wall_continues_under_last_direct_and_last_sun() {
        let quad = |size: f32| {
            let h = size * 0.5;
            world::Geometry {
                positions: vec![-h, -h, 0.0, h, -h, 0.0, h, h, 0.0, -h, h, 0.0].into(),
                normals: vec![0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
                uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
                indices: vec![0, 1, 2, 0, 2, 3].into(),
                groups: vec![],
                colors: vec![],
            }
        };
        let base_mat = |name: &str, color: [f32; 3], metallic: f32, roughness: f32, emissive: [f32; 3], emissive_intensity: f32| desc::Material {
            name: name.into(),
            color,
            opacity: 1.0,
            metalness: metallic,
            roughness,
            emissive,
            emissive_intensity,
            map: None,
            normal_map: None,
            normal_scale: None,
            roughness_map: None,
            metalness_map: None,
            ao_map: None,
            emissive_map: None,
            specular_intensity: None,
            clearcoat: None,
            clearcoat_roughness: None,
            transmission: None,
            transmission_map: None,
            ior: None,
            double_sided: true,
            alpha_test: None,
            transparent: false,
            shader: None,
            unlit: false,
            vertex_colors: false,
        };
        let build_scene = || {
            let mut w = world::World::default();
            w.set_geometry(1, quad(4.0)).unwrap();
            w.set_geometry(2, quad(6.0)).unwrap();
            w.set_material(1, base_mat("mirror", [1.0, 1.0, 1.0], 1.0, 0.0, [0.0; 3], 0.0));
            w.set_material(2, base_mat("thin", [0.5, 0.9, 0.6], 0.0, 0.0, [0.0; 3], 0.0));
            w.set_material(3, base_mat("emit", [0.0, 0.0, 0.0], 0.0, 1.0, [10.0, 10.0, 10.0], 1.0));
            // 相机 (-2, 0, 2) 朝 (0, 0, 0) 射向镜面，反射沿 (+1, 0, +1) 经 (1, 0, 1) 光滑薄壁打到 (2, 0, 2) 发光板
            w.set_object(1, "mirror".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let face_back = glam::Quat::from_rotation_y(-std::f32::consts::FRAC_PI_4 * 3.0);
            w.set_object(2, "thin".into(), None, world::Kind::Mesh { geometry: 1, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(2, Vec3::new(1.0, 0.0, 1.0), face_back, Vec3::ONE).unwrap();
            w.set_object(3, "emit".into(), None, world::Kind::Mesh { geometry: 2, material: 3, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(3, Vec3::new(2.0, 0.0, 2.0), face_back, Vec3::ONE).unwrap();
            // 放一盏不照亮镜面/发光板的平行光以实际走通 last_sun 分支
            w.set_object(4, "sun".into(), None, world::Kind::Light(desc::Light::Directional { color: [0.0, 0.0, 0.0], cast_shadow: false, intensity: 0.0, angular_diameter: 0.5, volumetric_scattering: 1.0, specular_scale: 1.0 }), true, false).unwrap();
            w.set_transform(4, Vec3::new(0.0, 5.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(-2.0, 0.0, 2.0), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(5, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(5, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 0.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "n2a-b3".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 1, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 32,
                height: 32,
                time: 0.0,
                camera: Some(5),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            let slot = sc.retained.materials[&2] as usize;
            let gm = &mut sc.materials[slot];
            gm.layer[0] = 0.0;
            gm.layer[1] = 1.5;
            gm.cycles_transmission = 1.0;
            gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION | scene::MATERIAL_FLAG_THIN_WALLED | scene::MATERIAL_FLAG_MULTISCATTER;
            sc
        };
        let render_mode = |switches: crate::gpu::KernelSwitches, light_paths: bool| -> Option<([f32; 3], Option<[f32; 3]>)> {
            let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions { kernel: switches, ..Default::default() }) {
                Ok(g) => g,
                Err(e) => {
                    eprintln!("skipped: {e}");
                    return None;
                }
            };
            let mut sc = build_scene();
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            assert_eq!(prep.params.counts[2], 1, "弹射上限须为 1");
            assert_eq!(prep.params.n2.has_thin_shadow, 1, "光滑薄壁须置 has_thin_shadow");
            if light_paths {
                prep.params.film = crate::gpu::KernelFilm::with_light_paths(0);
            }
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 8, false, &mut vec![]).unwrap();
            let mut sum = [0.0f64; 3];
            let mut n = 0usize;
            for y in 12..20 {
                for x in 12..20 {
                    let p = f.color[y * 32 + x];
                    for c in 0..3 { sum[c] += p[c] as f64; }
                    n += 1;
                }
            }
            let col = [0, 1, 2].map(|c| (sum[c] / n as f64) as f32);
            let lp_gi = f.light_paths.as_ref().map(|lp| {
                let mut gs = [0.0f64; 3];
                for y in 12..20 {
                    for x in 12..20 {
                        let idx = y * 32 + x;
                        for c in 0..3 {
                            gs[c] += (lp.layers[2][idx][c] + lp.layers[3][idx][c]) as f64 * lp.colors[1][idx][c] as f64;
                        }
                    }
                }
                [0, 1, 2].map(|c| (gs[c] / n as f64) as f32)
            });
            Some((col, lp_gi))
        };
        let Some((base, _)) = render_mode(crate::gpu::KernelSwitches::default(), false) else { return; };
        assert!(base[1] > 4.0 && base[0] > 2.0 && base[1] > base[0] * 1.4, "默认变体应经镜面+薄壁看到绿色发光面：{base:?}");
        for (name, sw) in [
            ("last_direct", crate::gpu::KernelSwitches { last_direct: true, ..Default::default() }),
            ("last_sun", crate::gpu::KernelSwitches { last_sun: true, ..Default::default() }),
        ] {
            let (col, lp_g) = render_mode(sw, true).unwrap();
            let lp_g = lp_g.unwrap();
            for c in 0..3 {
                assert!((col[c] - base[c]).abs() < 1e-3, "{name} 截断了光滑薄壁透明续行：got={col:?} want={base:?}");
                assert!((lp_g[c] - col[c]).abs() < 1e-2, "{name} 光路通道丢失了薄壁后发光贡献：lp={lp_g:?} col={col:?}");
            }
        }
    }

    #[test]
    fn n2a_unrelated_thin_wall_preserves_legacy_glass_shadow_tint_and_sky_parity() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let horiz_quad = |size: f32| {
            let h = size * 0.5;
            world::Geometry {
                positions: vec![-h, 0.0, h, h, 0.0, h, h, 0.0, -h, -h, 0.0, -h].into(),
                normals: vec![0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0],
                uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
                indices: vec![0, 1, 2, 0, 2, 3].into(),
                groups: vec![],
                colors: vec![],
            }
        };
        let make_mat = |name: &str, color: [f32; 3], roughness: f32, transmission: Option<f32>, ior: Option<f32>| desc::Material {
            name: name.into(),
            color,
            opacity: 1.0,
            metalness: 0.0,
            roughness,
            emissive: [0.0; 3],
            emissive_intensity: 0.0,
            map: None,
            normal_map: None,
            normal_scale: None,
            roughness_map: None,
            metalness_map: None,
            ao_map: None,
            emissive_map: None,
            specular_intensity: None,
            clearcoat: None,
            clearcoat_roughness: None,
            transmission,
            transmission_map: None,
            ior,
            double_sided: true,
            alpha_test: None,
            transparent: false,
            shader: None,
            unlit: false,
            vertex_colors: false,
        };
        let render_floor = |sky_mode: bool, add_unrelated_thin: bool, add_blocking_thin: bool| -> [f32; 3] {
            let mut w = world::World::default();
            w.set_geometry(1, horiz_quad(8.0)).unwrap();
            w.set_geometry(2, horiz_quad(if sky_mode { 400.0 } else { 8.0 })).unwrap();
            w.set_geometry(3, horiz_quad(8.0)).unwrap();
            w.set_material(1, make_mat("floor", [0.8, 0.8, 0.8], 1.0, None, None));
            // ThreeRT 旧玻璃（带 layer[0] = 1.0 与 TRI_NO_SHADOW）
            w.set_material(2, make_mat("legacy_glass", [0.1, 0.9, 0.2], 0.02, Some(1.0), Some(1.5)));
            w.set_material(3, make_mat("n2a_thin", if add_blocking_thin { [0.9, 0.9, 0.15] } else { [1.0, 1.0, 1.0] }, 0.0, None, None));
            w.set_object(1, "floor".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "legacy_glass".into(), None, world::Kind::Mesh { geometry: 2, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 1.5, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            if add_unrelated_thin || add_blocking_thin {
                w.set_object(3, "n2a_thin".into(), None, world::Kind::Mesh { geometry: 3, material: 3, own_blas: false, materials: vec![] }, true, false).unwrap();
                let pos = if add_blocking_thin { Vec3::new(0.0, 0.9, 0.0) } else { Vec3::new(50.0, 50.0, 0.0) };
                w.set_transform(3, pos, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }
            if !sky_mode {
                w.set_object(4, "pt".into(), None, world::Kind::Light(desc::Light::Point { color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 40.0, radius: 0.0, range: 0.0, volumetric_scattering: 1.0, specular_scale: 1.0 }), true, false).unwrap();
                w.set_transform(4, Vec3::new(0.0, 3.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.7, 2.5), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(5, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(5, t, r, s).unwrap();
            let sky_col = if sky_mode { [2.0, 2.0, 2.0] } else { [0.0, 0.0, 0.0] };
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: sky_col, intensity: 1.0, sky_light_intensity: 1.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "n2a-b4".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 1, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 32,
                height: 32,
                time: 0.0,
                camera: Some(5),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            if add_unrelated_thin || add_blocking_thin {
                let slot = sc.retained.materials[&3] as usize;
                let gm = &mut sc.materials[slot];
                gm.layer[0] = 0.0;
                gm.layer[1] = 1.5;
                gm.cycles_transmission = 1.0;
                gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION | scene::MATERIAL_FLAG_THIN_WALLED | scene::MATERIAL_FLAG_MULTISCATTER;
            }
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            assert_eq!(prep.params.n2.has_thin_shadow, u32::from(add_unrelated_thin || add_blocking_thin));
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            let mut sum = [0.0f64; 3];
            let mut n = 0usize;
            for y in 16..24 {
                for x in 12..20 {
                    let p = f.color[y * 32 + x];
                    for c in 0..3 { sum[c] += p[c] as f64; }
                    n += 1;
                }
            }
            [0, 1, 2].map(|c| (sum[c] / n as f64) as f32)
        };
        // 1. 点光经有色 ThreeRT 旧玻璃投射到地面：加入无关 N2a 薄壁后染色与衰减必须保持一致
        let pt_base = render_floor(false, false, false);
        let pt_mixed = render_floor(false, true, false);
        assert!(pt_base[1] > 0.1 && pt_base[1] > pt_base[0] * 5.0, "基准旧玻璃阴影应明显呈绿色：{pt_base:?}");
        for c in 0..3 {
            assert!((pt_mixed[c] - pt_base[c]).abs() < 1e-3, "无关 N2a 薄壁破坏了旧玻璃阴影染色：mixed={pt_mixed:?} base={pt_base:?}");
        }
        // 2. 天空光经单层 ThreeRT 旧玻璃（奇数层）：加入无关 N2a 薄壁后仍必须保持奇偶阻挡
        let sky_base = render_floor(true, false, false);
        let sky_mixed = render_floor(true, true, false);
        assert!(sky_base[1] < 0.02, "基准奇数层旧玻璃应阻挡天空光：{sky_base:?}");
        for c in 0..3 {
            assert!((sky_mixed[c] - sky_base[c]).abs() < 1e-3, "无关 N2a 薄壁破坏了旧玻璃天空光奇偶阻挡：mixed={sky_mixed:?} base={sky_base:?}");
        }
        // 3. 同一阴影射线先后穿过旧玻璃 [0.1,0.9,0.2] 与 N2a 薄壁 [0.9,0.9,0.15]：二者衰减相乘
        let pt_both = render_floor(false, false, true);
        assert!(pt_both[1] > 0.05 && pt_both[1] > pt_both[0] * 5.0 && pt_both[1] > pt_both[2] * 15.0, "双层混合透射阴影应保留两层叠加衰减：{pt_both:?}");
    }

    /// B1 边界回归：着色法线偏离几何法线（N != Ng）时，N2a 玻璃与纯折射的直接光求值必须按几何法线 Ng
    /// 严格核对反射（dot(Ng, wo) > 0）与透射（dot(Ng, wo) < 0）侧，不得出现与采样端矛盾的虚假同侧透射或背侧反射。
    #[test]
    fn n2a_tilted_normal_rejects_wrong_geometric_side_direct_light() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let deg = |d: f32| d.to_radians();
        // 平面置于 z = 0，几何法线 Ng = (0, 0, +1)，但顶点着色法线 N 朝 +X 倾斜 60°
        let nx = deg(60.0).sin();
        let nz = deg(60.0).cos();
        let tilted_quad = world::Geometry {
            positions: vec![-4.0, -4.0, 0.0, 4.0, -4.0, 0.0, 4.0, 4.0, 0.0, -4.0, 4.0, 0.0].into(),
            normals: vec![nx, 0.0, nz, nx, 0.0, nz, nx, 0.0, nz, nx, 0.0, nz],
            uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
            indices: vec![0, 1, 2, 0, 2, 3].into(),
            groups: vec![],
            colors: vec![],
        };
        let make_mat = |name: &str| desc::Material {
            name: name.into(),
            color: [1.0, 1.0, 1.0],
            opacity: 1.0,
            metalness: 0.0,
            roughness: 0.5,
            emissive: [0.0; 3],
            emissive_intensity: 0.0,
            map: None,
            normal_map: None,
            normal_scale: None,
            roughness_map: None,
            metalness_map: None,
            ao_map: None,
            emissive_map: None,
            specular_intensity: None,
            clearcoat: None,
            clearcoat_roughness: None,
            transmission: None,
            transmission_map: None,
            ior: Some(1.5),
            double_sided: true,
            alpha_test: None,
            transparent: false,
            shader: None,
            unlit: false,
            vertex_colors: false,
        };
        // 相机在平面正面偏 +X 70°：dot(Ng, wi) = cos70° > 0，dot(N, wi) = cos10° > 0
        let cam_pos = Vec3::new(2.0 * deg(70.0).sin(), 0.0, 2.0 * deg(70.0).cos());
        let render_case = |mat_class: u32, light_pos: Vec3| -> f32 {
            let mut w = world::World::default();
            w.set_geometry(1, tilted_quad.clone()).unwrap();
            w.set_material(1, make_mat("pane"));
            w.set_object(1, "pane".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "pt".into(), None, world::Kind::Light(desc::Light::Point { color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 200.0, radius: 0.0, range: 0.0, volumetric_scattering: 1.0, specular_scale: 1.0 }), true, false).unwrap();
            w.set_transform(2, light_pos, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(cam_pos, Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 15.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 0.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "n2a-b1-ng".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 1, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 16,
                height: 16,
                time: 0.0,
                camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            let slot = sc.retained.materials[&1] as usize;
            let gm = &mut sc.materials[slot];
            gm.layer[0] = 0.0;
            gm.layer[1] = 1.5;
            gm.cycles_transmission = 0.0;
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (mat_class << scene::MATERIAL_FLAG_CLASS_SHIFT);
            if mat_class == scene::MATERIAL_CLASS_GLASS {
                gm.flags |= scene::MATERIAL_FLAG_MULTISCATTER;
            }
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 8, false, &mut vec![]).unwrap();
            let mut sum = 0.0f64;
            for y in 4..12 {
                for x in 4..12 {
                    sum += f.color[y * 16 + x][0] as f64;
                }
            }
            (sum / 64.0) as f32
        };
        // 点光在平面正面偏 -X 80°：dot(Ng, wo) = cos80° > 0（几何同侧），但 dot(N, wo) = cos140° < 0（着色法线背面）
        let front_wrong_side = Vec3::new(-2.0 * deg(80.0).sin(), 0.0, 2.0 * deg(80.0).cos());
        let refr_same_side = render_case(scene::MATERIAL_CLASS_REFRACTION, front_wrong_side);
        assert!(refr_same_side < 1e-5, "粗糙纯折射不应计入几何同侧点光的虚假透射照明：got={refr_same_side}");
        let glass_same_side = render_case(scene::MATERIAL_CLASS_GLASS, front_wrong_side);
        assert!(glass_same_side < 1e-5, "粗糙玻璃不应计入几何同侧（dot(N,wo)<0）点光的虚假透射照明：got={glass_same_side}");
        // 点光在平面背面偏 +X 80°：dot(Ng, wo) = -cos80° < 0（几何背面），但 dot(N, wo) = cos20° > 0（着色法线正面）
        let back_wrong_refl = Vec3::new(2.0 * deg(80.0).sin(), 0.0, -2.0 * deg(80.0).cos());
        let glass_back_refl = render_case(scene::MATERIAL_CLASS_GLASS, back_wrong_refl);
        assert!(glass_back_refl < 1e-5, "粗糙玻璃不应计入几何背面点光的虚假反射照明：got={glass_back_refl}");
        // 正对照：点光在平面背面偏 -X 20°（dot(Ng, wo) < 0 且 dot(N, wo) < 0，且在折射合法锥内）须为正
        let back_valid_trans = Vec3::new(-2.0 * deg(20.0).sin(), 0.0, -2.0 * deg(20.0).cos());
        let refr_valid = render_case(scene::MATERIAL_CLASS_REFRACTION, back_valid_trans);
        assert!(refr_valid > 0.05, "合法背面折射正对照应有显著亮度：got={refr_valid}");
    }

    /// B3 边界回归：非奇异漫反射表面配合发光体光树（>=256 发光三角），光线穿过光滑薄壁（ior=1 全透明）
    /// 打到发光体时，无论是 last_direct 总弹射上限、常规弹射还是分类弹射上限（PATH_RAY_TERMINATE_AFTER_TRANSPARENT），
    /// 均须保留上一真实散射点的 state.legacy.mis_n，与无薄壁基线无偏一致。
    #[test]
    fn n2a_thin_wall_preserves_light_tree_mis_normal_across_bounce_limits() {
        let horiz_quad = |size: f32| {
            let h = size * 0.5;
            world::Geometry {
                positions: vec![-h, 0.0, h, h, 0.0, h, h, 0.0, -h, -h, 0.0, -h].into(),
                normals: vec![0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0],
                uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
                indices: vec![0, 1, 2, 0, 2, 3].into(),
                groups: vec![],
                colors: vec![],
            }
        };
        // 构造双层发光网格（上层 y=+2.5 共 162 三角，下层 y=-2.5 共 162 三角，合计 324 >= MIN_STATIC=256 必启光树）
        let emitter_grid = |nx: usize, nz: usize, size: f32, y_upper: f32, y_lower: f32| {
            let mut positions = Vec::new();
            let mut normals = Vec::new();
            let mut uvs = Vec::new();
            let mut indices = Vec::new();
            for &(y, ny) in &[(y_upper, -1.0f32), (y_lower, 1.0f32)] {
                let base = (positions.len() / 3) as u32;
                for iz in 0..=nz {
                    for ix in 0..=nx {
                        let fx = ix as f32 / nx as f32;
                        let fz = iz as f32 / nz as f32;
                        positions.extend_from_slice(&[(fx - 0.5) * size, y, (fz - 0.5) * size]);
                        normals.extend_from_slice(&[0.0, ny, 0.0]);
                        uvs.extend_from_slice(&[fx, fz]);
                    }
                }
                let stride = (nx + 1) as u32;
                for iz in 0..nz as u32 {
                    for ix in 0..nx as u32 {
                        let a = base + iz * stride + ix;
                        let b = a + 1;
                        let c = a + stride + 1;
                        let d = a + stride;
                        indices.extend_from_slice(&[a, b, c, a, c, d]);
                    }
                }
            }
            world::Geometry { positions: positions.into(), normals, uvs, indices: indices.into(), groups: vec![], colors: vec![] }
        };
        let make_mat = |name: &str, color: [f32; 3], roughness: f32, emissive: [f32; 3], emissive_intensity: f32| desc::Material {
            name: name.into(),
            color,
            opacity: 1.0,
            metalness: 0.0,
            roughness,
            emissive,
            emissive_intensity,
            map: None,
            normal_map: None,
            normal_scale: None,
            roughness_map: None,
            metalness_map: None,
            ao_map: None,
            emissive_map: None,
            specular_intensity: None,
            clearcoat: None,
            clearcoat_roughness: None,
            transmission: None,
            transmission_map: None,
            ior: None,
            double_sided: true,
            alpha_test: None,
            transparent: false,
            shader: None,
            unlit: false,
            vertex_colors: false,
        };
        let render_floor = |switches: crate::gpu::KernelSwitches, max_bounces: u32, max_diffuse: u32, with_thin: bool| -> Option<f32> {
            let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions { kernel: switches, ..Default::default() }) {
                Ok(g) => g,
                Err(e) => {
                    eprintln!("skipped: {e}");
                    return None;
                }
            };
            let mut w = world::World::default();
            w.set_geometry(1, horiz_quad(6.0)).unwrap();
            w.set_geometry(2, horiz_quad(10.0)).unwrap();
            w.set_geometry(3, emitter_grid(9, 9, 5.0, 2.5, -2.5)).unwrap();
            w.set_material(1, make_mat("floor", [0.8, 0.8, 0.8], 1.0, [0.0; 3], 0.0));
            // 100% 透明薄壁（ior=1.0, roughness=0.0, color=[1,1,1]），若 MIS 法线未受损，与无薄壁渲染期望完全一致
            w.set_material(2, make_mat("clear_thin", [1.0, 1.0, 1.0], 0.0, [0.0; 3], 0.0));
            w.set_material(3, make_mat("emit", [0.0, 0.0, 0.0], 1.0, [4.0, 4.0, 4.0], 1.0));
            w.set_object(1, "floor".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            if with_thin {
                w.set_object(2, "clear_thin".into(), None, world::Kind::Mesh { geometry: 2, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
                w.set_transform(2, Vec3::new(0.0, 1.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }
            w.set_object(3, "emit".into(), None, world::Kind::Mesh { geometry: 3, material: 3, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(3, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.6, 1.8), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(4, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(4, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 0.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "n2a-b3-ltree".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": max_bounces, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 16,
                height: 16,
                time: 0.0,
                camera: Some(4),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            if with_thin {
                let slot = sc.retained.materials[&2] as usize;
                let gm = &mut sc.materials[slot];
                gm.layer[0] = 0.0;
                gm.layer[1] = 1.0;
                gm.cycles_transmission = 1.0;
                gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION | scene::MATERIAL_FLAG_THIN_WALLED | scene::MATERIAL_FLAG_MULTISCATTER;
            }
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            assert!(prep.light_tree.is_some(), "324 个发光三角须启用发光体光树");
            prep.params.integrator.max_diffuse_bounce = max_diffuse;
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 64, false, &mut vec![]).unwrap();
            let mut sum = 0.0f64;
            for y in 6..12 {
                for x in 4..12 {
                    sum += f.color[y * 16 + x][0] as f64;
                }
            }
            Some((sum / 48.0) as f32)
        };
        let Some(ref_val) = render_floor(crate::gpu::KernelSwitches::default(), 1, u32::MAX, false) else { return; };
        assert!(ref_val > 0.5, "无薄壁基线地面亮度应显著大于 0：{ref_val}");
        for (label, sw, mb, md) in [
            ("last_direct 总弹射上限(maxBounces=1)", crate::gpu::KernelSwitches { last_direct: true, ..Default::default() }, 1, u32::MAX),
            ("default 常规弹射(maxBounces=2)", crate::gpu::KernelSwitches::default(), 2, u32::MAX),
            ("default 分类弹射上限(maxDiffuse=1)", crate::gpu::KernelSwitches::default(), 4, 1),
            ("last_direct 分类弹射上限(maxDiffuse=1)", crate::gpu::KernelSwitches { last_direct: true, ..Default::default() }, 4, 1),
        ] {
            let with_val = render_floor(sw, mb, md, true).unwrap();
            let rel = (with_val - ref_val).abs() / ref_val;
            assert!(rel < 0.06, "{label} 穿过全透明薄壁后发光体光树 MIS 偏离基线：with={with_val} ref={ref_val} rel={rel:.4}");
        }
    }

    /// B4 边界回归：旧材质接收面（CLOSURE_LEGACY，如开启 clearcoat 的地板）在混合场景中同样必须走
    /// shadow_tr_cycles 对应模式（0 点光 / 1 天空 / 2 发光面），保留 RGB 透射权重、天空旧玻璃奇偶阻挡、
    /// 发光面 TRI_NO_SHADOW 截断及 castShadow=false 跳过。
    #[test]
    fn n2a_legacy_receiver_honors_thin_wall_and_mixed_shadow_modes() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let horiz_quad = |size: f32| {
            let h = size * 0.5;
            world::Geometry {
                positions: vec![-h, 0.0, h, h, 0.0, h, h, 0.0, -h, -h, 0.0, -h].into(),
                normals: vec![0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0],
                uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
                indices: vec![0, 1, 2, 0, 2, 3].into(),
                groups: vec![],
                colors: vec![],
            }
        };
        let make_mat = |name: &str, color: [f32; 3], roughness: f32, clearcoat: Option<f32>, transmission: Option<f32>, ior: Option<f32>, emissive: [f32; 3]| desc::Material {
            name: name.into(),
            color,
            opacity: 1.0,
            metalness: 0.0,
            roughness,
            emissive,
            emissive_intensity: if emissive[0] > 0.0 || emissive[1] > 0.0 || emissive[2] > 0.0 { 1.0 } else { 0.0 },
            map: None,
            normal_map: None,
            normal_scale: None,
            roughness_map: None,
            metalness_map: None,
            ao_map: None,
            emissive_map: None,
            specular_intensity: None,
            clearcoat,
            clearcoat_roughness: clearcoat.map(|_| 0.5),
            transmission,
            transmission_map: None,
            ior,
            double_sided: true,
            alpha_test: None,
            transparent: false,
            shader: None,
            unlit: false,
            vertex_colors: false,
        };
        #[derive(Clone, Copy)]
        enum LightMode {
            Point,
            Sky,
            Emitter,
        }
        let render_legacy_floor = |mode: LightMode, put_legacy_glass: bool, thin_pos: Option<Vec3>, put_no_shadow_blocker: bool, instanced_blocker: bool| -> [f32; 3] {
            let mut w = world::World::default();
            w.set_geometry(1, horiz_quad(8.0)).unwrap();
            w.set_geometry(2, horiz_quad(if matches!(mode, LightMode::Sky) { 400.0 } else { 8.0 })).unwrap();
            w.set_geometry(3, horiz_quad(if matches!(mode, LightMode::Sky) { 400.0 } else { 8.0 })).unwrap();
            w.set_geometry(4, horiz_quad(8.0)).unwrap();
            w.set_geometry(5, horiz_quad(0.3)).unwrap();
            // 接收地板开 clearcoat=0.5 强制进入 CLOSURE_LEGACY
            w.set_material(1, make_mat("legacy_floor", [0.8, 0.8, 0.8], 1.0, Some(0.5), None, None, [0.0; 3]));
            // ThreeRT 旧玻璃（绿色 [0.1, 0.9, 0.2] + TRI_NO_SHADOW）
            w.set_material(2, make_mat("legacy_glass", [0.1, 0.9, 0.2], 0.02, None, Some(1.0), Some(1.5), [0.0; 3]));
            // N2a 光滑薄壁（黄绿色 [0.9, 0.9, 0.15]）
            w.set_material(3, make_mat("n2a_thin", [0.9, 0.9, 0.15], 0.0, None, None, None, [0.0; 3]));
            // 不透明遮挡物（castShadow=false 用）
            w.set_material(4, make_mat("opaque_noshadow", [0.0, 0.0, 0.0], 1.0, None, None, None, [0.0; 3]));
            // 小面积高亮发光面板（实测 NEE 阴影射线，立体角极小避免前向 BSDF 掩盖 NEE 缺陷）
            w.set_material(5, make_mat("emit", [0.0, 0.0, 0.0], 1.0, None, None, None, [1200.0, 1200.0, 1200.0]));
            w.set_object(1, "legacy_floor".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            if put_legacy_glass {
                w.set_object(2, "legacy_glass".into(), None, world::Kind::Mesh { geometry: 2, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
                w.set_transform(2, Vec3::new(0.0, 1.5, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }
            if let Some(pos) = thin_pos {
                w.set_object(3, "n2a_thin".into(), None, world::Kind::Mesh { geometry: 3, material: 3, own_blas: false, materials: vec![] }, true, false).unwrap();
                w.set_transform(3, pos, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }
            if put_no_shadow_blocker {
                w.set_object(6, "noshadow_blk".into(), None, world::Kind::Mesh { geometry: 4, material: 4, own_blas: instanced_blocker, materials: vec![] }, false, false).unwrap();
                w.set_transform(6, Vec3::new(0.0, 2.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }
            match mode {
                LightMode::Point => {
                    w.set_object(4, "pt".into(), None, world::Kind::Light(desc::Light::Point { color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 40.0, radius: 0.0, range: 0.0, volumetric_scattering: 1.0, specular_scale: 1.0 }), true, false).unwrap();
                    w.set_transform(4, Vec3::new(0.0, 3.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
                }
                LightMode::Emitter => {
                    w.set_object(4, "emit".into(), None, world::Kind::Mesh { geometry: 5, material: 5, own_blas: false, materials: vec![] }, true, false).unwrap();
                    w.set_transform(4, Vec3::new(0.0, 3.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
                }
                LightMode::Sky => {}
            }
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.6, 2.4), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(5, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(5, t, r, s).unwrap();
            let sky_col = if matches!(mode, LightMode::Sky) { [2.0, 2.0, 2.0] } else { [0.0, 0.0, 0.0] };
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: sky_col, intensity: 1.0, sky_light_intensity: 1.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "n2a-b4-legacy".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 1, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 32,
                height: 32,
                time: 0.0,
                camera: Some(5),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            if thin_pos.is_some() {
                let slot = sc.retained.materials[&3] as usize;
                let gm = &mut sc.materials[slot];
                gm.layer[0] = 0.0;
                gm.layer[1] = 1.5;
                gm.cycles_transmission = 1.0;
                gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION | scene::MATERIAL_FLAG_THIN_WALLED | scene::MATERIAL_FLAG_MULTISCATTER;
            }
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            assert_eq!(prep.params.n2.has_thin_shadow, u32::from(thin_pos.is_some()));
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            let mut sum = [0.0f64; 3];
            let mut n = 0usize;
            for y in 16..24 {
                for x in 12..20 {
                    let p = f.color[y * 32 + x];
                    for c in 0..3 { sum[c] += p[c] as f64; }
                    n += 1;
                }
            }
            [0, 1, 2].map(|c| (sum[c] / n as f64) as f32)
        };
        let blocking_thin = Some(Vec3::new(0.0, 0.9, 0.0));
        let unrelated_thin = Some(Vec3::new(50.0, 50.0, 0.0));
        // 1. 点光经有色旧玻璃 [0.1,0.9,0.2] + N2a 薄壁 [0.9,0.9,0.15] 照到 CLOSURE_LEGACY 地板：保留双层 RGB 衰减（不得黑影）
        let pt_both = render_legacy_floor(LightMode::Point, true, blocking_thin, false, false);
        assert!(pt_both[1] > 0.05 && pt_both[1] > pt_both[0] * 5.0 && pt_both[1] > pt_both[2] * 15.0, "CLOSURE_LEGACY 点光双层透射阴影失真或黑影：{pt_both:?}");
        // 2. 天空光：单独 N2a 薄壁透射保留黄绿染色；奇数层旧玻璃 + 无关薄壁仍保持奇偶阻挡
        let sky_thin = render_legacy_floor(LightMode::Sky, false, blocking_thin, false, false);
        assert!(sky_thin[0] > 0.15 && sky_thin[1] > 0.15 && sky_thin[1] > sky_thin[2] * 3.0, "CLOSURE_LEGACY 天空光经 N2a 薄壁应保留 RGB 染色透射：{sky_thin:?}");
        let sky_odd = render_legacy_floor(LightMode::Sky, true, unrelated_thin, false, false);
        assert!(sky_odd[1] < 0.02, "CLOSURE_LEGACY 天空光经奇数层旧玻璃应保持阻挡：{sky_odd:?}");
        // 3. 发光面（mode=2）：经 N2a 薄壁应有黄绿直接光；经旧玻璃（TRI_NO_SHADOW）+ 无关薄壁仍被截断归零
        let em_thin = render_legacy_floor(LightMode::Emitter, false, blocking_thin, false, false);
        assert!(em_thin[0] > 0.2 && em_thin[1] > 0.2 && em_thin[1] > em_thin[2] * 3.0, "CLOSURE_LEGACY 发光面经 N2a 薄壁应保留 RGB 透射：{em_thin:?}");
        let em_legacy_glass = render_legacy_floor(LightMode::Emitter, true, unrelated_thin, false, false);
        assert!(em_legacy_glass[1] < 0.01, "CLOSURE_LEGACY 发光面经旧玻璃（TRI_NO_SHADOW）应保持阻挡：{em_legacy_glass:?}");
        // 4. castShadow=false 遮挡物（直接三角与独立 BLAS 实例）不得阻挡 CLOSURE_LEGACY 地板的点光
        let pt_thin_only = render_legacy_floor(LightMode::Point, false, blocking_thin, false, false);
        let pt_ns_tri = render_legacy_floor(LightMode::Point, false, blocking_thin, true, false);
        let pt_ns_inst = render_legacy_floor(LightMode::Point, false, blocking_thin, true, true);
        assert!(pt_thin_only[1] > 0.2, "基准薄壁点光应有亮度：{pt_thin_only:?}");
        for (tag, got) in [("三角 castShadow=false", pt_ns_tri), ("实例 castShadow=false", pt_ns_inst)] {
            for c in 0..3 {
                assert!((got[c] - pt_thin_only[c]).abs() < 1e-3, "{tag} 误挡 CLOSURE_LEGACY 地板点光：got={got:?} want={pt_thin_only:?}");
            }
        }
    }

    #[test]
    fn n2b_subsurface_and_translucent_manifest_and_rejections() {
        // 1. Principled 次表面（random_walk / burley / random_walk_skin + thinWall）：写入 Slots 21-22 与标志位，layer[0] 恒 0
        for (method, want_bits, thin) in [
            ("random_walk", scene::MATERIAL_SSS_RANDOM_WALK, false),
            ("burley", scene::MATERIAL_SSS_BURLEY, false),
            ("random_walk_skin", scene::MATERIAL_SSS_RANDOM_WALK_SKIN, false),
            ("random_walk", scene::MATERIAL_SSS_RANDOM_WALK, true),
        ] {
            let mut v = manifest();
            v["materials"][0]["params"]["subsurfaceWeight"] = json!(0.85);
            v["materials"][0]["params"]["subsurfaceRadius"] = json!([1.0, 0.25, 0.1]);
            v["materials"][0]["params"]["subsurfaceScale"] = json!(0.05);
            v["materials"][0]["params"]["subsurfaceIor"] = json!(1.38);
            v["materials"][0]["params"]["subsurfaceAnisotropy"] = json!(0.35);
            v["materials"][0]["params"]["subsurfaceMethod"] = json!(method);
            if thin {
                v["materials"][0]["params"]["thinWall"] = json!(true);
            }
            let parsed = parse_manifest(&v).unwrap();
            let mut p = pack(0, false);
            p.materials[0] = parsed.materials[0].clone();
            let built = build(&p, 0, (32, 32), None, &presets(), None).unwrap();
            let gm = built.scene.materials[built.scene.retained.materials[&1] as usize];
            assert_eq!(gm.layer[0], 0.0, "SSS 绝不污染 layer[0]");
            assert!((gm.subsurface_weight - 0.85).abs() < 1e-6);
            assert!((gm.subsurface_radius[0] - 0.05).abs() < 1e-6);
            assert!((gm.subsurface_radius[1] - 0.0125).abs() < 1e-6);
            assert!((gm.subsurface_radius[2] - 0.005).abs() < 1e-6);
            assert!((gm.subsurface_ior - 1.38).abs() < 1e-6);
            assert!((gm.subsurface_anisotropy - 0.35).abs() < 1e-6);
            assert_ne!(gm.flags & scene::MATERIAL_FLAG_SUBSURFACE, 0);
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_SSS_METHOD_MASK) >> scene::MATERIAL_FLAG_SSS_METHOD_SHIFT, want_bits);
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_THIN_WALLED) != 0, thin);
            let feats = crate::gpu::features_of(&built.scene.materials, 0, false, false, [0; crate::GROUPS], 0);
            assert_ne!(feats & crate::gpu::F_SUBSURFACE, 0);
            assert_eq!(feats & crate::gpu::F_GLASS, 0);
        }

        // 2. 独立 subsurface_scattering 与 translucent 闭包
        for (closure, params, want_thin, want_method) in [
            ("subsurface_scattering", json!({ "color": [0.9, 0.4, 0.2], "subsurfaceRadius": [1.0, 0.2, 0.1], "subsurfaceScale": 0.04, "subsurfaceIor": 1.4, "subsurfaceAnisotropy": 0.2, "roughness": 0.6, "subsurfaceMethod": "random_walk_skin" }), false, scene::MATERIAL_SSS_RANDOM_WALK_SKIN),
            ("translucent", json!({ "color": [0.3, 0.85, 0.2] }), true, 0),
        ] {
            let mut v = manifest();
            v["materials"][0] = json!({ "name": "s", "closure": closure, "params": params });
            let parsed = parse_manifest(&v).unwrap();
            let mut p = pack(0, false);
            p.materials[0] = parsed.materials[0].clone();
            let built = build(&p, 0, (32, 32), None, &presets(), None).unwrap();
            let gm = built.scene.materials[built.scene.retained.materials[&1] as usize];
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_CLASS_MASK) >> scene::MATERIAL_FLAG_CLASS_SHIFT, scene::MATERIAL_CLASS_SUBSURFACE);
            assert_eq!((gm.flags & scene::MATERIAL_FLAG_THIN_WALLED) != 0, want_thin);
            if !want_thin {
                assert_eq!((gm.flags & scene::MATERIAL_FLAG_SSS_METHOD_MASK) >> scene::MATERIAL_FLAG_SSS_METHOD_SHIFT, want_method);
            }
            let feats = crate::gpu::features_of(&built.scene.materials, 0, false, false, [0; crate::GROUPS], 0);
            assert_ne!(feats & crate::gpu::F_SUBSURFACE, 0);
        }

        // 3. 节点图驱动 subsurfaceScale + 静态 radius 乘积，以及非 N2 材质 Slots 21-22 全零
        let plain = build(&pack(0, false), 0, (32, 32), None, &presets(), None).unwrap();
        let plain_m = plain.scene.materials[plain.scene.retained.materials[&1] as usize];
        assert_eq!(plain_m.subsurface_weight, 0.0);
        assert_eq!(plain_m.subsurface_radius, [0.0; 3]);
        assert_eq!(plain_m.flags & scene::MATERIAL_FLAG_SUBSURFACE, 0);
        assert_eq!(crate::gpu::features_of(&plain.scene.materials, 0, false, false, [0; crate::GROUPS], 0) & crate::gpu::F_SUBSURFACE, 0);

        // 4. 显式拒收：不支持模式（random_walk_legacy / random_walk_fixed_radius / cubic / gaussian）与非法参数/跨闭包参数
        for (edit, want_code) in [
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceMethod"] = json!("random_walk_legacy"); }) as Box<dyn Fn(&mut Value)>, UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceMethod"] = json!("random_walk_fixed_radius"); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceMethod"] = json!("cubic"); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceMethod"] = json!("gaussian"); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceWeight"] = json!(1.2); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceRadius"] = json!([1.0, -0.1, 0.1]); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceIor"] = json!(0.0); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0]["params"]["subsurfaceAnisotropy"] = json!(1.1); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "t", "closure": "translucent", "params": { "color": [1, 1, 1], "subsurfaceMethod": "burley" } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "t", "closure": "translucent", "params": { "color": [1, 1, 1], "thinWall": true } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "s", "closure": "subsurface_scattering", "params": { "color": [1, 1, 1], "subsurfaceWeight": 0.5 } }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "s", "closure": "subsurface_scattering", "params": { "color": [1, 1, 1], "metallic": 0.5 } }); }), UNSUPPORTED),
        ] {
            let mut v = manifest();
            edit(&mut v);
            let e = parse_manifest(&v).unwrap_err();
            assert_eq!(e.code, want_code, "{}", e.message);
        }
    }

    /// 端到端真 GPU 渲染：薄板背光次表面透光（Random Walk / Skin / Burley / 独立 SSS）红通道强于蓝通道且显著高于全黑漫反射；
    /// 薄壁次表面（Principled thinWall=true）与独立 Translucent 叶片背光均透出绿光，且 HWRT 与 SWRT 结果一致。
    #[test]
    fn n2b_subsurface_and_translucent_render_end_to_end() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => {
                eprintln!("skipped: {e}");
                return;
            }
        };

        // 闭合薄板：宽 2m × 高 2m × 厚 0.08m（z ∈ [-0.04, +0.04]），法线全部朝外
        let box_geom = |hx: f32, hy: f32, hz: f32| {
            let faces: [([f32; 3], [[f32; 3]; 4]); 6] = [
                ([0.0, 0.0, 1.0], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]),
                ([0.0, 0.0, -1.0], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]),
                ([1.0, 0.0, 0.0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]),
                ([-1.0, 0.0, 0.0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]),
                ([0.0, 1.0, 0.0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]),
                ([0.0, -1.0, 0.0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]),
            ];
            let (mut pos, mut nor, mut uv, mut idx) = (vec![], vec![], vec![], vec![]);
            for (n, verts) in faces {
                let base = (pos.len() / 3) as u32;
                for v in verts {
                    pos.extend_from_slice(&v);
                    nor.extend_from_slice(&n);
                }
                uv.extend_from_slice(&[0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0]);
                idx.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
            }
            world::Geometry { positions: pos.into(), normals: nor, uvs: uv, indices: idx.into(), groups: vec![], colors: vec![] }
        };
        let quad_geom = |h: f32| world::Geometry {
            positions: vec![-h, -h, 0.0, h, -h, 0.0, h, h, 0.0, -h, h, 0.0].into(),
            normals: vec![0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
            uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
            indices: vec![0, 1, 2, 0, 2, 3].into(),
            groups: vec![],
            colors: vec![],
        };

        let render_case = |g: &crate::gpu::Gpu, geom: world::Geometry, mat_color: [f32; 3], setup_mat: &dyn Fn(&mut scene::GpuMaterial)| -> [f32; 3] {
            let mut w = world::World::default();
            w.set_geometry(1, geom).unwrap();
            w.set_material(1, desc::Material {
                name: "sss_obj".into(),
                color: mat_color,
                opacity: 1.0,
                metalness: 0.0,
                roughness: 0.5,
                emissive: [0.0; 3],
                emissive_intensity: 0.0,
                map: None,
                normal_map: None,
                normal_scale: None,
                roughness_map: None,
                metalness_map: None,
                ao_map: None,
                emissive_map: None,
                specular_intensity: None,
                clearcoat: None,
                clearcoat_roughness: None,
                transmission: None,
                transmission_map: None,
                ior: Some(1.4),
                double_sided: true,
                alpha_test: None,
                transparent: false,
                shader: None,
                unlit: false,
                vertex_colors: false,
            });
            w.set_object(1, "slab".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            // 仅在物体正后方 z = -1.2 放一盏强点光；相机在 z = +2.5 看向正面（无正面光源、黑背景）
            w.set_object(2, "back_pt".into(), None, world::Kind::Light(desc::Light::Point { color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 400.0, radius: 0.05, range: 0.0, volumetric_scattering: 1.0, specular_scale: 1.0 }), true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.0, -1.2), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 2.5), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 25.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 0.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "n2b-backlit".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 4, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 24,
                height: 24,
                time: 0.0,
                camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            let slot = sc.retained.materials[&1] as usize;
            setup_mat(&mut sc.materials[slot]);
            let prep = crate::prepare(g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 32, false, &mut vec![]).unwrap();
            let mut sum = [0.0f64; 3];
            let mut n = 0usize;
            for y in 8..16 {
                for x in 8..16 {
                    let p = f.color[y * 24 + x];
                    for c in 0..3 {
                        assert!(p[c].is_finite(), "输出非有限：{p:?}");
                        sum[c] += p[c] as f64;
                    }
                    n += 1;
                }
            }
            [0, 1, 2].map(|c| (sum[c] / n as f64) as f32)
        };

        // 1. 不透明对照：背光完全被薄板挡住（正面亮度和应为 0）
        let opaque = render_case(&g, box_geom(1.0, 1.0, 0.04), [0.85, 0.85, 0.85], &|_| {});
        assert!(opaque[0] < 1e-5 && opaque[1] < 1e-5 && opaque[2] < 1e-5, "不透明薄板不应漏背光：{opaque:?}");

        // 2. Random Walk / Random Walk Skin / Burley / 独立 SSS：红半径 0.25m > 绿 0.06m > 蓝 0.02m -> 正面背光透红光
        for (tag, method, standalone) in [
            ("Principled RW", scene::MATERIAL_SSS_RANDOM_WALK, false),
            ("Principled Skin", scene::MATERIAL_SSS_RANDOM_WALK_SKIN, false),
            ("Principled Burley", scene::MATERIAL_SSS_BURLEY, false),
            ("Standalone SSS", scene::MATERIAL_SSS_RANDOM_WALK, true),
        ] {
            let setup = |gm: &mut scene::GpuMaterial| {
                gm.subsurface_weight = 1.0;
                gm.subsurface_radius = [0.40, 0.16, 0.08];
                gm.subsurface_ior = 1.4;
                gm.subsurface_anisotropy = 0.25;
                gm.flags |= scene::MATERIAL_FLAG_SUBSURFACE | scene::MATERIAL_FLAG_MULTISCATTER | (method << scene::MATERIAL_FLAG_SSS_METHOD_SHIFT);
                if standalone {
                    gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_SUBSURFACE << scene::MATERIAL_FLAG_CLASS_SHIFT);
                }
            };
            let got = render_case(&g, box_geom(1.0, 1.0, 0.04), [0.9, 0.85, 0.8], &setup);
            eprintln!("{tag} backlit slab RGB = {got:?}");
            assert!(got[0] > 0.2, "{tag} 背光透射过暗：{got:?}");
            assert!(got[0] > got[1] && got[1] > got[2] && got[0] > got[2] * 1.2, "{tag} 红>绿>蓝半径透射色散不对：{got:?}");
        }

        // 3. 薄壁次表面（Principled thinWall=true）与独立 Translucent 叶片：背光透出绿色
        for (tag, standalone) in [("Principled ThinWall SSS", false), ("Standalone Translucent", true)] {
            let setup = |gm: &mut scene::GpuMaterial| {
                gm.subsurface_weight = 1.0;
                gm.subsurface_anisotropy = 0.5;
                gm.flags |= scene::MATERIAL_FLAG_SUBSURFACE | scene::MATERIAL_FLAG_THIN_WALLED | scene::MATERIAL_FLAG_MULTISCATTER;
                if standalone {
                    gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_SUBSURFACE << scene::MATERIAL_FLAG_CLASS_SHIFT);
                }
            };
            let got = render_case(&g, quad_geom(1.0), [0.2, 0.85, 0.15], &setup);
            eprintln!("{tag} backlit leaf RGB = {got:?}");
            assert!(got[1] > 1.0 && got[1] > got[0] * 3.0 && got[1] > got[2] * 4.0, "{tag} 叶片背光绿通道不对：{got:?}");
        }
    }

    /// 均质体积契约解析、特性位隔离、体积表打包与非法输入显式拒收。
    #[test]
    fn homogeneous_volume_manifest_and_rejections() {
        // 1. 普通场景：不触发 F_VOL_HOMO，无体积表，Params.n2.world_volume == VOLUME_NONE
        let plain_pack = pack(0, false);
        let plain = build(&plain_pack, 0, (64, 32), None, &presets(), None).unwrap();
        assert!(plain.scene.cycles_volumes.is_empty());
        assert_eq!(plain.scene.world_volume, scene::VOLUME_NONE);
        assert_eq!(crate::gpu::features_of(&plain.scene.materials, 0, false, false, [0; crate::GROUPS], 0) & crate::gpu::F_VOL_HOMO, 0);

        // 2. 四种均质体积（吸收 + 散射 + 原理化 + 世界体积）正确打包并点亮 F_VOL_HOMO
        let mut v = manifest();
        v["materials"] = json!([
            {
                "name": "glass_abs", "closure": "glass",
                "params": { "color": [1, 1, 1], "roughness": 0.05, "ior": 1.5 },
                "volume": { "kind": "absorption", "homogeneous": true, "color": [0.2, 0.8, 0.6], "density": 2.0 }
            },
            {
                "name": "cloud_only", "closure": "volume_only", "params": {},
                "volume": { "kind": "scatter", "homogeneous": true, "color": [0.9, 0.8, 0.7], "density": 1.5, "anisotropy": 0.4 }
            },
            {
                "name": "princ_vol", "closure": "volume_only", "params": {},
                "volume": { "kind": "principled", "homogeneous": true, "color": [0.6, 0.7, 0.8], "density": 2.0, "anisotropy": -0.2, "absorptionColor": [0.25, 0.0, 1.0], "emissionStrength": 1.5, "emissionColor": [1.0, 0.5, 0.2] }
            }
        ]);
        v["world"]["volume"] = json!({ "kind": "scatter", "homogeneous": true, "color": [0.8, 0.85, 0.9], "density": 0.1, "anisotropy": 0.25 });
        let mut p = parse_manifest(&v).unwrap();
        let base = pack(0, false);
        p.geometry = base.geometry.clone();
        p.rows = base.rows.clone();
        p.frames_instances.data = base.frames_instances.data.clone();
        p.frames_camera.data = base.frames_camera.data.clone();
        p.frames_lights.data = base.frames_lights.data.clone();
        let mut b = build(&p, 0, (64, 32), None, &presets(), None).unwrap();
        assert_eq!(b.scene.cycles_volumes.len(), 4);
        assert_eq!(b.scene.world_volume, 3);
        let m0 = b.scene.materials[0];
        let m1 = b.scene.materials[1];
        let m2 = b.scene.materials[2];
        assert_eq!(m0.volume_index, 0);
        assert_ne!(m0.flags & scene::MATERIAL_FLAG_HAS_VOLUME, 0);
        assert_eq!(m0.flags & scene::MATERIAL_FLAG_VOLUME_ONLY, 0);
        assert_eq!(m1.volume_index, 1);
        assert_ne!(m1.flags & scene::MATERIAL_FLAG_VOLUME_ONLY, 0);
        assert_eq!((m1.flags & scene::MATERIAL_FLAG_CLASS_MASK) >> scene::MATERIAL_FLAG_CLASS_SHIFT, scene::MATERIAL_CLASS_VOLUME_ONLY);
        assert_eq!(m2.volume_index, 2);
        // 吸收系数：sigma_t = (1 - color) * density
        let v0 = b.scene.cycles_volumes[0];
        assert!((v0.sigma_t_g[0] - 1.6).abs() < 1e-5 && (v0.sigma_t_g[1] - 0.4).abs() < 1e-5 && v0.sigma_s_f[0] == 0.0);
        // 散射系数：sigma_t = sigma_s = color * density
        let v1 = b.scene.cycles_volumes[1];
        assert!((v1.sigma_t_g[0] - 1.35).abs() < 1e-5 && (v1.sigma_s_f[0] - 1.35).abs() < 1e-5 && (v1.sigma_t_g[3] - 0.4).abs() < 1e-5);
        // 原理化系数：sigma_s = color * d, sigma_a = (1 - color) * (1 - sqrt(abs_col)) * d, emission = strength * em_color
        let v2 = b.scene.cycles_volumes[2];
        assert!((v2.sigma_s_f[0] - 1.2).abs() < 1e-5);
        assert!((v2.sigma_t_g[0] - (1.2 + 0.4 * 0.5 * 2.0)).abs() < 1e-5);
        assert!((v2.sigma_t_g[1] - (1.4 + 0.3 * 1.0 * 2.0)).abs() < 1e-5);
        assert!((v2.sigma_t_g[2] - 1.6).abs() < 1e-5);
        assert!((v2.emission_p[0] - 1.5).abs() < 1e-5 && (v2.emission_p[1] - 0.75).abs() < 1e-5 && (v2.emission_p[2] - 0.3).abs() < 1e-5);
        let prep = crate::prepare_as(false, &mut b.scene, &mut vec![]).unwrap();
        assert_eq!(prep.params.n2.world_volume, 3);
        assert_eq!(prep.params.n2.has_object_volumes, 1);
        assert_ne!(crate::gpu::features_of(&b.scene.materials, 0, false, false, [0; crate::GROUPS], b.scene.world_volume) & crate::gpu::F_VOL_HOMO, 0);

        // 3. 显式拒收：非均质（homogeneous=false）、volume_only 缺 volume、不支持类型、非法数值
        for (edit, want_code) in [
            (Box::new(|v: &mut Value| { v["materials"][0]["volume"] = json!({ "kind": "scatter", "homogeneous": false, "color": [1, 1, 1], "density": 1.0 }); }) as Box<dyn Fn(&mut Value)>, UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0] = json!({ "name": "empty_vol", "closure": "volume_only", "params": {} }); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0]["volume"] = json!({ "kind": "vdb", "homogeneous": true, "color": [1, 1, 1], "density": 1.0 }); }), UNSUPPORTED),
            (Box::new(|v: &mut Value| { v["materials"][0]["volume"] = json!({ "kind": "scatter", "homogeneous": true, "color": [1, 1, 1], "density": -0.5 }); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["materials"][0]["volume"] = json!({ "kind": "scatter", "homogeneous": true, "color": [1, 1, 1], "density": 1.0, "anisotropy": 1.2 }); }), BAD_VALUE),
            (Box::new(|v: &mut Value| { v["world"]["volume"] = json!({ "kind": "absorption", "homogeneous": false, "color": [1, 1, 1], "density": 1.0 }); }), UNSUPPORTED),
        ] {
            let mut v = manifest();
            edit(&mut v);
            let e = parse_manifest(&v).unwrap_err();
            assert_eq!(e.code, want_code, "{}", e.message);
        }
    }

    /// 端到端真 GPU 渲染：均质吸收玻璃产生光谱衰减、纯体散射与纯体自发光在黑背景下非零成像、世界雾相机在介质内衰减生效、薄壁表面不向背景泄漏体积栈。
    #[test]
    fn homogeneous_volume_render_end_to_end() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => {
                eprintln!("skipped: {e}");
                return;
            }
        };
        let box_geom = |hx: f32, hy: f32, hz: f32| {
            let faces: [([f32; 3], [[f32; 3]; 4]); 6] = [
                ([0.0, 0.0, 1.0], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]),
                ([0.0, 0.0, -1.0], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]),
                ([1.0, 0.0, 0.0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]),
                ([-1.0, 0.0, 0.0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]),
                ([0.0, 1.0, 0.0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]),
                ([0.0, -1.0, 0.0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]),
            ];
            let (mut pos, mut nor, mut uv, mut idx) = (vec![], vec![], vec![], vec![]);
            for (n, verts) in faces {
                let base = (pos.len() / 3) as u32;
                for v in verts {
                    pos.extend_from_slice(&v);
                    nor.extend_from_slice(&n);
                }
                uv.extend_from_slice(&[0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0]);
                idx.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
            }
            world::Geometry { positions: pos.into(), normals: nor, uvs: uv, indices: idx.into(), groups: vec![], colors: vec![] }
        };
        let quad_geom = |h: f32| world::Geometry {
            positions: vec![-h, -h, 0.0, h, -h, 0.0, h, h, 0.0, -h, h, 0.0].into(),
            normals: vec![0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
            uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
            indices: vec![0, 1, 2, 0, 2, 3].into(),
            groups: vec![],
            colors: vec![],
        };
        let render_vol = |geom: world::Geometry, sky: [f32; 3], setup: &dyn Fn(&mut scene::Scene)| -> [f32; 3] {
            let mut w = world::World::default();
            w.set_geometry(1, geom).unwrap();
            w.set_material(1, desc::Material {
                name: "vol_obj".into(),
                color: [1.0, 1.0, 1.0],
                opacity: 1.0,
                metalness: 0.0,
                roughness: 0.05,
                emissive: [0.0; 3],
                emissive_intensity: 0.0,
                map: None, normal_map: None, normal_scale: None, roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None,
                specular_intensity: None, clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None,
                ior: Some(1.45), double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
            });
            w.set_object(1, "obj".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "pt".into(), None, world::Kind::Light(desc::Light::Point { color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 300.0, radius: 0.0, range: 0.0, volumetric_scattering: 1.0, specular_scale: 1.0 }), true, false).unwrap();
            w.set_transform(2, Vec3::new(0.8, 1.0, 1.6), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 2.5), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.1, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: sky, intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "vol-homo-e2e".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 6, "maxVolumeBounces": 2, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 24,
                height: 24,
                time: 0.0,
                camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            setup(&mut sc);
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 32, false, &mut vec![]).unwrap();
            let mut sum = [0.0f64; 3];
            let mut n = 0usize;
            for y in 8..16 {
                for x in 8..16 {
                    let p = f.color[y * 24 + x];
                    for c in 0..3 {
                        assert!(p[c].is_finite(), "输出非有限：{p:?}");
                        sum[c] += p[c] as f64;
                    }
                    n += 1;
                }
            }
            [0, 1, 2].map(|c| (sum[c] / n as f64) as f32)
        };

        // 1. 纯体散射立方体在黑背景下被点光照亮
        let scatter_rgb = render_vol(box_geom(0.55, 0.55, 0.45), [0.0; 3], &|sc| {
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [1.8, 1.2, 0.6, 0.3], sigma_s_f: [1.8, 1.2, 0.6, 0.0], emission_p: [0.0; 4] });
            let gm = &mut sc.materials[sc.retained.materials[&1] as usize];
            gm.volume_index = 0;
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_VOLUME_ONLY << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_VOLUME_ONLY
                | scene::MATERIAL_FLAG_HAS_VOLUME;
        });
        assert!(scatter_rgb[0] > 0.3 && scatter_rgb[0] > scatter_rgb[2] * 1.4, "纯体散射亮度或光谱异常：{scatter_rgb:?}");

        // 2. 纯体自发光立方体解析积分
        let emit_rgb = render_vol(box_geom(0.55, 0.55, 0.45), [0.0; 3], &|sc| {
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [0.5, 0.5, 0.5, 0.0], sigma_s_f: [0.0; 4], emission_p: [2.0, 0.8, 0.2, 0.0] });
            let gm = &mut sc.materials[sc.retained.materials[&1] as usize];
            gm.volume_index = 0;
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_VOLUME_ONLY << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_VOLUME_ONLY
                | scene::MATERIAL_FLAG_HAS_VOLUME;
        });
        assert!(emit_rgb[0] > 1.0 && emit_rgb[0] > emit_rgb[1] * 2.0 && emit_rgb[1] > emit_rgb[2] * 3.0, "纯体自发光积分异常：{emit_rgb:?}");

        // 3. 吸收玻璃 vs 透明玻璃：红通道强吸收、蓝通道弱吸收 -> 透射后 B >> R
        let abs_glass = render_vol(box_geom(0.55, 0.55, 0.5), [1.0, 1.0, 1.0], &|sc| {
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [4.0, 1.2, 0.1, 0.0], sigma_s_f: [0.0; 4], emission_p: [0.0; 4] });
            let gm = &mut sc.materials[sc.retained.materials[&1] as usize];
            gm.volume_index = 0;
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_GLASS << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_CYCLES_TRANSMISSION
                | scene::MATERIAL_FLAG_HAS_VOLUME
                | scene::MATERIAL_FLAG_MULTISCATTER;
        });
        assert!(abs_glass[2] > 0.7 && abs_glass[2] > abs_glass[0] * 3.0, "吸收玻璃 Beer-Lambert 光谱衰减不对：{abs_glass:?}");

        // 4. 薄壁表面带体积参数时（thinWall=true）严禁入栈污染背景天空
        let thin_noleak = render_vol(quad_geom(1.0), [1.0, 1.0, 1.0], &|sc| {
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [10.0, 10.0, 10.0, 0.0], sigma_s_f: [0.0; 4], emission_p: [0.0; 4] });
            let gm = &mut sc.materials[sc.retained.materials[&1] as usize];
            gm.cycles_transmission = 1.0;
            gm.volume_index = 0;
            gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION
                | scene::MATERIAL_FLAG_THIN_WALLED
                | scene::MATERIAL_FLAG_HAS_VOLUME
                | scene::MATERIAL_FLAG_MULTISCATTER;
        });
        assert!(thin_noleak[0] > 0.85 && thin_noleak[1] > 0.85 && thin_noleak[2] > 0.85, "薄壁表面不应将体积压入栈导致背景全黑：{thin_noleak:?}");

        // 5. 世界体积雾：相机直接处于世界介质内，白背景被无穷衰减、点光前向散射照亮画面
        let world_fog = render_vol(box_geom(0.01, 0.01, 0.01), [1.0, 1.0, 1.0], &|sc| {
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [0.5, 0.5, 0.5, 0.2], sigma_s_f: [0.45, 0.45, 0.45, 0.0], emission_p: [0.0; 4] });
            sc.world_volume = 0;
        });
        assert!(world_fog[0] > 0.1 && world_fog[0] < 50.0, "世界体积雾亮度异常：{world_fog:?}");
    }

    /// 均质体积专项回归：
    /// 1) 透明底 + 自发光吸收纯体积保留前景辐射并按透过率计算不透明度（RGB = A = emission = 1 - exp(-1) ≈ 0.6321，environment = 0）；
    /// 2) 辅助通道与颜色通道统一使用近裁面偏移，裁掉近裁面前几何并保持相机原点平面深度；
    /// 3) 矩形面光照明有限均质体散射生产路径（volume_direct_light + bm_rect_hits_range_vol）单散射 MIS 总能量与确定性三维积分闭合。
    #[test]
    fn homogeneous_volume_transparent_aux_and_rect_mis() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => {
                eprintln!("skipped: {e}");
                return;
            }
        };
        let box_geom = |hx: f32, hy: f32, hz: f32| {
            let faces: [([f32; 3], [[f32; 3]; 4]); 6] = [
                ([0.0, 0.0, 1.0], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]),
                ([0.0, 0.0, -1.0], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]),
                ([1.0, 0.0, 0.0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]),
                ([-1.0, 0.0, 0.0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]),
                ([0.0, 1.0, 0.0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]),
                ([0.0, -1.0, 0.0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]),
            ];
            let (mut pos, mut nor, mut uv, mut idx) = (vec![], vec![], vec![], vec![]);
            for (n, verts) in faces {
                let base = (pos.len() / 3) as u32;
                for v in verts {
                    pos.extend_from_slice(&v);
                    nor.extend_from_slice(&n);
                }
                uv.extend_from_slice(&[0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0]);
                idx.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
            }
            world::Geometry { positions: pos.into(), normals: nor, uvs: uv, indices: idx.into(), groups: vec![], colors: vec![] }
        };
        let quad_geom = |h: f32| world::Geometry {
            positions: vec![-h, -h, 0.0, h, -h, 0.0, h, h, 0.0, -h, h, 0.0].into(),
            normals: vec![0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
            uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
            indices: vec![0, 1, 2, 0, 2, 3].into(),
            groups: vec![],
            colors: vec![],
        };

        // 1. 透明底自发光吸收纯体积（sigma_t = 1, emission = 1, 厚度 = 1 -> RGB = A = emission = 1 - e^-1 ≈ 0.63212）
        {
            let mut w = world::World::default();
            w.set_geometry(1, box_geom(0.45, 0.45, 0.5)).unwrap();
            w.set_material(1, desc::Material {
                name: "vol_em_tr".into(),
                color: [1.0, 1.0, 1.0],
                opacity: 1.0,
                metalness: 0.0,
                roughness: 0.5,
                emissive: [0.0; 3],
                emissive_intensity: 0.0,
                map: None, normal_map: None, normal_scale: None, roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None,
                specular_intensity: None, clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None,
                ior: Some(1.45), double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
            });
            w.set_object(1, "box".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 2.5), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(2, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(2, t, r, s).unwrap();
            // 故意使用高亮度天空 [5, 5, 5]，确保透明底确实屏蔽了背景辐射而只保留前景体积自发光
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [5.0, 5.0, 5.0], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "vol-transparent-bg".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 4, "maxVolumeBounces": 2, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 24,
                height: 24,
                time: 0.0,
                camera: Some(2),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [1.0, 1.0, 1.0, 0.0], sigma_s_f: [0.0; 4], emission_p: [1.0, 1.0, 1.0, 0.0] });
            let gm = &mut sc.materials[sc.retained.materials[&1] as usize];
            gm.volume_index = 0;
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_VOLUME_ONLY << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_VOLUME_ONLY
                | scene::MATERIAL_FLAG_HAS_VOLUME;
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            prep.params.integrator.background_transparent = 1;
            prep.params.film = crate::gpu::KernelFilm::with_light_paths(0);
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, true, &mut vec![]).unwrap();
            let lp = f.light_paths.as_ref().expect("光路层应存在");
            let want = 1.0f32 - (-1.0f32).exp();
            let center = 12 * 24 + 12;
            let c_center = f.color[center];
            let a_center = f.alpha[center];
            let em_center = lp.layers[crate::gpu::FILM_LP_EMISSION as usize][center];
            let env_center = lp.layers[crate::gpu::FILM_LP_ENVIRONMENT as usize][center];
            for ch in 0..3 {
                assert!((c_center[ch] - want).abs() < 3e-3, "透明底自发光体积颜色[{ch}] 应≈{want}，实得 {c_center:?}");
                assert!((em_center[ch] - want).abs() < 3e-3, "透明底自发光体积 emission[{ch}] 应≈{want}，实得 {em_center:?}");
                assert!((c_center[ch] - em_center[ch]).abs() < 1e-5, "color 与 emission 应一致：color={c_center:?} em={em_center:?}");
                assert_eq!(env_center[ch], 0.0, "透明底 environment 应为 0：{env_center:?}");
            }
            assert!((a_center - want).abs() < 3e-3, "透明底自发光体积 alpha 应≈{want}，实得 {a_center}");
            // 角落空天空像素应为全零 RGBA 与零 emission
            assert_eq!(f.color[0], [0.0; 3], "空天空颜色应为 0：{:?}", f.color[0]);
            assert_eq!(f.alpha[0], 0.0, "空天空 alpha 应为 0：{}", f.alpha[0]);
            assert_eq!(lp.layers[crate::gpu::FILM_LP_EMISSION as usize][0], [0.0; 3]);
        }

        // 2. 辅助层与颜色层统一使用近裁面（near = 0.6）：裁掉 z=2.2（距相机 0.3）的红色挡片，命中 z=0.0（距相机 2.5）的绿色目标片
        {
            let mut w = world::World::default();
            w.set_geometry(1, quad_geom(2.0)).unwrap();
            let mat_em = |name: &str, em: [f32; 3]| desc::Material {
                name: name.into(),
                color: [0.0; 3],
                opacity: 1.0,
                metalness: 0.0,
                roughness: 0.8,
                emissive: em,
                emissive_intensity: 1.0,
                map: None, normal_map: None, normal_scale: None, roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None,
                specular_intensity: Some(0.0), clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None,
                ior: Some(1.5), double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
            };
            w.set_material(1, mat_em("near_blocker", [2.0, 0.0, 0.0]));
            w.set_material(2, mat_em("far_target", [0.0, 2.0, 0.0]));
            w.set_object(1, "blocker".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::new(0.0, 0.0, 2.2), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "target".into(), None, world::Kind::Mesh { geometry: 1, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 2.5), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 30.0, near: 0.6, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "vol-aux-near-clip".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 2, "maxVolumeBounces": 1, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 16,
                height: 16,
                time: 0.0,
                camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [0.02, 0.02, 0.02, 0.0], sigma_s_f: [0.0; 4], emission_p: [0.0; 4] });
            sc.world_volume = 0;
            let obj_of = |name: &str| {
                let &(_, start, _) = sc.tri_nodes.iter().find(|n| n.0 == name).unwrap();
                sc.attrs[start as usize].x[1].to_bits() as usize
            };
            let o_blocker = obj_of("blocker");
            let o_target = obj_of("target");
            sc.object_ext = vec![scene::GpuObjectExt::default(); sc.objects.len() / sc.object_stride()];
            sc.object_ext[o_blocker].entity_id = 11.0;
            sc.object_ext[o_target].entity_id = 22.0;
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 8, true, &mut vec![]).unwrap();
            let aux = f.aux.as_ref().expect("辅助层应存在");
            let center = 8 * 16 + 8;
            assert_eq!(aux.id[center], 22, "近裁面前挡片(11)应被辅助层裁掉，期望命中目标(22)，实得 {}", aux.id[center]);
            assert!((aux.depth[center] - 2.5).abs() < 1e-3, "辅助层深度应为相机原点平面深度 2.5，实得 {}", aux.depth[center]);
            assert!((aux.coverage[center] - 1.0).abs() < 1e-4, "颜色与辅助层首次命中实体应一致，coverage={}", aux.coverage[center]);
            assert!(aux.normal[center][2] > 0.99, "目标片相机空间法线应朝向相机：{:?}", aux.normal[center]);
            let col = f.color[center];
            assert!(col[1] > 1.5 && col[0] < 1e-4, "颜色层同样应跳过近裁面前红片命中远端绿片：{col:?}");
        }

        // 3. 生产路径矩形面光 + 有限均质体散射（maxVolumeBounces=1）MIS 总能量与确定性三维单散射积分闭合
        {
            let (hx, hy, hz) = (0.6f64, 0.6f64, 0.5f64);
            let (lx, ly, lz) = (1.4f64, 1.0f64, -0.85f64);
            let watts = 250.0f64;
            let le = watts / (std::f64::consts::PI * lx * ly);
            let sigma_t = [1.5f64, 1.5, 1.5];
            let sigma_s = [1.35f64, 0.90, 0.45];
            let g_aniso = 0.45f64;
            // 确定性三维中点积分（同时验证 NEE 与相函数前向两路均分担显著份额）
            let (ns, nu, nv) = (32usize, 24usize, 24usize);
            let (ds, du, dv) = ((2.0 * hz) / ns as f64, lx / nu as f64, ly / nv as f64);
            let mut ref_rgb = [0.0f64; 3];
            let mut nee_share = 0.0f64;
            let mut phase_share = 0.0f64;
            for is in 0..ns {
                let s = (is as f64 + 0.5) * ds;
                let pz = hz - s;
                for iu in 0..nu {
                    let u = -0.5 * lx + (iu as f64 + 0.5) * du;
                    for iv in 0..nv {
                        let v = -0.5 * ly + (iv as f64 + 0.5) * dv;
                        let dx = u;
                        let dy = v;
                        let dz = lz - pz;
                        let dist2 = dx * dx + dy * dy + dz * dz;
                        let dist = dist2.sqrt();
                        let dir_x = dx / dist;
                        let dir_y = dy / dist;
                        let dir_z = dz / dist;
                        let cos_l = -dir_z; // 灯法线 +Z，来向 -dir
                        let cos_t = -dir_z; // 相机射线 (0,0,-1) 与散射方向 dir 的点积
                        let denom = 1.0 + g_aniso * g_aniso - 2.0 * g_aniso * cos_t;
                        let hg = (1.0 - g_aniso * g_aniso) / (4.0 * std::f64::consts::PI * denom * denom.sqrt());
                        let tx = if dir_x.abs() > 1e-12 { hx / dir_x.abs() } else { f64::INFINITY };
                        let ty = if dir_y.abs() > 1e-12 { hy / dir_y.abs() } else { f64::INFINITY };
                        let tz = (pz + hz) / (-dir_z);
                        let d_in = dist.min(tx.min(ty.min(tz)));
                        let geom = le * (cos_l / dist2) * ds * du * dv;
                        // 近似估算两条 MIS 路径各自权重（验证两路均有显著能量）
                        let pdf_l = dist2 / (cos_l * lx * ly);
                        let w_nee = (pdf_l * pdf_l) / (pdf_l * pdf_l + hg * hg);
                        let w_ph = 1.0 - w_nee;
                        let base_r = (-sigma_t[0] * (s + d_in)).exp() * sigma_s[0] * hg * geom;
                        nee_share += base_r * w_nee;
                        phase_share += base_r * w_ph;
                        for ch in 0..3 {
                            ref_rgb[ch] += (-sigma_t[ch] * (s + d_in)).exp() * sigma_s[ch] * hg * geom;
                        }
                    }
                }
            }
            assert!(nee_share / ref_rgb[0] > 0.25 && phase_share / ref_rgb[0] > 0.25,
                "矩形面光单散射测试应确保 NEE 与相函数前向两路均分担显著能量（nee={:.3}, phase={:.3}）",
                nee_share / ref_rgb[0], phase_share / ref_rgb[0]);

            let mut w = world::World::default();
            w.set_geometry(1, box_geom(hx as f32, hy as f32, hz as f32)).unwrap();
            w.set_material(1, desc::Material {
                name: "vol_rect_mis".into(),
                color: [1.0, 1.0, 1.0],
                opacity: 1.0,
                metalness: 0.0,
                roughness: 0.5,
                emissive: [0.0; 3],
                emissive_intensity: 0.0,
                map: None, normal_map: None, normal_scale: None, roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None,
                specular_intensity: None, clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None,
                ior: Some(1.45), double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
            });
            w.set_object(1, "cloud".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::ZERO, glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "rect".into(), None, world::Kind::Light(desc::Light::Rect {
                color: [1.0, 1.0, 1.0],
                cast_shadow: true,
                intensity: le as f32,
                width: lx as f32,
                height: ly as f32,
                range: 0.0,
                barn_door_angle: 90.0,
                volumetric_scattering: 1.0,
                specular_scale: 1.0,
                visible: false,
            }), true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.0, lz as f32), glam::Quat::from_rotation_y(std::f32::consts::PI), Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 2.5), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 2.0, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "vol-rect-mis-closure".into(),
                preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 4, "maxVolumeBounces": 1, "fireflyClamp": 1e6, "energyCompensation": 1 } })),
                width: 16,
                height: 16,
                time: 0.0,
                camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            sc.cycles_volumes.push(scene::GpuCyclesVolume {
                sigma_t_g: [sigma_t[0] as f32, sigma_t[1] as f32, sigma_t[2] as f32, g_aniso as f32],
                sigma_s_f: [sigma_s[0] as f32, sigma_s[1] as f32, sigma_s[2] as f32, 0.0],
                emission_p: [0.0; 4],
            });
            let gm = &mut sc.materials[sc.retained.materials[&1] as usize];
            gm.volume_index = 0;
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_VOLUME_ONLY << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_VOLUME_ONLY
                | scene::MATERIAL_FLAG_HAS_VOLUME;
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 64, false, &mut vec![]).unwrap();
            let mut avg = [0.0f64; 3];
            for p in &f.color {
                for ch in 0..3 {
                    assert!(p[ch].is_finite());
                    avg[ch] += p[ch] as f64;
                }
            }
            for ch in 0..3 {
                avg[ch] /= f.color.len() as f64;
                let rel = (avg[ch] - ref_rgb[ch]).abs() / ref_rgb[ch];
                assert!(rel < 0.03, "矩形面光均质体积单散射 MIS 闭合失败[{ch}]：实测={:.5} 理论={:.5} 相对误差={:.2}%", avg[ch], ref_rgb[ch], rel * 100.0);
            }
        }
    }

    #[test]
    fn closure_graph_emission_transparent_manifest_and_build() {
        // 1. 独立 emission 与 surface 自发光节点图均关闭 emission_sampling，且保持发光网格实例化
        let mut v_emit = manifest();
        v_emit["materials"][0] = json!({
            "name": "emit_const", "closure": "emission",
            "params": { "color": [1.0, 0.5, 0.25], "strength": 4.0 }
        });
        let p_emit = parse_manifest(&v_emit).unwrap();
        assert!(!samples_emission(&p_emit));

        let mut v_surf_emit = manifest();
        v_surf_emit["materials"][0] = json!({
            "name": "surf_emit_g", "closure": "surface",
            "params": { "baseColor": [0.2, 0.2, 0.2], "metallic": 0, "roughness": 0.5 },
            "graph": {
                "nodes": [
                    { "id": "co", "type": "texture_coordinate", "inputs": {} },
                    { "id": "n", "type": "noise_texture", "noiseType": "fbm", "dimensions": "3d", "normalize": true,
                      "inputs": { "vector": { "node": "co", "output": "object" }, "scale": 3.0, "detail": 2.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                    { "id": "r", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb",
                      "elements": [{ "position": 0.2, "color": [1.0, 0.2, 0.1] }, { "position": 0.8, "color": [0.1, 0.4, 1.0] }],
                      "inputs": { "fac": { "node": "n", "output": "fac" } } }
                ],
                "outputs": {
                    "emissionColor": { "node": "r", "output": "color" },
                    "emissionStrength": { "node": "n", "output": "fac" }
                }
            }
        });
        let p_surf_emit = parse_manifest(&v_surf_emit).unwrap();
        assert!(!samples_emission(&p_surf_emit));
        let mut pk_surf_emit = pack(0, false);
        pk_surf_emit.materials[0] = p_surf_emit.materials[0].clone();
        let built_surf_emit = build(&pk_surf_emit, 0, (32, 32), None, &presets(), None).unwrap();
        assert!(!built_surf_emit.scene.sample_emission);
        assert!(built_surf_emit.scene.graphs.iter().any(|(_, b)| b.contains("o.emission = svm_closure_emission_weight(")));

        // 2. 独立 transparent 材质激活透明标志与透明阴影，不关闭 emission_sampling
        let mut v_trans = manifest();
        v_trans["materials"][0] = json!({
            "name": "trans_tint", "closure": "transparent",
            "params": { "color": [0.7, 0.85, 0.95] }
        });
        let p_trans = parse_manifest(&v_trans).unwrap();
        assert!(samples_emission(&p_trans));

        // 3. 闭包组合图：构建完整场景包并验证内核特性位、keep_emissive_instanced、透明阴影与 transparent_max_bounce
        let mut pk = pack(0, false);
        pk.materials[0].name = "combo".into();
        pk.materials[0].closure = Closure::Graph;
        pk.materials[0].params = Params::default();
        pk.materials[0].pattern.clear();
        let pb_inputs = |c: [f64; 3], r: f64| json!({
            "baseColor": c, "metallic": 0.0, "roughness": r, "ior": 1.5,
            "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
            "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 0.0,
            "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0
        });
        pk.materials[0].graph = Some(crate::nodegraph::Graph::parse(&json!({
            "nodes": [
                { "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false, "inputs": pb_inputs([0.5, 0.5, 0.5], 0.5) },
                { "id": "e", "type": "emission", "inputs": { "color": [1.0, 0.4, 0.2], "strength": 2.0 } },
                { "id": "t", "type": "transparent_bsdf", "inputs": { "color": [0.8, 0.9, 1.0] } },
                { "id": "add", "type": "add_closure", "inputs": { "shader1": { "node": "p", "output": "bsdf" }, "shader2": { "node": "e", "output": "emission" } } },
                { "id": "mix", "type": "mix_closure", "inputs": { "fac": 0.4, "shader1": { "node": "add", "output": "shader" }, "shader2": { "node": "t", "output": "bsdf" } } }
            ],
            "outputs": { "surface": { "node": "mix", "output": "shader" } }
        }), "materials[0].graph").unwrap());
        let ov = json!({ "native": { "maxTransparentBounces": 4 } });
        let built = build(&pk, 0, (32, 32), None, &presets(), Some(&ov)).unwrap();
        assert!(!built.scene.sample_emission, "含自发光的闭包组合图应统一关闭发光面采样");
        assert!(!built.scene.instances.is_empty(), "带自发光实例应保持实例化而不摊平");
        assert_eq!(built.scene.preset.native.max_transparent_bounces, 4);
        assert_ne!(built.scene.materials[0].flags & scene::MATERIAL_FLAG_HAS_TRANSPARENT, 0);
        assert_ne!(built.scene.materials[0].flags & scene::MATERIAL_FLAG_HAS_EMISSION, 0);
        assert!(!built.scene.closure_graphs.is_empty());
        assert!(!built.scene.shadow_graphs.is_empty());

        // 4. 静态最坏 > 6 槽闭包组合图必须在加载构建阶段拒收（contract.unsupported-input）
        let mut pk7 = pack(0, false);
        pk7.materials[0].closure = Closure::Graph;
        pk7.materials[0].params = Params::default();
        pk7.materials[0].pattern.clear();
        pk7.materials[0].graph = Some(crate::nodegraph::Graph::parse(&json!({
            "nodes": [
                { "id": "p1", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false, "inputs": pb_inputs([0.5, 0.5, 0.5], 0.3) },
                { "id": "p2", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false, "inputs": pb_inputs([0.2, 0.6, 0.4], 0.4) },
                { "id": "g1", "type": "glass_bsdf", "distribution": "multi_ggx", "inputs": { "color": [0.9, 0.9, 0.9], "roughness": 0.1, "ior": 1.5 } },
                { "id": "r1", "type": "refraction_bsdf", "distribution": "ggx", "inputs": { "color": [0.8, 0.9, 1.0], "roughness": 0.1, "ior": 1.45 } },
                { "id": "t1", "type": "transparent_bsdf", "inputs": { "color": [0.9, 0.9, 0.9] } },
                { "id": "a1", "type": "add_closure", "inputs": { "shader1": { "node": "p1", "output": "bsdf" }, "shader2": { "node": "p2", "output": "bsdf" } } },
                { "id": "a2", "type": "add_closure", "inputs": { "shader1": { "node": "a1", "output": "shader" }, "shader2": { "node": "g1", "output": "bsdf" } } },
                { "id": "a3", "type": "add_closure", "inputs": { "shader1": { "node": "a2", "output": "shader" }, "shader2": { "node": "r1", "output": "bsdf" } } },
                { "id": "a4", "type": "add_closure", "inputs": { "shader1": { "node": "a3", "output": "shader" }, "shader2": { "node": "t1", "output": "bsdf" } } }
            ],
            "outputs": { "surface": { "node": "a4", "output": "shader" } }
        }), "materials[0].graph").unwrap());
        let err = build(&pk7, 0, (32, 32), None, &presets(), None).err().expect("7 槽闭包图必须拒收");
        assert_eq!(err.downcast_ref::<PackError>().expect("应为场景包契约错误").code, UNSUPPORTED);

        // 5. 独立的 parse_manifest 与 pack::load 同样在加载阶段拒收 7 槽图与有限 f64 溢出 f32 的自发光参数
        let mut v7 = manifest();
        v7["materials"][0] = json!({
            "name": "seven_slots", "closure": "graph", "params": {},
            "graph": {
                "nodes": [
                    { "id": "p1", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false, "inputs": pb_inputs([0.5, 0.5, 0.5], 0.3) },
                    { "id": "p2", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false, "inputs": pb_inputs([0.2, 0.6, 0.4], 0.4) },
                    { "id": "g1", "type": "glass_bsdf", "distribution": "multi_ggx", "inputs": { "color": [0.9, 0.9, 0.9], "roughness": 0.1, "ior": 1.5 } },
                    { "id": "r1", "type": "refraction_bsdf", "distribution": "ggx", "inputs": { "color": [0.8, 0.9, 1.0], "roughness": 0.1, "ior": 1.45 } },
                    { "id": "t1", "type": "transparent_bsdf", "inputs": { "color": [0.9, 0.9, 0.9] } },
                    { "id": "a1", "type": "add_closure", "inputs": { "shader1": { "node": "p1", "output": "bsdf" }, "shader2": { "node": "p2", "output": "bsdf" } } },
                    { "id": "a2", "type": "add_closure", "inputs": { "shader1": { "node": "a1", "output": "shader" }, "shader2": { "node": "g1", "output": "bsdf" } } },
                    { "id": "a3", "type": "add_closure", "inputs": { "shader1": { "node": "a2", "output": "shader" }, "shader2": { "node": "r1", "output": "bsdf" } } },
                    { "id": "a4", "type": "add_closure", "inputs": { "shader1": { "node": "a3", "output": "shader" }, "shader2": { "node": "t1", "output": "bsdf" } } }
                ],
                "outputs": { "surface": { "node": "a4", "output": "shader" } }
            }
        });
        assert_eq!(parse_manifest(&v7).unwrap_err().code, UNSUPPORTED);
        let d7 = scratch("seven-slot-load");
        std::fs::write(d7.join("pack.json"), serde_json::to_vec(&v7).unwrap()).unwrap();
        assert_eq!(load(&d7).unwrap_err().code, UNSUPPORTED);
        std::fs::remove_dir_all(&d7).unwrap();

        // 独立 emission 静态 strength=1e39（仅图驱动 color）及静态 color*strength 乘积溢出 f32 均在加载阶段拒收
        let mut v_em_inf = manifest();
        v_em_inf["materials"][0] = json!({
            "name": "em_inf", "closure": "emission",
            "params": { "color": [1.0, 1.0, 1.0], "strength": 1e39 },
            "graph": {
                "nodes": [{ "id": "c", "type": "combine_xyz", "inputs": { "x": 1.0, "y": 0.5, "z": 0.25 } }],
                "outputs": { "color": { "node": "c", "output": "vector" } }
            }
        });
        assert_eq!(parse_manifest(&v_em_inf).unwrap_err().code, UNSUPPORTED);
        let mut v_em_mul = manifest();
        v_em_mul["materials"][0] = json!({
            "name": "em_mul_inf", "closure": "emission",
            "params": { "color": [1e30, 1.0, 1.0], "strength": 1e20 }
        });
        assert_eq!(parse_manifest(&v_em_mul).unwrap_err().code, UNSUPPORTED);
        let mut v_surf_mul = manifest();
        v_surf_mul["materials"][0]["params"]["emissionColor"] = json!([1e30, 1.0, 1.0]);
        v_surf_mul["materials"][0]["params"]["emissionStrength"] = json!(1e20);
        assert_eq!(parse_manifest(&v_surf_mul).unwrap_err().code, UNSUPPORTED);

        // 6. 合法 6 槽薄壁（ior=1.5、roughness=0.01、trans=1、met=0 + 4 折射）在 parse_manifest / build 均放行；
        //    闭包图内 emission 与 principled_bsdf 静态乘积溢出 f32 在 pack::load 阶段拒收
        let mut v_thin6 = manifest();
        v_thin6["materials"][0] = json!({
            "name": "thin_six", "closure": "graph", "params": {},
            "graph": {
                "nodes": [
                    { "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": true,
                      "inputs": {
                          "baseColor": [1.0, 1.0, 1.0], "metallic": 0.0, "roughness": 0.01, "ior": 1.5,
                          "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                          "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 1.0,
                          "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0
                      } },
                    { "id": "r0", "type": "refraction_bsdf", "distribution": "ggx", "inputs": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.45 } },
                    { "id": "r1", "type": "refraction_bsdf", "distribution": "ggx", "inputs": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.45 } },
                    { "id": "r2", "type": "refraction_bsdf", "distribution": "ggx", "inputs": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.45 } },
                    { "id": "r3", "type": "refraction_bsdf", "distribution": "ggx", "inputs": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.45 } },
                    { "id": "a0", "type": "add_closure", "inputs": { "shader1": { "node": "p", "output": "bsdf" }, "shader2": { "node": "r0", "output": "bsdf" } } },
                    { "id": "a1", "type": "add_closure", "inputs": { "shader1": { "node": "a0", "output": "shader" }, "shader2": { "node": "r1", "output": "bsdf" } } },
                    { "id": "a2", "type": "add_closure", "inputs": { "shader1": { "node": "a1", "output": "shader" }, "shader2": { "node": "r2", "output": "bsdf" } } },
                    { "id": "a3", "type": "add_closure", "inputs": { "shader1": { "node": "a2", "output": "shader" }, "shader2": { "node": "r3", "output": "bsdf" } } }
                ],
                "outputs": { "surface": { "node": "a3", "output": "shader" } }
            }
        });
        let p_thin6 = parse_manifest(&v_thin6).unwrap();
        let mut pk_thin6 = pack(0, false);
        pk_thin6.materials[0] = p_thin6.materials[0].clone();
        assert!(build(&pk_thin6, 0, (32, 32), None, &presets(), None).is_ok());

        for (tag, mat_json) in [
            ("cg-em-ovf", json!({
                "name": "cg_em_ovf", "closure": "graph", "params": {},
                "graph": {
                    "nodes": [{ "id": "e", "type": "emission", "inputs": { "color": [1e30, 1.0, 1.0], "strength": 1e20 } }],
                    "outputs": { "surface": { "node": "e", "output": "emission" } }
                }
            })),
            ("cg-pb-ovf", json!({
                "name": "cg_pb_ovf", "closure": "graph", "params": {},
                "graph": {
                    "nodes": [{
                        "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false,
                        "inputs": {
                            "baseColor": [0.5, 0.5, 0.5], "metallic": 0.0, "roughness": 0.5, "ior": 1.5,
                            "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                            "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 0.0,
                            "emissionColor": [1e30, 1.0, 1.0], "emissionStrength": 1e20
                        }
                    }],
                    "outputs": { "surface": { "node": "p", "output": "bsdf" } }
                }
            })),
        ] {
            let mut v_bad = manifest();
            v_bad["materials"][0] = mat_json;
            let d = scratch(tag);
            std::fs::write(d.join("pack.json"), serde_json::to_vec(&v_bad).unwrap()).unwrap();
            assert_eq!(load(&d).unwrap_err().code, UNSUPPORTED, "{tag} 应在 pack::load 阶段拒收");
            std::fs::remove_dir_all(&d).unwrap();
        }
    }

    /// 端到端真 GPU 回归验证：
    /// 1. 闭包图内的薄壁 Principled（roughness=0.5、ior=1.0、transmissionWeight=1.0）有效透射粗糙度为 0：
    ///    直射光可穿透照亮后方漫反射板，且镜面反射路径可透过薄壁看到后方发光板；
    /// 2. 透明弹射触顶（maxTransparentBounces=1）进入有散射的均质体积时，体积段保留自发光与 Beer-Lambert 衰减、
    ///    跳过直接光与间接相函数散射，透明底 Alpha 精确等于 1 - tr_plane * exp(-sigma_t * L)。
    #[test]
    fn closure_graph_thin_wall_ior1_and_transparent_budget_volume_e2e() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => {
                eprintln!("skipped: {e}");
                return;
            }
        };
        let make_quad = |w: f32, h: f32| {
            let (hw, hh) = (w * 0.5, h * 0.5);
            world::Geometry {
                positions: vec![-hw, -hh, 0.0, hw, -hh, 0.0, hw, hh, 0.0, -hw, hh, 0.0].into(),
                normals: vec![0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
                uvs: vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0],
                indices: vec![0, 1, 2, 0, 2, 3].into(),
                groups: vec![],
                colors: vec![],
            }
        };
        let make_box = |hx: f32, hy: f32, hz: f32| {
            let faces: [([f32; 3], [[f32; 3]; 4]); 6] = [
                ([0.0, 0.0, 1.0], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]),
                ([0.0, 0.0, -1.0], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]),
                ([1.0, 0.0, 0.0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]),
                ([-1.0, 0.0, 0.0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]),
                ([0.0, 1.0, 0.0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]),
                ([0.0, -1.0, 0.0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]),
            ];
            let (mut pos, mut nrm, mut uvs, mut idx) = (vec![], vec![], vec![], vec![]);
            for (n, vs) in faces {
                let b = (pos.len() / 3) as u32;
                for v in vs {
                    pos.extend_from_slice(&v);
                    nrm.extend_from_slice(&n);
                    uvs.extend_from_slice(&[0.0, 0.0]);
                }
                idx.extend_from_slice(&[b, b + 1, b + 2, b, b + 2, b + 3]);
            }
            world::Geometry { positions: pos.into(), normals: nrm, uvs, indices: idx.into(), groups: vec![], colors: vec![] }
        };
        let empty_mat = |name: &str, color: [f32; 3], metal: f32, rough: f32, em: [f32; 3], em_s: f32| desc::Material {
            name: name.into(), color, opacity: 1.0, metalness: metal, roughness: rough,
            emissive: em, emissive_intensity: em_s,
            map: None, normal_map: None, normal_scale: None, roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None,
            specular_intensity: None, clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None,
            ior: Some(1.5), double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
        };

        // 场景 1：镜子（z=-1）正对相机（z=0），相机背后 z=2 处有薄壁（roughness=0.5、ior=1.0、trans=1.0），
        // 再背后 z=4 处有高亮度漫反射白板被 z=1.5 处的点光照亮（薄壁介于灯与白板之间，同时挡在镜面反射看白板的路径上）
        let run_thin_case = |ior: f64| -> f32 {
            let mut w = world::World::default();
            w.keep_emissive_instanced = true;
            w.set_geometry(1, make_quad(6.0, 6.0)).unwrap();
            // 1: 完美镜面；2: 闭包图薄壁；3: 后方纯白漫反射板
            w.set_material(1, empty_mat("mirror", [1.0, 1.0, 1.0], 1.0, 0.0, [0.0; 3], 0.0));
            w.set_material(2, empty_mat("thin_cg", [0.0; 3], 0.0, 1.0, [0.0; 3], 0.0));
            w.set_material(3, empty_mat("wall", [0.9, 0.9, 0.9], 0.0, 1.0, [0.0; 3], 0.0));
            w.set_object(1, "mirror".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::new(0.0, 0.0, -1.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "thin".into(), None, world::Kind::Mesh { geometry: 1, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.0, 2.0), glam::Quat::from_rotation_y(std::f32::consts::PI), Vec3::ONE).unwrap();
            w.set_object(3, "wall".into(), None, world::Kind::Mesh { geometry: 1, material: 3, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(3, Vec3::new(0.0, 0.0, 4.0), glam::Quat::from_rotation_y(std::f32::consts::PI), Vec3::ONE).unwrap();
            w.set_object(4, "lamp".into(), None, world::Kind::Light(desc::Light::Point {
                color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 40.0, radius: 0.0, range: 0.0,
                volumetric_scattering: 1.0, specular_scale: 1.0,
            }), true, false).unwrap();
            w.set_transform(4, Vec3::new(0.0, 0.0, 1.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 0.0), Vec3::new(0.0, 0.0, -1.0), Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(5, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 20.0, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(5, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "thin-cg-ior1".into(), preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 6, "maxTransparentBounces": 4, "energyCompensation": 1 } })),
                width: 16, height: 16, time: 0.0, camera: Some(5),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            let cg_json = json!({
                "nodes": [{
                    "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": true,
                    "inputs": {
                        "baseColor": [1.0, 1.0, 1.0], "metallic": 0.0, "roughness": 0.5, "ior": ior,
                        "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                        "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 1.0,
                        "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0
                    }
                }],
                "outputs": { "surface": { "node": "p", "output": "bsdf" } }
            });
            let cg = crate::nodegraph::compile_closure_graph(&crate::nodegraph::Graph::parse(&cg_json, "g").unwrap(), "thin_cg", "g").unwrap();
            let slot = sc.retained.materials[&2];
            let gm = &mut sc.materials[slot as usize];
            gm.flags = (gm.flags & !scene::MATERIAL_FLAG_CLASS_MASK) | (scene::MATERIAL_CLASS_CLOSURE_GRAPH << scene::MATERIAL_FLAG_CLASS_SHIFT);
            if cg.has_transparent { gm.flags |= scene::MATERIAL_FLAG_HAS_TRANSPARENT; }
            if cg.has_cycles_transmission { gm.flags |= scene::MATERIAL_FLAG_CYCLES_TRANSMISSION; }
            sc.closure_graphs.push((slot, cg.closure_body));
            if let Some(sh) = cg.shadow_body { sc.shadow_graphs.push((slot, sh)); }
            let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 16, false, &mut vec![]).unwrap();
            f.color.iter().map(|c| (c[0] + c[1] + c[2]) / 3.0).sum::<f32>() / f.color.len() as f32
        };
        let lum_ior1 = run_thin_case(1.0);
        assert!(lum_ior1 > 0.5, "ior=1.0、roughness=0.5 闭包图薄壁应同时透过反射与直射光（实测均值={lum_ior1:.4}）");

        // 场景 2（对齐 Cycles v5.2.3 shade_volume.h:1738 与 shade_surface.h:873）：
        // 2a. 透明表面 + 均质散射自发光体积同体盒（tr=0.6、L=1.0、sigma_t=0.5、sigma_s=0.4、em=[0.12,0.24,0.06]）：
        //     maxTransparentBounces=1 在进入体积后置 PATH_RAY_TERMINATE_ON_NEXT_SURFACE，体积段须精确仅保留自发光并跳过散射；
        //     maxTransparentBounces=2 允许散射且穿透背面到达透明底（亮度显著升高且 Alpha 显著降低）；
        // 2b. 独立透明面后接 volume_only 盒：maxTransparentBounces=1 须在 volume_only 前面终止（全黑，对齐 shade_surface.h:873）；
        // 2c. 透明面入彩色世界散射体积（sigma_t=[0,0.5,0.5]、透明底）：maxTransparentBounces=1 在面后无限段跳过散射，
        //     保留通道 0 透过率 0.6、产出透明底 Alpha ≈ 0.8，且亮度远低于 maxTransparentBounces=4。
        let run_combined_box = |max_tb: u32, spp: u32| -> ([f64; 3], f64) {
            let mut w = world::World::default();
            w.keep_emissive_instanced = true;
            w.set_geometry(1, make_box(3.0, 3.0, 0.5)).unwrap();
            w.set_material(1, empty_mat("tr_vol", [0.6, 0.6, 0.6], 0.0, 1.0, [0.0; 3], 0.0));
            w.set_object(1, "box".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::new(0.0, 0.0, -0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "lamp".into(), None, world::Kind::Light(desc::Light::Point {
                color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 120.0, radius: 0.0, range: 0.0,
                volumetric_scattering: 1.0, specular_scale: 1.0,
            }), true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.5, -0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 3.0), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 1.5, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "tr-vol-box".into(), preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 4, "maxVolumeBounces": 1, "maxTransparentBounces": max_tb, "energyCompensation": 1 } })),
                width: 16, height: 16, time: 0.0, camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            sc.cycles_volumes.push(scene::GpuCyclesVolume {
                sigma_t_g: [0.5, 0.5, 0.5, 0.0],
                sigma_s_f: [0.4, 0.4, 0.4, 0.0],
                emission_p: [0.12, 0.24, 0.06, 0.0],
            });
            sc.has_object_volumes = true;
            let slot = sc.retained.materials[&1] as usize;
            sc.materials[slot].volume_index = 0;
            sc.materials[slot].flags = (sc.materials[slot].flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_TRANSPARENT << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_HAS_TRANSPARENT
                | scene::MATERIAL_FLAG_HAS_VOLUME;
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            prep.params.integrator.background_transparent = 1;
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, spp, false, &mut vec![]).unwrap();
            let n = f.color.len() as f64;
            let mut rgb = [0.0; 3];
            let mut a = 0.0;
            for i in 0..f.color.len() {
                for ch in 0..3 { rgb[ch] += f.color[i][ch] as f64; }
                a += f.alpha[i] as f64;
            }
            ([rgb[0] / n, rgb[1] / n, rgb[2] / n], a / n)
        };
        let (box_rgb1, box_a1) = run_combined_box(1, 8);
        let (box_rgb2, box_a2) = run_combined_box(2, 32);
        let exp_tr = (-0.5f64).exp();
        let em_fac = 0.6 * (1.0 - exp_tr) / 0.5;
        let exp_rgb = [0.12 * em_fac, 0.24 * em_fac, 0.06 * em_fac];
        for ch in 0..3 {
            assert!((box_rgb1[ch] - exp_rgb[ch]).abs() < 0.002, "透明+体积同体盒触顶段应仅留自发光[{ch}]：实测={:.5} 理论={:.5}", box_rgb1[ch], exp_rgb[ch]);
        }
        assert!((box_a1 - 1.0).abs() < 1e-4, "背面触顶终止时 Alpha 应为 1.0：实测={box_a1:.5}");
        assert!(box_rgb2[0] > box_rgb1[0] * 10.0, "maxTransparentBounces=2 应出现体积散射直接光：{box_rgb2:?} vs {box_rgb1:?}");
        assert!((box_a2 - (1.0 - 0.36 * exp_tr)).abs() < 0.04, "maxTransparentBounces=2 穿透双面透明底 Alpha 应对齐理论值：{box_a2:.4}");

        // 2b. 独立透明面后接 volume_only 盒：maxTransparentBounces=0 与 1 均在纯体积边界面进栈前退出（全黑 + Alpha=1），=2 正常进出散射
        let run_plane_plus_vol_only = |max_tb: u32, spp: u32| -> ([f64; 3], f64) {
            let mut w = world::World::default();
            w.keep_emissive_instanced = true;
            w.set_geometry(1, make_quad(6.0, 6.0)).unwrap();
            w.set_geometry(2, make_box(3.0, 3.0, 0.5)).unwrap();
            w.set_material(1, empty_mat("trans", [0.6, 0.6, 0.6], 0.0, 1.0, [0.0; 3], 0.0));
            w.set_material(2, empty_mat("vol_only", [0.0; 3], 0.0, 1.0, [0.0; 3], 0.0));
            w.set_object(1, "plane".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::new(0.0, 0.0, 1.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "cloud".into(), None, world::Kind::Mesh { geometry: 2, material: 2, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.0, -0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(3, "lamp".into(), None, world::Kind::Light(desc::Light::Point {
                color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 120.0, radius: 0.0, range: 0.0,
                volumetric_scattering: 1.0, specular_scale: 1.0,
            }), true, false).unwrap();
            w.set_transform(3, Vec3::new(0.0, 0.5, -0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 3.0), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(4, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 1.5, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(4, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "tr-plane-vol-only".into(), preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 4, "maxVolumeBounces": 1, "maxTransparentBounces": max_tb, "energyCompensation": 1 } })),
                width: 16, height: 16, time: 0.0, camera: Some(4),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            let tr_slot = sc.retained.materials[&1] as usize;
            sc.materials[tr_slot].flags = (sc.materials[tr_slot].flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_TRANSPARENT << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_HAS_TRANSPARENT;
            sc.cycles_volumes.push(scene::GpuCyclesVolume {
                sigma_t_g: [0.5, 0.5, 0.5, 0.0],
                sigma_s_f: [0.4, 0.4, 0.4, 0.0],
                emission_p: [0.12, 0.24, 0.06, 0.0],
            });
            sc.has_object_volumes = true;
            let vol_slot = sc.retained.materials[&2] as usize;
            sc.materials[vol_slot].volume_index = 0;
            sc.materials[vol_slot].flags = (sc.materials[vol_slot].flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_VOLUME_ONLY << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_VOLUME_ONLY
                | scene::MATERIAL_FLAG_HAS_VOLUME;
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            prep.params.integrator.background_transparent = 1;
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, spp, false, &mut vec![]).unwrap();
            let n = f.color.len() as f64;
            let mut rgb = [0.0; 3];
            let mut a = 0.0;
            for i in 0..f.color.len() {
                for ch in 0..3 { rgb[ch] += f.color[i][ch] as f64; }
                a += f.alpha[i] as f64;
            }
            ([rgb[0] / n, rgb[1] / n, rgb[2] / n], a / n)
        };
        for tb in [0u32, 1u32] {
            let (vo_rgb, vo_a) = run_plane_plus_vol_only(tb, 4);
            assert!(vo_rgb.iter().all(|&c| c.abs() < 1e-6), "透明面后接 volume_only 盒在 maxTransparentBounces={tb} 应在进栈前终止全黑：{vo_rgb:?}");
            assert!((vo_a - 1.0).abs() < 1e-5, "透明面后接 volume_only 盒在 maxTransparentBounces={tb} 终止 Alpha 应为 1：{vo_a:.5}");
        }
        let (vo_rgb2, vo_a2) = run_plane_plus_vol_only(2, 32);
        assert!(vo_rgb2[0] > 3.0, "透明面后接 volume_only 盒在 maxTransparentBounces=2 应正常进入散射：{vo_rgb2:?}");
        assert!((vo_a2 - (1.0 - 0.6 * exp_tr)).abs() < 0.04, "透明面后接 volume_only 盒在 maxTransparentBounces=2 透明底 Alpha 应对齐理论值：{vo_a2:.4}");

        let run_world_vol = |max_tb: u32, spp: u32| -> ([f64; 3], f64) {
            let mut w = world::World::default();
            w.keep_emissive_instanced = true;
            w.set_geometry(1, make_quad(6.0, 6.0)).unwrap();
            w.set_material(1, empty_mat("trans", [0.6, 0.6, 0.6], 0.0, 1.0, [0.0; 3], 0.0));
            w.set_object(1, "plane".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            w.set_transform(1, Vec3::new(0.0, 0.0, 2.9), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            w.set_object(2, "lamp".into(), None, world::Kind::Light(desc::Light::Point {
                color: [1.0, 1.0, 1.0], cast_shadow: true, intensity: 120.0, radius: 0.0, range: 0.0,
                volumetric_scattering: 1.0, specular_scale: 1.0,
            }), true, false).unwrap();
            w.set_transform(2, Vec3::new(0.0, 0.5, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            let cam_m = Mat4::look_at_rh(Vec3::new(0.0, 0.0, 3.0), Vec3::ZERO, Vec3::Y).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(3, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 1.5, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(3, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 0.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings {
                name: "tr-world-vol".into(), preset: "cinematic".into(),
                overrides: Some(json!({ "native": { "maxBounces": 4, "maxVolumeBounces": 1, "maxTransparentBounces": max_tb, "energyCompensation": 1 } })),
                width: 16, height: 16, time: 0.0, camera: Some(3),
            });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            let tr_slot = sc.retained.materials[&1] as usize;
            sc.materials[tr_slot].flags = (sc.materials[tr_slot].flags & !scene::MATERIAL_FLAG_CLASS_MASK)
                | (scene::MATERIAL_CLASS_TRANSPARENT << scene::MATERIAL_FLAG_CLASS_SHIFT)
                | scene::MATERIAL_FLAG_HAS_TRANSPARENT;
            sc.cycles_volumes.push(scene::GpuCyclesVolume {
                sigma_t_g: [0.0, 0.5, 0.5, 0.0],
                sigma_s_f: [0.0, 0.5, 0.5, 0.0],
                emission_p: [0.0; 4],
            });
            sc.world_volume = 0;
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            prep.params.integrator.background_transparent = 1;
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, spp, false, &mut vec![]).unwrap();
            let n = f.color.len() as f64;
            let mut rgb = [0.0; 3];
            let mut a = 0.0;
            for i in 0..f.color.len() {
                for ch in 0..3 { rgb[ch] += f.color[i][ch] as f64; }
                a += f.alpha[i] as f64;
            }
            ([rgb[0] / n, rgb[1] / n, rgb[2] / n], a / n)
        };
        let (wv_rgb1, wv_a1) = run_world_vol(1, 32);
        let (wv_rgb4, _) = run_world_vol(4, 32);
        assert!(wv_rgb4[1] > wv_rgb1[1] * 20.0, "透明面后世界散射体积在 maxTransparentBounces=1 须跳过散射：{wv_rgb1:?} vs {wv_rgb4:?}");
        assert!((wv_a1 - 0.8).abs() < 0.02, "透明面后彩色世界体积触顶时透明底 Alpha 应保留无衰减通道透射率（理论 0.8）：实测={wv_a1:.4}");
    }

    #[test]
    fn integrator_caustics_switches() {
        // 没写 integrator、写了空对象、只写一项：没写的那一项开着（Cycles 的缺省）
        let p = parse_manifest(&manifest()).unwrap();
        assert_eq!((p.caustics_reflective, p.caustics_refractive), (true, true));
        for (given, want) in [(json!({}), (true, true)), (json!({ "causticsReflective": false }), (false, true)), (json!({ "causticsRefractive": false }), (true, false)),
                              (json!({ "causticsReflective": false, "causticsRefractive": false }), (false, false)), (json!({ "causticsReflective": true, "causticsRefractive": true }), (true, true))] {
            let mut v = manifest();
            v["integrator"] = given.clone();
            let p = parse_manifest(&v).unwrap();
            assert_eq!((p.caustics_reflective, p.caustics_refractive), want, "{given}");
        }
        // 不是对象、多余的键、不是布尔值都拒
        assert_eq!(err_of(|m| m["integrator"] = json!(false)).at, "integrator");
        assert_eq!(err_of(|m| m["integrator"] = json!({ "filterGlossy": 0 })).at, "integrator.filterGlossy");
        assert_eq!(err_of(|m| m["integrator"] = json!({ "causticsReflective": 0 })).at, "integrator.causticsReflective");
    }

    /// 清单里同一个对象的重复键整份拒（契约通则「重复的键」）：serde_json 会取最后一个，关焦散写 false 再写 true 就悄悄开着了。
    /// 没有重复键的文本读出来与 serde_json 逐值相同
    #[test]
    fn manifest_duplicate_keys_are_refused() {
        let text = serde_json::to_string(&manifest()).unwrap();
        assert_eq!(json_without_duplicate_keys(text.as_bytes()).unwrap(), serde_json::from_str::<Value>(&text).unwrap());
        let nums = br#"{"a":[0,-0,3,-7,1.5,-0.0,1e-7,18446744073709551615,-9007199254740991,1e300],"b":null,"c":"\u0061\n","d":[{},[]]}"#;
        assert_eq!(json_without_duplicate_keys(nums).unwrap(), serde_json::from_slice::<Value>(nums).unwrap());
        // 积分器里先关后开、转义写的同名键、套在数组里的对象：都拒
        for bad_text in [
            r#"{"integrator":{"causticsReflective":false,"causticsReflective":true}}"#,
            r#"{"a":1,"\u0061":2}"#,
            r#"{"x":[{"k":1,"k":1}]}"#,
        ] {
            let e = json_without_duplicate_keys(bad_text.as_bytes()).unwrap_err();
            assert!(e.contains("两个键"), "{bad_text}: {e}");
        }
        assert!(json_without_duplicate_keys(b"{} {}").is_err());
        // 读包：pack.json 里有重复键时整份拒，错误落在 pack.json
        let dir = scratch("dup-keys");
        let mut v = manifest();
        v["integrator"] = json!({ "causticsReflective": false });
        let text = serde_json::to_string(&v).unwrap().replacen(r#""causticsReflective":false"#, r#""causticsReflective":false,"causticsReflective":true"#, 1);
        std::fs::write(dir.join("pack.json"), text).unwrap();
        let e = load(&dir).unwrap_err();
        assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "pack.json"), "{}", e.message);
        assert!(e.message.contains("causticsReflective"), "{}", e.message);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 北冥：关焦散不滤上游顶替那一路（STRUCTURES.md 差异第 71 条），而关焦散只有 render-pack 开得了：场景包进来的材质一样都不能走到
    /// 那一路。上游那一路看的几样（透明度、漫反射粗糙度、上游的透射与透射贴图、清漆）在每一种闭包的材质记录里都得是没有的值；给场景包
    /// 加这几样参数之前，先把它们移出上游那一路
    #[test]
    fn pack_materials_never_take_the_upstream_closure() {
        for (closure, params) in [
            ("surface", json!({ "baseColor": [0.5, 0.5, 0.5], "metallic": 0.3, "roughness": 0.4, "specularIorLevel": 0.7, "transmissionWeight": 0.5, "ior": 1.45, "subsurfaceWeight": 0.2 })),
            ("surface", json!({ "baseColor": [0.5, 0.5, 0.5], "metallic": 0.0, "roughness": 0.4, "transmissionWeight": 1.0, "thinWall": true })),
            ("glass", json!({ "color": [1, 1, 1], "roughness": 0.1, "ior": 1.5 })),
            ("refraction", json!({ "color": [1, 1, 1], "roughness": 0.1, "ior": 1.5 })),
            ("translucent", json!({ "color": [0.3, 0.85, 0.2] })),
            ("subsurface_scattering", json!({ "color": [0.9, 0.4, 0.2] })),
            ("transparent", json!({ "color": [0.5, 0.5, 0.5] })),
            ("emission", json!({ "color": [1, 1, 1], "strength": 2.0 })),
            ("toon", json!({ "baseColor": [0.9, 0.5, 0.2], "shade1Color": [0.5, 0.2, 0.1] })),
        ] {
            let mut v = manifest();
            v["materials"][0] = json!({ "name": "s", "closure": closure, "params": params });
            let parsed = parse_manifest(&v).unwrap();
            let mut p = pack(0, false);
            p.materials[0] = parsed.materials[0].clone();
            let built = build(&p, 0, (32, 32), None, &presets(), None).unwrap();
            let gm = built.scene.materials[built.scene.retained.materials[&1] as usize];
            assert_eq!((gm.base_color[3], gm.diffuse_roughness, gm.layer[0], gm.layer[2], gm.uv[2]), (1.0, 0.0, 0.0, 0.0, 0.0), "{closure} {params}");
        }
        // 透射份额由节点图给（逐点算，params 里没有）：照样标 Cycles 口径的透射，不走上游那一路
        let mut v = manifest();
        v["materials"][0] = json!({ "name": "s", "closure": "surface", "params": { "baseColor": [0.5, 0.5, 0.5], "metallic": 0.0, "roughness": 0.3 },
            "graph": { "nodes": [{ "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.5, "b": 0.0, "c": 0.0 } }], "outputs": { "transmissionWeight": { "node": "m", "output": "value" } } } });
        let parsed = parse_manifest(&v).unwrap();
        let mut p = pack(0, false);
        p.materials[0] = parsed.materials[0].clone();
        let built = build(&p, 0, (32, 32), None, &presets(), None).unwrap();
        let gm = built.scene.materials[built.scene.retained.materials[&1] as usize];
        assert_ne!(gm.flags & scene::MATERIAL_FLAG_CYCLES_TRANSMISSION, 0);
        assert_eq!((gm.base_color[3], gm.diffuse_roughness, gm.layer[0], gm.layer[2], gm.uv[2]), (1.0, 0.0, 0.0, 0.0, 0.0));
    }

    #[test]
    fn world_env_manifest_and_file_validation() {
        // 1. 清单正例（含 strength、省略 strength、与 world.volume 共存）
        let mut v = manifest();
        v["world"]["env"] = json!({ "file": "world_env.f32", "size": [16, 8], "strength": 1.5 });
        let p = parse_manifest(&v).unwrap();
        assert_eq!(p.world_env_spec, Some(WorldEnvSpec { file: "world_env.f32".into(), width: 16, height: 8, strength: 1.5 }));
        v["world"]["env"] = json!({ "file": "env/sky.f32", "size": [4, 2] });
        v["world"]["volume"] = json!({ "homogeneous": true, "kind": "absorption", "color": [0.5, 0.5, 0.5], "density": 0.2 });
        let p2 = parse_manifest(&v).unwrap();
        assert_eq!(p2.world_env_spec.as_ref().unwrap().strength, 1.0);
        assert!(p2.world_volume.is_some());

        // 2. 清单反例（路径穿越、绝对路径、反斜杠、非 .f32、非法尺寸、负强度、多余键、缺必填键）
        for bad_path in ["../world_env.f32", "/abs/world_env.f32", "sub\\world_env.f32", "C:env.f32", "a//b.f32", "env.exr", ""] {
            let e = err_of(|m| m["world"]["env"] = json!({ "file": bad_path, "size": [4, 2] }));
            assert_eq!((e.code, e.at.as_str()), (BAD_VALUE, "world.env.file"), "{bad_path}");
        }
        for bad_size in [json!([0, 4]), json!([4, 0]), json!([-1, 4]), json!([4.5, 2]), json!([4]), json!([4, 2, 3])] {
            let e = err_of(|m| m["world"]["env"] = json!({ "file": "world_env.f32", "size": bad_size }));
            assert_eq!(e.code, BAD_VALUE, "{bad_size}");
        }
        assert_eq!(err_of(|m| m["world"]["env"] = json!({ "file": "world_env.f32", "size": [4, 2], "strength": -0.1 })).code, BAD_VALUE);
        assert_eq!(err_of(|m| m["world"]["env"] = json!({ "file": "world_env.f32", "size": [4, 2], "strength": 1e300 })).code, UNSUPPORTED);
        assert_eq!(err_of(|m| m["world"]["env"] = json!({ "file": "world_env.f32", "size": [4, 2], "extra": 1 })).code, UNKNOWN_KEY);
        assert_eq!(err_of(|m| m["world"]["env"] = json!({ "size": [4, 2] })).code, BAD_VALUE);
        assert_eq!(err_of(|m| m["world"]["env"] = json!({ "file": "world_env.f32" })).code, BAD_VALUE);

        // 3. 二进制读取校验（正常、字节数不符、NaN、负像素、单精度溢出）
        let dir = std::env::temp_dir().join(format!("beiming-world-env-unit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let write_f32 = |name: &str, vals: &[f32]| {
            let bytes: Vec<u8> = vals.iter().flat_map(|x| x.to_le_bytes()).collect();
            std::fs::write(dir.join(name), bytes).unwrap();
        };
        let spec = WorldEnvSpec { file: "ok.f32".into(), width: 2, height: 2, strength: 2.0 };
        write_f32("ok.f32", &[0.1, 0.2, 0.3, 1.0, 0.5, 0.25, 0.0, 0.0, 0.0, 0.4, 0.6, 0.8]);
        let env = load_world_env(&dir, &spec).unwrap();
        assert_eq!(env.texels.len(), 4);
        // 加载后的 texels 已按 f16 量化，保证 env_cdf 与 GPU Rgba16Float 上传数据逐位一致
        assert_eq!(env.texels[0][0], half::f16::from_f32(0.2).to_f32());
        assert_eq!(env.texels[1][0], half::f16::from_f32(2.0).to_f32());
        assert_eq!(env.texels[0][3], 1.0);
        assert!(env.brightest > 1.0);

        // 合法上限 65000.0 允许且按 f16 精确表示；超过 65000.0（含乘 strength 后超限）显式拒收而非静默削平
        write_f32("max_ok.f32", &[65000.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        let max_env = load_world_env(&dir, &WorldEnvSpec { file: "max_ok.f32".into(), width: 2, height: 2, strength: 1.0 }).unwrap();
        assert_eq!(max_env.texels[0][0], half::f16::from_f32(65000.0).to_f32());

        write_f32("over_raw.f32", &[70000.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(load_world_env(&dir, &WorldEnvSpec { file: "over_raw.f32".into(), width: 2, height: 2, strength: 1.0 }).unwrap_err().code, UNSUPPORTED);

        write_f32("over_scaled.f32", &[40000.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(load_world_env(&dir, &WorldEnvSpec { file: "over_scaled.f32".into(), width: 2, height: 2, strength: 2.0 }).unwrap_err().code, UNSUPPORTED);

        // 设备 2D 纹理单边上限校验
        assert!(check_world_env_limits(Some(&env), 2).is_ok());
        assert_eq!(check_world_env_limits(Some(&env), 1).unwrap_err().code, UNSUPPORTED);
        assert!(check_world_env_limits(None, 1).is_ok());

        write_f32("short.f32", &[0.1, 0.2, 0.3]);
        assert_eq!(load_world_env(&dir, &WorldEnvSpec { file: "short.f32".into(), ..spec.clone() }).unwrap_err().code, BAD_VALUE);

        write_f32("nan.f32", &[0.1, f32::NAN, 0.3, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(load_world_env(&dir, &WorldEnvSpec { file: "nan.f32".into(), ..spec.clone() }).unwrap_err().code, BAD_VALUE);

        write_f32("neg.f32", &[0.1, -0.01, 0.3, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(load_world_env(&dir, &WorldEnvSpec { file: "neg.f32".into(), ..spec.clone() }).unwrap_err().code, BAD_VALUE);

        write_f32("huge.f32", &[1e30, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(load_world_env(&dir, &WorldEnvSpec { file: "huge.f32".into(), width: 2, height: 2, strength: 1e20 }).unwrap_err().code, UNSUPPORTED);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn world_env_gpu_orientation_visibility_and_volume_coexistence() {
        let g = match crate::gpu::Gpu::new_with(crate::gpu::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        // 构造方向性等距柱状贴图：按 Y-up 单位方向给五个方向区域涂不同线性色：
        // -Z -> (2, 2, 0) 黄，+X -> (2, 0, 0) 红，-X -> (0, 2, 0) 绿，+Y -> (0, 0, 2) 蓝，-Y -> (0, 2, 2) 青，其余 (0.2, 0.2, 0.2)
        let (ew, eh) = (64u32, 32u32);
        let mut texels = Vec::with_capacity((ew * eh) as usize);
        let mut brightest = 0.0f32;
        for y in 0..eh {
            let theta = (y as f32 + 0.5) / eh as f32 * std::f32::consts::PI;
            for x in 0..ew {
                let phi = ((x as f32 + 0.5) / ew as f32 - 0.5) * 2.0 * std::f32::consts::PI;
                let d = Vec3::new(theta.sin() * phi.sin(), theta.cos(), -theta.sin() * phi.cos());
                let rgb = if d.y > 0.7 {
                    [0.0, 0.0, 2.0]
                } else if d.y < -0.7 {
                    [0.0, 2.0, 2.0]
                } else if d.z < -0.7 {
                    [2.0, 2.0, 0.0]
                } else if d.x > 0.7 {
                    [2.0, 0.0, 0.0]
                } else if d.x < -0.7 {
                    [0.0, 2.0, 0.0]
                } else {
                    [0.2, 0.2, 0.2]
                };
                brightest = brightest.max(0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]);
                texels.push([rgb[0], rgb[1], rgb[2], 1.0]);
            }
        }
        let env = WorldEnv { spec: WorldEnvSpec { file: "world_env.f32".into(), width: ew, height: eh, strength: 1.0 }, texels, brightest };
        let presets = || Path::new(env!("CARGO_MANIFEST_DIR")).join("presets");
        let render_dir = |target: Vec3, up: Vec3, visible: bool, with_mirror: bool, with_world_vol: bool| -> ([f32; 3], f32) {
            let mut w = world::World::default();
            // 可选一面朝 +Z 的完美镜面（roughness=0, metallic=1）放在 z=-2，相机在 (0,0,2) 看 -Z，镜面应把 +Z 反射或把环境反射回来
            if with_mirror {
                w.set_geometry(1, world::Geometry {
                    positions: vec![-2.0, -2.0, -2.0, 2.0, -2.0, -2.0, 2.0, 2.0, -2.0, -2.0, 2.0, -2.0].into(),
                    normals: [0.0, 0.0, 1.0].repeat(4),
                    uvs: vec![0.0; 8],
                    indices: vec![0, 1, 2, 0, 2, 3].into(),
                    groups: vec![],
                    colors: vec![],
                }).unwrap();
                w.set_material(1, desc::Material {
                    name: "mirror".into(), color: [1.0, 1.0, 1.0], opacity: 1.0, metalness: 1.0, roughness: 0.0,
                    emissive: [0.0; 3], emissive_intensity: 0.0, map: None, normal_map: None, normal_scale: None,
                    roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None, specular_intensity: None,
                    clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None, ior: None,
                    double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
                });
                w.set_object(1, "mirror".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            } else {
                // 空场景放一个在相机后面的极小三角形满足 build 非空几何
                w.set_geometry(1, world::Geometry {
                    positions: vec![0.0, 0.0, 50.0, 0.1, 0.0, 50.0, 0.0, 0.1, 50.0].into(),
                    normals: [0.0, 0.0, 1.0].repeat(3),
                    uvs: vec![0.0; 6],
                    indices: vec![0, 1, 2].into(),
                    groups: vec![],
                    colors: vec![],
                }).unwrap();
                w.set_material(1, desc::Material {
                    name: "m".into(), color: [0.5; 3], opacity: 1.0, metalness: 0.0, roughness: 1.0,
                    emissive: [0.0; 3], emissive_intensity: 0.0, map: None, normal_map: None, normal_scale: None,
                    roughness_map: None, metalness_map: None, ao_map: None, emissive_map: None, specular_intensity: None,
                    clearcoat: None, clearcoat_roughness: None, transmission: None, transmission_map: None, ior: None,
                    double_sided: true, alpha_test: None, transparent: false, shader: None, unlit: false, vertex_colors: false,
                });
                w.set_object(1, "back".into(), None, world::Kind::Mesh { geometry: 1, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
            }
            let cam_pos = if with_mirror { Vec3::new(-4.0, 0.0, 0.0) } else { Vec3::ZERO };
            let cam_m = Mat4::look_at_rh(cam_pos, target, up).inverse();
            let (s, r, t) = cam_m.to_scale_rotation_translation();
            w.set_object(2, "cam".into(), None, world::Kind::Camera(desc::Camera { fov: 10.0, near: 0.05, far: 100.0, exposure: desc::Exposure::Manual { ev100: 0.0 }, dof: None }), false, false).unwrap();
            w.set_transform(2, t, r, s).unwrap();
            w.set_environment(desc::Environment { sky: desc::Sky::Color { color: [0.0; 3], intensity: 1.0, sky_light_intensity: 1.0 }, fog: None, background: None, wetness: 0.0, rain: 0.0, cloud_cover: 0.0 });
            w.set_settings(world::Settings { name: "env-test".into(), preset: "cinematic".into(), overrides: Some(json!({ "native": { "maxBounces": 4, "energyCompensation": 1 } })), width: 8, height: 8, time: 0.0, camera: Some(2) });
            let mut sc = scene::build(&w, Path::new("."), &presets(), None).unwrap();
            if with_world_vol {
                sc.cycles_volumes.push(scene::GpuCyclesVolume { sigma_t_g: [0.2, 0.2, 0.2, 0.0], sigma_s_f: [0.0; 4], emission_p: [0.0; 4] });
                sc.world_volume = 0;
            }
            let mut prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
            let mut params = prep.params;
            apply_world_env(Some(&env), &mut prep, &mut params);
            params.integrator.background_transparent = (!visible) as u32;
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, params, 4, false, &mut vec![]).unwrap();
            let mid = 4 * 8 + 4;
            (f.color[mid], f.alpha[mid])
        };
        // 五向方位/仰角直视校验：-Z 黄、+X 红、-X 绿、+Y 蓝、-Y 青
        // （共享采样器 address_mode_v 保持 Repeat 以守住上游金标 sky/aerial-perspective 逐像素回归基线，故仰角取 64° 避开极点半纹素折返）
        let (c_nz, a_nz) = render_dir(Vec3::NEG_Z, Vec3::Y, true, false, false);
        assert!((c_nz[0] - 2.0).abs() < 0.05 && (c_nz[1] - 2.0).abs() < 0.05 && c_nz[2] < 0.05 && (a_nz - 1.0).abs() < 1e-4, "-Z 应见黄：{c_nz:?} a={a_nz}");
        let (c_px, _) = render_dir(Vec3::X, Vec3::Y, true, false, false);
        assert!((c_px[0] - 2.0).abs() < 0.05 && c_px[1] < 0.05 && c_px[2] < 0.05, "+X 应见红：{c_px:?}");
        let (c_nx, _) = render_dir(Vec3::NEG_X, Vec3::Y, true, false, false);
        assert!(c_nx[0] < 0.05 && (c_nx[1] - 2.0).abs() < 0.05 && c_nx[2] < 0.05, "-X 应见绿：{c_nx:?}");
        let (c_py, _) = render_dir(Vec3::new(0.0, 0.9, -0.436), Vec3::Y, true, false, false);
        assert!(c_py[0] < 0.05 && c_py[1] < 0.05 && (c_py[2] - 2.0).abs() < 0.05, "+Y 应见蓝：{c_py:?}");
        let (c_ny, _) = render_dir(Vec3::new(0.0, -0.9, -0.436), Vec3::Y, true, false, false);
        assert!(c_ny[0] < 0.05 && (c_ny[1] - 2.0).abs() < 0.05 && (c_ny[2] - 2.0).abs() < 0.05, "-Y 应见青：{c_ny:?}");

        // visibleToCamera=false：相机直视背景输出黑且 alpha=0
        let (c_inv, a_inv) = render_dir(Vec3::NEG_Z, Vec3::Y, false, false, false);
        assert_eq!(c_inv, [0.0, 0.0, 0.0], "不可见背景相机应输出黑");
        assert_eq!(a_inv, 0.0, "不可见背景相机 alpha 应为 0");

        // visibleToCamera=false 下完美镜面（roughness=0, pdf=0）仍应正常反射 +X 红环境！
        // 相机在 (-2, 0, 0) 看向 (0, 0, -2)（入射方向 (+1, 0, -1)/√2），z=-2 镜面（法线 +Z）反射方向 (+1, 0, +1)/√2 -> 改看 (-0.2, 0, -2) 更偏向 +X：
        // 相机在 (-2, 0, 0) 看 (0, 0, -2) 时 d_in=(0.707, 0, -0.707)，反射 d_out=(0.707, 0, +0.707)，d.x=0.707 > 0.7 -> 落入 +X 红色区！
        let (c_mir, a_mir) = render_dir(Vec3::new(0.0, 0.0, -2.0), Vec3::Y, false, true, false);
        assert!((c_mir[0] - 2.0).abs() < 0.1 && c_mir[1] < 0.1 && c_mir[2] < 0.1 && (a_mir - 1.0).abs() < 1e-4, "visibleToCamera=false 下完美镜面须正常反射 world.env：{c_mir:?} a={a_mir}");

        // world.env 与 world.volume 共存不崩溃且有限
        let (c_vol, _) = render_dir(Vec3::NEG_Z, Vec3::Y, true, false, true);
        assert!(c_vol.iter().all(|x| x.is_finite() && *x >= 0.0), "world.env + world.volume 共存应有限非负：{c_vol:?}");
    }

    #[test]
    fn name_rules() {
        assert!(entity_name_ok("kit.arm_L.bolt2") && !entity_name_ok("kit-arm") && !entity_name_ok("kit..a") && !entity_name_ok(""));
        assert!(link_ok("kit.*") && link_ok("kit.a") && !link_ok("kit*") && !link_ok("*"));
        assert!(link_matches("kit.*", "kit.a") && !link_matches("kit.*", "kit") && !link_matches("kit", "kit.a"));
        assert!(id_ok("pack:a-b1@2") && !id_ok("pack:A@1") && !id_ok("pack:a@0") && !id_ok("a@1"));
        assert!(ext_key_ok("chassis.note") && !ext_key_ok("scene"));
        assert_eq!(exit_code(BAD_VALUE), 4);
        assert_eq!(exit_code(BAD_ARGUMENT), 2);
    }
}
