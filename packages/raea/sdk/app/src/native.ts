// The engine's native calls (`__beiming_raea_call(name, json) -> json`, beiming-raea-native's registry): present when this code runs
// inside beiming-raea's V8 (beiming-raea render, run or test, the apps, the iPhone); absent under plain bun, where the callers
// fall back or say what's needed. Names, arguments and answers are typed by native-calls.ts, generated from the registry.

// native-calls.ts stays where `beiming-raea types` writes it (sdk/beiming-raea/src) until the generator moves (docs/sdk.feature S1d)
import type { NativeCalls, NativeName } from "beiming-raea/native-calls";
export type { NativeCalls, NativeName } from "beiming-raea/native-calls";

type NativeCall = (name: string, json: string) => string | undefined;

function bridge(): NativeCall | null {
  const g = globalThis as { __beiming_raea_call?: NativeCall };
  return typeof g.__beiming_raea_call === "function" ? g.__beiming_raea_call : null;
}

/** Whether the engine's native calls are here. */
export function hasNative(): boolean {
  return bridge() !== null;
}

/** One native call; its answer parsed. Throws (with the engine's message) when the call fails. */
export function native<K extends NativeName>(name: K, args: NativeCalls[K]["args"]): NativeCalls[K]["answer"] {
  return through(bridge(), name, args);
}

function through<K extends NativeName>(call: NativeCall | null, name: K, args: NativeCalls[K]["args"]): NativeCalls[K]["answer"] {
  if (!call) throw new Error(`${name} needs the beiming-raea engine (beiming-raea render or run); it isn't available under plain bun`);
  const out = call(name, JSON.stringify(args));
  return (out === undefined || out === "" ? undefined : JSON.parse(out)) as NativeCalls[K]["answer"];
}

/** beiming-raea/ecs's calls: the engine's, else a playable's (Bevy's world as wasm, sdk/playable host/ecs.ts, PA12) */
function ecsBridge(): NativeCall | null {
  return bridge() ?? (globalThis as { __beiming_raeaEcs?: NativeCall }).__beiming_raeaEcs ?? null;
}
/** Whether beiming-raea/ecs's calls are here: in the engine, or in a playable that carries Bevy's world. */
export function hasEcs(): boolean {
  return ecsBridge() !== null;
}
/** One of beiming-raea/ecs's calls (an `ecs.*` name), wherever its world is. */
export function ecsCall<K extends NativeName & `ecs.${string}`>(name: K, args: NativeCalls[K]["args"]): NativeCalls[K]["answer"] {
  return through(ecsBridge(), name, args);
}

/** Print a line from a headless run (beiming-raea run). */
export function print(...parts: unknown[]): void {
  const text = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  if (hasNative()) native("print", { text });
  else console.log(text);
}
