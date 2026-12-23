// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { compileDirectorSpecToFilmIR } from '../kernel/director-spec.mjs';
import * as apiBarrel from './index.mjs';
import { INGEST_RECEIPT_VERSION, ingestDirectorSpec } from './director-spec-ingest.mjs';

const execFileAsync = promisify(execFile);
const INGEST_CLI = fileURLToPath(new URL('./director-spec-ingest.mjs', import.meta.url));
const sha256File = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex');

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bm-directorspec-api-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function runIngestCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [INGEST_CLI, ...args], { timeout: 15000 });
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
    for (const out of [blockingFile, symOut]) {
      const res = await runIngestCli(['--input', specPath, '--out-dir', out, '--json']);
      assert.notEqual(res.code, 0);
      assert.equal(JSON.parse(res.stderr).ok, false);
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

test('06. MIT Clean-Room 洁净度门禁：director-spec-ingest.mjs 含 MIT SPDX 双行头且零商业/私仓/租户泄漏', () => {
  const ingestRaw = readFileSync(INGEST_CLI, 'utf8');
  const [line1, line2] = ingestRaw.split(/\r?\n/);
  assert.equal(line1, `// ${'SPDX-License-'}Identifier: MIT`);
  assert.equal(line2, `// ${'SPDX-FileCopyright'}Text: 2026 北冥引擎 Beiming Engine`);
  const banned = new RegExp(`\\b(?:${['commer' + 'cial', 'tenant_id', 'tenantId', 'api_key', 'secret_key'].join('|')})\\b`, 'i');
  assert.equal(banned.test(ingestRaw), false, '直吞 CLI 源码不得含商业/租户/密钥标识');
});
