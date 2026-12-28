#!/usr/bin/env python3
"""检查导演与画面规范（Markdown / JSON）的命名、路径与占位卡状态一致性纪律。

规则：
1. 禁用名：任何位置出现都报错（不区分大小写，英文按词边界）。
2. 第三方风格库名、作者名、上游组织名：只允许出现在标题含「出处」「许可」「来源」的小节里，
   或者 SOURCES.md 全文。标题只认代码块之外的 Markdown 标题行。
3. 本机绝对路径（/private/tmp/、/Users/、/home/、~/、Windows 盘符）与凭据形态（私钥头、云厂商访问密钥、令牌）：
   任何位置出现都报错，没有豁免。
4. RAEA 大写写法：只报告位置，供人工核对是否属于路径、命令或出处，不算错误。
5. 过期占位描述：链接到真实 `beiming/cards/.../card.json` 且其状态已非只读 `read`（如 `reproduced`/`measured`）时，
   同句/同括注内不得继续将其标为「待建」「占位卡」「只读过」「尚未接入渲染」。
6. 导演法则（`laws/` 下全部 .md）：四本法则必须齐全，各自不超过 120 行，且含自己的法则 ID（`beiming.law.<名>@v1`）。
7. 范例索引（`exemplars.catalog.json`）：校验 schema、法则 ID、`ref`（仓内相对路径；拒协议、UNC、空白、查询串、片段、
   媒体后缀，且必须指向仓内真实存在的常规文件），每本法则至少一条。
8. 开源中立：法则与范例索引里，第三方库名与排除对比素材名在任何位置（含出处段）都报错。
   组织私有禁用词不入公仓：用 --extra-forbidden-file 指向仓外未跟踪文件（每行一词，# 开头为注释）注入，对所有被扫文件生效；
   文件读不了或不是 UTF-8 按用法错误退出（不静默放过），命中信息与诊断摘录对原文及全角、零宽、\\uXXXX/代理对转义均做脱敏，不回显词本身或其转义形态。
9. JSON 的 Unicode 转义不能绕过红线：.json 除扫原文外，还对解码后的全部字符串（含键与嵌套值）复扫；
   全部规则都在 NFKC 规范化并去掉不可见格式字符之后再比对，且不区分大小写。
10. 遍历 fail-closed：不可读目录或文件、非法 UTF-8、悬空软链、逃出根目录的软链、没有任何可检文件，一律报错而不是静默通过。
11. 导演目录（目录名为 directing、含 laws/ 或范例索引，或带 --require-open-core）缺 laws/ 或缺范例索引都报错；
    直接传 laws/ 时按其所属导演目录整体检查。

用法：
    python3 tools/check_directing_docs.py <规范目录> [--repo-root <仓根>] [--extra-forbidden-file <文件>] [--require-open-core]
                                                   # 有问题时退出码 1；目录不存在或用法错误退出码 2
    python3 tools/check_directing_docs.py --self-test     # 每条规则用应当报错的样例自测
    python3 tools/check_directing_docs.py --help          # 显示本说明并退出 0

--repo-root 缺省时从规范目录向上找含 .git 或 package.json 的目录；找不到则范例索引的 ref 无法核验，按失败处理。

退出码：0 通过；1 发现规范问题；2 用法错误或目录不存在。
"""
from __future__ import annotations

import json
import os
import re
import stat
import sys
import tempfile
import unicodedata
from pathlib import Path

