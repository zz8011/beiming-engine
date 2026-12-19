// In beiming-r3d's engine (`beiming-r3d blender run SCRIPT.ts`), console.log and its kin print through the run's `print` call, as
// they would under Node or Bun: beiming-r3d's own headless runs print only through `print`, and a Blender script logs.
const show = (x: unknown): string => {
  if (typeof x === "string") return x;
  if (x instanceof Error) return `${x}${(x as { pythonTrace?: string }).pythonTrace ? `\n${(x as { pythonTrace?: string }).pythonTrace}` : ""}`;
  // a Blender proxy (a function) or a mathutils value names itself (toString); a plain object as JSON
  if (typeof x === "function" || (typeof x === "object" && x !== null && x.toString !== Object.prototype.toString)) return String(x);
  try {
    return JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Set ? [...v] : v instanceof Map ? Object.fromEntries(v) : v));
  } catch {
    return String(x);
  }
};

export function routeConsole(): void {
  const g = globalThis as unknown as { __beiming_r3d_call?: (n: string, j: string) => string; process?: { versions?: unknown }; console?: Record<string, unknown>; __beiming_r3d_console?: boolean };
  // beiming-r3d's engine has a process shim with no versions, and a console.log that goes to the engine's log
  if (typeof g.__beiming_r3d_call !== "function" || g.process?.versions || g.__beiming_r3d_console) return;
  g.__beiming_r3d_console = true;
  const call = g.__beiming_r3d_call;
  const print = (...a: unknown[]) => void call("print", JSON.stringify({ text: a.map(show).join(" ") }));
  g.console = { ...(g.console ?? {}), log: print, info: print, debug: print, warn: print, error: print };
}
