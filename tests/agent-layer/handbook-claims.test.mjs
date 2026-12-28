// 北冥仓库 · agent.handbook-claims 规则测试（node --test tests/agent-layer/handbook-claims.test.mjs）
// 测什么：说明、命令提示和注释里，把正式版说成每部都要先批准、说成谁都能直接出、把取字体说成每台机器一次、把只出工作版的命令写成
//         正式版的一步、把正式版的 status 写成 rendered，都报错并说明怎么改；
//         给一条少了参数、照敲就报错的 film render，四条路线共用的说明里把预演一律说成半分辨率、把路线说成三条，用退役的旧词，也报错；
//         写明是新片还是老作品的、写明 --delivery-mode review 才查的、说渲染程序每台机器装一次的不算。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-handbook-claims-'));
test.after(() => fsRetryRm(TMP, { recursive: true, force: true }));

/** 一句话一个文件，跑一次规则，返回报了错的文件 → 提示。 */
function flagged(files) {
  const dir = fs.mkdtempSync(path.join(TMP, 'fx-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), `${body}\n`);
  }
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true }).status, 0);
  const r = spawnSync(process.execPath, [CLI, '--only', 'agent.handbook-claims', '--root', dir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  const found = JSON.parse(r.stdout).data.findings.filter(f => f.level === 'error');
  assert.equal(r.status, found.length ? 4 : 0, r.stderr);
  return Object.fromEntries(found.map(f => [f.file, `${f.message}｜${f.hint}`]));
}

test('把正式版说成每部都要先有人批准，或谁都能直接出：报错；写明是哪一种片、或写明 --delivery-mode review 的不算', () => {
  // 每一句都是仓库里真出现过的写法
  const bad = flagged({
    'docs/a.md': '终渲 `--final` 须先有 look 与 animatic 的批准记录。',
    'docs/routes/b.md': '终渲之前 look 与 animatic 必须有用户认可或原话豁免；「已交付」只能由 accepted 状态生成。',
    'routes/README.md': '4. **过三道闸**（D08）：先出风格关键帧（look），再做动态预演（animatic），两道都拿到用户确认，才终渲（final）。',
    'routes/c/README.md': '- **三道闸**（D08）：先过 look，再过 animatic，都拿到用户认可后才终渲。',
    'skills/x/flow.md': '整片仍走 `beiming film stills / animatic / build --final` 三道用户闸（D08）。',
    'tools/film/build.mjs': '// --final 先查闸门（D08）：look 与 animatic 必须是用户通过或带用户原话的豁免，否则退出码 4。',
    'tools/film/frames.mjs': '// 终渲质量的帧段也要过闸（D08）：先判闸门，拒绝时一帧不渲',
    'docs/review.md': '- 出片时 look / animatic 还没认可的终渲（`render-bypassed-gate`）、QA 查的不是这次成片的，都不往上走。',
    'engine/state.js': '// 只有连续满足的阶段才算数：没过 animatic 就出的终渲、QA 报告对不上成片的，都不往上走。',
    'routes/a/README.md': '- look 闸之前不许把片子做长。',
    'routes/a/LOOKDEV.md': '> 3–5 张钥匙帧经用户签认之前，**不许把片子做长**（look 闸，决定 D08）。',
    'routes/routes.json': '"title": "风格关键帧与联系表，给用户定画风（D08 的 look 闸；用户认可之前不把片子做长）"',
  });
  assert.equal(Object.keys(bad).length, 12, JSON.stringify(bad, null, 1));
  for (const m of Object.values(bad)) assert.match(m, /每部片都要先有人批准.*新片.*老作品加 --delivery-mode review/);
  const free = flagged({
    'docs/a.md': '`--final` 不需要先过 look 闸，也无需先有批准记录。',
    'docs/d.md': '默认自动交付：`--final` 不查 look 与 animatic，不用等用户认可后才终渲。',
    'tools/film/build.mjs': "const next = '终渲：beiming film build films/my-film --final（默认直接终渲并跑机器质检）';",
    'skills/x/SKILL.md': '`film build --final` 默认 `automatic` 自动交付模式（不查人工前置闸，机器 QA 照常执行）。',
  });
  assert.equal(Object.keys(free).length, 4, JSON.stringify(free, null, 1));
  for (const m of Object.values(free)) assert.match(m, /谁都能直接出.*新片先走完看片流程/);
  assert.deepEqual(flagged({
    'docs/a.md': '新片走完看片流程才能终渲；老作品照旧，`--final` 不查 look 与 animatic。',
    'docs/d.md': '新片：样张用户认可、小样有人看过，才出正式版。',
    'engine/state.js': '// deliveryMode=review 时没过这两道就出的终渲也不往上走。',
    'docs/b.md': '加 `--delivery-mode review` 时，终渲之前 look 与 animatic 必须有用户认可。',
    'docs/c.md': '同一档位重出终渲之前，上一版要先有结论；用户签认后才写 accepted。',
    'docs/e.md': '加 `--delivery-mode review` 时，没过 animatic 就出的终渲不往上走，用户认可钥匙帧之前不许把片子做长。',
    'docs/f.md': 'QA 查的不是这次成片的、用户认可的不是这一版成片的，都不往上走。',
    'CHANGELOG.md': '- 终渲 `--final` 须先有 look 与 animatic 的批准记录。',
    'cases/source/a.md': '两道都拿到用户确认，才终渲。',
  }), {});
});

test('把取字体说成每台机器一次：报错；说渲染程序每台机器装一次的不算', () => {
  const bad = flagged({
    'docs/a.md': '取片名用的开源字体到本机缓存（约 18 MB，要联网；取过就跳过）。',
    'tools/a.mjs': "const hint = '先跑 beiming fonts fetch 取原始字体（要联网，一次即可）';",
  });
  assert.deepEqual(Object.keys(bad).sort(), ['docs/a.md', 'tools/a.mjs']);
  for (const m of Object.values(bad)) assert.match(m, /每个做片文件夹/);
  assert.deepEqual(flagged({ 'docs/a.md': '渲染程序每台机器装一次；片名字体每个做片文件夹取一次。' }), {});
});

test('把 film assemble 写成正式版的封装、把正式版的 status 写成 rendered：报错；写明是工作版、说渲染器和状态机的不算', () => {
  // 每一句都是仓库里真出现过的写法
  const bad = flagged({
    'docs/a.md': '| 10 | 封装 | `out/<run-id>/` 的网页版与母版 | `beiming film assemble <作品>` | 渲染 | 成片 sha256 写进 `run.json` |',
    'docs/b.md': '| 8 | 终渲 | `out/<run-id>/` 里的成片与 `run.json`（`kind: final`、`status: rendered`），`out/latest` 指向它 |',
    'docs/c.md': '  AA -- "终渲：run.json kind=final、status=rendered" --> R[rendered]',
    'engine/state.js': `const next = '终渲：beiming film render <作品> --final；run.json 写 kind: "final"、status: "rendered"';`,
  });
  assert.deepEqual(Object.keys(bad).sort(), ['docs/a.md', 'docs/b.md', 'docs/c.md', 'engine/state.js']);
  assert.match(bad['docs/a.md'], /工作版.*--final --from mux/);
  for (const f of ['docs/b.md', 'docs/c.md', 'engine/state.js']) assert.match(bad[f], /passed.*failed/);
  assert.deepEqual(flagged({
    'docs/a.md': '只重做封装：`beiming film build <作品> --final --from mux`；`beiming film assemble` 出的是工作版，不算正式版。',
    'docs/b.md': '渲染器写 `run.json` 的 `kind`（final / animatic / preview / still）与 `status: rendered`，由 QA 判定。',
    'docs/c.md': '最近一次运行是终渲（`kind: final`，`status` 为 rendered / passed / accepted，记录合格）。',
    'tools/help.mjs': "export const DOC = { usage: ['beiming film assemble <作品目录> [选项]'] };",
  }), {});
});

test('叫人敲 film render 却没给渲哪几帧：报错；给了 --frames / --shot 的、只提命令名的不算', () => {
  const bad = flagged({
    'docs/a.md': '- **单独重渲或复检**：`beiming film render films/my-film`、`beiming film qa films/my-film`',
    'docs/b.md': '`node tools/film/cli.mjs render films/my-film`',
    'tools/a.mjs': "const next = 'beiming film render <作品目录> --clip';",
  });
  assert.deepEqual(Object.keys(bad).sort(), ['docs/a.md', 'docs/b.md', 'tools/a.mjs']);
  for (const m of Object.values(bad)) assert.match(m, /退出码 2.*--frames.*--shot/);
  assert.deepEqual(flagged({
    'docs/a.md': '`beiming film render films/my-film --frames 0:24`（或 `--shot <镜头 id>`）、`beiming film render films/my-film --final`；供 film stills / film render 调用。',
    'tools/a.mjs': "export const DOC = { usage: ['beiming film render <作品目录> (--frames a:b[,…] | --shot <镜头 id>) [--clip]'] };",
  }), {});
});

test('四条路线共用的说明里，把预演一律说成半分辨率、把路线说成三条：报错；分路线说的、只讲一条路线的手册不算', () => {
  // 每一句都是仓库里真出现过的写法
  const bad = flagged({
    'docs/creative-review/README.md': '| ⛔3 动态预演 | `animatic` | 阻断终渲 | 由正片时间轴驱动的整片预演（半分辨率、占位主体、临时声）与联系表 |',
    'skills/beiming-film/references/workflow.md': '| `animatic` | 半分辨率动态预演（时长、切点同正片），给用户定节奏 |',
    'engine/production/a.js': "const next = '⛔3 动态预演：按正片时间轴出半分辨率预演给用户看';",
    'tools/film/a.mjs': "  summary: '北冥出片编排：依据作品描述 film.json 出片（三条路线、三个平台同一套参数与退出码）',",
    'engine/audio/a.py': '"""北冥引擎 · 声画拍点核对（三条路线通用）"""',
  });
  assert.equal(Object.keys(bad).length, 5, JSON.stringify(bad, null, 1));
  for (const f of ['docs/creative-review/README.md', 'skills/beiming-film/references/workflow.md', 'engine/production/a.js']) assert.match(bad[f], /B 路线.*原画幅/);
  for (const f of ['tools/film/a.mjs', 'engine/audio/a.py']) assert.match(bad[f], /四条路线/);
  assert.deepEqual(flagged({
    'docs/creative-review/README.md': '整片预演（占位主体、临时声；A、C、D 是半分辨率，B 是原画幅）与联系表',
    'routes/a-webgl/a.md': 'beiming film animatic films/my-film   # 半分辨率动态预演',
    'docs/SETUP.md': '没有它时其余三条路线不受影响。',
    'tools/film/a.mjs': '// A、C、D 三条路线能先估算；B 除外的三条路线都支持',
  }), {});
});

test('自己查、另找人看、agent 留的话混着叫一个旧词：报错；识别自评口吻的那句占位话不算', () => {
  const bad = flagged({
    'docs/a.md': '终渲之后做代理审片与闸门记录。',
    'docs/b.md': '复制送审单，按六维自评填分。',
    'skills/x/SKILL.md': '走送审线：每道闸给用户看。',
  });
  assert.deepEqual(Object.keys(bad).sort(), ['docs/a.md', 'docs/b.md', 'skills/x/SKILL.md']);
  for (const m of Object.values(bad)) assert.match(m, /自查.*看片.*备注/);
  assert.deepEqual(flagged({
    'docs/a.md': '自查清单；另找一个没参与制作的 agent 看片；送审页旁边列着毛病。',
    'engine/vocab.js': "const PLACEHOLDER = ['代理审片通过'];",
  }), {});
});
