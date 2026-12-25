// 北冥引擎 · Angelo 资产交接对象：把核对过的 .glb 封成 Blender 帧源与 beiming-page 镜头输入共用的资产引用。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError } from '../../kernel/errors.mjs';
import { ANGELO_BACKEND_ID, ANGELO_HANDOFF_FORMAT, ANGELO_ISOLATION, ASSET_REF } from './contract.mjs';

/** 资产引用里的反斜杠会让 Windows 路径解析分叉，名字里一并拒掉。 */
const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const angeloAssetRef = name => `asset:angelo-${name}@1`;

/**
 * @param run createAngeloAdapter().runJob 的返回值
 * @param alias 镜头里引用这份资产的别名；缺省取请求里的 output.name
 * 交回对象的 assets 映射可直接展开进 startSource({ assets })，scene.input 是镜头条目的 assets 字段。
 */
export function createAngeloHandoff(run, { alias } = {}) {
  const name = alias ?? run.request?.output?.name;
  if (typeof name !== 'string' || !SAFE_SEGMENT.test(name)) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/handoff/alias', received: name, expected: '小写字母、数字、连字符，1 到 64 字符' });
  }
  const { response, asset } = run;
  const assetRef = angeloAssetRef(name);
  if (!ASSET_REF.test(assetRef)) throw new CoreError({ code: 'INVALID_VALUE', path: '/handoff/assetRef', received: assetRef });
  return Object.freeze({
    format: ANGELO_HANDOFF_FORMAT,
    source: ANGELO_BACKEND_ID,
    isolation: ANGELO_ISOLATION.isolation,
    assetRef,
    alias: name,
    file: asset.file,
    sha256: `sha256:${asset.sha256}`,
    bytes: asset.bytes,
    checks: Object.freeze({
      skeleton: Object.freeze(response.result.meta.skeleton),
      materials: response.result.meta.materials,
      bbox: Object.freeze(response.result.meta.bbox),
      glb: Object.freeze(asset.glb),
    }),
    meta: Object.freeze({ angeloVersion: response.result.meta.angeloVersion, blenderVersion: response.result.meta.blenderVersion, unit: response.result.meta.unit, up: response.result.meta.up }),
    /** 给 beiming/sources/blender 的 startSource：资产引用 → 文件 */
    assets: Object.freeze({ [assetRef]: asset.file }),
    /** 给 beiming-page 镜头输入的 assets 字段：别名 → 资产引用 */
    sceneInput: Object.freeze({ assets: Object.freeze({ [name]: assetRef }) }),
  });
}
