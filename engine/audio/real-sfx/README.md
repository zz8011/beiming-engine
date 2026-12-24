# Real-SFX Cue Matcher

原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。MIT 许可，干净室实现：只依据脱敏底账与架构评审，不含原实现的代码或散文 Skill。
零 GPL/AGPL、零 Remotion/GSAP、零 HyperFrames；音频编解码与响度量测只走独立子进程里的 `ffmpeg`（LGPL，不同进程）。

用真实录音替代程序合成音：读时间线事件 → 从音效库索引里确定性地选录音 → 旁白频谱闪避 → 响度与真峰值门禁。

| 件 | 文件 | 管什么 |
|---|---|---|
| 索引 | `sfx_index.py` | 北冥 SQLite FTS5 `items` 表或 JSON 夹具，只读；路径越界与符号链接逃逸拦截 |
| 匹配 | `cue_matcher.py` | FilmIR / OTIO 事件 + 节拍吸附，按类别、时长窗、冷却与种子选录音，出 `sfx-plan.json` |
| 闪避与门禁 | `spectral_mask_guard.py` | 300Hz-3.5kHz Voice Spectral Ducking、确定性混音、Post-Encode -14 LUFS / <= -1.0 dBTP Gate |

## 用

```sh
python engine/audio/real-sfx/__main.py --timeline <FilmIR 或 OTIO.json> --out <目录> \
    --sfx-index <索引.sqlite|.json> --sfx-root <音效库根目录> [--voice 旁白.wav] [--beats 节拍.json] [--seed 0] [--overwrite]
```

`--sfx-index` / `--sfx-root` 默认读环境变量 `BEIMING_SFX_INDEX` / `BEIMING_SFX_ROOT`（索引条目有共同 `root_path` 时可省根目录）；不传根目录时用索引条目自带的 `root_path`，多库索引各用各的，条目没有 `root_path` 就报错。
产出 `mix.wav`（48 kHz / 16 bit）、`sfx-plan.json`（带 SHA-256，不含机器路径）、`mix-report.json`。

退出码：0 成功；2 用法；3 缺运行环境、缺索引或缺录音文件；4 输入损坏、越界、输出目录有残留、对齐 / 掩蔽 / 响度门禁不过；1 其他运行失败。

## 时间线与节拍的写法

- FilmIR v1（`core/kernel/film-ir.mjs`）：`output.fps` 如 `"24/1"`；`events[]` 的 `at` 是整数帧（可带 `sub`）或 `"cut(N) - 2"` / `"event(id) + 20"`，`audio.sfx` 决定类别；没有 `events` 时镜头边界即 cut。
- OTIO（`core/kernel/otio-spine.mjs` 的输出）：`tracks` 是 Stack，其 `children[]` 是轨道；轨道里 `Gap.1` 累加时长、`Transition.1` 的切点 = 位置 − `in_offset`、`Marker.1` 取 `marked_range.start_time`、其余片段的开头是一次 cut。
- 扁平风格：顶层按类分数组，条目带时间，如 `{"duration": 30, "impacts": [{"t": 3.0}], "cuts": [{"t": 2.0}], "ui": [{"t": 4.0}]}`。
  时间键认 `t` / `at` / `time` / `start` / `start_s` / `start_time` / `t_start` / `tc`，或 `frame` + `fps`（默认 24）。
  数组名或条目名含 impact / hit / punch / thud / boom / slam / stab / accent / emphasis 的是强打击，含 click / ui / beep 的是 UI，含 ambience / room / bed 的是环境铺底，其余按转场。
- 节拍：`{"beats_ms": [...], "downbeats_ms": [...]}`（如 librosa 输出），时间单位毫秒。

## 规则

- **对齐**：事件吸附到最近的节拍（强打击先找下拍），但只在常规事件 `+40 ms / -60 ms`、强打击 `< 25 ms` 内才吸，否则留在原时间点；录音的起音对齐到落点。
- **许可**：条目的 `license` 只认 `engine/audio/sfx_library.py::validate_license` 的白名单（`CC0`、`BYO-Commercial`、`Owner-Confirmed`、`Procedural-Generated`、`MIT`、`Apache-2.0`）；空、GPL / LGPL、CC-BY-NC 等条目整条拒收，全被拒则索引不可用。
- **选材**：关键词按词首匹配（`hits` 目录名不算命中 `hit`）、时长窗、同一录音 1.5 s 冷却；时长未知的条目不参与。按相关度依次核对文件在不在当前音效库根目录下，没落盘的跳过并记进 cue 的 `skipped_missing`（全库索引配本地局部缓存时用）；整批候选都不在磁盘上就报错。没有命中也报错，**不回退到合成音**。
- **闪避**：旁白活跃区（10 ms 帧能量高于自身峰值 −40 dB）内只压 SFX 的 300Hz–3.5kHz 频带，从不下手逐级加深（−12、−18 … −48、−60 dB，最后一级把带内静掉），直到旁白活跃区内每个 50 ms 窗的带内信噪比 ≥ 6 dB；窗口从活跃区起点切、不向左取整；做不到就报错。
- **门禁**：整段增益到 −14 LUFS + 前瞻峰值限幅，用 `ffmpeg ebur128` 量测终混 WAV 与 AAC 编码后的音轨，两者都要过；积分响度不在 −14 ± 1 LUFS 或真峰值 > −1.0 dBTP 即报错。
- **可复现**：同索引、同时间线、同种子、同节拍 → `sfx-plan.json` 字节相同；同输入两次渲染的 `mix.wav` SHA-256 相同。
- **发布事务**：换入前先把旧产物挪进 `.real-sfx-backup-<pid>`，换入失败就挪回去；回滚也失败则保留备份并报 `publish.rollback_failed`。
- **不留半成品**：先写输出目录下的 `.real-sfx-stage-<pid>`，全部过关后才换入；输出目录里已有上次产物或残留暂存目录时拒绝写入（`--overwrite` 才替换）。

## A/B 基准

`tools/eval/real-sfx-ab/run.py`（说明见文件头）。没有音效库时用 `--synthetic-fixture` 自测链路；合成夹具的数字只证明链路跑通，不代表真样片。

## 已知边界

- 「post-encode」量测的是本模块编出的 AAC（192 kbps m4a）；成片封装用别的码率或编码器时要另测。
- 母带只有整段增益与峰值限幅；动态太大的素材可能到不了 −14 ± 1 LUFS，这时报错而不是硬压。
- 旁白活跃区从旁白音轨本身检测，不读旁白时间段元数据。
