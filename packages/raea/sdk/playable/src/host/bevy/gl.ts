// WebGL2 plumbing for Bevy's programs in a playable (docs/playables.feature PA11): programs linked with each uniform
// block on its binding's point and each sampler on its unit, by the names Bevy's files give them (programs.ts), and
// the scene's geometry and pictures as GL buffers and textures, kept while the scene holds them.
import * as THREE from "three";
import { BLOCKS, SAMPLERS } from "./programs";

/** Each of Bevy's uniform bindings on its own binding point */
export const POINTS: Record<string, number> = {
  view: 0, lights: 1, cluster_offsets_and_counts: 2, clusterable_object_index_lists: 3, clustered_lights: 4,
  globals: 5, mesh: 6, material: 7, metadata: 8, fog: 9,
};

/** Each of Bevy's textures on its own unit */
export const UNITS: Record<string, number> = {
  base_color_texture: 0, emissive_texture: 1, metallic_roughness_texture: 2, occlusion_texture: 3,
  directional_shadow_textures: 4, point_shadow_textures: 5, beiming_raea_gi: 6,
};

/** A program linking: compiled and linked as soon as it's asked for, its blocks and samplers bound (which waits for
 * the link) only when it's first drawn with, so the driver compiles it while the page's first frame is being built */
export class Program {
  private done = false;
  first: WebGLUniformLocation | null = null;
  constructor(private gl: WebGL2RenderingContext, readonly p: WebGLProgram, private shaders: WebGLShader[]) {}

  /** Linked and bound; throws when it didn't link */
  use() {
    const gl = this.gl;
    gl.useProgram(this.p);
    if (this.done) return;
    this.done = true;
    const p = this.p;
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const why = this.shaders.map((s) => gl.getShaderInfoLog(s)).find(Boolean) || gl.getProgramInfoLog(p);
      throw new Error(`beiming-raea playable: Bevy's programs didn't link: ${why}`);
    }
    for (const s of this.shaders) gl.deleteShader(s);
    const blocks = gl.getProgramParameter(p, gl.ACTIVE_UNIFORM_BLOCKS) as number;
    for (let i = 0; i < blocks; i++) {
      const name = gl.getActiveUniformBlockName(p, i) ?? "";
      const point = POINTS[BLOCKS[name] ?? ""];
      if (point === undefined) throw new Error(`beiming-raea playable: Bevy's uniform block ${name} has no binding`);
      gl.uniformBlockBinding(p, i, point);
    }
    for (const [name, texture] of Object.entries(SAMPLERS)) {
      const at = gl.getUniformLocation(p, name);
      if (at) gl.uniform1i(at, UNITS[texture]);
    }
    this.first = gl.getUniformLocation(p, "naga_vs_first_instance");
  }
}

function shader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  return s;
}

/** Programs compiled and linked, without waiting for either */
export function programs(gl: WebGL2RenderingContext, pairs: [string, string][]): Program[] {
  return pairs.map(([vs, fs]) => {
    const p = gl.createProgram()!;
    const v = shader(gl, gl.VERTEX_SHADER, vs);
    const f = shader(gl, gl.FRAGMENT_SHADER, fs);
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.linkProgram(p);
    return new Program(gl, p, [v, f]);
  });
}

/** One picture's texture, made again when three.js marks it changed */
type Kept = { tex: WebGLTexture; version: number; seen: number };

const WRAP: Record<number, number> = { [THREE.RepeatWrapping]: 0x2901, [THREE.ClampToEdgeWrapping]: 0x812f, [THREE.MirroredRepeatWrapping]: 0x8370 };

/** The scene's pictures as textures: a colour picture in sRGB (sampled as linear, as Bevy's Rgba8UnormSrgb is) */
export class Textures {
  private kept = new Map<THREE.Texture, Kept>();
  private frame = 0;
  /** Bevy's fallback for a texture a material doesn't have: white */
  readonly white: WebGLTexture;
  /** beiming-raea GI's screen with nothing in it: every pixel's light comes from the ambient light, as natively without GI */
  readonly none: WebGLTexture;

