// AI 生成内容标识（D11）：隐式标识的生成与解析、C2PA 块检测、底板来源链、入口文档措辞。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { EXPLICIT, implicitLabel, ffmpegMetadataArgs, formatAigcTagJson, parseImplicitLabel, hasC2pa, fileHasC2pa, platesProvenance, docClaims, writeAigcTag } from '../../core/foundation/aigc.mjs';
import { REPO, mkRepo, rm, runCli, parseEnvelope } from './helpers.mjs';

test('隐式标识：生成后能原样解析回来', () => {
  const s = implicitLabel({ producer: '北冥引擎 Beiming Engine', produceId: 'beiming-10s@20261110-160000-abc1234', kinds: ['visual', 'voice'], tools: ['Midjourney V8'] });
  assert.ok(s.startsWith('AIGC{"Label":"1","ContentProducer":'));
  const p = parseImplicitLabel(s);
  assert.equal(p.ok, true, p.problems.join('；'));
  assert.equal(p.label, '1');
  assert.equal(p.fields.ProduceID, 'beiming-10s@20261110-160000-abc1234');
  assert.ok(p.statement.includes(EXPLICIT.visual) && p.statement.includes(EXPLICIT.voice));
  assert.deepEqual(ffmpegMetadataArgs({ producer: 'a', produceId: 'b' }).slice(0, 1), ['-metadata']);
});

test('隐式标识：缺失、残缺、Label 不对都判不通过', () => {
  assert.equal(parseImplicitLabel(null).ok, false);
  assert.equal(parseImplicitLabel('encoded by x').ok, false);
  assert.equal(parseImplicitLabel('AIGC{"Label":"1"').ok, false);
  assert.match(parseImplicitLabel('AIGC{"Label":"9","ContentProducer":"a","ProduceID":"b"} 含 AI 生成画面').problems.join(), /Label/);
  assert.match(parseImplicitLabel('AIGC{"Label":"1","ContentProducer":"a","ProduceID":"b"}').problems.join(), /人读说明/);
  // 说明里带大括号也能正确配对
  assert.equal(parseImplicitLabel('AIGC{"Label":"1","ContentProducer":"a{b}","ProduceID":"c"} 含 AI 生成画面').ok, true);
  assert.throws(() => implicitLabel({ producer: 'a', produceId: 'b', kinds: ['smell'] }), /kinds/);
  assert.throws(() => implicitLabel({ producer: 'a' }), /produceId/);
});

function png(chunks) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig];
  for (const [type, data] of chunks) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    parts.push(len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

test('C2PA：PNG 的 caBX 块、JPEG 的 APP11 JUMBF 段', () => {
  assert.equal(hasC2pa(png([['IHDR', Buffer.alloc(13)], ['caBX', Buffer.from('jumbc2pa')], ['IEND', Buffer.alloc(0)]])), 'png');
  assert.equal(hasC2pa(png([['IHDR', Buffer.alloc(13)], ['IDAT', Buffer.alloc(10)], ['IEND', Buffer.alloc(0)]])), null);
  const app11 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xeb, 0x00, 0x10]), Buffer.from('JP\0\0jumbc2pa..', 'latin1'), Buffer.from([0xff, 0xda])]);
  assert.equal(hasC2pa(app11), 'jpeg');
  assert.equal(hasC2pa(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xda])), null);
  assert.equal(hasC2pa(Buffer.from('not an image')), null);
});

test('C2PA：仓库里由生成服务签名的风格参考图能认出清单', () => {
  assert.equal(fileHasC2pa(path.join(REPO, 'assets/ref/sky_test.png')), 'png');
  assert.equal(fileHasC2pa(path.join(REPO, 'no-such.png')), null);
});

