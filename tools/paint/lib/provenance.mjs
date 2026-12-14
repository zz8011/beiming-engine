// 按会话中记录的视角生成贴图溯源，并复用底板的逐图来源校验。
import { implicitLabel, parseImplicitLabel } from '../../../core/foundation/aigc.mjs';
import { CliError } from '../../../core/foundation/cli.mjs';
import { SOURCE_KEYS, validateSource } from '../../plates/lib.mjs';

export const PROVENANCE_SCHEMA = 'beiming-paint-provenance/v1';
export const PRODUCER = '北冥引擎 Beiming Engine';

export function workflowModels(workflow) {
  const names = new Set();
  for (const node of Object.values(workflow ?? {})) {
    for (const [key, name] of Object.entries(node?.inputs ?? {})) {
      if (/^(ckpt|unet|lora|vae|clip)_name$/.test(key) && typeof name === 'string' && name.trim()) names.add(name);
    }
  }
  return [...names];
}

export function buildProvenance({ session, outputs, workflow = null, produceId }) {
  const { id, inputs, createdAt, plan, views: recorded } = session.data;
  const contains = inputs.backend === 'comfyui';
  const note = contains ? '贴图由本机出图服务逐视角生成后投射整合（AI 生成）' : '贴图由程序化后端按世界坐标算出（纯代码，不算 AI 生成）';
  let implicit = null;
  if (contains) {
    if (!produceId) throw new CliError('contract.paint-session', '生成隐式标识需要 produceId', { hint: '提供产物标识' });
    implicit = implicitLabel({ producer: PRODUCER, produceId, kinds: ['visual'], tools: ['ComfyUI'] });
  }
  const models = contains ? workflowModels(workflow).join('、') || '待补' : null;
  const views = Object.keys(recorded).map(Number).sort((a, b) => a - b).map(id => {
    const { file, sha256 } = recorded[id];
    const view = { id, file, sha256 };
    if (contains) {
      const parent = plan?.parent[id];
      const reference = parent >= 0 && recorded[parent] ? recorded[parent].file : '无';
      const values = ['ComfyUI', models, createdAt.slice(0, 10), inputs.prompt || '待补', reference, sha256, '待补', []];
      view.来源 = Object.fromEntries(SOURCE_KEYS.map((key, index) => [key, values[index]]));
    }
    return view;
  });
  return { schema: PROVENANCE_SCHEMA, session: id, aigc: { contains, note }, implicit, outputs, views };
}

export function checkProvenance(doc) {
  if (doc?.schema !== PROVENANCE_SCHEMA) return [`溯源记录的 schema 不是 ${PROVENANCE_SCHEMA}`];
  const problems = [];
  const contains = doc.aigc?.contains;
  if (typeof contains !== 'boolean') problems.push('aigc.contains 必须是布尔值');
  if (!Array.isArray(doc.outputs)) problems.push('outputs 必须是数组');
  else {
    for (const [i, output] of doc.outputs.entries()) {
      if (typeof output?.path !== 'string') problems.push(`outputs[${i}].path 必须是字符串`);
      if (typeof output?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(output.sha256)) {
        problems.push(`outputs[${i}].sha256 必须是 64 位小写十六进制`);
      }
    }
  }
  if (contains === true) {
    const label = typeof doc.implicit === 'string' ? doc.implicit : '';
    for (const issue of parseImplicitLabel(label).problems) problems.push('隐式标识：' + issue);
  } else if (contains === false && doc.implicit !== null) {
    problems.push('纯代码贴图的 implicit 必须是 null');
  }
  if (!Array.isArray(doc.views)) problems.push('views 必须是数组');
  else {
    for (const view of doc.views) {
      if (!view || typeof view !== 'object') { problems.push('视角记录必须是对象'); continue; }
      if (contains === true) {
        if (!Object.hasOwn(view, '来源')) problems.push(`视角 ${view.id}：缺少「来源」`);
        else for (const issue of validateSource(view.来源)) problems.push(`视角 ${view.id}：${issue}`);
      } else if (contains === false && Object.hasOwn(view, '来源')) {
        problems.push(`视角 ${view.id}：纯代码贴图不该写「来源」`);
      }
    }
  }
  return problems;
}
