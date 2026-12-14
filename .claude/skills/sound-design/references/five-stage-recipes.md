# 五段音效工程速查与代码模板（Five-Stage Recipes）

本文档配套 `sound-design` 技能，提供五段管线与 `engine/stage/telemetry.js`、`engine/render/build.mjs` 及 `engine.audio.{spotting,composer,music_gen,sfx_vocab,sfx_library,resolve_sfx,procedural,editorial,foley,director,mixing,stream,library,sfx_judge,filmspec,qa,cues}` 真实源码 100% `inspect.signature` 核验对齐的常量名、函数签名、推荐参数区间、CLI 命令与听感取证速查表。

---

## 0. 自动舞台遥测与情绪导引 + Cover 配乐生成（`telemetry.js` · `spotting` · `music_gen`）

### 0.1 页面舞台空间遥测（`engine/stage/telemetry.js`）与 Python 打点提取（`engine.audio.spotting`）

- **JS 精确签名（`engine/stage/telemetry.js`）**：
  - `projectThreeActor(object3d, camera, opts = {}) -> { x, y, scale, depth, visible }`
    - `opts`: `{ worldHeight?, radius?, box?, offset?, useBoxCenter?, updateMatrices? }`
  - `trackCanvasActor(rect, viewport = { width: 1920, height: 1080 }) -> { x, y, scale, visible, impact }`
    - `rect`: 支持左上角 `{ x, y, w, h, visible?, impact? }` 或中心点 `{ cx, cy, w, h, visible?, impact? }`
  - `createAudioTelemetry(actors = {}, opts = {}) -> { sample(t = 0, f = 0), install(win = defaultWin) }`
- **Python 精确签名（`engine.audio.cues` & `engine.audio.spotting`）**：
  - `cues.load_kinematics(source, dur: float = None, sr: int = 48000) -> cues.Kinematics`
  - `spotting.spot_from_kinematics(kin, *, prominence: float = 0.16, min_gap_s: float = 0.12, min_visible_frames: int = 2) -> dict`
  - `spotting.spot_from_video(video_path: str, *, sample_w: int = 240, max_fps: float = 30.0) -> cues.Kinematics`

```js
// 页面（index.html / stage.js）：film.json 设 "audio": { "mode": "script", "script": "sound.py", "telemetry": true }
// film build 的 probe 步骤自动传 --telemetry 写出 kinematics.json 并向 sound.py 注入 BEIMING_KINEMATICS
import { createAudioTelemetry, projectThreeActor, trackCanvasActor } from '../../engine/stage/telemetry.js';

createAudioTelemetry({
  kun: { kind: 'three', object: () => kunMesh, camera: () => activeCam, worldHeight: 4.2 },
  ferry: { kind: 'canvas', getRect: (t, f) => ({ cx: ferryX(t), cy: ferryY(t), w: 220, h: ferryH(t) }) },
}).install(window);
```

```python
import os
from engine.audio import cues, spotting

# 1) 页面遥测导出或成品 MP4 流式提取
kin = cues.load_kinematics(os.environ['BEIMING_KINEMATICS'])        # 或 spotting.spot_from_video('master.mp4', sample_w=240, max_fps=30.0)
spot = spotting.spot_from_kinematics(kin, prominence=0.16, min_gap_s=0.12, min_visible_frames=2)
# spot -> {'fps', 'dur', 'cuts', 'shots', 'holds', 'motion_peaks', 'actors': {actor_id: {'spans', 'pan_points', 'screen_ratio', 'impulses', 'segments', ...}}}
```

### 0.2 通用算法电影作曲内核与零跑调 Suno `v6` / ACE-Step 1.5 Cover 配乐管线（`beiming audio music` · `engine.audio.composer` · `engine.audio.music_gen`）

- **内置常量表（`composer` & `music_gen`）**：
  - `composer.COMPOSER_STYLES = ('cinematic_orchestral', 'chinese_chamber', 'anime_nostalgic', 'hitech_minimal', 'ink_poetic', 'playful_folk')`（`music_gen.COMPOSER_STYLES` 同名导出）
  - `composer.CHORD_QUALITIES`（含 `maj, maj7, maj9, min, min7, min9, dom7, 7sus4, 9sus4, sus4, sus2, add9, min_add9, 69, pent_gong, pent_yu, pent_zhi_sus`）
  - `DEFAULT_SUNO_MCP_URL = 'http://127.0.0.1:3425/mcp/suno'`（支持 `--endpoint` 或环境变量 `BEIMING_SUNO_MCP_URL` 覆盖；请求固定带 `User-Agent: beiming-music-gen/1.0` 并兼容 JSON 与 SSE 响应）
  - `AIGC_SUNO` / `AIGC_ACESTEP` / `AIGC_GUIDE`（D11 AIGC 元数据字典）
- **100% `inspect.signature` 核验签名**：
  - `composer.infer_composer_style(prompt: str = '', world: str | None = None, scale: str | None = None) -> str`
  - `composer.plan_harmonic_arc(sections: list[dict], *, key: str = 'D', scale: str = 'major', style: str = 'cinematic_orchestral', bpm: float = 96.0, dur: float | None = None) -> list[dict]`
  - `composer.solve_voice_leading(chords: list[dict], *, bass_range: tuple[int, int] = (28, 48), upper_range: tuple[int, int] = (48, 76)) -> list[dict]`
  - `composer.compose_film_score(spec_or_sections, *, dur: float | None = None, fps: int = 24, key: str = 'D', scale: str = 'major', bpm: float = 96.0, style: str | None = None, prompt: str = '', world: str | None = None, events: list | None = None, seed: int = 42) -> dict`
  - `composer.render_score_wav(score: dict, *, sr: int = 48000, pad_tail_s: float = 0.0, peak_dbfs: float = -3.0, seed: int | None = None) -> np.ndarray`
  - `composer.export_midi(score: dict, out_path: str, *, ticks_per_beat: int = 480) -> str`
  - `music_gen.plan_sections_from_film(film_or_dir) -> dict`
  - `music_gen.build_guide_score(spec_or_sections, *, dur: float = None, fps: int = 24, key: str = 'D', scale: str = 'major', bpm: float = 96.0, style: str = None, prompt: str = '', world: str = None, events: list = None, midi_out: str = None, pad_tail_s: float = 0.0, sr: int = 48000, seed: int = 42) -> tuple[np.ndarray, dict]`
  - `music_gen.align_cover_pitch_locked(cover_st: np.ndarray, guide_st: np.ndarray, *, sr: int = 48000, max_shift_ms: float = 140.0, allow_uniform_stretch: bool = True, max_stretch_pct: float = 2.5) -> tuple[np.ndarray, dict]`
  - `music_gen.generate_cover(guide_wav_or_arr, *, prompt: str, lyrics: str = '[inst]', dur: float = None, endpoint: str = None, ssh_host: str = None, remote_port: int = 8001, cover_strength: float = 0.45, steps: int = 8, guidance_scale: float = 4.5, seed: int = 42, provider: str = 'acestep', model: str = 'v6', negative_style: str = None, prefer_wav_download: bool = False, align_guide: bool = True, pad_tail_s: float = 0.0, cache_dir: str = None, out_wav: str = None, offline: bool = False, timeout_s: float = 300.0, sr: int = 48000) -> dict`
  - `music_gen.probe_endpoint(*, endpoint: str = None, ssh_host: str = None, remote_port: int = 8001, provider: str = 'acestep', timeout_s: float = 10.0) -> dict`

