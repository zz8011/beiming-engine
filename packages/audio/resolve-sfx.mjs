// 北冥引擎 · 统一五级确定性声源路由（resolve_sfx）：
//   tier0_lock（audio.lock.json SHA-256 锁定命中）
//   -> tier1_byo（BYO FTS5 实录适配器） / tier1_bne（零版权核心 .bne 参数底座包，顺序由 policy 决定）
//   -> tier2_freesound（可选联网 CC0 检索，offline=true 时跳过）
//   -> tier3_procedural（确定性程序化合成适配器）
//   -> Fail-Closed（绝不静默输出静音，绝不放行 #286 非商用权重）。
// 严格遵循 Rank-2 DAG：仅依赖 Node 标准库、同包模块与 core/foundation/atomic-fs.mjs，不直读 process.env。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SYNC_TX_TIMEOUT_MS, openSqliteWalSync, withSqliteTxSync } from '../../core/foundation/sqlite-runtime.mjs';
import { atomicTempPath, atomicWriteFileSync } from '../../core/foundation/atomic-fs.mjs';
import {
  ALLOWED_LICENSES,
  AUDIO_LOCK_SCHEMA,
  AudioLockError,
  POLICY_GPU_BNE_FIRST,
  POLICY_REAL_FIRST,
  VALID_POLICIES,
  assertCommercialSafeProvenance,
  computeCueKey,
  loadAudioLock,
  normalizeSourceMetadata,
  safeUnderDir,
  saveAudioLock,
  sha256File,
  validateAudioLock,
  verifyLockEntry,
} from './audio-lock.mjs';
import { inspectBneHeader, loadCoreBneManifest, matchCoreBneAsset } from './core-bne.mjs';

export class SfxResolveError extends Error {
  constructor(message, { code = 'AUDIO_SFX_UNRESOLVED', cueKey = null, attemptedTiers = [], reasons = [] } = {}) {
    super(message);
    this.name = 'SfxResolveError';
    this.code = code;
    this.cueKey = cueKey;
    this.attemptedTiers = Object.freeze([...attemptedTiers]);
    this.reasons = Object.freeze([...reasons]);
  }
}

function normalizePolicy(policy) {
  if (policy === undefined || policy === null || policy === '') return POLICY_REAL_FIRST;
  const clean = String(policy).trim().toLowerCase();
  if (!VALID_POLICIES.includes(clean)) {
    throw new RangeError(`非法音效路由策略：${String(policy)}（仅允许 ${VALID_POLICIES.join(' / ')}）`);
  }
  return clean;
}

function safeTag(raw) {
  const cleaned = String(raw || 'asset').replace(/[^0-9A-Za-z._-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 48);
  return cleaned || 'asset';
}

function passesJudge(judge, candidate) {
  if (typeof judge !== 'function') return true;
  const res = judge(candidate);
  if (res && typeof res === 'object') {
    return Boolean(res.ok) && !(res.physicsHardFail ?? res.physics_hard_fail);
  }
  return Boolean(res);
}

function assertCandidateLicense(license, tier) {
  const lic = typeof license === 'string' ? license.trim().toLowerCase() : '';
  if (!ALLOWED_LICENSES.includes(lic)) {
    throw new AudioLockError(`${tier} 候选许可不在白名单：${String(license)}`, 'AUDIO_LICENSE_REJECTED');
  }
  return lic;
}

function writeStagingTempSync(tempPath, payload) {
  fs.mkdirSync(path.dirname(tempPath), { recursive: true });
  let fd;
  let created = false;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o666);
    created = true;
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
    }
    if (created) {
      try { fs.rmSync(tempPath, { force: true }); } catch (rmErr) { void rmErr; }
    }
    throw err;
  }
}

