export const NO_HIT_DEPTH = 1e10;

// 错误构造器由调用方注入：core/backends 不得反向依赖 beiming/*，宿主传入 SourceError 以保留 instanceof 契约。
class AuxPassError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function createAuxPass(THREE, TSL, loaded, manifest, ErrorClass = AuxPassError) {
  const idOf = new Map();
  for (const e of [...manifest.entities].sort((a, b) => a.name.length - b.name.length)) {
    loaded.entities[e.name].traverse((o) => { if (o.isMesh) idOf.set(o, e.id); });
  }
  const materials = new Map();
  const materialFor = (id, instanced, source, respectVisible) => {
    const visible = respectVisible ? source.visible !== false : true;
    const key = `${id}/${instanced ? 1 : 0}/${source.side}/${visible ? 1 : 0}`;
    if (!materials.has(key)) {
      const idNode = TSL.uniform(id), passNode = TSL.uniform(0);
      const normal = TSL.normalView.normalize().mul(TSL.select(TSL.frontFacing, 1, -1));
      const material = new THREE.NodeMaterial();
      material.colorNode = TSL.select(passNode.lessThan(0.5), TSL.vec4(TSL.positionView.z.negate(), idNode, 0, 1), TSL.vec4(normal, 1));
      material.side = source.side;
      material.visible = visible;
      material.fog = false;
      material.toneMapped = false;
      material.userData.passNode = passNode;
      materials.set(key, material);
    }
    return materials.get(key);
  };
  const strangers = [];
  loaded.scene.traverseVisible((o) => { if (o.isPoints || o.isLine || o.isSprite) strangers.push(o.name || o.type); });
  if (strangers.length) throw new ErrorClass('contract.unsupported-object', `场景里有辅助层画不了的对象（${strangers.join('、')}）`);

  return {
    async draw(renderer, target, size, pass) {
      const swaps = [];
      loaded.scene.traverseVisible((o) => {
        if (!o.isMesh) return;
        const original = o.material;
        const replace = (m) => (m ? materialFor(idOf.get(o) ?? 0, Boolean(o.isInstancedMesh), m, Array.isArray(original)) : m);
        swaps.push([o, original]);
        o.material = Array.isArray(original) ? original.map(replace) : replace(original);
      });
      const clearColor = renderer.getClearColor(new THREE.Color()), clearAlpha = renderer.getClearAlpha();
      const background = loaded.scene.background, fog = loaded.scene.fog;
      for (const material of materials.values()) material.userData.passNode.value = pass;
      renderer.setClearColor(0x000000, 0);
      loaded.scene.background = null;
      loaded.scene.fog = null;
      try {
        target.setSize(size[0], size[1]);
        renderer.setRenderTarget(target);
        renderer.render(loaded.scene, loaded.camera);
        return await renderer.readRenderTargetPixelsAsync(target, 0, 0, size[0], size[1]);
      } finally {
        for (const [o, original] of swaps) o.material = original;
        loaded.scene.background = background;
        loaded.scene.fog = fog;
        renderer.setClearColor(clearColor, clearAlpha);
      }
    },
    dispose() {
      for (const material of materials.values()) material.dispose();
      materials.clear();
    },
  };
}
