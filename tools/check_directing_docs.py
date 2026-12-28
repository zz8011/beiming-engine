#!/usr/bin/env python3
"""检查导演与画面规范（Markdown / JSON）的命名、路径与占位卡状态一致性纪律。

规则：
1. 禁用名：任何位置出现都报错（不区分大小写，英文按词边界）。
2. 第三方风格库名、作者名、上游组织名：只允许出现在标题含「出处」「许可」「来源」的小节里，
   或者 SOURCES.md 全文。标题只认代码块之外的 Markdown 标题行。
3. 本机绝对路径（/private/tmp/、/Users/、/home/、~/、Windows 盘符）：任何位置出现都报错，没有豁免。
4. RAEA 大写写法：只报告位置，供人工核对是否属于路径、命令或出处，不算错误。
5. 过期占位描述：链接到真实 `beiming/cards/.../card.json` 且其状态已非只读 `read`（如 `reproduced`/`measured`）时，
   同句/同括注内不得继续将其标为「待建」「占位卡」「只读过」「尚未接入渲染」。

6. 导演法则（`laws/*.md`）：四本法则必须齐全，各自不超过 120 行，且含自己的法则 ID（`beiming.law.<名>@v1`）。
7. 范例索引（`exemplars.catalog.json`）：校验 schema、法则 ID、引用路径（相对路径、不得是大媒体），每本法则至少一条。
8. 开源中立：法则与范例索引里，第三方库名、排除对比素材、商业主体与私有工具名在任何位置（含出处段）都报错。
   目录里出现 `laws/` 或 `exemplars.catalog.json` 之一，另一个缺失即报错（不静默跳过）。

用法：
    python3 tools/check_directing_docs.py <规范目录>      # 有问题时退出码 1；目录不存在或用法错误退出码 2
    python3 tools/check_directing_docs.py --self-test     # 每条规则用应当报错的样例自测
    python3 tools/check_directing_docs.py --help          # 显示本说明并退出 0

退出码：0 通过；1 发现规范问题；2 用法错误或目录不存在。
"""
import json
import re
import sys
import tempfile
from pathlib import Path

BANNED = [
    re.compile(r'苔藓巨人'),
    re.compile(r'moss[\s_-]*keeper', re.I),
    re.compile(r'(?<![A-Za-z])UTS(?![A-Za-z])'),          # 只认独立的大写词，不误报 OUTSIDE 一类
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
    re.compile(r'(?<![A-Za-z])Sora(?![A-Za-z])'),
    re.compile(r'apple[\s_-]*keynote', re.I),
]
# 开源中立红线：只对法则与范例索引生效（见 _is_open_core_file），商业主体、客户、私有工具名在任何位置都不许出现。
COMMERCIAL = [
    re.compile(r'万有戏'),
    re.compile(r'wonder[\s_-]?x', re.I),
    re.compile(r'施尔丰|美舒添|格科微'),
    re.compile(r'beiming-commercial', re.I),
    re.compile(r'fleet-media', re.I),
    re.compile(r'bot-tools\.json', re.I),
    re.compile(r'社会信用代码'),
    re.compile(r'(?<![A-Za-z])Base\s?[234](?![0-9A-Za-z])'),
]
ABS_PATH = [
    re.compile(r'/private/tmp/'),
    re.compile(r'/Users/[^/\s`]+'),
    re.compile(r'/home/[^/\s`]+'),
    re.compile(r'(?<![\w.$])~/'),
    re.compile(r'(?<![A-Za-z])[A-Za-z]:\\\\?[A-Za-z0-9_]'),
]
ALLOW_HEAD = re.compile(r'出处|许可|来源')
WHOLE_OK = {'SOURCES.md'}
CARD_LINK_RE = re.compile(r'\[([^\]\n]+)\]\(([^)\s]+beiming/cards/[^)\s]+/card\.json)(?:#[^)\s]*)?\)')
PLACEHOLDER_CLAIM_RE = re.compile(r'待建|占位卡|只读过|尚未接入渲染')
CLAUSE_SPLIT_RE = re.compile(r'[；;。|]')

LAW_NAMES = ('direction', 'motion', 'performance', 'screening')
LAW_IDS = tuple(f'beiming.law.{n}@v1' for n in LAW_NAMES)
LAW_MAX_LINES = 120
CATALOG_NAME = 'exemplars.catalog.json'
CATALOG_SCHEMA = 'beiming.directing.exemplars@v1'
CATALOG_ENTRY_KEYS = {'id', 'law_id', 'craft', 'grade', 'title', 'ref', 'why'}
CATALOG_GRADES = {'gate-backed', 'template', 'craft-guide'}
KEBAB_RE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*$')
MEDIA_EXT = {'.mp4', '.mov', '.mkv', '.webm', '.avi', '.wav', '.mp3', '.aac', '.flac', '.ogg', '.png', '.jpg', '.jpeg',
             '.gif', '.webp', '.exr', '.hdr', '.psd', '.glb', '.blend', '.fbx', '.zip'}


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


