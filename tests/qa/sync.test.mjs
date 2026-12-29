// qa sync：起音检测的精度（合成信号，纯函数）与命令行判定（声音对齐 / 晚 3 帧 / 早半帧）。
// 容差按 routes/directing/craft/animation.md §5.7：声音晚 0–1 帧可以、早不超过 0.25 帧；口型类可晚 2 帧。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { haveFfmpeg, tmp, cleanup, clip, qa, check, writeJson, TEST_PROFILES } from './helpers.mjs';
import { findOnset, findPCenter } from '../../tools/qa/lib/audio.mjs';

const SR = 48000;
// 合成：底噪 + 可选 100 Hz 垫底 + 在 at 秒起的一声（freq 正弦、attack 起音、len 长度、amp 幅度）
function synth({ dur = 3, noise = 0.001, pad = 0, hits = [] }) {
  const x = new Float32Array(Math.round(dur * SR));
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32 - 0.5; };
  for (let i = 0; i < x.length; i++) x[i] = noise * rnd() + pad * Math.sin(2 * Math.PI * 100 * i / SR);
  for (const h of hits) {
    const s0 = Math.round(h.at * SR), n = Math.round((h.len ?? 0.08) * SR), a = Math.max(1, Math.round((h.attack ?? 0.001) * SR));
    for (let i = 0; i < n && s0 + i < x.length; i++) {
      const env = Math.min(1, i / a) * Math.exp(-i / (n / 3));
      x[s0 + i] += (h.amp ?? 0.3) * env * Math.sin(2 * Math.PI * (h.freq ?? 2000) * i / SR);
    }
  }
  return x;
}

test('起音精度：清脆的点击、软起的短音，误差都在 ±1.5 ms 内', () => {
  for (const [at, freq, attack] of [[1.0, 3000, 0.0005], [1.2345, 800, 0.003], [2.5, 220, 0.002]]) {
    const x = synth({ hits: [{ at, freq, attack }] });
    const on = findOnset(x, SR, at + 0.01, {});
    assert.ok(on, `${at}s 的 ${freq} Hz 没检出`);
    assert.ok(Math.abs(on.t - at) <= 0.0015, `${freq} Hz：检出 ${on.t}，应为 ${at}（差 ${((on.t - at) * 1000).toFixed(2)} ms）`);
  }
});

test('低频很满的混音里，弱的高频提示音靠分频带也能检出', () => {
  const at = 1.5;
  const x = synth({ pad: 0.4, hits: [{ at, freq: 1760, amp: 0.03, attack: 0.002, len: 0.15 }] });
  const on = findOnset(x, SR, at, {});
  assert.ok(on, '没检出');
  assert.notEqual(on.band, '全频带', '全频带里被 100 Hz 垫底盖住，应当是在分频带里检出的');
  assert.ok(Math.abs(on.t - at) <= 0.0025, `差 ${((on.t - at) * 1000).toFixed(2)} ms`);
});

test('相邻两声：按中点分窗后各取各的；不分窗时强的一下也不会抢走近处够响的那一下', () => {
  const x = synth({ hits: [{ at: 1.0, amp: 0.5, len: 0.03 }, { at: 1.08, amp: 0.25, len: 0.03, freq: 1500 }] });
  const narrow = findOnset(x, SR, 1.08, { early: 0.04, late: 0.2 });
  assert.ok(narrow && Math.abs(narrow.t - 1.08) <= 0.0015, JSON.stringify(narrow));
  const wide = findOnset(x, SR, 1.08, { early: 0.15, late: 0.2 });
  assert.ok(wide && Math.abs(wide.t - 1.08) <= 0.0015, JSON.stringify(wide));
  const first = findOnset(x, SR, 1.0, { early: 0.15, late: 0.04 });
  assert.ok(first && Math.abs(first.t - 1.0) <= 0.0015, JSON.stringify(first));
});

