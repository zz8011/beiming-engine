#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""通用 BYO（Bring Your Own）音效库配置、扫盘建 FTS5 索引、检索与本地解析 CLI。

用法（Python 一律经仓库入口，或 beiming audio sfx <子命令>）：
  node tools/env/py.mjs tools/sfx_library.py init-config [--root name=path[:license]] [--config <sfx.json>] [--cache-dir <dir>] [--force] [--json]
      初始化或更新 BYO 配置文件（默认 ~/.config/beiming/sfx.json）
  node tools/env/py.mjs tools/sfx_library.py scan [--config <sfx.json>] [--root <path> ...] [--license byo-commercial] [--full] [--ffprobe] [--json]
      递归扫描本地/内网共享盘目录，自动构建或增量更新本地 SQLite FTS5 索引
  node tools/env/py.mjs tools/sfx_library.py status [--config <sfx.json>] [--cache-dir <dir>] [--json]
      查看 BYO 根目录可达状态与本地 FTS5 索引统计
  node tools/env/py.mjs tools/sfx_library.py search "金属 机关" [--role oneshot] [--norm-cat mechanical] [--source-root <name>] [--license <lic>] [--dur-max 3] [--group-variants] [--limit 10] [--json]
      中英关键词 + 归一化大类/用途/时长/变体聚类检索（本地 SQLite FTS5 加速；无外库时优雅返回空结果）
  node tools/env/py.mjs tools/sfx_library.py info <id_or_path> [--json]
      查单条完整元数据、同组变体与本地可用状态
  node tools/env/py.mjs tools/sfx_library.py fetch <id_or_path ...> [--from-film <sfx.json>] [--copy-to-cache] [--json]
      从已配置的本地/共享盘解析单条或整片依赖（可选复制到本机缓存目录；零外网请求）
  node tools/env/py.mjs tools/sfx_library.py manifest [--build] [--json]
      查看或重生成通用 BYO 总地图（beiming.sfx-manifest/2）
  node tools/env/py.mjs tools/sfx_library.py index --csv <音效库总目录.csv> --out <索引路径> [--defects <瑕疵清单.txt>] [--manifest <总地图路径>]
      离线兼容工具：从旧式总目录 CSV 导出 JSONL 索引（勿提交进公仓）
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from engine.audio import sfx_library  # noqa: E402
from engine.audio._cli import ArgumentParser, CliError, rel, run, sha256_file  # noqa: E402


def _parse_root_arg(spec: str, idx: int, default_license: str) -> dict:
    """解析 CLI --root 参数：支持 `path`、`name=path`、`name=path|license`（兼容 Windows 盘符 Z:\\... 与 UNC）。"""
    text = str(spec or '').strip()
    if not text:
        raise CliError('usage.bad-root', '--root 不能为空')
    lic = default_license
    if '|' in text:
        text, lic_part = text.rsplit('|', 1)
        lic = lic_part.strip() or default_license
    if '=' in text:
        name, path_part = text.split('=', 1)
        name = name.strip()
        path_part = path_part.strip()
    else:
        path_part = text
        base = Path(path_part.rstrip('/\\')).name
        name = base if base and base not in ('.', '..') else f'root_{idx + 1}'
    try:
        return sfx_library.validate_root_entry({
            'name': name,
            'path': path_part,
            'license': lic,
            'weight': 1.0,
        }, idx)
    except sfx_library.SfxConfigError as e:
        raise CliError('contract.bad-config', str(e)) from None


