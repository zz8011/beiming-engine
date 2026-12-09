// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT
//! 北冥：材质节点图编译器。把一个材质的节点图编成一段 WGSL（一个函数体），内核按材质号调它，改出材质输入值
//! （shader.wgsl 的 `ShaderInputs`）。节点怎么编全在能力表 `../../node-caps.json` 里：每种节点的选项、输入、输出与
//! 调哪个 WGSL 函数（`../../shaders/svm.wgsl`，照 Cycles 移植）。这里只做读入、校验、定次序、换类型、填模板。
//!
//! 节点图的表示（场景包契约 3.5「节点图」，材质上的可选字段 `graph`）：
//! ```json
//! { "nodes": [ { "id": "n", "type": "math", "operation": "multiply_add", "clamp": false,
//!                "inputs": { "a": { "node": "m", "output": "result" }, "b": 0.14, "c": 0.26 } } ],
//!   "outputs": { "roughness": { "node": "n", "output": "value" } } }
//! ```
//! 节点的选项与输入必须写全（不靠缺省值）；输入是常数（浮点写数，颜色与向量写三个数）或连线。`outputs` 的键是材质参数名。
//!
//! 确定性：同一张图编出来的文本逐字节相同，并且与节点在数组里的次序、节点的 `id` 起什么名字无关。次序只由输出
//! （按名字排）与每个节点的输入（按名字排）决定：从输出出发深度优先，先输入后自己。变量按这个次序编号。
//! 没连到任何输出的节点不进代码，但照样校验：图里出现不支持的节点就报错，不看它有没有连上。
//!
//! 报错：表里没有的节点类型 `contract.unknown-node`；表里登记为不支持的节点、选项取值、输出 `contract.unsupported-input`；
//! 结构不对 `contract.bad-value` 或 `contract.unknown-key`。说明里写材质名与节点的 `id`。
//!
//! 凹凸（照 Cycles 建图时的做法）：凹凸节点的高度要在着色点与偏一点的两处（`NODE_BUMP_OFFSET_DX`、`_DY`）各算一遍。能力表里
//! 标了 `position` 的节点（坐标节点）的值随偏移变，它的 emit 里 `{bump_offset}`、`{bump_filter_width}` 换成这一遍的偏移与
//! 凹凸节点的滤波宽度；连到这种节点上的节点跟着各算一遍，别的节点三遍共用一个变量。凹凸节点的 `bump` 写着哪个输入是高度
//! （emit 里 `{高度}`、`{高度_dx}`、`{高度_dy}` 是三遍的值）、哪个输入是滤波宽度。高度里又接凹凸的不支持。
//! 输入的定义写成带 `type` 与 `constantOnly`（原因）的对象时，这个输入只收常数，接线报 `contract.unsupported-input`；凹凸的滤波宽度就是这样。
//! 再带 `max` 时常数不得大于它，大了同样报 `contract.unsupported-input`（波纹扭曲的细节：倍频数在编译时定上限）；
//! 带 `min` 时常数不得小于它，小了报 `contract.bad-value`（标了 `legacyBelowMin` 的输入为旧场景包留兼容，导出器照下限拒，核心读旧包不拒、着色器照旧版算）。

use crate::pack::{PackError, BAD_VALUE, UNKNOWN_KEY, UNKNOWN_NODE, UNSUPPORTED};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// 能力表原文（`beiming/sources/core/node-caps.json`）。
pub const CAPS: &str = include_str!("../../node-caps.json");

type R<T> = Result<T, PackError>;

fn fail(code: &'static str, at: &str, message: impl Into<String>) -> PackError {
    PackError { code, at: at.to_string(), message: message.into() }
}

/// 一个输入：常数或连线。
#[derive(Clone, Debug, PartialEq)]
pub enum Input {
    Float(f64),
    Vec3([f64; 3]),
    Link { node: String, output: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    pub id: String,
    pub kind: String,
    /// 节点对象里除 `id`、`type`、`inputs` 之外的键。
    pub options: BTreeMap<String, Value>,
    pub inputs: BTreeMap<String, Input>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub outputs: BTreeMap<String, Input>,
}

fn object<'a>(v: &'a Value, at: &str) -> R<&'a Map<String, Value>> {
    v.as_object().ok_or_else(|| fail(BAD_VALUE, at, "必须是对象"))
}

fn text(v: Option<&Value>, at: &str) -> R<String> {
    match v.and_then(Value::as_str) {
        Some(s) if !s.is_empty() => Ok(s.to_string()),
        _ => Err(fail(BAD_VALUE, at, "必须是不空的字符串")),
    }
}

fn input(v: &Value, at: &str) -> R<Input> {
    let num = |x: &Value, at: &str| x.as_f64().filter(|f| (*f as f32).is_finite()).ok_or_else(|| fail(BAD_VALUE, at, "必须是有限的数"));
    match v {
        Value::Number(_) => Ok(Input::Float(num(v, at)?)),
        Value::Array(a) if a.len() == 3 => Ok(Input::Vec3([num(&a[0], at)?, num(&a[1], at)?, num(&a[2], at)?])),
        Value::Object(o) => {
            if let Some(k) = o.keys().find(|k| !matches!(k.as_str(), "node" | "output")) {
                return Err(fail(UNKNOWN_KEY, &format!("{at}.{k}"), "连线只有 node 与 output 两个键"));
            }
            Ok(Input::Link { node: text(o.get("node"), &format!("{at}.node"))?, output: text(o.get("output"), &format!("{at}.output"))? })
        }
        _ => Err(fail(BAD_VALUE, at, "输入必须是一个数、三个数的数组，或 { node, output } 连线")),
    }
}

impl Graph {
    /// 读一张节点图：只查结构，不查节点类型（那是 `compile` 的事）。`at` 是这张图在包里的路径。
    pub fn parse(v: &Value, at: &str) -> R<Graph> {
        let o = object(v, at)?;
        if let Some(k) = o.keys().find(|k| !matches!(k.as_str(), "nodes" | "outputs")) {
            return Err(fail(UNKNOWN_KEY, &format!("{at}.{k}"), "节点图只有 nodes 与 outputs 两个键"));
        }
        let mut g = Graph::default();
        let nodes = o.get("nodes").and_then(Value::as_array).ok_or_else(|| fail(BAD_VALUE, &format!("{at}.nodes"), "必须是数组"))?;
        let mut ids = std::collections::BTreeSet::new();
        for (i, n) in nodes.iter().enumerate() {
            let nat = format!("{at}.nodes[{i}]");
            let n = object(n, &nat)?;
            let mut node = Node { id: text(n.get("id"), &format!("{nat}.id"))?, kind: text(n.get("type"), &format!("{nat}.type"))?, options: BTreeMap::new(), inputs: BTreeMap::new() };
            if !n.contains_key("inputs") {
                return Err(fail(BAD_VALUE, &format!("{nat}.inputs"), "必须有 inputs（没有输入的节点写空对象）"));
            }
            for (k, v) in n {
                match k.as_str() {
                    "id" | "type" => {}
                    "inputs" => {
                        for (name, v) in object(v, &format!("{nat}.inputs"))? {
                            node.inputs.insert(name.clone(), input(v, &format!("{nat}.inputs.{name}"))?);
                        }
                    }
                    _ => {
                        node.options.insert(k.clone(), v.clone());
                    }
                }
            }
            if !ids.insert(node.id.clone()) {
                return Err(fail(BAD_VALUE, &format!("{nat}.id"), format!("节点 id {:?} 重复", node.id)));
            }
            g.nodes.push(node);
        }
        let outs = o.get("outputs").ok_or_else(|| fail(BAD_VALUE, &format!("{at}.outputs"), "必须有 outputs"))?;
        for (name, v) in object(outs, &format!("{at}.outputs"))? {
            let oat = format!("{at}.outputs.{name}");
            match input(v, &oat)? {
                l @ Input::Link { .. } => g.outputs.insert(name.clone(), l),
                _ => return Err(fail(BAD_VALUE, &oat, "输出必须是连线；常数写在材质参数里")),
            };
        }
        if g.outputs.is_empty() {
            return Err(fail(BAD_VALUE, &format!("{at}.outputs"), "至少接一个输出"));
        }
        Ok(g)
    }
}

/// 一遍求值的凹凸偏移：0 是着色点本身（`NODE_BUMP_OFFSET_CENTER`），1、2 是偏 dx、dy，带凹凸节点滤波宽度的字面量。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Pass {
    offset: u32,
    filter_width: String,
}

impl Pass {
    fn center() -> Pass {
        Pass { offset: 0, filter_width: lit(0.0) }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Ty {
    Float,
    Vector,
    Color,
    Closure,
}

/// 类型：输出的 `type`，或输入的定义（写类型名，或带 `type` 的对象，见 `constant_only`）。
fn ty(v: &Value) -> Ty {
    match v.get("type").unwrap_or(v).as_str() {
        Some("float") => Ty::Float,
        Some("vector") => Ty::Vector,
        Some("color") => Ty::Color,
        Some("closure") => Ty::Closure,
        other => panic!("能力表里的类型 {other:?} 不认识"),
    }
}

/// f32 的字面量：最短的、读回来是同一个数的十进制写法。
fn lit(x: f64) -> String {
    let f = x as f32;
    assert!(f.is_finite(), "lit 收到超出单精度有限范围的数 {x}");
    let s = format!("{f:?}");
    if s.starts_with('-') { format!("({s})") } else { s }
}

/// 色带的色标（选项写法 `elements: [lo, hi]`，个数在 `lo..=hi` 之间，最大 16）：每项 `{ position, color }`，
/// 位置在 0 到 1 之间、单调不减（允许重合），颜色三个有限单精度数。
/// 恰好 2 个色标时保留既有紧凑格式「p0, vec3f(...), p1, vec3f(...)」（供 `svm_rgb_ramp_linear2`，旧图逐字节不变）；
/// 3..=hi 个色标时填 `hi` 个 `vec4f(r, g, b, position)`（不足 `hi` 个时末尾以最后一个色标补齐，供 `svm_rgb_ramp_linear16`，
/// 与 Blender `BKE_colorband_evaluate` 逐位等价）。
fn elements(v: &Value, lo: usize, hi: usize, at: &str) -> R<String> {
    let a = v.as_array().ok_or_else(|| fail(BAD_VALUE, at, "必须是数组"))?;
    if a.len() < lo || a.len() > hi {
        return Err(fail(UNSUPPORTED, at, format!("{} 个色标核心还不支持，只支持 {lo} 到 {hi} 个", a.len())));
    }
    let mut stops = Vec::with_capacity(a.len());
    let mut last = 0.0;
    for (k, e) in a.iter().enumerate() {
        let eat = format!("{at}[{k}]");
        let o = object(e, &eat)?;
        if let Some(key) = o.keys().find(|k| !matches!(k.as_str(), "position" | "color")) {
            return Err(fail(UNKNOWN_KEY, &format!("{eat}.{key}"), "色标只有 position 与 color 两个键"));
        }
        let p = o
            .get("position")
            .and_then(Value::as_f64)
            .filter(|p| p.is_finite() && (*p as f32).is_finite() && (last..=1.0).contains(p))
            .ok_or_else(|| fail(BAD_VALUE, &format!("{eat}.position"), "必须是 0 到 1 之间、不小于前一个色标的有限数"))?;
        let Ok(Input::Vec3(c)) = o.get("color").ok_or_else(|| fail(BAD_VALUE, &format!("{eat}.color"), "必须有 color")).and_then(|c| input(c, &format!("{eat}.color"))) else {
            return Err(fail(BAD_VALUE, &format!("{eat}.color"), "必须是三个有限的数"));
        };
        last = p;
        stops.push((p, c));
    }
    if stops.len() == 2 {
        return Ok(stops
            .iter()
            .map(|(p, c)| format!("{}, vec3f({}, {}, {})", lit(*p), lit(c[0]), lit(c[1]), lit(c[2])))
            .collect::<Vec<_>>()
            .join(", "));
    }
    let mut parts: Vec<String> = stops
        .iter()
        .map(|(p, c)| format!("vec4f({}, {}, {}, {})", lit(c[0]), lit(c[1]), lit(c[2]), lit(*p)))
        .collect();
    let tail = parts.last().expect("lo >= 2 保证至少有一个色标").clone();
    while parts.len() < hi {
        parts.push(tail.clone());
    }
    Ok(parts.join(", "))
}

/// 把 `from` 类型的表达式换成 `to` 类型，照 Cycles 连线时自动插的转换节点（kernel/svm/convert.h）：浮点到向量或颜色
/// 是三个分量都取它；颜色到浮点取亮度；向量到浮点取三个分量的平均；颜色与向量互换不动。
fn convert(expr: String, from: Ty, to: Ty) -> String {
    match (from, to) {
        (Ty::Float, Ty::Vector | Ty::Color) => format!("vec3f({expr})"),
        (Ty::Color, Ty::Float) => format!("svm_convert_color_to_float({expr})"),
        (Ty::Vector, Ty::Float) => format!("average({expr})"),
        _ => expr,
    }
}

/// 材质输入值的哪个字段、怎么夹：照 Cycles 的原理化 BSDF 读输入时的做法（kernel/svm/closure.h 的 svm_node_closure_bsdf：
/// 金属度、粗糙度与各向异性 saturatef，高光等级不小于 0（427 行），旋转不夹（315 行），法线 safe_normalize_fallback 到着色法线，
/// 切线原样（310-311 行 stack_load_float3，不单位化：闭包求值时与法线叉乘取正交基）；底色不小于 0 是 `ShaderInputs` 的约定）。
fn assign(output: &str, expr: &str) -> String {
    match output {
        "baseColor" => format!("o.base_color = max({expr}, vec3f(0.0));"),
        "metallic" => format!("o.metallic = min(max({expr}, 0.0), 1.0);"),
        "roughness" => format!("o.roughness = min(max({expr}, 0.0), 1.0);"),
        "normal" => format!("o.N = safe_normalize_fallback({expr}, (*sd).N);"),
        "specularIorLevel" => format!("o.specular_ior_level = max({expr}, 0.0);"),
        "anisotropic" => format!("o.anisotropic = min(max({expr}, 0.0), 1.0);"),
        "anisotropicRotation" => format!("o.anisotropic_rotation = {expr};"),
        "tangent" => format!("o.T = {expr};"),
        "ior" => format!("o.ior = max({expr}, 1e-5);"),
        "transmissionWeight" => format!("o.transmission_weight = min(max({expr}, 0.0), 1.0);"),
        "specularTint" => format!("o.specular_tint = max({expr}, vec3f(0.0));"),
        "subsurfaceWeight" => format!("o.subsurface_weight = min(max({expr}, 0.0), 1.0);"),
        "subsurfaceIor" => format!("o.subsurface_ior = max({expr}, 1e-5);"),
        "subsurfaceAnisotropy" => format!("o.subsurface_anisotropy = min(max({expr}, -1.0), 1.0);"),
        "color" => format!("o.base_color = max({expr}, vec3f(0.0));"),
        other => panic!("能力表里登记为支持的输出 {other} 没有写法"),
    }
}

struct Compiler<'a> {
    caps: &'a Map<String, Value>,
    graph: &'a Graph,
    material: &'a str,
    at: &'a str,
    /// 阴影精简模式：跳过二次光线节点（`bevel` 回退 `(*sd).N`，`ambient_occlusion` 回退 `1.0`）。
    shadow_mode: bool,
    /// 每个节点校验过的选项，换成了模板里要填的文本。
    options: Vec<BTreeMap<String, String>>,
    /// （节点下标，输出名，哪一遍）→ 变量名。
    done: BTreeMap<(usize, String, Pass), String>,
    /// 每个节点的值随不随凹凸偏移变（标了 `position` 的节点与连到它上面的节点）；`analyse` 填。
    moves: Vec<Option<bool>>,
    lines: Vec<String>,
    lines_bytes: usize,
    max_bytes: usize,
}

impl<'a> Compiler<'a> {
    fn spec(&self, i: usize) -> &'a Map<String, Value> {
        self.caps[&self.graph.nodes[i].kind].as_object().expect("能力表的节点是对象")
    }

    fn who(&self, i: usize) -> String {
        let n = &self.graph.nodes[i];
        format!("材质 {} 的节点 {}（{}）", self.material, n.id, n.kind)
    }

    /// 校验第 i 个节点的类型、选项、输入的名字与常数的类型；选项换成模板文本。
    fn check(&mut self, i: usize) -> R<()> {
        let (graph, caps) = (self.graph, self.caps);
        let n = &graph.nodes[i];
        let nat = format!("{}.nodes[{i}]", self.at);
        let Some(spec) = caps.get(&n.kind).and_then(Value::as_object) else {
            return Err(fail(UNKNOWN_NODE, &format!("{nat}.type"), format!("{} 不在节点能力表里", self.who(i))));
        };
        if spec["status"] != "supported" {
            return Err(fail(UNSUPPORTED, &format!("{nat}.type"), format!("{} 核心还不支持：{}", self.who(i), spec["reason"].as_str().unwrap_or(""))));
        }
        let empty = Map::new();
        let opts = spec.get("options").and_then(Value::as_object).unwrap_or(&empty);
        if let Some(k) = n.options.keys().find(|k| !opts.contains_key(*k)) {
            return Err(fail(UNKNOWN_KEY, &format!("{nat}.{k}"), format!("{} 没有这个选项", self.who(i))));
        }
        let mut filled = BTreeMap::new();
        for (name, o) in opts {
            let oat = format!("{nat}.{name}");
            let v = n.options.get(name).ok_or_else(|| fail(BAD_VALUE, &oat, format!("{} 少了选项 {name}", self.who(i))))?;
            let unsupported = |what: String| fail(UNSUPPORTED, &oat, format!("{}的 {name} = {what} 核心还不支持", self.who(i)));
            let text = if let Some(e) = o.get("enum").and_then(Value::as_object) {
                let s = v.as_str().ok_or_else(|| fail(BAD_VALUE, &oat, "必须是字符串"))?;
                match e.get(s) {
                    Some(code) => code.to_string(),
                    None if o.get("unsupported").and_then(Value::as_array).is_some_and(|u| u.iter().any(|x| x == s)) => return Err(unsupported(s.to_string())),
                    None => return Err(fail(BAD_VALUE, &oat, format!("{}的 {name} 没有 {s:?} 这个取值", self.who(i)))),
                }
            } else if let Some(range) = o.get("elements").and_then(Value::as_array) {
                let lo = range[0].as_u64().expect("能力表的 elements 下限是整数") as usize;
                let hi = range[1].as_u64().expect("能力表的 elements 上限是整数") as usize;
                elements(v, lo, hi, &oat)?
            } else if let Some(allowed) = o.get("bool").and_then(Value::as_array) {
                let b = v.as_bool().ok_or_else(|| fail(BAD_VALUE, &oat, "必须是布尔"))?;
                if !allowed.iter().any(|x| x == b) {
                    return Err(unsupported(b.to_string()));
                }
                b.to_string()
            } else {
                let r = o["int"].as_array().expect("能力表的选项是 enum、bool、int 或 elements");
                let (Some(lo), Some(hi)) = (r.first().and_then(Value::as_u64), r.get(1).and_then(Value::as_u64)) else {
                    return Err(fail(BAD_VALUE, &oat, "能力表的 int 范围不是两个整数".to_string()));
                };
                let k = v.as_u64().filter(|k| lo <= *k && *k <= hi);
                k.ok_or_else(|| fail(BAD_VALUE, &oat, format!("必须是 {} 到 {} 的整数", r[0], r[1])))?.to_string()
            };
            filled.insert(name.clone(), text);
        }
        let ins = spec["inputs"].as_object().expect("能力表的 inputs 是对象");
        if let Some(k) = n.inputs.keys().find(|k| !ins.contains_key(*k)) {
            return Err(fail(UNKNOWN_KEY, &format!("{nat}.inputs.{k}"), format!("{} 没有这个输入", self.who(i))));
        }
        for (name, t) in ins {
            let iat = format!("{nat}.inputs.{name}");
            let optional = t.get("optional").and_then(Value::as_bool).unwrap_or(false);
            match (n.inputs.get(name), ty(t)) {
                (None, _) if optional => {}
                (None, _) => return Err(fail(BAD_VALUE, &iat, format!("{} 少了输入 {name}", self.who(i)))),
                (Some(Input::Float(_) | Input::Vec3(_)), Ty::Closure) => return Err(fail(BAD_VALUE, &iat, "闭包输入必须连线或省略，不能写常数")),
                (Some(Input::Link { .. }), _) if t.get("constantOnly").is_some() => return Err(fail(UNSUPPORTED, &iat, format!("{}的 {name} 接线核心还不支持：{}", self.who(i), t["constantOnly"].as_str().unwrap_or("只收常数")))),
                (Some(Input::Float(x)), _) if t.get("max").and_then(Value::as_f64).is_some_and(|m| *x > m) => return Err(fail(UNSUPPORTED, &iat, format!("{}的 {name} = {x} 超过核心的上限 {}", self.who(i), t["max"]))),
                // 下限：低于它的常数拒；登记了 legacyBelowMin 的输入（波纹的细节）旧场景包里写过低于下限的值，不拒，着色器照旧版算
                (Some(Input::Float(x)), _) if t.get("min").and_then(Value::as_f64).is_some_and(|m| *x < m) && t.get("legacyBelowMin").is_none() => return Err(fail(BAD_VALUE, &iat, format!("{}的 {name} = {x} 低于下限 {}", self.who(i), t["min"]))),
                (Some(Input::Float(_)), Ty::Vector | Ty::Color) => return Err(fail(BAD_VALUE, &iat, "这个输入的常数要写三个数")),
                (Some(Input::Vec3(_)), Ty::Float) => return Err(fail(BAD_VALUE, &iat, "这个输入的常数要写一个数")),
                _ => {}
            }
        }
        // 校验闭包自发光常量乘积（对齐 util.wgsl:709 `max(color, 0) * max(strength, 0)` 的 f32 运算顺序），防运行时溢出 Inf 清黑样本
        match n.kind.as_str() {
            "emission" => check_const_emission_product(n.inputs.get("color"), n.inputs.get("strength"), &format!("{nat}.inputs.color"), &self.who(i))?,
            "principled_bsdf" => check_const_emission_product(n.inputs.get("emissionColor"), n.inputs.get("emissionStrength"), &format!("{nat}.inputs.emissionColor"), &self.who(i))?,
            _ => {}
        }
        self.options.push(filled);
        Ok(())
    }

