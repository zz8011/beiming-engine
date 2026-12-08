// beiming-raea/ecs on a playable's Bevy world (docs/playables.feature PA12): the world the page carries as wasm (sdk/playable
// host/ecs.ts, runtime/ecs built by sdk/playable/ecs/build.sh) answers a world's life as beiming-raea/ecs's TypeScript tables
// do: spawns, queries, columns, parents, scene(), resources, events, copies stepped on their own and at(frame).
// Each run is its own process, so the page's bridge never reaches another test.
import { expect, test } from "bun:test";
import { join } from "node:path";

const run = (wasm: boolean) => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "ecs-wasm/run.ts")], { env: { ...process.env, WASM: wasm ? "1" : "0" }, stderr: "pipe" });
  expect(r.stderr.toString()).not.toMatch(/didn't load|Error/);
  expect(r.exitCode).toBe(0);
  return JSON.parse(r.stdout.toString()) as Record<string, unknown>;
};

test("a playable's Bevy world (wasm) and beiming-raea/ecs's TypeScript tables live the same life", () => {
  const bevy = run(true);
  const ts = run(false);
  expect(bevy.native).toBe(true);
  expect(ts.native).toBe(false);
  const { native: _a, ...b } = bevy;
  const { native: _b, ...t } = ts;
  expect(b).toEqual(t);
  expect(b.after).toEqual({ score: 12, stars: 0, first: 12, caught: 12, basket: { id: expect.any(Number), kind: "basket", x: 0 } });
});
