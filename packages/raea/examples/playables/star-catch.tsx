// A playable whose rules are beiming-raea/ecs systems (docs/playables.feature PA12): stars fall, a basket catches them, and
// every rule (where a star starts, how it falls, what the basket catches, the score) runs on a World. Natively the
// World's tables are Bevy's, in beiming-raea's engine; in the playable they're Bevy's too, carried in the page as wasm, so the
// game plays the same in both. Each frame's state is the World copied and stepped once, with where the person points
// written into it as a resource. Rendered with `beiming-raea render`, no one touches it: the basket follows the lowest star.
import { AbsoluteFill, Composition, registerRoot, useCurrentFrame, useGameState, useVideoConfig, type FrameInput } from "beiming-raea";
import { createWorld, type World } from "beiming-raea/ecs";
import { Sphere } from "beiming-raea/3d";
import { LinearRgba, Srgba } from "beiming-raea/color";
import { StandardMaterial } from "beiming-raea/pbr";
import { Cuboid, Mesh3d } from "beiming-raea/mesh";
import { AmbientLight, DirectionalLight } from "beiming-raea/light";
import { Transform } from "beiming-raea/transform";
import { Camera3d } from "beiming-raea/camera";
import { EndCard } from "beiming-raea/playable";

const FPS = 30;
const W = 6, TOP = 8; // field: x in [-W/2, W/2], y from 0 (the basket) to TOP
const FOV = 0.733; // radians, vertical
const GOAL = 10, MISSES = 3;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** The game's rules: a World with a basket, the score and misses as resources, and its systems */
function rules(): World {
  const w = createWorld();
  w.spawn("basket", { x: 0 });
  for (const r of ["score", "missed"]) w.resource(r, 0);
  for (const r of ["caught", "lost"]) w.resource(r, -99);
  // a star every 20 frames, where the frame number puts it
  w.system((world, f) => {
    if (f % 20 === 0) world.spawn("star", { x: (((f * 7919) % 97) / 97 - 0.5) * (W - 1), y: TOP, v: 0.05 + ((f * 31) % 7) * 0.006 });
  });
  // the basket eases toward where the person points, or toward the lowest star before they touch
  w.system((world) => {
    const [b] = world.query("basket");
    const x = world.get(b).x as number;
    let want = world.resource<number>("aim");
    if (typeof want !== "number") {
      const low = world.query("star").map((id) => world.get(id)).sort((a, c) => (a.y as number) - (c.y as number))[0];
      want = low ? (low.x as number) : 0;
    }
    world.set(b, { x: clamp(x + clamp(want - x, -0.3, 0.3), -W / 2 + 0.8, W / 2 - 0.8) });
  });
  // each star falls; the basket catches one at its height, and one past it is missed
  w.system((world, f) => {
    const bx = world.get(world.query("basket")[0]).x as number;
    for (const id of world.query("star")) {
      const s = world.get(id);
      const y = (s.y as number) - (s.v as number);
      if (y < 0.35 && y > -0.15 && Math.abs((s.x as number) - bx) < 0.85) {
        world.despawn(id);
        world.resource("score", (world.resource<number>("score") ?? 0) + 1);
        world.resource("caught", f);
      } else if (y < -1) {
        world.despawn(id);
        world.resource("missed", (world.resource<number>("missed") ?? 0) + 1);
        world.resource("lost", f);
      } else world.set(id, { y });
    }
  });
  return w;
}

interface Game { w: World; touched: boolean; over: "" | "won" | "lost" }

/** The camera's distance that fits the whole field on a screen of this aspect */
const distance = (aspect: number) => Math.max((TOP + 1.5) / 2, (W + 1) / 2 / aspect) / Math.tan(FOV / 2);

/** A pointer's x on screen, in field units at the basket's depth */
function fieldX(input: FrameInput, width: number, height: number): number | undefined {
  const p = input.touches?.[0] ?? input.pointer;
  if (!p) return undefined;
  const halfH = Math.tan(FOV / 2) * distance(width / height);
  return ((p.x / width) * 2 - 1) * halfH * (width / height);
}

