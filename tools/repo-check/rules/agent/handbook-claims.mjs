// agent.handbook-claims：同一件事分写在好几份手册、提示和注释里，容易各说各话的八条，写得和命令的实际行为不一样就报错。
//   1 正式版能不能直接出，要看是哪一种片（决定 D08）：新片（beiming new 建的，film.json 里有 flow 标记）先走完看片流程；
//     老作品照旧，加 --delivery-mode review 才查 look 与 animatic。说成每部都要先批准、说成谁都能直接出，都不对。
//   2 取一次字体管多大范围：字体存在做片文件夹自己的 .cache/fonts 里，换一个文件夹要再取一次。
//   3 只重做正式版的封装：film assemble 出的是工作版，照着做状态会掉回 draft；要用 build --final --from mux。
//   4 正式版跑完 run.json 记什么：build --final 连机器质检一起跑，status 是 passed 或 failed，不会停在 rendered。
//   5 只渲几帧：film render 必须给 --frames 或 --shot（--final 渲整片除外），不给就退出码 2。
//   6 动态预演的画幅：A、C、D 是半分辨率，B 按 film.json 的原画幅出；只查四条路线共用的说明。
//   7 出片命令和声画核对四条路线通用，不是三条。
//   8 做片的 agent 自己查叫自查，另找 agent 看叫看片，agent 留的话叫备注；不再用一个词混着说，也不给自己打分。
// 一行一行看（Markdown 一段就是一行），注释也算说明；测试、历史和案例归档不看。
import { finding, readCommitted, repoFiles } from './_shared.mjs';

const EXT = /\.(?:md|mjs|cjs|js|ts|html|py|json)$/;
const SKIP = /(?:^|\/)tests?\/|\.test\.|(?:^|\/)fixtures\/|^(?:cases|films|evals|docs\/archive)\/|^CHANGELOG\.md$|^tools\/repo-check\/rules\/agent\/handbook-claims\.mjs$/;
const WHICH_FILM = /老作品|新片|新建的片子|看片流程|流程标记|\bflow\b/;   // 说清了是哪一种片
const REVIEW_MODE = /--delivery-mode review|deliveryMode=review|人工审/;
const GATE_FIRST = [
  /--final.*(?<!不|无|不需|无需)(?:须|需|要)先(?:有|过)[^。；]*(?:闸|look|animatic)/,            // --final 须先有 look 与 animatic 的批准记录
  /(?:认可|确认|批准|签认|豁免)[^。；]{0,12}才(?:能|可以?)?(?:终渲|出?正式版)/,                    // 都拿到用户认可后才终渲
  /(?:终渲|正式版)[^。；：]{0,6}(?:前|先)[^。；：]*(?:必须|须|需|要)有[^。；：]*(?:认可|批准|豁免)/,   // 终渲之前 look 与 animatic 必须有用户认可
  /(?:--final|终渲|正式版)[^。；：]{0,12}(?<!不需要|不用|无需)(?:先|要)(?:查|判|过|走)[^。；：]{0,6}闸/,   // --final 先查闸门
  /三道用户闸|过(?:前?两|三)道闸/,
  /(?:没过|没有?认可)[^。；]{0,16}终渲[^。；]*不往上走/,                                          // 没过 animatic 就出的终渲……都不往上走
  /(?:认可|签认|闸)[^。；]{0,8}前[^。；]{0,6}(?:不许|不要|不把|别)[^。；]{0,6}做长/,                 // look 闸之前不许把片子做长
];

const FREE_FINAL = /默认(?:为|是)?\s*(?:`?automatic`?\s*)?自动交付|自动终渲|直接终渲|(?:--final|终渲|正式版)[^。；]{0,20}(?:无需|不用|不需要|不查|不拦|不等)[^。；]{0,16}(?:look|animatic|闸|批准|认可|用户|原话)/;   // --final 不查 look 与 animatic

const SHARED = /^(?:docs\/creative-review|tools\/(?:film|audio)|engine\/(?:production|audio))\/|^skills\/beiming-film\/references\/workflow\.md$/;

const CLAIMS = [
  {
    bad: s => GATE_FIRST.some(r => r.test(s)) && !REVIEW_MODE.test(s) && !WHICH_FILM.test(s),
    message: '把正式版说成每部片都要先有人批准，没写是哪一种片',
    hint: '写明「新片（beiming new 建的）先走完看片流程」，或「老作品加 --delivery-mode review 才查 look 与 animatic」；规矩在 docs/creative-review/README.md',
  },
  {
    bad: s => FREE_FINAL.test(s) && !WHICH_FILM.test(s),
    message: '把正式版说成谁都能直接出：新片没走完看片流程会被拒',
    hint: '写明「老作品照旧直接出，新片先走完看片流程」；规矩在 docs/creative-review/README.md',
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
  {
    bad: s => /代理审片(?!通过)|送审线|送审单|六维自评/.test(s),
    message: '用了退役的旧词：分不清是做片的自己查，还是另找人看',
    hint: '做片的 agent 自己查写「自查」，另找一个没参与制作的 agent 看写「看片」，agent 留的话写「备注」；给用户看的那一页叫「送审页」',
  },
];

export default {
  id: 'agent.handbook-claims',
  title: '手册、提示和注释里，正式版能不能直接出、谁来看片、怎么只重做封装、跑完记什么，取字体管多大范围，只渲几帧怎么敲，预演多大画幅，说得和命令的实际行为一样',
  run(ctx) {
    const { tracked, untracked } = repoFiles(ctx);
    const out = [];
    for (const rel of new Set([...tracked, ...untracked])) {
      if (!EXT.test(rel) || SKIP.test(rel) || !ctx.inScope(rel)) continue;
      const text = readCommitted(ctx, rel);
      if (text === null || !/闸|终渲|正式版|字体|font|film assemble|film render|cli\.mjs render|rendered|半分辨率|三条路线|自动交付|--final|代理审片|送审|六维自评/i.test(text)) continue;
      text.split(/\r?\n/).forEach((line, i) => {
        for (const c of CLAIMS) if (c.bad(line, rel)) out.push(finding('error', rel, c.message, c.hint, { line: i + 1, excerpt: line.trim().slice(0, 160) }));
      });
    }
    return out;
  },
};
