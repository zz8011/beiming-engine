// route-b.no-runtime-distribution：仓库不提交编译出的原生运行时二进制，也不在 B 路线编排/工具目录里夹带 Rust / WESL / WGSL 源文件（决定 D21）：
//   · git 不跟踪编译产物（raea、beiming-raea、raea-perceive、libraea*、libbeiming_raea* 以及 .dylib/.so/.dll 动态库）；
//   · B 路线业务目录（engine/native、routes/b-native、examples/raea）里没有 .rs / .wesl / .wgsl 文件——运行时源码统一放在 packages/raea/，
//     作品侧着色器以字符串写在我方的 .ts 里（见 engine/native/surface.ts）。
const BINARY = /(^|\/)(raea|beiming-raea|raea-perceive)(\.exe)?$|(^|\/)lib(raea|beiming_raea)[^/]*$|\.(dylib|so|dll)$/i;
const SOURCE_DIRS = ['engine/native', 'routes/b-native', 'examples/raea'];

export default {
  id: 'route-b.no-runtime-distribution',
  title: '不提交运行时编译二进制，B 路线业务目录里没有散落的 Rust / WESL / WGSL 源文件',
  run(ctx) {
    const out = [];
    const g = ctx.git(['ls-files', '-z']);
    const tracked = g.ok ? g.stdout.split('\0').filter(Boolean) : ['engine', 'routes', 'examples', 'tools'].flatMap(d => ctx.walk(d));
    for (const f of tracked) if (BINARY.test(f)) out.push({ level: 'error', file: f, message: '原生运行时的编译二进制或动态库不能进仓库（决定 D21：构建产物放仓外缓存）', hint: '从 git 里删掉（git rm --cached），运行时由 node engine/native/runtime.mjs build 构建到仓库外缓存目录' });
    for (const d of SOURCE_DIRS) {
      for (const f of ctx.walk(d)) {
        if (/\/(media|delivery)\//.test(`/${f}`)) continue;
        if (/\.(rs|wesl|wgsl)$/i.test(f)) out.push({ level: 'error', file: f, message: 'B 路线业务目录里出现 Rust / WESL / WGSL 源文件（运行时源码应统一位于 packages/raea/）', hint: '运行时 Rust / WESL 源码请放在 packages/raea/；作品侧着色器写成 .ts 里的字符串（见 engine/native/surface.ts），改完后用 node engine/native/runtime.mjs build 重建' });
      }
    }
    if (!out.length) out.push({ level: 'info', message: `${g.ok ? 'git 跟踪的' : '目录里的'}文件里没有运行时编译二进制，B 路线业务目录里没有散落的 Rust / WESL / WGSL 文件` });
    return out;
  },
};
