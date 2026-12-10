// 北冥 v4 架构 ESLint 插件：
// 规则 beiming/no-source-kind-switch：禁止基于底层帧源/卡片类型字符串的分支硬编码
// （source === 'three'|'blender'|'core'|'legacy-page'|'webgpu'|'pathtrace'|'page'、card.kind === ...、livesIn.includes('source:...')）。
// - core/** 零容忍（不传 baselineFile）；
// - 过渡期 beiming/** 绑定冻结基线文件，实行只减不增 ratchet（新增违规或过期基线条目均报错）。
import fs from 'node:fs';
import path from 'node:path';

export const FORBIDDEN_SOURCE_KINDS = Object.freeze(new Set([
  'three',
  'blender',
  'core',
  'legacy-page',
  'webgpu',
  'pathtrace',
  'page',
]));

const SOURCE_IDENT_RE = /^(?:source|sourceKind|sourceType|renderSource)$/;
const EQUALITY_OPS = new Set(['===', '!==', '==', '!=']);

const baselineCache = new Map();

function readBaseline(absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  const key = `${absPath}:${stat.mtimeMs}:${stat.size}`;
  if (baselineCache.has(key)) return baselineCache.get(key);
  const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  const files = parsed?.files && typeof parsed.files === 'object' ? parsed.files : {};
  baselineCache.set(key, files);
  return files;
}

function stringLiteralValue(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function isSourceExpr(node) {
  if (node?.type === 'ChainExpression') return isSourceExpr(node.expression);
  if (!node) return false;
  if (node.type === 'Identifier') return SOURCE_IDENT_RE.test(node.name);
  if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
    return SOURCE_IDENT_RE.test(node.property.name);
  }
  return false;
}

function isCardKindExpr(node) {
  if (node?.type === 'ChainExpression') return isCardKindExpr(node.expression);
  if (!node || node.type !== 'MemberExpression' || node.computed) return false;
  if (node.property?.type !== 'Identifier' || node.property.name !== 'kind') return false;
  const obj = node.object;
  if (obj?.type === 'Identifier' && obj.name === 'card') return true;
  if (obj?.type === 'MemberExpression' && !obj.computed && obj.property?.type === 'Identifier' && obj.property.name === 'card') {
    return true;
  }
  return false;
}

function isLivesInExpr(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return node.name === 'livesIn';
  if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
    return node.property.name === 'livesIn';
  }
  return false;
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

