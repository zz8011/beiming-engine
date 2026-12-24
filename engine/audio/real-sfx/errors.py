# -*- coding: utf-8 -*-
"""Real-SFX 的 fail-closed 错误；`code` 是稳定的 `<环节>.<原因>`，命令行按它定退出码。"""


class SfxError(RuntimeError):
    def __init__(self, code, msg):
        super().__init__(f'[{code}] {msg}')
        self.code = code
