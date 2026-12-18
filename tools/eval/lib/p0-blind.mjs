// P0 轨道 B：独立成对盲选 A/B 协议（防泄露随机配对 + 并排对比 PNG + 解封计分 + 反古德哈特相关性检查）。
// PNG 编解码直接复用 core/foundation/png.mjs（零新依赖，且满足 beiming/kernel/guard.mjs D23 边界）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decodePng, encodePng } from '../../../core/foundation/png.mjs';
import { readJson, readJsonIfExists, writeJson } from './files.mjs';
import { redactLocalPaths, toPosix } from './paths.mjs';
import { EXIT, EvalError, contractError, usageError } from './cli.mjs';

const BG_RGBA = [28, 30, 36, 255];
const DIVIDER_RGBA = [96, 104, 120, 255];
const BADGE_BG = [14, 16, 20, 255];
const BADGE_FG = [245, 247, 250, 255];

// 5x7 位图字模（只放 A、B、数字与连字符，零泄露任何 arm 名）
const GLYPHS = Object.freeze({
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  0: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  1: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  2: [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  3: [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  5: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  6: [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  7: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  8: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  9: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
});

const round = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : null);

function resizeRgba(src, targetW, targetH) {
  if (src.width === targetW && src.height === targetH) return src;
  const out = new Uint8Array(targetW * targetH * 4);
  for (let y = 0; y < targetH; y++) {
    const sy0 = Math.floor((y * src.height) / targetH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * src.height) / targetH));
    for (let x = 0; x < targetW; x++) {
      const sx0 = Math.floor((x * src.width) / targetW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * src.width) / targetW));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = sy0; yy < sy1; yy++) {
        for (let xx = sx0; xx < sx1; xx++) {
          const i = (yy * src.width + xx) * 4;
          r += src.data[i]; g += src.data[i + 1]; b += src.data[i + 2]; a += src.data[i + 3]; n++;
        }
      }
      const o = (y * targetW + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width: targetW, height: targetH, channels: 4, data: out };
}

function setPixel(canvas, x, y, rgba) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const o = (y * canvas.width + x) * 4;
  canvas.data[o] = rgba[0];
  canvas.data[o + 1] = rgba[1];
  canvas.data[o + 2] = rgba[2];
  canvas.data[o + 3] = rgba[3];
}

function fillRect(canvas, x0, y0, w, h, rgba) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) setPixel(canvas, x, y, rgba);
  }
}

function blit(dst, src, x0, y0) {
  for (let y = 0; y < src.height; y++) {
    const sOff = y * src.width * 4;
    const dOff = ((y0 + y) * dst.width + x0) * 4;
    dst.data.set(src.data.subarray(sOff, sOff + src.width * 4), dOff);
  }
}

function drawBadge(canvas, x0, y0, label, scale = 3) {
  const chars = [...String(label)];
  const pad = scale * 2;
  const w = chars.length * 6 * scale - scale + pad * 2;
  const h = 7 * scale + pad * 2;
  fillRect(canvas, x0, y0, w, h, BADGE_BG);
  chars.forEach((ch, idx) => {
    const rows = Object.hasOwn(GLYPHS, ch) ? GLYPHS[ch] : GLYPHS['-'];
    rows.forEach((bits, r) => {
      for (let c = 0; c < 5; c++) {
        if (!(bits & (0x10 >> c))) continue;
        fillRect(canvas, x0 + pad + (idx * 6 + c) * scale, y0 + pad + r * scale, scale, scale, BADGE_FG);
      }
    });
  });
}

