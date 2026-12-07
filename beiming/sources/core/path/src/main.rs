// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/src/main.rs，MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
//! core-render: native renderer for ThreeRT games (no browser, no engine). A game bundle (game code + the scene
//! runtime) runs in the embedded JS engine and builds the scene through the engine API; the renderer draws it.
//!
//!   core-render render <bundle.js> -o out.png [--assets DIR] [--room id] [--seed n] [--state state.json]
//!                         [--camera '{"position":[x,y,z],"target":[x,y,z],"fov":deg}'] [--spp N] [--stats out.json]
//!                         [--preset name] [--width W --height H] [--time s] [--no-denoise] [--override JSON] [--presets DIR]
//!                         [--max-bounces N] [--max-glossy-bounces N]
//!                         [--runtime threert-runtime.js (the game is then an ES module importing it)]
//!                         [--hdr out.raw] [--signals PREFIX] (linear RGB f32: the image; its diffuse / specular /
//!                         emission apart, PREFIX-{diffuse,specular,emission}.raw)
//!   core-render pack-info <pack dir> [--frame k | --frames a,b,c] [--record check.json] [--width W --height H] [--upload N]
//!                         (北冥：读场景包、选一帧建成内核的场景，不渲；stdout 每帧一行统计的 JSON，--record 写场景包核对记录；
//!                         --upload N：从第 k 帧起 N 帧逐帧建场景并传上显卡，报每帧的分段秒数)
//!   core-render render-pack <pack dir> -o out.png [--frame k] [--spp N] [--width W --height H] [--hdr out.raw]
//!                         [--signals PREFIX] [--no-denoise] [--stats out.json] [--preset name] [--override JSON]
//!                         [--max-bounces N] [--max-glossy-bounces N]
//!                         [--denoise-device cpu|cuda|hip|metal|default]
//!                         [--passes DIR] [--pixel-filter box|gaussian|blackman-harris] [--filter-width PX]
//!                         [--clamp-direct X] [--clamp-indirect X] [--filter-glossy X] [--light-paths]
//!                         [--shutter-angle DEG [--shutter-samples N] [--shutter-position start|center|end]]
//!                         [--adaptive-threshold X [--adaptive-min-samples N]]
//!                         [--no-caustics-reflective] [--no-caustics-refractive]
//!                         (北冥：读场景包、渲一帧。读不对时 stderr 一行 {"error":{code,at,message}}，退出码照错误码的前缀。
//!                         --passes：照输出通道出层，每个通道一个文件，加通道声明 passes.json，见 write_passes；
//!                         --light-paths（要同时给 --passes）：另出八个光路通道，只在这时内核才多写光路通道那一块。
//!                         像素滤波、夹取、滤光泽照 Cycles 的口径，见 CyclesFilm；上游的亮度夹取在这一路关掉；
//!                         --shutter-angle：运动模糊的快门角（度，0 到 360，0 或不给就是不开），
//!                         --shutter-samples：窗口里取几个时刻（不给就是每个颜色样本一个），见 Shutter；
//!                         --shutter-position：窗口从这一帧的起点打开（start，缺省）、以帧起点为中心（center）、在帧起点关上（end）；
//!                         --adaptive-threshold：开自适应采样，照 Cycles 的噪声阈值（0 到 1，0 是自动），--adaptive-min-samples：最少样本数
//!                         （0 到 4096，0 或不给是自动），见 gpu::KernelAdaptive；还不能与快门一起开；
//!                         --no-caustics-reflective、--no-caustics-refractive：照 Cycles 关反射焦散、关折射焦散（不给时取场景包的
//!                         integrator，都没有是开着），见 CyclesFilm::resolve_caustics)
//!   core-render denoise --width W --height H --color c.f32 --albedo a.f32 --normal n.f32 -o out.f32 [--device cpu|cuda|hip|metal|default]
//!                         [--prefilter accurate|fast|none]   # 北冥：现成的三张图走同一个 OIDN 降噪（编进了 oidn 或 oidn23 特性时），给对拍用
//!   core-render fncheck-host <函数标识>   # 北冥：宿主一侧照 Cycles 移植的函数，给函数级比对外壳逐组算（stdin 进 f32，stdout 出 f32）
//!   core-render serve [--presets DIR] [--pack-only]   # JSON-lines jobs on stdin, keeps the GPU, its caches and game runtimes warm
//!                         北冥：无 op 的行是游戏作业；场景包示例（各答一行，id 原样交回）：
//!                         {"id":1,"op":"pack-info","pack":"dir","frames":[0,1]} → {id,ok,info:[…]}
//!                         {"id":2,"op":"render-pack","pack":"dir","frame":1,"seed":7,"out":"a.png","denoiseDevice":"cuda"} → {id,ok,stats}
//!                         选项与命令行共用，字段用小驼峰；失败答 {id,ok:false,error} 后继续。
//!                         --pack-only：纯数据模式（场景包只读模式），只答 check-wgsl、pack-info、render-pack；游戏作业与别的 op
//!                         一律答 {id,ok:false,error:{code:"contract.pack-only-violation",…}}，进程不退出。握手行带 pack_only 与
//!                         script_runtime；没有编特性 script-runtime 的构建（--no-default-features）恒为纯数据模式，没有脚本引擎
//!   core-render setup <bundle.js>          # setup cost in the embedded runtime
//!   core-render info [--limits]            # print adapter info (北冥：--limits 打适配器与设备的上限、特性全文的 JSON)
//!   core-render as-size --blas N,N,… [--instances K]   # 北冥：问驱动这些三角形数的 BLAS 与 K 个实例的 TLAS 各占多少字节（不建）
//!
//! 北冥：render、setup 与 serve 的游戏作业要内嵌脚本运行时（特性 script-runtime，默认关着，要时显式 --features script-runtime）。
//! 没有这个特性的构建是纯数据构建（默认构建与 --no-default-features）：只认场景包，render、setup 在 stderr 报 contract.pack-only-violation 并以退出码 4 结束。

#[cfg(feature = "script-runtime")]
use beiming_core_path::script::ScriptHost;
use beiming_core_path::{default_presets_dir, denoise, gpu, pack, post, prepare_once, scene};

use anyhow::{anyhow, Context, Result};
use glam::Vec3;
#[cfg(feature = "script-runtime")]
use std::collections::HashMap;
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::time::Instant;

struct Job {
    /// 北冥：纯数据构建里只有场景包渲染（`render_pack`），`finish` 不读 `game`，这一格编进去也没人读。
    #[cfg_attr(not(feature = "script-runtime"), allow(dead_code))]
    game: GameJob,
    out: PathBuf,
    spp: Option<u32>,
    kernel_seed: Option<u64>,
    stats: Option<PathBuf>,
    denoise: Option<bool>,
    /// 北冥：OIDN 设备，以及是否由调用方指定（指定时降噪失败就报错）。
    denoise_device: (denoise::OidnDevice, bool),
    overrides: Option<serde_json::Value>,
    /// Viewpoint instead of the game camera's: {position, target, fov?}.
    camera: Option<serde_json::Value>,
    /// Render preset / image size / scene time (animated materials, rain) instead of the game's.
    /// 北冥：`time` 只有脚本那一路（`render`）读，纯数据构建里没人读。
    preset: Option<String>,
    #[cfg_attr(not(feature = "script-runtime"), allow(dead_code))]
    time: Option<f32>,
    size: (Option<u32>, Option<u32>),
    hdr: Option<PathBuf>,
    /// `--signals PREFIX`: PREFIX-diffuse.raw / -specular.raw / -emission.raw, the image's linear signals apart as the
    /// live denoiser splits them (RGB f32, output size; live snapshots to `*.signals` write the same).
    signals: Option<PathBuf>,
    /// 北冥：`render-pack --passes DIR`：照输出通道出层（每个通道一个文件，加一份通道声明 passes.json），见 `write_passes`。
    passes: Option<PathBuf>,
    /// 北冥：背景对相机不可见（场景包的 world.visibleToCamera 是 false）：相机射线没打到表面的样本不透明度与颜色记 0。
    transparent: bool,
    /// 北冥：环境做不做光源采样（直接采样一条阴影射线，与材质采样做多重重要性采样）。照 Cycles：世界着色器不随方向变、又没有入口光时，
    /// 背景灯整盏关掉（scene/light.cpp:548 `is_enabled = has_portal || (use_mis && has_surface_spatial_varying)`），环境只经材质采样逃逸的
    /// 射线拿到、权重取 1。场景包常量世界恒为假，带 `world.env` 等距环境贴图且非全黑时为真；场景脚本照旧（世界可以是贴图）。
    background_light: bool,
    /// 北冥：场景包可选 `world.env` 等距柱状环境贴图（`render-pack` 传入，`ready` 写入既有 `env_tex + env_cdf` MIS 通道）。
    world_env: Option<std::sync::Arc<pack::WorldEnv>>,
    /// 北冥：照 Cycles 口径的成像参数（只有 render-pack 给）。给了就关掉上游的亮度夹取（`Params::misc[0]`）。
    cycles_film: Option<CyclesFilm>,
    /// 北冥：出层时求 motion 要的相邻一帧（render-pack 给；只有一帧的包是 None，motion 全 0）。
    motion: Option<beiming_core_path::motion::Step>,
    /// 北冥：要出的分灯组（render-pack 带 --passes 时是场景包里的全部组名，下标就是灯记录里的槽位）。空：不请求灯组。
    lightgroups: Vec<String>,
    /// 北冥：`render-pack --passes DIR --light-paths`：另出八个光路通道（输出通道契约 3.1、5.11）。只在这时内核才多写光路通道那一块。
    light_paths: bool,
}

/// 北冥：render-pack 的像素滤波、夹取与滤光泽，照 Cycles 宿主一侧写进内核的口径（scene/film.cpp、scene/integrator.cpp:
/// 269、311-315）：滤波表照种类与宽度建（盒式宽 1 不查表）；两个夹取上限是用户值乘 3、滤光泽是用户值的倒数，用户给 0 时
/// 这一格写 0（不夹、不滤；Cycles 写 FLT_MAX，内核在 0 上做同样的事）。参数的范围照 Blender 界面的（intern/cycles/blender/
/// addon/properties.py）：滤波宽度 0.01 到 10 像素，两个夹取 0 到 1e8，滤光泽 0 到 10。
struct CyclesFilm {
    filter_table: gpu::KernelFilterTable,
    sample_clamp_direct: f32,
    sample_clamp_indirect: f32,
    filter_glossy: f32,
    /// 自适应采样：界面上的噪声阈值与最少样本数（0 都是自动，见 `gpu::KernelAdaptive::new`）；None：不开。
    adaptive: Option<(f32, u32)>,
    /// 关焦散：请求里给了的那一项（Cycles 的 caustics_reflective、caustics_refractive，界面上的「反射焦散」「折射焦散」）；
    /// 没给的取场景包的 `integrator`（`resolve_caustics`），都没有就开着。
    caustics_reflective: Option<bool>,
    caustics_refractive: Option<bool>,
    caustics_off: u32,
}

impl CyclesFilm {
    /// 照场景包补上请求里没给的那一项关焦散：请求优先，其次场景包，都没有开着（Cycles 的缺省）
    fn resolve_caustics(&mut self, pack: &pack::Pack) {
        let reflective = self.caustics_reflective.unwrap_or(pack.caustics_reflective);
        let refractive = self.caustics_refractive.unwrap_or(pack.caustics_refractive);
        self.caustics_off = if reflective { 0 } else { gpu::CAUSTICS_OFF_REFLECTIVE } | if refractive { 0 } else { gpu::CAUSTICS_OFF_REFRACTIVE };
    }
}

