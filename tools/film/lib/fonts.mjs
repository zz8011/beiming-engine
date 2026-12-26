// 北冥仓库 · 出片编排 · 本片字体核对（字体工具 tools/fonts 归 A 路线包 P12）。
//   fontsCheck(film) → null（不适用：B 路线或 film.json 没写 fonts）| { ok: true, message } | { ok: false, exitCode, code, message, hint }
//   titleFont(film)  → null（不是 D 路线，或 film.json 没写 fonts）| { file, family, weight, sha256 }
// film.json 写了 fonts（字族 → fonts/fonts.lock.json 里锁定的 OFL 字体）的页面作品（A 路线模版）只用本片的字体子集 films/<名>/fonts/：
// 子集还没生成、覆盖不了 texts、文件被改或原始字体换了，页面一打开就报错。出片在开运行目录之前用 tools/fonts/subset.mjs --check
// 的同一段代码（readFilm → plan → checkExisting：不要 Python、不起进程、不写文件）核对，不合格就退出码 4 并给出生成命令，
// 而不是等到页面探测才以「页面错误」退出码 1 失败。film check 把它列为一项。
// 生成子集是作者的一步（写进作品目录、随作品提交），出片命令只核对、不代跑：产物只写运行目录（附录 C4）。
// D 路线不做子集：fonts 第一项就是片名字体，打包时直接用 .cache/fonts 里的完整字体把片名画成字形。没取过（退出码 3）、
// 字体里缺片名的字（退出码 4）都在开渲之前停下。没写 fonts 的旧作品不受影响。
import path from 'node:path';
import { cachedFont, loadLock } from '../../fonts/lock.mjs';
import { readFilm, plan, checkExisting } from '../../fonts/subset.mjs';
import { checkTitleFont, titleText } from '../../../engine/pathtrace/title.mjs';
import { EXIT } from './exit.mjs';

export function titleFont(film, lock = loadLock()) {
  if (film.route !== 'd' || !film.raw?.fonts?.length) return null;
  const [{ family, src, weight }] = plan(lock, [{ ...film.raw.fonts[0], texts: [] }]);
  return { file: cachedFont(src, { lock }), family, weight, sha256: src.sha256 };
}

export function fontsCheck(film, lock) {
  if (film.route === 'b' || !Array.isArray(film.raw?.fonts) || !film.raw.fonts.length) return null;
  if (film.route === 'd') {
    try {
      const font = titleFont(film, lock);
      checkTitleFont(titleText(film.raw.title), font.file);
      return { ok: true, message: `片名字体 ${font.family}（字重 ${font.weight}）已在本机，片名的字都有` };
    } catch (e) {
      return { ok: false, exitCode: e.exitCode || EXIT.RUN, code: 'title-font', message: `片名字体不能用：${e.message}`, hint: e.hint };
    }
  }
  const fix = `node tools/fonts/subset.mjs ${film.relDir}`;
  try {
    const stale = checkExisting(path.join(film.dir, 'fonts'), plan(loadLock(), readFilm(film.dir).fam));
    if (!stale.length) return { ok: true, message: `本片字体子集覆盖 film.json 的全部文字（${film.relDir}/fonts）` };
    return { ok: false, exitCode: EXIT.CONTRACT, code: 'fonts-stale', message: `本片字体子集没生成或已过期：${stale.join('；')}`, hint: `先生成：${fix}（改了 film.json 的 texts 或 fonts 都要重跑）` };
  } catch (e) {
    // 字体工具抛的是命令约定库的错误（contract.* 退出码 4）：film.json 的 fonts / texts 写法或字体锁定清单不合格
    return { ok: false, exitCode: e.exitCode || EXIT.RUN, code: 'fonts-spec', message: `本片字体声明不合格：${e.message}`, hint: e.hint || 'node tools/fonts/subset.mjs --help 看写法' };
  }
}