test('准点处有清楚的一下就认它，旁边更响的脚步不算它错位；真早了的照样看得出', () => {
  const ok = { okEarly: 0.0104, okLate: 0.0417 }, step = { at: 0.91, amp: 0.9, freq: 3000, len: 0.02 }, bell = { at: 1.0, amp: 0.01, freq: 800, attack: 0.002 };
  assert.ok(Math.abs(findOnset(synth({ hits: [step, bell] }), SR, 1.0, {}).t - 0.91) <= 0.002, '不给容差时认了更响的脚步：这个例子才有意义');
  assert.ok(Math.abs(findOnset(synth({ hits: [step, bell] }), SR, 1.0, ok).t - 1.0) <= 0.002);
  assert.ok(Math.abs(findOnset(synth({ hits: [{ ...bell, at: 0.963 }] }), SR, 1.0, ok).t - 0.963) <= 0.002);
  // 认下的那一下比旁边弱得多：把旁边那一下也交出来，由检查提醒；差不多响的不提
  const both = findOnset(synth({ hits: [step, bell] }), SR, 1.0, ok);
  assert.ok(Math.abs(both.louder.t - 0.91) <= 0.002 && both.louder.riseDb > both.riseDb, JSON.stringify(both));
  assert.equal(findOnset(synth({ hits: [step, { ...bell, amp: 0.7 }] }), SR, 1.0, ok).louder, undefined);
});

test('准点处那一下抬升满 12 分贝才先认它：11.9 分贝、旁边有 30 分贝的，判的还是旁边那一下', () => {
  const ok = { okEarly: 0.0104, okLate: 0.0417 }, step = { at: 0.91, amp: 0.0168, freq: 3000, len: 0.02 };
  const at = (amp, ...more) => findOnset(synth({ noise: 0.0001, pad: 0.05, hits: [...more, { at: 1.0, amp, freq: 2000, attack: 0.002 }] }), SR, 1.0, ok);
  const faint = 0.00117, clear = 0.00124;
  assert.deepEqual([at(faint).riseDb, at(clear).riseDb], [11.9, 12.4], '旁边没有别的声音时，准点处这两下要落在门槛两边，例子才有意义');
  const wrong = at(faint, step), right = at(clear, step);
  assert.ok(Math.abs(wrong.t - 0.91) <= 0.002 && wrong.riseDb > 30, JSON.stringify(wrong));
  assert.ok(Math.abs(right.t - 1.0) <= 0.002 && Math.abs(right.louder.t - 0.91) <= 0.002, JSON.stringify(right));
});

test('一样响的连敲两下、事件登记在第二下：它被第一下的余音垫着，抬升只有第一下的零头，也算准', () => {
  const knock = { amp: 0.4, freq: 900, len: 0.15, attack: 0.002 };
  const on = findOnset(synth({ hits: [{ ...knock, at: 0.91 }, { ...knock, at: 1.0 }] }), SR, 1.0, { okEarly: 0.0104, okLate: 0.0417 });
  assert.ok(Math.abs(on.t - 1.0) <= 0.002 && on.riseDb < 0.25 * on.louder.riseDb, JSON.stringify(on));
});

test('准点处有大小两声：都准时，不提醒另有更响的', () => {
  const ok = { okEarly: 0.0104, okLate: 0.0417 }, on = findOnset(synth({ hits: [{ at: 1.0, amp: 0.01, freq: 800, attack: 0.002 }, { at: 1.03, amp: 0.9, freq: 3000, len: 0.02 }] }), SR, 1.0, ok);
  assert.ok(on.t >= 0.99 && on.t <= 1.0417, JSON.stringify(on));
  assert.equal(on.louder, undefined);
});