```sh
# 1a. 探测本地 Suno MCP（调用 initialize + account-usage，返回 allowed_models / credits_remaining / plan）
beiming audio music probe --provider suno --json

# 1b. 探测 ACE-Step 1.5 远端服务（按 --endpoint -> BEIMING_ACESTEP_URL -> --ssh 临时端口转发解析，退出零残留清理）
beiming audio music probe --provider acestep --ssh <ssh-alias> --json

# 2. 输出确定性 100% 440Hz 立体声算法作曲导引轨 + 标准 SMF Type-1 多轨 MIDI（DP 四声部平滑连接、单主题动机变形、-28dBFS 泛音呼吸 + 弱起引子）
beiming audio music guide films/<名字> --style chinese_chamber --key D --scale pentatonic --bpm 96 \
  --out films/<名字>/out/guide.wav --midi-out films/<名字>/out/guide.mid

# 3a. 一键由导引轨生成 Suno v6 Cover 纯器乐配乐（--pad-tail 4.0 延续终章主和弦余韵防提前淡出，返回后自动经 align_cover_pitch_locked 做 0.0 cents 零跑调对齐并精裁回 N(dur) @ 48 kHz PCM_24）
beiming audio music build films/<名字> --provider suno --model v6 --style chinese_chamber --pad-tail 4.0 \
  --prompt "Chinese traditional chamber ensemble, virtuoso solo guzheng and bamboo flute dizi, studio acoustic recording" \
  --negative-style "vocals, singing, choir, synthesizer, edm, distortion" \
  --cover-strength 0.68 --seed 2026 --out films/<名字>/music_cover.wav --json

# 3b. 一键由导引轨生成 ACE-Step 1.5 Cover 配乐（自动 0.0 cents 锁相拍点对齐、48 kHz PCM_24 精确对齐片长、SHA-256 缓存、输出 D11 aigc 描述符）
beiming audio music build films/<名字> --provider acestep --style cinematic_orchestral --pad-tail 4.0 --ssh <ssh-alias> \
  --prompt "Cinematic Chinese orchestral score, warm cello intro, soaring dizi finale, 96 BPM" \
  --cover-strength 0.45 --seed 2026 --out films/<名字>/music_cover.wav --json
```

---

## 1. 阶段 ① & ②：BYO FTS5 实录优先、`resolve_sfx` 锁盘、世界观锁池、UCS 检索与取证初筛

### 1.0 BYO 多根目录 FTS5、`resolve_sfx` 统一路由、`audio.lock.json` 与 `mix@3` 并行管线

- **内置常量与许可白名单（`sfx_library` & `resolve_sfx`）**：
  - `ALLOWED_LICENSES = frozenset({'cc0', 'byo-commercial', 'owner-confirmed', 'procedural-generated', 'mit', 'apache-2.0'})`
  - `AUDIO_LOCK_SCHEMA = 'beiming.audio-lock/1'` ｜ `POLICY_REAL_FIRST = 'real_first'` ｜ `POLICY_GPU_BNE_FIRST = 'gpu_bne_first'`
  - 环境变量：`BEIMING_SFX_CONFIG`（默认 `~/.config/beiming/sfx.json`）、`BEIMING_SFX_ROOT`、`BEIMING_SFX_CACHE`（默认 `~/.cache/beiming/sfx`）、`BEIMING_SFX_POLICY`、`BEIMING_SFX_OFFLINE=1`、`BEIMING_AUDIO_LOCK`（由 `engine/render/build.mjs` `mix@3` 自动注入）、`BEIMING_PIPELINE_SERIAL=1`（排障切回串行；默认按 `(mix → cuecheck) || video/pathtrace` 并行）。
- **100% `inspect.signature` 核验签名（`engine.audio.sfx_library` & `engine.audio.resolve_sfx`）**：
  - `sfx_library.load_config(config_path=None, *, env_override: bool = True) -> dict`
  - `sfx_library.write_config(roots: list[dict], config_path=None, *, cache_dir: str | None = None) -> Path`
  - `sfx_library.scan_roots(roots: list[dict] | None = None, *, db_path=None, cache_dir=None, config_path=None, incremental: bool = True, use_ffprobe: bool = False, prune_missing: bool = True) -> dict`
  - `sfx_library.available(cache_dir=None, config_path=None) -> bool`
  - `sfx_library.search(query=None, *, brand=None, sub=None, cat=None, subcat=None, role=None, norm_cat=None, source_root=None, license=None, dur_min=None, dur_max=None, include_defective=False, group_variants=False, limit=20, index=None, index_path=None, cache_dir=None, config_path=None, use_fts=True) -> list`
  - `sfx_library.resolve(id_or_path: str, *, fetch: bool = False, index=None, index_path=None, cache_dir=None, config_path=None, remote: str | None = None, downloader=None) -> str | None`
  - `resolve_sfx(query: str, *, cue_id: str | None = None, category: str | None = None, policy: str | None = None, lock_path: str | os.PathLike | None = None, lock: AudioLock | dict[str, Any] | None = None, cache_dir: str | os.PathLike | None = None, sfx_config: str | os.PathLike | dict[str, Any] | None = None, bne_bank_dir: str | os.PathLike | None = None, bne_license: str | None = None, freesound_fetcher: Any = None, judge_fn: Any = None, offline: bool | None = None, seed: int = 0, duration_s: float = 0.6, sr: int = 48000, _persist_lock: bool = True) -> ResolvedSfx`（`freesound_fetcher` 默认为 `None`；不传则跳过 Tier 2 Freesound，BYO 未命中时直接锁定 `tier3_procedural` 兜底，且后续准备会复用已锁条目）
  - `prepare_audio_lock(cues: list[dict[str, Any]] | dict[str, Any], lock_path: str | os.PathLike, **kwargs: Any) -> dict[str, ResolvedSfx]`
  - `resolve_from_lock_only(lock_path: str | os.PathLike, cue_id: str, cache_dir: str | os.PathLike | None = None) -> ResolvedSfx`
  - `AudioLock.load_lock(path: str | os.PathLike) -> AudioLock` ｜ `AudioLock.save_lock(path: str | os.PathLike, data: AudioLock | dict[str, Any]) -> Path` ｜ `AudioLock.verify_entry(entry: dict[str, Any], base_dir: str | os.PathLike) -> Path`

```sh
# BYO 多根目录配置、增量 FTS5 扫盘与检索（零私有静态索引入仓；含 `|` 的 `--root` 须整体加引号防被 Bash/PowerShell 拆作管道）
beiming audio sfx init-config --root "local=/path/to/your-sfx|byo-commercial"
beiming audio sfx scan --json
beiming audio sfx status --json
beiming audio sfx search "金属 机关" --norm-cat mechanical --dur-max 3 --json
```

```python
import os
from pathlib import Path
from engine.audio import prepare_audio_lock, resolve_from_lock_only, sfx_judge
from tools import fetch_sfx

# 注意：resolve_sfx / prepare_audio_lock 的 freesound_fetcher 默认为 None；
# 若不显式传入（或设 offline=True / BEIMING_SFX_OFFLINE=1），Tier 2 Freesound 会被直接跳过，
# BYO 未命中时会直接锁定 tier3_procedural 兜底（需清除锁条目后重跑才能改锁实录）。
def fetch_cc0(query: str, cache_dir: str, **_kw) -> dict | None:
    """Tier 2 Freesound CC0 适配器：返回 {"path", "source_id", "license": "cc0"} 供 resolve_sfx 校验入锁。"""
    token = os.environ.get("FREESOUND_TOKEN")
    for hit in fetch_sfx.search_pool(query, token=token, top_n=5, probe_audio=True):
        if hit.get("license") != fetch_sfx.CC0:
            continue
        prev = hit.get("previews") or {}
        ogg_url = (prev.get("preview-hq-ogg") or "").strip()
        mp3_url = (prev.get("preview-hq-mp3") or "").strip()
        url, ext = (ogg_url, ".ogg") if ogg_url else (mp3_url, ".mp3")
        if not url:
            continue
        audio_path = Path(cache_dir) / f"fs_{hit['id']}{ext}"
        tmp_path = audio_path.with_name(f"{audio_path.name}.part")
        try:
            fetch_sfx.curl(url, out=tmp_path)
            tmp_path.replace(audio_path)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            continue
        return {"path": str(audio_path), "source_id": f"fs:{hit['id']}", "license": "cc0"}
    return None

lock_file = Path("films/<名字>/audio.lock.json")
# 1) 准备期：按 real_first（BYO FTS5 -> Freesound CC0 -> procedural；或 policy="gpu_bne_first"）批量锁盘
prepare_audio_lock(
    {"latch_hit": {"query": "metal latch click", "category": "mechanical", "duration_s": 0.35, "seed": 7}},
    lock_path=lock_file, policy="real_first",
    freesound_fetcher=fetch_cc0, judge_fn=sfx_judge.judge_file,
)
# 2) 渲染期：film build 自动注入 BEIMING_AUDIO_LOCK，零网络/零扫盘/SHA-256 Fail-Closed 严读锁
hit = resolve_from_lock_only(os.environ.get("BEIMING_AUDIO_LOCK", str(lock_file)), "latch_hit")
```

