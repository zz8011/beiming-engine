# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""薄兼容转发层：Blender 外部贴图安全材质回填的完整实现已迁入 core/backends/blender/backfill.py（旧入口不再持有任何实现）。

本文件只做两件事：把仓库根目录挂进 sys.path，再把本模块对象替换成 core 实现模块本身（sys.modules[__name__] = _impl）。
旧调用方式保持不变：`import backfill`（脚本目录在 sys.path 上）与 `import core.backends.blender.backfill` 拿到的是同一个
模块对象（不是逐符号 re-export 出来的第二个模块），所以对任一边 patch.object 都同源生效；backfill 命名空间里照旧能取到
preflight_image 的预检符号。按路径直接执行本文件时只把实现的公开符号引进本命名空间，不重复执行实现模块。
"""
import sys as _sys
from pathlib import Path as _Path

_ROOT = _Path(__file__).resolve().parents[3]
if str(_ROOT) not in _sys.path:
    _sys.path.insert(0, str(_ROOT))

import core.backends.blender.backfill as _impl

if __name__ == '__main__':
    # 按脚本执行（python / blender --python）：宿主的 __main__ 命名空间不能被替换，只把公开符号引进来，随后 exit 0
    for _name in dir(_impl):
        if not _name.startswith('_'):
            globals()[_name] = getattr(_impl, _name)
else:
    _sys.modules[__name__] = _impl

del _Path, _sys
