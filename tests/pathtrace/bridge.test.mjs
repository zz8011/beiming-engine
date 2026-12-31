// 八个工具渲光追镜头那条路（core/backends/pathtrace-worker.mjs 接渲染程序）：画错的图不能交回去
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { createPathtraceBackend } from '../../core/backends/pathtrace.mjs';

test('自写着色代码有语法错，渲染程序去掉它们照样画、照样应答成功：不交这张图，报错里有写错的那一行；没写错的照常交', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-bridge-')), hook = path.join(dir, 'hook.mjs');
  // 假渲染程序就是 node 自己，启动时先跑这段。真的那个也是先说这句话、画完图再应答。
  // 桥接进程也会跑到这段：让它一直忙，那句话和应答攒到一起才读，这时应答总是先读到
  fs.writeFileSync(hook, `import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
const who = path.basename(process.argv[1] ?? '');
if (who === 'pathtrace-worker.mjs') setInterval(() => { const end = performance.now() + 50; while (performance.now() < end); }, 1);
if (who === 'serve') {
  fs.writeSync(1, '{"adapter":"假显卡","ready":true}\\n');
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const job = JSON.parse(line);
    if (process.env.MOCK_PT_DROPPED) fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\n     |\\n1131 |     o.base = vec3<f32>(n);\\n     |     ^ chars 9..10\\n");
    fs.writeFileSync(job.out, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: {} }) + '\\n');
  }
  process.exit(0);
}
`);
  const open = extra => createPathtraceBackend({
    id: 'beiming-pt', timeoutMs: 15_000,
    env: { ...process.env, BEIMING_PT_BIN: process.execPath, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${pathToFileURL(hook).href}`].filter(Boolean).join(' '), ...extra },
  }).open({ game: hook, output: { size: [1, 1], fps: '24/1' } });
  let session;
  try {
    session = await open({});
    assert.equal((await session.renderFrame(0)).width, 1);
    await session.close();
    session = await open({ MOCK_PT_DROPPED: '1' });
    for (const frame of [0, 1]) await assert.rejects(() => session.renderFrame(frame), /着色代码有语法错.*unexpected token `identifier `o``\n[\s\S]*1131 \| {5}o\.base = vec3<f32>\(n\);/);
  } finally {
    await session?.close();
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('stderr 晚于 stdout 到达、分块到达或含 Windows CRLF (\\r\\n) 时仍确定性拦截并保留完整报错行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-bridge-race-')), hook = path.join(dir, 'hook.mjs');
  fs.writeFileSync(hook, `import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
const who = path.basename(process.argv[1] ?? '');
if (who === 'serve') {
  fs.writeSync(1, '{"adapter":"假显卡","ready":true}\\r\\n');
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const job = JSON.parse(line);
    fs.writeFileSync(job.out, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    const mode = process.env.MOCK_PT_MODE;
    if (mode === 'late-crlf') {
      fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: {} }) + '\\r\\n');
      setTimeout(() => {
        fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\r\\n     |\\r\\n1131 |     o.base = vec3<f32>(n);\\r\\n     |     ^ chars 9..10\\r\\n");
      }, 10);
    } else if (mode === 'chunked-crlf') {
      fs.writeSync(2, "[game error] this scene's material, volume or geometry functions do not compile, so it is drawn without them: the kernel's WESL: error: chars 9..10: unexpected token \`identifier \`o\`\`, expected \`;\`\\r");
      fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: {} }) + '\\r\\n');
      setTimeout(() => {
        fs.writeSync(2, "\\n     |\\r\\n1131 |     o.base = vec3<f32>(n);\\r\\n");
      }, 6);
      setTimeout(() => {
        fs.writeSync(2, "     |     ^ chars 9..10\\r\\n");
      }, 12);
    } else {
      fs.writeSync(1, JSON.stringify({ id: job.id, ok: true, stats: {} }) + '\\n');
    }
  }
  process.exit(0);
}
`);
  const open = extra => createPathtraceBackend({
    id: 'beiming-pt', timeoutMs: 15_000,
    env: { ...process.env, BEIMING_PT_BIN: process.execPath, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${pathToFileURL(hook).href}`].filter(Boolean).join(' '), ...extra },
  }).open({ game: hook, output: { size: [1, 1], fps: '24/1' } });
  const expected = /着色代码有语法错.*unexpected token `identifier `o``\n[\s\S]*1131 \| {5}o\.base = vec3<f32>\(n\);/;
  let session;
  try {
    for (const mode of ['late-crlf', 'chunked-crlf']) {
      session = await open({ MOCK_PT_MODE: mode });
      for (const frame of [0, 1]) await assert.rejects(() => session.renderFrame(frame), expected);
      await session.close();
      session = null;
    }
    session = await open({});
    assert.equal((await session.renderFrame(0)).width, 1);
  } finally {
    await session?.close();
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});
