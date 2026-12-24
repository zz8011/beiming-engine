# -*- coding: utf-8 -*-
"""Real-SFX Cue Matcher：真实录音声效索引适配器（SQLite FTS5 `items` 表或 JSON 夹具）。

原作者：迪丽（Clean-Room MIT 重构自 real-sfx 工艺思路）。

索引路径与库根目录只从参数或环境变量 BEIMING_SFX_INDEX / BEIMING_SFX_ROOT 来，不内置任何机器路径。
找不到真实录音、索引为空、文件缺失、越界时一律抛 SfxError，绝不回退到程序合成音。
"""
import json
import os
import re
import sqlite3
from pathlib import Path, PureWindowsPath

from ..sfx_library import SfxConfigError, validate_license
from .errors import SfxError

# 两个来源共有的列；少任何一列都按损坏处理
COLUMNS = ('idx', 'id', 'rel_path', 'license', 'cat', 'norm_cat', 'fts_stem', 'desc', 'file', 'dir', 'dur')
TEXT_COLUMNS = ('file', 'dir', 'fts_stem', 'desc', 'cat', 'norm_cat')
_SEP = re.compile(r'[^\w]+')      # 关键词按词首匹配：`hits` 目录名不算命中 `hit`
GPL_RE = re.compile(r'\b(a?gpl|lgpl)\b', re.I)


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _from_sqlite(path):
    # 只读打开：损坏或不存在的库不会被 SQLite 当成空库新建出来
    try:
        con = sqlite3.connect(f'{Path(path).resolve().as_uri()}?mode=ro', uri=True)
        try:
            cols = {r[1] for r in con.execute('PRAGMA table_info(items)')}
            if any(c not in cols for c in COLUMNS):
                raise SfxError('index.corrupt', f'items 表缺列 {[c for c in COLUMNS if c not in cols]}：{path}')
            extra = [c for c in ('root_path',) if c in cols]       # 老库没有 root_path 列时按「无」处理
            cur = con.execute(f'SELECT {",".join(COLUMNS + tuple(extra))} FROM items ORDER BY idx')
            cur.row_factory = sqlite3.Row
            return [dict(r) for r in cur]
        finally:
            con.close()
    except sqlite3.Error as e:
        raise SfxError('index.corrupt', f'读不了音效索引 {path}：{e}') from None


def _from_json(path):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise SfxError('index.corrupt', f'读不了音效索引 {path}：{e}') from None
    rows = data.get('items') if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise SfxError('index.corrupt', f'音效索引应是条目数组或带 items 数组的对象：{path}')
    bad = [r for r in rows if not isinstance(r, dict) or any(c not in r for c in COLUMNS)]
    if bad:
        raise SfxError('index.corrupt', f'音效索引里有 {len(bad)} 条缺列或缺字段的条目：{path}')
    return rows


def _parse_roots(raw):
    """解析单个或 os.pathsep 分隔的根目录串；任何空段或纯空白一律 fail-closed，绝不回落 cwd。"""
    text = str(raw)
    if not text.strip():
        raise SfxError('root.missing', '音效库根目录为空：禁止回落当前工作目录')
    parts = text.split(os.pathsep)
    if any(not p.strip() for p in parts):
        raise SfxError('root.missing', f'音效库根目录配置含空路径段：{raw!r}')
    return [Path(p.strip()).resolve() for p in parts]


def _resolve_under(root, rel, item_id, parts):
    cur = root
    for p in parts:
        cur = cur / p
        if cur.is_symlink():
            raise SfxError('path.escape', f'条目 {item_id!r} 经符号链接离开音效库：{rel!r}')
    if not Path(os.path.realpath(cur)).is_relative_to(root):
        raise SfxError('path.escape', f'条目 {item_id!r} 解析后越出音效库：{rel!r}')
    if not cur.is_file():
        raise SfxError('clip.missing', f'条目 {item_id!r} 没有真实录音文件（只有参考信息）：{rel!r}')
    return cur


