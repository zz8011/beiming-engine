// 对照试验复评：判分表、汇总口径、与记录不一致的判定、记录格式检查、命令行和示例记录文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ablationVerdict, checkTrials, gradeTurn, regrade } from '../../tools/eval/ablation.mjs';

const ENTRY = fileURLToPath(new URL('../../tools/eval/ablation.mjs', import.meta.url));
const SAMPLE_FILE = fileURLToPath(new URL('../../evals/ablation/trials.json', import.meta.url));

const STOOL = { id: 'stool', targetHeight: 0.5, maxTris: 2000, requireUv: true, minUvArea: 0.14, hulls: { min: 1, max: 4, maxConcavity: 0.2 } };
const ROCK = { id: 'rock', targetHeight: 1, maxTris: null, requireUv: false, minUvArea: 0, hulls: null };
const hull = (o = {}) => ({ verts: 20, watertight: true, convex: true, volume: 1, ...o });
const metrics = (task, o = {}) => ({ watertight: true, components: 1, height: task.targetHeight, minY: 0, tris: 1000, uvInUnit: 1, uvArea: 0.3, meshVolume: 0.9, hulls: [hull()], ...o });
const turn = (n, task, o = {}, extra = {}) => ({ turn: n, tokens: 1000 * n, engineMs: 10 * n, error: null, passed: true, metrics: metrics(task, o), ...extra });
const sample = () => structuredClone({
  schema: 'beiming.ablation-trials/1', example: true, arms: ['plain', 'guided'], tasks: [STOOL, ROCK],
  trials: [
    { model: 'm1', task: 'stool', arm: 'plain', turns: [turn(1, STOOL)] },
    { model: 'm1', task: 'stool', arm: 'plain', turns: [{ turn: 1, tokens: 800, engineMs: 3, error: 'boom', passed: false }, turn(2, STOOL)] },
    { model: 'm1', task: 'rock', arm: 'plain', turns: [turn(1, ROCK, { height: 1.2 }, { passed: false }), turn(2, ROCK, { minY: 0.1 }, { passed: false }), turn(3, ROCK)] },
    { model: 'm1', task: 'rock', arm: 'plain', turns: [turn(1, ROCK, { watertight: false }, { passed: false })] },
    { model: 'm1', task: 'stool', arm: 'guided', turns: [turn(1, STOOL, {}, { tokens: 500 })] },
    { model: 'm1', task: 'stool', arm: 'guided', turns: [turn(1, STOOL, {}, { tokens: 700 })] },
    { model: 'm1', task: 'rock', arm: 'guided', turns: [turn(1, ROCK, { tris: 5 }, { tokens: 600 })] },
    { model: 'm1', task: 'rock', arm: 'guided', turns: [turn(1, ROCK, { components: 3 }, { tokens: 900, passed: false }), turn(2, ROCK, {}, { tokens: 400 })] },
  ],
});

const cli = args => spawnSync(process.execPath, [ENTRY, ...args], { encoding: 'utf8', timeout: 60000 });
function recordFile(t, doc) {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-ablation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'trials.json');
  writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return file;
}

test('判分表：每条门槛的边界，所有原因一起列出', () => {
  const table = [
    [{}, []], [{ height: 0.58 }, []], [{ height: 0.59 }, ['高度不对']], [{ minY: -0.04 }, []], [{ minY: -0.05 }, ['没有落地']],
    [{ watertight: false }, ['不封闭']], [{ components: 2 }, ['不止一个连通块']], [{ tris: 2000 }, []], [{ tris: 2001 }, ['面数超了']],
    [{ uvInUnit: 0.95 }, []], [{ uvInUnit: 0.94 }, ['贴图出界']], [{ uvInUnit: null, uvArea: null }, ['贴图出界', '贴图面积不够']],
    [{ uvArea: 0.14 }, []], [{ uvArea: 0.13 }, ['贴图面积不够']], [{ hulls: [] }, ['凸包个数不对']],
    [{ hulls: [hull(), hull(), hull(), hull(), hull()] }, ['凸包个数不对', '凹度超了']],
    [{ hulls: [hull({ verts: 34 })] }, []], [{ hulls: [hull({ verts: 35 })] }, ['凸包不合格']], [{ hulls: [hull({ convex: false })] }, ['凸包不合格']],
    [{ meshVolume: 0.79 }, []], [{ meshVolume: 0.7 }, ['凹度超了']], [{ meshVolume: 2 }, []],
    [{ watertight: false, tris: 3000 }, ['不封闭', '面数超了']],
  ];
  for (const [o, want] of table) assert.deepEqual(gradeTurn(STOOL, turn(1, STOOL, o)), want, JSON.stringify(o));
  assert.deepEqual(gradeTurn(ROCK, turn(1, ROCK, { uvInUnit: null, uvArea: null, hulls: [], tris: 99999 })), []);
  assert.deepEqual(gradeTurn(STOOL, { turn: 1, tokens: 5, engineMs: 1, error: 'boom', passed: false }), ['运行报错']);
});

