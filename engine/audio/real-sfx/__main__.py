# -*- coding: utf-8 -*-
"""Real-SFX 命令行：python engine/audio/real-sfx/__main__.py --timeline <FilmIR|OTIO.json> --out <目录> [选项]

原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。
退出码：0 成功；2 用法；3 缺运行环境、缺索引或缺录音文件；4 输入损坏、越界、输出目录有残留、对齐/掩蔽/响度门禁不过；1 其他运行失败。
目录名带连字符不能按包名导入，所以这里按路径把包加载成 engine.audio.real_sfx（仓库根须在 sys.path 上）。
"""
import argparse
import importlib.util
import sys
from pathlib import Path

PKG_NAME = 'engine.audio.real_sfx'
_MISSING = ('index.', 'root.', 'env.', 'clip.missing')


def load_package():
    here = Path(__file__).resolve().parent
    root = here.parents[2]
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    mod = sys.modules.get(PKG_NAME)
    if mod is None:
        spec = importlib.util.spec_from_file_location(PKG_NAME, here / '__init__.py', submodule_search_locations=[str(here)])
        mod = importlib.util.module_from_spec(spec)
        sys.modules[PKG_NAME] = mod
        spec.loader.exec_module(mod)
    return mod


def exit_code(err):
    if err.code.startswith(_MISSING):
        return 3
    return 4 if err.code.split('.')[0] in ('timeline', 'path', 'residual', 'align', 'mask', 'gate', 'plan', 'cue') else 1


def main(argv=None):
    P = load_package()
    p = argparse.ArgumentParser(prog='real-sfx', description='时间线事件 → 真实录音 cue → 旁白闪避混音 → 响度/真峰值门禁')
    p.add_argument('--timeline', required=True, help='FilmIR 或 OTIO 时间线 JSON')
    p.add_argument('--out', required=True, help='输出目录（写 mix.wav、sfx-plan.json、mix-report.json）')
    p.add_argument('--sfx-index', help='音效索引（SQLite 或 JSON）；默认读 BEIMING_SFX_INDEX')
    p.add_argument('--sfx-root', help='音效库根目录；默认读 BEIMING_SFX_ROOT')
    p.add_argument('--voice', help='旁白音轨（可选）')
    p.add_argument('--beats', help='节拍 JSON（beats_ms / downbeats_ms，可选）')
    p.add_argument('--seed', type=int, default=0)
    p.add_argument('--cooldown', type=float, default=1.5, help='同一录音多少秒内不重复使用')
    p.add_argument('--overwrite', action='store_true', help='允许替换输出目录里上次的产物')
    a = p.parse_args(argv)
    try:
        lib = P.SfxLibrary(a.sfx_index, a.sfx_root)
        events, duration = P.read_timeline(a.timeline)
        beats, down = P.read_beats(a.beats)
        plan = P.build_plan(events, duration, lib, seed=a.seed, beats=beats, downbeats=down, cooldown_s=a.cooldown)
        rep = P.render(lib, plan, a.out, voice_path=a.voice, overwrite=a.overwrite)
    except P.SfxError as e:
        print(str(e), file=sys.stderr)
        return exit_code(e)
    print(f'mix ok: {rep["lufs"]:.2f} LUFS, {rep["dbtp"]:.2f} dBTP, {rep["cues"]} cues, '
          f'掩蔽冲突 {rep["mask_conflicts"]}, 闪避 {rep["duck_db"]:g} dB, plan {rep["plan_sha256"][:12]}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
