// 北冥仓库 · 出片编排 · 成片质检才会拦的毛病，提前说：film check、animatic、build 混音之后三处用。
// 全部调 tools/qa/cli.mjs 现成的子命令：标准、容差、措辞和豁免都和成片质检是同一份。
// 查不了（缺环境、质检自己出错）返回 null，原因交给 onMiss；提前查只会早说，不会多拦。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './repo.mjs';
import { qaCli, parseOut } from './qa.mjs';
import { collectWaivers, applyWaivers } from '../../qa/lib/waivers.mjs';

async function qaChecks(exec, args, { onMiss = () => {}, ...o } = {}) {
  const cli = qaCli();
  if (!cli) return null;
  try {
    const r = await exec(process.execPath, [cli, ...args, '--json'], { cwd: ROOT, label: `提前质检（qa ${args[0]}）`, timeoutSec: 900, quiet: true, sweep: false, okCodes: [0, 1, 2, 3, 4], ...o });
    const out = parseOut(r.stdout);
    const hints = [...new Set(String(r.stderr || '').split('\n').filter(l => l.startsWith('[提醒] ')))]
      .map(l => ({ id: 'page', findings: [{ key: 'hint', status: 'warn', message: l.slice(5) }] }));
    // 作品自己有一帧画不出来：不是查不了，出片时会停在同一帧
    if (/^(page|offscreen)\.(render|error|load)$/.test(out?.error?.code)) return [{ id: 'page', findings: [{ key: 'broken', status: 'fail', message: `画面渲不出来：${out.error.message}` }] }, ...hints];
    const checks = [0, 4].includes(r.code) ? out?.result?.checks : null;
    if (Array.isArray(checks)) return [...checks, ...hints];
    if (out?.error?.code === 'usage.nothing-to-check') return null;   // 没有要出声的事件：不是没查成，成片质检也不查
    onMiss(out?.error?.message || `质检退出码 ${r.code}`);
  } catch (e) {
    if (o.signal?.aborted) throw e;
    onMiss(e.message);
  }
  return null;
}

/** 报告里没过的和要留意的，各写成一句：是什么、第几帧、怎么改。已豁免的状态是 waived，自然不在内；
 *  「未执行」是提前查时故意不给料（如不看像素），不是作品的毛病，也不说。
 *  缺字在报告里一个字一条，这里同一个原因的合成一句：字体名写错一处，不该刷几百行。 */
export function findingsOf(checks, skip = () => false) {
  return checks.flatMap(c => [...Map.groupBy((c.findings || [])
    .filter(f => (f.status === 'fail' || f.status === 'warn') && f.key !== 'not-run' && !skip(c, f)), f => f.detail?.why ?? f).values()]
    .map(([f, ...more]) => ({
      level: f.status, check: c.id,
      message: `${more.length ? `${more.length + 1} 个字是同一个原因（${[f, ...more].slice(0, 20).map(x => x.target).join('')}${more.length > 19 ? '…' : ''}），头一个：` : ''}${f.message}${f.frames && !/第 ?\d/.test(f.message) ? `（第 ${f.frames[0]} 帧）` : ''}${f.hint ? `。改法：${f.hint}` : ''}`,
    })));
}

const profileArgs = profile => (profile && !profile.custom ? ['--profile', profile.id] : []);

// 现开页面截的图有时分不出字和背景，成片质检用的是渲染时记下的对照图：这里没量到不算毛病，只说一声还不知道、怎么让它量得到。
// 没有 window.TEXTS 在 film check 里已经单独提醒。
const unmeasured = f => f.key.startsWith('unmeasured@');
const skipPageText = (c, f) => unmeasured(f) || f.key === 'no-texts';

/** 网页画字的作品（A、C，离屏作品带 offscreen）：打开页面查文字那一组。 */
export async function pageTexts(exec, { filmFile, pageDir, size, profile, offscreen = false, fps }, o) {
  // 每秒抽 6 帧：十秒的片子十秒左右查完
  const step = Math.max(1, Math.round(fps / 6));
  const run = n => qaChecks(exec, ['texts', '--film', filmFile, '--page', pageDir, '--size', `${size[0]}x${size[1]}`, '--step', String(n), ...(offscreen ? ['--offscreen'] : []), ...profileArgs(profile)], o);
  let checks = await run(step), rough = step > 1;
  // 抽帧量的停留时长会差几帧：有会拦的、或者过了下限却没超出这点误差的，才逐帧重查，说的数和成片质检一样，不误拦也不漏说。
  // 只是提醒的不重查：重的片子一帧要一百多毫秒，十秒的片子会白等一分多钟，而且每查一次等一次
  const near = c => c.id === 'texts.duration' && (c.evidence?.rows || []).some(r => r.opaqueSec >= r.needSec && r.opaqueSec - r.needSec < (step - 1) / fps);
  if (rough && checks?.some(c => c.id !== 'page' && (near(c) || (c.findings || []).some(f => f.status === 'fail')))) {
    const exact = await run(1);
    if (exact) { checks = exact; rough = false; }
  }
  if (!checks) return checks;
  const found = findingsOf(checks, skipPageText);
  return [...found, ...checks.flatMap(c => (c.findings || []).filter(unmeasured)
    .map(f => ({ level: 'info', check: c.id, message: `${f.message}，够不够要到成片质检才知道${f.hint ? `。${f.hint}` : ''}` }))),
    ...(rough && found.some(f => f.check === 'texts.duration') ? [{ level: 'info', check: 'texts.duration', message: `停留时长的准数（上面是隔 ${step} 帧量的，最多差 ${(step / fps).toFixed(1)} 秒）到成片质检才有` }] : [])];
}