    /// 校验全图所有节点、连线存在性与闭包/值端口严格隔离，再做环路与深度分析。
    fn validate_all(&mut self, max_depth: usize) -> R<()> {
        for i in 0..self.graph.nodes.len() {
            self.check(i)?;
        }
        for (i, n) in self.graph.nodes.iter().enumerate() {
            for (name, v) in &n.inputs {
                if let Input::Link { node, output } = v {
                    let lat = format!("{}.nodes[{i}].inputs.{name}", self.at);
                    let (_, from_ty) = self.target(node, output, &lat)?;
                    let to_ty = ty(&self.spec(i)["inputs"][name]);
                    if (from_ty == Ty::Closure) != (to_ty == Ty::Closure) {
                        return Err(fail(BAD_VALUE, &lat, format!("{} 的输入 {name} 不可在闭包端口与值端口间互连", self.who(i))));
                    }
                }
            }
        }
        self.analyse(max_depth)
    }

    /// 一条连线指向的（节点下标，输出的类型）。
    fn target(&self, node: &str, output: &str, at: &str) -> R<(usize, Ty)> {
        let i = self.graph.nodes.iter().position(|n| n.id == node).ok_or_else(|| fail(BAD_VALUE, at, format!("材质 {} 里没有节点 {node:?}", self.material)))?;
        let out = self.spec(i)["outputs"].get(output).ok_or_else(|| fail(BAD_VALUE, at, format!("{} 没有输出 {output:?}", self.who(i))))?;
        Ok((i, ty(&out["type"])))
    }

    /// 第 i 个节点的连线：（输入名，连过去的节点下标，输出名，那个输出的类型），按输入名排。
    fn links(&self, i: usize) -> Vec<(String, usize, String, Ty)> {
        self.graph.nodes[i].inputs.iter().filter_map(|(name, v)| match v {
            Input::Link { node, output } => {
                let (j, t) = self.target(node, output, "").expect("compile 先查过每条连线");
                Some((name.clone(), j, output.clone(), t))
            }
            _ => None,
        }).collect()
    }

    /// 不靠调用栈的深度优先：每个节点的值随不随凹凸偏移变（`moves`），与它上游最长的连线链有几个节点（深度）；
    /// 顺带查环（从任何节点出发都查，没连到输出的环也算）与深度上限。
    fn analyse(&mut self, max_depth: usize) -> R<()> {
        let n = self.graph.nodes.len();
        let mut depth = vec![0usize; n];
        // 0 没走过，1 正在走（在栈上），2 走完
        let mut state = vec![0u8; n];
        for root in 0..n {
            if state[root] != 0 {
                continue;
            }
            let mut stack = vec![(root, 0usize)];
            state[root] = 1;
            while let Some(&mut (i, ref mut k)) = stack.last_mut() {
                let links = self.links(i);
                if let Some((name, j, _, _)) = links.get(*k) {
                    *k += 1;
                    match state[*j] {
                        0 => {
                            state[*j] = 1;
                            stack.push((*j, 0));
                        }
                        1 => return Err(fail(BAD_VALUE, &format!("{}.nodes[{i}].inputs.{name}", self.at), format!("{} 在一个环上", self.who(*j)))),
                        _ => {}
                    }
                    continue;
                }
                let mut m = self.spec(i).get("position").is_some_and(|p| p == true);
                let mut d = 0;
                for (_, j, _, _) in &links {
                    m |= self.moves[*j] == Some(true);
                    d = d.max(depth[*j]);
                }
                depth[i] = d + 1;
                if depth[i] > max_depth {
                    return Err(fail(UNSUPPORTED, &format!("{}.nodes[{i}]", self.at), format!("材质 {} 的节点图里连线链超过 {max_depth} 个节点（到节点 {} 为止），核心不收这么深的图", self.material, self.graph.nodes[i].id)));
                }
                self.moves[i] = Some(m);
                state[i] = 2;
                stack.pop();
            }
        }
        // 直接检查每个凹凸节点 height 输入的整条上游依赖链，禁止出现任何凹凸节点（含常量高度 Bump 经中间节点中转）
        for i in 0..n {
            let Some(hname) = self.spec(i).get("bump").and_then(|b| b["height"].as_str()) else { continue };
            let Some(Input::Link { node, output }) = self.graph.nodes[i].inputs.get(hname) else { continue };
            let (start, _) = self.target(node, output, "").expect("validate_all 先查过每条连线");
            let mut seen = vec![false; n];
            let mut work = vec![start];
            seen[start] = true;
            while let Some(u) = work.pop() {
                if self.spec(u).get("bump").is_some() {
                    return Err(fail(UNSUPPORTED, &format!("{}.nodes[{i}].inputs.{hname}", self.at), format!("{} 接在另一个凹凸节点的高度上，核心还不支持", self.who(u))));
                }
                for (_, prev, _, _) in self.links(u) {
                    if !seen[prev] {
                        seen[prev] = true;
                        work.push(prev);
                    }
                }
            }
        }
        Ok(())
    }

    /// 求一个输出在这一遍里的值，返回放它的变量名。次序与写法同递归的定义：先求这个节点的各个输入（按名字排；凹凸的高度
    /// 依次求着色点、偏 dx、偏 dy 三遍），再写自己的一行；值不随凹凸偏移变的节点只在着色点那一遍求，求过的直接取变量。
    /// 用一个显式的栈代替递归，图多深都不占调用栈。
    fn eval(&mut self, root: usize, output: &str, at: &str) -> R<String> {
        /// 一个还没写出的节点：要填的模板，与还没填的输入（占位，输入名，这一遍，输入的类型），从前往后填。
        struct Frame {
            key: (usize, String, Pass),
            emit: String,
            todo: Vec<(String, String, Pass, Ty)>,
            k: usize,
        }
        let mut stack: Vec<Frame> = vec![];
        let mut result: Option<(String, Ty)> = None;
        let mut want = Some((root, output.to_string(), Pass::center(), at.to_string()));
        loop {
            // 要一个输出的值：求过就直接给，没求过就开一帧
            if let Some((i, output, pass, at)) = want.take() {
                let pass = if self.moves[i] == Some(true) { pass } else { Pass::center() };
                let t = ty(&self.spec(i)["outputs"][&output]["type"]);
                let key = (i, output.clone(), pass.clone());
                if let Some(var) = self.done.get(&key) {
                    result = Some((var.clone(), t));
                } else {
                    let spec = self.spec(i);
                    let bump = spec.get("bump");
                    if bump.is_some() && pass.offset != 0 {
                        return Err(fail(UNSUPPORTED, &at, format!("{} 接在另一个凹凸节点的高度上，核心还不支持", self.who(i))));
                    }
                    let mut emit = if self.shadow_mode && self.graph.nodes[i].kind == "bevel" {
                        "(*sd).N".to_string()
                    } else if self.shadow_mode && self.graph.nodes[i].kind == "ambient_occlusion" {
                        "1.0".to_string()
                    } else if self.graph.nodes[i].kind == "rgb_ramp"
                        && self.graph.nodes[i].options.get("elements").and_then(Value::as_array).is_some_and(|a| a.len() == 2)
                    {
                        "svm_rgb_ramp_linear2({fac}, {elements})".to_string()
                    } else {
                        spec["outputs"][&output]["emit"].as_str().expect("能力表的输出有 emit").to_string()
                    };
                    for (name, text) in &self.options[i] {
                        emit = emit.replace(&format!("{{{name}}}"), text);
                    }
                    emit = emit.replace("{bump_offset}", &pass.offset.to_string()).replace("{bump_filter_width}", &pass.filter_width);
                    let mut todo = vec![];
                    let Some(ins) = spec["inputs"].as_object() else {
                        return Err(fail(UNSUPPORTED, &at, "能力表的 inputs 不是对象".to_string()));
                    };
                    for (name, t) in ins {
                        if !emit.contains(&format!("{{{name}}}")) {
                            continue;
                        }
                        todo.push((format!("{{{name}}}"), name.clone(), pass.clone(), ty(t)));
                        // 凹凸节点的高度：再求偏 dx、dy 的两遍，偏的量是滤波宽度（check 保证它是常数）
                        if let Some(b) = bump.filter(|b| b["height"] == name.as_str()) {
                            let Some(fw_name) = b["filterWidth"].as_str() else {
                                return Err(fail(UNSUPPORTED, &at, "能力表的 bump.filterWidth 不是字符串".to_string()));
                            };
                            let Input::Float(fw) = self.graph.nodes[i].inputs[fw_name] else { unreachable!("check 只收常数的滤波宽度") };
                            for (offset, suffix) in [(1, "dx"), (2, "dy")] {
                                todo.push((format!("{{{name}_{suffix}}}"), name.clone(), Pass { offset, filter_width: lit(fw) }, ty(t)));
                            }
                        }
                    }
                    stack.push(Frame { key, emit, todo, k: 0 });
                }
            }
            let Some(f) = stack.last_mut() else { break };
            // 上一个要的值回来了：填进当前帧等着的那个占位
            if let Some((var, from)) = result.take() {
                let (placeholder, _, _, t) = &f.todo[f.k];
                f.emit = f.emit.replace(placeholder.as_str(), &convert(var, from, *t));
                f.k += 1;
            }
            // 填常数，遇到连线就去要它的值；可选输入未提供时按能力表缺省表达展开
            while f.k < f.todo.len() {
                let (placeholder, name, pass, _) = f.todo[f.k].clone();
                let i = f.key.0;
                match self.graph.nodes[i].inputs.get(&name) {
                    None => {
                        let def = if self.spec(i)["inputs"][&name].get("worldNormal").is_some() {
                            "(*sd).N"
                        } else {
                            unreachable!("可选输入缺省值未登记：{name}")
                        };
                        f.emit = f.emit.replace(&placeholder, def);
                    }
                    Some(Input::Float(x)) => f.emit = f.emit.replace(&placeholder, &lit(*x)),
                    Some(Input::Vec3(v)) => f.emit = f.emit.replace(&placeholder, &format!("vec3f({}, {}, {})", lit(v[0]), lit(v[1]), lit(v[2]))),
                    Some(Input::Link { node, output }) => {
                        let (j, _) = self.target(node, output, "").expect("compile 先查过每条连线");
                        want = Some((j, output.clone(), pass, format!("{}.nodes[{i}].inputs.{name}", self.at)));
                        break;
                    }
                }
                f.k += 1;
            }
            if want.is_some() {
                continue;
            }
            // 输入都填好了：写这一行
            let Some(f) = stack.pop() else { break };
            let var = format!("v{}", self.lines.len());
            let line = format!("let {var} = {};", f.emit);
            self.lines_bytes = self.lines_bytes.saturating_add(line.len() + 1);
            if self.lines_bytes > self.max_bytes {
                return Err(fail(UNSUPPORTED, self.at, format!("材质 {} 的节点图编出超过 {} 字节的着色代码，核心只收不超过 {} 字节", self.material, self.max_bytes, self.max_bytes)));
            }
            self.lines.push(line);
            let t = ty(&self.spec(f.key.0)["outputs"][&f.key.1]["type"]);
            self.done.insert(f.key, var.clone());
            result = Some((var, t));
            if stack.is_empty() {
                break;
            }
        }
        Ok(result.expect("根节点写出了一行，或本来就求过").0)
    }

    /// 求值某个节点的单个值输入并转换到目标类型 `to_ty`；若该可选输入缺失则使用 `default_expr`。
    fn eval_input(&mut self, i: usize, name: &str, to_ty: Ty, default_expr: Option<&str>) -> R<String> {
        let iat = format!("{}.nodes[{i}].inputs.{name}", self.at);
        match self.graph.nodes[i].inputs.get(name) {
            None => Ok(default_expr.expect("必选输入已在 check 中校验").to_string()),
            Some(Input::Float(x)) => Ok(convert(lit(*x), Ty::Float, to_ty)),
            Some(Input::Vec3(v)) => Ok(convert(format!("vec3f({}, {}, {})", lit(v[0]), lit(v[1]), lit(v[2])), Ty::Vector, to_ty)),
            Some(Input::Link { node, output }) => {
                let (j, from_ty) = self.target(node, output, &iat)?;
                let var = self.eval(j, output, &iat)?;
                Ok(convert(var, from_ty, to_ty))
            }
        }
    }
}

/// 值节点图编译上下文（供静态次表面半径/缩放与静态自发光色/强度回退）。
#[derive(Clone, Copy, Debug)]
pub struct ValueGraphContext {
    pub is_emission: bool,
    pub static_radius: [f64; 3],
    pub static_scale: f64,
    pub static_emission_color: [f64; 3],
    pub static_emission_strength: f64,
}

impl Default for ValueGraphContext {
    fn default() -> Self {
        Self {
            is_emission: false,
            static_radius: [1.0, 0.2, 0.1],
            static_scale: 0.005,
            static_emission_color: [1.0, 1.0, 1.0],
            static_emission_strength: 0.0,
        }
    }
}

/// 多闭包组合图（`closure: "graph"`）的编译产物与静态特性摘要。
#[derive(Clone, Debug, PartialEq)]
pub struct CompiledClosureGraph {
    pub closure_body: String,
    pub shadow_body: Option<String>,
    pub has_emission: bool,
    pub has_transparent: bool,
    pub has_cycles_transmission: bool,
    pub has_anisotropic: bool,
    pub worst_slots: u32,
}

/// 闭包子树静态分析结果：分别追踪相机路径与非相机路径的最坏闭包槽数（薄壁光滑透射仅在非相机路径转入共享透明槽，绝不重复计槽）。
#[derive(Clone, Copy, Debug, Default)]
struct ClosureStats {
    cam_non_trans_slots: u32,
    cam_has_transparent: bool,
    /// 非相机路径下，该子树不向共享透明累加器写入时的最大非透明槽数。
    noncam_no_tr_slots: u32,
    /// 非相机路径下，该子树至少有一个叶节点写入共享透明累加器时的最大非透明槽数（不含共享透明槽本身）。
    noncam_with_tr_slots: Option<u32>,
    has_emission: bool,
    has_transmission: bool,
    has_anisotropic: bool,
    has_shadow_trans: bool,
    has_effect: bool,
    /// 可静态确定的自发光与透明累加下界，用于检查 `add_closure` 常量叠加是否溢出 `f32::INFINITY`。
    static_emission: [f32; 3],
    static_transparent: [f32; 3],
}

impl ClosureStats {
    fn has_transparent_slot(&self) -> bool {
        self.cam_has_transparent || self.noncam_with_tr_slots.is_some()
    }

    fn worst_slots(&self) -> u32 {
        let cam = self.cam_non_trans_slots.saturating_add(u32::from(self.cam_has_transparent));
        let noncam_tr = self.noncam_with_tr_slots.map_or(0, |s| s.saturating_add(1));
        cam.max(self.noncam_no_tr_slots).max(noncam_tr)
    }

    fn combine_noncam_with_tr(a: &Self, b: &Self) -> Option<u32> {
        let mut best: Option<u32> = None;
        for cand in [
            a.noncam_with_tr_slots.map(|x| x.saturating_add(b.noncam_no_tr_slots)),
            b.noncam_with_tr_slots.map(|y| a.noncam_no_tr_slots.saturating_add(y)),
            a.noncam_with_tr_slots.zip(b.noncam_with_tr_slots).map(|(x, y)| x.saturating_add(y)),
        ]
        .into_iter()
        .flatten()
        {
            best = Some(best.map_or(cand, |cur| cur.max(cand)));
        }
        best
    }
}

fn input_const_f32(inp: Option<&Input>) -> Option<f32> {
    match inp {
        Some(Input::Float(x)) => Some(*x as f32),
        _ => None,
    }
}

fn input_const_vec3_f32(inp: Option<&Input>) -> Option<[f32; 3]> {
    match inp {
        Some(Input::Vec3(c)) => Some([c[0] as f32, c[1] as f32, c[2] as f32]),
        Some(Input::Float(x)) => Some([*x as f32; 3]),
        _ => None,
    }
}

fn input_const_zero_vec3_f32(inp: Option<&Input>) -> bool {
    input_const_vec3_f32(inp).is_some_and(|c| c.iter().all(|&v| v <= 0.0_f32))
}

/// 按 WGSL `util.wgsl:709` `max(color, 0) * max(strength, 0)` 的单精度运算顺序校验静态发光乘积是否有限。
fn const_emission_product_f32(col: Option<&Input>, strength: Option<&Input>) -> Option<[f32; 3]> {
    let c = input_const_vec3_f32(col)?;
    let s = input_const_f32(strength)?.max(0.0_f32);
    Some([c[0].max(0.0_f32) * s, c[1].max(0.0_f32) * s, c[2].max(0.0_f32) * s])
}

fn check_const_emission_product(col: Option<&Input>, strength: Option<&Input>, at: &str, who: &str) -> R<()> {
    if let Some(prod) = const_emission_product_f32(col, strength) {
        for (k, &v) in prod.iter().enumerate() {
            if !v.is_finite() {
                return Err(fail(UNSUPPORTED, at, format!("{who} 的静态自发光颜色与强度单精度乘积（分量 {k}）超出有限范围")));
            }
        }
    }
    Ok(())
}

/// 镜像 WGSL `principled_specular_f0_eta(ior, specular_ior_level).y`（`shaders/util.wgsl:383`）的 `f32` 计算。
fn principled_specular_eta_f32(ior: f32, specular_ior_level: f32) -> f32 {
    let ior_clamped = ior.max(1e-5_f32);
    let sior = specular_ior_level.max(0.0_f32);
    let mut eta = ior_clamped;
    let t = (eta - 1.0_f32) / (eta + 1.0_f32);
    let mut f0 = t * t;
    if sior != 0.5_f32 {
        f0 *= 2.0_f32 * sior;
        let sqrt_f0 = f0.clamp(0.0_f32, 0.99_f32).sqrt();
        eta = (1.0_f32 + sqrt_f0) / (1.0_f32 - sqrt_f0);
        if ior_clamped < 1.0_f32 {
            eta = 1.0_f32 / eta;
        }
    }
    eta
}

/// 镜像 WGSL `bsdf_thin_glass_transmission_roughness(alpha, ior)`（`shaders/microfacet.wgsl:1566`）的 `f32` 计算。
fn thin_glass_trans_roughness_f32(roughness: f32, ior: f32) -> f32 {
    let r = roughness.clamp(0.0_f32, 1.0_f32);
    let alpha = (r * r).clamp(0.0_f32, 1.0_f32);
    let eta = ior.max(1e-5_f32);
    let d = eta - 0.5_f32;
    let inner = (3.4_f32 * (eta - 1.0_f32) * (d * d) / (eta * eta * eta)).max(0.0_f32);
    (alpha * inner.sqrt()).clamp(0.0_f32, 1.0_f32)
}

/// 与 `shaders/microfacet.wgsl:159` `roughness_is_almost_specular` 阈值 `2e-10` 对齐，仅在阈值附近保留极小跨卡 `f32` 舍入裕量。
const ALMOST_SPECULAR_GPU_CUTOFF: f32 = 2e-10_f32;
const ALMOST_SPECULAR_HI: f32 = ALMOST_SPECULAR_GPU_CUTOFF * 1.005_f32;
const ALMOST_SPECULAR_LO: f32 = ALMOST_SPECULAR_GPU_CUTOFF * 0.995_f32;

fn check_ctx_f32(x: f64, material: &str, at: &str, label: &str) -> R<()> {
    if (x as f32).is_finite() {
        Ok(())
    } else {
        Err(fail(UNSUPPORTED, at, format!("材质 {material} 的静态参数 {label} = {x} 超过内核单精度有限范围")))
    }
}

/// 闭包组合树展开预算：边生成边检查字节与节点访问上限，防共享子图指数展开耗尽时间或内存。
struct CodeBudget {
    max_bytes: usize,
    used_bytes: usize,
    visits: usize,
    max_visits: usize,
}

impl CodeBudget {
    fn new(max_bytes: usize) -> Self {
        Self { max_bytes, used_bytes: 0, visits: 0, max_visits: max_bytes.max(1024) }
    }

    fn visit(&mut self, material: &str, at: &str, what: &str) -> R<()> {
        self.visits = self.visits.saturating_add(1);
        if self.visits > self.max_visits {
            return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的{what}展开节点数超过核心上限 {}", self.max_visits)));
        }
        Ok(())
    }

    fn push(&mut self, stmts: &mut Vec<String>, line: String, prefix_bytes: usize, material: &str, at: &str, what: &str) -> R<()> {
        self.used_bytes = self.used_bytes.saturating_add(line.len() + 1);
        let total = self.used_bytes.saturating_add(prefix_bytes);
        if total > self.max_bytes {
            return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的{what}编出 {total} 字节的着色代码，核心只收不超过 {} 字节", self.max_bytes)));
        }
        stmts.push(line);
        Ok(())
    }
}

