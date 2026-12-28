// core/comp/hw-codec 的单测：-encoders 清单解析、各平台硬件编码器探测、探测失败时安全降级，以及非 fast 模式请求硬编必拒。
// 全部经注入的 exec 模拟 ffmpeg：不起子进程、不依赖本机有没有硬编，任何机器上结果都一样。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ffmpegPath } from '../foundation/config.mjs';
import { HARDWARE_ENCODERS, isFastCodecMode, listHardwareEncoders, probeHardwareEncoder } from './hw-codec.mjs';

// 照 `ffmpeg -hide_banner -encoders` 的真实版式拼清单：图例行的名字位置是「=」，必须不被当成编码器。
const listing = (...hardware) => [
  'Encoders:',
  ' V..... = Video',
  ' A..... = Audio',
  ' S..... = Subtitle',
  ' .F.... = Frame-level multithreading',
  ' ...X.. = Codec is experimental',
  ' ------',
  ' V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)',
  ' A....D aac                  AAC (Advanced Audio Coding)',
  ...hardware.map((name) => ` V....D ${name.padEnd(20)} hardware H.264 (codec h264)`),
].join('\n') + '\n';

const ok = (stdout) => () => ({ status: 0, signal: null, stdout });
const refuse = (error) => /^usage\.bad-argument$/.test(error?.code ?? '');

const tally = { pos: 0, neg: 0 };
const CASES = { pos: [], neg: [] };
const add = (kind, name, fn) => CASES[kind].push({ name, fn });
// 经这个入口的调用必须自带 exec：漏注入会落到真实的 spawnSync，结果随本机 ffmpeg 而变，整份单测就不再确定。
const probe = ({ exec, ...opts }) => {
  if (typeof exec !== 'function') throw new Error('单测必须注入 exec，不许落到真实的 spawnSync');
  return probeHardwareEncoder({ codecMode: 'fast', exec, ...opts });
};

// ── 正样本：清单里有硬件编码器时要选中，显式 fast 模式才放行 ──
for (const [label, name] of [['NVENC', 'h264_nvenc'], ['AMF', 'h264_amf'], ['VAAPI', 'h264_vaapi'], ['QSV', 'h264_qsv'], ['VideoToolbox', 'h264_videotoolbox']]) {
  add('pos', `清单只有 ${label} 时选中 ${name}`, () => {
    const result = probe({ exec: ok(listing(name)) });
    assert.equal(result.encoder, name);
    assert.deepEqual(result.candidates, [name]);
    assert.equal(result.reason, null);
    assert.equal(result.errorCode, null);
    assert.ok(Object.isFrozen(result));
  });
}
const EXPECTED_HW_ORDER = ['h264_nvenc', 'h264_amf', 'h264_vaapi', 'h264_qsv', 'h264_videotoolbox'];

