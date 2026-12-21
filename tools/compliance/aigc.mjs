#!/usr/bin/env node
// 北冥仓库 · AI 生成内容标识（决定 D11）：生成隐式标识、核对成片与底板。规范见 docs/rights/aigc.md。
//   node tools/compliance/aigc.mjs label --id <作品> [--run <run-id>] [--producer <制作方>] [--kinds visual,voice,music] [--tool <名>]…
//       打印要写进 mp4 comment 的隐式标识与对应的 ffmpeg 参数（只打印，不写文件）
//   node tools/compliance/aigc.mjs check <成片.mp4>…        核对成片的 comment 里有合规的隐式标识（只读，调用 ffprobe）
//   node tools/compliance/aigc.mjs plates [<plates.json>…]  逐张列出底板的 C2PA 与来源记录（默认 assets/plates/plates.json）
// 退出码（附录 C1）：0 通过；4 有成片缺隐式标识或标识不合规；2 用法错误；3 找不到 ffprobe 或文件；124 ffprobe 超时；1 工具自身出错。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, parseCli, runMain, wantsHelp, UsageError, EnvError, FailError } from './lib/cli.mjs';
import { exitCodeFor } from '../../core/foundation/cli.mjs';
import { REPO_ROOT } from './lib/scan.mjs';
import { EXPLICIT, implicitLabel, ffmpegMetadataArgs, readAigcMetadata, validateVideoExplicitLabel, platesProvenance } from '../../core/foundation/aigc.mjs';

class TimeoutError extends FailError {
  constructor(message, hint = '', code = 'timeout.ffprobe') {
    super(message, hint);
    this.code = code;
    this.exitCode = exitCodeFor(code);
  }
}

const HELP = `北冥仓库 · AI 生成内容标识（D11，规范见 docs/rights/aigc.md）
用法：
  node tools/compliance/aigc.mjs label --id <作品> [--run <run-id>] [--producer <制作方>] [--kinds visual,voice,music] [--tool <名>]…
  node tools/compliance/aigc.mjs check <成片.mp4>… [--explicit-label <JSON或文件>] [--strict-explicit] [--strict-single-byte] [--require-provider-code]
  node tools/compliance/aigc.mjs plates [<plates.json>…]
子命令：
  label    打印隐式标识（写进 mp4 的 comment）与 ffmpeg 参数，不写文件
  check    用 ffprobe 读取 format.tags，核对 7 键扁平 AIGC 标签（兼容合法旧版 comment），可选接入起始画面显式标识校验
  plates   逐张列出底板有没有 C2PA 清单、有没有来源记录
选项：
  --id <作品>          作品 id（film.json 的 id），label 必填
  --run <run-id>       运行 id（films/<名>/out/<run-id>/ 的目录名），写进 ProduceID
  --producer <名>      制作方，默认「北冥引擎 Beiming Engine」（法律主体待补，见 docs/rights/register.md R12）
  --kinds <列表>       含哪类 AI 生成内容：visual（画面）、voice（配音）、music（配乐），默认 visual
  --tool <名>          生成工具，可写多次，如 --tool "Midjourney V8" --tool "GPT Image 2.5"
  --explicit-label <v> 视频起始画面显式标识规范（JSON 对象字符串或 JSON 文件路径），调用 validateVideoExplicitLabel()
  --strict-explicit    强制要求提供并启用视频起始画面显式标识（禁止 enabled:false 跳过）
  --strict-single-byte 要求 AIGC 7 键字段值为单字节可打印 ASCII
  --require-provider-code 要求 ContentProducer/ContentPropagator 符合 27 位服务提供者编码
  --json               输出附录 C2 的 JSON 信封
  -h, --help           显示本帮助
环境变量：FFPROBE 指定 ffprobe 路径（默认在 PATH 里找）。
退出码：0 通过；4 有成片缺标识或标识/显式标识不合规；2 用法错误；3 找不到 ffprobe 或文件；124 ffprobe 超时；1 工具自身出错。
显式标识的固定文字：${Object.values(EXPLICIT).join('、')}（起始画面 >=2s、>=5% 边角与作品说明里写）。`;

const argv = process.argv.slice(2);
const json = argv.includes('--json');

