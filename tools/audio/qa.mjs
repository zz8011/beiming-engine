#!/usr/bin/env node
// 北冥仓库 · 声音 QA 门（beiming audio qa）：按 film.json 与交付档位逐项判定混音，写附录 C8 的报告，硬项不达标退出 4。
// 实现在 engine/audio/qa.py（python -m engine.audio.qa）；这里只做命令约定和选解释器（tools/env/py.mjs）。
//   node tools/audio/qa.mjs --film films/<名> [--wav <混音>] [--report <报告>] [--json]
//   node tools/audio/qa.mjs --wav out/mix.wav --profile web-1080p24 --frames 240 --fps 24
// 成片（最终 AAC）的响度、声画同步另由 tools/qa（beiming qa delivery / sync）判；这里判的是封装前的混音。
import { isMain, runCli } from '../../core/foundation/cli.mjs';
import { pythonCommand } from './lib/front.mjs';

const str = (arg, describe) => ({ type: 'string', arg, describe });
const int = (arg, describe) => ({ type: 'integer', arg, describe });
const num = (arg, describe) => ({ type: 'number', arg, describe });
const flag = describe => ({ type: 'boolean', describe });

export const command = pythonCommand({
  name: 'audio:qa',
  summary: '声音 QA 门：按 film.json 与交付档位逐项判定混音（格式、长度、满幅、积分响度、真峰值、直流、单声道兼容、首尾、切点爆音、频段）',
  usage: ['node tools/audio/qa.mjs --film <作品目录或 film.json> [--wav <混音>] [--report <报告>] [--json]',
    'node tools/audio/qa.mjs --wav <混音> [--profile <档位>] [--frames <帧数> --fps <帧率>]'],
  module: 'engine.audio.qa',
  description: [
    '目标响度与真峰值上限依次取：命令行 → film.json 的 audio.targetLUFS / truePeakDbTP → 交付档位（engine/production/profiles.json，没有时用决策 D07 的兜底表）。',
    '报告默认写在混音旁边的 <名>.qa.json，结构与 tools/qa 的 qa/report.json 相同（schemaVersion 1、checks[{id, status, value, expected, evidence}]、ok）。',
    '整段按 10 秒一块读盘，十分钟级的混音也只占几十 MB 内存。',
  ],
  options: {
    film: str('<作品>', '作品目录或 film.json（给出时长、帧率、镜头切点、混音目标与档位）'),
    wav: str('<混音>', '要查的混音（默认按作品找：audio.wav、out/latest 指向的运行目录、out/mix.wav、media/mix.wav）'),
    profile: str('<档位>', '交付档位（默认 film.json 的 output.profile，再缺省 web-1080p24）'),
    frames: int('<帧数>', '画面帧数（没有 film.json 时用来查长度，与 --fps 一起给）'),
    fps: int('<帧率>', '帧率（与 --frames 一起给）'),
    'target-lufs': num('<LUFS>', '混音目标积分响度'),
    'tol-lu': num('<LU>', '积分响度容差（默认 0.5，不会宽于档位）'),
    'max-tp': num('<dBTP>', '真峰值上限'),
    report: str('<文件>', '报告写到哪里（默认混音旁边的 <名>.qa.json）'),
    'no-report': flag('不写报告文件（只打印 / --json）'),
    'fail-on-warn': flag('告警也算不通过'),
    'loudness-at': { type: 'string', arg: '<mix|deliver>', choices: ['mix', 'deliver'], describe: '响度在哪一步定：mix 声音脚本自己母带（查响度、真峰值）；deliver 封装时线性增益（查峰值余量）。默认自动' },
    'strict-masking': flag('启用收紧版 audio.masking（普通 −5/−12 dB、hero −1/−8 dB）以及 music_dominance / music_buried 双向乐效守卫；也可在 film.json 写 audio.strictMasking'),
    'precise-window': flag('audio.masking 按事件的 end / dur / pre_s / anchor 取测量窗（默认固定起音前 15 ms 到后 220 ms；--strict-masking 自带此窗）；也可在 film.json 写 audio.preciseWindow'),
    kinematics: str('<遥测>', '可选 kinematics.json 路径或目录：启用纯 CPU 运动学对冲击音画同步检查（audio.sync）'),
    video: str('<视频>', '可选视频路径：无遥测时经 ffmpeg 退化帧差启用纯 CPU 音画同步检查（audio.sync）'),
    'sync-stem': str('<分轨>', '可选同步参考音频轨（默认优先 stems/sfx.wav 或 stems/fx.wav，否则退回待检混音）'),
    'sync-path': { type: 'string', arg: '<auto|actor|screen>', choices: ['auto', 'actor', 'screen'], describe: '遥测同步路径：auto（优先 actor 退化 screen.motion）/ actor / screen' },
    'sync-fps-mode': { type: 'string', arg: '<auto|24fps|12fps>', choices: ['auto', '24fps', '12fps'], describe: '同步帧率模式：auto（自动识别一拍二）/ 24fps / 12fps' },
    'sync-warn-frames': num('<帧>', '音画同步告警偏移帧数门限（12 fps 默认 1.1f，24 fps 默认 1.5f）'),
    'sync-fail-frames': num('<帧>', '音画同步硬失败偏移帧数门限（默认 1.5f）'),
  },
  examples: ['node tools/audio/qa.mjs --film films/dawn --json', 'node tools/audio/qa.mjs --wav out/mix.wav --profile beiming-1040p24 --frames 240 --fps 24'],
});

if (isMain(import.meta.url)) await runCli(command);
