// render.sine-hash：着色器与 JS 里不新增正弦哈希 fract(sin(x)·大常数)。
// 原因：sin 在大参数下的精度由显卡厂商自定，同一段代码在不同机器上出不同的画面；仓库已有整数哈希，跨机器逐位一致。
// 存量不动（改了会变画面，要走金标准审批）：登记在 sine-hash.baseline.json（文件 → 命中数），只减不增：
// 清单内文件的命中数变多、清单外的文件出现命中，都报错；存量修掉后清单条目多余，报提示，请删条目或调小数字。
//
// 识别（逐行，不跨行）：① fract( sin( / fract( Math.sin( ；② sin(…) 之后紧跟「× 整数部分 5 位以上且带小数的常数」（43758.5453 一类）；③ 常数写在前面的 43758.5453*sin(…)。
// 已知漏判：把 sin 与常数拆成多行或先存进变量、常数是 5 位以上纯整数（和音频的 ×32767 难分）、用变量当常数的非 fract 写法。
// 已知误报：跨多行的块注释中间那几行按代码算。清单按数量记，同一个文件里删一处再加一处不会报。
// 范围：工作树里的 .js .mjs .cjs .jsx .ts .mts .cts .tsx .html .glsl .frag .vert .wgsl .hlsl .metal .rs .py；.md .json 里只是“提到”，不算在用，不扫。
// 跳过：cases/（历史归档）、packages/raea/（B 路线仓内源码运行时子树，见 2026-12-07 决定 D21）、node_modules 等（ctx.walk 已跳）、vendor / third_party / *.min.*。注释行与行内注释不算；井号开头的行只在 Python 里是注释，着色器里是 #define 这类预处理指令，照样查。
const EXT = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|html|glsl|frag|vert|wgsl|hlsl|metal|rs|py)$/;
const SKIP = /^(?:cases|packages\/raea)\/|(?:^|\/)(?:vendor|third_party)\/|\.min\./;
export const BASELINE = 'tools/repo-check/rules/render/sine-hash.baseline.json';

/** 去掉注释：整行注释返回空串；单行块注释与行尾 // 注释去掉 */
function code(l, py) {
  if ((py ? /^\s*#/ : /^\s*(\/\/|\/\*|\*)/).test(l)) return '';
  return l.replace(/\/\*.*?\*\//g, '').replace(/\s\/\/.*$/, '');
}

/** 一行里的命中数 */
export function countHits(line, py = false) {
  const l = code(line, py);
  let n = 0;
  const seen = new Set();
  for (const m of l.matchAll(/\bfract\s*\(\s*(?:Math\.)?sin\s*\(/g)) { n++; seen.add(m.index + m[0].length - 1); }
  n += (l.match(/\b\d{5,}\.\d+\s*\*\s*(?:Math\.)?sin\s*\(/g) ?? []).length;   // 常数在前：43758.5453*sin(…)
  for (const m of l.matchAll(/\bsin\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    if (seen.has(open)) continue;
    let depth = 0, i = open;
    for (; i < l.length; i++) { if (l[i] === '(') depth++; else if (l[i] === ')' && --depth === 0) break; }
    if (depth === 0 && /^\s*\*\s*\d{5,}\.\d+/.test(l.slice(i + 1))) n++;
  }
  return n;
}

export default {
  id: 'render.sine-hash',
  title: '不新增正弦哈希（fract 套 sin 乘大常数；跨显卡结果不一致；存量按清单只减不增）',
  run(ctx) {
    let base = {};
    if (ctx.exists(BASELINE)) {
      try { base = ctx.readJson(BASELINE).files ?? {}; } catch (e) { return [{ level: 'error', file: BASELINE, message: `基线清单读不出来：${e.message}` }]; }
    }
    const out = [];
    const counts = {};
    for (const f of ctx.walk('.')) {
      if (!EXT.test(f) || SKIP.test(f)) continue;
      const lines = ctx.read(f).split('\n');
      const py = f.endsWith('.py'), hits = lines.map(l => countHits(l, py));
      const total = hits.reduce((a, b) => a + b, 0);
      if (!total) continue;
      counts[f] = total;
      if (total <= (base[f] ?? 0) || !ctx.inScope(f)) continue;
      const at = hits.findIndex(h => h > 0);
      out.push({
        level: 'error', file: f, line: at + 1,
        message: base[f] ? `正弦哈希的命中数 ${total} 超过清单登记的 ${base[f]}（不同显卡上结果不同）` : `新出现正弦哈希（${total} 处；不同显卡上结果不同，同一段代码会出不同画面）`,
        hint: 'TSL 用 engine/offscreen/tsl/noise.js 的整数哈希，GLSL 用 engine/look/glsl.js 的 HASH_NOISE，在 CPU 上跑的 JS 用带种子的随机流（beiming/kernel/eval/rng.mjs 的 stream）；存量不要为过检查而改，改动存量会变画面，要走金标准审批；如果只是把清单里已有的文件挪了位置或改了名，把清单里的文件名改成新路径',
        excerpt: lines[at].trim().slice(0, 120),
      });
    }
    for (const f of Object.keys(base)) {
      if ((counts[f] ?? 0) < base[f] && ctx.inScope(BASELINE)) {
        out.push({ level: 'warn', file: BASELINE, message: `${f} 的正弦哈希已从 ${base[f]} 处降到 ${counts[f] ?? 0} 处，清单还登记着 ${base[f]}`, hint: (counts[f] ?? 0) ? `把 ${f} 的数字调成 ${counts[f]}` : `删掉 ${f} 这一条` });
      }
    }
    if (!out.length) out.push({ level: 'info', message: `正弦哈希：存量 ${Object.keys(counts).length} 个文件都在清单内，没有新增` });
    return out;
  },
};
