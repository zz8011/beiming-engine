// 路线注册表单一真源回归测试：
//   1. 全仓（engine/ + tools/ + routes/）直接读取 routes/routes.json 的生产源码文件计数严格为 1，
//      唯一实现为 engine/production/route-registry.mjs；tools/ 下为 0。
//   2. routes/routes.json 统一区分 defaultRenderer（单数默认）与 renderers（支持列表），
//      tools/lib/routes.mjs、engine/production/routes.js 与 tools/film/lib/spec.mjs 返回完全一致的 renderer 语义。
//   3. 修改临时仓库的 routes/routes.json 时，tools/ 与 engine/production/ 侧看到一致的 defaultRenderer / renderer / renderers，
//      不再出现 engine/production/routes.js 静默丢弃 routes.json 渲染器并覆写回内置值的问题。
//   4. engine/production/project.js、film.js、tools/film/lib/spec.mjs 与 tools/repo-check/rules/core/_shared.mjs 全部与唯一注册表一致。
//   node --test tests/routes/route-registry-single-source.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRegistry, readRegistry, validateRegistry } from '../../tools/lib/routes.mjs';
import { loadRouteRegistry, resolveRoute } from '../../engine/production/routes.js';
import { BACKENDS, DEFAULT_BACKEND, LEGACY_ROUTES, ROUTES } from '../../engine/production/project.js';
import { loadRouteRegistry as filmLoadRouteRegistry } from '../../engine/production/film.js';
import { ROUTE_INFO, normalizeRoute } from '../../tools/film/lib/spec.mjs';
import { createContext } from '../../tools/repo-check/core/context.mjs';
import { routeTokens } from '../../tools/repo-check/rules/core/_shared.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', '__pycache__', '.venv', '.cache', '_site', '_previews']);

