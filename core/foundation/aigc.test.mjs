// GB 45438—2025 / TC260-PG-20257A / 20252A / 202510A 通用合规底座单测与真实 FFmpeg 往返集成测试。
// 全量使用算法生成的合成测试数据，零硬编码企业名称或真实信用代码（Open-Core Clean-Room）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  AIGC_FIELD_ORDER, AUDIO_RHYTHM_MORSE_AI,
  buildAigcFields, buildServiceProviderCode, ffmpegAigcTagArgs,
  formatAigcTagJson, formatAppendixEJson, inspectAigcTags, parseAigcTagJson, parseAppendixEJson,
  readAigcMetadata, readMp4Comment, validateAudioExplicitLabel, validateServiceProviderCode,
  validateUscc, validateVideoExplicitLabel, writeAigcTag,
} from './aigc.mjs';

const USCC_CHARSET = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
function makeSyntheticUscc(prefix17) {
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += USCC_CHARSET.indexOf(prefix17[i]) * USCC_WEIGHTS[i];
  return prefix17 + USCC_CHARSET[(31 - (sum % 31)) % 31];
}

const VALID_USCC = makeSyntheticUscc('91000000MA1000001');
const VALID_ORG_CODE = buildServiceProviderCode({ entityType: '1', bindingMethod: '1', entityCode: VALID_USCC });
const VALID_TAG_OPTS = { contentProducer: VALID_ORG_CODE, produceId: 'demo-film@run-001' };

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-aigc-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function withTmpAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-aigc-test-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function makeTinyMp4(out, extraArgs = []) {
  const r = spawnSync('ffmpeg', [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...extraArgs, out,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, `生成测试 MP4 失败：${r.stderr}`);
  return out;
}

test('USCC 与 27 位服务提供者编码（TC260-PG-20252A）：正向与负样本', () => {
  assert.equal(validateUscc(VALID_USCC).ok, true);
  assert.equal(VALID_ORG_CODE.length, 27);
  assert.equal(validateServiceProviderCode(VALID_ORG_CODE).ok, true);
  assert.equal(validateServiceProviderCode(buildServiceProviderCode({ entityType: '1', entityCode: VALID_USCC, serviceExt: '1AB09' })).ok, true);
  assert.equal(validateServiceProviderCode(buildServiceProviderCode({ entityType: '2', bindingMethod: '2', entityCode: '11010119900101001X' })).ok, true);

  // 负样本：校验码错、禁字符、长度错、组织位 4 错写 0（202511A 错印）
  const wrongCheck = VALID_USCC.slice(0, 17) + USCC_CHARSET[(USCC_CHARSET.indexOf(VALID_USCC[17]) + 1) % 31];
  assert.equal(validateUscc(wrongCheck).ok, false);
  assert.equal(validateUscc('91000000MA100000I').ok, false);
  assert.equal(validateUscc(VALID_USCC.toLowerCase()).ok, false);
  assert.equal(validateUscc(VALID_USCC.slice(0, 17)).ok, false);

  const typoZero = `0010${VALID_USCC}00000`;
  const typoRes = validateServiceProviderCode(typoZero);
  assert.equal(typoRes.ok, false);
  assert.match(typoRes.problems.join('；'), /202511A|20252A/);
  assert.equal(validateServiceProviderCode(VALID_ORG_CODE.slice(0, 26)).ok, false);
  assert.equal(validateServiceProviderCode(`${VALID_ORG_CODE}0`).ok, false);
  assert.equal(validateServiceProviderCode(`0111${VALID_USCC}00000`).ok, false);
  assert.equal(validateServiceProviderCode(`0011${VALID_USCC}3ABCD`).ok, false);
  assert.throws(() => buildServiceProviderCode({ entityType: '1', bindingMethod: '0', entityCode: VALID_USCC }));
});

test('TC260-PG-20257A 扁平 7 键 JSON 与附录 E 包装格式：严格区分与校验', () => {
  const fields = buildAigcFields(VALID_TAG_OPTS);
  assert.deepEqual(Object.keys(fields), [...AIGC_FIELD_ORDER]);
  assert.equal(fields.ContentPropagator, VALID_ORG_CODE);
  assert.equal(fields.PropagateID, 'demo-film@run-001');

  const flat = formatAigcTagJson(VALID_TAG_OPTS);
  const parsed = parseAigcTagJson(flat, { strictSingleByte: true, requireProviderCode: true });
  assert.equal(parsed.ok, true, parsed.problems.join('；'));
  assert.deepEqual(parsed.warnings, []);

  // 传播方显式覆盖
  const over = buildAigcFields({ ...VALID_TAG_OPTS, contentPropagator: VALID_ORG_CODE, propagateId: 'prop-9' });
  assert.equal(over.PropagateID, 'prop-9');

  // 缺失制作方必须 fail-closed（无硬编码默认企业）
  assert.throws(() => buildAigcFields({ produceId: 'p1' }), /contentProducer/);
  assert.throws(() => buildAigcFields({ contentProducer: '   ', produceId: 'p1' }));

  // 附录 E 包装格式可往返，但不得混入容器扁平 AIGC 标签
  const appendixE = formatAppendixEJson(VALID_TAG_OPTS);
  assert.equal(parseAppendixEJson(appendixE, { requireProviderCode: true }).ok, true);
  assert.equal(parseAppendixEJson(flat).ok, false);
  const wrappedInFlat = parseAigcTagJson(appendixE);
  assert.equal(wrappedInFlat.ok, false);
  assert.match(wrappedInFlat.problems.join(), /扁平 JSON/);

  // 缺字段、多余字段、非字符串、原型 Label、非单字节告警/拒收
  assert.equal(parseAigcTagJson('{"Label":"1"}').ok, false);
  assert.equal(parseAigcTagJson(JSON.stringify({ ...fields, Extra: 'x' })).ok, false);
  assert.equal(parseAigcTagJson(JSON.stringify({ ...fields, Label: 1 })).ok, false);
  assert.equal(parseAigcTagJson(JSON.stringify({ ...fields, Label: 'constructor' })).ok, false);
  // BE-PR304-P2-4 (M7)：空白与纯空白字符 ContentProducer / ProduceID 必须拒收
  for (const blank of ['', '   ', '\t\n ']) {
    const bp = parseAigcTagJson(JSON.stringify({ ...fields, ContentProducer: blank }));
    assert.equal(bp.ok, false, `ContentProducer=${JSON.stringify(blank)} 应被拒收`);
    const bi = parseAigcTagJson(JSON.stringify({ ...fields, ProduceID: blank }));
    assert.equal(bi.ok, false, `ProduceID=${JSON.stringify(blank)} 应被拒收`);
  }
  const cn = formatAigcTagJson({ contentProducer: '示例制作方', produceId: 'demo-cn' });
  assert.equal(parseAigcTagJson(cn).ok, true);
  assert.ok(parseAigcTagJson(cn).warnings.length > 0);
  assert.equal(parseAigcTagJson(cn, { strictSingleByte: true }).ok, false);
  assert.throws(() => ffmpegAigcTagArgs(VALID_TAG_OPTS, { movflags: '+faststart' }), /use_metadata_tags/);
});

test('视频显式标识校验：默认起始画面 >=2s >=5% 边角，负样本逐条拦截', () => {
  const base = { text: '本视频含 AI 生成画面', startSec: 0, durationSec: 2, videoDurationSec: 10, position: 'top-left', width: 1920, height: 1080, fontHeightPx: 54 };
  assert.equal(validateVideoExplicitLabel(base).ok, true);
  assert.equal(validateVideoExplicitLabel({ ...base, text: '人工智能合成内容', position: 'bottom-right' }).ok, true);

  // 负样本：仅放片尾、字高 <5%、时长 <2s、短片无法截断、居中、缺关键词、仅参考提示
  assert.equal(validateVideoExplicitLabel({ ...base, startSec: 8 }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, fontHeightPx: 53 }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, durationSec: 1.9 }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, videoDurationSec: 1.5, durationSec: 1.5 }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, position: 'center' }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, text: 'AI 画面' }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, text: '生成内容' }).ok, false);
  assert.equal(validateVideoExplicitLabel({ ...base, referenceOnly: true }).ok, false);

  // 显式开关参数化
  const off = validateVideoExplicitLabel({ enabled: false });
  assert.equal(off.ok, true);
  assert.equal(off.disabledByConfig, true);
  assert.equal(validateVideoExplicitLabel({ enabled: false, allowDisabled: false }).ok, false);
});