impl CyclesFilm {
    fn write(&self, p: &mut gpu::Params) {
        // 上游的亮度夹取关掉：物理参考是不夹的，夹取只认上面两格
        p.misc[0] = f32::MAX;
        p.integrator.sample_clamp_direct = self.sample_clamp_direct;
        p.integrator.sample_clamp_indirect = self.sample_clamp_indirect;
        p.integrator.filter_glossy = self.filter_glossy;
        p.n2.caustics_off = self.caustics_off;
        p.filter_table = self.filter_table;
    }
}

/// The game state to render: a bundle's scene for a room, at its initial state or a room's committed state.
/// 北冥：纯数据构建里只有 `assets` 被读到（场景包渲染拿它当资产根），其余几格留给脚本运行时。
#[cfg_attr(not(feature = "script-runtime"), allow(dead_code))]
struct GameJob {
    /// The game: a bundle (game + runtime in one script), or with `runtime` the game's ES module.
    bundle: PathBuf,
    /// The runtime ES module (threert-runtime.js) the game module imports.
    runtime: Option<PathBuf>,
    /// Asset root the scene's model / texture paths resolve against.
    assets: PathBuf,
    room: String,
    seed: Option<u32>,
    state: Option<serde_json::Value>,
    seq: i64,
}

impl GameJob {
    #[cfg(feature = "script-runtime")]
    fn from_json(v: &serde_json::Value) -> Result<GameJob> {
        Ok(GameJob {
            bundle: PathBuf::from(v["game"].as_str().context("job: game bundle path required")?),
            runtime: v["runtime"].as_str().map(PathBuf::from),
            assets: PathBuf::from(v["assets"].as_str().unwrap_or(".")),
            room: v["room"].as_str().unwrap_or("local").to_string(),
            seed: v["seed"].as_u64().map(|s| s as u32),
            state: (!v["state"].is_null()).then(|| v["state"].clone()),
            seq: v["seq"].as_i64().unwrap_or(0),
        })
    }
}

/// Game runtimes of a warm `serve`: one per bundle version / room / seed, set up once, then only given new states.
/// 北冥：要脚本运行时，纯数据构建不编。
#[cfg(feature = "script-runtime")]
#[derive(Default)]
struct Hosts {
    hosts: HashMap<String, (ScriptHost, serde_json::Value)>,
}

#[cfg(feature = "script-runtime")]
impl Hosts {
    /// The runtime with the job's scene: setup on first use, then the job's state (or the initial one) applied.
    fn scene(&mut self, job: &GameJob) -> Result<(&ScriptHost, f64)> {
        let version = |p: &Path| -> Result<String> {
            let m = std::fs::metadata(p).with_context(|| p.display().to_string())?;
            Ok(format!("{}|{}|{:?}", p.display(), m.len(), m.modified().ok()))
        };
        let runtime = job.runtime.as_deref().map(version).transpose()?;
        let key = format!("{}|{runtime:?}|{}|{:?}", version(&job.bundle)?, job.room, job.seed);
        let t = Instant::now();
        if !self.hosts.contains_key(&key) {
            if self.hosts.len() >= 8 {
                self.hosts.clear();
            }
            let code = std::fs::read_to_string(&job.bundle)?;
            let host = match &job.runtime {
                Some(r) => ScriptHost::from_modules(&code, &std::fs::read_to_string(r)?)?,
                None => ScriptHost::new(&code)?,
            };
            host.setup(&job.room, job.seed)?;
            let (initial, _) = host.state()?;
            self.hosts.insert(key.clone(), (host, initial));
        }
        let (host, initial) = &self.hosts[&key];
        host.set_state(job.state.as_ref().unwrap_or(initial), job.seq)?;
        Ok((host, t.elapsed().as_secs_f64() * 1000.0))
    }
}

/// Files the scene reads that are not under the asset root yet (a render node fetches them and retries).
/// 北冥：只有游戏作业（脚本运行时）会缺文件，纯数据构建不编。
#[cfg(feature = "script-runtime")]
#[derive(Debug)]
struct MissingFiles(Vec<String>);

#[cfg(feature = "script-runtime")]
impl std::fmt::Display for MissingFiles {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "missing files under the asset root: {}", self.0.join(", "))
    }
}

#[cfg(feature = "script-runtime")]
impl std::error::Error for MissingFiles {}

/// 北冥：纯数据模式（`--pack-only`，或没有编特性 script-runtime）收到要脚本运行时的请求：`contract.pack-only-violation` 的错误
/// （`serve` 里随应答交回、进程继续；命令行上打 stderr 一行信封、退出码照前缀是 4）。
fn pack_only_violation(at: &str, message: impl Into<String>) -> pack::PackError {
    pack::PackError { code: pack::PACK_ONLY_VIOLATION, at: at.into(), message: message.into() }
}

/// 北冥：命令行上要脚本运行时的子命令（render、setup）在纯数据模式下被拒：stderr 一行错误信封，以退出码 4 结束。
/// 信息照实说原因：命令行带了 `--pack-only`（构建里有脚本运行时），还是这个构建本来就没有编特性 script-runtime。
fn pack_only_cli(cmd: &str) -> ! {
    let message = if cfg!(feature = "script-runtime") {
        format!("core-render {cmd} 在 --pack-only 纯数据模式下不执行脚本：只认场景包（pack-info、render-pack、serve --pack-only）")
    } else {
        format!("core-render {cmd} 要内嵌脚本运行时，这个构建是纯数据构建（没有编特性 script-runtime）：只认场景包（pack-info、render-pack、serve --pack-only）")
    };
    let pe = pack_only_violation(cmd, message);
    eprintln!("{}", pe.json());
    std::process::exit(pack::exit_code(pe.code));
}