### 1.1 命令行检索与三干线声族池规划（`tools/fetch_sfx.py` / `engine.audio.sfx_vocab`）

```sh
# 1. 根据影片 film.json 与世界观调性（realistic / semi_realistic / hitech / scifi / cartoon / poetic），
#    一键输出 AMB / FX / Foley 三干线候选音效池检索方案（可加 --json）
node tools/env/py.mjs tools/fetch_sfx.py --plan films/<名字>/film.json --world hitech

# 2. 按世界观加权反查 UCS v8.2.1（82 大类 / 753 CatID）与 24 类音效师复合搜索词配方
node tools/env/py.mjs tools/fetch_sfx.py --vocab "精密齿轮" --world hitech
node tools/env/py.mjs tools/fetch_sfx.py --cat MECHGear
node tools/env/py.mjs tools/fetch_sfx.py --list-categories

# 3. 检索 Freesound CC0 素材并联动 sfx_judge 做物理形态初筛
node tools/env/py.mjs tools/fetch_sfx.py --search "pocket watch escapement" --world hitech --probe-audio

# 4. 对本地音效缓存目录跑 Stage 1 零训练物理取证门禁
node tools/env/py.mjs -m engine.audio.sfx_judge <本地音效目录>
```

### 1.2 Python 检索规划、物理判定与洁净切片接口

- **核心签名**：
  - `sfx_vocab.WORLD_PALETTES`（6 种世界观声族偏好、禁入大类、`foley_enabled` 与 `stems_lufs`）
  - `sfx_vocab.SCENE_AMBIENCE_LAYERS`（9 类复合场景三层环境原型：`coastal_town`, `urban_street`, `suburban_railway`, `mountain_valley_forest`, `rainy_eaves_alley`, `summer_countryside_dusk`, `quiet_interior_room`, `ancient_courtyard_temple`, `scifi_cabin_lab`）
  - `sfx_vocab.decompose_scene_ambience(scene_desc, world='realistic') -> dict`（返回 `{'scene', 'world', 'worldLabel', 'sceneType', 'sceneTitle', 'matched', 'layers', 'queries'}`，拆解 `base_hum` + `primary_texture` + `spot_life` 三层检索词）
  - `sfx_vocab.classify_stem(cue_desc, world='realistic') -> dict`（返回 `{'stem', 'rawStem', 'world', 'action', 'enabled', 'reason', 'suggestion', 'matchedSignals'}`）
  - `sfx_vocab.search_by_world(query, world='realistic', top_n=8) -> dict`（返回 `{'query', 'world', 'worldLabel', 'power', 'archetype', 'preferredCats', 'forbiddenCats', 'excludedCats', 'ucs', 'recipes', 'identityQueries', 'detailQueries', 'avoid', 'queries'}`）
  - `sfx_vocab.plan_film_sound_pool(spec_or_events, *, world='realistic') -> dict`（返回 `{'filmId', 'title', 'route', 'world', 'worldLabel', 'fps', 'durationSec', 'stemsLufs', 'foleyEnabled', 'amb_pool', 'fx_pool', 'foley_pool', 'suppressed_foley', 'skipped_events', 'summary'}`，其中 `amb_pool[i]['layers']` 含三层复合环境拆解）
  - `sfx_vocab.expand_for_freesound(query, max_queries=6, *, world=None) -> dict`
  - `sfx_vocab.format_vocab_report(query, top_n=8, *, world=None) -> str` / `sfx_vocab.format_sound_pool_plan(plan) -> str`
  - `sfx_judge.extract_metrics(x: np.ndarray, sr: int = 48000) -> dict`（含 `hf_envelope_buzz`［`> 6 kHz` 颗粒周期调制电嗡声］、`hf_whistle_db`［`4–16 kHz` 窄带金属哨音尖刺 dB］、`pitch_prominence`、`bandwidth_95_hz`、`crest_factor_db`、`log_attack_time`、`rt20_s` 等；宽带原型 `friction_cloth / whoosh / water / ambience / foley_snap / impact / wood` 设 `hf_buzz_max = 0.50..0.58`、`hf_whistle_max_db = 17.0..19.5`，`metal_blade / sustained_tonal / tonal_ui / low_drone / mechanical` 豁免）
  - `sfx_judge.judge_file(path: str, archetype: str = None, *, spec: dict = None) -> dict` / `sfx_judge.judge_wave(x: np.ndarray, sr: int = 48000, archetype: str = 'generic', *, spec: dict = None) -> dict`
  - `sfx_judge.judge_ontology(x: np.ndarray, sr: int = 48000, *, power: str = 'passive', name: str = '', tags=()) -> dict`
  - `library.load_slice(src, t0=0.0, t1=None, *, target_peak=0.95, max_gain_db=20.0, max_out_floor_dbfs=-56.0, floor_win=0.020, on_fail='raise') -> (mono_wave, info_dict)`
  - `library.sync_anchor(x, sr=SR) -> float` / `library.de_room_gate(x, ratio=2.5)` / `library.get_anchored(name, mono=False)`

```python
from engine.audio import sfx_vocab, sfx_judge, library

# 1) 真画面逐镜盘点后：拆解三层复合环境 + 按世界观调性判定干线并规划全片候选池
amb_dec = sfx_vocab.decompose_scene_ambience("coastal town beach sunset with seagulls", world="realistic")
# amb_dec['layers'] -> {'base_hum': ..., 'primary_texture': ..., 'spot_life': ...}
cls  = sfx_vocab.classify_stem("主角碎石地急促脚步", world="realistic")   # cls['stem'] == 'foley', cls['enabled'] == True
hits = sfx_vocab.search_by_world("齿轮咬合", world="hitech", top_n=8)     # hits['identityQueries'], hits['detailQueries']
pool = sfx_vocab.plan_film_sound_pool("films/beiming-10s/film.json", world="poetic")
exp  = sfx_vocab.expand_for_freesound("圆珠笔按压", max_queries=6, world="hitech")

# 2) Stage 1 物理形态判定（含 hf_envelope_buzz / hf_whistle_db 高频伪影检测）+ 无源机构零电机/零死循环本体取证
metrics  = sfx_judge.extract_metrics(wave, sr=48000)
# metrics['hf_envelope_buzz'], metrics['hf_whistle_db'], metrics['pitch_prominence'], metrics['bandwidth_95_hz']
res_wave = sfx_judge.judge_wave(wave, sr=48000, archetype="whoosh")
res_file = sfx_judge.judge_file(wav_path, archetype="mechanical")
res_onto = sfx_judge.judge_ontology(wave, sr=48000, power="passive", name="pen_click", tags=("click", "plastic"))
assert res_wave["ok"] and res_file["ok"] and res_onto["ok"], (res_wave["reasons"], res_file["reasons"], res_onto["reasons"])

# 3) 洁净增益切片加载（硬拦 raw_pk 过低导致归一化放大话筒白噪 > 20 dB 的陷阱）
clip, info = library.load_slice(
    wav_path, t0=0.12, t1=0.38,
    target_peak=0.95,
    max_gain_db=20.0,           # 前景拟音硬上限 20 dB（高通 UI 微纹理最高不超 24 dB）
    max_out_floor_dbfs=-56.0,   # 严苛微距特写建议设 -60.0
    on_fail="raise",
)
anchor_s = library.sync_anchor(clip)   # 高频加权能量斜率重心（P-Center 秒）
```

