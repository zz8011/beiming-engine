// 北冥引擎 · 读本机的运行记录 <作品>/out/<run-id>/run.json（写由出片编排 tools/film 负责）。出片编排与看片流程的判断共用这一份。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RUN_ID_RE = /^\d{8}-\d{6}-(?:[0-9a-f]{8}|nogit)(?:-dirty)?(?:-\d+)?$/;

// 一次运行是编排器的哪一类（build / animatic / stills / render）：新记录写在 job；旧记录的 kind 就是它
const JOB_OF_KIND = { final: 'build', preview: 'build', animatic: 'animatic', still: null };
export function jobOf(run) {
  if (!run) return null;
  if (run.job) return run.job;
  if (['build', 'animatic', 'stills', 'render'].includes(run.kind)) return run.kind;
  return JOB_OF_KIND[run.kind] ?? (/render/.test(String(run.command || '')) ? 'render' : 'stills');
}

/** outRoot 下的运行，新的在前，读到哪次才解析哪次的 run.json；坏的、还在跑的 run 是 null。 */
export function* runsNewestFirst(outRoot) {
  if (!existsSync(outRoot)) return;
  const names = readdirSync(outRoot, { withFileTypes: true }).filter(e => e.isDirectory() && RUN_ID_RE.test(e.name)).map(e => e.name).sort().reverse();
  for (const id of names) {
    const dir = join(outRoot, id);
    let run = null;
    try { run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')); } catch { /* 坏的或运行中 */ }
    yield { id, dir, run };
  }
}

/** 全部运行（新的在前）。 */
export const listRuns = outRoot => [...runsNewestFirst(outRoot)];