/// `--camera {position, target, fov?}` (fov in degrees, vertical).
fn override_camera(c: &mut scene::CameraData, v: &serde_json::Value) -> Result<()> {
    let v3 = |k: &str| -> Result<Vec3> {
        let a: [f32; 3] = serde_json::from_value(v[k].clone()).with_context(|| format!("--camera: {k} must be [x, y, z]"))?;
        Ok(Vec3::from(a))
    };
    let (pos, target) = (v3("position")?, v3("target")?);
    let fwd = (target - pos).try_normalize().ok_or_else(|| anyhow!("--camera: position == target"))?;
    let right = fwd.cross(Vec3::Y).try_normalize().unwrap_or(Vec3::X);
    (c.position, c.forward, c.right, c.up) = (pos, fwd, right, right.cross(fwd));
    if let Some(fov) = v["fov"].as_f64() {
        c.tan_half_fov = (fov.to_radians() as f32 * 0.5).tan();
    }
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(String::as_str).unwrap_or("help");
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let presets = flag("--presets").map(PathBuf::from).unwrap_or_else(default_presets_dir);
    match cmd {
        "info" => {
            let g = gpu::Gpu::new()?;
            // 北冥：--limits 打适配器与设备的上限、特性全文（`Gpu::limits_report`），不加时照旧一行
            if args.iter().any(|a| a == "--limits") {
                println!("{}", serde_json::to_string(&g.limits_report())?);
                return Ok(());
            }
            println!("{}", serde_json::json!({ "adapter": g.adapter_info.name, "hwrt": g.hwrt, "backend": format!("{:?}", g.adapter_info.backend), "hwrt": g.hwrt, "device_type": format!("{:?}", g.adapter_info.device_type), "driver": g.adapter_info.driver }));
        }
        // 北冥：--pack-only（纯数据模式）下命令行的 render 同样拒绝脚本；没有编特性 script-runtime 的构建恒为纯数据模式。
        #[cfg(feature = "script-runtime")]
        "render" if args.iter().any(|a| a == "--pack-only") => pack_only_cli("render"),
        #[cfg(not(feature = "script-runtime"))]
        "render" => pack_only_cli("render"),
        #[cfg(feature = "script-runtime")]
        "render" => {
            let (max_bounces, max_glossy_bounces) = parse_bounce_flags(&args).unwrap_or_else(|e| exit_pack_error(&e));
            let t0 = Instant::now();
            let g = gpu::Gpu::new()?;
            let init_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let job = Job {
                game: GameJob {
                    bundle: PathBuf::from(args.get(2).filter(|a| !a.starts_with("-")).ok_or_else(|| anyhow!("game bundle required"))?),
                    runtime: flag("--runtime").map(PathBuf::from),
                    assets: PathBuf::from(flag("--assets").unwrap_or_else(|| ".".into())),
                    room: flag("--room").unwrap_or_else(|| "local".into()),
                    seed: flag("--seed").map(|s| s.parse()).transpose()?,
                    state: flag("--state").map(|f| -> Result<serde_json::Value> { Ok(serde_json::from_slice(&std::fs::read(f)?)?) }).transpose()?,
                    seq: 0,
                },
                out: PathBuf::from(flag("-o").unwrap_or_else(|| "out.png".into())),
                kernel_seed: None,
                spp: flag("--spp").map(|s| s.parse()).transpose()?,
                stats: flag("--stats").map(PathBuf::from),
                denoise: if args.iter().any(|a| a == "--no-denoise") { Some(false) } else { None },
                denoise_device: (denoise::OidnDevice::Cpu, false),
                overrides: merge_bounce_overrides(
                    flag("--override").map(|s| serde_json::from_str(&s)).transpose()?,
                    max_bounces,
                    max_glossy_bounces,
                )?,
                camera: flag("--camera").map(|s| serde_json::from_str(&s)).transpose()?,
                preset: flag("--preset"),
                time: flag("--time").map(|s| s.parse()).transpose()?,
                size: (flag("--width").map(|s| s.parse()).transpose()?, flag("--height").map(|s| s.parse()).transpose()?),
                hdr: flag("--hdr").map(PathBuf::from),
                signals: flag("--signals").map(PathBuf::from),
                passes: None,
                transparent: false,
                background_light: true,
                world_env: None,
                cycles_film: None,
                motion: None,
                lightgroups: vec![],
                light_paths: false,
            };
            let stats = render(&g, &job, &presets, init_ms, &mut Hosts::default())?;
            println!("{}", serde_json::to_string(&stats)?);
        }
        "pack-info" | "render-pack" => {
            if let Err(e) = pack_command(cmd, &args, &presets) {
                match e.downcast_ref::<pack::PackError>() {
                    Some(pe) => exit_pack_error(pe),
                    None => return Err(e),
                }
            }
        }
        "ae" => {
            // core-render ae linear.exr <ev100 it was exposed at> [lowPercent highPercent compensation minEv maxEv]
            let img = image::open(&args[2])?.to_rgb32f();
            let k = 2f32.powf(args[3].parse::<f32>()?);
            let px: Vec<Vec3> = img.pixels().map(|p| Vec3::new(p.0[0], p.0[1], p.0[2]) * k).collect();
            let num = |i: usize, d: f32| args.get(i).and_then(|v| v.parse::<f32>().ok()).unwrap_or(d);
            let mut pre: beiming_core_path::desc::Preset = serde_json::from_str(&std::fs::read_to_string(presets.join("cinematic.json"))?)?;
            pre.post.auto_exposure.low_percent = num(4, 70.0);
            pre.post.auto_exposure.high_percent = num(5, 97.0);
            pre.post.auto_exposure.histogram_log_min = -10.0;
            pre.post.auto_exposure.histogram_log_max = 20.0;
            let exp = beiming_core_path::desc::Exposure::Auto { compensation: num(6, 0.6), min_ev100: num(7, -1.5), max_ev100: num(8, 3.0) };
            let (_, ev) = post::exposure_scale(&px, &exp, &pre.post);
            println!("{{\"ev100\":{ev}}}");
        }
        #[cfg(feature = "script-runtime")]
        "setup" if args.iter().any(|a| a == "--pack-only") => pack_only_cli("setup"),
        #[cfg(not(feature = "script-runtime"))]
        "setup" => pack_only_cli("setup"),
        #[cfg(feature = "script-runtime")]
        "setup" => {
            // Setup cost of a game bundle in the embedded runtime (as on a render node).
            let t0 = Instant::now();
            let host = ScriptHost::new(&std::fs::read_to_string(args.get(2).ok_or_else(|| anyhow!("game bundle required"))?)?)?;
            let load_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let setup_ms = host.setup(&flag("--room").unwrap_or_else(|| "local".into()), flag("--seed").map(|v| v.parse()).transpose()?)?;
            let w = host.world.borrow();
            println!("{}", serde_json::json!({ "engine": "quickjs", "bundle_load_ms": load_ms, "setup_ms": setup_ms, "objects": w.objects.len(), "geometries": w.geometries.len(), "materials": w.materials.len(), "textures": w.textures.len(), "info": host.info }));
        }
        "montage" => {
            // core-render montage out.jpg --width 640 a.png b.png c.png  (horizontal strip)
            let out = PathBuf::from(&args[2]);
            let width: u32 = flag("--width").map(|w| w.parse()).transpose()?.unwrap_or(640);
            let inputs: Vec<&String> = args[3..].iter().filter(|a| !a.starts_with("--") && a.as_str() != width.to_string()).collect();
            let imgs: Vec<image::RgbImage> = inputs.iter().map(|p| image::open(p).map(|i| i.to_rgb8())).collect::<Result<_, _>>()?;
            let h = imgs.iter().map(|i| (i.height() as f32 * width as f32 / i.width() as f32) as u32).max().unwrap_or(1);
            let mut sheet = image::RgbImage::new(width * imgs.len() as u32 + 4 * (imgs.len() as u32 - 1), h);
            for (k, img) in imgs.iter().enumerate() {
                let r = image::imageops::resize(img, width, h, image::imageops::FilterType::Lanczos3);
                image::imageops::replace(&mut sheet, &r, (k as u32 * (width + 4)) as i64, 0);
            }
            sheet.save(&out)?;
        }
        "serve" => {
            // One job per stdin line: {id, game: bundle path (or game module + runtime: runtime module), assets, room,
            // seed, state?, seq?, out, spp?, denoise?, overrides?, camera?, preset?, width?, height?, time?, hdr? (raw f32
            // RGB linear radiance, nits), live? (not supported: the offline core has no real-time renderer)}; one result line
            // each: {id, ok, stats} or
            // {id, ok: false, error, missing?: [files to put under the asset root before retrying]}.
            // 北冥：--pack-only（纯数据模式）只答 check-wgsl、pack-info、render-pack；游戏作业与别的 op 答 contract.pack-only-violation
            // 后继续，不碰脚本运行时。没有编特性 script-runtime 的构建恒为纯数据模式（关不掉）。握手行：
            // {ready, adapter, init_ms, pack_only, script_runtime}。
            let t0 = Instant::now();
            let pack_only = !cfg!(feature = "script-runtime") || args.iter().any(|a| a == "--pack-only");
            // pack-info 和场景包校验只用 CPU；取不到设备的错随渲染请求交回。
            let g = gpu::Gpu::new();
            let mut init_ms = t0.elapsed().as_secs_f64() * 1000.0;
            #[cfg(feature = "script-runtime")]
            let mut hosts = Hosts::default();
            let device = || g.as_ref().map_err(|e| anyhow!("{e:#}"));
            println!("{}", serde_json::json!({ "ready": true, "adapter": g.as_ref().ok().map(|g| &g.adapter_info.name), "init_ms": init_ms, "pack_only": pack_only, "script_runtime": cfg!(feature = "script-runtime") }));
            for line in std::io::stdin().lock().lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let v: serde_json::Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(e) => {
                        println!("{}", serde_json::json!({ "id": null, "ok": false, "error": e.to_string() }));
                        continue;
                    }
                };
                // 北冥：纯数据模式的守卫。无 op 的行是游戏作业（要脚本运行时）；op 不是三个场景包作业的也不放行。都在解析作业之前
                // 拒掉，game_request 与脚本运行时根本不会被调用；进程不退出，接着答后面的行。
                if pack_only && !matches!(v.get("op").and_then(|op| op.as_str()), Some("check-wgsl") | Some("pack-info") | Some("render-pack")) {
                    let mut reply = pack_only_violation(
                        "serve",
                        if v.get("op").is_none() {
                            "core-render serve 运行在 --pack-only 纯数据模式，禁止执行脚本/game 请求".to_string()
                        } else {
                            format!("core-render serve 运行在 --pack-only 纯数据模式，禁止执行脚本/game 请求；不认识的作业 op：{}", v["op"])
                        },
                    )
                    .json();
                    reply["ok"] = false.into();
                    reply["id"] = v["id"].clone();
                    println!("{reply}");
                    continue;
                }
                let result = match v.get("op") {
                    None => {
                        // （纯数据构建里 pack_only 恒为真，上面已经拒掉，到不了这里。）
                        #[cfg(feature = "script-runtime")]
                        { device().and_then(|gpu| game_request(&v, gpu, &presets, std::mem::take(&mut init_ms), &mut hosts)) }
                        #[cfg(not(feature = "script-runtime"))]
                        { Err(anyhow!("unreachable: 没有特性 script-runtime 的 serve 恒为 --pack-only")) }
                    }
                    Some(op) => (|| match op.as_str() {
                        Some("check-wgsl") => check_wgsl_request(&v, device()?),
                        Some("pack-info") => {
                            let args: PackOptions = serde_json::from_value(v.clone())?;
                            let frames: Vec<u32> = serde_json::from_value(v["frames"].clone())?;
                            Ok(serde_json::json!({ "info": pack_infos(&args, &frames, &presets, None, None)? }))
                        }
                        Some("render-pack") => {
                            let args: PackOptions = serde_json::from_value(v.clone())?;
                            let stats = render_pack(args, &presets, Some((device(), init_ms)))?;
                            init_ms = 0.0;
                            Ok(serde_json::json!({ "stats": stats }))
                        }
                        _ => Err(anyhow!("不认识的作业 op：{op}")),
                    })(),
                };
                let mut reply = match result {
                    Ok(mut reply) => { reply["ok"] = true.into(); reply }
                    Err(e) => {
                        let mut reply = match e.downcast_ref::<pack::PackError>() {
                            Some(pe) => pe.json(),
                            None => serde_json::json!({ "error": format!("{e:#}") }),
                        };
                        #[cfg(feature = "script-runtime")]
                        if v.get("op").is_none() {
                            reply["missing"] = serde_json::json!(e.downcast_ref::<MissingFiles>().map(|m| &m.0));
                        }
                        reply["ok"] = false.into();
                        reply
                    }
                };
                reply["id"] = v["id"].clone();
                println!("{reply}");
            }
        }
        // 北冥：`as-size --blas N,N,… [--instances K]`：每个数是一个 BLAS 的三角形数，问驱动这些 BLAS 与 K 个实例的 TLAS 占多少
        // 字节（`Gpu::as_sizes`，不建、不要几何），给大场景估显存。这块显卡没有硬件求交或后端不认时报错
        "as-size" => {
            let g = gpu::Gpu::new()?;
            if !g.hwrt {
                return Err(anyhow!("as-size：这块显卡没开硬件求交，没有加速结构可问"));
            }
            let blases: Vec<Vec<u32>> = flag("--blas").ok_or_else(|| anyhow!("as-size 要 --blas N,N,…"))?.split(',').map(|n| n.trim().parse::<u32>().map(|n| vec![n])).collect::<Result<_, _>>()?;
            let instances: u32 = flag("--instances").map(|s| s.parse()).transpose()?.unwrap_or(0);
            let (blas, tlas, scratch) = g.as_sizes(&blases, instances).ok_or_else(|| anyhow!("as-size：{:?} 后端问不到加速结构的尺寸", g.adapter_info.backend))?;
            println!("{}", serde_json::json!({ "adapter": g.adapter_info.name, "backend": format!("{:?}", g.adapter_info.backend), "blasTriangles": blases.iter().map(|b| b[0]).collect::<Vec<_>>(), "blasBytes": blas, "instances": instances, "tlasBytes": tlas, "maxScratchBytes": scratch }));
        }
        "fncheck-host" => fncheck_host(args.get(2).map(String::as_str).unwrap_or(""))?,
        "denoise" => denoise_files(&flag)?,
        _ => {
            eprintln!("usage: core-render render <bundle.js> -o out.png [--assets DIR] [--state f.json] [--camera JSON] [--spp N] | pack-info <pack dir> | render-pack <pack dir> -o out.png | serve [--pack-only] | setup | info | fncheck-host <id>");
            eprintln!("render / render-pack: [--max-bounces N] [--max-glossy-bounces N]. maxGlossyBounces values 0 and 1 both stop after the first glossy hit.");
            std::process::exit(2);
        }
    }
    Ok(())
}

fn check_wgsl_request(v: &serde_json::Value, gpu: &gpu::Gpu) -> Result<serde_json::Value> {
    let material_functions = match v.get("material_functions") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) => Some(s.as_str()),
        Some(other) => return Err(anyhow!("check-wgsl：material_functions 应为字符串，收到 {other}")),
    };
    let hwrt = match v.get("hwrt") {
        None | Some(serde_json::Value::Null) => gpu.hwrt,
        Some(serde_json::Value::Bool(b)) => *b,
        Some(other) => return Err(anyhow!("check-wgsl：hwrt 应为布尔值，收到 {other}")),
    };
    let compile_ms = gpu.check_wgsl(material_functions, gpu.switches, hwrt)?;
    Ok(serde_json::json!({ "compile_ms": compile_ms, "hwrt": hwrt }))
}

/// 游戏作业（serve 里无 op 的行）：要脚本运行时，纯数据构建不编。
#[cfg(feature = "script-runtime")]
fn game_request(v: &serde_json::Value, g: &gpu::Gpu, presets: &Path, init_ms: f64, hosts: &mut Hosts) -> Result<serde_json::Value> {
    let game = GameJob::from_json(v)?;
    let job = Job {
        game,
        out: PathBuf::from(v["out"].as_str().unwrap_or("out.png")),
        kernel_seed: None,
        spp: v["spp"].as_u64().map(|x| x as u32),
        stats: None,
        denoise: v["denoise"].as_bool(),
        denoise_device: (denoise::OidnDevice::Cpu, false),
        overrides: merge_bounce_overrides(
            v.get("overrides").filter(|o| !o.is_null()).cloned(),
            parse_opt_u32_field(v, "maxBounces")?,
            parse_opt_u32_field(v, "maxGlossyBounces")?,
        )?,
        camera: v.get("camera").filter(|c| !c.is_null()).cloned(),
        preset: v["preset"].as_str().map(String::from),
        time: v["time"].as_f64().map(|t| t as f32),
        size: (v["width"].as_u64().map(|x| x as u32), v["height"].as_u64().map(|x| x as u32)),
        hdr: v["hdr"].as_str().map(PathBuf::from),
        signals: v["signals"].as_str().map(PathBuf::from),
        passes: None,
        transparent: false,
        background_light: true,
        world_env: None,
        cycles_film: None,
        motion: None,
        lightgroups: vec![],
        light_paths: false,
    };
    // (A `live` job asks for the real-time renderer, which this build does not have.)
    match v["live"].as_u64() {
        Some(_) => Err(anyhow!("live: not supported (the offline core has no real-time renderer)")),
        None => Ok(serde_json::json!({ "stats": render(g, &job, presets, init_ms, hosts)? })),
    }
}