def _parser():
    p = ArgumentParser(prog='sfx_library', description='通用 BYO 本地/共享盘音效库扫盘、FTS5 索引、检索与解析')
    sub = p.add_subparsers(dest='command', required=True)

    def add_sub(name, **kwargs):
        sp = sub.add_parser(name, add_globals=False, **kwargs)
        sp.add_argument('--json', action='store_true', default=argparse.SUPPRESS,
                        help='stdout 只输出一个 JSON 对象（字段见 docs/CLI.md），日志走 stderr')
        sp.add_argument('--quiet', action='store_true', default=argparse.SUPPRESS,
                        help='不打印进度日志（警告和错误照常打印到 stderr）')
        return sp

    pic = add_sub('init-config', help='初始化或更新 BYO 配置文件（~/.config/beiming/sfx.json）')
    pic.add_argument('--config', help='配置文件路径（默认 BEIMING_SFX_CONFIG 或 ~/.config/beiming/sfx.json）')
    pic.add_argument('--root', action='append', dest='roots', default=[],
                     help='添加根目录：path、name=path 或 name=path|license（可多次指定）')
    pic.add_argument('--license', default=sfx_library.RIGHTS_STATUS,
                     choices=sorted(sfx_library.ALLOWED_LICENSES),
                     help='未显式声明时的默认许可类型')
    pic.add_argument('--cache-dir', help='本地缓存与 FTS5 索引目录')
    pic.add_argument('--force', action='store_true', help='允许覆盖已有配置文件')

    psc = add_sub('scan', help='递归扫描本地/共享盘目录，构建或增量更新本地 SQLite FTS5 索引')
    psc.add_argument('--config', help='配置文件路径（默认 BEIMING_SFX_CONFIG 或 ~/.config/beiming/sfx.json）')
    psc.add_argument('--root', action='append', dest='roots', default=[],
                     help='直接指定要扫描的目录：path、name=path 或 name=path|license（可多次指定）')
    psc.add_argument('--license', default=sfx_library.RIGHTS_STATUS,
                     choices=sorted(sfx_library.ALLOWED_LICENSES),
                     help='搭配 --root 使用的默认许可类型')
    psc.add_argument('--cache-dir', help='本地缓存与 FTS5 数据库目录（默认 BEIMING_SFX_CACHE 或 ~/.cache/beiming/sfx）')
    psc.add_argument('--full', action='store_true', help='禁用增量模式，全量重建 FTS5 数据库')
    psc.add_argument('--ffprobe', action='store_true', help='对 MP3/OGG/M4A 启用可选 ffprobe 元数据探测')
    psc.add_argument('--no-prune', action='store_true', help='保留历史记录，不清理磁盘已删除的文件')
    psc.add_argument('--write-manifest', help='可选将本机扫描摘要写出为 manifest JSON（不建议覆盖公仓默认清单）')

    pst = add_sub('status', help='查看 BYO 音效库配置、根目录可达状态与本地 FTS5 统计')
    pst.add_argument('--config', help='配置文件路径')
    pst.add_argument('--cache-dir', help='本地缓存与 FTS5 数据库目录')

    pi = add_sub('index', help='[离线兼容] 从旧式总目录 CSV 生成 JSONL 索引与总地图')
    pi.add_argument('--csv', required=True, help='音效库总目录.csv（UTF-8 BOM）')
    pi.add_argument('--defects', help='音效库瑕疵清单.txt（坏文件打标记）')
    pi.add_argument('--out', required=True, help='索引 JSONL 输出路径（请输出到本机缓存目录，勿提交进公仓）')
    pi.add_argument('--manifest', default='', help='可选总地图输出路径（留空跳过）')

    pm = add_sub('manifest', help='查看或重建通用 BYO 总地图（manifest.json）')
    pm.add_argument('--build', action='store_true', help='从当前索引重新生成总地图并落盘')
    pm.add_argument('--index', help='指定离线 JSONL 索引文件')
    pm.add_argument('--config', help='配置文件路径')
    pm.add_argument('--cache-dir', help='本地缓存与 FTS5 目录')
    pm.add_argument('--manifest', default=str(sfx_library.MANIFEST_PATH), help='总地图路径')

    ps = add_sub('search', help='检索索引（中英关键词 + 归一化大类/用途/来源/时长过滤）')
    ps.add_argument('query', nargs='*', help='中英关键词；不给时纯过滤')
    ps.add_argument('--brand', help='品牌精确匹配')
    ps.add_argument('--sub', help='子库前缀匹配')
    ps.add_argument('--cat', help='原始分类子串匹配')
    ps.add_argument('--subcat', help='原始子分类子串匹配')
    ps.add_argument('--norm-cat', choices=sorted(sfx_library.NORM_CATEGORIES), help='归一化标准大类')
    ps.add_argument('--role', choices=sorted(sfx_library.ROLE_DESCRIPTIONS), help='用途分型（oneshot/transition/bed/sequence）')
    ps.add_argument('--source-root', help='按 BYO 根目录名称过滤')
    ps.add_argument('--license', choices=sorted(sfx_library.ALLOWED_LICENSES), help='按许可类型过滤')
    ps.add_argument('--dur-min', type=float, help='时长下限（秒）')
    ps.add_argument('--dur-max', type=float, help='时长上限（秒）')
    ps.add_argument('--limit', type=int, default=20)
    ps.add_argument('--include-defective', action='store_true', help='连带缺陷标记的条目一起检索')
    ps.add_argument('--group-variants', action='store_true', help='将同类变体（_01/_02）合并成 1 条代表返回')
    ps.add_argument('--no-fts', action='store_true', help='禁用 SQLite FTS5 查询，强制内存扫描')
    ps.add_argument('--index', help='指定离线 JSONL 索引文件')
    ps.add_argument('--config', help='配置文件路径')
    ps.add_argument('--cache-dir', help='本地缓存与 FTS5 数据库目录')

    pn = add_sub('info', help='查单条音效详情与同组变体')
    pn.add_argument('target', help='短 ID（如 sfx_...）或库内相对路径')
    pn.add_argument('--index', help='指定离线 JSONL 索引文件')
    pn.add_argument('--config', help='配置文件路径')
    pn.add_argument('--cache-dir', help='本地缓存与 FTS5 数据库目录')

    pf = add_sub('fetch', help='从本地/内网共享盘解析单条或整片依赖（可选复制到本机缓存，零外网请求）')
    pf.add_argument('targets', nargs='*', help='一个或多个短 ID / 相对路径')
    pf.add_argument('--from-film', help='作品 sfx.json（批量解析其中引用的全部音效）')
    pf.add_argument('--copy-to-cache', action='store_true', help='将命中的共享盘文件复制到本机缓存目录')
    pf.add_argument('--config', help='配置文件路径')
    pf.add_argument('--cache-dir', help='本地缓存目录（默认 BEIMING_SFX_CACHE 或 ~/.cache/beiming/sfx）')
    pf.add_argument('--index', help='指定离线 JSONL 索引文件')
    return p