// 先只落调用私有的临时文件；拿到 guard 写锁并确认不是并发败者之后，才由 commit() 原子提交到最终路径。
// 没走到提交（评审否决、并发败者、写锁或落盘抛错）时本次临时文件一律由 discard() 清掉，最终路径不留孤儿。
function stageIntoCache({ cacheDir, tier, sourceId, sourcePath, bytes, ext = '.wav' }) {
  const payload = bytes ?? fs.readFileSync(sourcePath);
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0) {
    throw new AudioLockError(`${tier} 候选音频为空`);
  }
  const cleanExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '.wav';
  const tempDigest = sha256OfBytes(payload);
  const rel = `${tier}/${tier}_${safeTag(sourceId)}_${tempDigest.slice(0, 16)}${cleanExt}`;
  const fullPath = safeUnderDir(cacheDir, rel);
  const tempPath = atomicTempPath(fullPath);
  writeStagingTempSync(tempPath, payload);
  let created = false;
  return {
    relPath: rel,
    fullPath,
    tempPath,
    sha256: tempDigest,
    commit() {
      const targetPath = safeUnderDir(cacheDir, rel);
      if (targetPath !== fullPath) {
        throw new AudioLockError(`音频缓存目标路径发生偏移：${rel}`, 'AUDIO_LOCK_TRAVERSAL');
      }
      // 提交前最终路径尚不存在才由本次调用负责回滚清理；既有同哈希内容文件可能已被其他 cue 的锁条目引用，绝不误删
      const fresh = !fs.existsSync(fullPath);
      try {
        atomicWriteFileSync(fullPath, payload, { mkdir: true });
        created = fresh;
      } catch (err) {
        // rename 后若在 fsyncDir 等收尾阶段失败，锁尚未写入，必须清理本次新建的目标文件防孤儿残留
        if (fresh) {
          try { fs.rmSync(fullPath, { force: true }); } catch (rmErr) { void rmErr; }
        }
        throw err;
      }
    },
    rollback() {
      if (!created) return;
      created = false;
      fs.rmSync(fullPath, { force: true });
    },
    discard() {
      fs.rmSync(tempPath, { force: true });
    },
  };
}

function sha256OfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildResolved({ fullPath, relPath, tier, sourceId, license, sha256, policy, cacheHit, durationS, cueKey, meta }) {
  return Object.freeze({
    path: fullPath,
    cachePath: relPath,
    tier,
    sourceId,
    license,
    sha256,
    policy,
    cacheHit,
    durationS: Number(Number(durationS || 0).toFixed(6)),
    cueKey,
    meta: Object.freeze({ ...(meta || {}) }),
  });
}

function resolveTierOrder(policy, offline) {
  const middle = policy === POLICY_GPU_BNE_FIRST
    ? ['tier1_bne', 'tier1_byo']
    : ['tier1_byo', 'tier1_bne'];
  if (!offline) middle.push('tier2_freesound');
  middle.push('tier3_procedural');
  return middle;
}

function verifyExistingAudioFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  return stat.isFile() && stat.size > 0;
}

// 供 assertCommercialSafeProvenance 使用的合规视图：剔除 Buffer / ArrayBufferView（TypedArray/Uint8Array）等二进制载荷，
// 避免对 1.9MB 级 PCM 音频逐字节 Object.entries 造成内存暴涨 OOM；字符串与元数据字段仍完整保留以继续执行 #286 红线拦截。
function provenanceView(value) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return null;
  if (Array.isArray(value)) return value.map(provenanceView);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) continue;
    out[k] = provenanceView(v);
  }
  return out;
}

function currentEntries(base, lockPath) {
  const disk = lockPath && fs.existsSync(lockPath) ? loadAudioLock(lockPath) : null;
  return Object.assign(Object.create(null), base?.entries, disk?.entries);
}

function replay(lockedEntry, cacheDir, cueKey) {
  if (!lockedEntry) return null;
  if (!cacheDir) {
    throw new AudioLockError('命中 audio.lock.json 但未提供 cacheDir / lockPath 以校验缓存文件');
  }
  const { fullPath, entry } = verifyLockEntry(lockedEntry, cacheDir);
  if (entry.tier === 'tier1_bne' && path.extname(entry.cache_path).toLowerCase() === '.bne') return null;
  return buildResolved({
    fullPath,
    relPath: entry.cache_path,
    tier: 'tier0_lock',
    sourceId: entry.source_id,
    license: entry.license,
    sha256: entry.sha256,
    policy: entry.policy,
    cacheHit: true,
    durationS: entry.duration_s,
    cueKey,
    meta: entry.meta,
  });
}

const GUARD_SIDECARS = Object.freeze(['', '-wal', '-shm', '-journal']);