/// 北冥：`fncheck-host <函数标识>`：宿主一侧照 Cycles 移植的函数（`pixel_filter`、`packed_normal`、`pack` 的快门里变焦），协议同函数级比对外壳的标准答案程序
/// （../../fncheck/cycles/ref.cpp）：stdin 是小端 f32 流，每组 n_in 个；stdout 每组 n_out 个。标识不认识退出 1，最后一组不完整退出 2。
fn fncheck_host(id: &str) -> Result<()> {
    use beiming_core_path::pixel_filter as pf;
    type F = fn(&[f32], &mut [f32]);
    let (n_in, n_out, f): (usize, usize, F) = match id {
        // 法线的存储精度（packed_normal.rs）：码拆成两半 dx、dy，各存成一个 f32（整数值，不超过 65535）
        "packed_normal_encode" => (3, 2, |i, o| {
            let c = beiming_core_path::packed_normal::encode([i[0], i[1], i[2]]);
            o[0] = (c & 0xffff) as f32;
            o[1] = (c >> 16) as f32;
        }),
        "packed_normal_decode" => (2, 3, |i, o| o.copy_from_slice(&beiming_core_path::packed_normal::decode(i[0] as u32 | (i[1] as u32) << 16))),
        "packed_normal_decode_simd" => (2, 3, |i, o| o.copy_from_slice(&beiming_core_path::packed_normal::decode_simd(i[0] as u32 | (i[1] as u32) << 16))),
        // 相机在快门里变焦（pack.rs）：相邻两个关键时刻的 fovY 与之间的位置；标准答案在快门前半段、后半段各出一个，这里两个都是它
        "half_tan_between" => (3, 2, |i, o| o.fill(pack::half_tan_between(f64::from(i[0]), f64::from(i[1]), f64::from(i[2])) as f32)),
        "filter_func_box" => (2, 1, |i, o| o[0] = pf::filter_func_box(i[0], i[1])),
        "filter_func_gaussian" => (2, 1, |i, o| o[0] = pf::filter_func_gaussian(i[0], i[1])),
        "filter_func_blackman_harris" => (2, 1, |i, o| o[0] = pf::filter_func_blackman_harris(i[0], i[1])),
        // 输入：种类（scene/film.h 的 FilterType 的数值）、宽度
        "filter_table" => (2, pf::FILTER_TABLE_SIZE, |i, o| {
            let kind = [pf::FilterType::Box, pf::FilterType::Gaussian, pf::FilterType::BlackmanHarris][i[0] as usize];
            o.copy_from_slice(&pf::filter_table(kind, i[1]));
        }),
        _ => {
            eprintln!("unknown function id: {id}");
            std::process::exit(1);
        }
    };
    let mut input = vec![];
    std::io::Read::read_to_end(&mut std::io::stdin().lock(), &mut input)?;
    if input.len() % (4 * n_in) != 0 {
        eprintln!("truncated input: {} bytes is not a whole number of {n_in}-float groups", input.len());
        std::process::exit(2);
    }
    let floats: Vec<f32> = input.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    let mut out = vec![0.0f32; floats.len() / n_in * n_out];
    for (i, o) in floats.chunks_exact(n_in).zip(out.chunks_exact_mut(n_out)) {
        f(i, o);
    }
    std::io::Write::write_all(&mut std::io::stdout().lock(), &out.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>())?;
    Ok(())
}

/// 两种入口先解成同一份参数；默认值、取值范围与场景构建只在执行处判一次。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackOptions {
    pack: PathBuf,
    frame: Option<u32>,
    width: Option<u32>,
    height: Option<u32>,
    spp: Option<u32>,
    seed: Option<u64>,
    denoise: Option<bool>,
    denoise_device: Option<String>,
    out: Option<PathBuf>,
    passes: Option<PathBuf>,
    hdr: Option<PathBuf>,
    signals: Option<PathBuf>,
    preset: Option<String>,
    #[serde(rename = "override")]
    overrides: Option<serde_json::Value>,
    max_bounces: Option<u32>,
    max_glossy_bounces: Option<u32>,
    pixel_filter: Option<String>,
    filter_width: Option<f32>,
    clamp_direct: Option<f32>,
    clamp_indirect: Option<f32>,
    filter_glossy: Option<f32>,
    #[serde(default)]
    light_paths: bool,
    shutter_angle: Option<f32>,
    shutter_samples: Option<u32>,
    shutter_position: Option<String>,
    adaptive_threshold: Option<f32>,
    adaptive_min_samples: Option<u32>,
    caustics_reflective: Option<bool>,
    caustics_refractive: Option<bool>,
    #[serde(skip)]
    stats: Option<PathBuf>,
}

fn usage(at: &str, message: String) -> anyhow::Error {
    pack::PackError { code: pack::BAD_ARGUMENT, at: at.into(), message }.into()
}

fn exit_pack_error(e: &pack::PackError) -> ! {
    eprintln!("{}", e.json());
    std::process::exit(pack::exit_code(e.code))
}

fn parse_bounce_flags(argv: &[String]) -> Result<(Option<u32>, Option<u32>), pack::PackError> {
    let number = |name: &str| -> Result<Option<u32>, pack::PackError> {
        let bad = |message| pack::PackError { code: pack::BAD_ARGUMENT, at: name.into(), message };
        let mut first = None;
        for (i, _) in argv.iter().enumerate().filter(|(_, arg)| *arg == name) {
            let value = argv.get(i + 1).ok_or_else(|| bad("要给非负整数".into()))?;
            first.get_or_insert(value.parse().map_err(|_| bad(format!("{value:?} 不是非负整数")))?);
        }
        Ok(first)
    };
    Ok((number("--max-bounces")?, number("--max-glossy-bounces")?))
}

/// 北冥：从 JSON 请求中读取可选的非负整数（`u32`）字段；缺失或 `null` 返回 `Ok(None)`，
/// 负数、小数、字符串、布尔值或超出 `u32` 范围时返回 `BAD_ARGUMENT` 错误，与 `render-pack` 命令行口径一致。
/// 北冥：只有游戏作业（脚本运行时）读它，纯数据构建里没人读。
#[cfg_attr(not(feature = "script-runtime"), allow(dead_code))]
fn parse_opt_u32_field(v: &serde_json::Value, key: &str) -> Result<Option<u32>> {
    match v.get(key) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(val) => match val.as_u64() {
            Some(n) => u32::try_from(n).map(Some).map_err(|_| usage(key, format!("{key} 超出 u32 范围：{n}"))),
            None => Err(usage(key, format!("{key} 须为非负整数，收到 {val}"))),
        },
    }
}

/// 北冥：合并 `--max-bounces` / `--max-glossy-bounces` 到 preset `--override` JSON 的 `native` 段。
/// 显式弹射开关覆盖 `--override` 中同名字段，其余字段原样保留；两项都未给时原样返回。
/// 弹射计数采用内核口径（`NativePreset::max_bounces` / `max_glossy_bounces`，即 Cycles 界面上限 + 1；
/// 注意 `integrator.wgsl` 在光泽散射后以 `glossy_bounce >= max_glossy_bounce` 终止，因此内核值 `0` 与 `1`
/// 均在首次光泽反射后触顶，对应 Cycles 界面 `glossy_bounces = 0`）。
fn merge_bounce_overrides(
    overrides: Option<serde_json::Value>,
    max_bounces: Option<u32>,
    max_glossy_bounces: Option<u32>,
) -> Result<Option<serde_json::Value>> {
    if max_bounces.is_none() && max_glossy_bounces.is_none() {
        return Ok(overrides);
    }
    let mut root = match overrides {
        None | Some(serde_json::Value::Null) => serde_json::json!({}),
        Some(v @ serde_json::Value::Object(_)) => v,
        Some(_) => return Err(usage("--override", "--override 须为 JSON 对象才能与弹射上限参数合并".into())),
    };
    // 上面只放进来 JSON 对象与 `null`（换成了空对象），这里再取一次可变引用，取不到就是 `--override` 的用法错。
    let Some(root_obj) = root.as_object_mut() else {
        return Err(usage("--override", "--override 须为 JSON 对象才能与弹射上限参数合并".into()));
    };
    let native = root_obj.entry("native").or_insert_with(|| serde_json::json!({}));
    let Some(native_obj) = native.as_object_mut() else {
        return Err(usage("--override", "--override.native 须为 JSON 对象".into()));
    };
    if let Some(n) = max_bounces {
        native_obj.insert("maxBounces".into(), n.into());
    }
    if let Some(n) = max_glossy_bounces {
        native_obj.insert("maxGlossyBounces".into(), n.into());
    }
    Ok(Some(root))
}

impl PackOptions {
    /// OIDN 设备，以及是不是调用方指定的（指定时降噪失败就报错，见 Job::denoise_device）
    fn denoise_device(&self) -> Result<(denoise::OidnDevice, bool)> {
        let Some(v) = self.denoise_device.as_deref() else { return Ok((denoise::OidnDevice::Cpu, false)) };
        Ok((denoise::OidnDevice::parse(v).ok_or_else(|| usage("--denoise-device", format!("{v:?} 不是 {}", denoise::OidnDevice::NAMES)))?, true))
    }

    /// 运动模糊：快门角（度）、窗口里取几个时刻与快门位置（不给是从帧起点打开）；快门角是 0 或没给时 None。
    fn shutter(&self) -> Result<Option<(f32, Option<u32>, pack::ShutterPosition)>> {
        let angle = self.shutter_angle.unwrap_or(0.0);
        if !(0.0..=360.0).contains(&angle) {
            return Err(usage("--shutter-angle", format!("{angle} 不是 [0, 360] 里的度数")));
        }
        let position = match self.shutter_position.as_deref() {
            None => pack::ShutterPosition::Start,
            Some(s) => pack::ShutterPosition::parse(s).ok_or_else(|| usage("--shutter-position", format!("{s:?} 不是 {}", pack::ShutterPosition::NAMES)))?,
        };
        match self.shutter_samples {
            Some(0) => Err(usage("--shutter-samples", "快门窗口里至少取 1 个时刻".into())),
            Some(n) if angle == 0.0 && n > 1 => Err(usage("--shutter-samples", format!("快门角是 0，却要取 {n} 个时刻"))),
            n => Ok((angle > 0.0).then_some((angle, n, position))),
        }
    }

    fn size(&self) -> Result<(u32, u32)> {
        let size = (self.width.unwrap_or(1280), self.height.unwrap_or(720));
        if size.0 == 0 || size.1 == 0 {
            return Err(usage("--width", "画面的宽和高都要大于 0".into()));
        }
        Ok(size)
    }