---

## 2. 阶段 ③：实录四层复合与物理因果/风格化合成

### 2.1 实录分层超真实拟音（`engine.audio.foley`）

| 场景 | 真实函数/类签名 | 经过验证的关键参数区间 |
|---|---|---|
| 微距按钮 / 卡扣三层实录复合 | `foley.composite_mechanism(*, identity, mechanism=None, latch_body=None, pre=None, spring_tail=None, scale=1.0, identity_pitch_st=0.0, mech_pitch_st=None, preserve_msi=0.82, tube_mm=136.0, tube_mix=0.22, bounce_ms=0.0, body_drive=1.8, seed=1)` | `identity_pitch_st` 保持 `-1.0 ~ +1.0` 守住原物辨识度；`latch_body` 自动延后 `1.8 ms` 保瞬态；`body_drive=1.6~2.1` 软膝托体 |
| 无源精密齿轮加速拨齿与双阶落锁 | `foley.precision_gear_turn(dur=0.12, *, teeth=5, tooth_sample=None, lock_sample=None, accel=1.35, crisp_hp=2400.0, hover_ms=None, lock_jump_db=None, seed=1)` | `teeth=3~6`，`hover_ms=30~42` 制造落锁前悬停张力，`lock_jump_db=4.5~6.5` 突出 `KA-TA` 咬合，返回 `(wave, d_rot)` |
| 通用四段子事件复合 | `foley.layer_event(layers, *, velocity=1.0, mass=1.0, wetness=0.0, seed=1)` | `layers={'pre': ..., 'transient': ..., 'body': ..., 'tail': ...}`，返回 `(stereo_wave, hit_anchor_s)` |
| 巨物降调保表面脆度（MSI） | `foley.shift_material(x, semitones, preserve_msi=0.6)` | 降调 `< -2.5 st` 时自动提取原声 `> 2.8 kHz` 接触瞬态叠回冲击点，防闷糊 |
| P-Center 锚定放置 | `foley.place_anchored(buf, x, t_hit, anchor=None, *, gain=1.0, pan=0.0, **space_kw)` | 自动扣减 `anchor` 前导，传 `dist / ir / wet` 时走 `dsp.space_place` 空间同化 |
| 防疲劳演化池与洗牌颗粒床 | `foley.ActionVariationDeck(takes, *, accent_takes=None, policy='anti_fatigue', seed=1, pitch_st=1.1, eq_db=1.4, accent_thresh=0.45, accent_gain=0.42)` / `foley.RoundRobinDeck(...)` / `foley.granular_bed(...)` | 连续纹理严禁 `np.tile`，用 `granular_bed` 或 `RoundRobinDeck`；连击用 `ActionVariationDeck.trigger(force)` |
| 螺纹 / 弹簧 / 摩擦 / 刀剑断水 | `foley.helical_thread` / `foley.spring_coil` / `foley.stick_slip_friction` / `foley.ratchet_detent` / `foley.blade_whoosh` / `foley.blade_ring` / `foley.cloth_rustle` / `foley.water_cleave` | 调性金属器物传 `key='D'` 自动吸附配乐音级 |

### 2.2 物理建模与风格化合成（`engine.audio.procedural` & `engine.audio.director`）

- **内置常量表（`procedural`）**：
  - `MATERIAL_MODES`：`{'wood_hollow', 'bamboo', 'bronze_bell', 'ceramic', 'glass_crystal', 'metal_plate', 'stone_slate'}`
  - `PHISEM_MATERIALS`：`{'gravel', 'coins', 'glass_shards', 'dry_leaves', 'embers', 'beads'}`
  - `WHOOSH_PROFILES`：`{'whip', 'heavy_club', 'wing_gust', 'scifi_pass'}`
  - `CARTOON_KINDS`：`('boing', 'pop', 'zip', 'blink', 'slide_up', 'slide_down', 'bonk')`
  - `THUNDER_GEOMETRIES`：`('overhead', 'diagonal', 'distant_roll')`
  - `DISC_MATERIALS`：`('coin_brass', 'coin_silver', 'jade_token', 'stone_go')`
  - `BLAST_KINDS`：`('firework', 'cannon', 'cork_pop', 'whip_crack')`
  - `SHEAR_MATERIALS`：`('xuan_paper', 'cardstock', 'craft_paper', 'silk_fabric', 'thin_foil')`
  - `SHEAR_STROKES`：`('full', 'medium', 'tip_snip')`
- **100% `inspect.signature` 核验签名（`procedural`）**：
  - `procedural.modal_impact(material: str = 'wood_hollow', *, dur: float = 0.35, hardness: float = 0.65, size_scale: float = 1.0, damp_scale: float = 1.0, exciter_sample=None, key: str = None, radiation: str = 'disp', seed: int = 1) -> tuple`
  - `procedural.phisem_particles(dur: float = 0.6, *, count: int = 24, density=1.0, material: str = 'gravel', damp: float = 0.012, seed: int = 1) -> tuple`
  - `procedural.aerodynamic_whoosh(dur: float = 0.32, *, profile: str = 'whip', speed_curve=None, diameter_m: float = 0.022, weight: float = 0.5, seed: int = 1) -> tuple`
  - `procedural.minnaert_bubbles(dur: float = 0.8, *, rate: float = 12.0, radius_mm=(1.5, 6.0), chirp: float = 0.14, depth_lp_hz: float = 6000.0, seed: int = 1) -> tuple`
  - `procedural.stylized_cartoon(kind: str = 'boing', *, dur: float = 0.25, intensity: float = 1.0, pitch_hz: float = 320.0, seed: int = 1) -> tuple`
  - `procedural.thunder_strike(dur: float = 3.5, *, distance_m: float = 450.0, geometry: str = 'diagonal', branches: int = 5, strokes: int = 2, seed: int = 1) -> tuple[np.ndarray, float]`
  - `procedural.pouring_vessel(dur: float = 1.8, *, fill_start: float = 0.12, fill_end: float = 0.88, height_cm: float = 18.0, radius_cm: float = 3.6, flow_rate: float = 0.65, seed: int = 1) -> tuple[np.ndarray, float]`
  - `procedural.bouncing_disc(dur: float = 1.2, *, material: str = 'coin_brass', bounces: int = 9, spin_tail: bool = True, size_scale: float = 1.0, seed: int = 1) -> tuple[np.ndarray, float]`
  - `procedural.shock_blast(dur: float = 1.4, *, kind: str = 'firework', distance_m: float = 25.0, mach_crack: bool = True, seed: int = 1) -> tuple[np.ndarray, float]`
  - `procedural.shearing_cut(dur: float = 0.09, *, material: str = 'xuan_paper', stroke: str = 'full', blade_len_cm: float = 9.5, closing_speed: float = 1.0, pressure: float = 0.75, tip_stop: bool = True, exciter_sample=None, sr: int = 48000, seed: int = 0) -> tuple[np.ndarray, float]`