def _stale_placeholder_problems(md_file: Path, rel: Path, line_no: int, line: str) -> list[str]:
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


def _is_open_core_file(rel: Path) -> bool:
    return rel.as_posix() == CATALOG_NAME or (len(rel.parts) == 2 and rel.parts[0] == 'laws' and rel.suffix == '.md')


def _line_count(text: str) -> int:
    """与 wc -l 一致：按换行符计数，末行无换行也算一行。"""
    return text.count('\n') + (0 if text.endswith('\n') or not text else 1)


def _law_problems(root: Path) -> list[str]:
    laws = root / 'laws'
    if not laws.is_dir():
        return [f'法则缺失：{CATALOG_NAME} 存在但 laws/ 目录不存在'] if (root / CATALOG_NAME).exists() else []
    out = []
    for name, law_id in zip(LAW_NAMES, LAW_IDS):
        f = laws / f'{name}.md'
        if not f.is_file():
            out.append(f'法则缺失：laws/{name}.md')
            continue
        text = f.read_text(encoding='utf-8')
        n = _line_count(text)
        if n > LAW_MAX_LINES:
            out.append(f'法则超长：laws/{name}.md 共 {n} 行，上限 {LAW_MAX_LINES} 行')
        if law_id not in text:
            out.append(f'法则缺 ID：laws/{name}.md 未出现 {law_id}')
    return out


def _catalog_problems(root: Path) -> list[str]:
    f = root / CATALOG_NAME
    if not f.is_file():
        return [f'范例索引缺失：{CATALOG_NAME}'] if (root / 'laws').exists() else []
    try:
        data = json.loads(f.read_text(encoding='utf-8'))
    except ValueError as e:
        return [f'范例索引不是合法 JSON：{CATALOG_NAME}: {e}']
    out = []
    if not isinstance(data, dict):
        return [f'范例索引顶层必须是对象：{CATALOG_NAME}']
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
            out.append(f'范例 id 必须是唯一的 kebab-case：{where} id={e["id"]!r}')
        seen.add(e['id'])
        if e['law_id'] not in LAW_IDS:
            out.append(f'范例 law_id 非法：{where} law_id={e["law_id"]!r}')
        else:
            covered.add(e['law_id'])
        if e['grade'] not in CATALOG_GRADES:
            out.append(f'范例 grade 非法：{where} grade={e["grade"]!r}')
        ref = e['ref']
        parts = ref.replace('\\', '/').split('/')
        if ref.startswith(('/', '~')) or re.match(r'^[A-Za-z]:', ref) or '..' in parts or re.match(r'^[a-z][a-z0-9+.-]*://', ref):
            out.append(f'范例 ref 必须是仓内相对路径：{where} ref={ref!r}')
        if Path(ref).suffix.lower() in MEDIA_EXT:
            out.append(f'范例 ref 不得指向媒体或二进制文件：{where} ref={ref!r}')
    for law_id in LAW_IDS:
        if law_id not in covered:
            out.append(f'范例索引没有覆盖 {law_id}：{CATALOG_NAME}')
    return out


def scan(root: Path):
    root = Path(root)
    if not root.exists():
        raise FileNotFoundError(f'目录不存在：{root}')
    if not root.is_dir():
        raise NotADirectoryError(f'不是目录：{root}')
    problems, notes = [], []
    for f in sorted(root.rglob('*')):
        if f.suffix not in ('.md', '.json') or not f.is_file():
            continue
        rel = f.relative_to(root)
        whole_ok = rel.name in WHOLE_OK
        strict = _is_open_core_file(rel)
        heading, in_code = '', False
        for i, line in enumerate(f.read_text(encoding='utf-8').split('\n'), 1):
            if line.lstrip().startswith('```'):
                in_code = not in_code
            elif not in_code and f.suffix == '.md' and re.match(r'#{1,6} ', line):
                heading = line
            for pat in BANNED:
                if pat.search(line):
                    problems.append(f'禁用名 {pat.pattern!r}：{rel}:{i}: {line[:100]}')
            if strict:
                for pat in COMMERCIAL:
                    if pat.search(line):
                        problems.append(f'开源中立红线 {pat.pattern!r}：{rel}:{i}: {line[:100]}')
                        break
            if strict or (not whole_ok and not ALLOW_HEAD.search(heading)):
                for pat in THIRD:
                    if pat.search(line):
                        problems.append(f'库名出现在出处段之外 {pat.pattern!r}：{rel}:{i} [{heading[:40]}]: {line[:100]}')
                        break
            for pat in ABS_PATH:
                if pat.search(line):
                    problems.append(f'本机绝对路径 {pat.pattern!r}：{rel}:{i}: {line[:100]}')
                    break
            if not in_code and f.suffix == '.md':
                problems.extend(_stale_placeholder_problems(f, rel, i, line))
            if 'RAEA' in line and not whole_ok and not ALLOW_HEAD.search(heading):
                notes.append(f'（核对）RAEA：{rel}:{i} [{heading[:30]}]: {line[:100]}')
    problems.extend(_law_problems(root))
    problems.extend(_catalog_problems(root))
    return problems, notes