fn analyze_closure_subtree(c: &Compiler<'_>, i: usize, memo: &mut [Option<ClosureStats>]) -> R<ClosureStats> {
    if let Some(cached) = memo[i] {
        return Ok(cached);
    }
    let n = &c.graph.nodes[i];
    let nat = format!("{}.nodes[{i}]", c.at);
    let res = match n.kind.as_str() {
        "emission" => {
            let zero_str = input_const_f32(n.inputs.get("strength")).is_some_and(|s| s <= 0.0_f32);
            let zero_col = input_const_zero_vec3_f32(n.inputs.get("color"));
            let static_emission = const_emission_product_f32(n.inputs.get("color"), n.inputs.get("strength")).unwrap_or([0.0; 3]);
            ClosureStats { has_emission: !(zero_str || zero_col), has_effect: true, static_emission, ..Default::default() }
        }
        "transparent_bsdf" => {
            let zero_col = input_const_zero_vec3_f32(n.inputs.get("color"));
            let static_transparent = input_const_vec3_f32(n.inputs.get("color")).map_or([0.0; 3], |c| c.map(|x| x.max(0.0_f32)));
            ClosureStats {
                cam_has_transparent: !zero_col,
                noncam_with_tr_slots: (!zero_col).then_some(0),
                has_shadow_trans: !zero_col,
                has_effect: true,
                static_transparent,
                ..Default::default()
            }
        }
        "glass_bsdf" | "refraction_bsdf" => {
            ClosureStats {
                cam_non_trans_slots: 1,
                noncam_no_tr_slots: 1,
                has_transmission: true,
                has_effect: true,
                ..Default::default()
            }
        }
        "principled_bsdf" => {
            let aniso_active = match n.inputs.get("anisotropic") {
                Some(Input::Link { .. }) => true,
                Some(Input::Float(a)) => (*a as f32).clamp(0.0_f32, 1.0_f32) >= 1e-5_f32,
                _ => false,
            };
            if aniso_active && !n.inputs.contains_key("tangent") {
                return Err(fail(UNSUPPORTED, &format!("{nat}.inputs.tangent"), format!("{} 启用了各向异性但缺少 tangent 输入", c.who(i))));
            }
            let thin_wall = n.options.get("thinWall").and_then(Value::as_bool).unwrap_or(false);
            let met_f32 = input_const_f32(n.inputs.get("metallic")).map(|m| m.clamp(0.0_f32, 1.0_f32));
            let tr_f32 = input_const_f32(n.inputs.get("transmissionWeight")).map(|t| t.clamp(0.0_f32, 1.0_f32));
            let ior_f32 = input_const_f32(n.inputs.get("ior")).map(|x| x.max(1e-5_f32));
            let sior_f32 = input_const_f32(n.inputs.get("specularIorLevel")).map(|x| x.max(0.0_f32));
            let rough_f32 = input_const_f32(n.inputs.get("roughness")).map(|r| r.clamp(0.0_f32, 1.0_f32));
            let base_zero = input_const_zero_vec3_f32(n.inputs.get("baseColor"));
            let em_zero = input_const_f32(n.inputs.get("emissionStrength")).is_some_and(|s| s <= 0.0_f32)
                || input_const_zero_vec3_f32(n.inputs.get("emissionColor"));
            let static_emission = const_emission_product_f32(n.inputs.get("emissionColor"), n.inputs.get("emissionStrength")).unwrap_or([0.0; 3]);

            let mut base_slots = 0u32;
            let mut has_trans = false;
            let mut thin_active = false;
            let mut thin_smooth_possible = false;
            let mut thin_rough_possible = false;

            // 与 GPU `closure_append_principled` 的 `f32` 分支严格对齐：
            // 仅当 `metallic == 1.0_f32` 时 `1.0 - metallic` 恒为 0（`0.99999_f32` 的余量 `1.00136e-5 >= 1e-5` 仍可分配电介质槽）；
            // 同理仅当 `trans_w == 1.0_f32` 时透射后剩余权重恒为 0。
            let met_zero = met_f32.is_some_and(|m| !(m > 1e-5_f32));
            let met_full = met_f32.is_some_and(|m| m == 1.0_f32);
            if !met_zero {
                base_slots += 1;
            }
            if !met_full {
                let tr_zero = tr_f32.is_some_and(|t| !(t > 1e-5_f32));
                let tr_full = tr_f32.is_some_and(|t| t == 1.0_f32);
                if !tr_zero {
                    has_trans = true;
                    if thin_wall {
                        // 薄壁玻璃在相机路径占 2 非透明槽（反射 + 薄壁透射）；非相机路径下若有效透射粗糙度平方
                        // 落入 GPU 阈值 `2e-10`（`microfacet.wgsl:159`），透射叶并入共享透明槽而不再占非透明槽。
                        thin_active = true;
                        match (rough_f32, ior_f32) {
                            (Some(r), Some(eta)) => {
                                let tr = thin_glass_trans_roughness_f32(r, eta);
                                let tr2 = tr * tr;
                                thin_smooth_possible = tr2 <= ALMOST_SPECULAR_HI;
                                thin_rough_possible = tr2 >= ALMOST_SPECULAR_LO;
                            }
                            _ => {
                                thin_smooth_possible = true;
                                thin_rough_possible = true;
                            }
                        }
                    } else {
                        base_slots += 1;
                    }
                }
                if !tr_full {
                    let no_spec = match (ior_f32, sior_f32) {
                        (Some(eta), Some(sior)) => principled_specular_eta_f32(eta, sior) == 1.0_f32,
                        (_, Some(sior)) if sior == 0.0_f32 => true,
                        _ => false,
                    };
                    if !no_spec {
                        base_slots += 1;
                    }
                    if !base_zero {
                        base_slots += 1;
                    }
                }
            }
            let (cam_non_trans_slots, noncam_no_tr_slots, noncam_with_tr_slots, has_shadow_trans) = if thin_active {
                let cam = base_slots + 2;
                let noncam_no_tr = if thin_rough_possible { base_slots + 2 } else { base_slots + 1 };
                let noncam_with_tr = thin_smooth_possible.then_some(base_slots + 1);
                (cam, noncam_no_tr, noncam_with_tr, thin_smooth_possible)
            } else {
                (base_slots, base_slots, None, false)
            };
            ClosureStats {
                cam_non_trans_slots,
                cam_has_transparent: false,
                noncam_no_tr_slots,
                noncam_with_tr_slots,
                has_emission: !em_zero,
                has_transmission: has_trans,
                has_anisotropic: aniso_active,
                has_shadow_trans,
                has_effect: true,
                static_emission,
                static_transparent: [0.0; 3],
            }
        }
        "add_closure" => {
            let a = match n.inputs.get("shader1") {
                Some(Input::Link { node, output }) => {
                    let (j, _) = c.target(node, output, &format!("{nat}.inputs.shader1"))?;
                    analyze_closure_subtree(c, j, memo)?
                }
                _ => ClosureStats::default(),
            };
            let b = match n.inputs.get("shader2") {
                Some(Input::Link { node, output }) => {
                    let (j, _) = c.target(node, output, &format!("{nat}.inputs.shader2"))?;
                    analyze_closure_subtree(c, j, memo)?
                }
                _ => ClosureStats::default(),
            };
            let static_emission = [0, 1, 2].map(|k| a.static_emission[k] + b.static_emission[k]);
            if static_emission.iter().any(|v| !v.is_finite()) {
                return Err(fail(UNSUPPORTED, &nat, format!("{} 的静态自发光叠加结果超出单精度有限范围", c.who(i))));
            }
            let static_transparent = [0, 1, 2].map(|k| a.static_transparent[k] + b.static_transparent[k]);
            if static_transparent.iter().any(|v| !v.is_finite()) {
                return Err(fail(UNSUPPORTED, &nat, format!("{} 的静态透明权重叠加结果超出单精度有限范围", c.who(i))));
            }
            ClosureStats {
                cam_non_trans_slots: a.cam_non_trans_slots.saturating_add(b.cam_non_trans_slots),
                cam_has_transparent: a.cam_has_transparent || b.cam_has_transparent,
                noncam_no_tr_slots: a.noncam_no_tr_slots.saturating_add(b.noncam_no_tr_slots),
                noncam_with_tr_slots: ClosureStats::combine_noncam_with_tr(&a, &b),
                has_emission: a.has_emission || b.has_emission,
                has_transmission: a.has_transmission || b.has_transmission,
                has_anisotropic: a.has_anisotropic || b.has_anisotropic,
                has_shadow_trans: a.has_shadow_trans || b.has_shadow_trans,
                has_effect: a.has_effect || b.has_effect,
                static_emission,
                static_transparent,
            }
        }
        "mix_closure" => {
            let fac_f32 = input_const_f32(n.inputs.get("fac")).map(|f| f.clamp(0.0_f32, 1.0_f32));
            let take1 = fac_f32.is_none_or(|f| f < 1.0_f32);
            let take2 = fac_f32.is_none_or(|f| f > 0.0_f32);
            let a = if take1 {
                match n.inputs.get("shader1") {
                    Some(Input::Link { node, output }) => {
                        let (j, _) = c.target(node, output, &format!("{nat}.inputs.shader1"))?;
                        analyze_closure_subtree(c, j, memo)?
                    }
                    _ => ClosureStats::default(),
                }
            } else {
                ClosureStats::default()
            };
            let b = if take2 {
                match n.inputs.get("shader2") {
                    Some(Input::Link { node, output }) => {
                        let (j, _) = c.target(node, output, &format!("{nat}.inputs.shader2"))?;
                        analyze_closure_subtree(c, j, memo)?
                    }
                    _ => ClosureStats::default(),
                }
            } else {
                ClosureStats::default()
            };
            let (static_emission, static_transparent) = match fac_f32 {
                Some(t) => {
                    let w1 = 1.0_f32 - t;
                    let w2 = t;
                    let em = [0, 1, 2].map(|k| a.static_emission[k] * w1 + b.static_emission[k] * w2);
                    if em.iter().any(|v| !v.is_finite()) {
                        return Err(fail(UNSUPPORTED, &nat, format!("{} 的静态自发光混合结果超出单精度有限范围", c.who(i))));
                    }
                    let tr = [0, 1, 2].map(|k| a.static_transparent[k] * w1 + b.static_transparent[k] * w2);
                    if tr.iter().any(|v| !v.is_finite()) {
                        return Err(fail(UNSUPPORTED, &nat, format!("{} 的静态透明权重混合结果超出单精度有限范围", c.who(i))));
                    }
                    (em, tr)
                }
                None => ([0.0; 3], [0.0; 3]),
            };
            ClosureStats {
                cam_non_trans_slots: a.cam_non_trans_slots.saturating_add(b.cam_non_trans_slots),
                cam_has_transparent: a.cam_has_transparent || b.cam_has_transparent,
                noncam_no_tr_slots: a.noncam_no_tr_slots.saturating_add(b.noncam_no_tr_slots),
                noncam_with_tr_slots: ClosureStats::combine_noncam_with_tr(&a, &b),
                has_emission: a.has_emission || b.has_emission,
                has_transmission: a.has_transmission || b.has_transmission,
                has_anisotropic: a.has_anisotropic || b.has_anisotropic,
                has_shadow_trans: a.has_shadow_trans || b.has_shadow_trans,
                has_effect: a.has_effect || b.has_effect,
                static_emission,
                static_transparent,
            }
        }
        other => return Err(fail(UNSUPPORTED, &nat, format!("{} 不是可编译的闭包节点（{other}）", c.who(i)))),
    };
    memo[i] = Some(res);
    Ok(res)
}

fn emit_closure_tree(
    c: &mut Compiler<'_>,
    i: usize,
    w_expr: &str,
    memo: &[Option<ClosureStats>],
    out_stmts: &mut Vec<String>,
    mw_id: &mut usize,
    budget: &mut CodeBudget,
) -> R<()> {
    if !memo[i].is_some_and(|s| s.has_effect) {
        return Ok(());
    }
    budget.visit(c.material, c.at, "闭包组合图")?;
    let kind = c.graph.nodes[i].kind.clone();
    let nat = format!("{}.nodes[{i}]", c.at);
    match kind.as_str() {
        "add_closure" => {
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader1").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader1"))?;
                emit_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
            }
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader2").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader2"))?;
                emit_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
            }
        }
        "mix_closure" => {
            let fac_f32 = input_const_f32(c.graph.nodes[i].inputs.get("fac")).map(|f| f.clamp(0.0_f32, 1.0_f32));
            if fac_f32.is_some_and(|f| f <= 0.0_f32) {
                if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader1").cloned() {
                    let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader1"))?;
                    emit_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
                }
                return Ok(());
            }
            if fac_f32.is_some_and(|f| f >= 1.0_f32) {
                if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader2").cloned() {
                    let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader2"))?;
                    emit_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
                }
                return Ok(());
            }
            let fac_expr = c.eval_input(i, "fac", Ty::Float, None)?;
            let var = format!("mw{}", *mw_id);
            *mw_id += 1;
            budget.push(out_stmts, format!("let {var} = svm_mix_closure_weights({fac_expr}, {w_expr});"), c.lines_bytes, c.material, c.at, "闭包组合图")?;
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader1").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader1"))?;
                emit_closure_tree(c, j, &format!("{var}.x"), memo, out_stmts, mw_id, budget)?;
            }
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader2").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader2"))?;
                emit_closure_tree(c, j, &format!("{var}.y"), memo, out_stmts, mw_id, budget)?;
            }
        }
        "emission" => {
            let col = c.eval_input(i, "color", Ty::Color, None)?;
            let str_e = c.eval_input(i, "strength", Ty::Float, None)?;
            budget.push(out_stmts, format!("(*sd).emission += svm_closure_emission_weight({col}, {str_e}, {w_expr});"), c.lines_bytes, c.material, c.at, "闭包组合图")?;
        }
        "transparent_bsdf" => {
            let col = c.eval_input(i, "color", Ty::Color, None)?;
            budget.push(out_stmts, format!("cg_tr_w += svm_closure_transparent_weight({col}, {w_expr});"), c.lines_bytes, c.material, c.at, "闭包组合图")?;
        }
        "glass_bsdf" => {
            let col = c.eval_input(i, "color", Ty::Color, None)?;
            let rough = c.eval_input(i, "roughness", Ty::Float, None)?;
            let ior = c.eval_input(i, "ior", Ty::Float, None)?;
            let norm = c.eval_input(i, "normal", Ty::Vector, Some("(*sd).N"))?;
            let multi_ggx = c.graph.nodes[i].options.get("distribution").and_then(Value::as_str) == Some("multi_ggx");
            budget.push(out_stmts, format!("closure_append_glass(sd, &cg_n, {w_expr}, {col}, {rough}, {ior}, {norm}, {multi_ggx}, flags);"), c.lines_bytes, c.material, c.at, "闭包组合图")?;
        }
        "refraction_bsdf" => {
            let col = c.eval_input(i, "color", Ty::Color, None)?;
            let rough = c.eval_input(i, "roughness", Ty::Float, None)?;
            let ior = c.eval_input(i, "ior", Ty::Float, None)?;
            let norm = c.eval_input(i, "normal", Ty::Vector, Some("(*sd).N"))?;
            budget.push(out_stmts, format!("closure_append_refraction(sd, &cg_n, {w_expr}, {col}, {rough}, {ior}, {norm});"), c.lines_bytes, c.material, c.at, "闭包组合图")?;
        }
        "principled_bsdf" => {
            let base = c.eval_input(i, "baseColor", Ty::Color, None)?;
            let met = c.eval_input(i, "metallic", Ty::Float, None)?;
            let rough = c.eval_input(i, "roughness", Ty::Float, None)?;
            let ior = c.eval_input(i, "ior", Ty::Float, None)?;
            let sior = c.eval_input(i, "specularIorLevel", Ty::Float, None)?;
            let stint = c.eval_input(i, "specularTint", Ty::Color, None)?;
            let aniso = c.eval_input(i, "anisotropic", Ty::Float, None)?;
            let arot = c.eval_input(i, "anisotropicRotation", Ty::Float, None)?;
            let trw = c.eval_input(i, "transmissionWeight", Ty::Float, None)?;
            let ecol = c.eval_input(i, "emissionColor", Ty::Color, None)?;
            let estr = c.eval_input(i, "emissionStrength", Ty::Float, None)?;
            let norm = c.eval_input(i, "normal", Ty::Vector, Some("(*sd).N"))?;
            let tan = c.eval_input(i, "tangent", Ty::Vector, Some("vec3f(0.0)"))?;
            let thin_wall = c.graph.nodes[i].options.get("thinWall").and_then(Value::as_bool).unwrap_or(false);
            budget.push(
                out_stmts,
                format!(
                    "closure_append_principled(sd, &cg_n, &cg_tr_w, {w_expr}, {base}, {met}, {rough}, {ior}, {sior}, {stint}, {aniso}, {arot}, {trw}, {ecol}, {estr}, {norm}, {tan}, {thin_wall}, flags);"
                ),
                c.lines_bytes,
                c.material,
                c.at,
                "闭包组合图",
            )?;
        }
        other => return Err(fail(UNSUPPORTED, &nat, format!("{} 不是可编译的闭包节点（{other}）", c.who(i)))),
    }
    Ok(())
}

fn emit_shadow_closure_tree(
    c: &mut Compiler<'_>,
    i: usize,
    w_expr: &str,
    memo: &[Option<ClosureStats>],
    out_stmts: &mut Vec<String>,
    mw_id: &mut usize,
    budget: &mut CodeBudget,
) -> R<()> {
    if !memo[i].is_some_and(|s| s.has_shadow_trans) {
        return Ok(());
    }
    budget.visit(c.material, c.at, "阴影精简图")?;
    let kind = c.graph.nodes[i].kind.clone();
    let nat = format!("{}.nodes[{i}]", c.at);
    match kind.as_str() {
        "add_closure" => {
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader1").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader1"))?;
                emit_shadow_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
            }
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader2").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader2"))?;
                emit_shadow_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
            }
        }
        "mix_closure" => {
            let fac_f32 = input_const_f32(c.graph.nodes[i].inputs.get("fac")).map(|f| f.clamp(0.0_f32, 1.0_f32));
            if fac_f32.is_some_and(|f| f <= 0.0_f32) {
                if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader1").cloned() {
                    let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader1"))?;
                    emit_shadow_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
                }
                return Ok(());
            }
            if fac_f32.is_some_and(|f| f >= 1.0_f32) {
                if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader2").cloned() {
                    let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader2"))?;
                    emit_shadow_closure_tree(c, j, w_expr, memo, out_stmts, mw_id, budget)?;
                }
                return Ok(());
            }
            let fac_expr = c.eval_input(i, "fac", Ty::Float, None)?;
            let var = format!("mw{}", *mw_id);
            *mw_id += 1;
            budget.push(out_stmts, format!("let {var} = svm_mix_closure_weights({fac_expr}, {w_expr});"), c.lines_bytes, c.material, c.at, "阴影精简图")?;
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader1").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader1"))?;
                emit_shadow_closure_tree(c, j, &format!("{var}.x"), memo, out_stmts, mw_id, budget)?;
            }
            if let Some(Input::Link { node, output }) = c.graph.nodes[i].inputs.get("shader2").cloned() {
                let (j, _) = c.target(&node, &output, &format!("{nat}.inputs.shader2"))?;
                emit_shadow_closure_tree(c, j, &format!("{var}.y"), memo, out_stmts, mw_id, budget)?;
            }
        }
        "transparent_bsdf" => {
            let col = c.eval_input(i, "color", Ty::Color, None)?;
            budget.push(out_stmts, format!("cg_sh_tr += svm_closure_transparent_weight({col}, {w_expr});"), c.lines_bytes, c.material, c.at, "阴影精简图")?;
        }
        "principled_bsdf" => {
            let base = c.eval_input(i, "baseColor", Ty::Color, None)?;
            let met = c.eval_input(i, "metallic", Ty::Float, None)?;
            let rough = c.eval_input(i, "roughness", Ty::Float, None)?;
            let ior = c.eval_input(i, "ior", Ty::Float, None)?;
            let stint = c.eval_input(i, "specularTint", Ty::Color, None)?;
            let trw = c.eval_input(i, "transmissionWeight", Ty::Float, None)?;
            let norm = c.eval_input(i, "normal", Ty::Vector, Some("(*sd).N"))?;
            budget.push(
                out_stmts,
                format!("cg_sh_tr += closure_thin_principled_shadow(sd, {w_expr}, {base}, {met}, {rough}, {ior}, {stint}, {trw}, {norm});"),
                c.lines_bytes,
                c.material,
                c.at,
                "阴影精简图",
            )?;
        }
        _ => {}
    }
    Ok(())
}

/// 一张节点图的规模上限（能力表的 `limits`）：节点数、最长连线链的节点数、编出的函数体的字节数。
fn limit(caps: &Value, name: &str) -> usize {
    caps["limits"][name].as_u64().expect("能力表的 limits 写全了") as usize
}

/// 把一张节点图编成函数体（若干行 WGSL，每行以换行结尾）：读 `sd`（着色点的指针），改 `o`（材质输入值）。
/// `material` 是材质名，只进报错的说明；`at` 是这张图在包里的路径。
pub fn compile(graph: &Graph, material: &str, at: &str) -> R<String> {
    compile_value_graph(graph, material, at, ValueGraphContext::default())
}

/// 同 `compile`，额外提供材质静态的 `(subsurface_radius, subsurface_scale)` 以便节点图仅接其中一项时仍按 Cycles 口径相乘。
pub fn compile_with_sss(graph: &Graph, material: &str, at: &str, static_radius: [f64; 3], static_scale: f64) -> R<String> {
    compile_value_graph(graph, material, at, ValueGraphContext { static_radius, static_scale, ..Default::default() })
}

/// 同 `compile`，传入完整静态上下文（次表面半径/缩放 + 自发光色/强度及是否独立自发光材质）。
pub fn compile_value_graph(graph: &Graph, material: &str, at: &str, ctx: ValueGraphContext) -> R<String> {
    let caps: Value = serde_json::from_str(CAPS).expect("node-caps.json 是合法的 JSON");
    compile_with(&caps, graph, material, at, ctx)
}

