// beiming-r3d/ecs's world in a playable (docs/playables.feature PA12): Bevy's own ECS (runtime/ecs, built to ecs.wasm by
// sdk/playable/ecs/build.sh), which the export carries as __beiming_r3dEcsWasm for a game that makes a World. The entry
// imports this before the game, so a World made as the game's module loads is already Bevy's. Calls go through
// __beiming_r3dEcs as beiming-r3d's V8 sends them through __beiming_r3d_call (sdk/app native.ts ecsCall); a page where the module can't be
// made keeps beiming-r3d/ecs's TypeScript tables, which behave the same.

type Exports = {
  memory: WebAssembly.Memory;
  beiming_r3d_alloc(len: number): number;
  beiming_r3d_free(p: number, len: number): void;
  /** where the answer is: its address in the high 32 bits, its length in the low */
  beiming_r3d_call(np: number, nl: number, ap: number, al: number): bigint;
};

/** What ran, for tools/check.ts: the calls the world answered */
export type EcsStats = { calls: number; bytes: number };

const g = globalThis as { __beiming_r3dEcsWasm?: string; __beiming_r3dEcs?: (name: string, json: string) => string; __beiming_r3dEcsStats?: EcsStats; __beiming_r3d_call?: unknown };

if (g.__beiming_r3dEcsWasm && typeof g.__beiming_r3d_call !== "function") {
  try {
    const s = atob(g.__beiming_r3dEcsWasm);
    const bin = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bin[i] = s.charCodeAt(i);
    // synchronous, as beiming-r3d/ecs's calls are: WebKit compiles a module of any size on the page's thread
    const x = new WebAssembly.Instance(new WebAssembly.Module(bin), {}).exports as unknown as Exports;
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const stats: EcsStats = (g.__beiming_r3dEcsStats = { calls: 0, bytes: bin.length });
    const put = (text: string): [number, number] => {
      const b = enc.encode(text);
      const p = x.beiming_r3d_alloc(b.length);
      new Uint8Array(x.memory.buffer, p, b.length).set(b);
      return [p, b.length];
    };
    g.__beiming_r3dEcs = (name, json) => {
      const [np, nl] = put(name);
      const [ap, al] = put(json);
      const at = x.beiming_r3d_call(np, nl, ap, al);
      x.beiming_r3d_free(np, nl);
      x.beiming_r3d_free(ap, al);
      const out = dec.decode(new Uint8Array(x.memory.buffer, Number(at >> 32n), Number(at & 0xffffffffn)));
      stats.calls++;
      if (out[0] !== "o") throw new Error(`${name}: ${out.slice(1)}`);
      return out.slice(1);
    };
  } catch (e) {
    console.warn("beiming-r3d playable: Bevy's world didn't load, so beiming-r3d/ecs keeps its TypeScript tables", e);
  }
}
delete g.__beiming_r3dEcsWasm;
