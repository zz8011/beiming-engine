// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { lstat as lstatAsync, open as openAsync, unlink as unlinkAsync } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import { CoreError, formatErrorEnvelope } from '../kernel/errors.mjs';
import { compileDirectorSpecToFilmIR } from '../kernel/director-spec.mjs';
import { applyConfirmedDirectorSpecDowngrade, preflightDirectorSpecCompat } from '../kernel/director-spec-compat.mjs';
import * as apiBarrel from './index.mjs';
import { INGEST_RECEIPT_VERSION, MAX_SPEC_BYTES, acquireOutDirLock, ingestDirectorSpec, releaseOutDirLock } from './director-spec-ingest.mjs';
import { assertValidPlan } from './stream-sink.mjs';

export const BEIMING_TEST_SERIAL = '测试 12 对锁路径异常 Fail-Closed 耗时做墙钟上界断言（<500ms）以防退化回 30s 忙等，需独占处理器避免并发抖动';

const execFileAsync = promisify(execFile);
const INGEST_CLI = fileURLToPath(new URL('./director-spec-ingest.mjs', import.meta.url));
const sha256File = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex');

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bm-directorspec-api-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fsRetryRm(dir, { recursive: true, force: true }));
}

async function runIngestCli(args, { cli = INGEST_CLI, cwd } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cli, ...args], { timeout: 15000, ...(cwd ? { cwd } : {}) });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function scripterPr50Fixture() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    schema_version: 'beiming.directorspec.v2',
    film_id: 'harbor-lantern-study',
    spec_revision: 1,
    project_title: 'Harbor Lantern Study',
    pack_id: 'commercial_tvc',
    aspect_ratio: '16:9',
    resolution: [1920, 1080],
    fps: 24,
    frame_count: 240,
    total_duration_sec: 10,
    story_digest_sha256: '3cd46429199a081993847c01e6532ad27e3a8c34571cbeb2bfdf2f34d6d8542e',
    shots: [
      {
        shot_id: 'S001',
        scene_number: 1,
        beat_id: 'B001',
        beat_title: 'Opening Hook',
        narrative_intent: 'HOOK',
        duration_sec: 6,
        in_frame: 0,
        out_frame: 144,
        duration_frames: 144,
        visual_prompt: '[INT. WATCHTOWER - NIGHT | HOOK | Dolly] Opening Hook — Rain beads on brass compass glass.',
        dialogue_lines: [{ character: 'LIN', text: 'Hold steady and listen to the harbor bell.' }],
        optics: { focal_length_mm: 85, aperture_f: 2.0, depth_of_field_target: 'eyes_shallow', camera_rig: 'dolly' },
        lighting_mood: { key_fill_ratio: '2:1', color_temp_k: 4300, palette_hex: ['#1B2230', '#D9A441', '#EEF1F6'], contrast_curve: 'hard_high' },
        audio_beat_map: {
          symbolic_tts_anchors: [{
            anchor_id: 'L001', beat_id: 'B001', shot_id: 'S001', frame: 0,
            text: 'Hold steady and listen to the harbor bell.', tts_text: 'Hold steady and listen to the harbor bell.',
            budget_duration_sec: 6.0, speech_rate: 4.0, target_offset_sec: 0.0, target_phase: 'setup', estimated_duration_sec: 3.04,
          }],
          bgm_energy_curve: [{ time_sec: 0.0, energy: 0.4 }, { time_sec: 6.0, energy: 0.9 }],
          sfx_cue_ids: ['SFX_S001_00_steady_rain', 'SFX_S001_01_brass_resonance'],
        },
        spatial_constraints: { required_3d_assets: [], blocking_zone: 'center_close_third', render_tier: 'proxy_l1_animatic', ref_class: 'l1_blockout' },
        compliance_anchor_refs: ['L1_CLEAN_COPY'],
      },
      {
        shot_id: 'S002',
        scene_number: 2,
        beat_id: 'B002',
        beat_title: 'Lantern Payoff',
        narrative_intent: 'PAYOFF',
        duration_sec: 4,
        in_frame: 144,
        out_frame: 240,
        duration_frames: 96,
        visual_prompt: '[EXT. HARBOR PIER - NIGHT | PAYOFF | Crane] Lantern Payoff — Warm lantern light cuts through sea mist.',
        dialogue_lines: [{ character: 'LIN', text: 'We are clear.' }],
        optics: { focal_length_mm: 50, aperture_f: 5.6, depth_of_field_target: 'hero_subject', camera_rig: 'crane' },
        lighting_mood: { key_fill_ratio: '2:1', color_temp_k: 5600, palette_hex: ['#1E2A38', '#D9A441', '#FFF4D6'], contrast_curve: 'neutral_linear' },
        audio_beat_map: {
          symbolic_tts_anchors: [{
            anchor_id: 'L001', beat_id: 'B002', shot_id: 'S002', frame: 144,
            text: 'We are clear.', tts_text: 'We are clear.',
            budget_duration_sec: 4.0, speech_rate: 4.0, target_offset_sec: 0.0, target_phase: 'setup', estimated_duration_sec: 1.14,
          }],
          bgm_energy_curve: [{ time_sec: 0.0, energy: 0.6 }, { time_sec: 4.0, energy: 0.5 }],
          sfx_cue_ids: ['SFX_S002_00_foghorn', 'SFX_S002_01_water_lap'],
        },
        spatial_constraints: { required_3d_assets: [], blocking_zone: 'center_resolved', render_tier: 'proxy_l1_animatic', ref_class: 'l1_blockout' },
        compliance_anchor_refs: [],
      },
    ],
    appendix_anchors: ['Verified indoor lighting rig.'],
  };
}

test('01. core/api 桶导出 ingestDirectorSpec 且 CLI 端到端原子产出三件套与校验回执', async () => {
  assert.equal(apiBarrel.ingestDirectorSpec, ingestDirectorSpec);
  assert.equal(apiBarrel.INGEST_RECEIPT_VERSION, INGEST_RECEIPT_VERSION);
  const spec = scripterPr50Fixture();
  const expectedPlan = compileDirectorSpecToFilmIR(spec);
  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'director.spec.v2.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(specPath, JSON.stringify(spec, null, 2));
    const cli = await runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']);
    assert.equal(cli.code, 0, cli.stderr);
    const summary = JSON.parse(cli.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.schema_version, INGEST_RECEIPT_VERSION);
    assert.equal(summary.validate_film_ir, 'pass');
    assert.equal(summary.lock_hash, expectedPlan.lockHash);
    assert.equal(summary.shots, 2);
    assert.equal(summary.events, 6);
    assert.deepEqual(summary.resolution, [1920, 1080]);
    const receipt = JSON.parse(readFileSync(path.join(outDir, 'ingest-receipt.json'), 'utf8'));
    assert.equal(receipt.outputs.film_ir.sha256, sha256File(path.join(outDir, 'film-ir.json')));
    assert.equal(receipt.outputs.timeline_otio.sha256, sha256File(path.join(outDir, 'timeline.otio')));
  });
});