test('纯音频显式标识校验（TC260-PG-202510A）：语音 + 短长短短节奏 + AIGC 元数据', () => {
  const tag = formatAigcTagJson(VALID_TAG_OPTS);
  assert.equal(validateAudioExplicitLabel({ form: 'voice', position: 'start', text: '本音频为人工智能合成', speechRateCpm: 140, aigcTag: tag, requireProviderCode: true }).ok, true);
  assert.equal(validateAudioExplicitLabel({ form: 'rhythm', position: 'end', sequence: AUDIO_RHYTHM_MORSE_AI, aigcTag: tag }).ok, true);
  assert.equal(validateAudioExplicitLabel({ form: 'rhythm', position: 'middle', sequence: '.-..' }).ok, true);

  // 负样本：语速越界、文本缺要素、节奏错误、位置非法、损坏 metadata
  const fast = validateAudioExplicitLabel({ form: 'voice', text: '本音频为 AI 生成', speechRateCpm: 220 });
  assert.equal(fast.ok, true);
  assert.ok(fast.warnings.length > 0);
  assert.equal(validateAudioExplicitLabel({ form: 'voice', text: '本音频为 AI 生成', speechRateCpm: 220, strictRate: true }).ok, false);
  assert.equal(validateAudioExplicitLabel({ form: 'voice', text: '欢迎收听' }).ok, false);
  assert.equal(validateAudioExplicitLabel({ form: 'rhythm', sequence: ['short', 'short', 'long', 'short'] }).ok, false);
  assert.equal(validateAudioExplicitLabel({ form: 'rhythm', position: 'nowhere', sequence: '.-..' }).ok, false);
  assert.equal(validateAudioExplicitLabel({ form: 'voice', text: 'AI 生成音频', aigcTag: '{"bad":1}' }).ok, false);
  assert.equal(validateAudioExplicitLabel({ form: 'unknown' }).ok, false);

  // P1-1：enabled === false 仅豁免显式提示，显式传入的 aigcTag 隐式标识永不豁免
  const disabledCorrupt = validateAudioExplicitLabel({ enabled: false, aigcTag: 'NOT_VALID_JSON' });
  assert.equal(disabledCorrupt.ok, false);
  assert.equal(disabledCorrupt.skipped, true);
  assert.equal(disabledCorrupt.disabledByConfig, true);
  assert.ok(disabledCorrupt.problems.length > 0);
  assert.equal(validateAudioExplicitLabel({ enabled: false, aigcTag: '' }).ok, false);
  assert.equal(validateAudioExplicitLabel({ enabled: false, aigcTag: '{}' }).ok, false);
  const badUscc = VALID_USCC.slice(0, 17) + USCC_CHARSET[(USCC_CHARSET.indexOf(VALID_USCC[17]) + 1) % 31];
  const badCodeTag = formatAigcTagJson({ contentProducer: `0011${badUscc}00000`, produceId: 'demo-bad-uscc' });
  assert.equal(validateAudioExplicitLabel({ enabled: false, aigcTag: badCodeTag, requireProviderCode: true }).ok, false);
  const disabledStrict = validateAudioExplicitLabel({ enabled: false, allowDisabled: false, aigcTag: 'NOT_VALID_JSON' });
  assert.equal(disabledStrict.ok, false);
  assert.ok(disabledStrict.problems.length >= 2);
  const disabledValid = validateAudioExplicitLabel({ enabled: false, aigcTag: tag, requireProviderCode: true });
  assert.equal(disabledValid.ok, true);
  assert.equal(disabledValid.skipped, true);
  assert.equal(disabledValid.disabledByConfig, true);
  assert.equal(disabledValid.metadata?.ok, true);
  const disabledNoTag = validateAudioExplicitLabel({ enabled: false });
  assert.equal(disabledNoTag.ok, true);
  assert.equal(disabledNoTag.skipped, true);
  assert.equal(disabledNoTag.disabledByConfig, true);
  assert.equal(disabledNoTag.metadata, null);
  assert.deepEqual(disabledNoTag.problems, []);
});