BANNED = [
    re.compile(r'苔藓巨人'),
    re.compile(r'moss[\s_-]*keeper', re.I),
    re.compile(r'(?<![A-Za-z])UTS(?![A-Za-z])', re.I),       # 只认独立词，不误报 OUTSIDE 一类
    re.compile(r'rokid', re.I),
    re.compile(r'乐奇'),
]
# 与 tools/build-showcase.py 的页面禁用词表对齐（库名部分）；内部代号 raea 用于定位文件，不在这里拦。
THIRD = [
    re.compile(r'lemo\s?lab', re.I),
    re.compile(r'lemo', re.I),
    re.compile(r'opuscar', re.I),
    re.compile(r'sy[\s_-]?style', re.I),
    re.compile(r'sy[\s_-]?100', re.I),
    re.compile(r'xiaoxiong', re.I),
    re.compile(r'肖雄'),
    re.compile(r'shinyobjectz', re.I),
    # 排除对比素材：不作为范例或对标引用
    re.compile(r'open\s?ai[\s_-]*sora', re.I),
    re.compile(r'(?<![A-Za-z])Sora(?![A-Za-z])', re.I),
    re.compile(r'apple[\s_-]*keynote', re.I),
]
ABS_PATH = [
    re.compile(r'/private/tmp/', re.I),
    re.compile(r'/Users/[^/\s`]+', re.I),
    re.compile(r'/home/[^/\s`]+', re.I),
    re.compile(r'(?<![\w.$])~/'),
    re.compile(r'(?<![A-Za-z])[A-Za-z]:\\\\?[A-Za-z0-9_]'),
]
# 凭据形态：只认结构特征，不依赖任何组织专有词。
CREDENTIAL = [
    re.compile(r'-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}', re.I),
    re.compile(r'(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])', re.I),
    re.compile(r'(?<![A-Za-z0-9_])(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}', re.I),
    re.compile(r'(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}', re.I),
    re.compile(r'(?:api[_-]?key|secret|passwd|password|token)["\']?\s*[:=]\s*["\']?[A-Za-z0-9/+=_.-]{16,}', re.I),
]
ALLOW_HEAD = re.compile(r'出处|许可|来源')
WHOLE_OK = {'SOURCES.md'}
CARD_LINK_RE = re.compile(r'\[([^\]\n]+)\]\(([^)\s]+beiming/cards/[^)\s]+/card\.json)(?:#[^)\s]*)?\)')
PLACEHOLDER_CLAIM_RE = re.compile(r'待建|占位卡|只读过|尚未接入渲染')
CLAUSE_SPLIT_RE = re.compile(r'[；;。|]')

SCAN_SUFFIXES = ('.md', '.json')
PRUNE_DIRS = {'.git', 'node_modules'}

LAW_NAMES = ('direction', 'motion', 'performance', 'screening')
LAW_IDS = tuple(f'beiming.law.{n}@v1' for n in LAW_NAMES)
LAW_MAX_LINES = 120
CATALOG_NAME = 'exemplars.catalog.json'
CATALOG_SCHEMA = 'beiming.directing.exemplars@v1'
CATALOG_ENTRY_KEYS = {'id', 'law_id', 'craft', 'grade', 'title', 'ref', 'why'}
CATALOG_GRADES = {'gate-backed', 'template', 'craft-guide'}
KEBAB_RE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*$')
SCHEME_RE = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*:')
MEDIA_EXT = {'.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.mjpeg', '.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg',
             '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.ico', '.exr', '.hdr', '.psd', '.glb',
             '.blend', '.fbx', '.zip', '.7z', '.tar', '.gz', '.tgz', '.wasm'}


class UsageError(Exception):
    """命令行或外部词表用法错误（退出码 2）。"""


def _norm(s: str) -> str:
    """NFKC 规范化并去掉不可见格式字符（零宽、BOM、双向控制），挡全角与零宽插入绕过。"""
    return ''.join(c for c in unicodedata.normalize('NFKC', s) if unicodedata.category(c) != 'Cf')


def _forms(s: str) -> tuple:
    n = _norm(s)
    return (s,) if n == s else (s, n)


def _safe(s: str, n: int = 100) -> str:
    return s[:n].encode('utf-8', 'backslashreplace').decode('utf-8')