test('02. 负测：CLI 缺失文件、坏 JSON、符号链接逃逸与未知参数均 Fail-Closed 非 0 退出且零产物', async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, 'missing.json');
    const badJson = path.join(dir, 'bad.json');
    const realSpec = path.join(dir, 'real.json');
    const symSpec = path.join(dir, 'link.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(badJson, '{not valid json');
    writeFileSync(realSpec, JSON.stringify(scripterPr50Fixture()));
    symlinkSync(realSpec, symSpec);
    for (const args of [
      ['--input', missing, '--out-dir', outDir, '--json'],
      ['--input', badJson, '--out-dir', outDir, '--json'],
      ['--input', symSpec, '--out-dir', outDir, '--json'],
      ['--input', dir, '--out-dir', outDir, '--json'],
      ['--unknown-flag', '--json'],
      ['--json'],
    ]) {
      const res = await runIngestCli(args);
      assert.notEqual(res.code, 0, `expected non-zero for ${args.join(' ')}`);
      const errObj = JSON.parse(res.stderr);
      assert.equal(errObj.ok, false);
      assert.ok(typeof errObj.error?.code === 'string');
    }
    assert.equal(readdirSync(dir).includes('out'), false, '失败时不得创建输出目录或残骸');
    await assert.rejects(() => ingestDirectorSpec(symSpec), (e) => e instanceof CoreError && e.code === 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
  });
});

test('03. 负测：CLI 输出目录指向常规文件或符号链接时 Fail-Closed 非 0 退出且零残骸', async () => {
  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'director.spec.v2.json');
    const blockingFile = path.join(dir, 'not-a-dir');
    const symOut = path.join(dir, 'sym-out');
    writeFileSync(specPath, JSON.stringify(scripterPr50Fixture()));
    writeFileSync(blockingFile, 'occupied');
    symlinkSync(dir, symOut);
    const expectedCodes = { [blockingFile]: 'INVALID_ARGUMENT', [symOut]: 'DIRECTORSPEC_SYMLINK_FORBIDDEN' };
    for (const out of [blockingFile, symOut]) {
      const res = await runIngestCli(['--input', specPath, '--out-dir', out, '--json']);
      assert.notEqual(res.code, 0);
      const errObj = JSON.parse(res.stderr);
      assert.equal(errObj.ok, false);
      assert.equal(errObj.error?.code, expectedCodes[out]);
    }
    assert.equal(readFileSync(blockingFile, 'utf8'), 'occupied');
  });
});

test('04. 负测（Codex P2 #1）：已有输出目录且 timeline.otio 被目录占用时失败并逐字节保留原 film-ir.json 与 ingest-receipt.json', async () => {
  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'director.spec.v2.json');
    const outDir = path.join(dir, 'out');
    const origFilmIr = '{"sentinel":"original-film-ir"}\n';
    const origReceipt = '{"sentinel":"original-receipt"}\n';
    mkdirSync(path.join(outDir, 'timeline.otio'), { recursive: true });
    writeFileSync(specPath, JSON.stringify(scripterPr50Fixture()));
    writeFileSync(path.join(outDir, 'film-ir.json'), origFilmIr);
    writeFileSync(path.join(outDir, 'ingest-receipt.json'), origReceipt);
    const res = await runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']);
    assert.notEqual(res.code, 0);
    const errObj = JSON.parse(res.stderr);
    assert.equal(errObj.ok, false);
    assert.match(errObj.error.message, /EISDIR|timeline\.otio/);
    assert.equal(readFileSync(path.join(outDir, 'film-ir.json'), 'utf8'), origFilmIr);
    assert.equal(readFileSync(path.join(outDir, 'ingest-receipt.json'), 'utf8'), origReceipt);
    assert.deepEqual(readdirSync(outDir).sort(), ['film-ir.json', 'ingest-receipt.json', 'timeline.otio']);
  });
});

test('05. 8 轮并发 CLI 稳定性自压：输出哈希 100% 一致且零 .tmp 残骸', async () => {
  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'director.spec.v2.json');
    writeFileSync(specPath, JSON.stringify(scripterPr50Fixture()));
    const results = await Promise.all(Array.from({ length: 8 }, async (_, idx) => {
      const outDir = path.join(dir, `run-${idx}`);
      const res = await runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']);
      assert.equal(res.code, 0, `round ${idx} stderr: ${res.stderr}`);
      assert.deepEqual(readdirSync(outDir).sort(), ['film-ir.json', 'ingest-receipt.json', 'timeline.otio']);
      return JSON.parse(res.stdout).lock_hash;
    }));
    assert.equal(new Set(results).size, 1, '8 轮并发 lock_hash 必须完全一致');
  });
});

function assertConsistentTriple(outDir, candidates) {
  const receipt = JSON.parse(readFileSync(path.join(outDir, 'ingest-receipt.json'), 'utf8'));
  const filmIr = JSON.parse(readFileSync(path.join(outDir, 'film-ir.json'), 'utf8'));
  const otio = JSON.parse(readFileSync(path.join(outDir, 'timeline.otio'), 'utf8'));
  assert.equal(receipt.outputs.film_ir.sha256, sha256File(path.join(outDir, 'film-ir.json')), 'film-ir.json 哈希必须与 receipt 记录一致');
  assert.equal(receipt.outputs.timeline_otio.sha256, sha256File(path.join(outDir, 'timeline.otio')), 'timeline.otio 哈希必须与 receipt 记录一致');
  assert.equal(filmIr.id, receipt.film_id, 'film-ir.json id 必须等于 receipt film_id');
  const title = filmIr.extensions?.['beiming.directorspec']?.project_title;
  assert.equal(otio.metadata?.['beiming.directorspec']?.project_title, title, 'timeline.otio 标题必须与 film-ir.json 同属一份 spec');
  const winner = candidates.find(c => c.film_id === receipt.film_id && c.title === title);
  assert.ok(winner, `磁盘三件套必须 100% 属于同一份完整 spec（film_id=${receipt.film_id} title=${title}）`);
  return { receipt, winner };
}