/// 同 `compile`，能力表由调用方给（测试用来改能力表里的一项）。
fn compile_with(caps: &Value, graph: &Graph, material: &str, at: &str, ctx: ValueGraphContext) -> R<String> {
    let max_nodes = limit(caps, "nodes");
    if graph.nodes.len() > max_nodes {
        return Err(fail(UNSUPPORTED, &format!("{at}.nodes"), format!("材质 {material} 的节点图有 {} 个节点，核心只收不超过 {max_nodes} 个", graph.nodes.len())));
    }
    let max_bytes = limit(caps, "wgslBytes");
    let mut c = Compiler { caps: caps["nodes"].as_object().expect("能力表有 nodes"), graph, material, at, shadow_mode: false, options: vec![], done: BTreeMap::new(), moves: vec![None; graph.nodes.len()], lines: vec![], lines_bytes: 0, max_bytes };
    c.validate_all(limit(caps, "depth"))?;
    let mut assigns = vec![];
    let mut sss_radius_expr: Option<String> = None;
    let mut sss_scale_expr: Option<String> = None;
    let mut em_color_expr: Option<String> = None;
    let mut em_strength_expr: Option<String> = None;
    for (name, v) in &graph.outputs {
        let oat = format!("{at}.outputs.{name}");
        let spec = caps["outputs"].get(name).ok_or_else(|| fail(UNKNOWN_KEY, &oat, format!("材质 {material} 的节点图接了没登记的输出 {name}")))?;
        if spec["status"] != "supported" {
            return Err(fail(UNSUPPORTED, &oat, format!("材质 {material} 的节点图接到 {name}，核心还不支持：{}", spec["reason"].as_str().unwrap_or(""))));
        }
        let to_ty = ty(&spec["type"]);
        if to_ty == Ty::Closure {
            return Err(fail(BAD_VALUE, &oat, format!("材质 {material} 的值节点图不能接闭包输出 {name}")));
        }
        let Input::Link { node, output } = v else { unreachable!("parse 只收连线") };
        let (i, from) = c.target(node, output, &oat)?;
        if from == Ty::Closure {
            return Err(fail(BAD_VALUE, &oat, format!("材质 {material} 的输出 {name} 不能连接闭包端口")));
        }
        let var = c.eval(i, output, &oat)?;
        let expr = convert(var, from, to_ty);
        match name.as_str() {
            "subsurfaceRadius" => sss_radius_expr = Some(expr),
            "subsurfaceScale" => sss_scale_expr = Some(expr),
            "emissionColor" => em_color_expr = Some(expr),
            "emissionStrength" => em_strength_expr = Some(expr),
            "color" if ctx.is_emission => em_color_expr = Some(expr),
            "strength" if ctx.is_emission => em_strength_expr = Some(expr),
            "strength" => return Err(fail(BAD_VALUE, &oat, format!("材质 {material} 的非自发光值节点图不支持 strength 输出"))),
            _ => assigns.push(assign(name, &expr)),
        }
    }
    if sss_radius_expr.is_some() || sss_scale_expr.is_some() {
        let r_expr = match sss_radius_expr {
            Some(e) => e,
            None => {
                for (k, &x) in ctx.static_radius.iter().enumerate() {
                    check_ctx_f32(x, material, at, &format!("subsurfaceRadius[{k}]"))?;
                }
                format!("vec3f({}, {}, {})", lit(ctx.static_radius[0]), lit(ctx.static_radius[1]), lit(ctx.static_radius[2]))
            }
        };
        let s_expr = match sss_scale_expr {
            Some(e) => e,
            None => {
                check_ctx_f32(ctx.static_scale, material, at, "subsurfaceScale")?;
                lit(ctx.static_scale)
            }
        };
        assigns.push(format!("o.subsurface_radius = max(({r_expr}) * ({s_expr}), vec3f(0.0));"));
    }
    if em_color_expr.is_some() || em_strength_expr.is_some() {
        let c_expr = match em_color_expr {
            Some(e) => e,
            None => {
                for (k, &x) in ctx.static_emission_color.iter().enumerate() {
                    check_ctx_f32(x, material, at, &format!("emissionColor[{k}]"))?;
                }
                format!("vec3f({}, {}, {})", lit(ctx.static_emission_color[0]), lit(ctx.static_emission_color[1]), lit(ctx.static_emission_color[2]))
            }
        };
        let s_expr = match em_strength_expr {
            Some(e) => e,
            None => {
                check_ctx_f32(ctx.static_emission_strength, material, at, if ctx.is_emission { "strength" } else { "emissionStrength" })?;
                lit(ctx.static_emission_strength)
            }
        };
        assigns.push(format!("o.emission = svm_closure_emission_weight({c_expr}, {s_expr}, 1.0);"));
    }
    let body: String = c.lines.iter().chain(&assigns).map(|l| format!("{l}\n")).collect();
    if body.len() > max_bytes {
        return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的节点图编出 {} 字节的着色代码，核心只收不超过 {max_bytes} 字节", body.len())));
    }
    Ok(body)
}

/// 为带 `graph.outputs.color` 的独立透明材质（`closure: "transparent"`）编译零二次光线的精简阴影函数体。
pub fn compile_transparent_shadow_graph(graph: &Graph, material: &str, at: &str) -> R<String> {
    let caps: Value = serde_json::from_str(CAPS).expect("node-caps.json 是合法的 JSON");
    let max_nodes = limit(&caps, "nodes");
    if graph.nodes.len() > max_nodes {
        return Err(fail(UNSUPPORTED, &format!("{at}.nodes"), format!("材质 {material} 的节点图有 {} 个节点，核心只收不超过 {max_nodes} 个", graph.nodes.len())));
    }
    let max_bytes = limit(&caps, "wgslBytes");
    let mut c = Compiler { caps: caps["nodes"].as_object().expect("能力表有 nodes"), graph, material, at, shadow_mode: true, options: vec![], done: BTreeMap::new(), moves: vec![None; graph.nodes.len()], lines: vec![], lines_bytes: 0, max_bytes };
    c.validate_all(limit(&caps, "depth"))?;
    let oat = format!("{at}.outputs.color");
    let Input::Link { node, output } = graph.outputs.get("color").ok_or_else(|| fail(BAD_VALUE, &oat, format!("材质 {material} 的透明阴影图缺少 color 输出")))? else {
        unreachable!("parse 只收连线");
    };
    let (i, from) = c.target(node, output, &oat)?;
    if from == Ty::Closure {
        return Err(fail(BAD_VALUE, &oat, format!("材质 {material} 的输出 color 不能连接闭包端口")));
    }
    let var = c.eval(i, output, &oat)?;
    let expr = convert(var, from, Ty::Color);
    let mut lines = c.lines;
    lines.push(format!("return svm_closure_transparent_weight({expr}, 1.0);"));
    let body: String = lines.iter().map(|l| format!("{l}\n")).collect();
    if body.len() > max_bytes {
        return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的阴影节点图编出 {} 字节的着色代码，核心只收不超过 {max_bytes} 字节", body.len())));
    }
    Ok(body)
}

/// 编译多闭包组合图（`closure: "graph"`）：静态校验最坏闭包槽数 ≤ 6，生成闭包求值函数体与（若有透明阴影）零二次光线精简阴影函数体。
pub fn compile_closure_graph(graph: &Graph, material: &str, at: &str) -> R<CompiledClosureGraph> {
    let caps: Value = serde_json::from_str(CAPS).expect("node-caps.json 是合法的 JSON");
    let max_nodes = limit(&caps, "nodes");
    if graph.nodes.len() > max_nodes {
        return Err(fail(UNSUPPORTED, &format!("{at}.nodes"), format!("材质 {material} 的节点图有 {} 个节点，核心只收不超过 {max_nodes} 个", graph.nodes.len())));
    }
    let max_depth = limit(&caps, "depth");
    let max_bytes = limit(&caps, "wgslBytes");
    let mut c = Compiler { caps: caps["nodes"].as_object().expect("能力表有 nodes"), graph, material, at, shadow_mode: false, options: vec![], done: BTreeMap::new(), moves: vec![None; graph.nodes.len()], lines: vec![], lines_bytes: 0, max_bytes };
    c.validate_all(max_depth)?;
    if graph.outputs.len() != 1 || !graph.outputs.contains_key("surface") {
        return Err(fail(BAD_VALUE, &format!("{at}.outputs"), format!("材质 {material} 的 closure = \"graph\" 节点图必须且仅能输出 surface")));
    }
    let oat = format!("{at}.outputs.surface");
    let Input::Link { node, output } = &graph.outputs["surface"] else { unreachable!("parse 只收连线") };
    let (root, from) = c.target(node, output, &oat)?;
    if from != Ty::Closure {
        return Err(fail(BAD_VALUE, &oat, format!("材质 {material} 的 surface 输出必须连接闭包端口")));
    }
    let mut memo = vec![None; graph.nodes.len()];
    let stats = analyze_closure_subtree(&c, root, &mut memo)?;
    let worst_slots = stats.worst_slots();
    if worst_slots > 6 {
        return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的闭包组合图静态最坏需要 {worst_slots} 个闭包槽，超过核心上限 6 槽")));
    }
    let mut stmts = vec![];
    let mut budget = CodeBudget::new(max_bytes);
    budget.push(&mut stmts, "var cg_n = 0u;".to_string(), c.lines_bytes, material, at, "闭包组合图")?;
    budget.push(&mut stmts, "var cg_tr_w = vec3f(0.0);".to_string(), c.lines_bytes, material, at, "闭包组合图")?;
    let mut mw_id = 0usize;
    emit_closure_tree(&mut c, root, "1.0", &memo, &mut stmts, &mut mw_id, &mut budget)?;
    if stats.has_transparent_slot() {
        for line in [
            "let cg_tr_sw = closure_sample_weight(cg_tr_w);",
            "if (cg_tr_sw > 0.0 && cg_n < MAX_CLOSURE) {",
            "    var cg_tr_c = Closure();",
            "    cg_tr_c.kind = CLOSURE_BSDF_TRANSPARENT;",
            "    cg_tr_c.weight = cg_tr_w;",
            "    cg_tr_c.sample_weight = cg_tr_sw;",
            "    cg_tr_c.N = (*sd).N;",
            "    closure_store(sd, cg_n, cg_tr_c);",
            "    cg_n += 1u;",
            "}",
        ] {
            budget.push(&mut stmts, line.to_string(), c.lines_bytes, material, at, "闭包组合图")?;
        }
    }
    budget.push(&mut stmts, "(*sd).num_closure = cg_n;".to_string(), c.lines_bytes, material, at, "闭包组合图")?;
    let closure_body: String = c.lines.iter().chain(&stmts).map(|l| format!("{l}\n")).collect();
    if closure_body.len() > max_bytes {
        return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的闭包组合图编出 {} 字节的着色代码，核心只收不超过 {max_bytes} 字节", closure_body.len())));
    }
    let shadow_body = if stats.has_shadow_trans {
        let mut sc = Compiler { caps: caps["nodes"].as_object().expect("能力表有 nodes"), graph, material, at, shadow_mode: true, options: vec![], done: BTreeMap::new(), moves: vec![None; graph.nodes.len()], lines: vec![], lines_bytes: 0, max_bytes };
        sc.validate_all(max_depth)?;
        let mut sh_stmts = vec![];
        let mut sh_budget = CodeBudget::new(max_bytes);
        sh_budget.push(&mut sh_stmts, "var cg_sh_tr = vec3f(0.0);".to_string(), sc.lines_bytes, material, at, "阴影精简图")?;
        let mut sh_mw = 0usize;
        emit_shadow_closure_tree(&mut sc, root, "1.0", &memo, &mut sh_stmts, &mut sh_mw, &mut sh_budget)?;
        sh_budget.push(&mut sh_stmts, "return cg_sh_tr;".to_string(), sc.lines_bytes, material, at, "阴影精简图")?;
        let body: String = sc.lines.iter().chain(&sh_stmts).map(|l| format!("{l}\n")).collect();
        if body.len() > max_bytes {
            return Err(fail(UNSUPPORTED, at, format!("材质 {material} 的阴影精简图编出 {} 字节的着色代码，核心只收不超过 {max_bytes} 字节", body.len())));
        }
        Some(body)
    } else {
        None
    };
    Ok(CompiledClosureGraph {
        closure_body,
        shadow_body,
        has_emission: stats.has_emission,
        has_transparent: stats.has_transparent_slot() || stats.has_shadow_trans,
        has_cycles_transmission: stats.has_transmission,
        has_anisotropic: stats.has_anisotropic,
        worst_slots,
    })
}

/// 节点图的函数要的内核一侧的小函数：要读着色点、实例记录，不能放进只收标量与向量的 svm.wgsl（那里的函数进函数级比对）。
/// 跟节点图的函数一起拼进内核（没有节点图的内核里没有它）。
pub const KERNEL_HELPERS: &str = "\
// 北冥：texture_coordinate 节点的 Object 输出（kernel/svm/tex_coord.h svm_node_tex_coord_derivative 的 NODE_TEXCO_OBJECT）。
// 着色点的位置与它对屏幕的偏导：偏导由光线锥在命中处的宽度当 Cycles 的紧凑微分 sd->dP、沿几何法线展开（Cycles 的 dPdx 由
// 同一个紧凑微分经三角形的 dPdu、dPdv 换算回来，落在三角形平面里时是同一个向量）；经放置这个三角形的实例的逆变换到物体
// 空间（位置当点、偏导当方向，intersect.wgsl 的 proc_point、proc_dir），再按凹凸的这一遍挪。没经实例的三角形（建场景时
// 或软件求交时摊平在世界空间里的）拿不到物体的矩阵，按世界坐标算，只在矩阵是单位阵时才对：别的情形场景包读入器在建场景时
// 或渲染前报错（pack.rs build、check_traversal），走不到这里。
fn node_graph_texco_object(sd: ptr<function, ShadingPoint>, width: f32, bump_offset: u32, bump_filter_width: f32) -> vec3f {
    let d = differential_from_compact(svm_world_to_cycles((*sd).Ng), width);
    var p = (*sd).P;
    var dx = svm_world_from_cycles(d.dx);
    var dy = svm_world_from_cycles(d.dy);
    if ((*sd).inst != NO_INST) {
        let r = instance_at((*sd).inst);
        p = proc_point(r, p);
        dx = proc_dir(r, dx);
        dy = proc_dir(r, dy);
    }
    return svm_texco_bump_offset(p, dx, dy, bump_offset, bump_filter_width);
}
// 北冥：tangent 节点的 RADIAL 一支（kernel/svm/tex_coord.h svm_node_tangent）。`generated` 是导出器补的生成坐标，在 Blender
// 物体的轴上；Cycles 把径向切线经物体的逆转置换到世界空间（kernel/geom/object.h object_normal_transform）。北冥的网格顶点是
// s·A·p（A 把 Blender 的轴换成 Y 朝上，s 是导出器预乘的缩放），放置三角形的实例的逆转置三行 n0..n2 作用在北冥的轴上：
// W⁻ᵀ·(A·t) = (W⁻ᵀ·A)·t，A 只是换轴带一个负号，乘进每一行是逐位精确的（行 (x, y, z) 变成 (x, −z, y)）；s 的倍数被单位化
// 消掉。没经实例的三角形按单位阵算：场景包读入器只在矩阵是单位阵时让它走到这里（pack.rs build、check_traversal）。
fn node_graph_tangent_radial(sd: ptr<function, ShadingPoint>, axis: u32, generated: vec3f) -> vec3f {
    var n0 = vec3f(1.0, 0.0, 0.0);
    var n1 = vec3f(0.0, 1.0, 0.0);
    var n2 = vec3f(0.0, 0.0, 1.0);
    if ((*sd).inst != NO_INST) {
        let r = instance_at((*sd).inst);
        n0 = r.n0.xyz;
        n1 = r.n1.xyz;
        n2 = r.n2.xyz;
    }
    return svm_node_tangent_radial(axis, generated, vec3f(n0.x, -n0.z, n0.y), vec3f(n1.x, -n1.z, n1.y), vec3f(n2.x, -n2.z, n2.y), (*sd).N);
}
";

/// 返回节点图公用内核辅助函数源码（供仅含闭包组合图/阴影图时拼入）。
pub fn kernel_helpers() -> &'static str {
    KERNEL_HELPERS
}

/// 按函数体去重并按最小材质下标排序分组。
fn group_graphs<'a>(graphs: &'a [(u32, String)]) -> Vec<(Vec<u32>, &'a str)> {
    let mut by_body: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
    for (slot, body) in graphs {
        by_body.entry(body).or_default().push(*slot);
    }
    let mut groups: Vec<(Vec<u32>, &str)> = by_body
        .into_iter()
        .map(|(body, mut slots)| {
            slots.sort_unstable();
            slots.dedup();
            (slots, body)
        })
        .collect();
    groups.sort();
    groups
}

/// 这个场景的节点图在内核里的两段代码：（函数，分发）。`graphs` 是（材质记录的下标，`compile` 出的函数体）。
/// 函数：`KERNEL_HELPERS`，加每种不同的函数体一个 `node_graph_<k>`，k 按用它的最小材质下标从小到大排；函数体相同的材质共用一个。
/// 函数收着色点、上游求出的材质输入值与光线锥在命中处的宽度（`width`，凹凸与坐标的偏导用）。
/// 分发：拼进 shader.wgsl `shader_eval_inputs` 的一段语句，按命中三角形的材质号调对应的函数；写法与它下面读图案节点的
/// 那一段一致（`r` 是上游求出的材质输入值，实例化的三角形经 `inst_attr` 换材质）。
pub fn kernel_code(graphs: &[(u32, String)]) -> (String, String) {
    if graphs.is_empty() {
        return (String::new(), String::new());
    }
    let mut functions = KERNEL_HELPERS.to_string();
    for (k, (_, body)) in group_graphs(graphs).iter().enumerate() {
        let indented: String = body.lines().map(|l| format!("    {l}\n")).collect();
        functions.push_str(&format!("fn node_graph_{k}(sd: ptr<function, ShadingPoint>, base: ShaderInputs, width: f32) -> ShaderInputs {{\n    var o = base;\n{indented}    return o;\n}}\n"));
    }
    (functions, graph_dispatch(graphs, |_| true))
}

/// 北冥：`kernel_code` 的那段分发，只留 `keep` 收下的材质号（函数编号与 `kernel_code` 的一样）；一个都没留下时是空的。
/// 薄壁玻璃的阴影求值（shader.wgsl `shader_eval_inputs_thin`）拼的是只留同时带薄壁与 Cycles 透射标志的材质的一份：别的材质走不到那里。
pub fn graph_dispatch(graphs: &[(u32, String)], keep: impl Fn(u32) -> bool) -> String {
    let mut cases = String::new();
    for (k, (slots, _)) in group_graphs(graphs).iter().enumerate() {
        let list = slots.iter().filter(|s| keep(**s)).map(|s| format!("{s}u")).collect::<Vec<_>>().join(", ");
        if !list.is_empty() {
            cases.push_str(&format!("            case {list}: {{ return node_graph_{k}(sd, r.inputs, width); }}\n"));
        }
    }
    if cases.is_empty() {
        return String::new();
    }
    format!(
        "    if (!is_proc(h)) {{\n        var graph_attr = tri_attr(h.tri);\n        if (has(F_INST) && h.inst != NO_INST) {{ graph_attr = inst_attr(instance_at(h.inst), graph_attr); }}\n        switch (bitcast<u32>(graph_attr.uv.w)) {{\n{cases}            default: {{}}\n        }}\n    }}\n"
    )
}