function walkSourceFiles(relDir) {
  const out = [];
  const start = path.join(ROOT, relDir);
  if (!fs.existsSync(start)) return out;
  const go = (absDir, rel) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const childAbs = path.join(absDir, ent.name);
      const childRel = `${rel}/${ent.name}`;
      if (ent.isDirectory()) go(childAbs, childRel);
      else if (ent.isFile() && SOURCE_EXT.has(path.extname(ent.name)) && !/\.test\.[cm]?js$/.test(ent.name)) out.push(childRel);
    }
  };
  go(start, relDir);
  return out.sort();
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function readsRoutesJsonDirectly(relPath) {
  const code = stripComments(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
  const hasRoutesJsonPath = /['"]routes\/routes\.json['"]/.test(code)
    || /join\([^)]*['"]routes['"]\s*,\s*['"]routes\.json['"]/.test(code);
  const hasFileRead = /\b(readFileSync|readFile|readJsonFile)\s*\(/.test(code);
  return hasRoutesJsonPath && hasFileRead;
}

function makeTempRepoWithRegistry(mutator) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-routes-single-'));
  made.push(dir);
  const { raw, error } = readRegistry(ROOT);
  assert.equal(error, null);
  const nextRaw = structuredClone(raw);
  mutator(nextRaw);
  const write = (rel, text) => {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write('routes/routes.json', `${JSON.stringify(nextRaw, null, 2)}\n`);
  for (const r of Object.values(nextRaw.renderers ?? {})) {
    if (typeof r?.entry !== 'string') continue;
    if (/\.(mjs|js)$/.test(r.entry)) write(r.entry, 'export {};\n');
    else write(`${r.entry}/page.mjs`, 'export {};\n');
  }
  for (const r of nextRaw.routes ?? []) {
    if (typeof r?.manual === 'string') write(r.manual, `# ${r.label ?? r.id}\n`);
    if (typeof r?.template === 'string') write(`${r.template}/film.json`, `${JSON.stringify({ schemaVersion: 2, route: r.id })}\n`);
  }
  return dir;
}

test('源码读取点审计：全仓（engine/ + tools/ + routes/）直接读取 routes/routes.json 计数严格为 1（唯一 engine/production/route-registry.mjs）', () => {
  const toolsReaders = walkSourceFiles('tools').filter(readsRoutesJsonDirectly);
  assert.deepEqual(toolsReaders, [], `tools/ 不应直接读取 routes/routes.json，实际发现：${toolsReaders.join(', ')}`);

  const allReaders = [
    ...walkSourceFiles('engine'),
    ...walkSourceFiles('tools'),
    ...walkSourceFiles('routes'),
  ].filter(readsRoutesJsonDirectly);
  assert.deepEqual(allReaders, ['engine/production/route-registry.mjs'], `全仓直接读取 routes/routes.json 的源码文件必须严格唯一，实际：${allReaders.join(', ')}`);
});

test('语义统一：tools/lib/routes.mjs 与 engine/production/routes.js 暴露完全一致的 defaultRenderer / renderer / renderers', () => {
  const toolsReg = loadRegistry(ROOT);
  const prodReg = loadRouteRegistry(ROOT);
  const filmReg = filmLoadRouteRegistry(ROOT);

  assert.deepEqual(prodReg.routes.map(r => r.id), toolsReg.ids);
  assert.deepEqual(filmReg.routes.map(r => r.id), toolsReg.ids);

  for (const toolsRoute of toolsReg.routes) {
    const prodRoute = prodReg.routes.find(r => r.id === toolsRoute.id);
    assert.ok(prodRoute, `engine/production 缺少路线 ${toolsRoute.id}`);
    assert.equal(typeof toolsRoute.defaultRenderer, 'string', `${toolsRoute.id}.defaultRenderer 应为非空字符串`);
    assert.ok(Array.isArray(toolsRoute.renderers) && toolsRoute.renderers.length > 0, `${toolsRoute.id}.renderers 应为非空数组`);
    assert.ok(toolsRoute.renderers.includes(toolsRoute.defaultRenderer), `${toolsRoute.id}.defaultRenderer 必须在 renderers 列表内`);
    assert.equal(toolsRoute.renderer, toolsRoute.defaultRenderer, `${toolsRoute.id} 的单数 renderer 应与 defaultRenderer 一致`);
    assert.equal(prodRoute.defaultRenderer, toolsRoute.defaultRenderer, `${toolsRoute.id} 两端 defaultRenderer 应一致`);
    assert.equal(prodRoute.renderer, toolsRoute.renderer, `${toolsRoute.id} 两端 renderer 应一致`);
    assert.deepEqual(prodRoute.renderers, toolsRoute.renderers, `${toolsRoute.id} 两端 renderers 列表应一致`);
  }
});

test('修改 routes.json 时两端同步反映新 renderer 语义，不再被内置表静默覆写', () => {
  const tmpRoot = makeTempRepoWithRegistry(raw => {
    const a = raw.routes.find(r => r.id === 'a');
    a.defaultRenderer = 'offscreen';
    a.renderers = ['offscreen', 'page'];
    const c = raw.routes.find(r => r.id === 'c');
    c.defaultRenderer = 'offscreen';
    c.renderers = ['offscreen'];
  });

  const toolsReg = loadRegistry(tmpRoot);
  const prodReg = loadRouteRegistry(tmpRoot);

  const ta = toolsReg.get('a');
  const pa = resolveRoute('a', prodReg).route;
  assert.equal(ta.defaultRenderer, 'offscreen');
  assert.equal(ta.renderer, 'offscreen');
  assert.deepEqual(ta.renderers, ['offscreen', 'page']);
  assert.equal(pa.defaultRenderer, 'offscreen');
  assert.equal(pa.renderer, 'offscreen');
  assert.deepEqual(pa.renderers, ['offscreen', 'page']);

  const tc = toolsReg.get('c');
  const pc = resolveRoute('c', prodReg).route;
  assert.equal(tc.defaultRenderer, 'offscreen');
  assert.equal(tc.renderer, 'offscreen');
  assert.deepEqual(tc.renderers, ['offscreen']);
  assert.equal(pc.defaultRenderer, 'offscreen');
  assert.equal(pc.renderer, 'offscreen');
  assert.deepEqual(pc.renderers, ['offscreen']);
});

test('向后兼容旧 renderer 数组输入但不静默覆写，同时校验器拦截旧数组与不一致默认渲染器', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-routes-legacy-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'routes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'routes/routes.json'), JSON.stringify({
    routes: [{ id: 'a', renderer: ['offscreen', 'page'] }],
  }, null, 2));

  const prodReg = loadRouteRegistry(dir);
  const pa = prodReg.routes.find(r => r.id === 'a');
  assert.equal(pa.defaultRenderer, 'offscreen');
  assert.equal(pa.renderer, 'offscreen');
  assert.deepEqual(pa.renderers, ['offscreen', 'page']);

  const { raw } = readRegistry(ROOT);
  const bad = structuredClone(raw);
  bad.routes[0].defaultRenderer = 'pathtrace';
  bad.routes[1].renderer = ['native'];
  const msgs = validateRegistry(bad, { root: ROOT }).map(d => `${d.path} ${d.message}`).join('\n');
  assert.match(msgs, /不在 renderers 里/);
  assert.match(msgs, /不再写成数组/);
});