def _load_custom_index(index_arg):
    if not index_arg:
        return None
    if not Path(index_arg).exists():
        raise CliError('env.missing-index', f'找不到 --index 指定的索引：{index_arg}', hint='请检查 --index 路径，或改用 scan 建立本地 FTS5 索引')
    return sfx_library.load_index(index_arg)


def _targets_from_film(film_sfx_path: str) -> list[str]:
    p = Path(film_sfx_path)
    if not p.exists():
        raise CliError('env.missing-file', f'找不到作品音效清单：{p}')
    obj = json.loads(p.read_text(encoding='utf-8'))
    out = []
    if isinstance(obj, list):
        for item in obj:
            if isinstance(item, str):
                out.append(item)
            elif isinstance(item, dict) and (item.get('id') or item.get('path')):
                out.append(item.get('id') or item['path'])
    elif isinstance(obj, dict):
        items = obj.get('items') or obj.get('sounds') or obj.get('sfx') or []
        if isinstance(items, dict):
            for v in items.values():
                if isinstance(v, str):
                    out.append(v)
                elif isinstance(v, dict) and (v.get('id') or v.get('path')):
                    out.append(v.get('id') or v['path'])
        elif isinstance(items, list):
            for item in items:
                if isinstance(item, str):
                    out.append(item)
                elif isinstance(item, dict) and (item.get('id') or item.get('path')):
                    out.append(item.get('id') or item['path'])
    return list(dict.fromkeys(out))