  constructor(private gl: WebGL2RenderingContext) {
    this.white = this.pixel([255, 255, 255, 255]);
    this.none = this.pixel([0, 0, 0, 0]);
  }

  private pixel(rgba: number[]): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  }

  /** A three.js texture's GL texture, or undefined until its picture has loaded */
  get(t: THREE.Texture | null | undefined): WebGLTexture | undefined {
    if (!t) return undefined;
    const img = t.image as (TexImageSource & { width?: number; height?: number; complete?: boolean; data?: ArrayBufferView }) | undefined;
    if (!img || img.complete === false || !(img.width ?? 0)) return undefined;
    const gl = this.gl;
    let k = this.kept.get(t);
    if (k && k.version === t.version) {
      k.seen = this.frame;
      return k.tex;
    }
    const tex = k?.tex ?? gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, t.flipY);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, t.premultiplyAlpha);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, t.unpackAlignment);
    const srgb = t.colorSpace === THREE.SRGBColorSpace;
    const internal = srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8;
    if (img.data) gl.texImage2D(gl.TEXTURE_2D, 0, internal, img.width!, img.height!, 0, gl.RGBA, gl.UNSIGNED_BYTE, img.data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, internal, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, WRAP[t.wrapS] ?? gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, WRAP[t.wrapT] ?? gl.CLAMP_TO_EDGE);
    this.kept.set(t, { tex, version: t.version, seen: this.frame });
    return tex;
  }

  /** The end of a frame: a texture the scene no longer draws is let go */
  done() {
    for (const [t, k] of this.kept)
      if (k.seen < this.frame - 1) {
        this.gl.deleteTexture(k.tex);
        this.kept.delete(t);
      }
    this.frame++;
  }
}

/** One geometry's vertex array: positions, normals and UVs at Bevy's locations 0, 1 and 2, and its indices */
export type Mesh = { vao: WebGLVertexArrayObject; count: number; index: number; buffers: WebGLBuffer[]; version: string; seen: number };

export class Meshes {
  private kept = new Map<THREE.BufferGeometry, Mesh>();
  private frame = 0;

  constructor(private gl: WebGL2RenderingContext) {}

  get(g: THREE.BufferGeometry): Mesh | undefined {
    const pos = g.attributes.position as THREE.BufferAttribute | undefined;
    if (!pos) return undefined;
    const nor = g.attributes.normal as THREE.BufferAttribute | undefined;
    const uv = g.attributes.uv as THREE.BufferAttribute | undefined;
    const version = `${pos.version}.${nor?.version ?? -1}.${uv?.version ?? -1}.${g.index?.version ?? -1}`;
    let m = this.kept.get(g);
    if (m && m.version === version) {
      m.seen = this.frame;
      return m;
    }
    const gl = this.gl;
    if (m) this.free(m);
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buffers: WebGLBuffer[] = [];
    const attr = (loc: number, a: THREE.BufferAttribute | undefined, size: number) => {
      if (!a) {
        gl.disableVertexAttribArray(loc);
        gl.vertexAttrib4f(loc, 0, 0, 0, 0);
        return;
      }
      const b = gl.createBuffer()!;
      buffers.push(b);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, a.array as Float32Array, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    };
    attr(0, pos, 3);
    attr(1, nor, 3);
    attr(2, uv, 2);
    let index = 0;
    if (g.index) {
      const b = gl.createBuffer()!;
      buffers.push(b);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b);
      const arr = g.index.array;
      const wide = arr instanceof Uint32Array || (!(arr instanceof Uint16Array) && pos.count > 65535);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, wide ? Uint32Array.from(arr) : Uint16Array.from(arr), gl.STATIC_DRAW);
      index = wide ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    }
    gl.bindVertexArray(null);
    m = { vao, count: g.index ? g.index.count : pos.count, index, buffers, version, seen: this.frame };
    this.kept.set(g, m);
    return m;
  }

  private free(m: Mesh) {
    this.gl.deleteVertexArray(m.vao);
    for (const b of m.buffers) this.gl.deleteBuffer(b);
  }

  done() {
    for (const [g, m] of this.kept)
      if (m.seen < this.frame - 1) {
        this.free(m);
        this.kept.delete(g);
      }
    this.frame++;
  }
}
