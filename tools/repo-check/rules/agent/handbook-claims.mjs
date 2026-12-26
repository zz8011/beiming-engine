// agent.handbook-claims：同一件事分写在好几份手册、提示和注释里，容易各说各话的七条，写得和命令的实际行为不一样就报错。
//   1 正式版要不要先有人批准：默认自动交付，--final 不查 look / animatic；只有 --delivery-mode review 才查（决定 D08）。
//   2 取一次字体管多大范围：字体存在做片文件夹自己的 .cache/fonts 里，换一个文件夹要再取一次。
//   3 只重做正式版的封装：film assemble 出的是工作版，照着做状态会掉回 draft；要用 build --final --from mux。
//   4 正式版跑完 run.json 记什么：build --final 连机器质检一起跑，status 是 passed 或 failed，不会停在 rendered。
//   5 只渲几帧：film render 必须给 --frames 或 --shot（--final 渲整片除外），不给就退出码 2。
//   6 动态预演的画幅：A、C、D 是半分辨率，B 按 film.json 的原画幅出；只查四条路线共用的说明。
//   7 出片命令和声画核对四条路线通用，不是三条。
// 一行一行看（Markdown 一段就是一行），注释也算说明；测试、历史和案例归档不看。
import { finding, readCommitted, repoFiles } from './_shared.mjs';

const EXT = /\.(?:md|mjs|cjs|js|ts|html|py|json)$/;
const SKIP = /(?:^|\/)tests?\/|\.test\.|(?:^|\/)fixtures\/|^(?:cases|films|evals|docs\/archive)\/|^CHANGELOG\.md$|^tools\/repo-check\/rules\/agent\/handbook-claims\.mjs$/;
const REVIEW_MODE = /--delivery-mode review|人工审|自动交付|automatic/;
const GATE_FIRST = [
  /--final.*(?<!不|无|不需|无需)(?:须|需|要)先(?:有|过)[^。；]*(?:闸|look|animatic)/,            // --final 须先有 look 与 animatic 的批准记录
  /(?:认可|确认|批准|签认|豁免)[^。；]{0,12}才(?:能|可以?)?(?:终渲|出?正式版)/,                    // 都拿到用户认可后才终渲
  /(?:终渲|正式版)[^。；：]{0,6}(?:前|先)[^。；：]*(?:必须|须|需|要)有[^。；：]*(?:认可|批准|豁免)/,   // 终渲之前 look 与 animatic 必须有用户认可
  /(?:--final|终渲|正式版)[^。；：]{0,12}(?<!不需要|不用|无需)(?:先|要)(?:查|判|过|走)[^。；：]{0,6}闸/,   // --final 先查闸门
  /三道用户闸|过(?:前?两|三)道闸/,
  /(?:没过|没有?认可)[^。；]{0,16}终渲[^。；]*不往上走/,                                          // 没过 animatic 就出的终渲……都不往上走
  /(?:认可|签认|闸)[^。；]{0,8}前[^。；]{0,6}(?:不许|不要|不把|别)[^。；]{0,6}做长/,                 // look 闸之前不许把片子做长
];

const SHARED = /^(?:docs\/creative-review|tools\/(?:film|audio)|engine\/(?:production|audio))\/|^skills\/beiming-film\/references\/workflow\.md$/;

const CLAIMS = [
  {
    bad: s => GATE_FIRST.some(r => r.test(s)) && !REVIEW_MODE.test(s),
    message: '把正式版说成要先有人批准：默认自动交付，--final 不查 look / animatic',
    hint: '改成「默认自动交付；要逐步请用户审片加 --delivery-mode review，那时才要先过 look 与 animatic」',
  },
  {
    // 一段话写成一行，按句分开看：同一段里可以一句说渲染程序每台机器装一次，另一句说字体
    bad: s => s.split(/[。；;]/).some(c => /字体|fonts? /i.test(c) && /每台机器|本机(?:缓存|第一次|首次|还?没取过)|只有第一次|首次需|一次即可|on a machine|first time only/i.test(c)),
    message: '把取字体说成每台机器一次：字体存在做片文件夹自己的 .cache/fonts 里',
    hint: '换一个做片文件夹要再取一次；改成「每个做片文件夹第一次」',
  },
  {
    bad: s => /film assemble/.test(s) && /封装|终渲|正式版/.test(s) && !/工作版/.test(s),
    message: '把 film assemble 写成正式版的封装：它出的是工作版，out/latest 改指它，状态掉回 draft',
    hint: '改成 beiming film build <作品> --final --from mux（B 路线 --from web），或写明出的是工作版',
  },
  {
    bad: s => /(?:终渲|正式版|kind['"`]?\s*[:=]\s*['"`]?final).*status['"`]?\s*[:=]\s*['"`]?rendered/.test(s),
    message: '把正式版的 run.json 说成 status: rendered：build --final 连机器质检一起跑',
    hint: '质检过了记 passed，没过记 failed；rendered 只给关键帧、预演这类非交付件',
  },
  {
    bad: s => (s.match(/(?:beiming film|tools\/film\/cli\.mjs) render [^`'"（；。#|]+/g) || []).some(c => /render (?:films\/|<)/.test(c) && !/--(?:frames|shot|final)/.test(c)),
    message: 'film render 没给渲哪几帧，照敲是退出码 2',
    hint: '写上 --frames 0:24 或 --shot <镜头 id>；要整片就写 beiming film build',
  },
  {
    bad: (s, rel) => SHARED.test(rel) && /半分辨率/.test(s) && /预演|animatic/.test(s) && !/\bB\b|route/.test(s),
    message: '四条路线共用的说明把动态预演一律说成半分辨率：B 路线按 film.json 的原画幅出',
    hint: '写成「A、C、D 是半分辨率，B 是原画幅」，或者不提分辨率',
  },
  {
    bad: (s, rel) => SHARED.test(rel) && /(?<!其余|另外|除外的|A、C、D )三条路线/.test(s),
    message: '把出片命令说成三条路线通用：A、B、C、D 都走同一条',
    hint: '改成「四条路线」',
  },
];

export default {
  id: 'agent.handbook-claims',
  title: '手册、提示和注释里，正式版要不要先批准、怎么只重做封装、跑完记什么，取字体管多大范围，只渲几帧怎么敲，预演多大画幅，说得和命令的实际行为一样',
  run(ctx) {
    const { tracked, untracked } = repoFiles(ctx);
    const out = [];
    for (const rel of new Set([...tracked, ...untracked])) {
      if (!EXT.test(rel) || SKIP.test(rel) || !ctx.inScope(rel)) continue;
      const text = readCommitted(ctx, rel);
      if (text === null || !/闸|终渲|正式版|字体|font|film assemble|film render|cli\.mjs render|rendered|半分辨率|三条路线/i.test(text)) continue;
      text.split(/\r?\n/).forEach((line, i) => {
        for (const c of CLAIMS) if (c.bad(line, rel)) out.push(finding('error', rel, c.message, c.hint, { line: i + 1, excerpt: line.trim().slice(0, 160) }));
      });
    }
    return out;
  },
};