```python
from engine.audio import procedural, director

# 1) 刚体共振模态撞击（radiation='disp' 保持逐样本兼容；radiation='accel' 二阶接触力差分消除 <100 Hz 软敲浑浊隆隆声）：
bell_w, bell_anc = procedural.modal_impact(
    "bronze_bell", dur=0.90, hardness=0.72, size_scale=1.4,
    damp_scale=1.1, exciter_sample=None, key="D", radiation="disp", seed=1,
)
wood_crisp_w, wood_anc = procedural.modal_impact(
    "wood_hollow", dur=0.35, hardness=0.45, size_scale=1.0,
    damp_scale=1.0, radiation="accel", seed=11,
)

# 2) 三维曲折先导闪电与滚雷（Few 1969 双耳推迟到达 + 偶极双极性 N 波 + 4 层大气吸收壳，返回立体声 (N, 2)）：
thunder_st, thunder_anc = procedural.thunder_strike(
    dur=3.5, distance_m=450.0, geometry="diagonal", branches=5, strokes=2, seed=12,
)

# 3) 茶盏/酒壶/水杯时变腔体注水（幂律 Minnaert 微气泡耦合时变四分之一波长圆筒空气柱，共振峰随液面单调上扬）：
pour_w, pour_anc = procedural.pouring_vessel(
    dur=1.8, fill_start=0.12, fill_end=0.88, height_cm=18.0, radius_cm=3.6, flow_rate=0.65, seed=13,
)

# 4) 铜钱/银元/玉佩/棋子弹跳与欧拉盘加速滚振（简并分裂双音闪烁至 19 kHz + Moffatt 22->95 Hz 颤振 + 平拍止音，返回立体声）：
disc_st, disc_anc = procedural.bouncing_disc(
    dur=1.2, material="coin_brass", bounces=9, spin_tail=True, size_scale=1.0, seed=14,
)

# 5) 烟花/火炮/瓶塞/响鞭非线性激波爆破（超音速弹道 N 波前导脆裂 + Friedlander 超压波 + 地面反射干涉，返回立体声）：
blast_st, blast_anc = procedural.shock_blast(
    dur=1.4, kind="firework", distance_m=25.0, mach_crack=True, seed=15,
)

# 5b) 双刃剪刀行进式裁切（悬臂刃长缩短上滑金属斜面擦鸣「嚓——」+ 非周期泊松纤维微断裂 + 末端 <8ms 刃尖闭合「咔」；可传入实录剪纸切片 exciter_sample 做 60%/40% 混合拟音）：
cut_full_st, cut_full_anc = procedural.shearing_cut(
    dur=0.095, material="xuan_paper", stroke="full",
    blade_len_cm=9.5, closing_speed=1.0, pressure=0.75, tip_stop=True, seed=16,
)
cut_snip_st, cut_snip_anc = procedural.shearing_cut(
    dur=0.038, material="xuan_paper", stroke="tip_snip",
    blade_len_cm=8.5, closing_speed=1.25, pressure=0.70, tip_stop=True,
    exciter_sample=None,            # 有 Freesound CC0 实录剪纸切片时直接传入 1D/2D 数组做混合拟音
    seed=17,
)

# 6) PhISEM 随机粒子群碰撞：
gravel_w, gravel_anc = procedural.phisem_particles(
    dur=0.65, count=28, density=1.0, material="gravel", damp=0.012, seed=2,
)

# 7) 流体涡街脱落破空：
whoosh_w, whoosh_anc = procedural.aerodynamic_whoosh(
    dur=0.32, profile="whip", speed_curve=None, diameter_m=0.022, weight=0.5, seed=3,
)

# 8) 水下与水墨溶解 Minnaert 气泡共振：
bub_w, bub_anc = procedural.minnaert_bubbles(
    dur=0.80, rate=14.0, radius_mm=(1.5, 5.5), chirp=0.14, depth_lp_hz=6000.0, seed=4,
)

# 9) 卡通调性干净合成原语：
pop_w, pop_anc = procedural.stylized_cartoon("pop", dur=0.18, intensity=0.9, pitch_hz=420.0, seed=5)

# 10) 高科技 HUD 镭射走线与家族同构菜单微提示音（自带 3.5 kHz 耳道共振凹槽防扎耳）：
trace_w, trace_anc   = director.hitech_laser_trace(dur=0.36, f_lo=6800.0, f_hi=12600.0, pulse_hz=(118.0, 46.0), elbow_at=0.14, seed=6)
beep_norm, beep_anc  = director.hitech_micro_beep(freq_hz=2960.0, root="D", pattern="double", dur=0.085, emphasis_layer=False, seed=7)
beep_hero, _         = director.hitech_micro_beep(freq_hz=2960.0, root="D", pattern="double", dur=0.085, emphasis_layer=True, seed=7)
scribe_w, scribe_anc = director.subtle_precision_cue(dur=0.36, tick_ms=28.0, cutoff_hz=7800.0, seed=8)
```

---

## 3. 阶段 ④：智能时值精裁、防疲劳连击、三层环境构建与远近声像贴合（`engine.audio.editorial` & `director`）

```python
from engine.audio import director, editorial

# 0) 视觉画高占比 h/H -> 物理声距 (m) 与远近电平差 (dB)：
#    director.screen_scale_to_distance(screen_ratio, *, ref_ratio=0.45, ref_dist_m=1.8,
#                                      min_dist_m=0.55, max_dist_m=28.0, exponent=0.95)
#    director.depth_gain_db(dist_m, ref_dist_m=1.8, *, rolloff=0.95, min_db=-24.0, max_db=6.5)
#    director.resolve_screen_ratio_curve(screen_ratio, n, dur=None, *, default_ratio=0.45, sr=48000) -> np.ndarray
d_far  = director.screen_scale_to_distance(1.0 / 12.0)   # 大远景 ~8.93 m -> depth_gain_db ≈ -13.2 dB
d_near = director.screen_scale_to_distance(0.45)         # 侧跟近景 1.80 m -> depth_gain_db == 0.0 dB（拉开 > 13 dB 纵深）

# 1) 时值服从画面生命周期：
#    smart_edit_clip(wave, visual_dur, *, mode='sustained', anchor=None, next_cut_in_s=None,
#                    fade_in_s=0.003, release_shape='cosine', stop_transient=None, seed=1, sr=SR)
edited_w, edited_anc = editorial.smart_edit_clip(
    raw_wave, visual_dur=0.42,
    mode="sustained",             # 'sustained'（过程摩擦/旋转/扫描）| 'impulsive'（冲击余韵）
    anchor=raw_anc,
    next_cut_in_s=0.55,           # 距离下一镜头硬切的秒数，防止余韵穿帮到下一场景
    fade_in_s=0.003,
    release_shape="cosine",       # 'cosine' | 'exp'
    stop_transient=stop_click_w,  # 动作停止帧可选叠入微制动触点
    seed=1,
)

# 2) 连续动作三级防疲劳 + 相邻间隔（IOI）感知自动紧尾与低频清淤：
#    schedule_action_series(hit_times, *, forces=None, takes, accent_takes=None,
#                           policy='anti_fatigue', min_tail_s=0.06, seed=1, sr=SR)
combo_events = editorial.schedule_action_series(
    [1.10, 1.24, 1.39, 1.72],
    forces=[0.55, 0.62, 0.70, 1.15],
    takes=[punch_take1, punch_take2, punch_take3],
    accent_takes=[cloth_snap, low_thud],
    policy="anti_fatigue",        # 制式 UI 传 'uniform'；连续物理动作传 'anti_fatigue'
    min_tail_s=0.06,
    seed=7,
)

# 3) 运动物体轨迹五维声像贴合（支持 screen_ratio 视觉占比直接驱动远近音量、空气吸收与干湿比）：
#    couple_motion_trajectory(wave, *, dur=None, x_curve=None, depth_curve=None, speed_curve=None,
#                             screen_ratio=None, ref_ratio=0.45, ref_scale=None, ref_dist_m=1.8,
#                             pan_keyframes=None, pan_points=None, track=None, shot_scale='full',
#                             poa='open_sky', max_speed_mps=12.0, radial_velocity_mps=None, sr=SR)
flyby_st = editorial.couple_motion_trajectory(
    tram_rail_w,
    dur=2.10,
    screen_ratio=[(0.0, 0.16), (0.60, 0.44), (2.10, 0.36)],  # 画高占比关键帧直接生成远→近→超越纵深
    pan_keyframes=[(0.0, -0.75), (2.10, +0.60)],             # 也可传 x_curve / depth_curve / speed_curve / track=cues.Track
    shot_scale="wide",            # 受 director.SHOT_PAN_CAP 约束（macro=0.12, close=0.25, medium=0.35, wide=0.60, full=0.80）
    poa="open_sky",
    max_speed_mps=14.0,
)

# 4) 三层复合环境轨一键构建（远景底床 base_bed + 主环境纹理 texture_bed + 方位生机点缀 spot_events）：
#    build_layered_ambience(dur, *, base_bed=None, texture_bed=None, spot_events=None,
#                           base_gain_db=-4.5, texture_gain_db=0.0, spot_gain_db=-2.0,
#                           base_lp_hz=4200.0, texture_lp_hz=9800.0, stereo_width=0.85,
#                           poa='open_sky', target_lufs=None, seed=1, sr=SR)
coast_amb_st = editorial.build_layered_ambience(
    4.33,
    base_bed=city_hum_w,          # 海岬小镇都市远景底噪
    texture_bed=ocean_waves_w,    # 近岸海浪拍岸呼吸
    spot_events=[                 # 高空海鸥错落啼叫（单声道兼容，不触发 audio.balance 单侧偏斜）
        {"wave": gull_1, "t": 0.65, "pan": -0.45, "screen_ratio": 0.08, "gain_db": 0.0},
        {"wave": gull_2, "t": 2.15, "pan": +0.30, "screen_ratio": 0.10, "gain_db": -1.5},
    ],
    poa="open_sky",
)
```