test('第 0 帧就响的那一声认得出；一开头就响的音乐、慢慢起来的房间底噪，不当成别的事件的声音', () => {
  const ok = { okEarly: 0.0104, okLate: 0.0417 }, first = findOnset(synth({ hits: [{ at: 0, freq: 800, attack: 0.002 }] }), SR, 0, ok);
  assert.ok(first && Math.abs(first.t) <= 0.003, JSON.stringify(first));
  const music = synth({}).map((v, i) => v + 0.3 * Math.sin(2 * Math.PI * 440 * i / SR));
  assert.ok(findOnset(music, SR, 0, ok), '第 0 帧的事件：音乐就是它的声音');
  assert.equal(findOnset(music, SR, 0.125, ok), null, '第 3 帧的事件没有自己的声音：不能拿第 0 帧的音乐说它早了 125 毫秒');
  const room = findOnset(synth({ noise: 0.02 }).map((v, i) => v * Math.min(1, i / (0.4 * SR))), SR, 0, ok);
  assert.ok(!room || room.riseDb < 10, `底噪自己的起伏不到 10 dB，检查会说「很轻的一下」：${JSON.stringify(room)}`);
});

test('只有底噪：不报假起音', () => {
  const x = synth({ noise: 0.0001 });
  assert.equal(findOnset(x, SR, 1.5, {}), null);
  assert.equal(findPCenter(x, SR, 1.5, {}), null);
});

test('复合音效 P-Center：95 ms 低频前导破空风声 + 1.500 s 高频冲击瞬态，findPCenter 精准锁定冲击处（±3 ms）', () => {
  const x = new Float32Array(3 * SR);
  let seed = 777;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32 - 0.5; };
  const hitIdx = Math.round(1.5 * SR);
  const preLen = Math.round(0.095 * SR);
  // 95 ms 宽带起振挥袖风声（1.405 s 处起振 ≥ 15 dB，幅度 0.16，模拟真实前导挥剑气流）
  for (let i = 0; i < preLen; i++) {
    const env = Math.min(1, i / (0.004 * SR)) * (0.35 + 0.65 * (i / preLen)) * 0.16;
    x[hitIdx - preLen + i] += env * rnd();
  }
  // 1.500 s 处清脆高频断水斩击瞬态（主冲击能量远大于前导风声）
  const impLen = Math.round(0.055 * SR);
  for (let i = 0; i < impLen; i++) {
    const env = Math.exp(-i / (0.008 * SR)) * 0.95;
    x[hitIdx + i] += env * (0.65 * Math.sin(2 * Math.PI * 3800 * i / SR) + 0.35 * rnd());
  }
  const on = findOnset(x, SR, 1.5, { early: 0.14, late: 0.14 });
  const pc = findPCenter(x, SR, 1.5, { early: 0.14, late: 0.14 });
  assert.ok(on && on.t < 1.44, `传统 findOnset 应被前导宽带风声起振提前触发：收到 ${JSON.stringify(on)}`);
  assert.ok(pc && Math.abs(pc.t - 1.5) <= 0.003, `findPCenter 应落在 1.500s ±3ms：收到 ${JSON.stringify(pc)}`);
});

// ── 命令行：成片里在 1.0 / 2.0 / 3.125 秒各有一声，事件帧写在 24 / 48 / 72 帧 ──
const skip = haveFfmpeg ? false : '没有 FFmpeg ≥ 7（D09），跳过';
let dir, file;
after(cleanup);
before(() => {
  if (skip) return;
  dir = tmp();
  const expr = "0.4*sin(2*PI*2000*t)*(between(t,1,1.03)+between(t,2,2.03)+between(t,3.125,3.155))+0.002*sin(2*PI*90*t)";
  file = clip(path.join(dir, 'clicks.mp4'), { size: '640x360', audio: `aevalsrc='${expr}':s=48000:d=4` });
});
const film = (events, extra = {}) => ({
  schemaVersion: 2, id: 'qa-sync', title: '同步夹具', route: 'c',
  output: { profile: 't-360p24', width: 640, height: 360, fps: 24, frameCount: 96 },
  shots: [{ id: 'S1', in: 0, out: 96 }], events, aigc: { contains: false }, ...extra,
});
const run = events => qa(['sync', file, '--film', writeJson(path.join(dir, `film-${Math.random().toString(36).slice(2)}.json`), film(events)), '--profile', 't-360p24', '--profiles-file', TEST_PROFILES]);