    fn film(&self) -> Result<CyclesFilm> {
        let real = |name: &str, value: Option<f32>, lo: f32, hi: f32, default: f32| {
            let v = value.unwrap_or(default);
            if (lo..=hi).contains(&v) { Ok(v) } else { Err(usage(name, format!("{v} 不是 [{lo}, {hi}] 里的数"))) }
        };
        let name = self.pixel_filter.as_deref().unwrap_or("box");
        let kind = beiming_core_path::pixel_filter::FilterType::parse(name)
            .ok_or_else(|| usage("--pixel-filter", format!("{name:?} 不是 box、gaussian、blackman-harris")))?;
        let width = real("--filter-width", self.filter_width, 0.01, 10.0, 1.0)?;
        let glossy = real("--filter-glossy", self.filter_glossy, 0.0, 10.0, 0.0)?;
        if self.light_paths && self.passes.is_none() {
            return Err(usage("--light-paths", "光路通道随 --passes 出层，要同时给 --passes DIR".into()));
        }
        // 自适应采样：给了噪声阈值才开；两项的范围照 Blender 界面的（properties.py 的 adaptive_threshold、adaptive_min_samples）
        let adaptive = match (self.adaptive_threshold, self.adaptive_min_samples) {
            (None, Some(_)) => return Err(usage("--adaptive-min-samples", "最少样本数随自适应采样用，要同时给 --adaptive-threshold".into())),
            (None, None) => None,
            (Some(t), m) => {
                let m = m.unwrap_or(0);
                if m > 4096 {
                    return Err(usage("--adaptive-min-samples", format!("{m} 不是 [0, 4096] 里的整数")));
                }
                Some((real("--adaptive-threshold", Some(t), 0.0, 1.0, 0.0)?, m))
            }
        };
        Ok(CyclesFilm {
            adaptive,
            filter_table: gpu::KernelFilterTable::new(kind, width),
            sample_clamp_direct: real("--clamp-direct", self.clamp_direct, 0.0, 1e8, 0.0)? * 3.0,
            sample_clamp_indirect: real("--clamp-indirect", self.clamp_indirect, 0.0, 1e8, 0.0)? * 3.0,
            filter_glossy: if glossy == 0.0 { 0.0 } else { 1.0 / glossy },
            caustics_reflective: self.caustics_reflective,
            caustics_refractive: self.caustics_refractive,
            caustics_off: 0,
        })
    }
}

fn pack_command(cmd: &str, argv: &[String], presets: &Path) -> Result<()> {
    let flag = |name: &str| argv.iter().position(|a| a == name).and_then(|i| argv.get(i + 1)).cloned();
    let integer = |name: &str, s: &str| s.parse::<u32>().map_err(|_| usage(name, format!("{s:?} 不是非负整数")));
    let num = |name: &str| flag(name).map(|s| integer(name, &s)).transpose();
    let (max_bounces, max_glossy_bounces) = parse_bounce_flags(argv)?;
    let real = |name: &str| flag(name).map(|s| s.parse::<f32>().map_err(|_| usage(name, format!("{s:?} 不是数")))).transpose();
    // 北冥：自适应采样的两个开关写在末尾、没跟值时报错，不当成没给（没给就是不开自适应采样）
    for name in ["--adaptive-threshold", "--adaptive-min-samples"] {
        if argv.iter().any(|a| a == name) && flag(name).is_none() {
            return Err(usage(name, "要跟一个数".into()));
        }
    }
    let args = PackOptions {
        pack: PathBuf::from(argv.get(2).filter(|a| !a.starts_with('-')).ok_or_else(|| usage("", "要给场景包目录".into()))?),
        frame: num("--frame")?, width: num("--width")?, height: num("--height")?, spp: num("--spp")?,
        seed: None, denoise: argv.iter().any(|a| a == "--no-denoise").then_some(false),
        denoise_device: argv.iter().position(|a| a == "--denoise-device").map(|i| argv.get(i + 1).cloned().ok_or_else(|| usage("--denoise-device", "要给 OIDN 设备名".into()))).transpose()?,
        out: flag("-o").map(PathBuf::from), passes: flag("--passes").map(PathBuf::from),
        hdr: flag("--hdr").map(PathBuf::from), signals: flag("--signals").map(PathBuf::from),
        preset: flag("--preset"),
        overrides: flag("--override").map(|s| serde_json::from_str(&s).map_err(|e| usage("--override", format!("{e}")))).transpose()?,
        max_bounces,
        max_glossy_bounces,
        pixel_filter: flag("--pixel-filter"), filter_width: real("--filter-width")?,
        clamp_direct: real("--clamp-direct")?, clamp_indirect: real("--clamp-indirect")?, filter_glossy: real("--filter-glossy")?,
        light_paths: argv.iter().any(|a| a == "--light-paths"), stats: flag("--stats").map(PathBuf::from),
        shutter_angle: real("--shutter-angle")?, shutter_samples: num("--shutter-samples")?, shutter_position: flag("--shutter-position"),
        adaptive_threshold: real("--adaptive-threshold")?, adaptive_min_samples: num("--adaptive-min-samples")?,
        caustics_reflective: argv.iter().any(|a| a == "--no-caustics-reflective").then_some(false),
        caustics_refractive: argv.iter().any(|a| a == "--no-caustics-refractive").then_some(false),
    };
    if cmd == "render-pack" {
        println!("{}", render_pack(args, presets, None)?);
    } else {
        let frames = match flag("--frames") {
            None => vec![args.frame.unwrap_or(0)],
            Some(list) => list.split(',').map(|s| integer("--frames", s)).collect::<Result<Vec<_>>>()?,
        };
        for info in pack_infos(&args, &frames, presets, flag("--record").as_deref(), num("--upload")?)? {
            println!("{info}");
        }
    }
    Ok(())
}

fn pack_infos(args: &PackOptions, frames: &[u32], presets: &Path, record: Option<&str>, upload: Option<u32>) -> Result<Vec<serde_json::Value>> {
    let size = args.size()?;
    args.film()?; // 单帧 pack-info 也校验命令行给的成像参数。
    let overrides = merge_bounce_overrides(args.overrides.clone(), args.max_bounces, args.max_glossy_bounces)?;
    let t = Instant::now();
    let p = pack::load(&args.pack)?;
    let mut load_ms = t.elapsed().as_secs_f64() * 1000.0;
    frames.iter().map(|&k| {
        let frame = k as usize;
        let t = Instant::now();
        let b = pack::build(&p, frame, size, args.preset.as_deref(), presets, overrides.as_ref())?;
        let build_ms = t.elapsed().as_secs_f64() * 1000.0;
        if let Some(out) = record {
            std::fs::write(out, serde_json::to_vec_pretty(&pack::record(&p, frame, &b))?)?;
        }
        let mut info = pack::info(&p, frame, &b);
        info["timings_ms"] = serde_json::json!({ "load_ms": load_ms, "build_ms": build_ms });
        load_ms = 0.0;
        if let Some(n) = upload {
            if n == 0 || frame + n as usize > p.count {
                return Err(usage("--upload", format!("要 1 到 {} 帧", p.count - frame)));
            }
            let t0 = Instant::now();
            let mut g = gpu::Gpu::new()?;
            g.time_tlas = true;
            let init_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let mut rows = vec![];
            for k in frame..frame + n as usize {
                let t = Instant::now();
                let b = pack::build(&p, k, size, args.preset.as_deref(), presets, overrides.as_ref())?;
                let mut timings: Vec<(String, f64)> = vec![("build_ms".into(), t.elapsed().as_secs_f64() * 1000.0)];
                let mut sc = b.scene;
                pack::check_traversal(&sc, g.hwrt)?;
                pack::check_world_env_limits(p.world_env.as_deref(), g.device.limits().max_texture_dimension_2d)?;
                let mut prep = prepare_once(g.hwrt, &mut sc, &mut timings, None)?;
                let mut params = prep.params;
                pack::apply_world_env(p.world_env.as_deref(), &mut prep, &mut params);
                let film = g.film_buffer(size.0, size.1, &gpu::KernelFilm::new(0))?;
                drop(g.upload(&sc, &film, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, beiming_core_path::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, &mut timings)?);
                timings.push(("frame_pack_ms".into(), t.elapsed().as_secs_f64() * 1000.0));
                rows.push(serde_json::json!({ "frame": k, "timings_ms": timings.iter().map(|(k, v)| (k.clone(), serde_json::json!((v * 100.0).round() / 100.0))).collect::<serde_json::Map<_, _>>() }));
            }
            info["upload"] = serde_json::json!({ "adapter": g.adapter_info.name, "hwrt": g.hwrt, "gpu_init_ms": init_ms, "frames": rows });
        }
        Ok(info)
    }).collect()
}

fn render_pack(args: PackOptions, presets: &Path, warm: Option<(Result<&gpu::Gpu>, f64)>) -> Result<serde_json::Value> {
    let size = args.size()?;
    let film = args.film()?;
    let denoise_device = args.denoise_device()?;
    let shutter = args.shutter()?;
    if film.adaptive.is_some() && shutter.is_some() {
        return Err(usage("--adaptive-threshold", "自适应采样还不能与运动模糊（--shutter-angle）一起用".into()));
    }
    let overrides = merge_bounce_overrides(args.overrides, args.max_bounces, args.max_glossy_bounces)?;
    let frame = args.frame.unwrap_or(0) as usize;
    let t_total = Instant::now();
    // 清单没有钉住各个数据文件的摘要；每次重读，才能看到原目录里重新导出的包。
    let mut p = pack::load(&args.pack)?;
    let mut film = film;
    film.resolve_caustics(&p);
    let cold;
    let (g, init_ms) = match warm {
        Some((gpu, ms)) => (gpu?, ms),
        None => {
            let t = Instant::now();
            cold = gpu::Gpu::new()?;
            (&cold, t.elapsed().as_secs_f64() * 1000.0)
        }
    };
    let t = Instant::now();
    // 快门窗口：快门角 ÷ 360 帧长，打开的时刻照快门位置（时间键契约 5.5）；窗口要的行包里没有的，渲之前就报错。窗口里动的实例
    // 照 Cycles 不把法线烘进世界空间（`Pack::in_motion`），快门里各个时刻的场景只差实例在哪
    let window = shutter.map(|(angle, _, position)| (f64::from(angle) / 360.0, position));
    if let Some((w, position)) = window {
        pack::check_shutter_window(&p, frame, w, position)?;
        p.in_motion = pack::rows_in_motion(&p, frame, w, position);
    }
    let b = pack::build(&p, frame, size, args.preset.as_deref(), presets, overrides.as_ref())?;
    let motion = pack::motion_step(&p, frame, size, &b, window)?;
    let timings = vec![("gpu_init_ms".into(), init_ms), ("pack_ms".into(), t.elapsed().as_secs_f64() * 1000.0)];
    let job = Job {
        // （场景来自场景包，不来自游戏脚本：`finish` 不读 `game`）
        game: GameJob { bundle: args.pack.clone(), runtime: None, assets: args.pack.clone(), room: String::new(), seed: None, state: None, seq: 0 },
        out: args.out.unwrap_or_else(|| "out.png".into()),
        spp: args.spp,
        kernel_seed: args.seed,
        stats: args.stats,
        denoise: args.denoise,
        denoise_device,
        overrides,
        camera: None,
        preset: args.preset,
        time: None,
        size: (Some(size.0), Some(size.1)),
        hdr: args.hdr,
        signals: args.signals,
        transparent: !p.world_visible,
        // 常量世界照 Cycles 关掉背景灯；带非全黑 `world.env` 环境贴图时开背景灯走既有 MIS 通道（见 Job::background_light）
        background_light: p.world_env.as_ref().is_some_and(|e| e.brightest > 0.0),
        world_env: p.world_env.clone(),
        cycles_film: Some(film),
        motion,
        lightgroups: if args.passes.is_some() { p.lightgroups() } else { vec![] },
        passes: args.passes,
        light_paths: args.light_paths,
    };
    // 运动模糊：快门窗口是 [打开, 打开 + 快门时长)，打开的时刻照快门位置（时间键契约 5.5），窗口里位置 u（[0, 1)）处的场景由
    // `pack::build_at` 从相邻两个关键时刻（整帧行与快门里的子帧行）的状态插值出来
    let (open, length) = window.map_or((0.0, 0.0), |(w, position)| (position.open(w), w));
    let mut scene_at = |u: f64| Ok(pack::build_at(&mut p, frame, open + u * length, size, job.preset.as_deref(), presets, job.overrides.as_ref())?.scene);
    let mut stats = finish(g, b.scene, &job, init_ms, timings, t_total, shutter.map(|(_, steps, _)| Shutter { steps, scene_at: &mut scene_at }))?;
    if let Some((angle, _, position)) = shutter {
        stats["shutter"]["angleDeg"] = angle.into();
        if position != pack::ShutterPosition::Start {
            stats["shutter"]["position"] = position.name().into();
        }
    }
    stats["pack"] = serde_json::json!({ "id": p.id, "frame": frame, "frames": p.count });
    if let Some(f) = &job.stats {
        std::fs::write(f, serde_json::to_vec_pretty(&stats)?)?;
    }
    Ok(stats)
}

