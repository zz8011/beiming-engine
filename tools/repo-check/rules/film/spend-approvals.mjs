// film.spend-approvals：films/<名>/approvals/ 的花费审批单只记人的原话，agent 不能自己批。
// 文件名 spend-<YYYY-MM-DD>[-n].json，日期与记录时间 at 同一天；内容用 tools/film/lib/spend.mjs 的 validateApproval 判定。
// approvals/used/ 是花费台账（每张审批单用掉时记一份，同名）：只查它对得上一张审批单。
import fs from 'node:fs';
import { filmDirs, importFrom } from './_shared.mjs';

const NAME = /^spend-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/;
const HINT = '用 npm run film -- paint-approve 生成审批单，不要手写';

export default {
  id: 'film.spend-approvals',
  title: '花费审批单只记人的原话与出处，agent 不能自己批',
  async run(ctx) {
    const { validateApproval } = await importFrom(ctx, 'tools/film/lib/spend.mjs');
    const out = [];
    let n = 0;
    for (const d of filmDirs(ctx)) {
      const dir = `${d}/approvals`;
      if (!ctx.isDir(dir)) continue;
      let filmId = d.split('/').pop();
      try { filmId = ctx.readJson(`${d}/film.json`)?.id || filmId; } catch { /* 读不了 film.json 由 film.loadable 报 */ }
      for (const name of fs.readdirSync(ctx.abs(dir)).sort()) {
        if (name.startsWith('.')) continue;
        const file = `${dir}/${name}`;
        if (name === 'used' && ctx.isDir(file)) {
          for (const used of fs.readdirSync(ctx.abs(file)).sort()) {
            if (used.startsWith('.') || !ctx.inScope(`${file}/${used}`)) continue;
            if (!NAME.test(used) || !fs.existsSync(ctx.abs(`${dir}/${used}`))) {
              out.push({ level: 'error', file: `${file}/${used}`, message: '花费台账对不上审批单（approvals/ 下没有同名的审批单）', hint: '台账由 npm run film -- paint-act 写，不要手写、改名或删审批单' });
            }
          }
          continue;
        }
        if (!ctx.inScope(file)) continue;
        n++;
        if (!NAME.test(name)) { out.push({ level: 'error', file, message: 'approvals/ 下只放 spend-<YYYY-MM-DD>[-n].json', hint: HINT }); continue; }
        let rec;
        try { rec = ctx.readJson(file); } catch (e) { out.push({ level: 'error', file, message: `不是合法 JSON（${e.message}）`, hint: HINT }); continue; }
        for (const p of validateApproval(rec, { filmId })) {
          out.push({ level: 'error', file, message: p, hint: '花钱只记人的原话；agent 自己的判断不能当批准' });
        }
        if (typeof rec?.at === 'string' && rec.at.slice(0, 10) !== name.slice(6, 16)) {
          out.push({ level: 'error', file, message: `文件名的日期 ${name.slice(6, 16)} 和记录时间 ${rec.at.slice(0, 10)} 不是同一天`, hint: HINT });
        }
      }
    }
    if (!out.length) out.push({ level: 'info', message: n ? `${n} 张花费审批单都合格` : '还没有花费审批单' });
    return out;
  },
};