test('输出文件就是 --events 给的事件表时按用法错误退出，原文件不动', { skip }, () => {
  const out = path.join(dir, 'same-events');
  fs.mkdirSync(out);
  const events = writeJson(path.join(out, 'sync.json'), { fps: 24, events: [{ id: 'a', frame: 24, audio: 'click' }] }), before = fs.readFileSync(events, 'utf8');
  const r = qa(['sync', file, '--events', './sync.json', '--profile', 't-360p24', '--profiles-file', TEST_PROFILES, '--out', '.'], { cwd: out });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.env.error.message, /会覆盖事件表/);
  assert.equal(fs.readFileSync(events, 'utf8'), before);
});

test('事件与声音对齐：sync.events 通过，偏差在 0–2 ms', { skip }, () => {
  const r = run([{ id: 'a', frame: 24, audio: 'click' }, { id: 'b', frame: 48, audio: 'click' }]);
  assert.equal(r.code, 0, r.stderr);
  const rows = check(r.env, 'sync.events').evidence.events;
  for (const e of rows) assert.ok(e.deltaMs >= -1 && e.deltaMs <= 3, JSON.stringify(e));
});

test('准点处只有很轻的一下：不拦，提醒一句可能漏放了；清楚的一声不提', { skip }, () => {
  const wav = (name, amp) => { const p = path.join(dir, name); clip(p, { size: '640x360', audio: `aevalsrc='0.01*sin(2*PI*500*t)*(1+${amp}*gte(t,1)*exp(-8*(t-1))*(1-exp(-400*(t-1))))':s=48000:d=4` }); return p; };
  const keys = f => check(qa(['sync', f, '--film', writeJson(path.join(dir, 'faint.json'), film([{ id: 'bell', frame: 24, audio: 'bell' }])), '--profile', 't-360p24', '--profiles-file', TEST_PROFILES]).env, 'sync.events');
  const faint = keys(wav('faint.mp4', 2));
  assert.deepEqual([faint.status, faint.findings.map(f => f.key)], ['warn', ['faint@bell']]);
  assert.match(faint.findings[0].message, /准点处只有很轻的一下.*分不清是不是它/);
  assert.equal(keys(wav('clear.mp4', 20)).status, 'pass');
});

test('声音晚 3 帧（125 ms）：sync.events 不通过并指出事件', { skip }, () => {
  const r = run([{ id: 'a', frame: 24, audio: 'click' }, { id: 'late', frame: 72, audio: 'click' }]);
  assert.equal(r.code, 4);
  const c = check(r.env, 'sync.events');
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.findings.filter(f => f.status === 'fail').map(f => f.target), ['late']);
});

test('口型类（sync: "lip"）也只放宽到 2 帧：晚 3 帧照样不通过；写 sync: "soft" 只记注意', { skip }, () => {
  const lip = run([{ id: 'lip', frame: 72, audio: 'vo', sync: 'lip' }]);
  assert.equal(check(lip.env, 'sync.events').status, 'fail');
  const soft = run([{ id: 'soft', frame: 72, audio: 'vo', sync: 'soft' }]);
  assert.equal(check(soft.env, 'sync.events').status, 'warn');
  assert.equal(soft.code, 0);
});

test('要求有声的事件一声都没放：不通过，说出是哪几个事件、在第几帧', { skip }, () => {
  const c = check(run([{ id: 'bell', frame: 54, audio: 'click' }]).env, 'sync.events');
  assert.equal(c.status, 'fail');
  assert.match(c.findings.find(f => f.status === 'fail').message, /^1 个要求有声的事件一个起音都没检出：bell（第 54 帧）$/);
});

test('声音早于结果帧：事件写在第 25 帧（声音早 41.7 ms），不通过', { skip }, () => {
  const r = run([{ id: 'early', frame: 25, audio: 'click' }]);
  assert.equal(check(r.env, 'sync.events').status, 'fail');
  assert.match(check(r.env, 'sync.events').findings[0].message, /早/);
});
