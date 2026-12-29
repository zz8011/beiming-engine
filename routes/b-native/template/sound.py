# -*- coding: utf-8 -*-
"""{{TITLE}} 的声音：远风 + 远处水面 + 片名落定时一声玻璃铃 + 很低的持续音，全部用 engine/audio。
由 engine/native/prepare.mjs 调用：PYTHONPATH = 做片目录（或引擎仓库）的根，BNE_OUT = 输出 wav，BNE_DUR = 片长（秒），BNE_FILM = 作品目录。
玻璃铃的时刻读 film.json 的 events（id = "title" 的帧号）——画面与声音用同一个帧号，改一处两边一起动。
混音直接定到 −14 LUFS、真峰值限制在 −1.5 dBTP（engine.audio.mixing.loudness_to 带真峰值限制器）；渲染入口再按实测
做纯线性增益核对——峰值与响度之比太大时它拒绝出片（exit 4），所以限峰要在这里做。"""
import json
import os
from pathlib import Path

import numpy as np
import soundfile as sf

from engine.audio import ambience, dsp, load_template_cue, mixing, synth

FILM = Path(os.environ.get('BNE_FILM', Path(__file__).resolve().parent))
SPEC = json.loads((FILM / 'film.json').read_text(encoding='utf-8'))
TIMING = SPEC['output']
D = float(os.environ.get('BNE_DUR', TIMING['frameCount'] / TIMING['fps']))
OUT = Path(os.environ.get('BNE_OUT', FILM / 'media' / 'mix.wav'))
LAND = next((e['frame'] for e in SPEC.get('events') or [] if e.get('id') == 'title'), None)
if LAND is None:
    raise SystemExit('sound.py：film.json 的 events 里没有 title，铃声不知道放在哪一帧。把这个事件加回来，或者换成自己的 sound.py')
if LAND > TIMING['frameCount'] - TIMING['fps'] / 2:
    raise SystemExit(f'sound.py：事件 title 在第 {LAND} 帧，离片尾不到半秒，模版的铃声放不下。把这个事件往前挪，或者换成自己的 sound.py')
LAND /= TIMING['fps']

y = np.zeros((dsp.N(D), 2))
wind, _ = ambience.wind(D, 11, 'far')
y += wind * .02
y += ambience.water(D, 12, 'far') * .004
t = dsp.T(D)
drone = sum(np.sin(2 * np.pi * f * t) * g for f, g in [(98.0, 1), (147.0, .5), (196.0, .25)])
dsp.place(y, drone * np.minimum(1, t / 1.2) * .01, 0, 1, 0)
LOCAL_LOCK = FILM / 'audio.lock.json'
CUE_LOCK = None if (os.environ.get('BEIMING_AUDIO_LOCK') or '').strip() else (LOCAL_LOCK if (LOCAL_LOCK.is_file() or LOCAL_LOCK.is_symlink()) else None)
real_title = load_template_cue('title', 'glass bell chime ring', sr=dsp.SR, max_dur_s=max(0.4, D - LAND), mono=True, lock_path=CUE_LOCK)
if real_title is not None:
    title_w, title_anc = real_title
    dsp.place(y, dsp.norm(title_w, 1.0), LAND - title_anc, .05, -.25)             # 铃在左：片名在画左（实录优先）
else:
    dsp.place(y, synth.glass_tone(880, 1.8, decay=.35, octave=.2), LAND, .05, -.25)   # 铃在左：片名在画左

y = dsp.fade(y, .2, .6)
y, gain, _ = mixing.loudness_to(y, -14.0, -1.5)
OUT.parent.mkdir(parents=True, exist_ok=True)
sf.write(OUT, y, dsp.SR, subtype='PCM_24')
print(f'{OUT}  {D:.2f}s  玻璃铃 {LAND:.3f}s  总增益 {gain:+.1f} dB')