test('汇总：通过率、用量、整备耗时按分组、按模型、按任务', () => {
  const r = regrade(checkTrials(sample()));
  assert.equal(r.schema, 'beiming.eval-ablation/1');
  assert.equal(r.example, true);
  assert.equal(r.trials, 8);
  assert.equal(r.turns, 12);
  assert.deepEqual(r.changed, []);
  assert.deepEqual(r.verdicts.map(v => v.passedAt), [1, 2, 3, null, 1, 1, 1, 2]);
  const plain = { arm: 'plain', trials: 4, pass1: 1, pass2: 2, pass3: 3, pass1Rate: 0.25, pass2Rate: 0.5, pass3Rate: 0.75,
    firstTurnTokensMean: 950, firstTurnTokensMedian: 1000, totalTokensMean: 2700, firstPassEngineMsMean: 20, firstPassEngineMsMedian: 20 };
  const guided = { arm: 'guided', trials: 4, pass1: 3, pass2: 4, pass3: 4, pass1Rate: 0.75, pass2Rate: 1, pass3Rate: 1,
    firstTurnTokensMean: 675, firstTurnTokensMedian: 650, totalTokensMean: 775, firstPassEngineMsMean: 12.5, firstPassEngineMsMedian: 10 };
  assert.deepEqual(r.arms, [
    { ...plain, vsFirst: { pass1RateDelta: 0, pass3RateDelta: 0, firstTurnTokensRatio: 1 } },
    { ...guided, vsFirst: { pass1RateDelta: 0.5, pass3RateDelta: 0.25, firstTurnTokensRatio: 0.7105 } },
  ]);
  assert.deepEqual(r.byModel, [{ model: 'm1', arms: [plain, guided] }]);
  const pick = (task, arm) => {
    const a = r.byTask.find(x => x.task === task).arms.find(x => x.arm === arm);
    return { trials: a.trials, pass1: a.pass1, pass2: a.pass2, pass3: a.pass3, firstTurnTokensMean: a.firstTurnTokensMean, firstPassEngineMsMedian: a.firstPassEngineMsMedian };
  };
  assert.deepEqual(r.byTask.map(x => x.task), ['stool', 'rock']);
  assert.deepEqual(pick('stool', 'plain'), { trials: 2, pass1: 1, pass2: 2, pass3: 2, firstTurnTokensMean: 900, firstPassEngineMsMedian: 15 });
  assert.deepEqual(pick('stool', 'guided'), { trials: 2, pass1: 2, pass2: 2, pass3: 2, firstTurnTokensMean: 600, firstPassEngineMsMedian: 10 });
  assert.deepEqual(pick('rock', 'plain'), { trials: 2, pass1: 0, pass2: 0, pass3: 1, firstTurnTokensMean: 1000, firstPassEngineMsMedian: 30 });
  assert.deepEqual(pick('rock', 'guided'), { trials: 2, pass1: 1, pass2: 2, pass3: 2, firstTurnTokensMean: 750, firstPassEngineMsMedian: 15 });

  const doc = sample();
  for (const tr of doc.trials) tr.arm = 'plain';
  const empty = regrade(checkTrials(doc)).arms[1];
  assert.equal(empty.trials, 0);
  for (const k of ['pass1Rate', 'pass2Rate', 'pass3Rate', 'firstTurnTokensMean', 'firstTurnTokensMedian', 'totalTokensMean', 'firstPassEngineMsMean', 'firstPassEngineMsMedian']) {
    assert.equal(empty[k], null, k);
  }
  assert.deepEqual(empty.vsFirst, { pass1RateDelta: null, pass3RateDelta: null, firstTurnTokensRatio: null });
});

test('复评与记录不一致时逐轮列出，第一处写进判定', () => {
  assert.equal(ablationVerdict(regrade(checkTrials(sample()))), null);
  const doc = sample();
  doc.trials[3].turns[0].passed = true;
  doc.trials[0].turns[0].passed = false;
  const r = regrade(checkTrials(doc));
  assert.deepEqual(r.changed, [
    { trial: 0, model: 'm1', task: 'stool', arm: 'plain', turn: 1, recorded: false, regraded: true, reasons: [] },
    { trial: 3, model: 'm1', task: 'rock', arm: 'plain', turn: 1, recorded: true, regraded: false, reasons: ['不封闭'] },
  ]);
  const e = ablationVerdict(r);
  assert.equal(e.code, 'contract.ablation-changed');
  assert.equal(e.message, '2 轮的判定与记录不一致，第一处：trials[0]（m1 / stool / plain）第 1 轮，记录 不通过，复评 通过');
});

