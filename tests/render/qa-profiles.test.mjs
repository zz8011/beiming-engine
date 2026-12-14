// 北冥 QA 交付档位安全区合并回归测试：覆盖 qa.safeArea 的局部边覆盖、全量替换、单数字与轴向简写、显式 0，以及跨入口文字安全区判定。
// 无导出接口，直接运行：node --test tests/render/qa-profiles.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, loadProfiles, resolveProfile } from '../../engine/render/lib/qa-profiles.mjs';
import { runTextsFromJson } from '../../tools/qa/checks/texts.mjs';

const EPS = 1e-12;
function assertSidesClose(actual, expected) {
  for (const side of ['top', 'right', 'bottom', 'left']) {
    assert.ok(Math.abs(actual[side] - expected[side]) < EPS, `${side}: 期望 ${expected[side]}，实际 ${actual[side]}`);
  }
}

test('局部覆盖只改写出的边，其余三边保留档位原值', () => {
  const store = loadProfiles();

  const web = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: { bottom: 0.18 } } },
  });
  assertSidesClose(web.safeArea.title, { top: 0.05, right: 0.05, bottom: 0.18, left: 0.05 });
  assertSidesClose(web.safeArea.action, { top: 0.035, right: 0.035, bottom: 0.035, left: 0.035 });

  const vert = resolveProfile(store, 'vertical-1080x1920-30', {
    profile: 'vertical-1080x1920-30',
    qa: { safeArea: { title: { bottom: 0.25 } } },
  });
  assertSidesClose(vert.safeArea.title, { top: 0.08, right: 0.12, bottom: 0.25, left: 0.06 });
  assertSidesClose(vert.safeArea.action, { top: 0.05, right: 0.05, bottom: 0.1, left: 0.05 });

  const pctPartial = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: { bottom: 18 } } },
  });
  assertSidesClose(pctPartial.safeArea.title, { top: 0.05, right: 0.05, bottom: 0.18, left: 0.05 });

  const actionPartial = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { action: { top: 0.06 } } },
  });
  assertSidesClose(actionPartial.safeArea.action, { top: 0.06, right: 0.035, bottom: 0.035, left: 0.035 });
  assertSidesClose(actionPartial.safeArea.title, { top: 0.05, right: 0.05, bottom: 0.05, left: 0.05 });
});

test('四边全写时全部替换', () => {
  const store = loadProfiles();
  const p = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: { top: 0.1, right: 0.12, bottom: 0.2, left: 0.08 } } },
  });
  assertSidesClose(p.safeArea.title, { top: 0.1, right: 0.12, bottom: 0.2, left: 0.08 });
});

test('支持数字写法、轴向简写与显式写 0', () => {
  const store = loadProfiles();

  const num = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: 0.08 } },
  });
  assertSidesClose(num.safeArea.title, { top: 0.08, right: 0.08, bottom: 0.08, left: 0.08 });

  const numPct = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: 8 } },
  });
  assertSidesClose(numPct.safeArea.title, { top: 0.08, right: 0.08, bottom: 0.08, left: 0.08 });

  const numZero = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: 0 } },
  });
  assertSidesClose(numZero.safeArea.title, { top: 0, right: 0, bottom: 0, left: 0 });

  const xy = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: { x: 0.1, y: 0.08 } } },
  });
  assertSidesClose(xy.safeArea.title, { top: 0.08, right: 0.1, bottom: 0.08, left: 0.1 });

  const xOnly = resolveProfile(store, 'vertical-1080x1920-30', {
    profile: 'vertical-1080x1920-30',
    qa: { safeArea: { title: { x: 0.1 } } },
  });
  assertSidesClose(xOnly.safeArea.title, { top: 0.08, right: 0.1, bottom: 0.18, left: 0.1 });

  const yOnlyPct = resolveProfile(store, 'vertical-1080x1920-30', {
    profile: 'vertical-1080x1920-30',
    qa: { safeArea: { title: { y: 10 } } },
  });
  assertSidesClose(yOnlyPct.safeArea.title, { top: 0.1, right: 0.12, bottom: 0.1, left: 0.06 });

  const explicitZero = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: { bottom: 0 } } },
  });
  assertSidesClose(explicitZero.safeArea.title, { top: 0.05, right: 0.05, bottom: 0, left: 0.05 });

  const xWithZero = resolveProfile(store, 'web-1080p24', {
    profile: 'web-1080p24',
    qa: { safeArea: { title: { x: 0.1, left: 0 } } },
  });
  assertSidesClose(xWithZero.safeArea.title, { top: 0.05, right: 0.1, bottom: 0.05, left: 0 });
});

test('跨入口：与制作端档位承诺一致，且 1920x1080 下起点 y=20 文字框在只改底边时被判不过', async () => {
  const prod = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'engine/production/profiles.json'), 'utf8'));
  const store = loadProfiles();

  for (const [id, spec] of Object.entries(prod.profiles)) {
    const resolved = resolveProfile(store, id, null);
    for (const kind of ['title', 'action']) {
      assertSidesClose(resolved.safeArea[kind], spec.safeArea[kind]);
    }
  }

  const film = {
    profile: 'web-1080p24',
    width: 1920,
    height: 1080,
    fps: { num: 24, den: 1, value: 24 },
    frameCount: 24,
    qa: { safeArea: { title: { bottom: 0.18 } } },
  };
  const merged = resolveProfile(store, 'web-1080p24', film);
  assertSidesClose(merged.safeArea.title, {
    ...prod.profiles['web-1080p24'].safeArea.title,
    bottom: 0.18,
  });

  const makeDoc = box => ({
    schemaVersion: 1,
    width: 1920,
    height: 1080,
    frameCount: 24,
    frames: Array.from({ length: 24 }, (_, frame) => ({
      frame,
      items: [{ id: 'caption_top', text: '安全区测试文字', box, alpha: 1 }],
    })),
  });

  const topViolation = await runTextsFromJson({
    doc: makeDoc([200, 20, 400, 60]),
    profile: merged,
    film,
    contrast: false,
  });
  const topSafeCheck = topViolation.checks.find(c => c.id === 'texts.safe-area');
  assert.equal(topSafeCheck.status, 'fail', '上边界保持 5%（y=54），y=20 的文字框必须判不过');
  assert.match(topSafeCheck.findings[0].message, /越出图文安全区 34 px/);

  const bottomViolation = await runTextsFromJson({
    doc: makeDoc([200, 850, 400, 60]),
    profile: merged,
    film,
    contrast: false,
  });
  const bottomSafeCheck = bottomViolation.checks.find(c => c.id === 'texts.safe-area');
  assert.equal(bottomSafeCheck.status, 'fail', '底边已收紧为 18%（y=885.6），落到 y=910 的文字框必须判不过');

  const safePass = await runTextsFromJson({
    doc: makeDoc([200, 120, 400, 60]),
    profile: merged,
    film,
    contrast: false,
  });
  assert.equal(safePass.checks.find(c => c.id === 'texts.safe-area').status, 'pass');
});
