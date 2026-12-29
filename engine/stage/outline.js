// 北冥引擎 · 描边接线：给一棵模型树统一设墨线的透明度，或把几个部件归成一组（组内不出线）。只处理 userData.outline 为真的网格。
// 墨线跟着卡通材质的形变走不用调它，engine/look/ids.js 自动跟。
//
//   wireOutlines(root, { alpha, group })
//     alpha   这棵树的墨线不透明度（远景可以压淡）
//     group   { [outlineId]: 组名 }：按网格的 userData.outlineId（卡通材质的物体号）归组，同组部件相接处不出线；null = 不归组
//   写入网格的 userData：outlineWidth（取 outlineWeight，缺省 1）、outlineAlpha、outlineGroup
export function wireOutlines(root, { alpha = 1, group = null } = {}) {
  root.traverse(o => {
    if (!o.isMesh || !o.userData.outline) return;
    o.userData.outlineWidth = o.userData.outlineWeight ?? 1;
    o.userData.outlineAlpha = alpha;
    if (group && o.userData.outlineId !== undefined && group[o.userData.outlineId]) o.userData.outlineGroup = group[o.userData.outlineId];
  });
}
