// One of Bevy's uniform blocks as bytes (docs/playables.feature PA11): its fields written by their names in Bevy's
// shader structs, at the offsets naga laid them out (programs.ts LAYOUT), so the host fills a block as Bevy's render
// world fills its buffer. A path names nested fields with dots; each array on the way takes the next index.
import { LAYOUT } from "./programs";

type Plan = { at: number; strides: number[] };

export class Block {
  readonly size: number;
  bytes: ArrayBuffer;
  f32: Float32Array;
  u32: Uint32Array;
  i32: Int32Array;
  private readonly layout: Record<string, number>;
  private readonly plans = new Map<string, Plan>();

  /** `name` is the binding's name in Bevy's files (view, lights, mesh, material ...); `count` copies of it, each
   * `stride` bytes apart (a buffer of many materials, or of batches of meshes) */
  constructor(readonly name: string, count = 1, readonly stride = 0) {
    const layout = LAYOUT[name];
    if (!layout) throw new Error(`beiming-raea playable: Bevy's programs have no ${name} block`);
    this.layout = layout;
    this.size = layout.$size;
    this.bytes = new ArrayBuffer(0);
    this.f32 = new Float32Array(0);
    this.u32 = new Uint32Array(0);
    this.i32 = new Int32Array(0);
    this.resize(count);
  }

  /** Room for `count` copies, cleared */
  resize(count: number) {
    const bytes = Math.max(1, count) * Math.max(this.stride, this.size);
    if (bytes !== this.bytes.byteLength) {
      this.bytes = new ArrayBuffer(bytes);
      this.f32 = new Float32Array(this.bytes);
      this.u32 = new Uint32Array(this.bytes);
      this.i32 = new Int32Array(this.bytes);
    } else new Uint8Array(this.bytes).fill(0);
  }

  private plan(path: string): Plan {
    let p = this.plans.get(path);
    if (p) return p;
    p = { at: 0, strides: [] };
    const top = this.layout["[]"];
    if (top !== undefined) p.strides.push(top);
    let pre = "";
    for (const seg of path.split(".")) {
      pre = pre ? `${pre}.${seg}` : seg;
      const at = this.layout[pre];
      if (at === undefined) throw new Error(`beiming-raea playable: Bevy's ${this.name} has no ${pre}`);
      p.at += at;
      const s = this.layout[`${pre}[]`];
      if (s !== undefined) p.strides.push(s);
    }
    this.plans.set(path, p);
    return p;
  }

  /** A field's byte offset in copy `copy`, each array on its path at the index given in turn */
  at(path: string, copy = 0, ...index: number[]): number {
    const p = this.plan(path);
    let at = copy * this.stride + p.at;
    for (let k = 0; k < p.strides.length; k++) at += (index[k] ?? 0) * p.strides[k];
    return at;
  }

  f(path: string, v: number | ArrayLike<number>, copy = 0, ...index: number[]) {
    const at = this.at(path, copy, ...index) >> 2;
    if (typeof v === "number") this.f32[at] = v;
    else this.f32.set(v, at);
  }

  u(path: string, v: number, copy = 0, ...index: number[]) {
    this.u32[this.at(path, copy, ...index) >> 2] = v >>> 0;
  }

  i(path: string, v: number, copy = 0, ...index: number[]) {
    this.i32[this.at(path, copy, ...index) >> 2] = v | 0;
  }
}
