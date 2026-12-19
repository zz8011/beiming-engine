// 公开技能 beiming-film、beiming-model 的结构与触发评测：入口篇幅、frontmatter、不把仓库内部路径当前提、
// evals/*.md 与 trigger-evals.json 一一对应、正例 covers 合起来覆盖 references/ 全部文件、在 skills/trigger-evals.json 登记。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SKILLS = ['beiming-film', 'beiming-model'];
const MAX_ENTRY_LINES = 60;   // 一屏半
// 技能里不许出现仓库内部目录的路径（写在命令里、链接里的也算）。放行的只有三样，各有原因：
const INTERNAL_PATH = /(?<![\w.-])(?:engine|tools|routes|beiming|core|docs|\.claude|tests|examples|cases|packages|src)\/[^\s`)"']+/g;
const ALLOWED_PATHS = [
  /^packages\/for3d\/bin\/beiming-for3d(?:-mcp)?\.mjs$/,   // 建模包还没发到 npm，它的两个入口只能按仓库里的位置写
  /^routes\/README\.md$/,       // 选路线的判据只许维护这一份（仓库检查 core.terms），技能只链过去
  /^tools\/(?:list|call)$/,      // MCP 协议的方法名，不是路径
];
const internalPaths = (text) => (text.match(INTERNAL_PATH) ?? []).filter((hit) => !ALLOWED_PATHS.some((ok) => ok.test(hit)));

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const frontmatter = (text) => {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, '缺 frontmatter');
  return m[1];
};
const field = (fm, key) => fm.match(new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm'))?.[1]?.trim();
const list = (v) => (v ?? '').replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean);

for (const name of SKILLS) {
  const dir = `skills/${name}`;

  test(`${name}：入口在一屏半以内，frontmatter 完整，不拿仓库内部路径当前提`, () => {
    const text = read(`${dir}/SKILL.md`);
    assert.ok(text.split('\n').length <= MAX_ENTRY_LINES, `${dir}/SKILL.md 超过 ${MAX_ENTRY_LINES} 行：细节挪进 references/`);
    const fm = frontmatter(text);
    assert.equal(field(fm, 'name'), name);
    const desc = field(fm, 'description') ?? '';
    assert.ok(desc.length >= 20 && desc.length <= 1024, `description 长度 ${desc.length} 不在 20–1024`);
    assert.equal(field(fm, 'internal'), 'false');
    const files = ['SKILL.md', ...readdirSync(join(ROOT, dir, 'references')).map((f) => `references/${f}`)];
    for (const f of files) {
      assert.deepEqual(internalPaths(read(`${dir}/${f}`)), [], `${dir}/${f} 写了仓库内部路径：改成 beiming 命令或 MCP 工具`);
    }
  });

  test(`${name}：evals 与 trigger-evals.json 一一对应，正例覆盖全部 references`, () => {
    const doc = JSON.parse(read(`${dir}/trigger-evals.json`));
    assert.equal(doc.skill, name);
    assert.equal(doc.internal, false);
    const prefix = name.replace(/^beiming-/, '') + '-';
    const ids = doc.cases.map((c) => c.id);
    assert.ok(ids.every((id) => id.startsWith(prefix)), `用例 id 要以 ${prefix} 开头`);
    assert.ok(doc.cases.filter((c) => c.shouldTrigger).length >= 3, '正例不足 3 条');
    assert.ok(doc.cases.filter((c) => !c.shouldTrigger).length >= 3, '负例不足 3 条');

    const mdFiles = readdirSync(join(ROOT, dir, 'evals')).filter((f) => /^(pos|neg)-.*\.md$/.test(f));
    assert.deepEqual(mdFiles.map((f) => prefix + f.replace(/\.md$/, '')).sort(), [...ids].sort(), 'evals/*.md 与 trigger-evals.json 的用例不一一对应');

    const refs = readdirSync(join(ROOT, dir, 'references')).map((f) => f.replace(/\.md$/, '')).sort();
    const covered = new Set();
    for (const f of mdFiles) {
      const fm = frontmatter(read(`${dir}/evals/${f}`));
      const tags = list(field(fm, 'tags'));
      const positive = f.startsWith('pos-');
      assert.deepEqual(tags, [positive ? 'positive' : 'negative'], `${f} 的 tags 与文件名不符`);
      assert.ok(field(fm, 'description'), `${f} 缺 description`);
      assert.ok(field(fm, 'expected_outcome'), `${f} 缺 expected_outcome`);
      const caseDoc = doc.cases.find((c) => c.id === prefix + f.replace(/\.md$/, ''));
      assert.equal(caseDoc.shouldTrigger, positive, `${f} 与 trigger-evals.json 的 shouldTrigger 不符`);
      for (const c of list(field(fm, 'covers'))) {
        assert.ok(refs.includes(c), `${f} 的 covers 引用了不存在的 references/${c}.md`);
        covered.add(c);
      }
    }
    assert.deepEqual([...covered].sort(), refs, '正例的 covers 没覆盖全部 references/ 文件');
  });

  test(`${name}：已在 skills/trigger-evals.json 登记为公开技能`, () => {
    const root = JSON.parse(read('skills/trigger-evals.json'));
    const entry = root.skills.find((s) => s.path === `${dir}/SKILL.md`);
    assert.ok(entry, `skills/trigger-evals.json 没登记 ${dir}/SKILL.md`);
    assert.equal(entry.name, name);
    assert.equal(entry.internal, false);
    assert.equal(entry.triggerEvalsPath, `${dir}/trigger-evals.json`);
    assert.ok(existsSync(join(ROOT, entry.triggerEvalsPath)));
  });
}

test('仓库内部路径的判断：命令里、链接里的都认得出，放行的只有名单上的', () => {
  // 路径拆开拼：CI 分流按文件里出现的路径字面量建引用图，整段写出来会被当成这个测试依赖那些文件
  const p = (...parts) => parts.join('/');
  const cli = p('tools', 'cli.mjs'), doc = p('docs', 'CLI.md'), native = p('engine', 'render', 'native.mjs');
  assert.deepEqual(internalPaths(`把 \`beiming\` 换成 \`node ${cli}\``), [cli]);
  assert.deepEqual(internalPaths(`见[说明](../../../${doc})和 ${native}`), [doc, native]);
  const allowed = [`[路线总指引](../../../${p('routes', 'README.md')})`, `\`node /abs/${p('packages', 'for3d', 'bin', 'beiming-for3d-mcp.mjs')}\``, `{"method":"${p('tools', 'list')}"}`, 'films/<名字>/out'];
  assert.deepEqual(internalPaths(allowed.join('；')), []);
});