def _card_levels(md_file: Path, target: str) -> list[str]:
    """解析规范文档中相对链接指向的 card.json，返回 status[].level 列表；解析不到返回空。"""
    if target.startswith('/') or re.match(r'^[A-Za-z]:', target):
        return []
    try:
        card_path = (md_file.parent / target).resolve()
        if not card_path.is_file():
            return []
        data = json.loads(card_path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return []
    statuses = data.get('status') if isinstance(data, dict) else None
    if not isinstance(statuses, list):
        return []
    return [s.get('level') for s in statuses if isinstance(s, dict) and isinstance(s.get('level'), str)]


def _stale_placeholder_problems(md_file: Path, rel: str, line_no: int, line: str) -> list[str]:
    """检查单个 card.json 链接及其紧邻子句是否将已升级卡误写为待建/只读占位。"""
    matches = list(CARD_LINK_RE.finditer(line))
    out = []
    for idx, m in enumerate(matches):
        prev_end = matches[idx - 1].end() if idx > 0 else 0
        next_start = matches[idx + 1].start() if idx + 1 < len(matches) else len(line)
        pre = CLAUSE_SPLIT_RE.split(line[prev_end:m.start()])[-1]
        post = CLAUSE_SPLIT_RE.split(line[m.end():next_start])[0]
        if not PLACEHOLDER_CLAIM_RE.search(f'{m.group(1)} {pre} {post}'):
            continue
        levels = _card_levels(md_file, m.group(2))
        if levels and any(lv != 'read' for lv in levels):
            shown = '/'.join(dict.fromkeys(levels))
            out.append(f'过期占位描述：{rel}:{line_no}: {m.group(2)} 真实状态已达 {shown}，不得继续标为待建/只读占位')
    return out


def parse_extra_terms(text: str) -> list[str]:
    """词表文本 -> 词列表：换行或逗号分隔，空项与 # 注释行忽略。"""
    terms = []
    for raw in re.split(r'[\n,]', text):
        t = raw.strip()
        if t and not t.startswith('#'):
            terms.append(t)
    return terms


def load_extra_terms(cli_file=None) -> list[str]:
    """读仓外禁用词文件；指定了文件却读不了，按用法错误处理（不静默放过）。"""
    if not cli_file:
        return []
    try:
        return parse_extra_terms(Path(cli_file).read_bytes().decode('utf-8'))
    except (OSError, UnicodeDecodeError) as e:
        raise UsageError(f'禁用词文件不可读或不是 UTF-8：{cli_file}: {e}')


def _compile_extra(terms) -> list:
    return [re.compile(re.escape(_norm(t)), re.I) for t in terms if _norm(t).strip()]


_UNICODE_ESC_RE = re.compile(
    r'\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][cdefCDEF][0-9a-fA-F]{2})'
    r'|\\u\{([0-9a-fA-F]{1,6})\}'
    r'|\\u([0-9a-fA-F]{4})'
    r'|\\U([0-9a-fA-F]{8})'
    r'|\\x([0-9a-fA-F]{2})'
    r'|\\(["\\/bfnrt])'
)
_JSON_ESC_MAP = {'"': '"', '\\': '\\', '/': '/', 'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t'}


def _decode_escapes(s: str) -> str:
    """解码 JSON / unicode-escape 转义（含 UTF-16 代理对），仅用于脱敏判定。"""
    def repl(m):
        if m.group(1) is not None:
            hi, lo = int(m.group(1), 16), int(m.group(2), 16)
            return chr(0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00))
        for grp in (m.group(3), m.group(4), m.group(5), m.group(6)):
            if grp is not None:
                cp = int(grp, 16)
                return chr(cp) if cp <= 0x10FFFF else m.group(0)
        return _JSON_ESC_MAP[m.group(7)]

    out = _UNICODE_ESC_RE.sub(repl, s)
    return _UNICODE_ESC_RE.sub(repl, out) if '\\' in out else out


def _redact_forms(s: str) -> tuple:
    if '\\' not in s:
        return _forms(s)
    return tuple(dict.fromkeys((*_forms(s), *_forms(_decode_escapes(s)))))


def _hits(patterns, forms) -> list:
    return [p for p in patterns if any(p.search(f) for f in forms)]


def _excerpt(line: str, extra: list, n: int = 100) -> str:
    """诊断里的行摘录：该行含仓外禁用词（含全角、零宽与 \\u 转义变形）时整段隐去，其余内置命中照常报位置与类别。"""
    if extra and _hits(extra, _redact_forms(line)):
        return '〔该行含仓外禁用词，摘录已隐去〕'
    return _safe(line, n)


def _line_problems(line: str, loc: str, third_applies: bool, extra: list) -> list[tuple]:
    """单行文本过全套中立红线，返回 [(去重键, 消息)]。"""
    forms = _forms(line)
    shown, shown_short = _excerpt(line, extra), _excerpt(line, extra, 40)
    out = [(('banned', p.pattern), f'禁用名 {p.pattern!r}：{loc}: {shown}') for p in _hits(BANNED, forms)]
    if third_applies:
        for p in _hits(THIRD, forms)[:1]:
            out.append((('third', p.pattern), f'库名出现在出处段之外 {p.pattern!r}：{loc}: {shown}'))
    for p in _hits(ABS_PATH, forms)[:1]:
        out.append((('abs', p.pattern), f'本机绝对路径 {p.pattern!r}：{loc}: {shown}'))
    for p in _hits(CREDENTIAL, forms)[:1]:
        out.append((('cred', p.pattern), f'疑似凭据 {p.pattern!r}：{loc}: {shown_short}'))
    for p in _hits(extra, forms)[:1]:
        out.append((('extra', extra.index(p)), f'仓外禁用词命中（第 {extra.index(p) + 1} 项）：{loc}'))
    return out


def _scrub(msg: str, extra: list) -> str:
    """所有诊断出口统一脱敏：仓外禁用词不回显。原文命中就地打码；只在规范化或转义形态里命中（全角、零宽插入、\\u 转义）则整条隐去。"""
    for p in extra:
        msg = p.sub('***', msg)
    if _hits(extra, _redact_forms(msg)):
        return '诊断含仓外禁用词的变形写法，整条已隐去（请按该文件与行号人工核对）'
    return msg


