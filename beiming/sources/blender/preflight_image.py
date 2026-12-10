# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""薄兼容转发层：外部贴图容器预检转发至 core/backends/blender/preflight_image.py。

本模块将仓库根目录加入 sys.path，加载 core 实现并同步公开符号与 __all__：
- 经标准导入机制加载（当前模块对象已登记在 sys.modules[__name__]）时，将 sys.modules[__name__] 直接绑定到 core 实现模块本身，保持单模块同源对象；
- 经 importlib.util.spec_from_file_location / module_from_spec / exec_module 或作为脚本直接执行时，将全部公开符号与 __all__ 绑定到本模块命名空间，且不向 sys.modules 写入未登记条目。
"""
import sys as _sys
from pathlib import Path as _Path

_ROOT = _Path(__file__).resolve().parents[3]
if str(_ROOT) not in _sys.path:
    _sys.path.insert(0, str(_ROOT))

import core.backends.blender.preflight_image as _impl

_DEFAULT_EXPORTS = (
    'ImagePreflightError',
    'MAX_BYTES',
    'MAX_DIM',
    'MAX_JPEG_SCANS',
    'MAX_JPEG_SEGMENTS',
    'MAX_PIXELS',
    'MAX_PNG_CHUNKS',
    'preflight_image_bytes',
    'preflight_image_file',
)
__all__ = list(getattr(_impl, '__all__', _DEFAULT_EXPORTS))
if not hasattr(_impl, '__all__'):
    _impl.__all__ = list(__all__)
globals().update((_name, getattr(_impl, _name)) for _name in __all__)

if __name__ != '__main__' and getattr(_sys.modules.get(__name__), '__dict__', None) is globals():
    _sys.modules[__name__] = _impl

del _DEFAULT_EXPORTS, _Path, _ROOT, _impl, _sys
