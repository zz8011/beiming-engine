// Safari's WGSL (WebKit) holds to the spec: a `let` can't hold a texture or a sampler (they aren't constructible
// types), while Chrome's Tint lets it through. Bevy's PBR shaders do it (bevy_pbr pbr_fragment.wesl,
// `let texture = pbr_bindings::base_color_texture;`), in every mesh with UVs, so beiming-raea-web drew nothing in Safari
// ("Fragment module is invalid", 12-02). Each such `let` is inlined here before the module is made: its name is replaced
// by what it held (a global binding, or an index into a binding array) through the rest of its block.

/** the global bindings of handle types (textures, samplers, arrays of either) a shader declares */
function handles(code: string): Set<string> {
  const out = new Set<string>();
  for (const m of code.matchAll(/\bvar\s+(\w+)\s*:\s*(?:texture_|sampler|binding_array\s*<\s*(?:texture_|sampler))/g)) out.add(m[1]);
  return out;
}

/** where the block holding `at` closes (the index of its `}`), or the end */
function blockEnd(code: string, at: number): number {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const c = code[i];
    if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return code.length;
}

/** The shader with every `let` that holds a texture or sampler inlined; the same text when there's none. */
export function inlineHandleLets(code: string): string {
  const globals = handles(code);
  if (!globals.size) return code;
  const decl = /\blet\s+(\w+)\s*(?::\s*[^=]+)?=\s*([^;]+);/g;
  for (let guard = 0; guard < 10_000; guard++) {
    decl.lastIndex = 0;
    let m: RegExpExecArray | null, found: RegExpExecArray | null = null;
    while ((m = decl.exec(code))) {
      const root = /^\s*(?:\w+::)*(\w+)/.exec(m[2])?.[1];
      if (root && globals.has(root)) { found = m; break; }
    }
    if (!found) return code;
    const [whole, name, held] = found;
    const from = found.index + whole.length;
    const end = blockEnd(code, from);
    const value = held.trim().replace(/\s+/g, " ");
    const rest = code.slice(from, end).replace(new RegExp(`\\b${name}\\b`, "g"), () => value);
    code = code.slice(0, found.index) + rest + code.slice(end);
  }
  return code;
}

let patched = false;
/** Makes every WebGPU shader module from its inlined text (once per page; nothing where there's no WebGPU). */
export function patchShaderModules() {
  const G = (globalThis as { GPUDevice?: { prototype: { createShaderModule(d: { code: string }): unknown } } }).GPUDevice;
  if (patched || !G) return;
  patched = true;
  const make = G.prototype.createShaderModule;
  G.prototype.createShaderModule = function (d: { code: string }) {
    return make.call(this, typeof d?.code === "string" ? { ...d, code: inlineHandleLets(d.code) } : d);
  };
}