def _json_strings(obj, path='$'):
    """递归产出解码后的全部字符串（键与值），带 JSON 路径。"""
    if isinstance(obj, str):
        yield path, obj
    elif isinstance(obj, dict):
        for k, v in obj.items():
            yield f'{path}.<key>', str(k)
            yield from _json_strings(v, f'{path}.{k}')
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from _json_strings(v, f'{path}[{i}]')


def _line_count(text: str) -> int:
    """与 wc -l 一致：按换行符计数，末行无换行也算一行。"""
    return text.count('\n') + (0 if text.endswith('\n') or not text else 1)


def _is_regular(path) -> bool:
    return stat.S_ISREG(os.stat(path).st_mode)


def _symlink_problem(link, rel: str, root_real: str):
    """软链必须能解析到扫描根之内；悬空与逃逸都是错误。不是软链返回 None。"""
    if not os.path.islink(link):
        return None
    if not os.path.exists(link):
        return f'悬空软链：{rel}'
    real = os.path.realpath(link)
    try:
        inside = os.path.commonpath([real, root_real]) == root_real
    except ValueError:
        inside = False
    return None if inside else f'软链逃出扫描根：{rel}'


def _walk(root: Path, problems: list):
    """fail-closed 遍历：返回 (全部目录, 全部文件)；不可读目录与问题软链进 problems。"""
    root_real = os.path.realpath(root)

    def rel_of(p) -> str:
        try:
            return Path(p).relative_to(root).as_posix() or '.'
        except ValueError:
            return _safe(str(p))

    def on_error(err):
        problems.append(f'目录不可读：{rel_of(getattr(err, "filename", None) or root)}: {err.strerror or err}')

    dirs, files = [root], []
    for dirpath, dirnames, filenames in os.walk(root, onerror=on_error, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in PRUNE_DIRS)
        base = Path(dirpath)
        for name in dirnames:
            p = base / name
            if os.path.islink(p):  # 不跟随目录软链，其内容不会被扫到，所以一律当问题
                problems.append(_symlink_problem(p, rel_of(p), root_real) or f'目录软链不被跟随，请改用真实目录：{rel_of(p)}')
            else:
                dirs.append(p)
        for name in sorted(filenames):
            p = base / name
            bad = _symlink_problem(p, rel_of(p), root_real)
            if bad:
                problems.append(bad)
            else:
                files.append(p)
    return dirs, files


def _directing_roots(root: Path, dirs: list, require: bool) -> set:
    found = set()
    if require or root.name == 'directing':
        found.add(root)
    for d in dirs:
        if d.name.lower() == 'laws' or os.path.lexists(d / CATALOG_NAME):
            found.add(d.parent if d.name.lower() == 'laws' else d)
        if d.name == 'directing' and d.parent.name == 'routes':
            found.add(d)
    return found


def _find_repo_root(start: Path):
    for d in [start, *start.parents]:
        if (d / '.git').exists() or (d / 'package.json').is_file():
            return d
    return None


def _law_problems(d: Path, texts: dict) -> list[str]:
    laws = d / 'laws'
    if not laws.is_dir():
        return ['法则缺失：laws/ 目录不存在']
    out = []
    for name, law_id in zip(LAW_NAMES, LAW_IDS):
        f = laws / f'{name}.md'
        if not os.path.lexists(f):
            out.append(f'法则缺失：laws/{name}.md')
        elif f in texts:
            if law_id not in texts[f]:
                out.append(f'法则缺 ID：laws/{name}.md 未出现 {law_id}')
        elif not os.path.isfile(f):  # 同名目录、悬空链接之类：路径在，但没有可读的法则正文
            out.append(f'法则必须是常规文件：laws/{name}.md')
    for f, text in texts.items():
        if laws in f.parents and f.suffix.lower() == '.md':
            n = _line_count(text)
            if n > LAW_MAX_LINES:
                out.append(f'法则超长：laws/{f.relative_to(laws).as_posix()} 共 {n} 行，上限 {LAW_MAX_LINES} 行')
    return out


def _ref_problems(ref: str) -> list[str]:
    """ref 必须是干净的仓内相对路径；这里只看字面，存在性另查。"""
    n = _norm(ref)
    out = []
    if any(c.isspace() or unicodedata.category(c) in ('Cc', 'Cf') for c in ref):
        out.append('含空白或控制字符')
    if '\\' in n:
        out.append('含反斜杠（UNC 或 Windows 路径）')
    if SCHEME_RE.match(n):
        out.append('带协议或盘符')
    if n.startswith(('/', '~')):
        out.append('不是相对路径')
    if re.search(r'[?#]', n):
        out.append('带查询串或片段')
    if any(p in ('', '.', '..') for p in n.split('/')):
        out.append('含空段、. 或 ..')
    core = re.split(r'[?#]', n.strip())[0].strip()
    if Path(core).suffix.lower() in MEDIA_EXT:
        out.append('指向媒体或二进制文件')
    return out