function assertZeroResidue(outDir) {
  const names = readdirSync(outDir).sort();
  assert.deepEqual(names, ['film-ir.json', 'ingest-receipt.json', 'timeline.otio'], `outDir 不得残留锁文件或临时文件: ${names.join(', ')}`);
}

function variantSpec(filmId, title) {
  const spec = JSON.parse(JSON.stringify(scripterPr50Fixture()));
  spec.film_id = filmId;
  spec.project_title = title;
  return spec;
}

test('07. 同 outDir 进程内并发（Codex R2 Fix-1）：8 个 ingestDirectorSpec 竞争写入，落盘三件套哈希 100% 属于同一份 spec 且零锁残留', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'shared-out');
    const participants = Array.from({ length: 8 }, (_, i) => {
      const filmId = `conc-inproc-film-${i}`;
      return { spec: variantSpec(filmId, `InProc Title ${i}`), film_id: filmId, title: `InProc Title ${i}` };
    });
    const results = await Promise.all(participants.map(p => ingestDirectorSpec(p.spec, { outDir })));
    assert.equal(new Set(results.map(r => r.receipt.film_id)).size, 8, '8 个并发调用必须全部成功且 film_id 各不相同');
    const { receipt, winner } = assertConsistentTriple(outDir, participants);
    const winnerResult = results.find(r => r.receipt.film_id === winner.film_id);
    assert.deepEqual(receipt, winnerResult.receipt, '磁盘 receipt 必须与胜者进程内回执完全一致');
    assert.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'film-ir.json'), 'utf8')), winnerResult.filmIr, '磁盘 film-ir.json 必须与胜者进程内 FilmIR 完全一致');
    assertZeroResidue(outDir);
  });
});

test('08. 8 轮并发 CLI 稳定性自压（Codex R2 Fix-1）：每轮 4 个真实子进程竞争写入同一 outDir 的不同 spec，三件套零撕裂零锁残留', async () => {
  const ROUNDS = 8, PER_ROUND = 4;
  let cliSamples = 0;
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'shared-out');
    for (let round = 0; round < ROUNDS; round++) {
      const candidates = [], procs = [];
      for (let p = 0; p < PER_ROUND; p++) {
        const filmId = `r${round}-film-${p}`;
        const title = `Round ${round} Title ${p}`;
        const specPath = path.join(dir, `spec-r${round}-${p}.json`);
        writeFileSync(specPath, JSON.stringify(variantSpec(filmId, title)));
        candidates.push({ film_id: filmId, title });
        procs.push(runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']));
      }
      const exits = await Promise.all(procs);
      for (const [i, res] of exits.entries()) assert.equal(res.code, 0, `round ${round} proc ${i} stderr: ${res.stderr}`);
      assertConsistentTriple(outDir, candidates);
      assertZeroResidue(outDir);
      cliSamples += PER_ROUND;
    }
    assert.equal(cliSamples, ROUNDS * PER_ROUND, '0 样本判 FAIL：必须跑满真实并发样本');
    console.log(`concurrent_same_dir_rounds=${ROUNDS} participants_per_round=${PER_ROUND} cli_samples=${cliSamples} tears=0 lock_residue=0`);
  });
});