/** 拼接左右并排对比图 PNG：仅标 A / B，零 arm 名泄露、零额外文本块。 */
export function composeSideBySidePng(leftPngBuf, rightPngBuf) {
  const leftRaw = decodePng(leftPngBuf);
  const rightRaw = decodePng(rightPngBuf);
  const cellW = Math.max(leftRaw.width, rightRaw.width);
  const cellH = Math.max(leftRaw.height, rightRaw.height);
  const left = resizeRgba(leftRaw, cellW, cellH);
  const right = resizeRgba(rightRaw, cellW, cellH);

  const scale = cellW >= 320 ? 3 : 2;
  const pad = 10;
  const gap = 16;
  const headerH = 7 * scale + scale * 4 + 8;
  const totalW = pad * 2 + cellW * 2 + gap;
  const totalH = pad + headerH + cellH + pad;

  const data = new Uint8Array(totalW * totalH * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = BG_RGBA[0]; data[i + 1] = BG_RGBA[1]; data[i + 2] = BG_RGBA[2]; data[i + 3] = BG_RGBA[3];
  }
  const canvas = { width: totalW, height: totalH, channels: 4, data };

  const leftX = pad;
  const rightX = pad + cellW + gap;
  const imgY = pad + headerH;

  blit(canvas, left, leftX, imgY);
  blit(canvas, right, rightX, imgY);

  // 中线分隔条
  const divX = pad + cellW + Math.floor(gap / 2) - 1;
  fillRect(canvas, divX, pad, 2, headerH + cellH, DIVIDER_RGBA);

  // 左右顶部仅标 A / B
  drawBadge(canvas, leftX, pad, 'A', scale);
  drawBadge(canvas, rightX, pad, 'B', scale);

  return encodePng({ width: totalW, height: totalH, data, channels: 4 });
}

function deterministicBit(seed, key) {
  if (seed === undefined || seed === null || seed === '') return crypto.randomBytes(1)[0] & 1;
  return crypto.createHmac('sha256', String(seed)).update(key).digest()[0] & 1;
}

function randomSortKey(seed, key) {
  if (seed === undefined || seed === null || seed === '') return crypto.randomBytes(8).toString('hex');
  return crypto.createHmac('sha256', String(seed)).update(`order:${key}`).digest('hex').slice(0, 16);
}

/** 扫描一个 arm 运行目录下的每道题/种子产物（支持 <dir>/<taskId>/seed-<n>/ 与 <dir>/<taskId>/）。 */
function loadArmEntries(armDir, fallbackLabel) {
  const absDir = path.resolve(armDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw usageError(`找不到运行目录：${armDir}`);
  }
  const armMeta = readJsonIfExists(path.join(absDir, 'arm.json'));
  const armName = typeof armMeta?.arm === 'string' && armMeta.arm.trim() ? armMeta.arm.trim() : fallbackLabel;
  const map = new Map();

  const register = (subDir) => {
    const res = readJsonIfExists(path.join(subDir, 'result.json'));
    if (!res?.taskId) return;
    const seed = Number.isInteger(res.seed) ? res.seed : 1;
    const frameCandidates = [res.frameFile, 'frame.png', 'frames/f0000.png', 'preview.png'].filter(Boolean);
    const pngPath = frameCandidates.map((f) => path.join(subDir, f)).find((p) => fs.existsSync(p));
    if (!pngPath) {
      throw contractError('blind-missing-png', `${toPosix(subDir)} 缺少代表帧 PNG`, '先完成运行并产出 frame.png');
    }
    const key = `${res.taskId}#${seed}`;
    map.set(key, {
      key,
      taskId: res.taskId,
      taskTitle: res.taskTitle ?? null,
      seed,
      pngPath,
      machine: {
        allCleared: Boolean(res.machine?.allCleared),
        defectCount: Number.isFinite(res.machine?.defectCount)
          ? res.machine.defectCount
          : (Array.isArray(res.machine?.remainingDefects) ? res.machine.remainingDefects.length : 0),
        trackAScore: Number.isFinite(res.machine?.trackAScore) ? res.machine.trackAScore : null,
      },
    });
  };

  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const taskDir = path.join(absDir, e.name);
    if (fs.existsSync(path.join(taskDir, 'result.json'))) {
      register(taskDir);
      continue;
    }
    for (const sub of fs.readdirSync(taskDir, { withFileTypes: true })) {
      if (sub.isDirectory() && fs.existsSync(path.join(taskDir, sub.name, 'result.json'))) {
        register(path.join(taskDir, sub.name));
      }
    }
  }
  return { armName, dirBase: path.basename(absDir), entries: map };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GENERIC_DIR_NAMES = new Set(['arm', 'dir', 'run', 'out', 'tmp', 'seed', 'pair', 'pairs', 'test', 'demo', 'sheet', 'image', 'kind', 'task']);

function collectStringValues(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const x of value) collectStringValues(x, out);
  else if (value && typeof value === 'object') for (const x of Object.values(value)) collectStringValues(x, out);
  return out;
}