test('真实 FFmpeg/ffprobe 写入读回与 7 类负样本闭环', { skip: !HAS_FFMPEG }, () => {
  withTmp(dir => {
    const src = makeTinyMp4(path.join(dir, 'src.mp4'));
    const out = path.join(dir, 'tagged.mp4');

    // 正向：真实无损写入 + 强制 ffprobe 读回校验
    const ok = writeAigcTag(src, out, { ...VALID_TAG_OPTS, requireProviderCode: true, strictSingleByte: true });
    assert.equal(ok.ok, true, ok.problems.join('；'));
    assert.equal(ok.samplesChecked, 1);
    const rb = readAigcMetadata(out, { requireProviderCode: true, strictSingleByte: true });
    assert.equal(rb.ok, true, rb.problems.join('；'));
    assert.equal(rb.tagValue, formatAigcTagJson(VALID_TAG_OPTS));

    // 负样本 1：缺产物
    const miss = writeAigcTag(path.join(dir, 'missing.mp4'), path.join(dir, 'miss-out.mp4'), VALID_TAG_OPTS);
    assert.equal(miss.ok, false);
    assert.equal(miss.samplesChecked, 0);
    assert.equal(miss.error.code, 'missing');

    // 负样本 2：读回校验失败（模拟 ffprobe 被跳过/返回空 tag）不得覆盖输出
    const fakeProbe = path.join(dir, 'fake-probe.mjs');
    fs.writeFileSync(fakeProbe, '#!/usr/bin/env node\nconsole.log(JSON.stringify({format:{tags:{}}}));\n', { mode: 0o755 });
    const guardOut = path.join(dir, 'guard-out.mp4');
    fs.writeFileSync(guardOut, 'ORIGINAL-BYTES');
    const skipRb = writeAigcTag(src, guardOut, { ...VALID_TAG_OPTS, ffprobe: fakeProbe });
    assert.equal(skipRb.ok, false);
    assert.equal(skipRb.samplesChecked, 0);
    assert.equal(fs.readFileSync(guardOut, 'utf8'), 'ORIGINAL-BYTES');

    // 负样本 3：缺运行环境（ffmpeg / ffprobe 路径非法）一律 fail-closed
    const noFf = writeAigcTag(src, path.join(dir, 'no-ff.mp4'), { ...VALID_TAG_OPTS, ffmpeg: path.join(dir, 'no-such-ffmpeg') });
    assert.equal(noFf.ok, false);
    assert.equal(noFf.error.code, 'env');
    const noFp = writeAigcTag(src, path.join(dir, 'no-fp.mp4'), { ...VALID_TAG_OPTS, ffprobe: path.join(dir, 'no-such-ffprobe') });
    assert.equal(noFp.ok, false);
    assert.equal(noFp.error.code, 'env');

    // 负样本 4：旧结果残留（先写旧 comment=AIGC{...}，复写后清除残留且仅保留唯一 AIGC 标签）
    const legacy = makeTinyMp4(path.join(dir, 'legacy.mp4'), ['-metadata', 'comment=AIGC{"Label":"1","ContentProducer":"legacy","ProduceID":"old"} 含 AI 生成画面']);
    const overwritten = writeAigcTag(legacy, legacy, { ...VALID_TAG_OPTS, requireProviderCode: true });
    assert.equal(overwritten.ok, true, overwritten.problems.join('；'));
    const checkOver = readAigcMetadata(legacy);
    assert.equal(checkOver.ok, true);
    assert.equal(checkOver.legacyAigcComment, false);

    // 显式双份残留（AIGC 标签 + comment=AIGC{...}）读回必判不合规
    const both = path.join(dir, 'both.mp4');
    const bothRes = spawnSync('ffmpeg', [
      '-v', 'error', '-y', '-i', out, '-c', 'copy', '-movflags', '+use_metadata_tags+faststart',
      '-metadata', 'comment=AIGC{"Label":"1","ContentProducer":"legacy","ProduceID":"old"} 含 AI 生成画面', both,
    ]);
    assert.equal(bothRes.status, 0);
    const bothRead = readAigcMetadata(both);
    assert.equal(bothRead.ok, false);
    assert.equal(bothRead.legacyAigcComment, true);

    // 负样本 6：漏 -movflags use_metadata_tags 导致无标签 MP4 + 损坏输入
    const dropped = path.join(dir, 'dropped.mp4');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-c', 'copy', '-metadata', `AIGC=${formatAigcTagJson(VALID_TAG_OPTS)}`, dropped]);
    assert.equal(readAigcMetadata(dropped).ok, false);
    const badTag = path.join(dir, 'bad-tag.mp4');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-c', 'copy', '-movflags', '+use_metadata_tags', '-metadata', 'AIGC=not-json', badTag]);
    assert.equal(readAigcMetadata(badTag).ok, false);
    const corrupt = path.join(dir, 'corrupt.mp4');
    fs.writeFileSync(corrupt, 'NOT_A_VALID_MP4');
    assert.equal(readAigcMetadata(corrupt).ok, false);

    // 负样本 7：运行到一半 ffmpeg 非零退出 → 清理临时文件、不破坏目标
    const failFf = path.join(dir, 'fail-ffmpeg.mjs');
    fs.writeFileSync(failFf, '#!/usr/bin/env node\nprocess.exit(2);\n', { mode: 0o755 });
    const intact = path.join(dir, 'intact.mp4');
    fs.writeFileSync(intact, 'KEEP-ME');
    const midFail = writeAigcTag(src, intact, { ...VALID_TAG_OPTS, ffmpeg: failFf });
    assert.equal(midFail.ok, false);
    assert.equal(midFail.error.code, 'ffmpeg');
    assert.equal(fs.readFileSync(intact, 'utf8'), 'KEEP-ME');
    assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp') || f.includes('.tmp.')), []);
  });
});

