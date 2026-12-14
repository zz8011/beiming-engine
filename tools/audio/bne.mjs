#!/usr/bin/env node
// 北冥仓库 · .bne 参数拟合音效包回放（npm run audio:bne）：把不含波形的参数「配方」确定性渲染成
// 48 kHz 立体声 WAV（PCM_24）。实现在 engine/audio/bne/（容器 codec.py + 回放核 render.py，无 torch，
// 用法见 engine/audio/bne/README.md）；这里只做命令约定和选解释器（tools/env/py.mjs）。
//   node tools/audio/bne.mjs --in <包.bne> --out <出.wav> [--seed N] [--no-shape] [--json]
//   node tools/audio/bne.mjs --tex <纹理.bne> --evt <事件.bne> --out <出.wav> [--seed N] [--no-shape] [--json]
import { isMain, runCli } from '../../core/foundation/cli.mjs';
import { pythonCommand } from './lib/front.mjs';

export const command = pythonCommand({
  name: 'audio:bne',
  summary: '回放 .bne 参数拟合音效包 → 48 kHz 立体声 WAV（确定性，同包同种子逐样本一致）',
  usage: ['node tools/audio/bne.mjs --in <包.bne> --out <出.wav> [--seed <种子>] [--no-shape] [--json]',
          'node tools/audio/bne.mjs --tex <纹理.bne> --evt <事件.bne> --out <出.wav> [--seed <种子>] [--no-shape] [--json]'],
  module: 'engine.audio.bne',
  description: [
    '单层资产用 --in（模态 + 调性 ton_f 谱线 + 细频率雕刻 + 噪声 + 点击 + 峰整形）；两层资产用 --tex + --evt（纹理去周期铺满 + 事件层 + 前景原子层）。',
    '支持宽带与调性（ton_f）资产的 AM 周期调幅；畸形或越界参数按 Fail-Closed 拒绝。',
    '输出 48 kHz 立体声 PCM_24（M/S 组装：L=M+S，R=M−S；无侧声道时复制 M）。--seed 覆盖包内噪声种子，--no-shape 跳过峰整形。',
  ],
  options: {
    in: { type: 'string', arg: '<包.bne>', describe: '单层资产 .bne（与 --tex/--evt 二选一）' },
    tex: { type: 'string', arg: '<纹理.bne>', describe: '两层资产的纹理层 .bne（须与 --evt 一起给）' },
    evt: { type: 'string', arg: '<事件.bne>', describe: '两层资产的事件层 .bne（须与 --tex 一起给）' },
    out: { type: 'string', arg: '<出.wav>', describe: '输出 WAV（必填，48 kHz、立体声、PCM_24）' },
    seed: { type: 'number', arg: '<种子>', describe: '覆盖包内噪声种子（0 到 2^31-1 的整数，默认用包内种子）' },
    'no-shape': { type: 'boolean', describe: '不做峰整形（shape_* 字段存在也跳过）' },
  },
  examples: ['node tools/audio/bne.mjs --in pack.bne --out out.wav', 'node tools/audio/bne.mjs --tex tex.bne --evt evt.bne --out out.wav --json'],
  exitCodes: { 0: '成功', 1: '运行失败', 2: '用法错误（坏包、缺键、参数非法、种子越界）', 3: '输入文件不存在', 130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理' },
});

if (isMain(import.meta.url)) await runCli(command);