---

## 4. 阶段 ⑤：四干线对白共振峰融合、双向乐效平衡与短/长片 SSL 总线粘合母带模板（`engine.audio.{editorial,director,mixing,stream,filmspec,qa}`）

### 4.1 黄金分轨响度配比与精确反射签名

- **有配乐/对白叙事片终混分轨黄金配比（双向红线：禁配乐独占 `-14 LUFS`，亦禁压至 `< -24 LUFS`；禁对白宽带乘法砍低音）**：
  - `VO ≈ -16.0 LUFS（有声窗）` ｜ `Music ≈ -15.8 ~ -17.8 LUFS` ｜ `FX ≈ -15.5 ~ -17.5 LUFS` ｜ `Foley ≈ -19 ~ -22 LUFS` ｜ `AMB ≈ -22 ~ -25 LUFS`（装饰 `UI ≈ -21 ~ -24 LUFS`）
  - 总母带：`target_lufs = -13.2 ~ -13.5 LUFS`（兼容交付档位 `-14 ± 1 LU`，无母带推响需求可设 `-14.0`），真峰值 `max_tp <= -1.5 dBTP`，总线粘合最大衰减 `glueMaxGrDb ∈ [1.5, 3.2] dB`，全片宏观动态 `LRA ∈ [5.5, 9.5] LU`。
- **100% `inspect.signature` 核验核心签名**：
  - `director.volume_curve(n=None, points=None, *, dur=None, sr=48000, smooth=True) -> np.ndarray`（`editorial.volume_curve` 同名导出；输入 `[(t_s, gain_db), ...]`，分贝域余弦平滑插值，返回 `(n, 1)` 线性增益数组）
  - `director.sculpt_stem_eq(stems: dict, *, amb_warmth_cut_db: float = -3.0, fx_mud_cut_db: float = -2.2, music_presence_dip_db: float = -1.0, sr: int = 48000) -> dict`（`editorial.sculpt_stem_eq` 同名导出：`vo/dialogue/voice` `85 Hz` 高通 + `-1.8 dB @ 240 Hz` + `+1.2 dB @ 3.0 kHz` + `-1.0 dB @ 7.2 kHz`；`amb` `110 Hz` 高通 + `800 Hz (Q=0.75)` `-3.0 dB` 暖中频让位；`foley` `130 Hz` 高通 + `320 Hz` `-2.0 dB`；`fx` `30 Hz` 清底保 `55–140 Hz` 胸腔重音 + `280 Hz` `-2.2 dB`；`music` 保 100% 低中频基音仅 `3.2 kHz` 微让位 `-1.0 dB`）
  - `director.carve_dialogue_pocket(stems: dict, vo: np.ndarray, *, spans: list = None, formant_duck_db: float = 4.2, amb_duck_db: float = 2.5, fx_duck_db: float = 1.8, sr: int = 48000) -> dict`（`editorial.carve_dialogue_pocket` 同名导出：15 ms 前视零相位仅衰减配乐 `800–4200 Hz` 共振峰带，`< 350 Hz` 低频底盘 100% 零衰减）
  - `editorial.FourStemWorkstation(dur: float, *, fps: float = 24.0, world: str = 'realistic', sr: int = 48000, target_lufs: float = -14.0, max_tp: float = -1.5, murch_limit: int = 2, telemetry=None, suppress_foley: bool = None, music_ceiling_offset_db: float = -2.6, music_focus_windows: list = None, continuous_duck_db: float = 1.8, glue_eq: bool = True, master_glue: bool = True, glue_max_gr_db: float = 3.2)`（`ThreeStemWorkstation` 同名同源，底层 `director.HDRMixer` 同参对齐）
  - `FourStemWorkstation.set_dialogue(wave_or_path, *, spans=None, voice_json=None, target_lufs: float = -16.0, formant_duck_db: float = 4.2, amb_duck_db: float = 2.5, fx_duck_db: float = 1.8, gain_db: float = 0.0, pan: float = 0.0, room_wet: float = 0.04, curve_points=None)`（`director.HDRMixer.set_dialogue` 同签名；导出 `stems['vo']`）
  - `FourStemWorkstation.bind_actor(kin, actor_id: str, wave: np.ndarray, *, bus: str = 'fx', role: str = 'accent', shot_scale: str = 'medium', velocity_mps: float = 0.0, ref_scale: float = 0.35, gain_db: float = 0.0, loop_sustained: bool = True, seed: int = 0) -> list`
  - `mixing.bus_glue_compress(st, *, threshold_db=-18.0, ratio=2.0, attack_ms=25.0, release_ms=160.0, knee_db=6.0, sc_hpf_hz=110.0, makeup_db=0.0, mix=1.0) -> (compressed_st, gr_db)`
  - `mixing.master_chain(st, *, target_lufs=-13.3, max_tp=-1.5, glue=True, glue_ratio=2.0, max_gr_db=3.2, sub_hpf_hz=28.0, mono_bass_hz=100.0, air_db=0.5) -> (master_st, diagnostics_dict)`
  - `stream.Bus(n, name='', dtype=np.float32)`（长片立体声累加总线，样本数传 `stream.N(dur_s)`，`.buf` 为 `(n, 2)` `float32` 数组）
  - `stream.bus_glue_compress(x, *, threshold_db: float = -18.0, ratio: float = 2.0, attack_ms: float = 25.0, release_ms: float = 160.0, knee_db: float = 6.0, sc_hpf_hz: float = 110.0, makeup_db: float = 0.0, mix: float = 1.0, chunk_s: float = 10.0) -> (x, gr_db)`（长片 `float32` 跨分块保状态粘合压缩，原地更新并返回 `(x, gr_db)`）
  - `stream.master_chain(x, *, target_lufs: float = -13.3, max_tp: float = -1.5, glue: bool = True, glue_ratio: float = 2.0, max_gr_db: float = 3.2, sub_hpf_hz: float = 28.0, mono_bass_hz: float = 100.0, air_db: float = 0.5, chunk_s: float = 10.0) -> (x, diagnostics_dict)`（长片原地分块保 `zi` 与 `@njit` 包络状态母带，10 分钟立体声峰值内存 `< 1.0 GB`，返回 `(x, diagnostics_dict)`，其中诊断字典与 `mixing.master_chain` 完全同构共 12 键）
  - `qa.MUSIC_DOMINANCE_WARN_DB = 9.0` ｜ `qa.MUSIC_BURIED_WARN_LU = 8.5` ｜ `audio.dialogue`（`stems/vo.wav` 有声窗 `1–4 kHz` `SNR >= +2.0 dB` 通过，`[-2.0, 2.0) dB` 报 `dialogue_masked` 告警，`< -2.0 dB` 或削波退出码 4）
  - `filmspec.load(target) -> dict` ｜ `qa.analyze(wav, *, fps=None, frames=None, cuts=(), target_lufs=-14.0, tol_lu=0.5, max_tp=-1.0, chunk_s=10.0, loudness_at='mix', film=None, strict_masking=None, precise_window=None, kinematics=None, video=None, sync_stem=None, sync_path='auto', sync_fps_mode='auto', sync_warn_frames=None, sync_fail_frames=None) -> (checks, info)`（须同时传 `film=filmspec.load(...)` 与 `strict_masking=True` 才启用 `audio.masking`、`music_dominance` 与 `music_buried`）

