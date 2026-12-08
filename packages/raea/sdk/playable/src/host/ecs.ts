// beiming-raea/ecs's world in a playable (docs/playables.feature PA12): Bevy's own ECS (runtime/ecs, built to ecs.wasm by
// sdk/playable/ecs/build.sh), which the export carries as __beiming_raeaEcsWasm for a game that makes a World. The entry
// imports this before the game, so a World made as the game's module loads is already Bevy's. Calls go through
// __beiming_raeaEcs as beiming-raea's V8 sends them through __beiming_raea_call (sdk/app native.ts ecsCall); a page where the module can't be
// made keeps beiming-raea/ecs's TypeScript tables, which behave the same.

type Exports = {
  memory: WebAssembly.Memory;
  beiming_raea_alloc(len: number): number;
  beiming_raea_free(p: number, len: number): void;
  /** where the answer is: its address in the high 32 bits, its length in the low */
  beiming_raea_call(np: number, nl: number, ap: number, al: number): bigint;
};

/** What ran, for tools/check.ts: the calls the world answered */
export type EcsStats = { calls: number; bytes: number };

const g = globalThis as { __beiming_raeaEcsWasm?: string; __beiming_raeaEcs?: (name: string, json: string) => string; __beiming_raeaEcsStats?: EcsStats; __beiming_raea_call?: unknown };

if (g.__beiming_raeaEcsWasm && typeof g.__beiming_raea_call !== "function") {
  try {
    const s = atob(g.__beiming_raeaEcsWasm);
    const bin = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bin[i] = s.charCodeAt(i);
    // synchronous, as beiming-raea/ecs's calls are: WebKit compiles a module of any size on the page's thread
    const x = new WebAssembly.Instance(new WebAssembly.Module(bin), {}).exports as unknown as Exports;
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const stats: EcsStats = (g.__beiming_raeaEcsStats = { calls: 0, bytes: bin.length });
    const put = (text: string): [number, number] => {
      const b = enc.encode(text);
      const p = x.beiming_raea_alloc(b.length);
      new Uint8Array(x.memory.buffer, p, b.length).set(b);
      return [p, b.length];
    };
    g.__beiming_raeaEcs = (name, json) => {
      const [np, nl] = put(name);
      const [ap, al] = put(json);
      const at = x.beiming_raea_call(np, nl, ap, al);
      x.beiming_raea_free(np, nl);
      x.beiming_raea_free(ap, al);
      const out = dec.decode(new Uint8Array(x.memory.buffer, Number(at >> 32n), Number(at & 0xffffffffn)));
      stats.calls++;
      if (out[0] !== "o") throw new Error(`${name}: ${out.slice(1)}`);
      return out.slice(1);
    };
  } catch (e) {
    console.warn("beiming-raea playable: Bevy's world didn't load, so beiming-raea/ecs keeps its TypeScript tables", e);
  }
}
delete g.__beiming_raeaEcsWasm;