function assertNoLeakage(sheetObj, forbiddenTokens) {
  const valuesText = collectStringValues(sheetObj).join('\n');
  for (const tok of forbiddenTokens) {
    if (!tok || tok.length < 3 || GENERIC_DIR_NAMES.has(tok.toLowerCase())) continue;
    const re = new RegExp(`(?:^|[^A-Za-z0-9])${escapeRegExp(tok)}(?:$|[^A-Za-z0-9])`, 'i');
    if (re.test(valuesText)) {
      throw contractError('blind-leakage-detected', `blind-sheet.json 疑似泄露分组标识「${tok}」，已中止写入`);
    }
  }
}

/** 生成成对盲评包：并排 PNG（仅标 A/B）、零泄露 blind-sheet.json、独立密封密钥 sealed-key.json。 */
export function packBlind({ armADir, armBDir, outDir, seed, keyOut } = {}) {
  if (!armADir || !armBDir || !outDir) throw usageError('blind-pack 需要 --arm-a、--arm-b 与 --out');
  const armA = loadArmEntries(armADir, path.basename(path.resolve(armADir)) || 'arm-a');
  const armB = loadArmEntries(armBDir, path.basename(path.resolve(armBDir)) || 'arm-b');

  const commonKeys = [...armA.entries.keys()].filter((k) => armB.entries.has(k)).sort();
  if (!commonKeys.length) {
    throw contractError('blind-no-common-pairs', '两组目录中没有可配对的相同（taskId, seed）样本', '确认 --arm-a 与 --arm-b 跑了相同的题目与种子');
  }

  const absOut = path.resolve(outDir);
  const pairsDir = path.join(absOut, 'pairs');
  fs.mkdirSync(pairsDir, { recursive: true });

  const blindId = seed !== undefined && seed !== null && seed !== ''
    ? `blind-${crypto.createHash('sha256').update(`id:${seed}:${commonKeys.join(',')}`).digest('hex').slice(0, 12)}`
    : `blind-${crypto.randomBytes(6).toString('hex')}`;

  const ordered = commonKeys
    .map((k) => ({ k, sortKey: randomSortKey(seed, k) }))
    .sort((x, y) => x.sortKey.localeCompare(y.sortKey));

  const sheetPairs = [];
  const keyPairs = {};

  ordered.forEach(({ k }, index) => {
    const aEntry = armA.entries.get(k);
    const bEntry = armB.entries.get(k);
    const pairId = `pair-${String(index + 1).padStart(2, '0')}`;
    const swap = deterministicBit(seed, `swap:${k}`) === 1;
    const leftEntry = swap ? bEntry : aEntry;
    const rightEntry = swap ? aEntry : bEntry;
    const leftArm = swap ? 'armB' : 'armA';
    const rightArm = swap ? 'armA' : 'armB';

    const sideBySide = composeSideBySidePng(
      fs.readFileSync(leftEntry.pngPath),
      fs.readFileSync(rightEntry.pngPath),
    );
    const relImg = `pairs/${pairId}.png`;
    fs.writeFileSync(path.join(absOut, relImg), sideBySide);

    sheetPairs.push({
      pairId,
      taskId: aEntry.taskId,
      ...(aEntry.taskTitle ? { taskTitle: aEntry.taskTitle } : {}),
      seed: aEntry.seed,
      image: relImg,
      winner: null,
      reason: '',
    });
    keyPairs[pairId] = {
      taskId: aEntry.taskId,
      seed: aEntry.seed,
      A: leftArm,
      B: rightArm,
      armNames: {
        A: leftArm === 'armA' ? armA.armName : armB.armName,
        B: rightArm === 'armA' ? armA.armName : armB.armName,
      },
      machine: {
        A: leftEntry.machine,
        B: rightEntry.machine,
      },
    };
  });

  const sheet = redactLocalPaths({
    schemaVersion: 1,
    kind: 'beiming-p0-blind-sheet',
    blindId,
    instructions: '逐张查看 pairs/pair-XX.png（左为 A，右为 B），在每项填入 winner（"A" | "B" | "tie"）与具体视觉理由 reason。评审过程禁止查看 sealed-key.json。',
    pairs: sheetPairs,
  }).value;

  const sheetText = `${JSON.stringify(sheet, null, 2)}\n`;
  assertNoLeakage(sheet, ['baseline', 'treatment', armA.armName, armB.armName, armA.dirBase, armB.dirBase]);

  const keyHash = crypto.createHash('sha256').update(JSON.stringify(keyPairs)).digest('hex');
  const key = {
    schemaVersion: 1,
    kind: 'beiming-p0-sealed-key',
    blindId,
    seed: seed ?? null,
    keyHash,
    arms: { armA: armA.armName, armB: armB.armName },
    pairs: keyPairs,
  };

  const sheetPath = path.join(absOut, 'blind-sheet.json');
  const keyPath = keyOut ? path.resolve(keyOut) : path.join(absOut, 'sealed-key.json');
  fs.writeFileSync(sheetPath, sheetText);
  writeJson(keyPath, key);

  return {
    blindId,
    pairCount: sheetPairs.length,
    sheetPath,
    keyPath,
    sheet,
    key,
  };
}