```python
import os
from engine.audio import editorial, director, mixing, stream, cues, filmspec, qa

# FourStemWorkstation（兼容 ThreeStemWorkstation）默认开启 glue_eq=True、master_glue=True、
# music_ceiling_offset_db=-2.6、continuous_duck_db=1.8
ws = editorial.FourStemWorkstation(
    dur=19.0, fps=60.0, world="semi_realistic",
    target_lufs=-13.3,              # 饱满高密度响度（-13.2 ~ -13.5 LUFS，稳居 -14 ± 1 LU 交付窗）
    max_tp=-1.5,
    music_ceiling_offset_db=-2.6,   # 双向平衡：Music 稳居 -15.8 ~ -17.8 LUFS，不淹音效亦不被死压
    continuous_duck_db=1.8,         # 温和中高频微让位，杜绝双重压制（Double-Ducking）
    glue_eq=True,
    master_glue=True,
    glue_max_gr_db=3.2,
)

# 1) 多场景环境声 + 推子音量曲线（Fader Riding）：
ws.set_scenes(
    [
        {"in_s": 0.0, "out_s": 8.0, "wave": storm_amb_st, "transition": "hard_cut"},
        {"in_s": 8.0, "out_s": 14.0, "wave": market_amb_st, "transition": "hard_cut"},
        {"in_s": 14.0, "out_s": 19.0, "wave": harbor_night_st, "transition": "hard_cut"},
    ],
    hard_xfade_s=0.055,
    montage_xfade_s=0.85,
    curve_points=[(0.0, 0.0), (5.3, -2.0), (8.0, -1.0), (16.0, -4.5), (19.0, -5.0)],
)

# 2) 配乐呼吸推子曲线与高潮窗耦合：
ws.set_music(
    score_st, key="D",
    music_focus_windows=[(16.0, 19.0)],
    music_ceiling_offset_db=-2.6,
    continuous_duck_db=1.8,
    target_lufs=-18.5,
    scale="pentatonic",
    curve_points=[
        (0.0, 0.0), (1.95, -2.2), (2.35, 0.0),
        (5.33, +1.5), (13.2, -1.0), (14.18, +1.8), (16.5, +2.6),
    ],
)

# 3) 对白共振峰零相位让位（film build 发现 dialogue.json 时自动构建并注入 BEIMING_DIALOGUE_DIR）：
dlg_dir = os.environ.get("BEIMING_DIALOGUE_DIR")
if dlg_dir:
    ws.set_dialogue(
        os.path.join(dlg_dir, "voice.wav"),
        voice_json=os.path.join(dlg_dir, "voice.json"),
        target_lufs=-16.0,
        formant_duck_db=4.2,        # 仅挖配乐 800–4200 Hz 共振峰，< 350 Hz 大提琴低音 0 dB 衰减
    )

# 4) 自动遥测角色直绑（零手写 pan / distance 数字）+ 手动硬效与连击拟音：
kin_path = os.environ.get("BEIMING_KINEMATICS")
if kin_path:
    ws.bind_actor(kin_path, "ferry", ferry_wake_w, bus="fx", role="accent", shot_scale="wide", velocity_mps=6.5, ref_scale=0.35)

ws.add_sfx(
    "lighthouse_ignite", ignite_w, t_hit=14.00,
    anchor=ignite_anc, role="hero", tonal_hz=146.8,
    edit_mode="impulsive", screen_ratio=0.38, shot_scale="wide", poa="open_sky",
)
ws.add_foley("keeper_cloth", cloth_w, t_hit=8.25, span_dur=0.35, screen_ratio=0.48, shot_scale="medium", poa="intimate_dry")
ws.add_foley_series(
    "pedal_sprint", [1.10, 1.24, 1.39, 1.72],
    takes=[pedal_take1, pedal_take2, pedal_take3],
    forces=[0.55, 0.72, 0.95, 1.22],
    accent_takes=[cloth_snap, crank_thud],
    policy="anti_fatigue",
    screen_ratio=0.48,
    shot_scale="medium",
    poa="intimate_dry",
)

# 5) 四干线一次收口写出 BEIMING_AUDIO_OUT 与 BEIMING_AUDIO_STEMS
#    （分钟级长片：bus = stream.Bus(stream.N(600.0)); ...; _, m_diag = stream.master_chain(bus.buf, target_lufs=-13.3, max_tp=-1.5, chunk_s=10.0)）
master_st, stems, report = ws.mixdown()
mix_path = cues.write(out_dir, master_st, stems=stems)

# 6) Python 侧直接调用严苛 QA 核验（须加载 film_spec 并传 film=film_spec, strict_masking=True，
#    才能触发 audio.masking、零 music_dominance、零 music_buried 与 audio.dialogue 完整核验）
film_spec = filmspec.load("films/<名字>")
checks, wav_info = qa.analyze(
    mix_path,
    fps=film_spec["fps"], frames=film_spec["frameCount"], cuts=film_spec["cuts"],
    target_lufs=-13.3, max_tp=-1.5,
    film=film_spec, strict_masking=True,
)
qa_report = qa.build_report(checks, film=film_spec, wav=mix_path, fail_on_warn=True)
assert qa_report["ok"], qa_report["summary"]
```

### 交付前必跑校验命令

```sh
# 机器混音门禁（响度、真峰值、单声道相关、逐 100ms 窗左右平衡 audio.balance、切点跳变、频段分布、对白清晰度 audio.dialogue、分轨掩蔽 audio.masking）
beiming audio qa --film films/<名字>

# 声画拍点对齐核对（P-Center 锚点与整数结果帧偏差）
npm run audio:cuecheck -- films/<名字>

# 统一出片默认按 (mix -> cuecheck) || video/pathtrace 并行调度并启用 mix@3 缓存键隔离；故障排查时切回串行：
BEIMING_PIPELINE_SERIAL=1 beiming film build films/<名字>

# 看画面与声画对位：独立的预览服务命令（serve.mjs）和 ?preview=1 调片工作台已退役，
# 改用八动词的工作台（beiming mcp connect 起的本机服务自带，见 beiming/api/RENDER.md）
```