test('底板来源链：清单级记录、逐张来源、声明不含 AI', () => {
  const dir = mkRepo({ 'a.png': png([['IHDR', Buffer.alloc(13)], ['IEND', Buffer.alloc(0)]]), 'b.png': png([['caBX', Buffer.alloc(4)], ['IEND', Buffer.alloc(0)]]), 'c.png': png([['IEND', Buffer.alloc(0)]]) }, { commit: false });
  try {
    const pv = platesProvenance({ 生成: 'Midjourney V8', plates: [{ file: 'a.png' }, { file: 'b.png' }, { file: 'c.png', 来源: { 工具: 'GPT Image' } }, { file: 'd.png' }] }, dir);
    assert.equal(pv.record, '生成');
    assert.deepEqual(pv.plates.map(p => [p.file, p.c2pa, p.record, p.exists]), [['a.png', null, null, true], ['b.png', 'png', null, true], ['c.png', null, '来源', true], ['d.png', null, null, false]]);
    assert.equal(platesProvenance({ plates: [] }, dir).record, null);
    assert.equal(platesProvenance({ aigc: { contains: false }, plates: [] }, dir).contains, false);
  } finally { rm(dir); }
});

test('入口文档措辞：无限定的「手绘底板」报，有「AI 生成」限定或只说画风的不报', () => {
  assert.deepEqual(docClaims('画面语言：手绘底板视差').map(c => c.phrase), ['手绘底板']);
  assert.equal(docClaims('绘画底板由 AI 生成后手工整理，不是手绘底板').length, 0);
  assert.equal(docClaims('手绘质感的三渲二画面').length, 0);
  assert.equal(docClaims('底板与人物全部由代码逐帧绘制').length, 1);
  assert.equal(docClaims('第一行\n第二行写手绘的底板').map(c => c.line).join(), '2');
});

test('命令行：label 打印标识，check 对缺标识的成片退出码 4', () => {
  const r = runCli('tools/compliance/aigc.mjs', ['label', '--id', 't', '--run', 'r1', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const env = parseEnvelope(r.stdout);
  assert.ok(parseImplicitLabel(env.result.comment).ok);
  assert.equal(runCli('tools/compliance/aigc.mjs', ['label']).code, 2, '缺 --id 是用法错误');
  assert.equal(runCli('tools/compliance/aigc.mjs', ['label', '--id', 't', '--kinds', 'smell']).code, 2);
  assert.equal(runCli('tools/compliance/aigc.mjs', ['check', path.join(REPO, 'no-such.mp4')]).code, 3);
  const ff = spawnSync('ffprobe', ['-version']);
  if (ff.status !== 0) return;      // 没装 FFmpeg 的机器跳过成片核对（环境自检会单独报告）
  const tmp = mkRepo({}, { commit: false });
  try {
    const encode = (out, extra) => spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=0.1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...extra, out]).status === 0;
    const bare = path.join(tmp, 'bare.mp4'), out = path.join(tmp, 'ok.mp4');
    if (!encode(bare, []) || !encode(out, env.result.ffmpegArgs)) return;   // 没有 libx264 的 FFmpeg 跳过
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', bare]).code, 4, '没有隐式标识的成片不通过');
    const ok = runCli('tools/compliance/aigc.mjs', ['check', out, '--json']);
    assert.equal(ok.code, 0, ok.stdout);
    assert.equal(parseEnvelope(ok.stdout).result.items[0].label, '1');
  } finally { rm(tmp); }
});

test('《北冥》底板清单：有清单级生成记录，列出的底板文件都在', () => {
  const man = JSON.parse(fs.readFileSync(path.join(REPO, 'assets/plates/plates.json'), 'utf8'));
  const pv = platesProvenance(man, path.join(REPO, 'assets/plates'));
  assert.ok(pv.record, '清单顶层要有生成来源记录');
  assert.ok(pv.plates.length > 0 && pv.plates.every(p => p.exists));
});

test('隐式标识：Label 只认 "1"、"2"、"3"，对象原型上的属性名不算合法取值', () => {
  const tail = ',"ContentProducer":"a","ProduceID":"b"} 含 AI 生成画面';
  for (const bad of ['"constructor"', '"toString"', '"__proto__"', '"hasOwnProperty"', '""', '1']) {
    const p = parseImplicitLabel(`AIGC{"Label":${bad}${tail}`);
    assert.equal(p.ok, false, `Label=${bad} 不该通过`);
    assert.match(p.problems.join(), /Label/);
  }
  for (const good of ['1', '2', '3']) assert.equal(parseImplicitLabel(`AIGC{"Label":"${good}"${tail}`).ok, true);
  for (const bad of ['constructor', 'toString', '__proto__', '']) {
    assert.throws(() => implicitLabel({ producer: 'a', produceId: 'b', label: bad }), /Label/);
    assert.throws(() => implicitLabel({ producer: 'a', produceId: 'b', kinds: [bad] }), /kinds/);
  }
});