/** D 路线场景里的字：不看像素能查的几项（停留、安全区、出画、行首行尾）。
 *  画没画出来要开、关文字的两张图，这里没有渲，不报（藏字另由 bundle.mjs 的 unhiddenTexts 查）。 */
export async function sceneTexts(exec, { filmFile, textsFile, profile }, o) {
  const checks = await qaChecks(exec, ['texts', '--film', filmFile, '--texts', textsFile, '--no-contrast', ...profileArgs(profile)], o);
  return checks && findingsOf(checks, (c, f) => c.id === 'texts.glyphs' && f.key !== 'title-missing');
}

/** D 路线：场景没按 ctx.hideTexts 藏字（或根本没画）的字。不用看像素；豁免照成片质检的 texts.glyphs 认。 */
export async function hiddenTextProblems(film, bundlePath, textsFile) {
  if (film.pathtrace?.overlay === 'page' || !fs.existsSync(bundlePath) || !fs.existsSync(textsFile)) return [];
  const { unhiddenTexts } = await import('../../../engine/pathtrace/bundle.mjs');
  const found = await unhiddenTexts(bundlePath, JSON.parse(fs.readFileSync(textsFile, 'utf8')).frames || []);
  const check = {
    id: 'texts.glyphs', status: 'fail',
    findings: found.map(({ id, text, frame }) => ({
      key: `not-drawn@${id}`, target: id, status: 'fail', frames: [frame, frame + 1],
      message: `「${text}」第 ${frame} 帧画面上没有这行字，或者场景没按 ctx.hideTexts 藏字：开、关文字交给渲染程序的画面一模一样`,
      hint: '把这行字真的画出来，ctx.hideTexts 为 true 时只藏字、留着底牌（照 routes/d-pathtrace/README.md「给旧作品补片名」）',
    })),
  };
  applyWaivers(check, collectWaivers({ film: { ...film.raw, id: film.id, file: path.join(film.dir, 'film.json') }, root: ROOT }).waivers);
  return findingsOf([check]);
}

const eventArgs = ctx => {
  const file = path.join(ctx.run.dir, 'events.json');
  return !ctx.film.events.length && fs.existsSync(file) ? ['--events', file] : [];
};

const filmFileOf = ctx => ctx.filmEffective?.path || path.join(ctx.film.dir, 'film.json');
/** 声画拿混音本身查：小样里的声音压得狠，压在门槛边上的起音会翻过来，说「会被拦」，整片却没事。 */
const soundChecks = (ctx, wav, onMiss) => qaChecks(ctx.exec, ['sync', wav, '--film', filmFileOf(ctx), ...eventArgs(ctx), ...profileArgs(ctx.profile)], { onMiss, ...(ctx.signal ? { signal: ctx.signal } : {}) });

/** 出整片：混音做完就查声画，有会被拦的当场停下，不等画面渲完。跳过成片质检的两种情况这里也跳过。 */
export async function soundPrecheck(ctx, wav) {
  if (ctx.kind !== 'build' || ctx.opts.noQa || ctx.sizeWork || !wav || !fs.existsSync(wav)) return;
  const checks = await soundChecks(ctx, wav, why => ctx.warn('sound-picture-look', `声画这会儿没查成，画面照常接着渲，成片质检再查：${why}`));
  const { fail: bad = [], warn: notes = [] } = Object.groupBy(checks ? findingsOf(checks) : [], f => f.level);
  for (const f of notes) ctx.warn('sound-picture-look', f.message);   // 成片质检只说有几条要留意，这里逐条说
  if (bad.length) ctx.fail(4, 'sound-picture-sync', `声音和画面没对上，画面没有接着渲：${bad.map(f => f.message).join('；')}`, `改完先跑 beiming film mix ${ctx.film.relDir} 单独查声音`);
}

/** 小样的画面异常。半分辨率下边缘线、露底的位置和成片对不上（只是给人看的提醒），不在小样里报。 */
export async function animaticPicture(ctx, onMiss) {
  const checks = await qaChecks(ctx.exec, ['report', ctx.art.animatic, '--film', filmFileOf(ctx),
    '--skip', 'delivery,texts,plates,projection,layer-a,sweep,sync', '--no-sheet', '--out', path.join(ctx.run.work, 'forecast'), ...profileArgs(ctx.profile)], { onMiss });
  return checks && findingsOf(checks.filter(c => c.id.startsWith('visual.')), c => c.id === 'visual.edge-line' || c.id === 'visual.edge-clear');
}
/** 小样的声画。没有混音就没得查。 */
export async function animaticSound(ctx, wav, onMiss) {
  const checks = wav && fs.existsSync(wav) ? await soundChecks(ctx, wav, onMiss) : null;
  return checks && findingsOf(checks);
}

export function forecastText(found, looked) {
  const bad = found.filter(f => f.level === 'fail'), notes = found.filter(f => f.level === 'warn');
  const lines = [bad.length ? `照这样出整片，会被拦的有 ${bad.length} 条：` : `照这样出整片：${looked.join('、') || '这次没有能提前查的项目，'}${looked.length ? '没查出会被拦的' : '到成片质检再看'}`,
    ...bad.map((f, i) => `  ${i + 1}. ${f.message}`)];
  if (notes.length) lines.push(`另有要留意的 ${notes.length} 条：`, ...notes.slice(0, 8).map(f => `  - ${f.message}`), ...(notes.length > 8 ? [`  - 其余 ${notes.length - 8} 条到成片质检报告里看`] : []));
  lines.push(...found.filter(f => f.level === 'info').map(f => `还不知道：${f.message}`));
  return lines.join('\n');
}