def _ref_target_problem(repo_root: Path, ref: str):
    target = repo_root / ref
    if not os.path.lexists(target):
        return '仓内不存在'
    real = os.path.realpath(target)
    repo_real = os.path.realpath(repo_root)
    try:
        inside = os.path.commonpath([real, repo_real]) == repo_real
    except ValueError:
        inside = False
    if not inside:
        return '软链逃出仓根'
    return None if os.path.isfile(real) else '不是常规文件'


def _catalog_problems(d: Path, texts: dict, repo_root) -> list[str]:
    f = d / CATALOG_NAME
    if not os.path.lexists(f):
        return [f'范例索引缺失：{CATALOG_NAME}']
    if f not in texts:
        return [] if os.path.isfile(f) else [f'范例索引必须是常规文件：{CATALOG_NAME}']  # 能读却没读到的，扫描阶段已报
    try:
        data = json.loads(texts[f])
    except ValueError as e:
        return [f'范例索引不是合法 JSON：{CATALOG_NAME}: {e}']
    if not isinstance(data, dict):
        return [f'范例索引顶层必须是对象：{CATALOG_NAME}']
    out = []
    if repo_root is None:
        out.append(f'无法定位仓根，范例索引的 ref 无法核验（向上找不到 .git 或 package.json，请用 --repo-root）：{CATALOG_NAME}')
    if data.get('schema') != CATALOG_SCHEMA:
        out.append(f'范例索引 schema 必须为 {CATALOG_SCHEMA}：{CATALOG_NAME}')
    if data.get('license') != 'MIT':
        out.append(f'范例索引 license 必须为 MIT：{CATALOG_NAME}')
    entries = data.get('entries')
    if not isinstance(entries, list) or not entries:
        return out + [f'范例索引 entries 必须是非空数组：{CATALOG_NAME}']
    seen, covered = set(), set()
    for i, e in enumerate(entries):
        where = f'{CATALOG_NAME}: entries[{i}]'
        if not isinstance(e, dict):
            out.append(f'范例条目必须是对象：{where}')
            continue
        if set(e) != CATALOG_ENTRY_KEYS:
            out.append(f'范例条目字段必须恰为 {sorted(CATALOG_ENTRY_KEYS)}：{where}')
            continue
        if not all(isinstance(e[k], str) and e[k].strip() for k in CATALOG_ENTRY_KEYS):
            out.append(f'范例条目字段必须是非空字符串：{where}')
            continue
        if not KEBAB_RE.match(e['id']) or e['id'] in seen:
            out.append(f'范例 id 必须是唯一的 kebab-case：{where} id={_safe(e["id"])!r}')
        seen.add(e['id'])
        if e['law_id'] not in LAW_IDS:
            out.append(f'范例 law_id 非法：{where} law_id={_safe(e["law_id"])!r}')
        else:
            covered.add(e['law_id'])
        if e['grade'] not in CATALOG_GRADES:
            out.append(f'范例 grade 非法：{where} grade={_safe(e["grade"])!r}')
        bad_ref = _ref_problems(e['ref'])
        for why in bad_ref:
            out.append(f'范例 ref 非法（{why}）：{where} ref={_safe(e["ref"])!r}')
        if not bad_ref and repo_root is not None:
            why = _ref_target_problem(repo_root, e['ref'])
            if why:
                out.append(f'范例 ref 无效（{why}）：{where} ref={_safe(e["ref"])!r}')
    for law_id in LAW_IDS:
        if law_id not in covered:
            out.append(f'范例索引没有覆盖 {law_id}：{CATALOG_NAME}')
    return out