test('记录格式不对时指出第一处的位置和问题', () => {
  const cases = [
    [d => { d.schema = 'x'; }, 'schema 应为 beiming.ablation-trials/1'],
    [d => { d.arms = []; }, 'arms 要是非空数组'],
    [d => { d.arms = ['a', 'a']; }, 'arms 有重名'],
    [d => { d.tasks[1].id = 'stool'; }, 'tasks[1].id 重名：stool'],
    [d => { d.trials[0].task = 'chair'; }, 'trials[0].task 没有这个任务：chair'],
    [d => { d.trials[0].arm = 'x'; }, 'trials[0].arm 没有这个分组：x'],
    [d => { d.trials[2].turns[1].turn = 3; }, 'trials[2].turns[1].turn 应为 2'],
    [d => { d.trials[0].turns[0].metrics.height = NaN; }, 'trials[0].turns[0].metrics.height 不是有限数'],
    [d => { d.trials[0].turns[0].tokens = 1.5; }, 'trials[0].turns[0].tokens 要是非负整数'],
    [d => { delete d.trials[0].turns[0].metrics; }, 'trials[0].turns[0].metrics 缺少（error 为 null 时必填）'],
    [d => { d.tasks[0].hulls = { min: 3, max: 2, maxConcavity: 0.1 }; }, 'tasks[0].hulls 要是 null 或 {min,max,maxConcavity}，1 ≤ min ≤ max'],
    [d => { d.example = 'yes'; }, 'example 不是布尔值'],
  ];
  for (const [edit, message] of cases) {
    const doc = sample();
    edit(doc);
    assert.throws(() => checkTrials(doc), { code: 'contract.ablation-schema', message });
  }
});

test('命令行：信封、示例警告、路径脱敏、退出码和人读输出', t => {
  const ok = cli(['--regrade', recordFile(t, sample()), '--strict', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  const env = JSON.parse(ok.stdout);
  assert.deepEqual(env.warnings, [{ code: 'ablation.example', message: '这是示例记录，不是真实试验结果', hint: null }]);
  assert.deepEqual(Object.keys(env.data), ['schema', 'example', 'trials', 'turns', 'arms', 'byModel', 'byTask', 'changed', 'verdicts']);

  const doc = sample();
  doc.trials[3].turns[0].passed = true;
  doc.trials[0].model = join(homedir(), 'models', 'm1');
  const file = recordFile(t, doc);
  const loose = cli(['--regrade', file, '--json']);
  assert.equal(loose.status, 0, loose.stderr);
  const data = JSON.parse(loose.stdout).data;
  assert.equal(data.changed.length, 1);
  assert.equal(data.verdicts[0].model, '~/models/m1');
  assert.ok(!loose.stdout.includes(homedir()));
  const strict = cli(['--regrade', file, '--strict', '--json']);
  assert.equal(strict.status, 4, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).error.code, 'contract.ablation-changed');

  const missing = cli(['--json']);
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stdout).error.code, 'usage.missing');
  const absent = cli(['--regrade', join(tmpdir(), 'beiming-ablation-absent', 'none.json'), '--json']);
  assert.equal(absent.status, 2);
  assert.equal(JSON.parse(absent.stdout).error.code, 'usage.no-file');
  const broken = cli(['--regrade', recordFile(t, '{"schema":'), '--json']);
  assert.equal(broken.status, 4);
  assert.equal(JSON.parse(broken.stdout).error.code, 'contract.ablation-schema');

  const human = cli(['--regrade', recordFile(t, sample())]);
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(human.stdout.trimEnd().split('\n'), [
    'plain：4 条，一轮通过 1，三轮内通过 3，首轮用量均值 950',
    'guided：4 条，一轮通过 3，三轮内通过 4，首轮用量均值 675',
    '与记录不一致 0 轮（共 8 条 12 轮）',
  ]);
});

test('示例记录文件就是 sample() 的内容，并标着 example', () => {
  assert.equal(readFileSync(SAMPLE_FILE, 'utf8'), JSON.stringify(sample(), null, 2) + '\n');
  assert.equal(JSON.parse(readFileSync(SAMPLE_FILE, 'utf8')).example, true);
});