test('命令行：check 遇到 ffprobe 超时时返回退出码 124 与 timeout.ffprobe 错误码', () => {
  const tmp = mkRepo({ 'clip.mp4': Buffer.from('not-a-real-mp4') }, { commit: false });
  try {
    const fakeFfprobe = path.join(tmp, 'fake-ffprobe');
    const preload = path.join(tmp, 'timeout-preload.mjs');
    fs.writeFileSync(preload, [
      "import cp from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const orig = cp.spawnSync;',
      'cp.spawnSync = function (cmd, args, opts) {',
      '  if (cmd === process.env.FFPROBE) {',
      "    return { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) };",
      '  }',
      '  return orig.call(this, cmd, args, opts);',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n'));
    const clip = path.join(tmp, 'clip.mp4');
    const runWithPreload = args => {
      const r = spawnSync(
        process.execPath,
        ['--import', pathToFileURL(preload).href, path.join(REPO, 'tools/compliance/aigc.mjs'), ...args],
        { cwd: REPO, encoding: 'utf8', env: { ...process.env, FFPROBE: fakeFfprobe }, timeout: 30000 },
      );
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    };

    const human = runWithPreload(['check', clip]);
    assert.equal(human.code, 124, `人读模式应退出 124，实际 ${human.code}：stdout=${human.stdout} stderr=${human.stderr}`);
    assert.equal(human.stdout, '', '超时错误不应写到 stdout');
    assert.match(human.stderr, /超过 30 秒/);
    assert.match(human.stderr, /下一步/);

    const json = runWithPreload(['check', clip, '--json']);
    assert.equal(json.code, 124, `JSON 模式应退出 124，实际 ${json.code}：stdout=${json.stdout} stderr=${json.stderr}`);
    const env = parseEnvelope(json.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.exitCode, 124);
    assert.equal(env.error.code, 'timeout.ffprobe');
    assert.match(env.error.message, /超过 30 秒/);

    const help = runCli('tools/compliance/aigc.mjs', ['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /124/);
  } finally { rm(tmp); }
});

test('BE-PR304-P2-6: compliance/aigc check 接受 writeAigcTag 产物并接入 validateVideoExplicitLabel（7 类负样本）', () => {
  const ff = spawnSync('ffmpeg', ['-version']);
  const fp = spawnSync('ffprobe', ['-version']);
  if (ff.status !== 0 || fp.status !== 0) return;

  const tmp = mkRepo({}, { commit: false });
  try {
    const src = path.join(tmp, 'src.mp4');
    const tagged = path.join(tmp, 'tagged.mp4');
    const badTag = path.join(tmp, 'bad-tag.mp4');
    const residue = path.join(tmp, 'residue.mp4');
    const corrupt = path.join(tmp, 'corrupt.mp4');
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=0.1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]).status, 0);

    const tagOpts = { contentProducer: 'demo-producer-001', produceId: 'comp-gate@001' };
    const wr = writeAigcTag(src, tagged, tagOpts);
    assert.equal(wr.ok, true, wr.problems.join('；'));

    const validExplicit = { text: '本视频含 AI 生成画面', startSec: 0, durationSec: 2, videoDurationSec: 10, position: 'top-left', width: 1920, height: 1080, fontHeightPx: 54 };
    const explicitFile = path.join(tmp, 'explicit-ok.json');
    fs.writeFileSync(explicitFile, JSON.stringify(validExplicit));

    // 正向：writeAigcTag() 产物 + 合法起始画面显式标识 → exit 0
    const ok = runCli('tools/compliance/aigc.mjs', ['check', tagged, '--explicit-label', explicitFile, '--strict-explicit', '--json']);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const okEnv = parseEnvelope(ok.stdout);
    assert.equal(okEnv.result.samplesChecked, 1);
    assert.equal(okEnv.result.items[0].mode, 'gb45438-tag');
    assert.equal(okEnv.result.explicitLabel.ok, true);

    // 负样本 1：缺产物 / 缺显式标识文件 → exit 3
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', path.join(tmp, 'missing.mp4')]).code, 3);
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', tagged, '--explicit-label', path.join(tmp, 'missing.json')]).code, 3);

    // 负样本 2：0 样本 / 跳过被 --strict-explicit 拦截
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check']).code, 2);
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', tagged, '--strict-explicit']).code, 2);
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', tagged, '--explicit-label', JSON.stringify({ enabled: false }), '--strict-explicit']).code, 4);

    // 负样本 3：缺运行环境 FFPROBE → exit 3
    const noFp = spawnSync(process.execPath, [path.join(REPO, 'tools/compliance/aigc.mjs'), 'check', tagged], {
      cwd: REPO, encoding: 'utf8', env: { ...process.env, FFPROBE: path.join(tmp, 'no-such-ffprobe') },
    });
    assert.equal(noFp.status, 3);

    // 负样本 4：旧结果残留（AIGC + comment=AIGC{…}）→ exit 4
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', tagged, '-c', 'copy', '-movflags', '+use_metadata_tags', '-metadata', 'comment=AIGC{"Label":"1","ContentProducer":"old","ProduceID":"r0"} 含 AI 生成画面', residue]).status, 0);
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', residue]).code, 4);

    // 负样本 5：仅参考项无容器 AIGC 标签 → exit 4
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', src]).code, 4);
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', tagged, '--explicit-label', JSON.stringify({ ...validExplicit, referenceOnly: true })]).code, 4);

    // 负样本 6：损坏 / 非法输入（仅片尾 / <2s / <5% / main生成 / 非法 AIGC JSON / 损坏 MP4）→ exit 4
    for (const badSpec of [
      { ...validExplicit, startSec: 8 },
      { ...validExplicit, durationSec: 1.5 },
      { ...validExplicit, fontHeightPx: 40 },
      { ...validExplicit, text: 'main生成' },
    ]) {
      const r = runCli('tools/compliance/aigc.mjs', ['check', tagged, '--explicit-label', JSON.stringify(badSpec)]);
      assert.equal(r.code, 4, `显式标识负例 ${JSON.stringify(badSpec)} 应退出 4`);
    }
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-c', 'copy', '-movflags', '+use_metadata_tags', '-metadata', `AIGC=${JSON.stringify({ AIGC: JSON.parse(formatAigcTagJson(tagOpts)) })}`, badTag]).status, 0);
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', badTag]).code, 4);
    fs.writeFileSync(corrupt, 'NOT_A_VALID_MP4');
    assert.equal(runCli('tools/compliance/aigc.mjs', ['check', corrupt]).code, 4);

    // 负样本 7：半途出错（非法显式标识 JSON）→ exit 4
    const badJson = runCli('tools/compliance/aigc.mjs', ['check', tagged, '--explicit-label', '{bad-json', '--json']);
    assert.equal(badJson.code, 4);
    assert.equal(parseEnvelope(badJson.stdout).result.samplesChecked, 0);
  } finally { rm(tmp); }
});

test('BE-PR304-P2-5: docs/rights/aigc.md 编号连续、隐式规范归位、起始画面口径同步且零商业标识', () => {
  const doc = fs.readFileSync(path.join(REPO, 'docs/rights/aigc.md'), 'utf8');
  const explicitIdx = doc.indexOf('## 显式标识');
  const implicitIdx = doc.indexOf('## 隐式标识');
  assert.ok(explicitIdx >= 0 && implicitIdx > explicitIdx);
  const explicitSec = doc.slice(explicitIdx, implicitIdx);
  assert.deepEqual([...explicitSec.matchAll(/^(\d+)\. /gm)].map(m => m[1]), ['1', '2', '3', '4']);
  assert.doesNotMatch(explicitSec, /writeAigcTag|TC260-PG-20257A/);
  assert.match(doc.slice(implicitIdx), /writeAigcTag\(\)/);
  assert.match(doc.slice(implicitIdx), /TC260-PG-20257A/);
  assert.doesNotMatch(doc, /片尾标识/);
  assert.match(doc, /起始画面显式标识/);
  assert.match(doc, /--explicit-label/);
  assert.match(doc, /【转录\/待 SAMR 正式 PDF 终核】/);
  const forbiddenBrandRe = new RegExp(['\u4e07\u6709\u620f', ['Won', 'derX'].join('')].join('|'));
  assert.doesNotMatch(doc, forbiddenBrandRe);
});