def write_open_core_fixture(base: Path) -> None:
    """写入一套最小合规的法则与范例索引，供自测与单元测试做变异基线。"""
    (base / 'laws').mkdir(parents=True, exist_ok=True)
    for name, law_id in zip(LAW_NAMES, LAW_IDS):
        (base / 'laws' / f'{name}.md').write_text(f'# 法则\n\nID：`{law_id}`\n', encoding='utf-8')
    entries = [
        {'id': f'ex-{n}', 'law_id': i, 'craft': '示例', 'grade': 'template', 'title': '示例', 'ref': f'tools/{n}.mjs', 'why': '示例'}
        for n, i in zip(LAW_NAMES, LAW_IDS)
    ]
    doc = {'schema': CATALOG_SCHEMA, 'license': 'MIT', 'entries': entries}
    (base / CATALOG_NAME).write_text(json.dumps(doc, ensure_ascii=False), encoding='utf-8')


def _open_core_self_test() -> int:
    bad = 0
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        write_open_core_fixture(base)
        problems, _ = scan(base)
        if problems:
            print('自测失败：合规的法则与范例索引不应报错：' + '; '.join(problems))
            bad += 1

        def expect_red(label: str, mutate) -> None:
            nonlocal bad
            with tempfile.TemporaryDirectory() as t2:
                b2 = Path(t2)
                write_open_core_fixture(b2)
                mutate(b2)
                if not scan(b2)[0]:
                    print(f'自测失败：{label} 应当报错却没有报')
                    bad += 1

        def append(rel: str, text: str):
            return lambda b: (b / rel).write_text((b / rel).read_text(encoding='utf-8') + text, encoding='utf-8')

        expect_red('法则超 120 行', append('laws/motion.md', '行\n' * LAW_MAX_LINES))
        expect_red('法则缺 ID', lambda b: (b / 'laws' / 'screening.md').write_text('# 法则\n', encoding='utf-8'))
        expect_red('缺一本法则', lambda b: (b / 'laws' / 'direction.md').unlink())
        expect_red('缺范例索引', lambda b: (b / CATALOG_NAME).unlink())
        expect_red('出处段里的排除素材名', append('laws/direction.md', '\n# 出处与许可\nApple Keynote\n'))
        expect_red('法则里的 Sora', append('laws/motion.md', '\nOpenAI Sora\n'))
        expect_red('法则里的商业名', append('laws/performance.md', '\nWonderX\n'))
        expect_red('索引里的排除素材名', lambda b: (b / CATALOG_NAME).write_text(
            (b / CATALOG_NAME).read_text(encoding='utf-8').replace('"示例"', '"Apple Keynote"', 1), encoding='utf-8'))
        expect_red('索引非法 law_id', lambda b: (b / CATALOG_NAME).write_text(
            (b / CATALOG_NAME).read_text(encoding='utf-8').replace('beiming.law.motion@v1', 'beiming.law.nope@v1'), encoding='utf-8'))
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
    bad += _open_core_self_test()
    print('自测', '通过' if not bad else f'失败 {bad} 项')
    return 1 if bad else 0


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
    if any(a.startswith('-') for a in args):
        bad = next(a for a in args if a.startswith('-'))
        print(f'用法错误：不认识的选项 {bad}（加 --help 看用法）', file=sys.stderr)
        return 2
    if len(args) > 1:
        print(f'用法错误：多余的参数 {" ".join(args[1:])}（加 --help 看用法）', file=sys.stderr)
        return 2
    target = args[0] if args else '.'
    root = Path(target).resolve()
    if not root.is_dir():
        print(f'用法错误：规范目录不存在或不是目录：{target}', file=sys.stderr)
        return 2
    problems, notes = scan(root)
    for line in problems + notes:
        print(line)
    print('问题数', len(problems))
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