/// 北冥：`--passes DIR` 出的层。每个通道一个文件、没有文件头、行主序（行从上到下，像素从左到右，一个像素里各分量挨着）、
/// 每个数 4 字节小端，文件名是「通道名.类型」（帧源接口契约 3.3 的写法，与页面宿主一致）。objectId 的两个分量类型不同：
/// id（u32）进 objectId.u32，coverage（f32）另进 objectId.coverage.f32，两个文件形状相同。
/// 通道的数值照输出通道契约：color 是 RGBA（RGB 是样本均值，已经预乘 A）；depth、objectId、normal 取辅助样本；
/// denoiseAlbedo 是首次命中处漫反射类闭包的反照率之和的均值（照 Cycles 的降噪特征，不跟反射、不按粗糙度加权）；denoiseNormal 照 Cycles 的降噪特征换到它的相机空间（看 +Z、Y 向上：
/// kernel/film/denoising_passes.h 把世界空间的法线经 worldtocamera 变过去），见 STRUCTURES.md「输出通道」。
/// motion 照输出通道契约 5.6：辅助样本的命中点在相邻一帧（开着快门时是快门打开、关上两个时刻）的屏幕位置之差，宿主一侧用双精度求
/// （`motion::layer`），`motion` 是 None（只有一帧的包、不开快门）时全 0。分灯组 `lightgroup:<名>` 每组一个文件 `lightgroup-<名>.f32`（RGB；文件名里冒号换成连字符，
/// Windows 不收冒号），名字与次序照 `lightgroups`（场景包里的全部组）。另写一份通道声明 passes.json（passes/0.1，列交出的七个固定通道
/// 与各分灯组）。带 --light-paths 时另出八个光路通道 `<通道名>.f32`（RGB，照输出通道契约 5.11：直接光、间接光是光的累加和除以同类表面颜色的
/// 累加和），三类表面颜色（样本均值，不是登记的通道）写进 `diffuseColor.f32`、`glossyColor.f32`、`transmissionColor.f32`，文件名记在通道声明的
/// `ext."core.surfaceColors"` 里。返回给 stdout 统计的一段：每个通道的文件、形状 [高, 宽, 分量数]、分量名与类型。
fn write_passes(dir: &Path, frame: &gpu::Frame, params: &gpu::Params, motion: Option<&beiming_core_path::motion::Step>, deform_tris: Option<&pack::DeformTris>, lightgroups: &[String]) -> Result<serde_json::Value> {
    let aux = frame.aux.as_ref().ok_or_else(|| anyhow!("要出层，渲染却没有带辅助层"))?;
    std::fs::create_dir_all(dir)?;
    let (h, w) = (frame.height as usize, frame.width as usize);
    let denoise_normal: Vec<f32> = camera_normals(frame, params).iter().flat_map(|n| [n.x, n.y, n.z]).collect();
    let color: Vec<f32> = frame.color.iter().zip(&frame.alpha).flat_map(|(c, a)| [c[0], c[1], c[2], *a]).collect();
    let flat = |v: &[[f32; 3]]| v.iter().flatten().copied().collect::<Vec<f32>>();
    let locate = |o: u32, t: u32| deform_tris.and_then(|d| d.locate(o, t));
    let motion = beiming_core_path::motion::layer(motion, &aux.hit, &aux.prim, frame.width, frame.height, &locate).map_err(|e| anyhow!(e))?;
    let f32s: [(&str, &str, &[&str], Vec<f32>); 7] = [
        ("color", "color.f32", &["R", "G", "B", "A"], color),
        ("depth", "depth.f32", &["Z"], aux.depth.clone()),
        ("objectId.coverage", "objectId.coverage.f32", &["coverage"], aux.coverage.clone()),
        ("normal", "normal.f32", &["X", "Y", "Z"], flat(&aux.normal)),
        ("motion", "motion.f32", &["X", "Y"], motion),
        ("denoiseAlbedo", "denoiseAlbedo.f32", &["R", "G", "B"], flat(&frame.albedo)),
        ("denoiseNormal", "denoiseNormal.f32", &["X", "Y", "Z"], denoise_normal),
    ];
    let mut layers = serde_json::Map::new();
    let entry = |file: &str, k: usize, comps: &[&str], ty: &str| serde_json::json!({ "file": file, "shape": [h, w, k], "components": comps, "type": ty });
    for (name, file, comps, data) in &f32s {
        debug_assert_eq!(data.len(), h * w * comps.len());
        std::fs::write(dir.join(file), bytemuck::cast_slice::<f32, u8>(data))?;
        layers.insert(name.to_string(), entry(file, comps.len(), comps, "f32"));
    }
    if frame.lightgroups.len() != lightgroups.len() {
        return Err(anyhow!("要出 {} 个分灯组，渲染读回了 {} 个", lightgroups.len(), frame.lightgroups.len()));
    }
    for (name, group) in lightgroups.iter().zip(&frame.lightgroups) {
        let file = format!("lightgroup-{name}.f32");
        std::fs::write(dir.join(&file), bytemuck::cast_slice::<f32, u8>(&flat(group)))?;
        layers.insert(format!("lightgroup:{name}"), entry(&file, 3, &["R", "G", "B"], "f32"));
    }
    // 光路通道：每个通道一个文件「通道名.f32」（RGB）；三类表面颜色不是登记的通道，文件名记在通道声明的私有数据 ext 里
    let mut surface_colors = serde_json::Map::new();
    if let Some(lp) = &frame.light_paths {
        for (name, layer) in gpu::LIGHT_PATH_NAMES.iter().zip(&lp.layers) {
            let file = format!("{name}.f32");
            std::fs::write(dir.join(&file), bytemuck::cast_slice::<f32, u8>(&flat(layer)))?;
            layers.insert(name.to_string(), entry(&file, 3, &["R", "G", "B"], "f32"));
        }
        for (name, layer) in ["diffuseColor", "glossyColor", "transmissionColor"].iter().zip(&lp.colors) {
            let file = format!("{name}.f32");
            std::fs::write(dir.join(&file), bytemuck::cast_slice::<f32, u8>(&flat(layer)))?;
            surface_colors.insert(name.to_string(), file.into());
        }
    }
    std::fs::write(dir.join("objectId.u32"), bytemuck::cast_slice::<u32, u8>(&aux.id))?;
    layers.insert("objectId".into(), entry("objectId.u32", 1, &["id"], "u32"));
    // 通道声明：各通道的属性照输出通道契约 3.1 的登记表
    let ch = |name: &str, comps: &[(&str, &str)], space: &str, sample: &str| {
        serde_json::json!({ "name": name, "components": comps.iter().map(|(n, t)| serde_json::json!({ "name": n, "type": t })).collect::<Vec<_>>(), "colorSpace": space, "sample": sample, "antialiased": sample == "accumulate" })
    };
    let (f, lin) = ("f32", "scene-linear-rec709");
    let table = serde_json::json!({
        "format": "passes/0.1",
        "channels": [
            ch("color", &[("R", f), ("G", f), ("B", f), ("A", f)], lin, "accumulate"),
            ch("depth", &[("Z", f)], "none", "sub0"),
            ch("objectId", &[("id", "u32"), ("coverage", f)], "none", "sub0"),
            ch("normal", &[("X", f), ("Y", f), ("Z", f)], "none", "sub0"),
            ch("motion", &[("X", f), ("Y", f)], "none", "sub0"),
            ch("denoiseAlbedo", &[("R", f), ("G", f), ("B", f)], lin, "accumulate"),
            ch("denoiseNormal", &[("X", f), ("Y", f), ("Z", f)], "none", "accumulate"),
        ],
    });
    let mut table = table;
    if let Some(chs) = table["channels"].as_array_mut() {
        chs.extend(gpu::LIGHT_PATH_NAMES.iter().filter(|_| frame.light_paths.is_some()).map(|name| ch(name, &[("R", f), ("G", f), ("B", f)], lin, "accumulate")));
        chs.extend(lightgroups.iter().map(|name| ch(&format!("lightgroup:{name}"), &[("R", f), ("G", f), ("B", f)], lin, "accumulate")));
    }
    if !surface_colors.is_empty() {
        table["ext"] = serde_json::json!({ "core.surfaceColors": surface_colors });
    }
    std::fs::write(dir.join("passes.json"), serde_json::to_vec_pretty(&table)?)?;
    Ok(serde_json::json!({ "dir": dir, "table": "passes.json", "layers": layers }))
}

/// 北冥：降噪特征的法线换到 Cycles 降噪特征的相机空间（看 +Z、Y 向上），出层的 denoiseNormal 与 OIDN 的引导用同一份。
fn camera_normals(frame: &gpu::Frame, params: &gpu::Params) -> Vec<Vec3> {
    let v3 = |v: [f32; 4]| Vec3::new(v[0], v[1], v[2]);
    let (right, up, fwd) = (v3(params.cam_right), v3(params.cam_up), v3(params.cam_fwd));
    frame.normal.iter().map(|n| { let n = Vec3::from(*n); Vec3::new(n.dot(right), n.dot(up), n.dot(fwd)) }).collect()
}