await runMain('compliance.aigc', async () => {
  if (wantsHelp(argv)) return { exitCode: EXIT.OK, text: HELP };
  const { values, positionals } = parseCli(argv, {
    options: {
      json: { type: 'boolean' }, id: { type: 'string' }, run: { type: 'string' }, producer: { type: 'string' }, kinds: { type: 'string' },
      tool: { type: 'string', multiple: true },
      'explicit-label': { type: 'string' }, 'strict-explicit': { type: 'boolean' },
      'strict-single-byte': { type: 'boolean' }, 'require-provider-code': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  const [cmd, ...rest] = positionals;
  if (!cmd) throw new UsageError('缺子命令', '子命令有 label、check、plates；加 --help 查看用法');
  if (!['label', 'check', 'plates'].includes(cmd)) throw new UsageError(`不认识的子命令 ${cmd}`, '子命令有 label、check、plates');

  if (cmd === 'label') {
    if (rest.length) throw new UsageError(`label 不收位置参数：${rest.join(' ')}`);
    if (!values.id) throw new UsageError('label 要写 --id <作品>');
    const kinds = (values.kinds || 'visual').split(',').map(s => s.trim()).filter(Boolean);
    const bad = kinds.filter(k => !Object.hasOwn(EXPLICIT, k));
    if (bad.length) throw new UsageError(`--kinds 不认识：${bad.join(',')}`, `可选：${Object.keys(EXPLICIT).join('、')}`);
    const opts = { producer: values.producer || '北冥引擎 Beiming Engine', produceId: values.run ? `${values.id}@${values.run}` : values.id, kinds, tools: values.tool || [] };
    const comment = implicitLabel(opts);
    const args = ffmpegMetadataArgs(opts);
    const explicit = kinds.map(k => EXPLICIT[k]);
    return { exitCode: EXIT.OK, result: { comment, ffmpegArgs: args, explicit },
      text: [`隐式标识（mp4 comment）：\n  ${comment}`, `ffmpeg 参数（按数组传给 spawn，不经过 shell）：\n  ${JSON.stringify(args)}`, `显式标识（片尾与作品说明）：${explicit.join('；')}`].join('\n') };
  }

  if (cmd === 'check') {
    if (!rest.length) throw new UsageError('check 要给至少一个成片路径');
    const strictExplicit = Boolean(values['strict-explicit']);
    const warnings = [];
    let explicitCheck = null;
    if (values['explicit-label'] !== undefined) {
      const rawSpec = values['explicit-label'].trim();
      if (!rawSpec) throw new UsageError('--explicit-label 不能为空', '传 JSON 对象字符串或 JSON 文件路径');
      let specText = rawSpec;
      if (!rawSpec.startsWith('{')) {
        if (!fs.existsSync(rawSpec)) throw new EnvError(`找不到显式标识配置文件：${rawSpec}`);
        if (!fs.statSync(rawSpec).isFile()) throw new UsageError(`--explicit-label 不是普通文件：${rawSpec}`);
        specText = fs.readFileSync(rawSpec, 'utf8');
      }
      let spec;
      try { spec = JSON.parse(specText); } catch (e) {
        return {
          exitCode: EXIT.CONTRACT,
          error: { code: 'aigc', message: `显式标识规范不是合法 JSON：${e.message}`, hint: '提供符合 validateVideoExplicitLabel() 的 JSON 对象' },
          result: { items: [], samplesChecked: 0, explicitLabel: { ok: false, skipped: false, disabledByConfig: false, problems: [`显式标识规范不是合法 JSON：${e.message}`], warnings: [], metrics: null } },
          text: `不通过  显式标识规范\n  显式标识规范不是合法 JSON：${e.message}`,
        };
      }
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        return {
          exitCode: EXIT.CONTRACT,
          error: { code: 'aigc', message: '显式标识规范必须是 JSON 对象', hint: '提供符合 validateVideoExplicitLabel() 的 JSON 对象' },
          result: { items: [], samplesChecked: 0, explicitLabel: { ok: false, skipped: false, disabledByConfig: false, problems: ['显式标识规范必须是 JSON 对象'], warnings: [], metrics: null } },
          text: '不通过  显式标识规范\n  显式标识规范必须是 JSON 对象',
        };
      }
      explicitCheck = validateVideoExplicitLabel(strictExplicit ? { ...spec, allowDisabled: false } : spec);
      warnings.push(...explicitCheck.warnings);
    } else if (strictExplicit) {
      throw new UsageError('开启 --strict-explicit 时必须提供 --explicit-label <JSON或文件>');
    }
    const items = [];
    for (const f of rest) {
      const r = readAigcMetadata(f, {
        allowLegacyComment: true,
        strictSingleByte: Boolean(values['strict-single-byte']),
        requireProviderCode: Boolean(values['require-provider-code']),
      });
      if (r.error && r.error.code === 'env') throw new EnvError(r.error.message, '安装 FFmpeg 7 以上（带 ffprobe），或用 FFPROBE 环境变量指向它；见 beiming doctor');
      if (r.error && r.error.code === 'missing') throw new EnvError(r.error.message, '检查路径；成片在 films/<名>/out/<run-id>/ 下');
      if (r.error && r.error.code === 'timeout') throw new TimeoutError(`ffprobe 超过 30 秒没有返回：${f}`, '确认成片未损坏或未卡在慢速存储后重跑，或用 FFPROBE 环境变量指定其他 ffprobe');
      if (r.error) { items.push({ file: f, ok: false, mode: null, label: null, statement: '', problems: [r.error.message], warnings: [] }); continue; }
      warnings.push(...r.warnings);
      items.push({
        file: f, ok: r.ok, mode: r.mode, label: r.label, statement: r.statement, fields: r.fields,
        legacyAigcComment: r.legacyAigcComment, duplicateAigcKeys: r.duplicateAigcKeys, duplicateCommentKeys: r.duplicateCommentKeys,
        warnings: r.warnings, problems: r.problems,
      });
    }
    const bad = items.filter(i => !i.ok);
    const explicitBad = Boolean(explicitCheck && !explicitCheck.ok);
    const failed = bad.length > 0 || explicitBad;
    const summaryParts = [];
    if (bad.length) summaryParts.push(`${bad.length} 个成片的隐式标识缺失或不合规`);
    if (explicitBad) summaryParts.push('视频起始画面显式标识不合规');
    const lines = items.map(i => `${i.ok ? '通过' : '不通过'}  ${i.file}${i.ok ? `（${i.mode === 'gb45438-tag' ? 'AIGC 标签' : 'comment 兼容'} Label ${i.label}${i.statement ? `：${i.statement}` : ''}）` : `\n  ${i.problems.join('\n  ')}`}`);
    if (explicitCheck) lines.push(`${explicitCheck.ok ? (explicitCheck.skipped ? '跳过' : '通过') : '不通过'}  视频显式标识${explicitCheck.problems.length ? `\n  ${explicitCheck.problems.join('\n  ')}` : ''}`);
    return {
      exitCode: failed ? EXIT.CONTRACT : EXIT.OK,
      error: failed ? { code: 'aigc', message: summaryParts.join('；'), hint: '优先使用 writeAigcTag() 写入 7 键扁平 AIGC 标签并清除旧 comment=AIGC{…} 残留，在起始画面（>=2s、>=5% 边角）叠加显式标识' } : null,
      warnings,
      result: { items, samplesChecked: items.length, ...(explicitCheck ? { explicitLabel: explicitCheck } : {}) },
      text: lines.join('\n'),
    };
  }

  // plates
  const files = rest.length ? rest : [path.join(REPO_ROOT, 'assets/plates/plates.json')];
  const reports = [];
  for (const f of files) {
    if (!fs.existsSync(f)) throw new EnvError(`找不到底板清单：${f}`);
    let man;
    try { man = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new UsageError(`${f} 不是合法 JSON：${e.message}`); }
    reports.push({ manifest: path.relative(process.cwd(), f) || f, ...platesProvenance(man, path.dirname(f)) });
  }
  const L = [];
  for (const r of reports) {
    L.push(`${r.manifest}：清单级来源记录 ${r.record ? `有（字段「${r.record}」）` : '没有'}${r.contains ? '' : '；声明不含 AI 生成内容'}`);
    for (const p of r.plates) L.push(`  ${p.file.padEnd(28)} C2PA ${p.c2pa ? `有（${p.c2pa}）` : '无'}  逐张来源 ${p.record ? `有（「${p.record}」）` : '无'}${p.exists ? '' : '  文件不存在'}`);
  }
  return { exitCode: EXIT.OK, result: { reports }, text: L.join('\n') };
}, { json });