function machineBetterSide(mA, mB) {
  if (!mA || !mB) return 'equal';
  if (typeof mA.trackAScore === 'number' && typeof mB.trackAScore === 'number' && mA.trackAScore !== mB.trackAScore) {
    return mA.trackAScore > mB.trackAScore ? 'A' : 'B';
  }
  if (typeof mA.defectCount === 'number' && typeof mB.defectCount === 'number' && mA.defectCount !== mB.defectCount) {
    return mA.defectCount < mB.defectCount ? 'A' : 'B';
  }
  return 'equal';
}

/** 解封盲评结果，计算真实胜率/平局率、按题汇总理由，并做反古德哈特相关性检查。 */
export function scoreBlind({ sheet, key, sheetPath, keyPath } = {}) {
  const s = sheet ?? (sheetPath ? readJson(sheetPath, '盲评表') : null);
  const k = key ?? (keyPath ? readJson(keyPath, '密封密钥') : null);
  if (!s || !k) throw usageError('blind-score 需要 --sheet 与 --key');
  if (s.blindId !== k.blindId) {
    throw contractError('blind-id-mismatch', `盲评表 blindId（${s.blindId}）与密封密钥（${k.blindId}）不匹配`);
  }
  if (!Array.isArray(s.pairs) || !k.pairs || typeof k.pairs !== 'object') {
    throw contractError('blind-format-invalid', '盲评表或密封密钥缺少 pairs');
  }

  let armAWins = 0, armBWins = 0, ties = 0, unjudged = 0;
  let machineAdvantagePairs = 0, alignedWins = 0, alignedTies = 0, contradictions = 0;
  const goodhartDetails = [];
  const byTask = new Map();
  let sumMachineDeltaBMinusA = 0;
  let machineDeltaCount = 0;
  const signProd = [];

  for (const item of s.pairs) {
    const map = k.pairs[item.pairId];
    if (!map) throw contractError('blind-pair-unknown', `密封密钥中找不到 ${item.pairId}`);
    if (item.winner === null || item.winner === undefined || item.winner === '') {
      unjudged++;
      continue;
    }
    if (!['A', 'B', 'tie'].includes(item.winner)) {
      throw new EvalError('blind-winner-invalid', `${item.pairId} 的 winner 只能是 A / B / tie，收到「${item.winner}」`, { exitCode: EXIT.CONTRACT });
    }

    const winnerArm = item.winner === 'tie' ? 'tie' : map[item.winner];
    const winnerName = winnerArm === 'tie' ? 'tie' : k.arms[winnerArm];
    if (winnerArm === 'armA') armAWins++;
    else if (winnerArm === 'armB') armBWins++;
    else ties++;

    const betterSide = machineBetterSide(map.machine?.A, map.machine?.B);
    const armAMachine = map.A === 'armA' ? map.machine?.A : map.machine?.B;
    const armBMachine = map.A === 'armB' ? map.machine?.A : map.machine?.B;
    if (typeof armAMachine?.trackAScore === 'number' && typeof armBMachine?.trackAScore === 'number') {
      const delta = armBMachine.trackAScore - armAMachine.trackAScore;
      sumMachineDeltaBMinusA += delta;
      machineDeltaCount++;
      const blindDir = winnerArm === 'armB' ? 1 : winnerArm === 'armA' ? -1 : 0;
      if (delta !== 0) signProd.push(Math.sign(delta) * blindDir);
    }

    if (betterSide !== 'equal') {
      machineAdvantagePairs++;
      if (item.winner === betterSide) {
        alignedWins++;
      } else if (item.winner === 'tie') {
        alignedTies++;
        goodhartDetails.push({
          pairId: item.pairId,
          taskId: item.taskId,
          kind: 'machine-improved-but-tied',
          machineWinnerArm: k.arms[map[betterSide]],
          blindWinnerArm: 'tie',
          reason: item.reason ?? '',
        });
      } else {
        contradictions++;
        goodhartDetails.push({
          pairId: item.pairId,
          taskId: item.taskId,
          kind: 'machine-improved-but-lost',
          machineWinnerArm: k.arms[map[betterSide]],
          blindWinnerArm: winnerName,
          reason: item.reason ?? '',
        });
      }
    }

    if (!byTask.has(item.taskId)) {
      byTask.set(item.taskId, { taskId: item.taskId, judged: 0, armAWins: 0, armBWins: 0, ties: 0, reasons: [] });
    }
    const row = byTask.get(item.taskId);
    row.judged++;
    if (winnerArm === 'armA') row.armAWins++;
    else if (winnerArm === 'armB') row.armBWins++;
    else row.ties++;
    if (item.reason) row.reasons.push({ pairId: item.pairId, winner: winnerName, reason: item.reason });
  }

  const judged = armAWins + armBWins + ties;
  const armAScore = judged > 0 ? round(((armAWins + ties * 0.5) / judged) * 100, 2) : null;
  const armBScore = judged > 0 ? round(((armBWins + ties * 0.5) / judged) * 100, 2) : null;
  const alignmentRate = machineAdvantagePairs > 0 ? round(alignedWins / machineAdvantagePairs, 4) : null;
  const meanMachineDelta = machineDeltaCount > 0 ? round(sumMachineDeltaBMinusA / machineDeltaCount, 2) : null;
  const signCorrelation = signProd.length > 0 ? round(signProd.reduce((a, b) => a + b, 0) / signProd.length, 4) : null;

  const warnings = [];
  if (machineAdvantagePairs > 0 && contradictions > alignedWins) {
    warnings.push(`机器指标领先的 ${machineAdvantagePairs} 组中，有 ${contradictions} 组在盲选中落败（仅 ${alignedWins} 组胜出），存在明显古德哈特过拟合风险。`);
  } else if (machineAdvantagePairs > 0 && alignmentRate !== null && alignmentRate < 0.5) {
    warnings.push(`机器指标领先的 ${machineAdvantagePairs} 组在盲选中胜出率仅 ${Math.round(alignmentRate * 100)}%（胜 ${alignedWins} / 平 ${alignedTies} / 负 ${contradictions}），机器涨分未转化为真实观感胜利。`);
  }
  if (meanMachineDelta !== null && meanMachineDelta > 5 && armBScore !== null && armBScore < 50) {
    warnings.push(`${k.arms.armB} 相对 ${k.arms.armA} 机器分平均提升 +${meanMachineDelta}，但盲选得分仅 ${armBScore}（低于 50）。`);
  } else if (meanMachineDelta !== null && meanMachineDelta < -5 && armAScore !== null && armAScore < 50) {
    warnings.push(`${k.arms.armA} 相对 ${k.arms.armB} 机器分平均提升 +${Math.abs(meanMachineDelta)}，但盲选得分仅 ${armAScore}（低于 50）。`);
  }

  return {
    ok: true,
    blindId: s.blindId,
    totalPairs: s.pairs.length,
    judged,
    unjudged,
    ties,
    tieRate: judged > 0 ? round(ties / judged, 4) : null,
    arms: {
      armA: {
        name: k.arms.armA,
        wins: armAWins,
        winRate: judged > 0 ? round(armAWins / judged, 4) : null,
        blindScore: armAScore,
      },
      armB: {
        name: k.arms.armB,
        wins: armBWins,
        winRate: judged > 0 ? round(armBWins / judged, 4) : null,
        blindScore: armBScore,
      },
    },
    byTask: [...byTask.values()].sort((a, b) => a.taskId.localeCompare(b.taskId)),
    correlationCheck: {
      machineAdvantagePairs,
      alignedWins,
      alignedTies,
      contradictions,
      alignmentRate,
      meanMachineDelta,
      signCorrelation,
      goodhart_warning: warnings.length > 0,
      warnings,
      details: goodhartDetails,
    },
  };
}