/// 按需拼入 `shader.wgsl` 的闭包追加器与薄壁阴影辅助函数：仅当场景的多闭包组合图或精简阴影图实际调用时才编入内核，
/// 避免非组合图场景（透射、次表面、均质体积与常规场景）在 Metal/SPIR-V 编译期解析与优化无用 BSDF 函数。
pub fn closure_graph_helpers_for(code: &str) -> String {
    const APPEND_GLASS: &str = r#"fn closure_append_glass(
    sd: ptr<function, ShadingPoint>,
    n: ptr<function, u32>,
    w: f32,
    color_in: vec3<f32>,
    roughness_in: f32,
    ior_in: f32,
    N_in: vec3<f32>,
    multi_ggx: bool,
    flags: u32,
) {
    if (!(w > 0.0) || (*n) >= MAX_CLOSURE) { return; }
    let N = safe_normalize_fallback(N_in, (*sd).N);
    let wi = (*sd).wi;
    let valid_reflection_N = maybe_ensure_valid_specular_reflection((*sd).Ng, wi, N);
    let ior = max(ior_in, 1e-5);
    let backfacing = ((*sd).flag & SD_BACKFACING) != 0u;
    let preserve = multi_ggx && ((flags & MATERIAL_FLAG_MULTISCATTER) != 0u);
    let alpha = saturate(roughness_to_alpha(clamp(roughness_in, 0.0, 1.0)));
    let col = max(color_in, vec3<f32>(0.0));
    var c = Closure();
    c.weight = vec3<f32>(w);
    c.sample_weight = closure_sample_weight(c.weight);
    @if(caustics_reflective_off && caustics_refractive_off) if (caustics_diffuse_ray()) { c.sample_weight = 0.0; }
    if (c.sample_weight > 0.0) {
        c.kind = CLOSURE_BSDF_MICROFACET_GGX_GLASS;
        c.N = valid_reflection_N;
        c.ior = select(ior, 1.0 / ior, backfacing);
        c.alpha_x = alpha;
        c.alpha_y = alpha;
        c.fresnel_type = FRESNEL_GENERALIZED_SCHLICK;
        c.f90_or_b = vec3<f32>(1.0);
        c.exponent = -ior;
        c.reflection_tint = col;
        c.transmission_tint = col;
        @if(caustics_reflective_off) if (caustics_diffuse_ray()) { c.reflection_tint = vec3<f32>(0.0); }
        @if(caustics_refractive_off) if (caustics_diffuse_ray()) { c.transmission_tint = vec3<f32>(0.0); }
        let gs = bsdf_microfacet_setup_fresnel_generalized_schlick_glass(valid_reflection_N, wi, alpha, c.ior, vec3<f32>(F0_from_ior(ior)), c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, preserve);
        c.f0 = gs.f0;
        c.sample_weight *= average(bsdf_microfacet_estimate_albedo_generalized_schlick(valid_reflection_N, wi, alpha, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, true, true));
        c.energy_scale = gs.energy_scale;
        if (preserve) {
            c.weight *= gs.weight;
            c.sample_weight *= average(gs.weight);
        }
        if (c.sample_weight > 0.0) {
            closure_store(sd, *n, c);
            *n += 1u;
        }
    }
}
"#;
    const APPEND_REFRACTION: &str = r#"fn closure_append_refraction(
    sd: ptr<function, ShadingPoint>,
    n: ptr<function, u32>,
    w: f32,
    color_in: vec3<f32>,
    roughness_in: f32,
    ior_in: f32,
    N_in: vec3<f32>,
) {
    if (!(w > 0.0) || (*n) >= MAX_CLOSURE) { return; }
    let N = safe_normalize_fallback(N_in, (*sd).N);
    let wi = (*sd).wi;
    let valid_reflection_N = maybe_ensure_valid_specular_reflection((*sd).Ng, wi, N);
    let ior = max(ior_in, 1e-5);
    let backfacing = ((*sd).flag & SD_BACKFACING) != 0u;
    let alpha = saturate(roughness_to_alpha(clamp(roughness_in, 0.0, 1.0)));
    var c = Closure();
    c.weight = max(color_in, vec3<f32>(0.0)) * w;
    c.sample_weight = closure_sample_weight(c.weight);
    @if(caustics_refractive_off) if (caustics_diffuse_ray()) { c.sample_weight = 0.0; }
    if (c.sample_weight > 0.0) {
        c.kind = CLOSURE_BSDF_MICROFACET_GGX_REFRACTION;
        c.N = valid_reflection_N;
        c.ior = select(ior, 1.0 / ior, backfacing);
        c.alpha_x = alpha;
        c.alpha_y = alpha;
        c.fresnel_type = FRESNEL_NONE;
        c.energy_scale = 1.0;
        closure_store(sd, *n, c);
        *n += 1u;
    }
}
"#;
    const APPEND_PRINCIPLED: &str = r#"fn closure_append_principled(
    sd: ptr<function, ShadingPoint>,
    n: ptr<function, u32>,
    tr_w: ptr<function, vec3<f32>>,
    w: f32,
    base_color_in: vec3<f32>,
    metallic_in: f32,
    roughness_in: f32,
    ior_in: f32,
    spec_ior_level_in: f32,
    spec_tint_in: vec3<f32>,
    aniso_in: f32,
    aniso_rot_in: f32,
    trans_w_in: f32,
    em_col_in: vec3<f32>,
    em_str_in: f32,
    N_in: vec3<f32>,
    T_in: vec3<f32>,
    thin_wall: bool,
    flags: u32,
) {
    if (!(w > 0.0)) { return; }
    (*sd).emission += svm_closure_emission_weight(em_col_in, em_str_in, w);
    let N = safe_normalize_fallback(N_in, (*sd).N);
    let wi = (*sd).wi;
    let valid_reflection_N = maybe_ensure_valid_specular_reflection((*sd).Ng, wi, N);
    let preserve = (flags & MATERIAL_FLAG_MULTISCATTER) != 0u;
    let base_color = max(base_color_in, vec3<f32>(0.0));
    let clamped_base_color = min(base_color, vec3<f32>(1.0));
    let metallic = clamp(metallic_in, 0.0, 1.0);
    let roughness = clamp(roughness_in, 0.0, 1.0);
    let ior = max(ior_in, 1e-5);
    let spec_ior_level = max(spec_ior_level_in, 0.0);
    let spec_tint = max(spec_tint_in, vec3<f32>(0.0));
    let trans_w = clamp(trans_w_in, 0.0, 1.0);
    let alpha = saturate(roughness_to_alpha(roughness));
    var alpha_x = alpha;
    var alpha_y = alpha;
    var T = vec3<f32>(0.0);
    if (has(F_ANISOTROPIC)) {
        let an = principled_anisotropy(roughness, clamp(aniso_in, 0.0, 1.0), aniso_rot_in, T_in, N);
        alpha_x = an.alpha_x;
        alpha_y = an.alpha_y;
        T = an.T;
    }
    var weight = vec3<f32>(w);
    if (metallic > 1e-5) {
        var c = Closure();
        c.weight = metallic * weight;
        c.sample_weight = closure_sample_weight(c.weight);
        @if(caustics_reflective_off) if (caustics_diffuse_ray()) { c.sample_weight = 0.0; }
        if (c.sample_weight > 0.0 && (*n) < MAX_CLOSURE) {
            c.kind = CLOSURE_BSDF_MICROFACET_GGX;
            c.N = valid_reflection_N;
            c.ior = 1.0;
            c.fresnel_type = FRESNEL_F82_TINT;
            c.f0 = clamped_base_color;
            if (has(F_ANISOTROPIC)) {
                c.alpha_x = alpha_x;
                c.alpha_y = alpha_y;
                c.T = T;
                let f = bsdf_microfacet_setup_fresnel_f82_tint_aniso(valid_reflection_N, wi, alpha_x, alpha_y, c.f0, min(spec_tint, vec3<f32>(1.0)), preserve);
                c.f90_or_b = f.b;
                c.sample_weight *= average(bsdf_microfacet_estimate_albedo_f82_tint_aniso(valid_reflection_N, wi, alpha_x, alpha_y, c.f0, true));
                c.energy_scale = f.energy_scale;
                if (preserve) {
                    c.weight *= f.weight;
                    c.sample_weight *= average(f.weight);
                }
            } else {
                c.alpha_x = alpha;
                c.alpha_y = alpha;
                let f = bsdf_microfacet_setup_fresnel_f82_tint(valid_reflection_N, wi, alpha, c.f0, min(spec_tint, vec3<f32>(1.0)), preserve);
                c.f90_or_b = f.b;
                c.sample_weight *= average(bsdf_microfacet_estimate_albedo_f82_tint(valid_reflection_N, wi, alpha, c.f0, true));
                c.energy_scale = f.energy_scale;
                if (preserve) {
                    c.weight *= f.weight;
                    c.sample_weight *= average(f.weight);
                }
            }
            if (c.sample_weight > 0.0) {
                closure_store(sd, *n, c);
                *n += 1u;
            }
        }
        weight *= 1.0 - metallic;
    }
    if (trans_w > 1e-5) {
        if (thin_wall) {
            @if(!caustics_reflective_off && !caustics_refractive_off) let fr = bsdf_thin_glass_fresnel(spec_tint, clamped_base_color, ior, dot(valid_reflection_N, wi));
            @if(caustics_reflective_off || caustics_refractive_off) let fr = caustics_thin_glass_fresnel(spec_tint, clamped_base_color, ior, dot(valid_reflection_N, wi));
            if (!all(fr.reflectance == vec3<f32>(0.0))) {
                var c = Closure();
                c.weight = fr.reflectance * trans_w * weight;
                c.sample_weight = closure_sample_weight(c.weight);
                if (c.sample_weight > 0.0 && (*n) < MAX_CLOSURE) {
                    c.kind = CLOSURE_BSDF_MICROFACET_GGX;
                    c.N = valid_reflection_N;
                    c.alpha_x = alpha;
                    c.alpha_y = alpha;
                    c.ior = 1.0;
                    c.fresnel_type = FRESNEL_NONE;
                    let e = bsdf_microfacet_setup_fresnel_constant(valid_reflection_N, wi, alpha, spec_tint);
                    c.energy_scale = e.energy_scale;
                    c.weight *= e.darkening;
                    c.sample_weight *= average(e.darkening);
                    if (c.sample_weight > 0.0) {
                        closure_store(sd, *n, c);
                        *n += 1u;
                    }
                }
            }
            if (!all(fr.transmittance == vec3<f32>(0.0))) {
                let trans_rough = bsdf_thin_glass_transmission_roughness(alpha, ior);
                let tw = fr.transmittance * trans_w * weight;
                let sw = closure_sample_weight(tw);
                if (sw > 0.0) {
                    if ((state.visibility & PATH_RAY_VISIBILITY_CAMERA) == 0u && roughness_is_almost_specular(trans_rough, trans_rough)) {
                        *tr_w += tw;
                    } else if ((*n) < MAX_CLOSURE) {
                        var c = Closure();
                        c.kind = CLOSURE_BSDF_THIN_GLASS_TRANSMISSION;
                        c.weight = tw;
                        c.sample_weight = sw;
                        c.N = -valid_reflection_N;
                        c.alpha_x = trans_rough;
                        c.alpha_y = trans_rough;
                        c.ior = 1.0;
                        c.fresnel_type = FRESNEL_NONE;
                        let e = bsdf_microfacet_setup_fresnel_constant(c.N, reflect(wi, valid_reflection_N), trans_rough, vec3<f32>(1.0));
                        c.energy_scale = e.energy_scale;
                        closure_store(sd, *n, c);
                        *n += 1u;
                    }
                }
            }
        } else {
            var c = Closure();
            c.weight = trans_w * weight;
            c.sample_weight = closure_sample_weight(c.weight);
            @if(caustics_reflective_off && caustics_refractive_off) if (caustics_diffuse_ray()) { c.sample_weight = 0.0; }
            if (c.sample_weight > 0.0 && (*n) < MAX_CLOSURE) {
                let backfacing = ((*sd).flag & SD_BACKFACING) != 0u;
                c.kind = CLOSURE_BSDF_MICROFACET_GGX_GLASS;
                c.N = valid_reflection_N;
                c.alpha_x = alpha;
                c.alpha_y = alpha;
                c.ior = select(ior, 1.0 / ior, backfacing);
                c.fresnel_type = FRESNEL_GENERALIZED_SCHLICK;
                c.f90_or_b = vec3<f32>(1.0);
                c.exponent = -ior;
                c.reflection_tint = vec3<f32>(1.0);
                c.transmission_tint = sqrt(clamped_base_color);
                @if(caustics_reflective_off) if (caustics_diffuse_ray()) { c.reflection_tint = vec3<f32>(0.0); }
                @if(caustics_refractive_off) if (caustics_diffuse_ray()) { c.transmission_tint = vec3<f32>(0.0); }
                let g = bsdf_microfacet_setup_fresnel_generalized_schlick_glass(valid_reflection_N, wi, alpha, c.ior, vec3<f32>(F0_from_ior(ior)) * spec_tint, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, preserve);
                c.f0 = g.f0;
                c.sample_weight *= average(bsdf_microfacet_estimate_albedo_generalized_schlick(valid_reflection_N, wi, alpha, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, true, true));
                c.energy_scale = g.energy_scale;
                if (preserve) {
                    c.weight *= g.weight;
                    c.sample_weight *= average(g.weight);
                }
                if (c.sample_weight > 0.0) {
                    closure_store(sd, *n, c);
                    *n += 1u;
                }
            }
        }
        weight *= 1.0 - trans_w;
    }
    let fe = principled_specular_f0_eta(ior, spec_ior_level);
    if (fe.y != 1.0) {
        var c = Closure();
        c.weight = weight;
        c.sample_weight = closure_sample_weight(c.weight);
        @if(caustics_reflective_off) if (caustics_diffuse_ray()) { c.sample_weight = 0.0; }
        if (c.sample_weight > 0.0 && (*n) < MAX_CLOSURE) {
            c.kind = CLOSURE_BSDF_MICROFACET_GGX;
            c.N = valid_reflection_N;
            c.ior = fe.y;
            c.fresnel_type = FRESNEL_GENERALIZED_SCHLICK;
            c.f90_or_b = vec3<f32>(1.0);
            c.exponent = -fe.y;
            c.reflection_tint = vec3<f32>(1.0);
            c.transmission_tint = vec3<f32>(0.0);
            let spec_f0 = fe.x * spec_tint;
            if (has(F_ANISOTROPIC)) {
                c.alpha_x = alpha_x;
                c.alpha_y = alpha_y;
                c.T = T;
                let g = bsdf_microfacet_setup_fresnel_generalized_schlick_aniso(valid_reflection_N, wi, alpha_x, alpha_y, c.ior, spec_f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, preserve);
                c.f0 = g.f0;
                c.sample_weight *= average(bsdf_microfacet_estimate_albedo_generalized_schlick_aniso(valid_reflection_N, wi, alpha_x, alpha_y, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, true, true));
                c.energy_scale = g.energy_scale;
                if (preserve) {
                    c.weight *= g.weight;
                    c.sample_weight *= average(g.weight);
                }
            } else {
                c.alpha_x = alpha;
                c.alpha_y = alpha;
                let g = bsdf_microfacet_setup_fresnel_generalized_schlick(valid_reflection_N, wi, alpha, c.ior, spec_f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, preserve);
                c.f0 = g.f0;
                c.sample_weight *= average(bsdf_microfacet_estimate_albedo_generalized_schlick(valid_reflection_N, wi, alpha, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, true, true));
                c.energy_scale = g.energy_scale;
                if (preserve) {
                    c.weight *= g.weight;
                    c.sample_weight *= average(g.weight);
                }
            }
            if (c.sample_weight > 0.0) {
                closure_store(sd, *n, c);
                *n += 1u;
                weight = closure_layering_weight(closure_albedo(c, wi), weight);
            }
        }
    }
    var dc = Closure();
    dc.weight = base_color * weight;
    dc.sample_weight = closure_sample_weight(dc.weight);
    if (dc.sample_weight > 0.0 && (*n) < MAX_CLOSURE) {
        dc.kind = CLOSURE_BSDF_DIFFUSE;
        dc.N = N;
        closure_store(sd, *n, dc);
        *n += 1u;
    }
}
"#;
    const THIN_PRINCIPLED_SHADOW: &str = r#"fn closure_thin_principled_shadow(
    sd: ptr<function, ShadingPoint>,
    w: f32,
    base_color_in: vec3<f32>,
    metallic_in: f32,
    roughness_in: f32,
    ior_in: f32,
    spec_tint_in: vec3<f32>,
    trans_w_in: f32,
    N_in: vec3<f32>,
) -> vec3<f32> {
    if (!(w > 0.0)) { return vec3<f32>(0.0); }
    let trans_w = clamp(trans_w_in, 0.0, 1.0);
    if (!(trans_w > 1e-5)) { return vec3<f32>(0.0); }
    let metallic = clamp(metallic_in, 0.0, 1.0);
    let base_w = select(w, (1.0 - metallic) * w, metallic > 1e-5);
    let tw_in = trans_w * base_w;
    if (!(tw_in > 0.0)) { return vec3<f32>(0.0); }
    let alpha = saturate(roughness_to_alpha(clamp(roughness_in, 0.0, 1.0)));
    let ior = max(ior_in, 1e-5);
    let trans_rough = bsdf_thin_glass_transmission_roughness(alpha, ior);
    if (!roughness_is_almost_specular(trans_rough, trans_rough)) { return vec3<f32>(0.0); }
    let N = safe_normalize_fallback(N_in, (*sd).N);
    let valid_N = maybe_ensure_valid_specular_reflection((*sd).Ng, (*sd).wi, N);
    let fr = bsdf_thin_glass_fresnel(max(spec_tint_in, vec3<f32>(0.0)), clamp(base_color_in, vec3<f32>(0.0), vec3<f32>(1.0)), ior, dot(valid_N, (*sd).wi));
    let tw = fr.transmittance * tw_in;
    if (!(closure_sample_weight(tw) > 0.0)) { return vec3<f32>(0.0); }
    return tw;
}
"#;
    let mut out = String::new();
    if code.contains("closure_append_glass(") {
        out.push_str(APPEND_GLASS);
    }
    if code.contains("closure_append_refraction(") {
        out.push_str(APPEND_REFRACTION);
    }
    if code.contains("closure_append_principled(") {
        out.push_str(APPEND_PRINCIPLED);
    }
    if code.contains("closure_thin_principled_shadow(") {
        out.push_str(THIN_PRINCIPLED_SHADOW);
    }
    out
}

/// 多闭包组合图（`closure: "graph"`）的函数与分发代码，拼入 `shader.wgsl` 的 `closure-graph-` 标记。
pub fn closure_kernel_code(graphs: &[(u32, String)]) -> (String, String) {
    if graphs.is_empty() {
        return (String::new(), String::new());
    }
    let groups = group_graphs(graphs);
    let (mut functions, mut cases) = (String::new(), String::new());
    for (k, (slots, body)) in groups.iter().enumerate() {
        let indented: String = body.lines().map(|l| format!("    {l}\n")).collect();
        functions.push_str(&format!("fn node_graph_closure_{k}(sd: ptr<function, ShadingPoint>, width: f32, flags: u32) {{\n{indented}}}\n"));
        let list = slots.iter().map(|s| format!("{s}u")).collect::<Vec<_>>().join(", ");
        cases.push_str(&format!("            case {list}: {{ node_graph_closure_{k}(sd, width, flags); }}\n"));
    }
    let dispatch = format!("        switch (mi) {{\n{cases}            default: {{}}\n        }}\n");
    (functions, dispatch)
}