test('09. 负测（P1-3）：空/空白 outDir、悬空 symlink、父目录 symlink 逃逸与 allowedRoot 越界全部 Fail-Closed 且零副作用', async () => {
  await withTempDir(async (dir) => {
    const spec = scripterPr50Fixture();
    const specPath = path.join(dir, 'director.spec.v2.json');
    const cleanCwd = path.join(dir, 'clean-cwd');
    const externalDir = path.join(dir, 'external');
    const allowedRoot = path.join(dir, 'allowed');
    const siblingDir = path.join(dir, 'allowed-sibling');
    const linkDir = path.join(dir, 'link-dir');
    const linkInRoot = path.join(allowedRoot, 'link-in-root');
    const danglingLink = path.join(dir, 'dangling-out');
    const nonexistentTarget = path.join(dir, 'no-such-dir');
    const outsideViaDotDot = path.join(allowedRoot, '..', 'outside-dotdot');
    mkdirSync(cleanCwd, { recursive: true });
    mkdirSync(path.join(externalDir, 'existing-nested'), { recursive: true });
    mkdirSync(allowedRoot, { recursive: true });
    writeFileSync(specPath, JSON.stringify(spec));
    symlinkSync(externalDir, linkDir);
    symlinkSync(externalDir, linkInRoot);
    symlinkSync(nonexistentTarget, danglingLink);

    let negSamples = 0;
    const assertRejectsCode = async (label, fn, code) => {
      await assert.rejects(fn, (e) => {
        assert.ok(e instanceof CoreError, `${label} 必须抛 CoreError，实际收到: ${e}`);
        assert.equal(e.code, code, `${label} 错误码不匹配`);
        return true;
      });
      negSamples += 1;
    };

    for (const badOut of ['', '   ', '\t\n', 'bad\0out', 123]) {
      await assertRejectsCode(`empty/invalid outDir=${JSON.stringify(badOut)}`, () => ingestDirectorSpec(spec, { outDir: badOut }), 'INVALID_ARGUMENT');
    }
    for (const badOut of ['', '   ']) {
      const cli = await runIngestCli(['--input', specPath, '--out-dir', badOut, '--json'], { cwd: cleanCwd });
      assert.notEqual(cli.code, 0, `CLI outDir=${JSON.stringify(badOut)} 必须非 0 退出`);
      const errObj = JSON.parse(cli.stderr);
      assert.equal(errObj.ok, false);
      assert.equal(errObj.error?.code, 'INVALID_ARGUMENT');
      negSamples += 1;
    }
    assert.deepEqual(readdirSync(cleanCwd), [], '空/空白 outDir 绝不得污染 process.cwd()');

    await assertRejectsCode('dangling symlink outDir (API)', () => ingestDirectorSpec(spec, { outDir: danglingLink }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    const danglingCli = await runIngestCli(['--input', specPath, '--out-dir', danglingLink, '--json']);
    assert.notEqual(danglingCli.code, 0);
    assert.equal(JSON.parse(danglingCli.stderr).error?.code, 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    negSamples += 1;

    await assertRejectsCode('parent symlink escape', () => ingestDirectorSpec(spec, { outDir: path.join(linkDir, 'escaped') }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    await assertRejectsCode('parent symlink nested missing escape', () => ingestDirectorSpec(spec, { outDir: path.join(linkDir, 'nested', 'escaped') }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    await assertRejectsCode('parent symlink nested existing escape', () => ingestDirectorSpec(spec, { outDir: path.join(linkDir, 'existing-nested', 'escaped') }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    assert.deepEqual(readdirSync(externalDir).sort(), ['existing-nested'], '父目录 symlink 逃逸绝不得在外部创建目录或文件');
    assert.deepEqual(readdirSync(path.join(externalDir, 'existing-nested')), [], '父目录 symlink 嵌套逃逸绝不得在外部创建目录或文件');

    await assertRejectsCode('allowedRoot direct .. escape', () => ingestDirectorSpec(spec, { outDir: outsideViaDotDot, allowedRoot }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    await assertRejectsCode('allowedRoot sibling prefix escape', () => ingestDirectorSpec(spec, { outDir: path.join(siblingDir, 'out'), allowedRoot }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    await assertRejectsCode('allowedRoot symlink escape', () => ingestDirectorSpec(spec, { outDir: path.join(linkInRoot, 'escaped'), allowedRoot }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    assert.equal(readdirSync(dir).includes('outside-dotdot'), false, '越界目录不得被创建');
    assert.equal(readdirSync(dir).includes('allowed-sibling'), false, '前缀相似越界目录不得被创建');
    assert.deepEqual(readdirSync(externalDir).sort(), ['existing-nested'], 'allowedRoot symlink 逃逸不得写入外部目录');

    const validOut = path.join(allowedRoot, 'sub', 'valid-out');
    const ok = await ingestDirectorSpec(spec, { outDir: validOut, allowedRoot });
    assert.equal(ok.ok, true);
    assertZeroResidue(validOut);

    const badAnchor = JSON.parse(JSON.stringify(spec));
    badAnchor.shots[0].audio_beat_map.symbolic_tts_anchors[0].shot_id = 'S999';
    await assertRejectsCode('P1-1 cross-shot S999', () => ingestDirectorSpec(badAnchor), 'INVALID_VALUE');

    assert.ok(negSamples >= 12, `P1-3 负测样本分母必须 >= 12，实际 ${negSamples}`);
    console.log(`p1_3_neg_samples=${negSamples} cwd_polluted=0 external_writes=0`);
  });
});

test('10. 负测与正测（P1-4）：经符号链接执行 CLI 必须 Fail-Closed 拦截未知参数且合法调用正常返回 JSON', async () => {
  await withTempDir(async (dir) => {
    const cliLink = path.join(dir, 'link-ingest.mjs');
    const specPath = path.join(dir, 'director.spec.v2.json');
    const outDir = path.join(dir, 'out');
    symlinkSync(INGEST_CLI, cliLink);
    writeFileSync(specPath, JSON.stringify(scripterPr50Fixture()));

    const bad = await runIngestCli(['--unknown-flag', '--json'], { cli: cliLink });
    assert.notEqual(bad.code, 0, '经 symlink 执行 --unknown-flag 绝不得静默 exit 0');
    const errObj = JSON.parse(bad.stderr);
    assert.equal(errObj.ok, false);
    assert.equal(errObj.error?.code, 'INVALID_ARGUMENT');

    const ok = await runIngestCli(['--input', specPath, '--out-dir', outDir, '--json'], { cli: cliLink });
    assert.equal(ok.code, 0, ok.stderr);
    const summary = JSON.parse(ok.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.validate_film_ir, 'pass');
    assertZeroResidue(outDir);
    console.log('p1_4_symlink_cli_neg=pass p1_4_symlink_cli_pos=pass');
  });
});

test('11. 复验（P1-2）：同 outDir 30 轮并发双写（进程内 + CLI 子进程竞争）0 次 receipt SHA-256 撕裂且 0 锁残留', async () => {
  const ROUNDS = 30;
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'shared-out-30');
    for (let round = 0; round < ROUNDS; round++) {
      const inProcId = `p12-r${round}-inproc`;
      const inProcTitle = `P12 Round ${round} InProc`;
      const cliId = `p12-r${round}-cli`;
      const cliTitle = `P12 Round ${round} CLI`;
      const specPath = path.join(dir, `p12-r${round}-cli.json`);
      writeFileSync(specPath, JSON.stringify(variantSpec(cliId, cliTitle)));
      const candidates = [
        { film_id: inProcId, title: inProcTitle },
        { film_id: cliId, title: cliTitle },
      ];
      const [inProcRes, cliRes] = await Promise.all([
        ingestDirectorSpec(variantSpec(inProcId, inProcTitle), { outDir }),
        runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']),
      ]);
      assert.equal(inProcRes.ok, true);
      assert.equal(cliRes.code, 0, `round ${round} cli stderr: ${cliRes.stderr}`);
      assertConsistentTriple(outDir, candidates);
      assertZeroResidue(outDir);
    }
    console.log(`p1_2_concurrent_rounds=${ROUNDS} tears=0 lock_residue=0`);
  });
});

const LOCK_NAME = '.beiming-ingest.lock';

async function rejectsCore(label, fn, code) {
  await assert.rejects(fn, (e) => {
    assert.ok(e instanceof CoreError, `${label} 必须抛 CoreError，实际收到: ${e}`);
    assert.equal(e.code, code, `${label} 错误码不匹配`);
    return true;
  });
}

test('12. 负测（P1-1）：outDir 锁路径被悬空软链 / 外部文件软链 / 目录占据时 <500ms Fail-Closed 且外部目标零改写', async () => {
  await withTempDir(async (dir) => {
    const spec = scripterPr50Fixture();
    const external = path.join(dir, 'external.txt');
    writeFileSync(external, 'external-sentinel');
    const danglingTarget = path.join(dir, 'no-such-target');
    const danglingMissingParent = path.join(dir, 'no-such-dir');
    const cases = [
      ['dangling', (out) => symlinkSync(danglingTarget, path.join(out, LOCK_NAME))],
      ['dangling-missing-parent', (out) => symlinkSync(path.join(danglingMissingParent, 'target'), path.join(out, LOCK_NAME))],
      ['external-file', (out) => symlinkSync(external, path.join(out, LOCK_NAME))],
      ['directory', (out) => mkdirSync(path.join(out, LOCK_NAME))],
    ];
    const timings = {};
    for (const [label, plant] of cases) {
      const out = path.join(dir, `out-${label}`);
      mkdirSync(out);
      plant(out);
      // watchdog: 锁异常路径 fail-closed 上界防护（防退化回 30s 忙等），非功能断言尺子
      const t0 = performance.now();
      await rejectsCore(label, () => ingestDirectorSpec(spec, { outDir: out }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
      // watchdog: 锁异常路径 fail-closed 上界防护（防退化回 30s 忙等），非功能断言尺子
      timings[label] = Math.round(performance.now() - t0);
      assert.ok(timings[label] < 500, `${label} 锁必须立即失败，实际 ${timings[label]}ms`);
      assert.deepEqual(readdirSync(out), [LOCK_NAME], `${label} 失败后不得产出三件套`);
    }
    assert.equal(existsSync(danglingTarget), false, '悬空软链目标文件不得被创建');
    assert.equal(existsSync(danglingMissingParent), false, '悬空软链缺失父目录不得被创建');
    assert.equal(readFileSync(external, 'utf8'), 'external-sentinel', '外部文件不得被改写或删除');
    console.log(`p1_1_lock_ms=${JSON.stringify(timings)} samples=${cases.length}`);
  });
});

test('13. 回归（P1-2）：allowedRoot 位于软链祖先之下时 outDir === allowedRoot 与其子目录正常通过，root 内部软链仍 100% 拦截', async () => {
  await withTempDir(async (dir) => {
    const spec = scripterPr50Fixture();
    const realParent = path.join(dir, 'real-parent');
    const linkParent = path.join(dir, 'link-parent');
    const outside = path.join(dir, 'outside');
    mkdirSync(path.join(realParent, 'root'), { recursive: true });
    mkdirSync(outside);
    symlinkSync(realParent, linkParent);
    symlinkSync(outside, path.join(realParent, 'root', 'inner-link'));
    const specPath = path.join(realParent, 'root', 'spec.json');
    writeFileSync(specPath, JSON.stringify(spec));
    let pos = 0;
    for (const allowedRoot of [path.join(linkParent, 'root'), path.join(realParent, 'root')]) {
      for (const outDir of [allowedRoot, path.join(allowedRoot, 'nested', 'sub')]) {
        const ok = await ingestDirectorSpec(specPath, { outDir, allowedRoot });
        assert.equal(ok.ok, true);
        assertConsistentTriple(outDir, [{ film_id: spec.film_id, title: spec.project_title }]);
        pos += 1;
      }
      await rejectsCore('inner-link', () => ingestDirectorSpec(spec, { outDir: path.join(allowedRoot, 'inner-link'), allowedRoot }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
      await rejectsCore('inner-link/escaped', () => ingestDirectorSpec(spec, { outDir: path.join(allowedRoot, 'inner-link', 'escaped'), allowedRoot }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
      await rejectsCore('symlink spec input', () => ingestDirectorSpec(path.join(allowedRoot, 'inner-link', 'spec.json'), { allowedRoot }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
    }
    assert.deepEqual(readdirSync(outside), [], 'root 内部软链不得写入外部目录');
    assert.equal(pos, 4, '0 样本判 FAIL');
    console.log(`p1_2_symlink_ancestor_pass=${pos} root_inner_symlink_blocked=${3 * 2} external_writes=0`);
  });
});

test('14. 负测（P1-3）：超大输入、软链输入（直接/父目录）与非法 allowedRoot 全部抛 CoreError 零裸错泄漏', async () => {
  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'spec.json');
    const allowedRoot = path.join(dir, 'allowed');
    const linkDir = path.join(dir, 'link-dir');
    mkdirSync(allowedRoot);
    writeFileSync(specPath, JSON.stringify(scripterPr50Fixture()));
    symlinkSync(allowedRoot, linkDir);
    mkdirSync(path.join(allowedRoot, 'a-dir'));
    symlinkSync(specPath, path.join(allowedRoot, 'direct-link.json'));
    writeFileSync(path.join(allowedRoot, 'huge.json'), Buffer.alloc(MAX_SPEC_BYTES + 1, 0x20));
    let neg = 0;
    await rejectsCore('oversized', () => ingestDirectorSpec(path.join(allowedRoot, 'huge.json'), { allowedRoot }), 'INVALID_ARGUMENT'); neg += 1;
    const SYM = 'DIRECTORSPEC_SYMLINK_FORBIDDEN', ARG = 'INVALID_ARGUMENT';
    for (const [input, code] of [
      [path.join(allowedRoot, 'direct-link.json'), SYM], [path.join(linkDir, 'spec.json'), SYM],
      [path.join(dir, 'no-such.json'), SYM],
      [path.join(allowedRoot, 'no-such.json'), ARG], [path.join(allowedRoot, 'a-dir'), ARG], ['', ARG], ['  ', ARG], ['bad\0path', ARG],
    ]) {
      await rejectsCore(`input=${input}`, () => ingestDirectorSpec(input, { allowedRoot }), code); neg += 1;
    }
    for (const input of [123, null]) {
      await rejectsCore(`non-string input=${typeof input}`, () => ingestDirectorSpec(input), 'INVALID_ARGUMENT'); neg += 1;
    }
    const asFile = path.join(dir, 'as-file');
    writeFileSync(asFile, 'x');
    const badRoots = [path.join(dir, 'no-such-root'), asFile, 123, null, {}, '', '   ', `bad\0root`];
    for (const bad of badRoots) {
      await rejectsCore(`allowedRoot=${String(bad)}`, () => ingestDirectorSpec(specPath, { allowedRoot: bad }), 'INVALID_ARGUMENT'); neg += 1;
      await rejectsCore(`object input allowedRoot=${String(bad)}`, () => ingestDirectorSpec(scripterPr50Fixture(), { allowedRoot: bad }), 'INVALID_ARGUMENT'); neg += 1;
    }
    await rejectsCore('outDir bad allowedRoot', () => ingestDirectorSpec(scripterPr50Fixture(), { outDir: allowedRoot, allowedRoot: 123 }), 'INVALID_ARGUMENT'); neg += 1;
    if (process.platform !== 'win32') {
      const fifoPath = path.join(allowedRoot, 'spec.fifo');
      await execFileAsync('mkfifo', [fifoPath]);
      // watchdog: POSIX FIFO 输入立即拒绝防护（防事件循环挂起），非功能断言尺子
      const t0 = performance.now();
      await rejectsCore('posix fifo input', () => ingestDirectorSpec(fifoPath, { allowedRoot }), ARG);
      // watchdog: POSIX FIFO 输入立即拒绝防护（防事件循环挂起），非功能断言尺子
      const fifoMs = Math.round(performance.now() - t0);
      assert.ok(fifoMs < 500, `POSIX FIFO 输入必须立即拒绝且不挂起，实际 ${fifoMs}ms`);
      neg += 1;
    }
    assert.ok(neg >= 28, `负测样本分母必须 >= 28，实际 ${neg}`);
    console.log(`p1_3_neg_samples=${neg} max_spec_bytes=${MAX_SPEC_BYTES}`);
  });
});

test('15. 回归（Cycle 4 P1）：10 轮×4 并发 stale 锁竞争恢复，40/40 成功、0 裸 ENOENT、0 撕裂、0 锁残留', async () => {
  const ROUNDS = 10, PER_ROUND = 4;
  let totalSamples = 0, rawEnoent = 0, tears = 0, lockResidue = 0;
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'stale-shared-out');
    mkdirSync(outDir, { recursive: true });
    const lockPath = path.join(outDir, LOCK_NAME);
    const staleDate = new Date('2020-01-01T00:00:00.000Z');
    for (let round = 0; round < ROUNDS; round++) {
      writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: 'stale-host', created_at: staleDate.toISOString() }));
      utimesSync(lockPath, staleDate, staleDate);
      const participants = Array.from({ length: PER_ROUND }, (_, i) => {
        const filmId = `stale-r${round}-film-${i}`;
        const title = `Stale Round ${round} Title ${i}`;
        return { spec: variantSpec(filmId, title), film_id: filmId, title };
      });
      const settled = await Promise.allSettled(participants.map(p => ingestDirectorSpec(p.spec, { outDir })));
      totalSamples += settled.length;
      const fulfilled = [];
      const failures = [];
      for (const item of settled) {
        if (item.status === 'fulfilled') {
          fulfilled.push(item.value);
        } else {
          if (item.reason?.code === 'ENOENT' && !(item.reason instanceof CoreError)) rawEnoent += 1;
          failures.push(item.reason);
        }
      }
      assert.equal(rawEnoent, 0, `round ${round} 捕获裸 ENOENT: ${failures.map(e => `${e?.code ?? 'ERR'}:${e?.message ?? e}`).join('; ')}`);
      assert.equal(failures.length, 0, `round ${round} 存在失败: ${failures.map(e => `${e?.code ?? 'ERR'}:${e?.message ?? e}`).join('; ')}`);
      assert.equal(new Set(fulfilled.map(r => r.receipt.film_id)).size, PER_ROUND, `round ${round} 必须 4/4 成功且 film_id 各不相同`);
      try {
        assertConsistentTriple(outDir, participants);
      } catch (err) {
        tears += 1;
        throw err;
      }
      try {
        assertZeroResidue(outDir);
      } catch (err) {
        lockResidue += 1;
        throw err;
      }
    }
    assert.equal(totalSamples, ROUNDS * PER_ROUND, '0 样本判 FAIL：必须跑满 40 次真实并发 stale 锁样本');
    console.log(`stale_lock_rounds=${ROUNDS} stale_lock_samples=${totalSamples} raw_enoent=${rawEnoent} tears=${tears} lock_residue=${lockResidue}`);
  });
});

function fsErr(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

test('16. 回归（Windows NTFS delete-pending）：win32 下 open(wx) 前 2 次返回 EPERM 第 3 次成功，且严格先 close 再 unlink、零锁残留', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'win-transient-out');
    mkdirSync(outDir, { recursive: true });
    const trace = [];
    const sleepDelays = [];
    let openCalls = 0;
    let lstatTransientLeft = 1;
    const fsOps = {
      lstat: async (p) => {
        if (lstatTransientLeft > 0) {
          lstatTransientLeft -= 1;
          trace.push('lstat:EPERM');
          throw fsErr('EPERM', `operation not permitted, lstat '${p}'`);
        }
        return lstatAsync(p);
      },
      open: async (p, flags, mode) => {
        openCalls += 1;
        if (openCalls <= 2) {
          trace.push('open:EPERM');
          throw fsErr('EPERM', `operation not permitted, open '${p}'`);
        }
        const fh = await openAsync(p, flags, mode);
        trace.push('open:ok');
        const origClose = fh.close.bind(fh);
        fh.close = async () => {
          trace.push('close');
          return origClose();
        };
        return fh;
      },
      unlink: async (p) => {
        trace.push('unlink');
        return unlinkAsync(p);
      },
    };
    const lock = await acquireOutDirLock(outDir, {
      fsOps,
      platform: 'win32',
      sleepFn: async (ms) => { sleepDelays.push(ms); },
    });
    assert.equal(openCalls, 3, 'win32 前 2 次 delete-pending EPERM 后第 3 次必须成功');
    assert.equal(sleepDelays.length, 3, '1 次 lstat EPERM + 2 次 open EPERM 应各退避 1 次');
    assert.deepEqual(readdirSync(outDir), [LOCK_NAME], '持锁期间锁文件必须存在');
    await releaseOutDirLock(lock, { fsOps, platform: 'win32', sleepFn: async (ms) => { sleepDelays.push(ms); } });
    assert.equal(trace.indexOf('close') < trace.indexOf('unlink'), true, `必须先 close() 再 unlink(): ${trace.join(' -> ')}`);
    assert.deepEqual(readdirSync(outDir), [], '释放锁后必须零锁残留');

    let ebusyCalls = 0;
    const ebusyDelays = [];
    const ebusyFs = {
      lstat: lstatAsync,
      open: async (p, flags, mode) => {
        ebusyCalls += 1;
        if (ebusyCalls === 1) throw fsErr('EBUSY', `resource busy, open '${p}'`);
        return openAsync(p, flags, mode);
      },
      unlink: unlinkAsync,
    };
    const lock2 = await acquireOutDirLock(outDir, { fsOps: ebusyFs, platform: 'win32', sleepFn: async (ms) => { ebusyDelays.push(ms); } });
    assert.equal(ebusyCalls, 2);
    assert.equal(ebusyDelays.length, 1);
    await releaseOutDirLock(lock2, { fsOps: ebusyFs, platform: 'win32', sleepFn: async () => {} });
    assert.deepEqual(readdirSync(outDir), [], 'EBUSY 恢复后释放锁必须零锁残留');
    console.log(`win_delete_pending_samples=2 open_eperm_calls=${openCalls} ebusy_calls=${ebusyCalls} close_before_unlink=true lock_residue=0`);
  });
});

test('17. 负测（Fail-Closed）：非 win32 遇到 EPERM 立即拒绝，win32 持续 EPERM 在有界预算内返回 DIRECTORSPEC_OUTDIR_LOCK_FAILED', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'win-failclosed-out');
    const symOut = path.join(dir, 'sym-lock-out');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(symOut, { recursive: true });
    symlinkSync(path.join(dir, 'no-such-target'), path.join(symOut, LOCK_NAME));
    let negSamples = 0;

    // 非 win32（linux / darwin）遇 EPERM / EACCES 必须 0 重试立刻 Fail-Closed。
    for (const [platform, code] of [['linux', 'EPERM'], ['darwin', 'EACCES']]) {
      let calls = 0, sleeps = 0;
      const fsOps = {
        lstat: lstatAsync,
        open: async (p) => { calls += 1; throw fsErr(code, `denied, open '${p}'`); },
        unlink: unlinkAsync,
      };
      await rejectsCore(`${platform}-${code}`, () => acquireOutDirLock(outDir, { fsOps, platform, sleepFn: async () => { sleeps += 1; } }), 'DIRECTORSPEC_OUTDIR_LOCK_FAILED');
      assert.equal(calls, 1, `${platform} ${code} 不得重试`);
      assert.equal(sleeps, 0, `${platform} ${code} 不得退避等待`);
      negSamples += 1;
    }

    // win32 持续 EPERM（真正无写权限目录）必须在有界重试后 Fail-Closed 抛 DIRECTORSPEC_OUTDIR_LOCK_FAILED。
    {
      let calls = 0, sleeps = 0;
      const fsOps = {
        lstat: lstatAsync,
        open: async (p) => { calls += 1; throw fsErr('EPERM', `operation not permitted, open '${p}'`); },
        unlink: unlinkAsync,
      };
      await rejectsCore('win32-persistent-open-eperm', () => acquireOutDirLock(outDir, { fsOps, platform: 'win32', sleepFn: async () => { sleeps += 1; } }), 'DIRECTORSPEC_OUTDIR_LOCK_FAILED');
      assert.ok(calls > 1 && calls <= 10, `win32 持续 EPERM 必须有界重试（实测 calls=${calls}）`);
      assert.equal(sleeps, calls - 1);
      negSamples += 1;
    }

    // win32 open 抛 EPERM 但 lstat 显示锁路径为软链：必须 0 重试立即抛 DIRECTORSPEC_SYMLINK_FORBIDDEN。
    {
      let calls = 0, sleeps = 0;
      const fsOps = {
        lstat: lstatAsync,
        open: async (p) => { calls += 1; throw fsErr('EPERM', `operation not permitted, open '${p}'`); },
        unlink: unlinkAsync,
      };
      await rejectsCore('win32-symlink-eperm', () => acquireOutDirLock(symOut, { fsOps, platform: 'win32', sleepFn: async () => { sleeps += 1; } }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
      assert.equal(calls, 0, '预检 lstat 应先于 open 拦截软链');
      assert.equal(sleeps, 0);
      negSamples += 1;
    }

    // win32 open 抛 EPERM 且竞态期间被换成软链（复核 lstat 发现软链）：必须 0 重试立即拦截。
    {
      let lstatCalls = 0, openCalls = 0, sleeps = 0;
      const fsOps = {
        lstat: async () => {
          lstatCalls += 1;
          if (lstatCalls === 1) throw fsErr('ENOENT', 'missing');
          return { isSymbolicLink: () => true, isFile: () => false };
        },
        open: async (p) => { openCalls += 1; throw fsErr('EPERM', `operation not permitted, open '${p}'`); },
        unlink: unlinkAsync,
      };
      await rejectsCore('win32-race-symlink-eperm', () => acquireOutDirLock(outDir, { fsOps, platform: 'win32', sleepFn: async () => { sleeps += 1; } }), 'DIRECTORSPEC_SYMLINK_FORBIDDEN');
      assert.equal(openCalls, 1);
      assert.equal(sleeps, 0);
      negSamples += 1;
    }

    // win32 lstat 持续 EPERM：有界重试后抛 DIRECTORSPEC_OUTDIR_LOCK_FAILED。
    {
      let calls = 0, sleeps = 0;
      const fsOps = {
        lstat: async (p) => { calls += 1; throw fsErr('EPERM', `operation not permitted, lstat '${p}'`); },
        open: openAsync,
        unlink: unlinkAsync,
      };
      await rejectsCore('win32-persistent-lstat-eperm', () => acquireOutDirLock(outDir, { fsOps, platform: 'win32', sleepFn: async () => { sleeps += 1; } }), 'DIRECTORSPEC_OUTDIR_LOCK_FAILED');
      assert.ok(calls > 1 && calls <= 10, `win32 持续 lstat EPERM 必须有界重试（实测 calls=${calls}）`);
      assert.equal(sleeps, calls - 1);
      negSamples += 1;
    }

    // stale 锁 unlink 持续 EPERM：linux 0 重试即拒；win32 有界重试后拒绝，绝不空转 30s。
    const staleDate = new Date('2020-01-01T00:00:00.000Z');
    const lockPath = path.join(outDir, LOCK_NAME);
    writeFileSync(lockPath, JSON.stringify({ pid: 999999 }));
    utimesSync(lockPath, staleDate, staleDate);
    for (const platform of ['linux', 'win32']) {
      let unlinkCalls = 0, sleeps = 0;
      const fsOps = {
        lstat: lstatAsync,
        open: openAsync,
        unlink: async (p) => { unlinkCalls += 1; throw fsErr('EPERM', `operation not permitted, unlink '${p}'`); },
      };
      await rejectsCore(`stale-unlink-${platform}`, () => acquireOutDirLock(outDir, { fsOps, platform, sleepFn: async () => { sleeps += 1; } }), 'DIRECTORSPEC_OUTDIR_LOCK_FAILED');
      if (platform === 'linux') {
        assert.equal(unlinkCalls, 1);
        assert.equal(sleeps, 0);
      } else {
        assert.ok(unlinkCalls > 1 && unlinkCalls <= 10, `win32 stale unlink 必须有界重试（实测 unlinkCalls=${unlinkCalls}）`);
        assert.equal(sleeps, unlinkCalls - 1);
      }
      negSamples += 1;
    }
    assert.equal(negSamples, 8, '0 样本判 FAIL');
    console.log(`win_lock_failclosed_samples=${negSamples} non_win32_retries=0 win32_bounded=true`);
  });
});

test('06. MIT Clean-Room 洁净度门禁：director-spec-ingest.mjs 含 MIT SPDX 双行头且零商业/私仓/租户泄漏', () => {
  const ingestRaw = readFileSync(INGEST_CLI, 'utf8');
  const [line1, line2] = ingestRaw.split(/\r?\n/);
  assert.equal(line1, `// ${'SPDX-License-'}Identifier: MIT`);
  assert.equal(line2, `// ${'SPDX-FileCopyright'}Text: 2026 北冥引擎 Beiming Engine`);
  const banned = new RegExp(`\\b(?:${['commer' + 'cial', 'tenant_id', 'tenantId', 'api_key', 'secret_key'].join('|')})\\b`, 'i');
  assert.equal(banned.test(ingestRaw), false, '直吞 CLI 源码不得含商业/租户/密钥标识');
});

test('17. 回归（Codex R2）：大写 S001/S002 经 DirectorSpec 编译贯通 stream-sink assertValidPlan，非法 shot_id 仍 Fail-Closed', () => {
  const plan = compileDirectorSpecToFilmIR(scripterPr50Fixture());
  assert.deepEqual(plan.shots.map(s => s.id), ['S001', 'S002']);
  assert.doesNotThrow(() => assertValidPlan(plan), 'CompiledPlan 含大写 S001/S002 必须通过 assertValidPlan');
  for (const badId of ['1S01', '../a', 'S01.1', 'constructor', 'A'.repeat(65)]) {
    const mutated = { ...plan, shots: [{ ...plan.shots[0], id: badId }, plan.shots[1]] };
    assert.throws(() => assertValidPlan(mutated), /镜头 id/, `assertValidPlan 必须拒绝非法 shot_id=${badId}`);
  }
});

test('18. S1 方案 B：ingest 端未确认含 cut_intent/shared_clock_group 必须 fail-closed 拒收并返回结构化 compatPreflight，确认降级后可正常入库', async () => {
  const raw = scripterPr50Fixture();
  raw.shots[0].cut_intent = 'portal_occlusion';
  raw.shots[0].shared_clock_group = 'portal_cli_01';

  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'director.spec.v2.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(specPath, JSON.stringify(raw, null, 2));

    // API 路径：fail-closed 拒收，携带完整 compatPreflight，且不得落盘
    let caught;
    try {
      await ingestDirectorSpec(raw, { outDir });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof CoreError);
    assert.equal(caught.code, 'DIRECTORSPEC_SCHEMA_INVALID');
    assert.equal(caught.httpStatus, 400);
    assert.equal(caught.details?.compatPreflight?.targetEngineVersion, '2.6.0');
    assert.equal(caught.details?.compatPreflight?.findings?.length, 2);
    assert.equal(existsSync(outDir), false, '拒收时不得创建或写入 outDir');

    // CLI --json 路径：非 0 退出码且 stderr JSON 含结构化 compatPreflight
    const cliFail = await runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']);
    assert.notEqual(cliFail.code, 0);
    const errPayload = JSON.parse(cliFail.stderr);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.error.code, 'DIRECTORSPEC_SCHEMA_INVALID');
    assert.equal(errPayload.compatPreflight.targetEngineVersion, '2.6.0');
    assert.equal(errPayload.compatPreflight.findings.length, 2);
    assert.equal(existsSync(outDir), false);

    // 显式人工确认降级后，downgradedSpec 通过 ingestDirectorSpec 并正常原子落盘
    const preflight = preflightDirectorSpecCompat(raw);
    const downgraded = applyConfirmedDirectorSpecDowngrade(raw, {
      targetEngineVersion: '2.6.0',
      confirmedBy: 'director.lin',
      confirmedAt: '2027-01-02T07:05:00.000Z',
      reason: 'Confirmed fallback to v2.6.0 default hard cut & independent shot clocks.',
      approvals: preflight.findings.map(f => ({
        shotIndex: f.shotIndex,
        shotId: f.shotId,
        field: f.field,
        downgradeOption: f.downgradeOptions[0].id,
      })),
    });
    const okRes = await ingestDirectorSpec(downgraded.downgradedSpec, { outDir });
    assert.equal(okRes.ok, true);
    assert.equal(existsSync(path.join(outDir, 'ingest-receipt.json')), true);
  });
});

test('19. 脱敏负测（Codex P2 #2）：含凭据的非法 cut_intent / shared_clock_group 值不经 API 错误与 CLI stderr 的 compatPreflight 泄漏', async () => {
  const sensitiveKey = 'password';
  const leaks = ['top-secret-password-999', 'sk-live-secret-888'];
  const credentialBearingValue = () => ({ [sensitiveKey]: leaks[0], apiKey: leaks[1] });
  const raw = scripterPr50Fixture();
  raw.shots[0].cut_intent = credentialBearingValue();
  raw.shots[0].shared_clock_group = credentialBearingValue();
  const assertRedacted = (label, text) => {
    for (const leak of leaks) assert.equal(text.includes(leak), false, `${label} 泄漏明文凭据`);
    assert.ok(text.includes('[已脱敏]'), `${label} 应呈现脱敏标记`);
  };

  await withTempDir(async (dir) => {
    const specPath = path.join(dir, 'director.spec.v2.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(specPath, JSON.stringify(raw, null, 2));

    let caught;
    try {
      await ingestDirectorSpec(raw, { outDir });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof CoreError);
    assert.equal(caught.code, 'DIRECTORSPEC_SCHEMA_INVALID');
    assert.equal(caught.details?.compatPreflight?.findings?.length, 2);
    assertRedacted('API CoreError.toJSON()', JSON.stringify(caught.toJSON()));
    assertRedacted('API error.details.compatPreflight', JSON.stringify(caught.details.compatPreflight));
    assertRedacted('formatErrorEnvelope()', JSON.stringify(formatErrorEnvelope('item4433-redaction', [caught])));

    const asJson = await runIngestCli(['--input', specPath, '--out-dir', outDir, '--json']);
    assert.notEqual(asJson.code, 0);
    assert.equal(asJson.stdout, '');
    const errPayload = JSON.parse(asJson.stderr);
    assert.equal(errPayload.error.code, 'DIRECTORSPEC_SCHEMA_INVALID');
    assert.equal(errPayload.compatPreflight.findings.length, 2);
    assertRedacted('CLI --json stderr 原文', asJson.stderr);
    assertRedacted('CLI --json 顶层 compatPreflight', JSON.stringify(errPayload.compatPreflight));

    const asText = await runIngestCli(['--input', specPath, '--out-dir', outDir]);
    assert.notEqual(asText.code, 0);
    for (const leak of leaks) {
      assert.equal(`${asText.stdout}${asText.stderr}`.includes(leak), false, 'CLI 人类可读输出泄漏明文凭据');
    }
    assert.equal(existsSync(outDir), false);
  });
});