export const noSourceKindSwitchRule = {
  meta: {
    type: 'problem',
    docs: {
      description: '禁止按底层帧源名、card.kind 或 livesIn.includes("source:...") 做硬编码分支分发',
    },
    schema: [
      {
        type: 'object',
        properties: {
          baselineFile: { type: 'string' },
          repoRoot: { type: 'string' },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      sourceCompare: '禁止按帧源类型字符串 "{{kind}}" 做分支判断，请改用 RenderBackendAdapter / caps/1.0 能力声明',
      cardKindCompare: '禁止按 card.kind === "{{kind}}" 做硬编码分支判断，请改用声明式能力/契约分发',
      livesInSource: '禁止用 livesIn.includes("{{value}}") 耦合宿主实现位置，请改用能力声明',
      baselineExceeded: '{{reason}}（冻结基线允许 {{allowed}} 处，当前 {{actual}} 处）',
      staleBaseline: '冻结基线 {{baseline}} 登记 {{file}} 为 {{allowed}} 处，但实际已降至 {{actual}} 处，请同步缩减基线',
    },
  },

  create(context) {
    const opts = context.options?.[0] ?? {};
    const useBaseline = typeof opts.baselineFile === 'string' && opts.baselineFile.length > 0;
    const repoRoot = opts.repoRoot ?? context.cwd ?? process.cwd();
    const hits = [];

    const record = (node, messageId, data) => {
      hits.push({ node, messageId, data });
    };

    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPS.has(node.operator)) return;
        const leftStr = stringLiteralValue(node.left);
        const rightStr = stringLiteralValue(node.right);

        if (rightStr !== null && FORBIDDEN_SOURCE_KINDS.has(rightStr) && isSourceExpr(node.left)) {
          record(node, 'sourceCompare', { kind: rightStr });
          return;
        }
        if (leftStr !== null && FORBIDDEN_SOURCE_KINDS.has(leftStr) && isSourceExpr(node.right)) {
          record(node, 'sourceCompare', { kind: leftStr });
          return;
        }
        if (rightStr !== null && isCardKindExpr(node.left)) {
          record(node, 'cardKindCompare', { kind: rightStr });
          return;
        }
        if (leftStr !== null && isCardKindExpr(node.right)) {
          record(node, 'cardKindCompare', { kind: leftStr });
        }
      },

      SwitchStatement(node) {
        const discSource = isSourceExpr(node.discriminant);
        const discCardKind = isCardKindExpr(node.discriminant);
        if (!discSource && !discCardKind) return;
        for (const c of node.cases) {
          const val = stringLiteralValue(c.test);
          if (val === null) continue;
          if (discSource && FORBIDDEN_SOURCE_KINDS.has(val)) {
            record(c, 'sourceCompare', { kind: val });
          } else if (discCardKind) {
            record(c, 'cardKindCompare', { kind: val });
          }
        }
      },

      CallExpression(node) {
        if (node.callee?.type !== 'MemberExpression' || node.callee.computed) return;
        const method = node.callee.property?.type === 'Identifier' ? node.callee.property.name : null;
        if (method !== 'includes' && method !== 'startsWith') return;
        if (method === 'includes' && node.callee.object.type === 'ArrayExpression' && isSourceExpr(node.arguments[0])) {
          const kind = node.callee.object.elements.map(stringLiteralValue).find(value => FORBIDDEN_SOURCE_KINDS.has(value));
          if (kind) record(node, 'sourceCompare', { kind });
        }
        if (!isLivesInExpr(node.callee.object)) return;
        const argVal = stringLiteralValue(node.arguments?.[0]);
        if (argVal !== null && argVal.startsWith('source:')) {
          record(node, 'livesInSource', { value: argVal });
        }
      },

      'Program:exit'(programNode) {
        if (!useBaseline) {
          for (const hit of hits) {
            context.report({ node: hit.node, messageId: hit.messageId, data: hit.data });
          }
          return;
        }

        const absBaseline = path.resolve(repoRoot, opts.baselineFile);
        const files = readBaseline(absBaseline) ?? {};
        const filename = context.filename ?? context.getFilename?.() ?? '';
        let rel = filename && filename !== '<input>' ? toPosix(path.relative(repoRoot, filename)) : filename;
        if (filename && filename !== '<input>' && (rel.startsWith('..') || path.isAbsolute(rel)) && context.cwd) {
          rel = toPosix(path.relative(context.cwd, filename));
        }
        const allowed = Object.hasOwn(files, rel) ? Number(files[rel]) : 0;

        if (hits.length > allowed) {
          if (allowed > 0) {
            context.report({ node: programNode, messageId: 'baselineExceeded', data: { reason: rel, allowed, actual: hits.length } });
            return;
          }
          for (const hit of hits) {
            context.report({
              node: hit.node,
              messageId: hit.messageId,
              data: hit.data,
            });
          }
        } else if (hits.length < allowed) {
          context.report({
            node: programNode,
            messageId: 'staleBaseline',
            data: {
              baseline: toPosix(opts.baselineFile),
              file: rel,
              allowed: String(allowed),
              actual: String(hits.length),
            },
          });
        }
      },
    };
  },
};

export const beimingV4ArchPlugin = {
  meta: {
    name: 'beiming-v4-arch',
    version: '1.0.0',
  },
  rules: {
    'no-source-kind-switch': noSourceKindSwitchRule,
  },
};

export default beimingV4ArchPlugin;