function assertGuardPathsSafe(guardBase, base) {
  for (const suffix of GUARD_SIDECARS) {
    let stat;
    try {
      stat = fs.lstatSync(guardBase + suffix);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new AudioLockError(`音频锁 guard 路径不得是符号链接：${base}.guard.sqlite${suffix}`, 'AUDIO_LOCK_TRAVERSAL');
    }
    if (!stat.isFile()) {
      throw new AudioLockError(`音频锁 guard 路径须为普通文件：${base}.guard.sqlite${suffix}`, 'AUDIO_LOCK_INVALID');
    }
  }
}

// guard 库只认锁文件所在真实目录里的那个路径：本体与伴生 -wal / -shm / -journal 任何一个是符号链接（含悬空）
// 或非普通文件都一律拒收；POSIX 下追加 O_NOFOLLOW 打开校验以收紧检查到打开之间的窗口。
function guardPathFor(lockPath) {
  const base = path.basename(lockPath);
  const guardBase = path.join(fs.realpathSync(path.dirname(lockPath)), `${base}.guard.sqlite`);
  assertGuardPathsSafe(guardBase, base);
  if (typeof fs.constants.O_NOFOLLOW === 'number') {
    let fd;
    try {
      fd = fs.openSync(guardBase, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
      if (!fs.fstatSync(fd).isFile()) {
        throw new AudioLockError(`音频锁 guard 路径须为普通文件：${base}.guard.sqlite`, 'AUDIO_LOCK_INVALID');
      }
    } catch (err) {
      if (err.code === 'ELOOP') {
        throw new AudioLockError(`音频锁 guard 路径不得是符号链接：${base}.guard.sqlite`, 'AUDIO_LOCK_TRAVERSAL');
      }
      throw err;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return guardBase;
}

function isLockPublishedAfterError(lockPath, cueKey, entry, err) {
  if (err?.stage === 'fsyncDir') return true;
  try {
    const disk = fs.existsSync(lockPath) ? loadAudioLock(lockPath) : null;
    const published = disk?.entries?.[cueKey];
    return Boolean(
      published
      && published.cache_path === entry.cache_path
      && published.sha256 === entry.sha256,
    );
  } catch {
    return false;
  }
}

// SQLite 的进程级写锁只覆盖重读、并发败者判定、音频提交和原子发布，进程退出后由操作系统释放。
// 事务内含音频与锁文件原子落盘（含 Windows NTFS fsyncSync/renameSync），使用 SYNC_TX_TIMEOUT_MS 避免多进程排队触发 5s SQLITE_BUSY。
function publishEntry(lockPath, base, cacheDir, resolved, entry, staged) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const guardPath = guardPathFor(lockPath);
  const guard = openSqliteWalSync(guardPath, { busyTimeoutMs: SYNC_TX_TIMEOUT_MS });
  try {
    assertGuardPathsSafe(guardPath, path.basename(lockPath));
    return withSqliteTxSync(guard.db, () => {
      const entries = currentEntries(base, lockPath);
      // 并发胜者已经发布了同一 cue：本次的临时文件不提交，由调用方 discard
      const concurrentHit = replay(entries[resolved.cueKey], cacheDir, resolved.cueKey);
      if (concurrentHit) return concurrentHit;
      staged.commit();
      try {
        entries[resolved.cueKey] = entry;
        saveAudioLock(lockPath, { schema: AUDIO_LOCK_SCHEMA, policy: resolved.policy, entries });
      } catch (publishErr) {
        // 仅在确认锁未发布生效时撤回刚提交的音频；若 rename 后才失败（如 fsyncDir 或磁盘锁已含本次条目），
        // 必须保留已引用音频以免制造悬空锁条目（后续解析报 AUDIO_LOCK_MISSING），同时仍上抛错误。
        if (!isLockPublishedAfterError(lockPath, resolved.cueKey, entry, publishErr)) {
          try {
            staged.rollback();
          } catch (rollbackErr) {
            if (publishErr && typeof publishErr === 'object' && Object.isExtensible(publishErr)) {
              publishErr.rollbackError = rollbackErr;
            }
          }
        }
        throw publishErr;
      }
      return resolved;
    }, { timeoutMs: SYNC_TX_TIMEOUT_MS });
  } finally {
    guard.close();
  }
}

export async function resolveSfx(spec, options = {}) {
  return resolveCue(spec, { ...options });
}

async function resolveCue(spec, options) {
  const query = typeof spec === 'string' ? spec : String(spec?.query ?? '');
  const cueId = typeof spec === 'object' && spec !== null ? (spec.cueId ?? spec.cue_id ?? null) : null;
  const category = typeof spec === 'object' && spec !== null ? String(spec.category ?? '') : '';
  const tags = typeof spec === 'object' && spec !== null && Array.isArray(spec.tags) ? spec.tags : [];
  const seed = typeof spec === 'object' && spec !== null && spec.seed !== undefined ? spec.seed : 0;
  const durationS = typeof spec === 'object' && spec !== null && spec.durationS !== undefined ? spec.durationS : 1.0;
  const sampleRate = typeof spec === 'object' && spec !== null && spec.sampleRate !== undefined ? spec.sampleRate : 48000;

  if (!Number.isFinite(durationS) || durationS <= 0) throw new RangeError('durationS 须为有限正数');
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate 须为正整数');
  assertCommercialSafeProvenance({ query, category, tags }, 'resolveSfx spec');

  const policy = normalizePolicy(options.policy);
  const offline = Boolean(options.offline);
  const lockPath = options.lockPath ? path.resolve(options.lockPath) : null;
  const cacheDir = options.cacheDir
    ? path.resolve(options.cacheDir)
    : lockPath
      ? path.join(path.dirname(lockPath), 'audio_cache')
      : null;
  const cueKey = computeCueKey({ query, cueId, category, tags, seed, durationS, sampleRate });

  const attemptedTiers = ['tier0_lock'];
  const reasons = [];

  const base = options.lock ? validateAudioLock(options.lock) : null;
  const entries = currentEntries(base, lockPath);
  const hit = replay(entries[cueKey], cacheDir, cueKey);
  if (hit) return hit;
  reasons.push('tier0_lock: miss');

  // 预解析可选 Core .bne 清单：仅在 tier0_lock miss 后惰性加载；首次加载后缓存回 options 供 resolveSfxBatch 复用，
  // 全量命中 tier0_lock 缓存重放时绝不触碰 coreBneDir（避免缺目录误报错）。
  const hasExplicitManifest = options.coreBneManifest !== undefined;
  const bneManifest = options.coreBneManifest
    ?? (options.coreBneDir ? loadCoreBneManifest(options.coreBneDir) : null);
  if (!hasExplicitManifest && options.coreBneDir) options.coreBneManifest = bneManifest;

  const tierOrder = resolveTierOrder(policy, offline);
  for (const tier of tierOrder) {
    attemptedTiers.push(tier);
    let cand = null;

    if (tier === 'tier1_byo') {
      if (typeof options.byoAdapter !== 'function') {
        reasons.push('tier1_byo: adapter-not-configured');
        continue;
      }
      cand = await options.byoAdapter({ query, category, tags, seed, durationS, sampleRate, cueKey });
    } else if (tier === 'tier1_bne') {
      const matched = bneManifest ? matchCoreBneAsset(bneManifest, { query, category, tags }) : null;
      if (!matched) {
        reasons.push('tier1_bne: no-matching-bne-asset');
        continue;
      }
      inspectBneHeader(matched.fullPath);
      if (typeof options.bneRenderer !== 'function') {
        reasons.push('tier1_bne: renderer-not-configured');
        continue;
      }
      const rendered = await options.bneRenderer({ asset: matched, seed, durationS, sampleRate, cueKey });
      cand = rendered ? {
        ...rendered,
        sourceId: rendered.sourceId ?? matched.id,
        license: rendered.license ?? matched.license,
        durationS: rendered.durationS ?? matched.durationS,
        meta: { bne_asset: matched.id, seed, sr: sampleRate, ...(rendered.meta || {}) },
      } : null;
    } else if (tier === 'tier2_freesound') {
      if (typeof options.externalAdapter !== 'function') {
        reasons.push('tier2_freesound: adapter-not-configured');
        continue;
      }
      cand = await options.externalAdapter({ query, category, tags, seed, durationS, sampleRate, cueKey });
    } else if (tier === 'tier3_procedural') {
      if (typeof options.proceduralSynth !== 'function') {
        reasons.push('tier3_procedural: synth-not-configured');
        continue;
      }
      const synth = await options.proceduralSynth({ query, category, tags, seed, durationS, sampleRate, cueKey });
      cand = synth ? {
        ...synth,
        sourceId: synth.sourceId ?? `proc_${cueKey}`,
        license: synth.license ?? 'procedural-generated',
        durationS: synth.durationS ?? durationS,
        meta: { generator: 'procedural', seed, sr: sampleRate, ...(synth.meta || {}) },
      } : null;
    }

    if (!cand) {
      reasons.push(`${tier}: empty`);
      continue;
    }

    // 商业合规红线（#286 非商用权重硬拒，绝不降级吞错）与许可白名单校验
    assertCommercialSafeProvenance(provenanceView(cand), tier);
    const license = assertCandidateLicense(cand.license, tier);
    const sourceId = typeof cand.sourceId === 'string' && cand.sourceId.trim() ? cand.sourceId.trim() : `${tier}_${cueKey}`;
    let meta;
    try {
      ({ meta } = normalizeSourceMetadata(sourceId, cand.meta));
    } catch (err) {
      if (!(err instanceof AudioLockError) || err.code !== 'AUDIO_LOCK_INVALID') throw err;
      reasons.push(`${tier}: invalid-source-metadata`);
      continue;
    }
    const ext = cand.ext ?? (cand.path ? path.extname(cand.path) || '.wav' : '.wav');
    const candDur = typeof cand.durationS === 'number' && Number.isFinite(cand.durationS) && cand.durationS >= 0
      ? cand.durationS
      : durationS;

    if ((!cand.bytes || (!cacheDir && cand.path)) && (!cand.path || !verifyExistingAudioFile(cand.path))) {
      reasons.push(`${tier}: missing-or-empty-output`);
      continue;
    }

    let finalPath = cand.path ? path.resolve(cand.path) : null;
    // Fail-Closed：候选仅有 bytes 且未提供 cacheDir（也无 lockPath 推导的 cacheDir）时无法落盘，
    // 严禁返回 path: null 与不存在的 cachePath 伪装成功；记为该层失败继续下探，最终统一抛 SfxResolveError。
    if (!finalPath && !cacheDir) {
      reasons.push(`${tier}: bytes-require-cacheDir`);
      continue;
    }
    let relPath;
    let digest;
    let staged = null;

    if (cacheDir) {
      staged = stageIntoCache({ cacheDir, tier, sourceId, sourcePath: finalPath, bytes: cand.bytes, ext });
      finalPath = staged.fullPath;
      relPath = staged.relPath;
      digest = staged.sha256;
    } else {
      digest = sha256File(finalPath);
      relPath = path.basename(finalPath);
    }

    const resolved = buildResolved({
      fullPath: finalPath,
      relPath,
      tier,
      sourceId,
      license,
      sha256: digest,
      policy,
      cacheHit: false,
      durationS: candDur,
      cueKey,
      meta,
    });

    try {
      const judgeCandidate = staged ? Object.freeze({ ...resolved, path: staged.tempPath }) : resolved;
      if (!passesJudge(options.judge, judgeCandidate)) {
        reasons.push(`${tier}: judge-rejected`);
        continue;
      }

      if (lockPath) {
        return publishEntry(lockPath, base, cacheDir, resolved, {
          cache_path: relPath,
          sha256: digest,
          tier,
          source_id: sourceId,
          license,
          policy,
          duration_s: resolved.durationS,
          meta: resolved.meta,
        }, staged);
      }
      staged?.commit();
      return resolved;
    } finally {
      // 没走到提交的每一条出口（评审否决、并发败者、写锁 / 落盘 / 落锁抛错）都清掉本次独占的临时文件
      staged?.discard();
    }
  }

  throw new SfxResolveError(
    `所有声源层级均未解析出合格音效（cueKey=${cueKey}，policy=${policy}）：${reasons.join('；')}`,
    { code: 'AUDIO_SFX_UNRESOLVED', cueKey, attemptedTiers, reasons },
  );
}

export async function resolveSfxBatch(cues, options = {}) {
  if (!Array.isArray(cues)) throw new TypeError('resolveSfxBatch 需要数组');
  // 不在此急切加载 coreBneDir manifest：全量命中 tier0_lock 缓存重放时无需也绝不应因缺 coreBneDir 报错；
  // resolveSfx 会在首次 tier0_lock miss 后惰性加载并缓存回 shared.coreBneManifest。
  const shared = { ...options };
  const results = [];
  for (const cue of cues) results.push(await resolveCue(cue, shared));
  return results;
}