test('project.js 导出常量与 repo-check core/_shared.mjs 全部与唯一路线注册表一致', () => {
  const toolsReg = loadRegistry(ROOT);
  assert.deepEqual(ROUTES, toolsReg.ids);
  assert.deepEqual(
    LEGACY_ROUTES,
    Object.fromEntries(toolsReg.routes.filter(r => r.legacyId).map(r => [r.legacyId, r.id])),
  );
  assert.deepEqual(
    DEFAULT_BACKEND,
    Object.fromEntries(toolsReg.routes.map(r => [r.id, r.backend])),
  );
  for (const b of toolsReg.routes.flatMap(r => r.backends)) {
    assert.ok(BACKENDS.includes(b), `BACKENDS 应包含 ${b}`);
  }

  const ctx = createContext({ root: ROOT });
  const { ids, aliases } = routeTokens(ctx);
  assert.deepEqual([...ids], toolsReg.ids);
  for (const r of toolsReg.routes) {
    for (const a of r.aliases) assert.equal(aliases.get(a), r.id, `repo-check 别名 ${a}`);
    const info = ROUTE_INFO[r.id];
    assert.ok(info, `tools/film/lib/spec.mjs ROUTE_INFO 缺少路线 ${r.id}`);
    assert.equal(info.slug, r.slug);
    assert.equal(info.brand, r.brand);
    assert.equal(info.defaultRenderer, r.defaultRenderer);
    assert.equal(info.renderer, r.renderer);
    assert.deepEqual(info.renderers, r.renderers);
  }
  assert.deepEqual(normalizeRoute('beiming'), { id: 'a', legacy: true });
  assert.deepEqual(normalizeRoute('c-style'), { id: 'c', legacy: false });
});

test('B 路线权利暂停态校验：distributionStatus === suspended-rights-hold、autoInstall === false 且无自动装过误导文案', () => {
  const { raw, error } = readRegistry(ROOT);
  assert.equal(error, null);
  const routeB = raw.routes.find(r => r.id === 'b');
  assert.ok(routeB, 'routes/routes.json 缺少 B 路线');
  assert.equal(routeB.distributionStatus, 'suspended-rights-hold', 'routes[b].distributionStatus 必须为 suspended-rights-hold');
  assert.equal(routeB.autoInstall, false, 'routes[b].autoInstall 必须为 false');

  const raea = routeB.upstream.find(u => u.name === 'RAEA');
  assert.ok(raea, 'routes[b].upstream 缺少 RAEA 条目');
  assert.equal(raea.distributed, false, 'RAEA.distributed 必须保持 false');
  assert.equal(raea.distributionStatus, 'suspended-rights-hold', 'RAEA.distributionStatus 必须为 suspended-rights-hold');
  assert.equal(raea.autoInstall, false, 'RAEA.autoInstall 必须为 false');

  const nativeRuntimeText = String(raw.renderers?.native?.runtime ?? '');
  assert.doesNotMatch(nativeRuntimeText, /装进默认缓存并自动找到|已自动装过/, 'renderers.native.runtime 不得包含自动安装误导文案');
  assert.match(nativeRuntimeText, /暂停/, 'renderers.native.runtime 应明确说明权利暂停状态');

  const bNextText = JSON.stringify(routeB.next ?? []);
  assert.doesNotMatch(bNextText, /自动装过|装进默认缓存并自动找到/, 'routes[b].next 不得包含自动装过误导文案');
  assert.match(bNextText, /暂停/, 'routes[b].next 应明确说明权利暂停状态与已清权 A/C/D 路线');
});