def scan(root, repo_root=None, extra_terms=(), require_open_core=False):
    root = Path(os.path.abspath(root))
    if not root.exists():
        raise FileNotFoundError(f'目录不存在：{root}')
    if not root.is_dir():
        raise NotADirectoryError(f'不是目录：{root}')
    if root.name.lower() == 'laws':
        root = root.parent  # 直传 laws/ 时按所属导演目录整体检查
    extra = _compile_extra(extra_terms)
    problems, notes, texts = [], [], {}
    dirs, files = _walk(root, problems)
    directing = _directing_roots(root, dirs, require_open_core)

    def strict_scope(f: Path) -> bool:
        if f.name.lower() == CATALOG_NAME and f.parent in directing:
            return True
        return any(p.name.lower() == 'laws' and p.parent in directing for p in f.parents)

    checked = 0
    for f in files:
        if f.suffix.lower() not in SCAN_SUFFIXES:
            continue
        checked += 1
        rel = f.relative_to(root).as_posix()
        try:
            if not _is_regular(f):
                problems.append(f'不是常规文件，拒绝读取：{rel}')
                continue
            text = f.read_bytes().decode('utf-8')
        except UnicodeDecodeError as e:
            problems.append(f'文件不是合法 UTF-8：{rel}: {e.reason}')
            continue
        except OSError as e:
            problems.append(f'文件不可读：{rel}: {e.strerror or e}')
            continue
        texts[f] = text
        is_md = f.suffix.lower() == '.md'
        whole_ok = f.name in WHOLE_OK
        strict = strict_scope(f)
        heading, in_code, raw_keys = '', False, set()
        for i, line in enumerate(text.split('\n'), 1):
            if line.lstrip().startswith('```'):
                in_code = not in_code
            elif not in_code and is_md and re.match(r'#{1,6} ', line):
                heading = line
            third = strict or (not whole_ok and not ALLOW_HEAD.search(heading))
            for key, msg in _line_problems(line, f'{rel}:{i}', third, extra):
                raw_keys.add(key)
                problems.append(msg)
            if not in_code and is_md:
                problems.extend(_stale_placeholder_problems(f, rel, i, line))
            if 'RAEA' in line and not whole_ok and not ALLOW_HEAD.search(heading):
                notes.append(f'（核对）RAEA：{rel}:{i} [{heading[:30]}]: {_excerpt(line, extra)}')
        if not is_md:
            try:
                decoded = json.loads(text)
            except ValueError as e:
                problems.append(f'JSON 解析失败：{rel}: {e}')
                continue
            for path, s in _json_strings(decoded):
                for line in s.split('\n'):
                    for key, msg in _line_problems(line, f'{rel} {path}', strict or not whole_ok, extra):
                        if key not in raw_keys:
                            raw_keys.add(key)
                            problems.append(msg)
    if checked == 0:
        problems.append('没有任何 .md / .json 可检文件（空目录按失败处理）')
    for d in sorted(directing):
        rel_d = d.relative_to(root).as_posix() if d != root else '.'
        root_for_refs = Path(repo_root) if repo_root else _find_repo_root(d)
        for msg in _law_problems(d, texts) + _catalog_problems(d, texts, root_for_refs):
            problems.append(msg if rel_d == '.' else f'{rel_d}: {msg}')
    if extra:
        problems = [_scrub(m, extra) for m in problems]
        notes = [_scrub(m, extra) for m in notes]
    return problems, notes


def _write_fixture(base: Path) -> None:
    """最小合规的导演目录：四本法则、范例索引，以及索引引用的仓内文件（base 同时充当仓根）。"""
    (base / 'laws').mkdir(parents=True, exist_ok=True)
    (base / 'tools').mkdir(exist_ok=True)
    for name, law_id in zip(LAW_NAMES, LAW_IDS):
        (base / 'laws' / f'{name}.md').write_text(f'# 法则\n\nID：`{law_id}`\n', encoding='utf-8')
        (base / 'tools' / f'{name}.mjs').write_text('export {};\n', encoding='utf-8')
    entries = [
        {'id': f'ex-{n}', 'law_id': i, 'craft': '示例', 'grade': 'template', 'title': '示例', 'ref': f'tools/{n}.mjs', 'why': '示例'}
        for n, i in zip(LAW_NAMES, LAW_IDS)
    ]
    doc = {'schema': CATALOG_SCHEMA, 'license': 'MIT', 'entries': entries}
    (base / CATALOG_NAME).write_text(json.dumps(doc, ensure_ascii=False), encoding='utf-8')


def _law_text(law_id: str, total_lines: int) -> str:
    return f'ID：`{law_id}`\n' + '行\n' * (total_lines - 1)


