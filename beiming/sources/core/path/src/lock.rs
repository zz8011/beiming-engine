// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT
// 北冥：全仓的锁统一从这里取（REL-06：生产路径不许 `.unwrap()`）。持锁线程 panic 过之后锁是中毒的：
// 这里当错误上报，让调用方按错误传播处理，而不是让整个渲染进程跟着 panic。

use anyhow::{anyhow, Result};
use std::sync::{Mutex, MutexGuard};

/// 取 `m` 的锁；`what` 说明这把锁守的是什么，中毒时的报错带上它。
pub(crate) fn lock<'a, T>(m: &'a Mutex<T>, what: &str) -> Result<MutexGuard<'a, T>> {
    m.lock().map_err(|e| anyhow!("{what}：锁已中毒（持锁的线程 panic 过）：{e}"))
}
