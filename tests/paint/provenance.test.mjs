import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseImplicitLabel } from '../../core/foundation/aigc.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import { SOURCE_KEYS } from '../../tools/plates/lib.mjs';
import { openSession, recordView, setPlan, writeOutput } from '../../tools/paint/lib/session.mjs';
import { buildProvenance, checkProvenance, workflowModels } from '../../tools/paint/lib/provenance.mjs';

const workflow = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model-x.safetensors' } },
  '2': { class_type: 'LoraLoader', inputs: { lora_name: 'style.safetensors', ckpt_name: 'model-x.safetensors' } },
};

function fixture(t, backend = 'comfyui', prompt = '青铜器') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-provenance-'));
  let session;
  t.after(() => {
    session?.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const inputs = {
    mesh: 'a'.repeat(64), backend, workflow: backend === 'comfyui' ? 'b'.repeat(64) : null,
    prompt, negative: '', seed: 3, views: 3, viewSize: 8, atlasSize: 8,
  };
  session = openSession(dir, { inputs, mesh: { vertices: 3, triangles: 1 }, createdAt: '2026-12-07T08:00:00.000Z' });
  setPlan(session, {
    views: [0, 1, 2].map(id => ({ id, position: [id, 0, 5], dir: [0, 0, -1], tanHalf: 0.5, aspect: 1, near: 0.05, far: 2000 })),
    waves: [[0], [2, 1]], chain: { parent: [-1, 0, 0] },
  });
  for (const id of [0, 2, 1]) {
    const png = encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(10 + id) });
    recordView(session, id, png, { requestId: 'req-' + id, backend });
  }
  const outputs = [writeOutput(session, 'atlas.png', fs.readFileSync(path.join(dir, 'views', '0.png')))];
  return { session, outputs, workflow, produceId: 'paint@' + session.data.id };
}

test('工作流模型名按节点和输入顺序去重', () => {
  assert.deepEqual(workflowModels(workflow), ['model-x.safetensors', 'style.safetensors']);
  assert.deepEqual(workflowModels(null), []);
  assert.deepEqual(workflowModels({ a: { inputs: {
    vae_name: 'v', unet_name: 'u', clip_name: 'c', other_name: '忽略', ckpt_name: '', lora_name: 1,
  } } }), ['v', 'u', 'c']);
});

test('生成的视角按号登记来源、父图、操作信息与文件摘要', t => {
  const args = fixture(t);
  const doc = buildProvenance(args);
  assert.equal(doc.schema, 'beiming-paint-provenance/v1');
  assert.equal(doc.session, args.session.data.id);
  assert.deepEqual(doc.aigc, { contains: true, note: '贴图由本机出图服务逐视角生成后投射整合（AI 生成）' });
  const label = parseImplicitLabel(doc.implicit);
  assert.equal(label.ok, true);
  assert.equal(label.fields.ContentProducer, '北冥引擎 Beiming Engine');
  assert.equal(label.fields.ProduceID, args.produceId);
  assert.deepEqual(doc.outputs, args.outputs);
  assert.deepEqual(doc.views.map(view => view.id), [0, 1, 2]);
  const view = doc.views[1], source = view.来源;
  assert.deepEqual(Object.keys(source), SOURCE_KEYS);
  assert.equal(source.工具, 'ComfyUI');
  assert.equal(source.模型, 'model-x.safetensors、style.safetensors');
  assert.equal(source.日期, '2026-12-07');
  assert.equal(source.提示词, '青铜器');
  assert.equal(source.参考图, 'views/0.png');
  assert.equal(source.原图sha256, args.session.data.views[1].sha256);
  assert.equal(view.file, 'views/1.png');
  assert.equal(view.sha256, source.原图sha256);
  assert.equal(source.操作, '待补');
  assert.deepEqual(source.人工修改, []);
  assert.equal(doc.views[0].来源.参考图, '无');
  assert.deepEqual(checkProvenance(doc), []);
});

test('同时报告隐式标识和逐视角来源的问题', t => {
  const doc = buildProvenance(fixture(t));
  doc.implicit = 'AIGC{"Label":"1"}';
  delete doc.views[1].来源.日期;
  delete doc.views[2].来源;
  const issues = checkProvenance(doc);
  assert.ok(issues.some(issue => issue.startsWith('隐式标识：')));
  assert.ok(issues.some(issue => issue.startsWith('视角 1：') && issue.includes('日期')));
  assert.ok(issues.some(issue => issue.startsWith('视角 2：') && issue.includes('来源')));
});

test('程序化视角省略来源，隐式标识为空', t => {
  const doc = buildProvenance(fixture(t, 'procedural'));
  assert.deepEqual(doc.aigc, { contains: false, note: '贴图由程序化后端按世界坐标算出（纯代码，不算 AI 生成）' });
  assert.equal(doc.implicit, null);
  assert.ok(doc.views.every(view => !Object.hasOwn(view, '来源')));
  assert.deepEqual(checkProvenance(doc), []);
  doc.views[0].来源 = {};
  assert.match(checkProvenance(doc).join(), /视角 0.*不该写「来源」/);
  doc.implicit = '';
  assert.ok(checkProvenance(doc).some(issue => issue.includes('implicit')));
});

test('格式不匹配只报告一条，匹配后核对布尔标识、产物路径和摘要', () => {
  assert.equal(checkProvenance({ schema: 'other' }).length, 1);
  const issues = checkProvenance({
    schema: 'beiming-paint-provenance/v1', aigc: { contains: 1 }, views: [],
    outputs: [{ path: null, sha256: 'A'.repeat(64) }, { path: 'atlas.png', sha256: 'a'.repeat(63) }],
  });
  assert.equal(issues.length, 4);
  for (const field of ['aigc.contains', 'outputs[0].path', 'outputs[0].sha256', 'outputs[1].sha256']) {
    assert.ok(issues.some(issue => issue.includes(field)));
  }
});

test('缺少模型或提示词登记待补，未记录的父视角不作参考图', t => {
  const args = fixture(t, 'comfyui', '');
  const { session } = args;
  session.release();
  fs.unlinkSync(path.join(session.dir, 'views', '0.png'));
  const resumed = openSession(session.dir, session.data);
  try {
    const doc = buildProvenance({ ...args, session: resumed, workflow: { a: { inputs: { scale: 1 } } } });
    assert.deepEqual(doc.views.map(view => view.id), [1, 2]);
    assert.equal(doc.views[0].来源.提示词, '待补');
    assert.equal(doc.views[0].来源.模型, '待补');
    assert.equal(doc.views[0].来源.参考图, '无');
    assert.deepEqual(checkProvenance(doc), []);
  } finally { resumed.release(); }
});