class SfxLibrary:
    """真实录音声效库的只读视图；`items` 的键即 COLUMNS。"""

    def __init__(self, index_path=None, root=None):
        index_path = index_path or os.environ.get('BEIMING_SFX_INDEX')
        if not index_path:
            raise SfxError('index.missing', '没有音效索引：传 --sfx-index 或设 BEIMING_SFX_INDEX')
        if not Path(index_path).is_file():
            raise SfxError('index.missing', f'音效索引不存在：{index_path}')
        is_json = Path(index_path).suffix.lower() in ('.json', '.jsonl')
        raw = (_from_json if is_json else _from_sqlite)(index_path)
        # 许可白名单只认 engine/audio/sfx_library.validate_license 这一份：空、GPL/LGPL、CC-BY-NC 等条目整条拒收
        self.rejected_license = 0
        self.items = []
        for it in raw:
            try:
                validate_license(it.get('license'))
            except SfxConfigError:
                self.rejected_license += 1
                continue
            self.items.append(it)
        self.index_path = str(index_path)
        if not self.items:
            raise SfxError('index.empty', f'音效索引里 0 条可用录音（{self.rejected_license} 条因许可被拒）：{index_path}')
        self.by_id = {it['id']: it for it in self.items}
        # 显式参数优先；若环境变量已设置（即便为空串或含空段）必须严格校验，禁止回落 cwd
        if root is not None:
            explicit_roots = _parse_roots(root)
        elif 'BEIMING_SFX_ROOT' in os.environ:
            explicit_roots = _parse_roots(os.environ['BEIMING_SFX_ROOT'])
        else:
            explicit_roots = []
        self._item_roots = {}
        if explicit_roots:
            self.roots = explicit_roots
            self.root = explicit_roots[0]
        else:
            for it in self.items:
                rp = str(it.get('root_path') or '').strip()
                if rp:
                    self._item_roots[it['id']] = Path(rp).resolve()
            missing_root = [it['id'] for it in self.items if it['id'] not in self._item_roots]
            if not self._item_roots or missing_root:
                raise SfxError('root.missing', '索引条目缺少合法的 root_path：传 --sfx-root 或设 BEIMING_SFX_ROOT')
            own = sorted({r for r in self._item_roots.values()})
            self.roots = own
            self.root = own[0] if len(own) == 1 else None
        for r in self.roots:
            if not r.is_dir():
                raise SfxError('root.missing', f'音效库根目录不存在：{r}')

    def resolve_by_id(self, item_id):
        if item_id not in self.by_id:
            raise SfxError('plan.invalid', f'plan 引用的条目 {item_id!r} 不在索引里')
        return self.resolve(self.by_id[item_id])

    def resolve(self, item):
        """索引条目 → 库内真实文件；拦下绝对路径、`..`、盘符、UNC、符号链接与越界。"""
        rel = item.get('rel_path')
        parts = str(rel).replace('\\', '/').split('/')
        if (not isinstance(rel, str) or not rel or rel.startswith(('/', '\\')) or PureWindowsPath(rel).drive
                or any(p in ('', '.', '..') for p in parts)):
            raise SfxError('path.escape', f'条目 {item.get("id")!r} 的 rel_path 不合法：{rel!r}')
        item_id = item.get('id')
        if self._item_roots:
            own_root = self._item_roots.get(item_id)
            if own_root is None:
                raise SfxError('root.missing', f'条目 {item_id!r} 没有 root_path，也没有给 --sfx-root')
            return _resolve_under(own_root, rel, item_id, parts)
        last_missing = None
        for r in self.roots:
            try:
                return _resolve_under(r, rel, item_id, parts)
            except SfxError as exc:
                if exc.code == 'clip.missing':
                    last_missing = exc
                    continue
                raise
        raise last_missing or SfxError('clip.missing', f'条目 {item_id!r} 没有真实录音文件（只有参考信息）：{rel!r}')

    def search(self, keywords, dur_window, preferred_dur, skip_ids=(), pool=64):
        """按关键词命中数、与期望时长的差、idx 排序，取前 pool 条；时长未知的条目不参与（不猜）。"""
        lo, hi = dur_window
        kw = [k.casefold() for k in keywords]
        hits = []
        for it in self.items:
            d = it.get('dur')
            if it.get('id') in skip_ids or not _is_number(d) or not lo <= d <= hi:
                continue
            hay = _SEP.sub(' ', ' '.join(str(it.get(c) or '') for c in TEXT_COLUMNS)).casefold()
            score = sum(len(re.findall(r'(?<![a-z0-9])' + re.escape(k), hay)) for k in kw)
            if score:
                hits.append((-score, abs(d - preferred_dur), it['idx'], it))
        hits.sort(key=lambda r: r[:3])
        return [h[3] for h in hits[:pool]]