/// 北冥：`denoise`：拿现成的三张图（颜色、反照率、法线，各是 RGB f32 小端、行主序、没有文件头）走 render-pack 用的同一个
/// `denoise::oidn()`，输出同样格式的一张图；stdout 一行统计。给对拍用：别家渲染器的带噪颜色与降噪特征喂进来，和它自己降噪的结果比。
fn denoise_files(flag: &dyn Fn(&str) -> Option<String>) -> Result<()> {
    let need = |k: &str| flag(k).ok_or_else(|| anyhow!("denoise 要 {k}"));
    let (w, h): (usize, usize) = (need("--width")?.parse()?, need("--height")?.parse()?);
    let device = flag("--device").unwrap_or_else(|| "cpu".into());
    let prefilter = flag("--prefilter").unwrap_or_else(|| "accurate".into());
    let dev = denoise::OidnDevice::parse(&device).ok_or_else(|| anyhow!("--device 只认 {}", denoise::OidnDevice::NAMES))?;
    let pre = denoise::Prefilter::parse(&prefilter).ok_or_else(|| anyhow!("--prefilter 只认 accurate、fast、none"))?;
    // （宽高是命令行给的任意数：相乘按溢出查，0 也不收）
    let want = w.checked_mul(h).and_then(|n| n.checked_mul(12)).filter(|n| *n > 0).ok_or_else(|| anyhow!("--width、--height 是 {w}×{h}：都要大于 0，三张图的字节数也不能超出寻址范围"))?;
    let read = |k: &str| -> Result<Vec<Vec3>> {
        let bytes = std::fs::read(need(k)?)?;
        if bytes.len() != want {
            return Err(anyhow!("{k} 有 {} 字节，{w}×{h} 的 RGB f32 要 {want}", bytes.len()));
        }
        Ok(bytemuck::pod_collect_to_vec::<u8, f32>(&bytes).chunks(3).map(|p| Vec3::new(p[0], p[1], p[2])).collect())
    };
    let (color, albedo, normal) = (read("--color")?, read("--albedo")?, read("--normal")?);
    let t = Instant::now();
    let out = denoise::oidn(w, h, &color, &albedo, &normal, dev, pre).map_err(|e| anyhow!(e))?;
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    let raw: Vec<f32> = out.iter().flat_map(|c| [c.x, c.y, c.z]).collect();
    std::fs::write(need("-o")?, bytemuck::cast_slice(&raw))?;
    println!("{}", serde_json::json!({ "denoise": "oidn", "device": device, "prefilter": prefilter, "quality": "high", "width": w, "height": h, "denoise_ms": (ms * 10.0).round() / 10.0 }));
    Ok(())
}

/// PREFIX-diffuse.raw, -specular.raw, -emission.raw (RGB f32 each).
fn write_signals(prefix: &Path, diffuse: &[f32], specular: &[f32], emission: &[f32]) -> Result<()> {
    if let Some(parent) = prefix.parent() {
        std::fs::create_dir_all(parent)?;
    }
    for (name, v) in [("diffuse", diffuse), ("specular", specular), ("emission", emission)] {
        std::fs::write(format!("{}-{name}.raw", prefix.display()), bytemuck::cast_slice(v))?;
    }
    Ok(())
}

/// 脚本 bundle 的渲染（场景由脚本运行时建起来）：要特性 script-runtime，纯数据构建不编（场景包那一路是 `render_pack`）。
#[cfg(feature = "script-runtime")]
fn render(g: &gpu::Gpu, job: &Job, presets: &Path, init_ms: f64, hosts: &mut Hosts) -> Result<serde_json::Value> {
    let t_total = Instant::now();
    let mut timings: Vec<(String, f64)> = vec![("gpu_init_ms".into(), init_ms)];
    let (host, script_ms) = hosts.scene(&job.game)?;
    // A frame script draws a timeline: the render shows the game at the job's scene time (0 without one), as live
    // shows it after running that long. Before, a still showed the frame script at its last run (setup: time 0) while
    // shaders and sway took the job's time: the Bistro C slice's walkers, smoke and rain stood at 0 s in every frame.
    if host.has_frame() {
        host.seek(job.time.unwrap_or(0.0))?;
    }
    timings.push(("script_ms".into(), script_ms));
    let sc = {
        let mut w = host.world.borrow_mut();
        w.take_changes();
        let missing: Vec<String> = w.files().into_iter().filter(|f| !beiming_core_path::files::asset_path(&job.game.assets, f).is_file()).collect();
        if !missing.is_empty() {
            return Err(MissingFiles(missing).into());
        }
        let saved = w.settings.clone();
        if let Some(p) = &job.preset {
            w.settings.preset = p.clone();
        }
        w.settings.time = job.time.unwrap_or(w.settings.time);
        let t = w.settings.time;
        w.apply_sway(t);
        let sc = scene::build(&w, &job.game.assets, presets, job.overrides.as_ref());
        w.settings = saved;
        sc?
    };
    timings.push(("load_ms".into(), sc.stats["load_ms"]));
    finish(g, sc, job, init_ms, timings, t_total, None)
}

/// 北冥：运动模糊（`render-pack --shutter-angle`）。快门窗口等分成 `steps` 段（不给就是每个颜色样本一段，超过采样数时取采样数），
/// 每段取一个时刻：各段的时刻等距，整体错开一个由种子定的相位（同一个种子两遍取到同样的时刻）。快门的曝光曲线是平的，
/// 时刻在窗口里均匀分布，与 Cycles 默认的快门曲线相同（scene/camera.cpp 第 170 到 172 行；每条相机射线的时刻取
/// PRNG_LENS_TIME 的第一维，kernel/integrator/init_from_camera.h 第 35 到 47 行）。和 Cycles 不一样的是每一段整幅画面
/// 用同一个时刻，见 `Gpu::render_shutter`。`scene_at` 给出窗口里位置 u（[0, 1)）处的场景。
struct Shutter<'a> {
    steps: Option<u32>,
    scene_at: &'a mut dyn FnMut(f64) -> Result<scene::Scene>,
}

/// 北冥：一份场景的准备与这次渲染的全局参数（`finish` 用；运动模糊的每个时刻各做一遍）。软件求交算不对节点图的物体坐标时
/// 不渲（`pack::check_traversal`；场景包的场景才会有这一项）：每个时刻的场景各查一遍，快门里才被移开的实例也拦得住。
fn ready(g: &gpu::Gpu, sc: &mut scene::Scene, job: &Job, timings: &mut Vec<(String, f64)>) -> Result<(beiming_core_path::Prepared, gpu::Params)> {
    pack::check_traversal(sc, g.hwrt)?;
    pack::check_world_env_limits(job.world_env.as_deref(), g.device.limits().max_texture_dimension_2d)?;
    let mut prep = prepare_once(g.hwrt, sc, timings, job.kernel_seed)?;
    let mut params = prep.params;
    pack::apply_world_env(job.world_env.as_deref(), &mut prep, &mut params);
    if job.signals.is_some() {
        params.motion[1] = 1.0;
    }
    params.integrator.background_transparent = job.transparent as u32;
    // （内核里环境的光源采样与逃逸一侧的多重重要性采样都认 counts2[1]：0 时不采环境、逃逸的射线全权重计入）
    if !job.background_light {
        params.counts2[1] = 0;
    }
    if let Some(f) = &job.cycles_film {
        f.write(&mut params);
    }
    if job.light_paths {
        params.film = gpu::KernelFilm::with_light_paths(job.lightgroups.len() as u32);
    } else if !job.lightgroups.is_empty() {
        params.film = gpu::KernelFilm::new(job.lightgroups.len() as u32);
    }
    // 北冥：自适应采样那两格接在定好的 film 后面
    if let Some((threshold, min_samples)) = job.cycles_film.as_ref().and_then(|f| f.adaptive) {
        params.adaptive = gpu::KernelAdaptive::new(threshold, min_samples, job.spp.unwrap_or(sc.preset.native.spp), &mut params.film);
    }
    Ok((prep, params))
}

