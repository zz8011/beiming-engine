# -*- coding: utf-8 -*-
"""Real-SFX Cue Matcher：真实录音声效的 MIT 原语（索引 → cue 匹配 → 旁白频谱闪避与响度门禁）。

原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。干净室实现：只依据脱敏底账与架构评审，不含原实现代码或散文 Skill。
零 GPL/AGPL 依赖；音频编解码与响度量测只走独立子进程里的 ffmpeg。
"""
from .errors import SfxError
from .sfx_index import SfxLibrary
from .cue_matcher import build_plan, load_plan, plan_digest, read_beats, read_timeline
from .spectral_mask_guard import TARGET_LUFS, decode, encode, gate, measure, mask_conflicts, mix, render, voice_active

CREDITS = {
    'original_author': '迪丽',
    'provenance': 'Clean-Room MIT 重构自 real-sfx 工艺思路',
    'license': 'MIT',
    'components': ('Real-SFX Cue Matcher', '300Hz-3.5kHz Voice Spectral Ducking', 'Post-Encode -14 LUFS / <= -1.0 dBTP Gate'),
}
PROVENANCE = dict(CREDITS)
__all__ = ['SfxError', 'SfxLibrary', 'build_plan', 'load_plan', 'plan_digest', 'read_beats', 'read_timeline', 'gate', 'mask_conflicts',
           'mix', 'render', 'decode', 'encode', 'measure', 'TARGET_LUFS', 'voice_active', 'CREDITS', 'PROVENANCE']