add('pos', '五个都在清单里时按既定先后选第一个，candidates 列全（独立字面量断言，禁自引用）', () => {
  const result = probe({ exec: ok(listing('h264_videotoolbox', 'h264_qsv', 'h264_vaapi', 'h264_amf', 'h264_nvenc')) });
  assert.equal(result.encoder, 'h264_nvenc');
  assert.deepEqual(result.candidates, EXPECTED_HW_ORDER);
  assert.deepEqual(HARDWARE_ENCODERS, EXPECTED_HW_ORDER);
  assert.equal(result.reason, null);
});
add('pos', 'fast 的大小写与空白变体、数组与 String 对象都算显式 fast，照常探测', () => {
  for (const codecMode of ['FAST', 'Fast', '  fast \t\n', [' fast '], new String('FAST')]) {
    assert.equal(isFastCodecMode(codecMode), true, String(codecMode));
    assert.equal(probeHardwareEncoder({ codecMode, exec: ok(listing('h264_nvenc')) }).encoder, 'h264_nvenc');
  }
});
add('pos', 'Windows 的 CRLF 清单照样解析', () => {
  assert.equal(probe({ exec: ok(listing('h264_amf').replace(/\n/g, '\r\n')) }).encoder, 'h264_amf');
});
add('pos', '注入的 ffmpeg 路径原样作为命令、参数只有 -hide_banner -encoders 两项', () => {
  const calls = [];
  probe({ ffmpeg: 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe', exec: (cmd, args) => { calls.push([cmd, args]); return ok('')(); } });
  assert.deepEqual(calls, [['C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe', ['-hide_banner', '-encoders']]]);
});
add('pos', '不传 ffmpeg 时用 core/foundation/config.mjs 的 ffmpegPath，不另立一套「ffmpeg 在哪」的口径', () => {
  const calls = [];
  probe({ ffmpeg: undefined, exec: (cmd) => { calls.push(cmd); return ok('')(); } });
  assert.deepEqual(calls, [ffmpegPath]);
});

// ── 负样本：没有硬编、探测失败、非 fast 模式、坏参数，一律不给出硬件编码器或直接拒绝 ──
add('neg', '清单里没有硬件编码器时 encoder=null、reason=no-hardware-encoder', () => {
  const result = probe({ exec: ok(listing()) });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'no-hardware-encoder');
  assert.deepEqual(result.candidates, []);
});
add('neg', '清单只有图例（没有 -encoders 头）时不算有硬件编码器', () => {
  assert.deepEqual(listHardwareEncoders(' V..... = Video\n A..... = Audio\n'), []);
});
add('neg', '形近的名字（前后多字符或连字符后缀）与非视频行（A/S）不算命中', () => {
  const result = probe({ exec: ok(listing('h264_nvenc_pi', 'xh264_nvenc', 'fake_h264_amf', 'h264_vaapi2', 'h264_nvenc-extra')) });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'no-hardware-encoder');
  assert.deepEqual(listHardwareEncoders(' A....D h264_nvenc audio\n S....D h264_vaapi subtitle\n'), []);
});
add('neg', '起不来（ENOENT）时降级：reason=exec-error、errorCode=ENOENT', () => {
  const result = probe({ exec: () => ({ status: null, signal: null, stdout: '', error: Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }) }) });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'exec-error');
  assert.equal(result.errorCode, 'ENOENT');
});
add('neg', '超时（ETIMEDOUT）时降级：reason=timeout', () => {
  const result = probe({ exec: () => ({ status: null, signal: 'SIGTERM', stdout: ' V....D h264_nvenc', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.errorCode, 'ETIMEDOUT');
  assert.deepEqual(result.candidates, []);
});
add('neg', '非零退出时降级：reason=nonzero-exit，半截输出不作数', () => {
  const result = probe({ exec: () => ({ status: 1, signal: null, stdout: listing('h264_nvenc') }) });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'nonzero-exit');
  assert.equal(result.errorCode, null);
});
add('neg', '被信号杀掉时降级：reason=nonzero-exit、errorCode=SIGKILL', () => {
  const result = probe({ exec: () => ({ status: null, signal: 'SIGKILL', stdout: '' }) });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'nonzero-exit');
  assert.equal(result.errorCode, 'SIGKILL');
});
add('neg', '退出码 0 但没有输出时降级：reason=no-output', () => {
  for (const stdout of [undefined, null, 42]) {
    const result = probe({ exec: () => ({ status: 0, signal: null, stdout }) });
    assert.equal(result.encoder, null, String(stdout));
    assert.equal(result.reason, 'no-output');
  }
});
add('neg', 'exec 自己抛错时降级：reason=exec-error，不往外抛', () => {
  const result = probe({ exec: () => { throw new Error('boom'); } });
  assert.equal(result.encoder, null);
  assert.equal(result.reason, 'exec-error');
  assert.equal(result.errorCode, null);
});
add('neg', '错误码不是安全的符号码（可能是本机路径）时不回传，结果里不出现任何路径', () => {
  const result = probe({ exec: () => ({ status: null, signal: null, stdout: '', error: { code: '/users/<user>/bin/ffmpeg' } }) });
  assert.equal(result.reason, 'exec-error');
  assert.equal(result.errorCode, null);
  assert.equal(JSON.stringify(result).includes('/'), false);
});
for (const [label, codecMode] of [['undefined', undefined], ['null', null], ['slow', 'slow'], ['master', 'master'], ['final', 'final'], ['fast 的形近词 faster', 'faster'], ['fast 的形近词 fastest', 'fastest'], ['空字符串', ''], ['false', false], ['数字 0', 0], ['数组 [slow]', ['slow']], ['普通对象', { mode: 'fast' }]]) {
  add('neg', `非 fast 模式（${label}）请求硬编必拒，且不调用 exec`, () => {
    assert.equal(isFastCodecMode(codecMode), false);
    let called = 0;
    assert.throws(() => probeHardwareEncoder({ codecMode, exec: () => { called += 1; return ok(listing('h264_nvenc'))(); } }), refuse);
    assert.equal(called, 0);
  });
}
add('neg', '不传 opts（没写 codecMode）同样必拒', () => {
  assert.throws(() => probeHardwareEncoder(), refuse);
  assert.throws(() => probeHardwareEncoder(null), refuse);
  assert.throws(() => probeHardwareEncoder(undefined), refuse);
});
add('neg', 'ffmpeg 路径为空或不是字符串时必拒', () => {
  for (const ffmpeg of ['', '   ', 42, null]) assert.throws(() => probe({ ffmpeg, exec: ok('') }), refuse);
});
add('neg', 'exec 不是函数时必拒（exec: undefined 是「用默认探测」，不在此列）', () => {
  for (const exec of [null, 'ffmpeg', {}]) {
    assert.throws(() => probeHardwareEncoder({ codecMode: 'fast', exec }), refuse);
  }
});

for (const kind of ['pos', 'neg']) {
  for (const { name, fn } of CASES[kind]) test(`[${kind}] ${name}`, () => { tally[kind] += 1; return fn(); });
}

test('样本分母：正负样本都够数且每条都实际执行（pos >= 4，neg >= 8；0 样本判 FAIL）', (t) => {
  const line = `PR-E3 hw-codec 样本分母 pos=${tally.pos}/${CASES.pos.length} neg=${tally.neg}/${CASES.neg.length}`;
  t.diagnostic(line);
  assert.deepEqual(tally, { pos: CASES.pos.length, neg: CASES.neg.length }, line);
  assert.ok(CASES.pos.length >= 4, `pos 不足 4：${line}`);
  assert.ok(CASES.neg.length >= 8, `neg 不足 8：${line}`);
});