/// The rest of a render once its scene is built: the GPU trace, denoise, post, the files, the stats.
fn finish(g: &gpu::Gpu, mut sc: scene::Scene, job: &Job, init_ms: f64, mut timings: Vec<(String, f64)>, t_total: Instant, shutter: Option<Shutter>) -> Result<serde_json::Value> {
    sc.width = job.size.0.unwrap_or(sc.width);
    sc.height = job.size.1.unwrap_or(sc.height);
    if sc.width == 0 || sc.height == 0 {
        return Err(usage("--width", "画面的宽和高都要大于 0".into()));
    }
    if let Some(c) = &job.camera {
        override_camera(&mut sc.camera, c)?;
    }

    let preset = sc.preset.clone();
    let denoise = job.denoise.unwrap_or(preset.native.denoise);
    let (device, explicit_device) = job.denoise_device;
    let has_oidn = cfg!(any(feature = "oidn", feature = "oidn23"));
    if denoise && explicit_device && !has_oidn {
        return Err(anyhow!("--denoise-device 需要编进 OIDN（cargo 特性 oidn 或 oidn23）"));
    }
    let (mut prep, params) = ready(g, &mut sc, job, &mut timings)?;
    // 北冥：变形网格的 motion 要从辅助样本命中的三角形找回网格里的三角形：照准备好的这一份场景记下
    let deform_tris = job.motion.as_ref().filter(|m| !m.deform.is_empty()).map(|m| pack::DeformTris::new(&m.deform.values().map(|d| d.row).collect(), &sc, &prep));
    let spp = job.spp.unwrap_or(preset.native.spp);
    // 运动模糊：第 i 段（共 steps 段）的时刻在窗口里的位置是 (i + 相位) ÷ steps，渲第 ⌊i·spp ÷ steps⌋ 到 ⌊(i + 1)·spp ÷ steps⌋ 个样本
    let steps = shutter.as_ref().map(|sh| sh.steps.unwrap_or(spp).clamp(1, spp.max(1)));
    let mut next_step = shutter.zip(steps).map(|(sh, n)| {
        let phase = f64::from(beiming_core_path::sample::hash_hp(params.integrator.seed ^ 0x7368_7574)) / 4294967296.0;
        let mut i = 0u32;
        move || -> Result<Option<gpu::ShutterStep>> {
            if i == n {
                return Ok(None);
            }
            let mut sc = (sh.scene_at)((f64::from(i) + phase) / f64::from(n))?;
            let (prep, params) = ready(g, &mut sc, job, &mut vec![])?;
            let samples = (u64::from(i + 1) * u64::from(spp) / u64::from(n) - u64::from(i) * u64::from(spp) / u64::from(n)) as u32;
            i += 1;
            Ok(Some(gpu::ShutterStep { scene: sc, prep, params, samples }))
        }
    });
    let mut up = g.upload(&sc, &g.film_buffer(sc.width, sc.height, &params.film)?, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, beiming_core_path::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, &mut timings)?;
    // 北冥：离线出图：三角形已经在显卡上，处理器这边的副本（顶点、属性、平铺的三角形与软件求交的树）不再用，渲之前先放掉。开着快门时
    // 顶点、属性与树留给快门的各步比（只动了实例的那一步原位改，`Gpu::update_shutter_step`）
    let (flat_triangles, bvh_nodes) = (sc.tris.len(), prep.nodes.len());
    if next_step.is_some() {
        up.shutter = Some(gpu::ShutterCopy::take(&mut sc, &mut prep));
    }
    (sc.tris, sc.tri_flags, sc.attrs, prep.tri_verts, prep.nodes) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let frame = g.render_uploaded(&mut up, sc.width, sc.height, params, spp, job.passes.is_some(), &mut timings, next_step.as_mut().map(|f| f as &mut dyn FnMut() -> Result<Option<gpu::ShutterStep>>))?;
    drop(up);
    let passes = match &job.passes {
        Some(dir) => Some(write_passes(dir, &frame, &params, job.motion.as_ref(), deform_tris.as_ref(), &job.lightgroups)?),
        None => None,
    };
    if let Some(prefix) = &job.signals {
        // The raw (undenoised) means: diffuse = color less specular and emission.
        let diffuse: Vec<f32> = frame.color.iter().zip(&frame.specular).zip(&frame.emission).flat_map(|((c, s), e)| [0, 1, 2].map(|k| (c[k] - s[k] - e[k]).max(0.0))).collect();
        let flat = |v: &[[f32; 3]]| v.iter().flatten().copied().collect::<Vec<f32>>();
        write_signals(prefix, &diffuse, &flat(&frame.specular), &flat(&frame.emission))?;
    }

    let t = Instant::now();
    let (w, h) = (frame.width as usize, frame.height as usize);
    let mut color: Vec<Vec3> = frame.color.iter().map(|c| Vec3::from(*c)).collect();
    let (exposure, ev100) = post::exposure_scale(&color, &sc.camera.exposure, &preset.post);
    let mut denoiser = "none";
    let color = if denoise {
        let mut albedo: Vec<Vec3> = frame.albedo.iter().map(|c| Vec3::from(*c)).collect();
        // 北冥：OIDN 的法线是相机空间的均值（照 Cycles），只在编进了 OIDN 时算；小波降噪照旧用世界空间、逐像素归一的。
        // 预过滤取 Cycles 最终渲染的默认 ACCURATE（质量 HIGH 在 oidn() 里），设备缺省 CPU、可用 --denoise-device 换。Cycles 的渲染缓冲
        // 第一行是画面最下面一行，这里的帧第一行是最上面一行；卷积网络对上下翻转不逐位不变，所以照 Cycles 的行序喂进去、出来再翻回
        // （原地按行交换，不另拷整帧）
        let oidn = if has_oidn {
            let mut normal = camera_normals(&frame, &params);
            flip_rows(&mut color, w);
            flip_rows(&mut albedo, w);
            flip_rows(&mut normal, w);
            match denoise::oidn(w, h, &color, &albedo, &normal, device, denoise::Prefilter::Accurate) {
                Ok(mut output) => {
                    flip_rows(&mut output, w);
                    Some(output)
                }
                Err(e) if explicit_device => return Err(anyhow!("oidn: {e}")),
                Err(e) => {
                    eprintln!("oidn: {e}");
                    flip_rows(&mut color, w);
                    flip_rows(&mut albedo, w);
                    None
                }
            }
        } else {
            None
        };
        match oidn {
            Some(c) => {
                denoiser = "oidn";
                c
            }
            None => {
                denoiser = "atrous";
                let normal: Vec<Vec3> = frame.normal.iter().map(|c| Vec3::from(*c).normalize_or_zero()).collect();
                denoise::denoise(w, h, &color, &albedo, &normal, &frame.variance, 4)
            }
        }
    } else {
        color
    };
    timings.push(("denoise_ms".into(), t.elapsed().as_secs_f64() * 1000.0));

    let t = Instant::now();
    let img = post::Image { w, h, px: color };
    // Local exposure's middle grey follows the exposure compensation (UE: auto bias; manual: bias = -EV100).
    let compensation = match &sc.camera.exposure {
        beiming_core_path::desc::Exposure::Auto { compensation, .. } => 2f32.powf(*compensation),
        beiming_core_path::desc::Exposure::Manual { ev100 } => 2f32.powf(-ev100),
    };
    let rgba = post::finish(&img, exposure, compensation, &preset.post);
    timings.push(("post_ms".into(), t.elapsed().as_secs_f64() * 1000.0));
    if let Some(hdr) = &job.hdr {
        let raw: Vec<f32> = img.px.iter().flat_map(|c| [c.x, c.y, c.z]).collect();
        std::fs::write(hdr, bytemuck::cast_slice(&raw))?;
    }

    let t = Instant::now();
    if let Some(parent) = job.out.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let ext = job.out.extension().and_then(|e| e.to_str()).unwrap_or("png").to_ascii_lowercase();
    if ext == "jpg" || ext == "jpeg" {
        let rgb: Vec<u8> = rgba.chunks(4).flat_map(|p| [p[0], p[1], p[2]]).collect();
        let f = std::io::BufWriter::new(std::fs::File::create(&job.out)?);
        image::codecs::jpeg::JpegEncoder::new_with_quality(f, 88).encode(&rgb, w as u32, h as u32, image::ExtendedColorType::Rgb8)?;
    } else {
        image::save_buffer(&job.out, &rgba, w as u32, h as u32, image::ColorType::Rgba8)?;
    }
    timings.push(("encode_ms".into(), t.elapsed().as_secs_f64() * 1000.0));
    timings.push(("total_ms".into(), t_total.elapsed().as_secs_f64() * 1000.0 + init_ms));

    let trace_ms = timings.iter().find(|t| t.0 == "trace_ms").map(|t| t.1).unwrap_or(0.0);
    let stats = serde_json::json!({
        "scene": sc.name,
        "out": job.out,
        "width": w, "height": h, "spp": spp,
        "triangles": sc.stats.get("triangles").map_or(flat_triangles, |t| *t as usize), "instances": sc.instances.len(),
        "instanced_triangles": sc.stats.get("instanced_triangles").copied().unwrap_or(0.0) as u64, "flat_triangles": flat_triangles, "bvh_nodes": bvh_nodes, "emitters": prep.emitter_tris.len(), "lights": sc.lights.len(), "textures": sc.textures.len(),
        "adapter": g.adapter_info.name, "backend": format!("{:?}", g.adapter_info.backend), "hwrt": g.hwrt,
        "ev100": ev100, "denoise": denoiser, "preset": preset.name,
        // 北冥：按实际采了的样本数（开了自适应采样时比 spp 少；没开时 samples_mean 就是 spp）
        "samples_per_sec": (w * h) as f64 * frame.samples_mean / (trace_ms / 1000.0).max(1e-9),
        "timings_ms": timings.iter().map(|(k, v)| {
            let scale = if k == "gpu_trace_ms" { 1000.0 } else { 10.0 };
            (k.clone(), serde_json::json!((v * scale).round() / scale))
        }).collect::<serde_json::Map<_, _>>(),
    });
    let mut stats = stats;
    if denoiser == "oidn" {
        stats["denoise_device"] = format!("{device:?}").to_ascii_lowercase().into();
    }
    if let Some(p) = passes {
        stats["passes"] = p;
    }
    if let Some(n) = steps {
        stats["shutter"] = serde_json::json!({ "steps": n });
    }
    // 北冥：自适应采样：生效的噪声阈值（界面口径）、最少样本数与每个像素实际采了的样本数的均值
    if params.adaptive.film_adaptive_first != 0 {
        stats["adaptive"] = serde_json::json!({ "threshold": params.adaptive.threshold / 5.0, "minSamples": params.adaptive.min_samples, "samplesMean": frame.samples_mean });
    }
    if let Some(p) = &job.stats {
        std::fs::write(p, serde_json::to_vec_pretty(&stats)?)?;
    }
    Ok(stats)
}

fn flip_rows(pixels: &mut [Vec3], width: usize) {
    let mut rows = pixels.chunks_exact_mut(width);
    while let (Some(top), Some(bottom)) = (rows.next(), rows.next_back()) {
        top.swap_with_slice(bottom);
    }
}

/// 北冥：`denoise` 的宽高乘出界（或是 0）时报错，不溢出。颜色文件确实在（溢出原先出在读到文件之后比字节数的那一步）。
#[test]
fn denoise_refuses_sizes_that_overflow_or_are_empty() {
    let color = std::env::temp_dir().join(format!("beiming-denoise-size-{}.raw", std::process::id()));
    std::fs::write(&color, [0u8; 12]).unwrap();
    for (w, h) in [(usize::MAX.to_string(), "2".to_string()), ("0".into(), "4".into())] {
        let flag = |k: &str| match k {
            "--width" => Some(w.clone()),
            "--height" => Some(h.clone()),
            "--color" | "--albedo" | "--normal" => Some(color.display().to_string()),
            _ => None,
        };
        let e = denoise_files(&flag).unwrap_err().to_string();
        assert!(e.contains("--width"), "{w}×{h}：{e}");
    }
    std::fs::remove_file(&color).unwrap();
}

#[test]
fn flip_rows_preserves_pixels() {
    for height in [1, 2, 3, 4] {
        let mut pixels: Vec<_> = (0..3 * height).map(|i| Vec3::splat(i as f32)).collect();
        let original = pixels.clone();
        flip_rows(&mut pixels, 3);
        assert!(pixels.chunks_exact(3).eq(original.chunks_exact(3).rev()));
        flip_rows(&mut pixels, 3);
        assert_eq!(pixels, original);
    }
}

#[test]
fn bounce_flags_require_a_value() {
    for name in ["--max-bounces", "--max-glossy-bounces"] {
        let err = parse_bounce_flags(&[name.into()]).unwrap_err();
        assert_eq!((err.code, err.at.as_str()), (pack::BAD_ARGUMENT, name));
        assert!(parse_bounce_flags(&[name.into(), "3".into(), name.into()]).is_err());
    }
}

#[test]
fn merge_bounce_overrides_interop_and_validation() {
    assert_eq!(merge_bounce_overrides(None, None, None).unwrap(), None);
    let base = serde_json::json!({ "native": { "energyCompensation": 1, "maxBounces": 4, "maxDiffuseBounces": 3 } });
    assert_eq!(merge_bounce_overrides(Some(base.clone()), None, None).unwrap(), Some(base.clone()));

    // 显式弹射开关覆盖 --override 中同名字段并保留其他字段
    let merged = merge_bounce_overrides(Some(base), Some(11), Some(9)).unwrap().unwrap();
    assert_eq!(merged["native"]["energyCompensation"], 1);
    assert_eq!(merged["native"]["maxDiffuseBounces"], 3);
    assert_eq!(merged["native"]["maxBounces"], 11);
    assert_eq!(merged["native"]["maxGlossyBounces"], 9);

    // 仅传单个弹射开关时自动创建 native 对象
    let single = merge_bounce_overrides(None, None, Some(9)).unwrap().unwrap();
    assert_eq!(single, serde_json::json!({ "native": { "maxGlossyBounces": 9 } }));

    // --override 非对象或 --override.native 非对象时报错
    assert!(merge_bounce_overrides(Some(serde_json::json!(42)), Some(8), None).is_err());
    assert!(merge_bounce_overrides(Some(serde_json::json!({ "native": [] })), None, Some(9)).is_err());

    // serve JSON 弹射字段统一校验：接受缺失/null/非负 u32，拒绝负数、小数、字符串、布尔、u64 溢出
    assert_eq!(parse_opt_u32_field(&serde_json::json!({}), "maxBounces").unwrap(), None);
    assert_eq!(parse_opt_u32_field(&serde_json::json!({ "maxBounces": null }), "maxBounces").unwrap(), None);
    assert_eq!(parse_opt_u32_field(&serde_json::json!({ "maxGlossyBounces": 0 }), "maxGlossyBounces").unwrap(), Some(0));
    assert_eq!(parse_opt_u32_field(&serde_json::json!({ "maxGlossyBounces": 9 }), "maxGlossyBounces").unwrap(), Some(9));
    for bad in [
        serde_json::json!({ "maxBounces": -1 }),
        serde_json::json!({ "maxBounces": 1.5 }),
        serde_json::json!({ "maxBounces": 1.0 }),
        serde_json::json!({ "maxBounces": "8" }),
        serde_json::json!({ "maxBounces": true }),
        serde_json::json!({ "maxBounces": u64::MAX }),
    ] {
        assert!(parse_opt_u32_field(&bad, "maxBounces").is_err(), "{bad}");
    }

    // maxGlossyBounces=0 与 1 在预设解析后分别写入 0 与 1（内核 integrator.wgsl 以 glossy_bounce >= max_glossy_bounce 判停，二者均在首次光泽反射后触顶）
    for v in [0u32, 1u32, 9u32] {
        let ov = merge_bounce_overrides(None, None, Some(v)).unwrap().unwrap();
        assert_eq!(ov["native"]["maxGlossyBounces"], v);
    }
}
