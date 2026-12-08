// One world's life, printed as JSON: on a playable's Bevy world (the page's ecs.wasm, loaded as its host loads it)
// when run with WASM=1, else on beiming-raea/ecs's TypeScript tables. ecs-wasm.test.ts runs it both ways and compares.
import { readFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.WASM === "1") {
  (globalThis as { __beiming_raeaEcsWasm?: string }).__beiming_raeaEcsWasm = readFileSync(join(import.meta.dir, "../../../playable/src/host/ecs.wasm")).toString("base64");
  await import("../../../playable/src/host/ecs.ts");
}
const { createWorld } = await import("beiming-raea/ecs");

const w = createWorld();
const out: Record<string, unknown> = { native: w.native };
for (let i = 0; i < 12; i++) w.spawn("star", { x: i - 6, y: 10 + (i % 3), side: i % 2 ? "odd" : "even" });
const basket = w.spawn("basket", { x: 0 });
w.resource("score", 0);
w.system((world, f) => {
  for (const id of world.query("star")) {
    const y = (world.get(id).y as number) - 1;
    if (y < 0) {
      world.despawn(id);
      world.resource("score", (world.resource<number>("score") ?? 0) + 1);
      world.send("caught", { id, f });
    } else world.set(id, { y });
  }
});
out.query = w.query("star", [["side", "==", "odd"], ["x", ">", -3]]);
out.column = w.column("star", "y");
const parent = w.add({ Transform: { x: 1, y: 0, z: 0 }, Mesh: { shape: "box" } });
const child = w.add({ Transform: { x: 0, y: 2, z: 0 }, Mesh: { shape: "ball" } }, { parent });
out.children = w.children(parent).length === 1 && w.parent(child) === parent;
out.find = w.find({ with: ["Mesh"], where: [["Transform.y", ">", 1]] }).length;
out.scene = w.scene();
// a game's next state: copied, stepped on its own, the first left as it was
let s = w;
const caught: unknown[] = [];
for (let f = 0; f < 14; f++) {
  s = s.copy();
  s.step(f);
  caught.push(...s.events("caught"));
}
out.after = { score: s.resource("score"), stars: s.count("star"), first: w.count("star"), caught: caught.length, basket: s.get(basket) };
out.at = w.at(11).resource("score");
console.log(JSON.stringify(out));