---

## 5. 听感反馈 → 物理指标快速排障表

| 导演/用户盲听原话 | 声学根因定位 | 立即核查的指标与修复 API |
|---|---|---|
| 「太短了 / 听不见 / 没存在感」 | 发声体 `< 200 ms` 积分窗惩罚过大，或主频带被环境/配乐掩蔽 | 查有效非零时长与 `50 ms` 短窗 RMS；对齐真实动画时长（`editorial.smart_edit_clip`），查 `qa.analyze` 的 `audio.masking` |
| 「准备了不少音效，成片却完全听不到链条/铁轨/海浪」 | ① 配乐独占 `-14 LUFS` 吞噬响度预算；② 下载素材闲置未剪入或张冠李戴；③ 缺少互补 EQ 分槽与长过程音中高频微避让 | 保持黄金配比（`music_ceiling_offset_db=-2.6`, `continuous_duck_db=1.8`, `glue_eq=True`）；核查 `qa` 的 `music_dominance` 与各元素特征频带正 SNR；审计 `audio.lock.json` 与 `sfx/` 利用率 |
| 「单独音效不错，但混音不行，音乐完全被压掉了 / 乐效两张皮、成片响度偏软」 | ① 双重压制（全局低顶棚 + 宽频持续闪避 + 6 频带挖槽叠加）把 `music` 死压到 `< -24 LUFS`；② 缺互补 EQ 分槽与推子呼吸曲线；③ 仅靠线性增益撞孤立真峰值尖峰导致平均密度薄 | 核查 `qa` 零 `music_buried`（`music` 稳居 `-15.8 ~ -17.8 LUFS`）；上齐融合三板斧：`director.sculpt_stem_eq`（`AMB` 让出 `500–1800 Hz`）+ `director.volume_curve` 推子曲线 + `mixing.master_chain(..., target_lufs=-13.3, glue=True, max_gr_db=3.2)`（`25 ms` 慢起音、`110 Hz` 侧链高通、`1.5–3 dB` 粘合压缩保 `LRA` 提响度） |
| 「环境声不对 / 漏了城市背景、海鸥、入画前喇叭、追车车铃」 | 只看文字梗概未读渲染源码与抽帧静帧，单搜一个泛词漏掉复合层 | 直接核对画面源码与静帧列逐镜表，调 `sfx_vocab.decompose_scene_ambience` + `editorial.build_layered_ambience` 补齐「底床 + 主纹理 + 生机点缀」 |
| 「车/人远近切换音量没变化，站起猛蹬没发力感」 | 跨镜头未传画高占比 $h/H$，或逐子事件归一化抹平 `forces` | 传 `screen_ratio`（如远景 `1/12` → 近景 `0.45` → 远去 `1/7`）经 `director.screen_scale_to_distance` 拉开 `8–16 dB` 纵深；连击走 `add_foley_series(..., forces=...)` |
| 「音乐中间一刀死断很怪 / 片尾情绪塌陷没上扬 / Cover 翻唱后跑调或机械像音阶练习」 | ① 留白处硬乘零（`-240 dBFS`）截断混响尾；② 导引轨用原位死板和弦或机械音阶跑动；③ 对 Cover 用了时域变速重采样（如 PCHIP）扭曲音高 | 导引轨一律走 `composer.compose_film_score` + `render_score_wav(..., pad_tail_s=4.0)`（DP 声部连接 `<= 2.5 st`、单一 `4–6` 音动机变形、`-26 ~ -32 dBFS` Fermata Breath + `0.28–0.42s` Anacrusis Pickup、终章提前 `1.5–2.2s` 落主和弦余韵）；Cover 对齐严禁变速重采样，只用 `music_gen.align_cover_pitch_locked`（`0.0 cents` 漂移） |
| 「没有电机为什么有电机嗡嗡声」 | `passive` 物体混入伺服/电动变焦素材或 `np.tile` 周期循环 | 跑 `sfx_judge.judge_ontology(..., power='passive')` 查 `sustained_tone_ms > 120` 与 `loop_periodicity > 0.85` |
| 「风声/水流/衣料里有电子蜂鸣颗粒感或金属哨音」 | `> 6 kHz` 颗粒窗/帧跳周期调制，或 `4–16 kHz` 窄带高 Q 滤波器谐振尖刺 | 调 `sfx_judge.extract_metrics` / `judge_wave` 查 `hf_envelope_buzz`（宽带上限 `0.50–0.58`）与 `hf_whistle_db`（宽带上限 `17.0–19.5 dB`） |
| 「软木槌/空心木敲击底下有一团浑浊低频轰隆声」 | 位移脉冲激励在主模态基频以下残留非物理次声尾音 | `procedural.modal_impact(..., radiation='accel')` 切换二阶接触力差分加速度辐射（基频下 `-12 dB/oct` 清底） |
| 「剪纸/剪布听着像敲铁皮 + 鼠标点击（`叮嗒`），不像真剪刀（`嚓——咔`）」 | 误在 `t=0` 用 `modal_impact('metal_plate')` 长铃音 + `15 ms` 静态白噪块假冒，缺失交点推进上滑擦鸣与纤维逐根断裂 | 改用 `procedural.shearing_cut(dur=0.095, material='xuan_paper', stroke='full'|'medium'|'tip_snip', tip_stop=True, exciter_sample=real_clip)`，核验后段谱质心 `> 前段谱质心` 且 `hf_envelope_buzz < 0.30` |
| 「某几秒单边耳朵有白噪嘶声」 | 低 `raw_pk` 切片峰值归一化放大底噪 + 斜拍偏置 `pan` 叠加 | 跑 `audio.balance` 定位 `|L-R| > 6 dB` 时间窗；换 `library.load_slice(..., max_gain_db=20.0)` 并传 `shot_scale` 收束声像 |
| 「不够清脆 / 齿轮咬合发闷」 | 缺 `2–12 kHz` 精密 `detail` 层，或混响 `wet` 过大抹平瞬态 | 用 `foley.composite_mechanism` 叠快门/千分尺棘轮，或用 `foley.precision_gear_turn(..., lock_jump_db=5.5)`，微距 `wet <= 0.10` |
| 「高频扎耳朵 / 听两遍累」 | 耳道共振区 `2.8–4.6 kHz` 堆积，或连续同波形触发机关枪效应 | `dsp.peq(..., 3500.0, -6.5, q=1.35)` 挖防刺耳凹槽；连续动作改走 `editorial.schedule_action_series(..., policy='anti_fatigue')` |
| 「前后像两部片子拼的」 | 同类画面组件中途换了声音词元或调性根音 | 锁死同一词元函数与 `director.harmonic_freq(..., root=key)`，重点镜头只开 `emphasis_layer=True` |
| 「声音慢半拍 / 贴不上动作」 | 按文件头第 0 样本硬贴，未扣掉前导摩擦时长 | 改用 `library.sync_anchor` + `foley.place_anchored` 对齐 P-Center，跑 `npm run audio:cuecheck` |
| 「旁白台词听不清 / 说话时音乐低频一抽一抽」 | 配乐 `800–4200 Hz` 掩蔽人声共振峰，或用了宽带乘法 `music * duck` 硬砍 `< 350 Hz` 低频底盘 | 改用 `FourStemWorkstation.set_dialogue(..., formant_duck_db=4.2)`（`director.carve_dialogue_pocket`），核查 `qa` 的 `audio.dialogue` `1–4 kHz` `SNR >= +2.0 dB` |