def main(args, ctx):
    if args.command == 'init-config':
        cfg_p = Path(args.config).expanduser() if args.config else sfx_library.default_config_path()
        if cfg_p.exists() and not args.force:
            raise CliError('contract.config-exists', f'配置文件已存在：{cfg_p}', hint='加 --force 覆盖，或手动编辑该文件')
        roots = [_parse_root_arg(spec, i, args.license) for i, spec in enumerate(args.roots or [])]
        try:
            written = sfx_library.write_config(roots, config_path=cfg_p, cache_dir=args.cache_dir)
        except sfx_library.SfxConfigError as e:
            raise CliError('contract.bad-config', str(e)) from None
        if not ctx.json and not ctx.quiet:
            print(f'已写出 BYO 配置文件：{written}（{len(roots)} 个根目录）')
            if not roots:
                print('提示：在 roots 数组中添加 { "name": "local", "path": "<目录>", "license": "byo-commercial" } 后运行 scan')
        return {
            'data': {
                'config_path': str(written),
                'roots': roots,
                'cache_dir': args.cache_dir,
            },
        }

    if args.command == 'scan':
        roots_override = None
        if args.roots:
            roots_override = [_parse_root_arg(spec, i, args.license) for i, spec in enumerate(args.roots)]
        try:
            res = sfx_library.scan_roots(
                roots=roots_override,
                cache_dir=args.cache_dir,
                config_path=args.config,
                incremental=not args.full,
                use_ffprobe=args.ffprobe,
                prune_missing=not args.no_prune,
            )
        except sfx_library.SfxConfigError as e:
            raise CliError('contract.bad-config', str(e)) from None

        manifest_out = None
        if args.write_manifest:
            rows = sfx_library.load_index(cache_dir=args.cache_dir, config_path=args.config)
            m = sfx_library.build_manifest(rows, roots=res['roots'])
            sfx_library.write_manifest(m, args.write_manifest)
            manifest_out = rel(args.write_manifest)
            res['manifest'] = manifest_out

        if not ctx.json and not ctx.quiet:
            print(
                f"BYO 扫盘完成：{res['total']} 条（新增 {res['added']}、更新 {res['updated']}、"
                f"未变跳过 {res['unchanged']}、清理已删 {res['removed']}、"
                f"跳过0字节 {res['skipped_zero']}、跳过损坏 {res['skipped_corrupt']}）"
            )
            print(f"本地 FTS5 数据库：{res['db_path']}")
            if res['unreachable_roots']:
                names = '、'.join(f"{r['name']}({r['path']})" for r in res['unreachable_roots'])
                print(f'提示：以下根目录当前不可达：{names}')
        return {'data': res}

    if args.command == 'status':
        try:
            st = sfx_library.library_status(cache_dir=args.cache_dir, config_path=args.config)
        except sfx_library.SfxConfigError as e:
            raise CliError('contract.bad-config', str(e)) from None
        if not ctx.json and not ctx.quiet:
            print(f"配置文件：{st['config_path']}（{'已存在' if st['config_exists'] else '未创建'}）")
            print(f"本地 FTS5：{st['db_path']}（{'就绪' if st['db_ready'] else '未建库'}，共 {st['stats']['total']} 条）")
            if st['roots']:
                for r in st['roots']:
                    flag = '可达' if r['reachable'] else '不可达'
                    print(f"  - {r['name']} [{r['license']}] ({flag}): {r['path']}")
            else:
                print('尚未配置 BYO 根目录；可用 `init-config --root local=<目录>` 初始化，或设置 BEIMING_SFX_ROOT 后运行 `scan`。')
        return {'data': st}

    if args.command == 'index':
        csv_path = Path(args.csv)
        if not csv_path.exists():
            raise CliError('env.missing-csv', f'找不到总目录 CSV：{csv_path}', hint='请检查 --csv 路径，或改用 scan 直接扫描本地音频目录')
        try:
            rows, stats = sfx_library.build_index(args.csv, args.defects)
        except sfx_library.IndexBuildError as e:
            raise CliError('contract.bad-csv', str(e), hint='修正总目录 CSV 对应行后重跑 index') from None
        size = sfx_library.write_index(rows, args.out)
        outputs = [{'path': rel(args.out), 'sha256': sha256_file(args.out)}]
        manifest_out = None
        if args.manifest:
            existing_src = None
            if Path(args.manifest).exists():
                try:
                    existing_src = sfx_library.load_manifest(args.manifest).get('source')
                except (OSError, ValueError):
                    existing_src = None
            m = sfx_library.build_manifest(rows, source=existing_src)
            sfx_library.write_manifest(m, args.manifest)
            manifest_out = rel(args.manifest)
            outputs.append({'path': manifest_out, 'sha256': sha256_file(args.manifest)})
        return {
            'data': {'rows': len(rows), 'bytes': size, 'defects': stats, 'out': rel(args.out), 'manifest': manifest_out},
            'outputs': outputs,
        }

    if args.command == 'manifest':
        mpath = Path(args.manifest)
        if args.build or not mpath.exists():
            idx = _load_custom_index(args.index)
            rows = sfx_library.load_index(cache_dir=args.cache_dir, config_path=args.config) if idx is None else idx
            existing_src = None
            if mpath.exists():
                try:
                    existing_src = sfx_library.load_manifest(mpath).get('source')
                except (OSError, ValueError):
                    existing_src = None
            m = sfx_library.build_manifest(rows, source=existing_src)
            sfx_library.write_manifest(m, mpath)
        else:
            m = sfx_library.load_manifest(mpath)
        if not ctx.json and not ctx.quiet:
            st = m['stats']
            print(f"北冥通用 BYO 音效库总地图（{st['total']} 条，有效 {st['active']}，瑕疵 {st['defective']}，根目录 {st.get('roots', 0)}）")
            print('标准大类：' + '、'.join(f"{k}({v['count']})" for k, v in m['categories'].items()))
            print('用途分型：' + '、'.join(f"{k}({v['count']})" for k, v in m['roles'].items()))
            print(f"提供方：{m['source'].get('provider', 'byo')}；配置：{m['source'].get('config_default', '~/.config/beiming/sfx.json')}")
        return {'data': m}

    if args.command == 'info':
        idx = _load_custom_index(args.index)
        item = sfx_library.info(
            args.target, index=idx, cache_dir=args.cache_dir, config_path=args.config,
        )
        if item is None:
            raise CliError('contract.not-found', f'索引里找不到：{args.target}', hint='用 search 子命令确认 id 或相对路径，或先运行 scan 刷新索引')
        if not ctx.json and not ctx.quiet:
            print(f"{item['id']}  {item['path']}  ({item['dur']:.2f}s, {item['sr']}Hz, {item['ch']}ch)")
            print(
                f"大类={item['norm_cat']}  用途={item['role']}  许可={item.get('license', item.get('rights', ''))}  "
                f"来源={item.get('source_root') or '(local)'}  变体组={item['vgroup']}（共 {len(item['variants'])} 条）"
            )
            if item.get('desc'):
                print(f"描述：{item['desc']}")
        return {'data': item}

    if args.command == 'fetch':
        idx = _load_custom_index(args.index)
        targets = list(args.targets or [])
        if args.from_film:
            targets.extend(_targets_from_film(args.from_film))
        if not targets:
            raise CliError('usage.missing-target', '请至少提供一个音效 id/path，或传 --from-film <sfx.json>')
        fetched = []
        for t in targets:
            try:
                p = sfx_library.fetch(
                    t, index=idx, cache_dir=args.cache_dir, config_path=args.config,
                    copy_to_cache=args.copy_to_cache,
                )
            except sfx_library.SfxFetchError as e:
                raise CliError('env.fetch-failed', str(e)) from None
            fetched.append({'target': t, 'local_path': p})
            if not ctx.json and not ctx.quiet:
                print(f'OK  {t} -> {p}')
        return {'data': {'fetched': fetched, 'count': len(fetched)}}

    # search
    index = _load_custom_index(args.index)
    hits = sfx_library.search(
        ' '.join(args.query) or None,
        brand=args.brand, sub=args.sub, cat=args.cat, subcat=args.subcat,
        role=args.role, norm_cat=args.norm_cat,
        source_root=args.source_root, license=args.license,
        dur_min=args.dur_min, dur_max=args.dur_max,
        include_defective=args.include_defective,
        group_variants=args.group_variants,
        limit=args.limit,
        index=index,
        index_path=args.index if index is None else None,
        cache_dir=args.cache_dir,
        config_path=args.config,
        use_fts=not args.no_fts,
    )
    r = sfx_library.root()
    if not ctx.json and not ctx.quiet:
        for h in hits:
            vtag = f" [x{h['variant_count']}]" if h.get('variant_count', 1) > 1 else ''
            src_tag = f"  @{h['source_root']}" if h.get('source_root') else ''
            print(
                f"{h['score']:>5.1f}  {h['id']}  {h['role']:<10}  {h['norm_cat']:<10}  {h['dur']:>6.2f}s  {h['path']}{vtag}{src_tag}"
                + (f"  [{h.get('desc', '')[:60]}]" if h.get('desc') else '')
            )
        if not hits and not sfx_library.available(cache_dir=args.cache_dir, config_path=args.config) and not args.index:
            print('当前尚未建立本地 BYO 音效库索引（空索引降级）。请运行 `init-config` 与 `scan` 扫描本机/内网共享盘目录。')
        else:
            print(f"{'BYO 本地/配置库' if not r else f'库根：{r}'}；共 {len(hits)} 条")
    return {'data': {'hits': hits, 'root': r}}


if __name__ == '__main__':
    raise SystemExit(run(main, _parser()))