def _open_core_self_test() -> int:
    bad = 0
    synthetic_term = '虚构合成词甲乙'

    def build(mutate=None):
        t = tempfile.TemporaryDirectory()
        base = Path(t.name)
        _write_fixture(base)
        if mutate:
            mutate(base)
        return t, base

    def verdict(base, **kw):
        return scan(base, repo_root=base, **kw)[0]

    t, base = build()
    with t:
        if verdict(base):
            print('自测失败：合规的法则与范例索引不应报错：' + '; '.join(verdict(base)))
            bad += 1

    def expect(label, mutate, red=True, **kw):
        nonlocal bad
        t, base = build(mutate)
        with t:
            got = bool(verdict(base, **kw))
        if got != red:
            print(f'自测失败：{label} 应当{"报错却没有报" if red else "通过却报了"}')
            bad += 1

    def put(rel, text):
        return lambda b: (b / rel).write_text(text, encoding='utf-8')

    def append(rel, text):
        return lambda b: (b / rel).write_text((b / rel).read_text(encoding='utf-8') + text, encoding='utf-8')

    expect('法则恰 120 行', put('laws/motion.md', _law_text(LAW_IDS[1], 120)), red=False)
    expect('法则 121 行', put('laws/motion.md', _law_text(LAW_IDS[1], 121)))
    expect('laws 子目录里的法则 121 行', lambda b: (b / 'laws' / 'sub').mkdir() or (b / 'laws' / 'sub' / 'x.md').write_text('行\n' * 121, encoding='utf-8'))
    expect('法则缺 ID', put('laws/screening.md', '# 法则\n'))
    expect('缺一本法则', lambda b: (b / 'laws' / 'direction.md').unlink())
    expect('缺范例索引', lambda b: (b / CATALOG_NAME).unlink())
    expect('法则被同名目录替换', lambda b: ((b / 'laws' / 'motion.md').unlink(), (b / 'laws' / 'motion.md').mkdir()))
    expect('范例索引被同名目录替换', lambda b: ((b / CATALOG_NAME).unlink(), (b / CATALOG_NAME).mkdir()))
    expect('出处段里的排除素材名', append('laws/direction.md', '\n# 出处与许可\nApple Keynote\n'))
    expect('小写混写的 Sora', append('laws/motion.md', '\nopenai SORA\n'))
    expect('JSON 转义绕过', put('laws/meta.json', '{"note":"\\u0041pple Keynote"}'))
    expect('仓外词表命中', append('laws/performance.md', f'\n{synthetic_term}\n'), extra_terms=[synthetic_term])
    expect('仓外词表命中（JSON 转义）', lambda b: (b / 'laws' / 'meta.json').write_text(
        json.dumps({'k': synthetic_term}), encoding='utf-8'), extra_terms=[synthetic_term])
    expect('索引非法 law_id', lambda b: (b / CATALOG_NAME).write_text(
        (b / CATALOG_NAME).read_text(encoding='utf-8').replace('beiming.law.motion@v1', 'beiming.law.nope@v1'), encoding='utf-8'))
    expect('索引 ref 带查询串', lambda b: (b / CATALOG_NAME).write_text(
        (b / CATALOG_NAME).read_text(encoding='utf-8').replace('tools/motion.mjs', 'tools/motion.mjs?x=1'), encoding='utf-8'))
    expect('索引 ref 不存在', lambda b: (b / 'tools' / 'motion.mjs').unlink())
    expect('非法 UTF-8', lambda b: (b / 'laws' / 'bad.md').write_bytes(b'\xff\xfe\x00bad'))
    t, base = build(append('laws/motion.md', f'\nUTS {synthetic_term}\n'))
    with t:
        shown = '\n'.join(verdict(base, extra_terms=[synthetic_term]))
        if '禁用名' not in shown or synthetic_term in shown:
            print('自测失败：同行内置命中的诊断不得回显仓外禁用词')
            bad += 1
    t, base = build(put('laws/meta.json', json.dumps({'note': f'UTS {synthetic_term}'})))
    with t:
        shown = '\n'.join(verdict(base, extra_terms=[synthetic_term]))
        if '禁用名' not in shown or synthetic_term in shown or '\\u' in shown:
            print('自测失败：JSON 同行内置命中的诊断不得回显仓外禁用词或其 \\u 转义')
            bad += 1
    return bad


