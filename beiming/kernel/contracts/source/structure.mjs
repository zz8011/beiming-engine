// 帧源接口契约的结构校验：照 schema/ 里的 JSON Schema 2020-12 原样判，别处不再抄一份必填键和值域。
// validate.mjs 是命令行工具，要把全部契约装齐才判得了；运行时（进程外驱动登记、握手）只要 caps.schema.json 这一份，所以这里单独装。
// 每份结构定义在进程内首次使用时编译。

import { readFileSync } from 'node:fs';
import { SchemaRegistry } from '../../../../core/kernel/schema.mjs';
import { basename } from 'node:path';
import { URL } from 'node:url';

const compiled = new Map(); // 结构定义文件名 → 校验函数

const where = (e) => `能力声明${e.instancePath.replaceAll('/', '.')}`;
const say = (e) => {
  switch (e.keyword) {
    case 'required': return `${where(e)} 缺必填的 ${e.params.missingProperty}`;
    case 'additionalProperties': return `${where(e)} 多了结构定义里没有的字段 ${e.params.additionalProperty}`;
    case 'enum': return `${where(e)} 必须是 ${e.params.allowedValues.join('、')} 之一`;
    case 'const': return `${where(e)} 必须是 ${JSON.stringify(e.params.allowedValue)}`;
    case 'type': return `${where(e)} 必须是 ${e.params.type}`;
    case 'pattern': case 'propertyNames': return `${where(e)} 的写法不合 ${e.params.pattern}`;
    case 'minItems': return `${where(e)} 至少要有 ${e.params.limit} 项`;
    case 'uniqueItems': return `${where(e)} 里有重复项`;
    case 'minimum': case 'exclusiveMinimum': return `${where(e)} 要${e.keyword === 'minimum' ? '不小于' : '大于'} ${e.params.limit}`;
    case 'maximum': case 'exclusiveMaximum': return `${where(e)} 要${e.keyword === 'maximum' ? '不大于' : '小于'} ${e.params.limit}`;
    case 'minLength': return `${where(e)} 不能是空串`;
    default: return `${where(e)}：${e.message}`;
  }
};

const validatorFor = (file) => {
  let validate = compiled.get(file);
  if (validate === undefined) {
    const schema = JSON.parse(readFileSync(new URL(`./schema/${basename(file)}`, import.meta.url), 'utf8'));
    validate = new SchemaRegistry().compile({ ...schema, $id: `https://contracts.invalid/${schema.$id}` });
    compiled.set(file, validate);
  }
  return validate;
};

/** obj 不合本契约 schema/<file> 结构定义的地方（中文消息，按校验顺序），空数组是结构合法。file 只认本目录 schema/ 里的结构定义文件名 */
export function structureProblems(file, obj) {
  const validate = validatorFor(file);
  return validate(obj) ? [] : validate.errors.filter((e) => e.keyword !== 'if').map(say);
}