test('并发写入稳定性与零临时文件残留', { skip: !HAS_FFMPEG }, async () => {
  await withTmpAsync(async dir => {
    const src = makeTinyMp4(path.join(dir, 'shared-src.mp4'));
    const jobs = Array.from({ length: 6 }, (_, i) => Promise.resolve().then(() => {
      const target = path.join(dir, `out-${i}.mp4`);
      return writeAigcTag(src, target, { contentProducer: VALID_ORG_CODE, produceId: `concurrent-${i}`, requireProviderCode: true });
    }));
    const results = await Promise.all(jobs);
    for (const [i, res] of results.entries()) {
      assert.equal(res.ok, true, `out-${i}: ${res.problems.join('；')}`);
      assert.equal(res.samplesChecked, 1);
    }
    const leftovers = fs.readdirSync(dir).filter(f => f.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  });
});

test('BE-PR304-P2-1: AI_WORD_RE 精确 ASCII 词边界（中文相邻放行，英文子串绕过拦截）', () => {
  const base = { startSec: 0, durationSec: 2, videoDurationSec: 10, position: 'top-left', width: 1920, height: 1080, fontHeightPx: 54 };
  for (const okText of ['AI生成', '本视频由AI合成', 'AI-generated 生成', 'ai 生成内容', '人工智能合成']) {
    assert.equal(validateVideoExplicitLabel({ ...base, text: okText }).ok, true, `${okText} 应放行`);
  }
  for (const badText of ['main生成', 'email合成', 'detail生成', 'fair生成', 'ai2生成', 'my_ai_合成']) {
    assert.equal(validateVideoExplicitLabel({ ...base, text: badText }).ok, false, `${badText} 应被拦截`);
    assert.equal(validateAudioExplicitLabel({ form: 'voice', text: badText }).ok, false, `音频 ${badText} 应被拦截`);
  }
});

test('BE-PR304-P2-2: 相对路径以 - 开头或含 : 时安全调用 ffmpeg/ffprobe', { skip: !HAS_FFMPEG }, () => {
  withTmp(dir => {
    const prevCwd = process.cwd();
    const srcName = 'src.mp4';
    makeTinyMp4(path.join(dir, srcName));
    const names = ['-leading-dash.mp4', ...(process.platform === 'win32' ? [] : ['clip:colon.mp4'])];
    try {
      process.chdir(dir);
      for (const rel of names) {
        const outRel = process.platform === 'win32' ? `out-${rel}` : `out:${rel}`;
        const wr = writeAigcTag(srcName, rel, { ...VALID_TAG_OPTS, requireProviderCode: true });
        assert.equal(wr.ok, true, `${rel} 写入失败：${wr.problems.join('；')}`);
        const rb = readAigcMetadata(rel, { requireProviderCode: true });
        assert.equal(rb.ok, true, `${rel} 读回失败：${rb.problems.join('；')}`);
        assert.equal(rb.tagValue, formatAigcTagJson(VALID_TAG_OPTS));
        const wr2 = writeAigcTag(rel, outRel, { ...VALID_TAG_OPTS, produceId: 'demo-film@rel-2', requireProviderCode: true });
        assert.equal(wr2.ok, true, `${outRel} 写入失败：${wr2.problems.join('；')}`);
        const cm = readMp4Comment(outRel);
        assert.equal(cm.error, null, `${outRel} readMp4Comment 失败：${cm.error?.message}`);
      }
    } finally {
      process.chdir(prevCwd);
    }
  });
});

test('BE-PR304-P2-3: inspectAigcTags 检查全部大小写变体的 AIGC / comment 键（不漏检 comment + COMMENT 共存）', () => {
  const validTag = formatAigcTagJson(VALID_TAG_OPTS);
  const legacyVal = 'AIGC{"Label":"1","ContentProducer":"legacy","ProduceID":"old"} 含 AI 生成画面';

  // 同时存在 comment（普通）与 COMMENT（旧版 AIGC{…} 残留）时，不得漏检后者
  const coExist = inspectAigcTags({ AIGC: validTag, comment: 'normal note', COMMENT: legacyVal });
  assert.equal(coExist.ok, false);
  assert.equal(coExist.legacyAigcComment, true);
  assert.deepEqual(coExist.aigcCommentKeys, ['COMMENT']);
  assert.deepEqual(coExist.duplicateCommentKeys, ['comment', 'COMMENT']);

  // 兼容旧版模式：无 AIGC 标签且存在多大小写 comment / COMMENT 时 fail-closed
  const legacyDup = inspectAigcTags({ comment: legacyVal, COMMENT: 'extra note' }, { allowLegacyComment: true });
  assert.equal(legacyDup.ok, false);
  assert.equal(legacyDup.mode, 'duplicate-comment');
  assert.deepEqual(legacyDup.duplicateCommentKeys, ['comment', 'COMMENT']);

  // 重复 AIGC / aigc 键一律 fail-closed
  const aigcDup = inspectAigcTags({ AIGC: validTag, aigc: validTag }, { allowLegacyComment: true });
  assert.equal(aigcDup.ok, false);
  assert.equal(aigcDup.mode, 'duplicate-aigc');
  assert.deepEqual(aigcDup.duplicateAigcKeys, ['AIGC', 'aigc']);

  // 唯一合法 AIGC 标签 + 普通双注释（无 AIGC{…} 残留）仍通过
  const clean = inspectAigcTags({ AIGC: validTag, comment: 'note1', COMMENT: 'note2' });
  assert.equal(clean.ok, true);
  assert.equal(clean.legacyAigcComment, false);
});