/// 透明/闭包组合图精简阴影求值的函数与分发代码，拼入 `shader.wgsl` 的 `closure-graph-functions` 与 `shadow-graph-dispatch` 标记。
pub fn shadow_kernel_code(graphs: &[(u32, String)]) -> (String, String) {
    if graphs.is_empty() {
        return (String::new(), String::new());
    }
    let groups = group_graphs(graphs);
    let (mut functions, mut cases) = (String::new(), String::new());
    for (k, (slots, body)) in groups.iter().enumerate() {
        let indented: String = body.lines().map(|l| format!("    {l}\n")).collect();
        functions.push_str(&format!("fn node_graph_shadow_{k}(sd: ptr<function, ShadingPoint>, width: f32) -> vec3<f32> {{\n{indented}}}\n"));
        let list = slots.iter().map(|s| format!("{s}u")).collect::<Vec<_>>().join(", ");
        cases.push_str(&format!("            case {list}: {{ return node_graph_shadow_{k}(&sd_s, 0.0); }}\n"));
    }
    let dispatch = format!("        switch (mi) {{\n{cases}            default: {{}}\n        }}\n");
    (functions, dispatch)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// 实际工程里出现最多的一种材质：倒角接法线，遮蔽经平滑阶梯后混底色、压金属度、抬粗糙度。
    fn inked() -> Value {
        let t = json!({ "node": "edge", "output": "result" });
        json!({
            "nodes": [
                { "id": "round", "type": "bevel", "samples": 4, "inputs": { "radius": 0.0035 } },
                { "id": "occ", "type": "ambient_occlusion", "samples": 8, "inside": false, "onlyLocal": false, "inputs": { "distance": 0.03 } },
                { "id": "edge", "type": "map_range", "dataType": "float", "interpolation": "smoothstep", "clamp": true,
                  "inputs": { "value": { "node": "occ", "output": "ao" }, "fromMin": 0.52, "fromMax": 0.9, "toMin": 0.0, "toMax": 1.0 } },
                { "id": "ink", "type": "mix", "blend": "mix", "clamp": false, "inputs": { "fac": t, "color1": [0.004, 0.004, 0.005], "color2": [0.7, 0.1, 0.1] } },
                { "id": "metal", "type": "map_range", "dataType": "float", "interpolation": "linear", "clamp": true,
                  "inputs": { "value": t, "fromMin": 0.0, "fromMax": 1.0, "toMin": 0.0, "toMax": 1.0 } },
                { "id": "rough", "type": "map_range", "dataType": "float", "interpolation": "linear", "clamp": true,
                  "inputs": { "value": t, "fromMin": 0.0, "fromMax": 1.0, "toMin": 0.65, "toMax": 0.4 } }
            ],
            "outputs": {
                "normal": { "node": "round", "output": "normal" },
                "baseColor": { "node": "ink", "output": "color" },
                "metallic": { "node": "metal", "output": "result" },
                "roughness": { "node": "rough", "output": "result" }
            }
        })
    }

    fn build(v: &Value) -> R<String> {
        compile(&Graph::parse(v, "g")?, "paint", "g")
    }

    #[test]
    fn a_real_material_compiles_to_this_text() {
        let want = "\
let v0 = svm_ao(sd, (*sd).N, 0.03, 8u, false);
let v1 = svm_node_map_range(2u, true, v0, 0.52, 0.9, 0.0, 1.0);
let v2 = svm_node_mix_blend(false, v1, vec3f(0.004, 0.004, 0.005), vec3f(0.7, 0.1, 0.1));
let v3 = svm_node_map_range(0u, true, v1, 0.0, 1.0, 0.0, 1.0);
let v4 = svm_bevel(sd, 0.0035, 4u);
let v5 = svm_node_map_range(0u, true, v1, 0.0, 1.0, 0.65, 0.4);
o.base_color = max(v2, vec3f(0.0));
o.metallic = min(max(v3, 0.0), 1.0);
o.N = safe_normalize_fallback(v4, (*sd).N);
o.roughness = min(max(v5, 0.0), 1.0);
";
        assert_eq!(build(&inked()).unwrap(), want);
    }

    /// 同一张图：编两遍、节点倒着排、id 全换名字，出来的文本都逐字节相同。
    #[test]
    fn the_text_does_not_depend_on_node_order_or_ids() {
        let a = build(&inked()).unwrap();
        assert_eq!(build(&inked()).unwrap(), a);
        let mut g = inked();
        g["nodes"].as_array_mut().unwrap().reverse();
        assert_eq!(build(&g).unwrap(), a);
        let renamed = inked().to_string().replace("\"occ\"", "\"z9\"").replace("\"edge\"", "\"a0\"").replace("\"round\"", "\"m\"");
        assert_eq!(build(&serde_json::from_str(&renamed).unwrap()).unwrap(), a);
    }

    #[test]
    fn links_convert_types_as_cycles_does() {
        let g = json!({
            "nodes": [
                { "id": "c", "type": "mix", "blend": "mix", "clamp": true, "inputs": { "fac": 0.25, "color1": [0.0, 0.0, 0.0], "color2": [1.0, 1.0, 1.0] } },
                { "id": "m", "type": "math", "operation": "multiply_add", "clamp": false, "inputs": { "a": { "node": "c", "output": "color" }, "b": -2.0, "c": 1e-5 } }
            ],
            "outputs": { "baseColor": { "node": "m", "output": "value" }, "roughness": { "node": "c", "output": "color" } }
        });
        let want = "\
let v0 = svm_node_mix_blend(true, 0.25, vec3f(0.0, 0.0, 0.0), vec3f(1.0, 1.0, 1.0));
let v1 = svm_node_math(36u, false, svm_convert_color_to_float(v0), (-2.0), 1e-5);
o.base_color = max(vec3f(v1), vec3f(0.0));
o.roughness = min(max(svm_convert_color_to_float(v0), 0.0), 1.0);
";
        assert_eq!(build(&g).unwrap(), want);
    }

    /// 新版 Mix 的三种数据类型与拆合向量：颜色那种与旧版 MixRGB 调同一个函数（MixRGB 的系数总夹）；拆合向量逐个分量。
    #[test]
    fn mix_and_separate_combine_compile_to_these_calls() {
        let g = json!({
            "nodes": [
                { "id": "f", "type": "mix_float", "clampFactor": false, "inputs": { "factor": 1.5, "a": 0.25, "b": { "node": "s", "output": "y" } } },
                { "id": "v", "type": "mix_vector", "factorMode": "uniform", "clampFactor": true,
                  "inputs": { "factor": { "node": "f", "output": "result" }, "a": [1.0, 2.0, 3.0], "b": { "node": "c", "output": "vector" } } },
                { "id": "k", "type": "mix_color", "blendType": "mix", "clampFactor": true, "clampResult": false,
                  "inputs": { "factor": { "node": "s", "output": "x" }, "a": [0.1, 0.2, 0.3], "b": { "node": "v", "output": "result" } } },
                { "id": "s", "type": "separate_xyz", "inputs": { "vector": [0.5, 0.25, 0.125] } },
                { "id": "c", "type": "combine_xyz", "inputs": { "x": { "node": "s", "output": "z" }, "y": 0.0, "z": 1.0 } }
            ],
            "outputs": { "baseColor": { "node": "k", "output": "result" }, "roughness": { "node": "f", "output": "result" } }
        });
        let want = "\
let v0 = svm_node_separate_vector(2u, vec3f(0.5, 0.25, 0.125));
let v1 = svm_node_combine_vector(v0, 0.0, 1.0);
let v2 = svm_node_separate_vector(1u, vec3f(0.5, 0.25, 0.125));
let v3 = svm_node_mix_float(false, 1.5, 0.25, v2);
let v4 = svm_node_mix_vector(true, v3, vec3f(1.0, 2.0, 3.0), v1);
let v5 = svm_node_separate_vector(0u, vec3f(0.5, 0.25, 0.125));
let v6 = svm_node_mix_color(true, false, v5, vec3f(0.1, 0.2, 0.3), v4);
o.base_color = max(v6, vec3f(0.0));
o.roughness = min(max(v3, 0.0), 1.0);
";
        assert_eq!(build(&g).unwrap(), want);
        let edit = |f: &dyn Fn(&mut Value)| {
            let mut g = g.clone();
            f(&mut g);
            code_of(g)
        };
        let (code, msg) = edit(&|g| g["nodes"][1]["factorMode"] = json!("non_uniform"));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("factorMode = non_uniform"), "{msg}");
        let (code, msg) = edit(&|g| g["nodes"][2]["blendType"] = json!("multiply"));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("blendType = multiply"), "{msg}");
        assert_eq!(edit(&|g| g["nodes"][0]["inputs"]["a"] = json!([0.0, 0.0, 0.0])).0, BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][3]["inputs"]["vector"] = json!(0.5)).0, BAD_VALUE);
    }

    /// 层权重（法线来自几何法线节点）、波纹、Voronoi 各一个，接到底色、金属度、粗糙度上。
    pub(crate) fn layered() -> Value {
        let co = json!({ "node": "co", "output": "object" });
        json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "n", "type": "geometry", "inputs": {} },
                { "id": "lw", "type": "layer_weight", "inputs": { "blend": 0.45, "normal": { "node": "n", "output": "normal" } } },
                { "id": "w", "type": "wave_texture", "waveType": "bands", "bandsDirection": "z", "ringsDirection": "x", "waveProfile": "sin",
                  "inputs": { "vector": co, "scale": 3.0, "distortion": 0.0, "detail": 2.0, "detailScale": 1.0, "detailRoughness": 0.5, "phaseOffset": 0.0 } },
                { "id": "v", "type": "voronoi_texture", "dimensions": "3d", "feature": "f1", "distance": "chebychev", "normalize": false,
                  "inputs": { "vector": co, "scale": 5.0, "detail": 0.0, "roughness": 0.5, "lacunarity": 2.0, "randomness": 1.0 } },
                { "id": "m", "type": "math", "operation": "multiply_add", "clamp": false,
                  "inputs": { "a": { "node": "lw", "output": "facing" }, "b": { "node": "w", "output": "fac" }, "c": { "node": "v", "output": "distance" } } }
            ],
            "outputs": { "baseColor": { "node": "v", "output": "color" }, "roughness": { "node": "m", "output": "value" }, "metallic": { "node": "lw", "output": "fresnel" } }
        })
    }

    /// 层权重（法线来自几何法线节点）、波纹、Voronoi 编成这些调用；Voronoi 的度量与特征、层权重读着色点的来路与背面标志。
    #[test]
    fn layer_weight_wave_and_voronoi_compile_to_these_calls() {
        let g = layered();
        let want = "\
let v0 = node_graph_texco_object(sd, width, 0u, 0.0);
let v1 = svm_node_tex_voronoi_f1_3d_color(2u, false, v0, 5.0, 0.0, 0.5, 2.0, 1.0);
let v2 = svm_geometry_normal((*sd).N);
let v3 = svm_layer_weight_fresnel(0.45, v2, (*sd).wi, ((*sd).flag & SD_BACKFACING) != 0u);
let v4 = svm_layer_weight_facing(0.45, v2, (*sd).wi);
let v5 = svm_node_tex_wave(0u, 2u, 0u, 0u, v0, 3.0, 0.0, 2.0, 1.0, 0.5, 0.0);
let v6 = svm_node_tex_voronoi_f1_3d_distance(2u, false, v0, 5.0, 0.0, 0.5, 2.0, 1.0);
let v7 = svm_node_math(36u, false, v4, v5, v6);
o.base_color = max(v1, vec3f(0.0));
o.metallic = min(max(v3, 0.0), 1.0);
o.roughness = min(max(v7, 0.0), 1.0);
";
        assert_eq!(build(&g).unwrap(), want);
        let edit = |f: &dyn Fn(&mut Value)| {
            let mut g = g.clone();
            f(&mut g);
            code_of(g)
        };
        for (i, key, value) in [(4, "distance", "minkowski"), (4, "feature", "f2"), (4, "dimensions", "2d")] {
            let (code, msg) = edit(&|g| g["nodes"][i][key] = json!(value));
            assert_eq!(code, UNSUPPORTED, "{key}");
            assert!(msg.contains(&format!("{key} = {value}")), "{msg}");
        }
        assert_eq!(edit(&|g| g["nodes"][3]["waveProfile"] = json!("square")).0, BAD_VALUE);
        // 波纹的细节只收常数、不超过 31（扭曲的倍频数照 Cycles 不封顶，核心编译时要知道上限）
        assert_eq!(build(&{ let mut g = g.clone(); g["nodes"][3]["inputs"]["detail"] = json!(31.0); g }).map(|_| ()), Ok(()));
        let (code, msg) = edit(&|g| g["nodes"][3]["inputs"]["detail"] = json!(31.5));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("detail = 31.5 超过核心的上限 31"), "{msg}");
        let (code, msg) = edit(&|g| g["nodes"][3]["inputs"]["detail"] = json!({ "node": "lw", "output": "facing" }));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("detail 接线核心还不支持"), "{msg}");
        // 下限 0：旧场景包里扭曲开着、细节写 −1（还有更小的、带小数的）照收，编出的调用原样带着这个数，着色器的 noise_fbm_3d
        // 把倍频数夹到至少一层（旧版的单层行为，不出 0/0；fncheck 的 noise_fbm_3d_wave_legacy 在显卡上核对）
        for d in [-1.0, -1.5, -7.0] {
            let mut legacy = g.clone();
            legacy["nodes"][3]["inputs"]["distortion"] = json!(2.0);
            legacy["nodes"][3]["inputs"]["detail"] = json!(d);
            let code = build(&legacy).unwrap_or_else(|e| panic!("旧包的细节 {d}：{}", e.message));
            assert!(code.contains(&format!("svm_node_tex_wave(0u, 2u, 0u, 0u, v0, 3.0, 2.0, {}, 1.0, 0.5, 0.0)", lit(d))), "{code}");
        }
        // 能力表的下限本身照拒：拿掉为旧包留的 legacyBelowMin，同样的 −1 报 BAD_VALUE
        let mut caps: Value = serde_json::from_str(CAPS).unwrap();
        caps["nodes"]["wave_texture"]["inputs"]["detail"].as_object_mut().unwrap().remove("legacyBelowMin");
        let mut low = g.clone();
        low["nodes"][3]["inputs"]["detail"] = json!(-1.0);
        let e = compile_with(&caps, &Graph::parse(&low, "g").unwrap(), "paint", "g", ValueGraphContext::default()).unwrap_err();
        assert_eq!(e.code, BAD_VALUE);
        assert!(e.message.contains("detail = -1 低于下限 0"), "{}", e.message);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["normal"] = json!(0.5)).0, BAD_VALUE);
    }

    fn code_of(v: Value) -> (&'static str, String) {
        let e = build(&v).unwrap_err();
        (e.code, format!("{} | {}", e.at, e.message))
    }

    /// 不支持的东西编译时报登记过的码，说明里有材质名与节点 id；不连到输出的节点也查。
    #[test]
    fn what_is_not_supported_is_an_error_that_names_the_material_and_the_node() {
        let with = |node: Value| {
            let mut g = inked();
            g["nodes"].as_array_mut().unwrap().push(node);
            g
        };
        let (code, msg) = code_of(with(json!({ "id": "grain", "type": "attribute", "inputs": {} })));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("g.nodes[6].type") && msg.contains("材质 paint 的节点 grain（attribute）"), "{msg}");
        let (code, msg) = code_of(with(json!({ "id": "x", "type": "hologram", "inputs": {} })));
        assert_eq!(code, UNKNOWN_NODE);
        assert!(msg.contains("材质 paint 的节点 x（hologram）"), "{msg}");
        let (code, msg) = code_of(with(json!({ "id": "s", "type": "math", "operation": "sine", "clamp": false, "inputs": { "a": 1.0, "b": 0.0, "c": 0.0 } })));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("节点 s（math）的 operation = sine"), "{msg}");
        let (code, _) = code_of(with(json!({ "id": "o", "type": "ambient_occlusion", "samples": 8, "inside": true, "onlyLocal": false, "inputs": { "distance": 1.0 } })));
        assert_eq!(code, UNSUPPORTED);
        let (code, msg) = code_of(with(json!({ "id": "sub", "type": "subsurface_scattering", "inputs": {} })));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("材质 paint 的节点 sub（subsurface_scattering）"), "{msg}");
        let mut g = inked();
        g["outputs"]["coatWeight"] = json!({ "node": "edge", "output": "result" });
        assert_eq!(code_of(g).0, UNKNOWN_KEY);
        let mut g_em = inked();
        g_em["outputs"]["emissionStrength"] = json!({ "node": "edge", "output": "result" });
        assert!(build(&g_em).is_ok());
    }

    #[test]
    fn malformed_graphs_are_refused() {
        let edit = |f: &dyn Fn(&mut Value)| {
            let mut g = inked();
            f(&mut g);
            code_of(g).0
        };
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["value"] = json!({ "node": "nobody", "output": "ao" })), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["value"] = json!({ "node": "occ", "output": "color" })), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["value"] = json!({ "node": "metal", "output": "result" })), BAD_VALUE, "环");
        assert_eq!(edit(&|g| g["nodes"][3]["inputs"]["color1"] = json!(0.5)), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["fromMin"] = json!([0.0, 0.0, 0.0])), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["fromMin"] = json!(1e39)), BAD_VALUE);
        assert_eq!(edit(&|g| { g["nodes"][2]["inputs"].as_object_mut().unwrap().remove("toMax"); }), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["extra"] = json!(1.0)), UNKNOWN_KEY);
        assert_eq!(edit(&|g| g["nodes"][2]["bogus"] = json!(1)), UNKNOWN_KEY);
        assert_eq!(edit(&|g| { g["nodes"][2].as_object_mut().unwrap().remove("clamp"); }), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["interpolation"] = json!("cubic")), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][0]["samples"] = json!(0)), BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][1]["id"] = json!("round")), BAD_VALUE);
        assert_eq!(edit(&|g| g["outputs"]["sheen"] = json!({ "node": "edge", "output": "result" })), UNKNOWN_KEY);
        assert_eq!(edit(&|g| g["outputs"]["roughness"] = json!(0.5)), BAD_VALUE);
        assert_eq!(edit(&|g| g["extra"] = json!(1)), UNKNOWN_KEY);
    }

    /// 能力表自己：支持的节点每个输出都有 emit，emit 里的 {名字} 都是它的选项或输入，选项的写法是三种之一；
    /// 不支持的节点都写了原因；emit 调的函数在 svm.wgsl 或内核里有。
    #[test]
    fn the_capability_table_is_well_formed() {
        let caps: Value = serde_json::from_str(CAPS).unwrap();
        let library = format!("{}{}{KERNEL_HELPERS}", include_str!("../../shaders/svm.wgsl"), include_str!("../shaders/shader.wgsl"));
        for (name, n) in caps["nodes"].as_object().unwrap() {
            assert!(n["blender"].as_str().is_some_and(|b| b.starts_with("ShaderNode")), "{name}");
            if n["status"] != "supported" {
                assert_eq!(n["status"], "unsupported", "{name}");
                assert!(n["reason"].as_str().is_some_and(|r| !r.is_empty()), "{name}");
                continue;
            }
            assert!(n["source"].as_str().is_some_and(|s| s.contains("kernel/svm/")), "{name} 要写出处");
            let empty = Map::new();
            let options = n.get("options").and_then(Value::as_object).unwrap_or(&empty);
            for (o, spec) in options {
                assert!(["enum", "bool", "int", "elements"].iter().any(|k| spec.get(*k).is_some()), "{name}.{o}");
            }
            let inputs = n["inputs"].as_object().unwrap();
            inputs.values().for_each(|t| { ty(t); });
            // 凹凸节点的高度另有偏 dx、dy 两遍；坐标节点的 emit 里有这一遍的偏移与滤波宽度
            let mut extra: Vec<String> = vec![];
            if let Some(b) = n.get("bump") {
                let (h, fw) = (b["height"].as_str().unwrap(), b["filterWidth"].as_str().unwrap());
                assert!(ty(&inputs[h]) == Ty::Float && ty(&inputs[fw]) == Ty::Float, "{name}");
                assert!(inputs[fw]["constantOnly"].as_str().is_some_and(|r| !r.is_empty()), "{name}: 滤波宽度只收常数，要在输入的定义里写明");
                extra.extend([format!("{h}_dx"), format!("{h}_dy")]);
            }
            if n.get("position").is_some_and(|p| p == true) {
                extra.extend(["bump_offset".to_string(), "bump_filter_width".to_string()]);
            }
            for (o, out) in n["outputs"].as_object().unwrap() {
                if ty(&out["type"]) == Ty::Closure {
                    continue;
                }
                let emit = out["emit"].as_str().unwrap();
                let function = emit.split('(').next().unwrap();
                assert!(library.contains(&format!("fn {function}(")), "{name}.{o}: 没有函数 {function}");
                for part in emit.split('{').skip(1) {
                    let key = part.split('}').next().unwrap();
                    assert!(options.contains_key(key) || inputs.contains_key(key) || extra.iter().any(|e| e == key), "{name}.{o}: emit 里的 {{{key}}} 不是选项也不是输入");
                }
            }
        }
        for (name, o) in caps["outputs"].as_object().unwrap() {
            ty(&o["type"]);
            if o["status"] == "supported" && !matches!(name.as_str(), "subsurfaceRadius" | "subsurfaceScale" | "emissionColor" | "emissionStrength" | "strength" | "surface") {
                assign(name, "x");
            }
        }
        // subsurfaceRadius / subsurfaceScale 合写为 o.subsurface_radius；emissionColor / emissionStrength / strength 合写为 o.emission；surface 走闭包组合图
        assert_eq!(caps["outputs"]["subsurfaceRadius"]["status"], "supported");
        assert_eq!(caps["outputs"]["subsurfaceScale"]["status"], "supported");
        assert_eq!(caps["outputs"]["emissionColor"]["status"], "supported");
        assert_eq!(caps["outputs"]["emissionStrength"]["status"], "supported");
        assert_eq!(caps["outputs"]["strength"]["status"], "supported");
        assert_eq!(caps["outputs"]["surface"]["status"], "supported");
    }

    /// 实际工程里的颗粒凹凸：物体坐标 → Mapping → 噪声当高度，相机距离经范围映射淡出强度。
    pub(crate) fn grainy() -> Value {
        let co = json!({ "node": "co", "output": "object" });
        json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "map", "type": "mapping", "vectorType": "point", "inputs": { "vector": co, "location": [0.0, 0.0, 0.0], "rotation": [0.0, 0.0, 0.0], "scale": [1.0, 1.0, 2.0] } },
                { "id": "grain", "type": "noise_texture", "dimensions": "3d", "noiseType": "fbm", "normalize": true,
                  "inputs": { "vector": { "node": "map", "output": "vector" }, "scale": 40.0, "detail": 2.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                { "id": "cam", "type": "camera", "inputs": {} },
                { "id": "fade", "type": "map_range", "dataType": "float", "interpolation": "linear", "clamp": true,
                  "inputs": { "value": { "node": "cam", "output": "viewDistance" }, "fromMin": 2.0, "fromMax": 8.0, "toMin": 0.3, "toMax": 0.0 } },
                { "id": "b", "type": "bump", "invert": false,
                  "inputs": { "strength": { "node": "fade", "output": "result" }, "distance": 0.01, "filterWidth": 0.1, "height": { "node": "grain", "output": "fac" } } },
                { "id": "r", "type": "math", "operation": "multiply_add", "clamp": false, "inputs": { "a": { "node": "grain", "output": "fac" }, "b": 0.2, "c": 0.3 } }
            ],
            "outputs": { "normal": { "node": "b", "output": "normal" }, "roughness": { "node": "r", "output": "value" } }
        })
    }

    /// 凹凸的高度在着色点与偏 dx、dy 处各求一遍：坐标、Mapping、噪声各三份，相机距离与强度只求一次；粗糙度与凹凸共用着色点那一份噪声。
    #[test]
    fn a_bump_evaluates_its_height_three_times() {
        let want = "\
let v0 = node_graph_texco_object(sd, width, 0u, 0.0);
let v1 = svm_mapping_point(v0, vec3f(0.0, 0.0, 0.0), vec3f(0.0, 0.0, 0.0), vec3f(1.0, 1.0, 2.0));
let v2 = svm_node_tex_noise_fbm_3d(v1, 40.0, 2.0, 0.5, 2.0, 0.0, true);
let v3 = node_graph_texco_object(sd, width, 1u, 0.1);
let v4 = svm_mapping_point(v3, vec3f(0.0, 0.0, 0.0), vec3f(0.0, 0.0, 0.0), vec3f(1.0, 1.0, 2.0));
let v5 = svm_node_tex_noise_fbm_3d(v4, 40.0, 2.0, 0.5, 2.0, 0.0, true);
let v6 = node_graph_texco_object(sd, width, 2u, 0.1);
let v7 = svm_mapping_point(v6, vec3f(0.0, 0.0, 0.0), vec3f(0.0, 0.0, 0.0), vec3f(1.0, 1.0, 2.0));
let v8 = svm_node_tex_noise_fbm_3d(v7, 40.0, 2.0, 0.5, 2.0, 0.0, true);
let v9 = svm_camera_view_distance((*sd).P, P.cam_pos.xyz);
let v10 = svm_node_map_range(0u, true, v9, 2.0, 8.0, 0.3, 0.0);
let v11 = svm_node_set_bump((*sd).N, (*sd).Ng, width, v2, v5, v8, v10, 0.01, false, 0.1);
let v12 = svm_node_math(36u, false, v2, 0.2, 0.3);
o.N = safe_normalize_fallback(v11, (*sd).N);
o.roughness = min(max(v12, 0.0), 1.0);
";
        assert_eq!(build(&grainy()).unwrap(), want);
    }

    #[test]
    fn bump_inputs_that_the_core_cannot_take_are_refused() {
        let edit = |f: &dyn Fn(&mut Value)| {
            let mut g = grainy();
            f(&mut g);
            code_of(g)
        };
        let (code, msg) = edit(&|g| g["nodes"][5]["inputs"]["filterWidth"] = json!({ "node": "grain", "output": "fac" }));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("filterWidth") && msg.contains("只收常数"), "{msg}");
        // 凹凸的高度里又接凹凸
        let (code, msg) = edit(&|g| {
            g["nodes"].as_array_mut().unwrap().push(json!({ "id": "b2", "type": "bump", "invert": false, "inputs": { "strength": 1.0, "distance": 0.1, "filterWidth": 0.1, "height": { "node": "len", "output": "value" } } }));
            g["nodes"].as_array_mut().unwrap().push(json!({ "id": "len", "type": "vector_math", "operation": "length", "inputs": { "a": { "node": "b", "output": "normal" }, "b": [0.0, 0.0, 0.0] } }));
            g["outputs"]["normal"] = json!({ "node": "b2", "output": "normal" });
        });
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("接在另一个凹凸节点的高度上"), "{msg}");
        // 色带：色标个数（< 2 或 > 16 报 contract.unsupported-input）、次序、写法与有限性
        let ramp = |elements: Value| {
            code_of(json!({ "nodes": [{ "id": "c", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb", "elements": elements, "inputs": { "fac": 0.5 } }],
                            "outputs": { "baseColor": { "node": "c", "output": "color" } } })).0
        };
        let stop = |p: f64| json!({ "position": p, "color": [1.0, 0.0, 0.0] });
        assert_eq!(ramp(json!([])), UNSUPPORTED);
        assert_eq!(ramp(json!([stop(0.2)])), UNSUPPORTED);
        let stops17: Vec<Value> = (0..17).map(|k| stop(k as f64 / 16.0)).collect();
        assert_eq!(ramp(Value::Array(stops17)), UNSUPPORTED);
        assert_eq!(ramp(json!([stop(0.6), stop(0.5)])), BAD_VALUE);
        assert_eq!(ramp(json!([stop(-0.1), stop(0.5)])), BAD_VALUE);
        assert_eq!(ramp(json!([stop(0.2), stop(1.1)])), BAD_VALUE);
        assert_eq!(ramp(json!([stop(0.2), { "position": 0.5, "color": [1.0, 0.0] }])), BAD_VALUE);
        assert_eq!(ramp(json!([stop(0.2), { "position": 0.5, "color": [1e39, 0.0, 0.0] }])), BAD_VALUE);
        assert_eq!(ramp(json!([stop(0.2), { "position": 0.5, "color": [1.0, 0.0, 0.0], "alpha": 1.0 }])), UNKNOWN_KEY);
        assert_eq!(ramp(json!({})), BAD_VALUE);
    }

    /// 多色标色带（2/4/8/16 色标与重合色标）与 `bump.normal` 串联（Bevel → Bump、两级 Bump → Bump）。
    #[test]
    fn multi_stop_rgb_ramp_and_chained_bump_normal_compile_cleanly() {
        let ramp_graph = |stops: Vec<(f64, [f64; 3])>| {
            let els: Vec<Value> = stops.into_iter().map(|(p, c)| json!({ "position": p, "color": c })).collect();
            json!({
                "nodes": [{ "id": "r", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb", "elements": els, "inputs": { "fac": 0.35 } }],
                "outputs": { "baseColor": { "node": "r", "output": "color" } }
            })
        };
        // 2 色标保留紧凑 svm_rgb_ramp_linear2
        let g2 = build(&ramp_graph(vec![(0.0, [0.0, 0.0, 0.0]), (1.0, [1.0, 0.5, 0.25])])).unwrap();
        assert!(g2.contains("svm_rgb_ramp_linear2(0.35, 0.0, vec3f(0.0, 0.0, 0.0), 1.0, vec3f(1.0, 0.5, 0.25))"), "{g2}");
        // 4 色标含重合色标走 svm_rgb_ramp_linear16 并用末色标补齐至 16 个 vec4f
        let g4 = build(&ramp_graph(vec![
            (0.0, [0.1, 0.2, 0.3]),
            (0.4, [0.4, 0.5, 0.6]),
            (0.4, [0.7, 0.8, 0.9]),
            (1.0, [1.0, 0.0, 0.5]),
        ])).unwrap();
        assert!(g4.contains("svm_rgb_ramp_linear16(0.35, "), "{g4}");
        assert_eq!(g4.matches("vec4f(").count(), 16, "{g4}");
        assert!(g4.contains("vec4f(0.4, 0.5, 0.6, 0.4), vec4f(0.7, 0.8, 0.9, 0.4)"), "{g4}");
        // 8 色标与 16 色标均可编译
        let stops8: Vec<(f64, [f64; 3])> = (0..8).map(|k| (k as f64 / 7.0, [k as f64 / 7.0, 0.2, 1.0 - k as f64 / 7.0])).collect();
        let g8 = build(&ramp_graph(stops8)).unwrap();
        assert!(g8.contains("svm_rgb_ramp_linear16(") && g8.matches("vec4f(").count() == 16, "{g8}");
        let stops16: Vec<(f64, [f64; 3])> = (0..16).map(|k| (k as f64 / 15.0, [k as f64 / 15.0, 0.5, 0.0])).collect();
        let g16 = build(&ramp_graph(stops16)).unwrap();
        assert!(g16.contains("svm_rgb_ramp_linear16(") && g16.matches("vec4f(").count() == 16, "{g16}");

        // Bevel → Bump.Normal → Bump2.Normal 串联编译，且阴影精简模式下 Bevel 回退 (*sd).N
        let co = json!({ "node": "co", "output": "object" });
        let chained = json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "n1", "type": "noise_texture", "dimensions": "3d", "noiseType": "fbm", "normalize": true,
                  "inputs": { "vector": co, "scale": 3.0, "detail": 2.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                { "id": "n2", "type": "noise_texture", "dimensions": "3d", "noiseType": "fbm", "normalize": true,
                  "inputs": { "vector": co, "scale": 12.0, "detail": 2.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                { "id": "bev", "type": "bevel", "samples": 4, "inputs": { "radius": 0.02 } },
                { "id": "b1", "type": "bump", "invert": false,
                  "inputs": { "strength": 0.8, "distance": 0.2, "filterWidth": 0.1, "height": { "node": "n1", "output": "fac" }, "normal": { "node": "bev", "output": "normal" } } },
                { "id": "b2", "type": "bump", "invert": true,
                  "inputs": { "strength": 0.6, "distance": 0.05, "filterWidth": 0.1, "height": { "node": "n2", "output": "fac" }, "normal": { "node": "b1", "output": "normal" } } }
            ],
            "outputs": { "normal": { "node": "b2", "output": "normal" } }
        });
        let cbody = build(&chained).unwrap();
        assert!(cbody.contains("svm_bevel(sd, 0.02, 4u);"), "{cbody}");
        assert!(cbody.contains("svm_node_set_bump(v"), "{cbody}");
        assert_eq!(cbody.matches("svm_node_set_bump(").count(), 2, "{cbody}");
        assert!(!cbody.contains("svm_node_set_bump((*sd).N,"), "两级 Bump 均接了输入法线，不应回退 (*sd).N：\n{cbody}");

        // 合法串联（Bevel → Bump1 → Bump2）的产出接入第三个 Bump 的高度仍被防嵌套守卫拦截
        let mut nested = chained.clone();
        nested["nodes"].as_array_mut().unwrap().push(json!({
            "id": "len", "type": "vector_math", "operation": "length",
            "inputs": { "a": { "node": "b2", "output": "normal" }, "b": [0.0, 0.0, 0.0] }
        }));
        nested["nodes"].as_array_mut().unwrap().push(json!({
            "id": "b3", "type": "bump", "invert": false,
            "inputs": { "strength": 1.0, "distance": 0.1, "filterWidth": 0.1, "height": { "node": "len", "output": "value" } }
        }));
        nested["outputs"]["normal"] = json!({ "node": "b3", "output": "normal" });
        let (code, msg) = code_of(nested);
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("接在另一个凹凸节点的高度上"), "{msg}");

        // 即使上游 Bump 的高度是常数（moves == false），经 LayerWeight 接入下一级 Bump.Height 同样必须拒收
        let const_bump_in_height = json!({
            "nodes": [
                { "id": "b1", "type": "bump", "invert": false,
                  "inputs": { "strength": 0.5, "distance": 0.1, "filterWidth": 0.1, "height": 0.5 } },
                { "id": "lw", "type": "layer_weight",
                  "inputs": { "blend": 0.5, "normal": { "node": "b1", "output": "normal" } } },
                { "id": "b2", "type": "bump", "invert": false,
                  "inputs": { "strength": 0.8, "distance": 0.1, "filterWidth": 0.1, "height": { "node": "lw", "output": "fresnel" } } }
            ],
            "outputs": { "normal": { "node": "b2", "output": "normal" } }
        });
        let (code_c, msg_c) = code_of(const_bump_in_height);
        assert_eq!(code_c, UNSUPPORTED);
        assert!(msg_c.contains("接在另一个凹凸节点的高度上"), "{msg_c}");
    }

    /// 一条 n 个加法节点的链，末端接粗糙度。
    fn chain(n: usize) -> Value {
        let nodes: Vec<Value> = (0..n).map(|k| {
            let a = if k == 0 { json!(1.0) } else { json!({ "node": format!("n{}", k - 1), "output": "value" }) };
            json!({ "id": format!("n{k}"), "type": "math", "operation": "add", "clamp": false, "inputs": { "a": a, "b": 0.5, "c": 0.0 } })
        }).collect();
        json!({ "nodes": nodes, "outputs": { "roughness": { "node": format!("n{}", n - 1), "output": "value" } } })
    }

    /// 编译不靠调用栈：十万个节点的链不会把栈撑爆，报节点数超限；上限内最深的链编得出，文本就是逐层的那一串
    /// （与改写前递归的定义同一个次序与写法）；深一层报深度超限。三种上限的错都写材质名。
    #[test]
    fn deep_and_large_graphs_hit_the_limits_instead_of_the_stack() {
        let caps: Value = serde_json::from_str(CAPS).unwrap();
        let (nodes, depth, bytes) = (limit(&caps, "nodes"), limit(&caps, "depth"), limit(&caps, "wgslBytes"));
        assert!(depth < nodes, "深度上限要在节点数上限之内才测得到");
        let (code, msg) = code_of(chain(100_000));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("材质 paint") && msg.contains(&format!("不超过 {nodes} 个")), "{msg}");

        let mut want = "let v0 = svm_node_math(0u, false, 1.0, 0.5, 0.0);\n".to_string();
        for k in 1..depth {
            want.push_str(&format!("let v{k} = svm_node_math(0u, false, v{}, 0.5, 0.0);\n", k - 1));
        }
        want.push_str(&format!("o.roughness = min(max(v{}, 0.0), 1.0);\n", depth - 1));
        assert_eq!(build(&chain(depth)).unwrap(), want);

        let (code, msg) = code_of(chain(depth + 1));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("材质 paint") && msg.contains(&format!("超过 {depth} 个节点")), "{msg}");

        // 字节数：节点数与深度都在上限内，凹凸的高度是 127 个 Mapping 两两相加成的一棵树（各求三遍），编出来超过字节上限
        let co = json!({ "node": "co", "output": "object" });
        let mut g = vec![json!({ "id": "co", "type": "texture_coordinate", "inputs": {} })];
        let v = |k: usize| json!([0.1234567 + k as f64, 0.7654321, 0.3141593]);
        let mut level: Vec<String> = (0..127).map(|k| {
            g.push(json!({ "id": format!("m{k}"), "type": "mapping", "vectorType": "point", "inputs": { "vector": co, "location": v(k), "rotation": v(k), "scale": v(k) } }));
            format!("m{k}")
        }).collect();
        let mut adds = 0;
        while level.len() > 1 {
            level = level.chunks(2).map(|p| {
                let out = |id: &String| json!({ "node": id, "output": if id.starts_with('m') { "vector" } else { "value" } });
                let b = p.get(1).map_or(json!(0.0), out);
                g.push(json!({ "id": format!("a{adds}"), "type": "math", "operation": "add", "clamp": false, "inputs": { "a": out(&p[0]), "b": b, "c": 0.0 } }));
                adds += 1;
                format!("a{}", adds - 1)
            }).collect();
        }
        g.push(json!({ "id": "b", "type": "bump", "invert": false, "inputs": { "strength": 1.0, "distance": 0.1, "filterWidth": 0.1, "height": { "node": level[0], "output": "value" } } }));
        assert!(g.len() <= nodes, "{}", g.len());
        let (code, msg) = code_of(json!({ "nodes": g, "outputs": { "normal": { "node": "b", "output": "normal" } } }));
        assert_eq!(code, UNSUPPORTED);
        assert!(msg.contains("材质 paint") && msg.contains(&format!("不超过 {bytes} 字节")), "{msg}");
        // 实际工程那样的材质（颗粒凹凸）离字节上限有几十倍的余量
        assert!(build(&grainy()).unwrap().len() * 30 < bytes);
    }

    /// 旧图在主干上能编、离字节上限很近：220 个节点，108 个 MixRGB 的颜色两两相加成一棵树，接到凹凸的高度上（各求三遍）。
    fn near_limit_mixrgb_bump() -> Value {
        let co = json!({ "node": "co", "output": "object" });
        let mut g = vec![
            json!({ "id": "co", "type": "texture_coordinate", "inputs": {} }),
            json!({ "id": "len", "type": "vector_math", "operation": "length", "inputs": { "a": co, "b": [0.0, 0.0, 0.0] } }),
        ];
        let mut level: Vec<String> = (0..108).map(|k| {
            g.push(json!({ "id": format!("m{k}"), "type": "mix", "blend": "mix", "clamp": k % 2 == 0,
                           "inputs": { "fac": { "node": "len", "output": "value" }, "color1": [0.12345, 0.76543, 0.31416], "color2": [0.2718282, 0.5772157, 0.6180340 + k as f64] } }));
            format!("m{k}")
        }).collect();
        let mut adds = 0;
        while level.len() > 1 {
            level = level.chunks(2).map(|p| {
                let out = |id: &String| json!({ "node": id, "output": if id.starts_with('m') { "color" } else { "value" } });
                let b = p.get(1).map_or(json!(0.0), out);
                g.push(json!({ "id": format!("a{adds}"), "type": "math", "operation": "add", "clamp": false, "inputs": { "a": out(&p[0]), "b": b, "c": 0.0 } }));
                adds += 1;
                format!("a{}", adds - 1)
            }).collect();
        }
        g.push(json!({ "id": "b", "type": "bump", "invert": false, "inputs": { "strength": 1.0, "distance": 0.1, "filterWidth": 0.1, "height": { "node": level[0], "output": "value" } } }));
        json!({ "nodes": g, "outputs": { "normal": { "node": "b", "output": "normal" } } })
    }

    /// 已有节点编出的代码不能比主干长：主干上编得过的旧图，在这里也要编得过、字节数不变（主干实测 MAIN_BYTES）。
    /// 旧节点的调用格式改了（哪怕只多几个字节），接近上限的旧包就会在渲染前报超限。
    #[test]
    fn old_graphs_compile_to_no_more_bytes_than_on_main() {
        const MAIN_BYTES: usize = 64862;
        let g = near_limit_mixrgb_bump();
        assert_eq!(g["nodes"].as_array().unwrap().len(), 220);
        let body = build(&g).unwrap();
        assert!(body.len() <= MAIN_BYTES, "旧图编出 {} 字节，主干是 {MAIN_BYTES}：旧节点的 emit 要与主干逐字节相同，新写法用转发函数", body.len());
    }

    #[test]
    fn materials_with_the_same_graph_share_a_function() {
        let (a, b) = (build(&inked()).unwrap(), "o.roughness = 0.5;\n".to_string());
        let (functions, dispatch) = kernel_code(&[(7, a.clone()), (2, b.clone()), (4, a.clone())]);
        assert_eq!(functions.strip_prefix(KERNEL_HELPERS).unwrap().matches("fn node_graph_").count(), 2);
        assert!(functions.strip_prefix(KERNEL_HELPERS).unwrap().starts_with("fn node_graph_0(sd: ptr<function, ShadingPoint>, base: ShaderInputs, width: f32) -> ShaderInputs {\n    var o = base;\n    o.roughness = 0.5;\n    return o;\n}\n"), "{functions}");
        assert!(dispatch.contains("case 2u: { return node_graph_0(sd, r.inputs, width); }\n") && dispatch.contains("case 4u, 7u: { return node_graph_1(sd, r.inputs, width); }\n"), "{dispatch}");
        assert_eq!(kernel_code(&[(4, a.clone()), (7, a), (2, b)]), (functions, dispatch), "与给的次序无关");
    }

    /// 各向异性、高光等级与径向切线节点的一张图：物体坐标经纹理空间 Mapping 进切线节点，另接高光等级、各向异性与旋转。
    pub(crate) fn anisotropic() -> Value {
        json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "gen", "type": "mapping", "vectorType": "point",
                  "inputs": { "vector": { "node": "co", "output": "object" }, "location": [0.5, 0.5, 0.5], "rotation": [0.0, 0.0, 0.0], "scale": [0.5, 0.5, 0.5] } },
                { "id": "tan", "type": "tangent", "directionType": "radial", "axis": "x",
                  "inputs": { "generated": { "node": "gen", "output": "vector" } } },
                { "id": "spec", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.8, "b": 0.2, "c": 0.0 } },
                { "id": "aniso", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.5, "b": 0.3, "c": 0.0 } },
                { "id": "rot", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.25, "b": 0.0, "c": 0.0 } }
            ],
            "outputs": {
                "anisotropic": { "node": "aniso", "output": "value" },
                "anisotropicRotation": { "node": "rot", "output": "value" },
                "specularIorLevel": { "node": "spec", "output": "value" },
                "tangent": { "node": "tan", "output": "tangent" }
            }
        })
    }

    /// 切线节点（径向三轴）、高光等级、各向异性与旋转编出的调用与夹取照 Cycles；UV_MAP 报不支持，非法轴向或坏输入报值非法。
    #[test]
    fn tangent_aniso_and_specular_ior_level_compile_to_these_calls() {
        let got = build(&anisotropic()).unwrap();
        let want = "\
let v0 = svm_node_math(0u, false, 0.5, 0.3, 0.0);
let v1 = svm_node_math(0u, false, 0.25, 0.0, 0.0);
let v2 = svm_node_math(0u, false, 0.8, 0.2, 0.0);
let v3 = node_graph_texco_object(sd, width, 0u, 0.0);
let v4 = svm_mapping_point(v3, vec3f(0.5, 0.5, 0.5), vec3f(0.0, 0.0, 0.0), vec3f(0.5, 0.5, 0.5));
let v5 = node_graph_tangent_radial(sd, 0u, v4);
o.anisotropic = min(max(v0, 0.0), 1.0);
o.anisotropic_rotation = v1;
o.specular_ior_level = max(v2, 0.0);
o.T = v5;
";
        assert_eq!(got, want);
        for (axis, code) in [("y", "1u"), ("z", "2u")] {
            let mut g = anisotropic();
            g["nodes"][2]["axis"] = json!(axis);
            assert!(build(&g).unwrap().contains(&format!("node_graph_tangent_radial(sd, {code}, v4)")));
        }
        let edit = |f: &dyn Fn(&mut Value)| {
            let mut g = anisotropic();
            f(&mut g);
            code_of(g)
        };
        let (code, msg) = edit(&|g| g["nodes"][2]["directionType"] = json!("uv_map"));
        assert_eq!(code, UNSUPPORTED, "{msg}");
        assert!(msg.contains("uv_map"), "{msg}");
        assert_eq!(edit(&|g| g["nodes"][2]["axis"] = json!("w")).0, BAD_VALUE);
        assert_eq!(edit(&|g| g["nodes"][2]["inputs"]["generated"] = json!(0.5)).0, BAD_VALUE);
        assert_eq!(edit(&|g| { g["nodes"][2]["inputs"].as_object_mut().unwrap().remove("generated"); }).0, BAD_VALUE);
    }

    #[test]
    fn n2a_transmission_ior_tint_and_color_outputs_compile() {
        let g = json!({
            "nodes": [
                { "id": "m_ior", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 1.3, "b": 0.2, "c": 0.0 } },
                { "id": "m_tr", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.6, "b": 0.2, "c": 0.0 } },
                { "id": "c_tint", "type": "mix", "blend": "mix", "clamp": false, "inputs": { "fac": 0.5, "color1": [0.8, 0.9, 1.0], "color2": [1.0, 1.0, 1.0] } },
                { "id": "c_col", "type": "mix", "blend": "mix", "clamp": false, "inputs": { "fac": 0.25, "color1": [0.9, 0.95, 1.0], "color2": [0.5, 0.8, 0.9] } }
            ],
            "outputs": {
                "ior": { "node": "m_ior", "output": "value" },
                "transmissionWeight": { "node": "m_tr", "output": "value" },
                "specularTint": { "node": "c_tint", "output": "color" },
                "color": { "node": "c_col", "output": "color" }
            }
        });
        let got = build(&g).unwrap();
        assert!(got.contains("o.base_color = max(v0, vec3f(0.0));\n"), "{got}");
        assert!(got.contains("o.ior = max(v1, 1e-5);\n"), "{got}");
        assert!(got.contains("o.specular_tint = max(v2, vec3f(0.0));\n"), "{got}");
        assert!(got.contains("o.transmission_weight = min(max(v3, 0.0), 1.0);\n"), "{got}");
        // 尚未开放进入闭包图的次表面/半透闭包节点置于节点图内部时报 UNSUPPORTED
        for bad in ["subsurface_scattering", "translucent_bsdf"] {
            let (code, msg) = code_of(json!({
                "nodes": [{ "id": "bad", "type": bad, "inputs": {} }],
                "outputs": { "ior": { "node": "bad", "output": "value" } }
            }));
            assert_eq!(code, UNSUPPORTED, "{bad}: {msg}");
        }
    }

    #[test]
    fn n2b_subsurface_outputs_compile_and_multiply_radius_scale() {
        let g = json!({
            "nodes": [
                { "id": "w", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.4, "b": 0.4, "c": 0.0 } },
                { "id": "s", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.01, "b": 0.01, "c": 0.0 } },
                { "id": "r", "type": "combine_xyz", "inputs": { "x": 1.0, "y": 0.25, "z": 0.1 } },
                { "id": "ior", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 1.3, "b": 0.1, "c": 0.0 } },
                { "id": "g", "type": "math", "operation": "subtract", "clamp": false, "inputs": { "a": 0.2, "b": 0.5, "c": 0.0 } }
            ],
            "outputs": {
                "subsurfaceWeight": { "node": "w", "output": "value" },
                "subsurfaceRadius": { "node": "r", "output": "vector" },
                "subsurfaceScale": { "node": "s", "output": "value" },
                "subsurfaceIor": { "node": "ior", "output": "value" },
                "subsurfaceAnisotropy": { "node": "g", "output": "value" }
            }
        });
        let got = build(&g).unwrap();
        assert!(got.contains("o.subsurface_anisotropy = min(max(v0, -1.0), 1.0);\n"), "{got}");
        assert!(got.contains("o.subsurface_ior = max(v1, 1e-5);\n"), "{got}");
        assert!(got.contains("o.subsurface_weight = min(max(v4, 0.0), 1.0);\n"), "{got}");
        assert!(got.contains("o.subsurface_radius = max((v2) * (v3), vec3f(0.0));\n"), "{got}");

        // 仅接 subsurfaceScale 时乘以静态 radius
        let scale_only = Graph::parse(&json!({
            "nodes": [{ "id": "s", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.02, "b": 0.0, "c": 0.0 } }],
            "outputs": { "subsurfaceScale": { "node": "s", "output": "value" } }
        }), "g").unwrap();
        let got_scale = compile_with_sss(&scale_only, "skin", "g", [0.8, 0.3, 0.1], 0.005).unwrap();
        assert!(got_scale.contains("o.subsurface_radius = max((vec3f(0.8, 0.3, 0.1)) * (v0), vec3f(0.0));\n"), "{got_scale}");

        // 仅接 subsurfaceRadius 时乘以静态 scale
        let rad_only = Graph::parse(&json!({
            "nodes": [{ "id": "r", "type": "combine_xyz", "inputs": { "x": 1.0, "y": 0.5, "z": 0.25 } }],
            "outputs": { "subsurfaceRadius": { "node": "r", "output": "vector" } }
        }), "g").unwrap();
        let got_rad = compile_with_sss(&rad_only, "skin", "g", [1.0, 0.2, 0.1], 0.02).unwrap();
        assert!(got_rad.contains("o.subsurface_radius = max((v0) * (0.02), vec3f(0.0));\n"), "{got_rad}");
    }

    pub(crate) fn principled_node(id: &str, thin_wall: bool, metallic: f64, trans: f64, em_str: f64) -> Value {
        json!({
            "id": id,
            "type": "principled_bsdf",
            "distribution": "multi_ggx",
            "thinWall": thin_wall,
            "inputs": {
                "baseColor": [0.8, 0.3, 0.2],
                "metallic": metallic,
                "roughness": 0.25,
                "ior": 1.5,
                "specularIorLevel": 0.5,
                "specularTint": [1.0, 1.0, 1.0],
                "anisotropic": 0.0,
                "anisotropicRotation": 0.0,
                "transmissionWeight": trans,
                "emissionColor": [1.0, 0.5, 0.2],
                "emissionStrength": em_str
            }
        })
    }

    #[test]
    fn closure_graph_compiles_deterministically_with_cse_pruned_shadow_and_slot_budget() {
        let g = json!({
            "nodes": [
                { "id": "ao", "type": "ambient_occlusion", "samples": 4, "inside": false, "onlyLocal": true, "inputs": { "distance": 0.2 } },
                { "id": "bv", "type": "bevel", "samples": 2, "inputs": { "radius": 0.01 } },
                { "id": "fac", "type": "math", "operation": "multiply", "clamp": true, "inputs": { "a": { "node": "ao", "output": "ao" }, "b": 0.5, "c": 0.0 } },
                { "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false,
                  "inputs": {
                      "baseColor": [0.7, 0.2, 0.2], "metallic": 0.0, "roughness": 0.4, "ior": 1.5,
                      "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                      "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 0.0,
                      "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0,
                      "normal": { "node": "bv", "output": "normal" }
                  } },
                { "id": "t", "type": "transparent_bsdf", "inputs": { "color": [0.8, 0.9, 1.0] } },
                { "id": "e", "type": "emission", "inputs": { "color": [1.0, 0.6, 0.2], "strength": 3.0 } },
                { "id": "m", "type": "mix_closure", "inputs": { "fac": { "node": "fac", "output": "value" }, "shader1": { "node": "p", "output": "bsdf" }, "shader2": { "node": "t", "output": "bsdf" } } },
                { "id": "a", "type": "add_closure", "inputs": { "shader1": { "node": "m", "output": "shader" }, "shader2": { "node": "e", "output": "emission" } } }
            ],
            "outputs": { "surface": { "node": "a", "output": "shader" } }
        });
        let compiled = compile_closure_graph(&Graph::parse(&g, "g").unwrap(), "mix_em", "g").unwrap();
        assert!(compiled.has_emission && compiled.has_transparent && !compiled.has_cycles_transmission && !compiled.has_anisotropic);
        assert_eq!(compiled.worst_slots, 3); // spec + diffuse + 1 merged transparent
        assert!(compiled.closure_body.contains("svm_mix_closure_weights("));
        assert!(compiled.closure_body.contains("closure_append_principled("));
        assert!(compiled.closure_body.contains("svm_closure_transparent_weight("));
        assert!(compiled.closure_body.contains("svm_closure_emission_weight("));
        assert!(compiled.closure_body.contains("CLOSURE_BSDF_TRANSPARENT"));
        let shadow = compiled.shadow_body.as_deref().expect("应生成精简阴影函数");
        assert!(!shadow.contains("svm_ao(") && !shadow.contains("svm_bevel("), "阴影精简函数禁止二次光线：\n{shadow}");
        assert!(!shadow.contains("closure_append_principled(") && !shadow.contains("svm_closure_emission_weight("), "阴影精简函数应裁剪非透明支：\n{shadow}");
        assert!(shadow.contains("svm_closure_transparent_weight("), "{shadow}");

        // 确定性：节点逆序、改名产物逐字节一致
        let mut rev = g.clone();
        rev["nodes"].as_array_mut().unwrap().reverse();
        assert_eq!(compile_closure_graph(&Graph::parse(&rev, "g").unwrap(), "mix_em", "g").unwrap(), compiled);

        // mix_closure(fac = 0 / 1) 静态死支消除
        let dead_mix = json!({
            "nodes": [
                principled_node("p1", false, 0.0, 0.0, 0.0),
                { "id": "e1", "type": "emission", "inputs": { "color": [1.0, 1.0, 1.0], "strength": 5.0 } },
                { "id": "m0", "type": "mix_closure", "inputs": { "fac": 0.0, "shader1": { "node": "p1", "output": "bsdf" }, "shader2": { "node": "e1", "output": "emission" } } }
            ],
            "outputs": { "surface": { "node": "m0", "output": "shader" } }
        });
        let dead_c = compile_closure_graph(&Graph::parse(&dead_mix, "g").unwrap(), "dead", "g").unwrap();
        assert!(!dead_c.has_emission && !dead_c.closure_body.contains("svm_closure_emission_weight("));

        // 悬空口合法（省略 shader2）
        let dangling = json!({
            "nodes": [
                { "id": "e1", "type": "emission", "inputs": { "color": [1.0, 0.5, 0.0], "strength": 2.0 } },
                { "id": "m", "type": "mix_closure", "inputs": { "fac": 0.4, "shader1": { "node": "e1", "output": "emission" } } }
            ],
            "outputs": { "surface": { "node": "m", "output": "shader" } }
        });
        let dang_c = compile_closure_graph(&Graph::parse(&dangling, "g").unwrap(), "dang", "g").unwrap();
        assert!(dang_c.has_emission && dang_c.worst_slots == 0 && dang_c.shadow_body.is_none());

        // 闭包与值端口互连必须报 BAD_VALUE
        let cross_bad = json!({
            "nodes": [
                { "id": "e1", "type": "emission", "inputs": { "color": [1.0, 1.0, 1.0], "strength": 1.0 } },
                { "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": { "node": "e1", "output": "emission" }, "b": 1.0, "c": 0.0 } }
            ],
            "outputs": { "surface": { "node": "e1", "output": "emission" } }
        });
        assert_eq!(compile_closure_graph(&Graph::parse(&cross_bad, "g").unwrap(), "bad", "g").unwrap_err().code, BAD_VALUE);

        // 6 槽通过、7 槽静态编译期拒收（UNSUPPORTED）
        let make_n_glass = |n: usize| {
            let mut nodes: Vec<Value> = (0..n).map(|k| json!({
                "id": format!("g{k}"), "type": "glass_bsdf", "distribution": "multi_ggx",
                "inputs": { "color": [0.9, 0.9, 0.9], "roughness": 0.1, "ior": 1.5 }
            })).collect();
            let mut cur = "g0".to_string();
            for k in 1..n {
                let id = format!("a{k}");
                nodes.push(json!({
                    "id": id, "type": "add_closure",
                    "inputs": { "shader1": { "node": cur, "output": if k == 1 { "bsdf" } else { "shader" } }, "shader2": { "node": format!("g{k}"), "output": "bsdf" } }
                }));
                cur = id;
            }
            json!({ "nodes": nodes, "outputs": { "surface": { "node": cur, "output": "shader" } } })
        };
        let ok6 = compile_closure_graph(&Graph::parse(&make_n_glass(6), "g").unwrap(), "six", "g").unwrap();
        assert_eq!(ok6.worst_slots, 6);
        let err7 = compile_closure_graph(&Graph::parse(&make_n_glass(7), "g").unwrap(), "seven", "g").unwrap_err();
        assert_eq!(err7.code, UNSUPPORTED);
        assert!(err7.message.contains("7 个闭包槽") && err7.message.contains("上限 6 槽"), "{}", err7.message);

        // surface 值图支持 emissionColor / emissionStrength 与 emission 独立材质 color / strength
        let em_surf = Graph::parse(&json!({
            "nodes": [{ "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 1.0, "b": 2.0, "c": 0.0 } }],
            "outputs": { "emissionStrength": { "node": "m", "output": "value" } }
        }), "g").unwrap();
        let em_body = compile_value_graph(&em_surf, "glow", "g", ValueGraphContext { static_emission_color: [0.2, 0.4, 0.8], static_emission_strength: 0.0, ..Default::default() }).unwrap();
        assert!(em_body.contains("o.emission = svm_closure_emission_weight(vec3f(0.2, 0.4, 0.8), v0, 1.0);"), "{em_body}");

        let em_only = Graph::parse(&json!({
            "nodes": [{ "id": "c", "type": "combine_xyz", "inputs": { "x": 1.0, "y": 0.5, "z": 0.25 } }],
            "outputs": { "color": { "node": "c", "output": "vector" } }
        }), "g").unwrap();
        let em_only_body = compile_value_graph(&em_only, "lamp", "g", ValueGraphContext { is_emission: true, static_emission_color: [1.0, 1.0, 1.0], static_emission_strength: 4.0, ..Default::default() }).unwrap();
        assert!(em_only_body.contains("o.emission = svm_closure_emission_weight(v0, 4.0, 1.0);"), "{em_only_body}");
    }

    #[test]
    fn closure_graph_dag_budget_f32_slots_thin_wall_and_f32_ctx() {
        // 1. 共享菱形闭包子图（30 层、仅 31 个节点）：不卡死、不耗尽内存，毫秒级拒收
        let make_diamond = |leaf: Value, leaf_out: &str| {
            let mut nodes = vec![leaf];
            for k in 1..=30 {
                let prev = if k == 1 { "leaf".to_string() } else { format!("a{}", k - 1) };
                let out = if k == 1 { leaf_out } else { "shader" };
                nodes.push(json!({
                    "id": format!("a{k}"),
                    "type": "add_closure",
                    "inputs": {
                        "shader1": { "node": prev, "output": out },
                        "shader2": { "node": prev, "output": out }
                    }
                }));
            }
            json!({ "nodes": nodes, "outputs": { "surface": { "node": "a30", "output": "shader" } } })
        };
        let t0 = std::time::Instant::now();
        let em_diamond = make_diamond(json!({ "id": "leaf", "type": "emission", "inputs": { "color": [1.0, 1.0, 1.0], "strength": 1.0 } }), "emission");
        let err_em = compile_closure_graph(&Graph::parse(&em_diamond, "g").unwrap(), "em_dag", "g").unwrap_err();
        assert_eq!(err_em.code, UNSUPPORTED);
        let bsdf_diamond = make_diamond(principled_node("leaf", false, 0.0, 0.0, 0.0), "bsdf");
        let err_bsdf = compile_closure_graph(&Graph::parse(&bsdf_diamond, "g").unwrap(), "bsdf_dag", "g").unwrap_err();
        assert_eq!(err_bsdf.code, UNSUPPORTED);
        let empty_diamond = make_diamond(json!({ "id": "leaf", "type": "add_closure", "inputs": {} }), "shader");
        let ok_empty = compile_closure_graph(&Graph::parse(&empty_diamond, "g").unwrap(), "empty_dag", "g").unwrap();
        assert_eq!(ok_empty.worst_slots, 0);
        assert!(t0.elapsed().as_secs() < 2, "共享菱形闭包子图编译耗时异常：{:?}", t0.elapsed());

        // 2. 与 GPU f32 一致的 6 槽上界：metallic=0.99999（1 - metallic ≈ 1.00136e-5 >= 1e-5）在 GPU 占 2 槽，
        //    与 4 个折射 + 1 个透明相加总计 7 槽必须拒收；改为 metallic=1.0 时确为 6 槽通过
        let make_edge_slots = |metallic: f64| {
            let mut nodes = vec![json!({
                "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false,
                "inputs": {
                    "baseColor": [1.0, 1.0, 1.0], "metallic": metallic, "roughness": 0.25, "ior": 1.0,
                    "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                    "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 0.0,
                    "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0
                }
            })];
            for k in 0..4 {
                nodes.push(json!({
                    "id": format!("r{k}"), "type": "refraction_bsdf", "distribution": "ggx",
                    "inputs": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.45 }
                }));
            }
            nodes.push(json!({ "id": "t", "type": "transparent_bsdf", "inputs": { "color": [1.0, 1.0, 1.0] } }));
            nodes.push(json!({ "id": "a0", "type": "add_closure", "inputs": { "shader1": { "node": "p", "output": "bsdf" }, "shader2": { "node": "r0", "output": "bsdf" } } }));
            nodes.push(json!({ "id": "a1", "type": "add_closure", "inputs": { "shader1": { "node": "a0", "output": "shader" }, "shader2": { "node": "r1", "output": "bsdf" } } }));
            nodes.push(json!({ "id": "a2", "type": "add_closure", "inputs": { "shader1": { "node": "a1", "output": "shader" }, "shader2": { "node": "r2", "output": "bsdf" } } }));
            nodes.push(json!({ "id": "a3", "type": "add_closure", "inputs": { "shader1": { "node": "a2", "output": "shader" }, "shader2": { "node": "r3", "output": "bsdf" } } }));
            nodes.push(json!({ "id": "a4", "type": "add_closure", "inputs": { "shader1": { "node": "a3", "output": "shader" }, "shader2": { "node": "t", "output": "bsdf" } } }));
            json!({ "nodes": nodes, "outputs": { "surface": { "node": "a4", "output": "shader" } } })
        };
        let err_near_metal = compile_closure_graph(&Graph::parse(&make_edge_slots(0.99999), "g").unwrap(), "near_m", "g").unwrap_err();
        assert_eq!(err_near_metal.code, UNSUPPORTED);
        assert!(err_near_metal.message.contains("7 个闭包槽"), "{}", err_near_metal.message);
        let ok_pure_metal = compile_closure_graph(&Graph::parse(&make_edge_slots(1.0), "g").unwrap(), "pure_m", "g").unwrap();
        assert_eq!(ok_pure_metal.worst_slots, 6);

        // 3. 薄壁有效透射粗糙度：roughness=0.5、ior=1.0 时等效透射粗糙度为 0，必须启用透明槽与阴影图；
        //    roughness=0.5、ior=1.5 时不透明；节点驱动 ior 保守启用透明槽与阴影图
        let make_thin = |rough: f64, ior: Value| json!({
            "nodes": [
                { "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 1.0, "b": 0.0, "c": 0.0 } },
                { "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": true,
                  "inputs": {
                      "baseColor": [1.0, 1.0, 1.0], "metallic": 0.0, "roughness": rough, "ior": ior,
                      "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                      "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 1.0,
                      "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0
                  } }
            ],
            "outputs": { "surface": { "node": "p", "output": "bsdf" } }
        });
        let thin_ior1 = compile_closure_graph(&Graph::parse(&make_thin(0.5, json!(1.0)), "g").unwrap(), "thin1", "g").unwrap();
        assert!(thin_ior1.has_transparent && thin_ior1.shadow_body.as_deref().is_some_and(|s| s.contains("closure_thin_principled_shadow(")));
        assert!(thin_ior1.closure_body.contains("CLOSURE_BSDF_TRANSPARENT"));
        let thin_rough = compile_closure_graph(&Graph::parse(&make_thin(0.5, json!(1.5)), "g").unwrap(), "thin_r", "g").unwrap();
        assert!(!thin_rough.has_transparent && thin_rough.shadow_body.is_none());
        let thin_dyn = compile_closure_graph(&Graph::parse(&make_thin(0.5, json!({ "node": "m", "output": "value" })), "g").unwrap(), "thin_d", "g").unwrap();
        assert!(thin_dyn.has_transparent && thin_dyn.shadow_body.is_some());

        // 3b. 薄壁相机/非相机分路径计槽与 2e-10 GPU 阈值对齐：
        //     ior=1.5、roughness=0.01（tr² ≈ 5.04e-9 > 2e-10）不进透明槽，与 4 折射相加总计 6 槽放行；
        //     ior=1.5、roughness=0.0 或节点驱动粗糙度与 4 折射相加时，非相机路径透射转入透明槽不重复计槽，仍为 6 槽放行；
        //     ior=1.0、roughness=0.5 与 4 折射 + 1 透明相加相机路径需 7 槽必须拒收，减至 3 折射 + 1 透明则 6 槽放行
        let make_thin_plus = |rough: Value, ior: f64, n_refr: usize, with_trans: bool| {
            let mut nodes = vec![
                json!({ "id": "m", "type": "math", "operation": "add", "clamp": false, "inputs": { "a": 0.0, "b": 0.0, "c": 0.0 } }),
                json!({
                    "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": true,
                    "inputs": {
                        "baseColor": [1.0, 1.0, 1.0], "metallic": 0.0, "roughness": rough, "ior": ior,
                        "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0],
                        "anisotropic": 0.0, "anisotropicRotation": 0.0, "transmissionWeight": 1.0,
                        "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0
                    }
                }),
            ];
            let mut cur = ("p".to_string(), "bsdf");
            for k in 0..n_refr {
                let rid = format!("r{k}");
                nodes.push(json!({
                    "id": rid, "type": "refraction_bsdf", "distribution": "ggx",
                    "inputs": { "color": [1.0, 1.0, 1.0], "roughness": 0.1, "ior": 1.45 }
                }));
                let aid = format!("ar{k}");
                nodes.push(json!({
                    "id": aid, "type": "add_closure",
                    "inputs": { "shader1": { "node": cur.0, "output": cur.1 }, "shader2": { "node": rid, "output": "bsdf" } }
                }));
                cur = (aid, "shader");
            }
            if with_trans {
                nodes.push(json!({ "id": "t", "type": "transparent_bsdf", "inputs": { "color": [1.0, 1.0, 1.0] } }));
                nodes.push(json!({
                    "id": "at", "type": "add_closure",
                    "inputs": { "shader1": { "node": cur.0, "output": cur.1 }, "shader2": { "node": "t", "output": "bsdf" } }
                }));
                cur = ("at".to_string(), "shader");
            }
            json!({ "nodes": nodes, "outputs": { "surface": { "node": cur.0, "output": cur.1 } } })
        };
        let thin_001_ok = compile_closure_graph(&Graph::parse(&make_thin_plus(json!(0.01), 1.5, 4, false), "g").unwrap(), "thin001", "g").unwrap();
        assert_eq!(thin_001_ok.worst_slots, 6);
        assert!(!thin_001_ok.has_transparent && thin_001_ok.shadow_body.is_none());
        let thin_smooth_ok = compile_closure_graph(&Graph::parse(&make_thin_plus(json!(0.0), 1.5, 4, false), "g").unwrap(), "thin0", "g").unwrap();
        assert_eq!(thin_smooth_ok.worst_slots, 6);
        assert!(thin_smooth_ok.has_transparent && thin_smooth_ok.shadow_body.is_some());
        let thin_dyn_ok = compile_closure_graph(&Graph::parse(&make_thin_plus(json!({ "node": "m", "output": "value" }), 1.5, 4, false), "g").unwrap(), "thin_dyn6", "g").unwrap();
        assert_eq!(thin_dyn_ok.worst_slots, 6);
        assert!(thin_dyn_ok.has_transparent && thin_dyn_ok.shadow_body.is_some());
        let thin_ior1_7 = compile_closure_graph(&Graph::parse(&make_thin_plus(json!(0.5), 1.0, 4, true), "g").unwrap(), "thin_ior1_7", "g").unwrap_err();
        assert_eq!(thin_ior1_7.code, UNSUPPORTED);
        let thin_ior1_6 = compile_closure_graph(&Graph::parse(&make_thin_plus(json!(0.5), 1.0, 3, true), "g").unwrap(), "thin_ior1_6", "g").unwrap();
        assert_eq!(thin_ior1_6.worst_slots, 6);
        assert!(thin_ior1_6.has_transparent && thin_ior1_6.shadow_body.is_some());

        // 4. ValueGraphContext 与闭包图内部静态发光乘积/叠加溢出 f32 均拒收（contract.unsupported-input）
        let em_color_only = Graph::parse(&json!({
            "nodes": [{ "id": "c", "type": "combine_xyz", "inputs": { "x": 1.0, "y": 1.0, "z": 1.0 } }],
            "outputs": { "color": { "node": "c", "output": "vector" } }
        }), "g").unwrap();
        let err_inf = compile_value_graph(
            &em_color_only,
            "lamp_inf",
            "g",
            ValueGraphContext { is_emission: true, static_emission_color: [1.0; 3], static_emission_strength: 1e39, ..Default::default() },
        ).unwrap_err();
        assert_eq!(err_inf.code, UNSUPPORTED);

        let cg_em_overflow = json!({
            "nodes": [{ "id": "e", "type": "emission", "inputs": { "color": [1e30, 1.0, 1.0], "strength": 1e20 } }],
            "outputs": { "surface": { "node": "e", "output": "emission" } }
        });
        assert_eq!(compile_closure_graph(&Graph::parse(&cg_em_overflow, "g").unwrap(), "em_ovf", "g").unwrap_err().code, UNSUPPORTED);

        let cg_pb_overflow = json!({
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
        });
        assert_eq!(compile_closure_graph(&Graph::parse(&cg_pb_overflow, "g").unwrap(), "pb_ovf", "g").unwrap_err().code, UNSUPPORTED);

        let cg_add_em_overflow = json!({
            "nodes": [
                { "id": "e1", "type": "emission", "inputs": { "color": [2e38, 0.0, 0.0], "strength": 1.0 } },
                { "id": "e2", "type": "emission", "inputs": { "color": [2e38, 0.0, 0.0], "strength": 1.0 } },
                { "id": "a", "type": "add_closure", "inputs": { "shader1": { "node": "e1", "output": "emission" }, "shader2": { "node": "e2", "output": "emission" } } }
            ],
            "outputs": { "surface": { "node": "a", "output": "shader" } }
        });
        assert_eq!(compile_closure_graph(&Graph::parse(&cg_add_em_overflow, "g").unwrap(), "add_ovf", "g").unwrap_err().code, UNSUPPORTED);
    }
}