def self_test() -> int:
    cases = {
        'banned_cn.md': '# 正文\n苔藓巨人\n',
        'banned_en.md': '# 正文\nthe MOSS KEEPER look\n',
        'banned_uts.md': '# 正文\n用 UTS 做\n',
        'banned_rokid.md': '# 正文\nrokid 眼镜\n',
        'banned_leqi.md': '# 正文\n乐奇眼镜\n',
        'third_case.md': '# 正文\nOpuscar 风格库\n',
        'third_lab.md': '# 正文\n署名 Lemo Lab\n',
        'third_code_heading.md': '# 正文\n```sh\n# 来源\nlemo-opuscar\n```\n',
        'third_author.md': '# 正文\n作者 肖雄\n',
        'abs_users.md': '# 出处与许可\n/Users/someone/x\n',
        'abs_tmp_readme/README.md': '# 出处与许可\n见 /private/tmp/x\n',
        'abs_home.md': '# 正文\n~/Desktop/x\n',
        'abs_win.md': '# 正文\nD:\\work\\x\n',
        'abs_upper.md': '# 正文\n/HOME/someone/x\n',
        'cred_key.md': '# 正文\n' + '-' * 5 + 'BEGIN RSA PRIVATE KEY' + '-' * 5 + '\n',
        'zero_width.md': '# 正文\nOpus\u200bcar\n',
        'json_escape.json': '{"a": "\\u002fhome\\u002fsomeone"}\n',
    }
    clean = {
        'ok_source_section.md': '# 出处与许可\n`$甲` = `cases/vendor/lemo-opuscar`（MIT，LemoLab）\n',
        'ok_outside.md': '# 正文\nOUTSIDE 与 outputs 不应被当成禁用词\n`$甲/DIRECTOR.md §3`\n',
    }
    bad = 0
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        for name, text in {**cases, **clean}.items():
            sub = base / name.replace('/', '_dir/', 1) if '/' in name else base / name
            sub.parent.mkdir(parents=True, exist_ok=True)
            sub.write_text(text, encoding='utf-8')
        problems, _ = scan(base)
        hit = '\n'.join(problems)
        for name in cases:
            key = name.split('/')[-1] if '/' in name else name
            if key not in hit:
                print(f'自测失败：{name} 应当报错却没有报')
                bad += 1
        for name in clean:
            if name in hit:
                print(f'自测失败：{name} 不应报错却报了')
                bad += 1

        cards = base / 'beiming' / 'cards'
        (cards / 'repro').mkdir(parents=True)
        (cards / 'readonly').mkdir(parents=True)
        (cards / 'repro' / 'card.json').write_text(json.dumps({'status': [{'level': 'reproduced'}]}), encoding='utf-8')
        (cards / 'readonly' / 'card.json').write_text(json.dumps({'status': [{'level': 'read'}]}), encoding='utf-8')
        docs = base / 'routes'
        docs.mkdir()
        (docs / 'stale.md').write_text(
            '# 正文\n- 待建（占位卡：[已复现](../beiming/cards/repro/card.json)）\n',
            encoding='utf-8',
        )
        (docs / 'fresh.md').write_text(
            '# 正文\n已接入双端[已复现](../beiming/cards/repro/card.json)；真正未接入的有（[占位卡](../beiming/cards/readonly/card.json)，只读过）\n',
            encoding='utf-8',
        )
        card_problems, _ = scan(docs)
        card_hit = '\n'.join(card_problems)
        if 'stale.md' not in card_hit:
            print('自测失败：stale.md 的过期占位卡应当报错却没有报')
            bad += 1
        if 'fresh.md' in card_hit:
            print('自测失败：fresh.md 的有效描述不应报错却报了')
            bad += 1
    with tempfile.TemporaryDirectory() as tmp:
        if not scan(tmp)[0]:
            print('自测失败：空目录应当报错却没有报')
            bad += 1
    bad += _open_core_self_test()
    print('自测', '通过' if not bad else f'失败 {bad} 项')
    return 1 if bad else 0


_OPTION_VALUES = ('--repo-root', '--extra-forbidden-file')


def _parse_args(args: list):
    opts = {'--repo-root': None, '--extra-forbidden-file': None}
    require, positional, i = False, [], 0
    while i < len(args):
        a = args[i]
        name, eq, val = a.partition('=')
        if name in _OPTION_VALUES:
            if not eq:
                if i + 1 >= len(args) or args[i + 1].startswith('-'):
                    raise UsageError(f'用法错误：选项 {name} 需要一个值（加 --help 看用法）')
                i += 1
                val = args[i]
            opts[name] = val
        elif a == '--require-open-core':
            require = True
        elif a.startswith('-'):
            raise UsageError(f'用法错误：不认识的选项 {a}（加 --help 看用法）')
        else:
            positional.append(a)
        i += 1
    if len(positional) > 1:
        raise UsageError(f'用法错误：多余的参数 {" ".join(positional[1:])}（加 --help 看用法）')
    return positional, opts, require


def main() -> int:
    args = sys.argv[1:]
    if any(a in ('-h', '--help') for a in args):
        print(__doc__.strip())
        return 0
    if '--self-test' in args:
        if args != ['--self-test']:
            print('用法错误：--self-test 不接受额外参数（加 --help 看用法）', file=sys.stderr)
            return 2
        return self_test()
    try:
        positional, opts, require = _parse_args(args)
        extra = load_extra_terms(opts['--extra-forbidden-file'])
    except UsageError as e:
        print(e, file=sys.stderr)
        return 2
    target = positional[0] if positional else '.'
    root = Path(target).resolve()
    if not root.is_dir():
        print(f'用法错误：规范目录不存在或不是目录：{target}', file=sys.stderr)
        return 2
    repo_root = opts['--repo-root']
    if repo_root is not None and not Path(repo_root).is_dir():
        print(f'用法错误：--repo-root 不是目录：{repo_root}', file=sys.stderr)
        return 2
    problems, notes = scan(root, repo_root=repo_root, extra_terms=extra, require_open_core=require)
    for line in problems + notes:
        print(line)
    print('问题数', len(problems))
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