const stepFor = (width: number, height: number) => (s: Game, input: FrameInput, frame: number): Game => {
  if (s.over) return s;
  const touched = s.touched || !!input.pointer?.down || !!input.touches?.length;
  const w = s.w.copy();
  const x = touched ? fieldX(input, width, height) : undefined;
  if (x !== undefined) w.resource("aim", x);
  w.step(frame);
  const over = (w.resource<number>("score") ?? 0) >= GOAL ? "won" : (w.resource<number>("missed") ?? 0) >= MISSES ? "lost" : "";
  return { w, touched, over };
};

const steps = new Map<string, ReturnType<typeof stepFor>>();
const stepOf = (w: number, h: number) => steps.get(`${w}x${h}`) ?? steps.set(`${w}x${h}`, stepFor(w, h)).get(`${w}x${h}`)!;
let first: Game | null = null;

function StarCatch() {
  const { width, height } = useVideoConfig();
  first ??= { w: rules(), touched: false, over: "" };
  const g = useGameState(first, stepOf(width, height));
  const now = useCurrentFrame();
  const bx = g.w.get(g.w.query("basket")[0]).x as number;
  const score = g.w.resource<number>("score") ?? 0;
  const missed = g.w.resource<number>("missed") ?? 0;
  const pop = Math.max(0, 1 - (now - (g.w.resource<number>("caught") ?? -99)) / 8);
  const flash = Math.max(0, 1 - (now - (g.w.resource<number>("lost") ?? -99)) / 12);
  const d = distance(width / height);
  const s = width / 1080;
  return (
    <AbsoluteFill style={{ background: `rgb(${12 + 80 * flash}, 16, ${40 + 20 * pop})` }}>
      <Camera3d transform={Transform.fromXyz(0, TOP / 2, d).lookingAt([0, TOP / 2, 0])} projection={{ Perspective: { fov: FOV } }} />
      <AmbientLight brightness={200} />
      <DirectionalLight transform={Transform.fromXyz(2, 10, 6).lookingAt([0, 0, 0])} illuminance={9000} />
      <Mesh3d transform={Transform.fromXyz(bx, 0, 0).withScale([1 + 0.2 * pop, 1 - 0.3 * pop, 1])} name="basket">
        <Cuboid half_size={[0.8, 0.15, 0.3]} />
        <StandardMaterial base_color="#2ec4b6" perceptual_roughness={0.45} />
      </Mesh3d>
      {g.w.query("star").map((id) => {
        const st = g.w.get(id);
        return (
          <Mesh3d key={id} transform={Transform.fromXyz(st.x as number, st.y as number, 0)} name={`star-${id}`}>
            <Sphere radius={0.22} />
            <StandardMaterial base_color="#ffd166" emissive={LinearRgba.from(Srgba.hex("#ffd166")).mul(0.7)} />
          </Mesh3d>
        );
      })}
      <div style={{ position: "absolute", left: 40 * s, top: 36 * s, fontFamily: "Inter, system-ui, sans-serif", fontWeight: 800, fontSize: 56 * s, color: "#f0ebd8" }}>
        {`★ ${score} / ${GOAL}`}
      </div>
      <div style={{ position: "absolute", right: 40 * s, top: 36 * s, fontFamily: "Inter, system-ui, sans-serif", fontWeight: 800, fontSize: 56 * s, color: "#ef476f" }}>
        {"✕".repeat(missed)}
      </div>
      {!g.touched ? (
        <div style={{ position: "absolute", left: 0, right: 0, bottom: height * 0.12, textAlign: "center", fontFamily: "Inter, system-ui, sans-serif", fontWeight: 900, fontSize: 64 * s, color: "#ffffff", opacity: 0.6 + 0.4 * Math.sin(now / 5) ** 2 }}>
          {"👆 Drag to catch"}
        </div>
      ) : null}
      <EndCard show={!!g.over} title={g.over === "won" ? "Ten stars!" : "So close!"} subtitle={g.over === "won" ? "The night sky is waiting" : "Can you catch ten?"} cta={g.over === "won" ? "Keep playing" : "Try again"} />
    </AbsoluteFill>
  );
}

registerRoot(() => (
  <>
    <Composition id="star-catch-portrait" component={StarCatch} width={1080} height={1920} fps={FPS} durationInFrames={FPS * 40} />
    <Composition id="star-catch-landscape" component={StarCatch} width={1920} height={1080} fps={FPS} durationInFrames={FPS * 40} />
  </>
));
