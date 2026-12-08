// The browser host a playable export runs a beiming-raea game in (docs/playables.feature PA1): the game's registered
// composition (the one nearest the screen's shape, so a portrait and a landscape one can both ship) put on a stage
// scaled uniformly into the screen, a Clock stepped 1/fps at a time off requestAnimationFrame with the person's input
// recorded per frame, and its 3D, if it has any, drawn under the page by the drawer the export bundled with it
// (draw3d.ts; none for a 2D game, PA15), and its sound, if it has any, played after the first touch by the player the
// export bundled (sound.ts, PA6). It starts when the network says the ad is viewable, pauses while it isn't,
// and ends on the game's own EndCard or, at the composition's last frame, on one of its own.
// The export's entry calls start(): `beiming-raea playable` (apps/playable) writes it after the game's import.
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Clock, getCompositions, type InputTimeline, type RegisteredComposition } from "beiming-raea";
import { EndCard } from "../cards";
import { network, onAdEvent, whenReady } from "../network";
import type { MakeDraw3d } from "./draw3d";
import type { MakeSound } from "./sound";
import { Input } from "./input";
import { UNDER, backgroundUnder3d } from "@beiming-raea/r3f/three/page";

declare const __BEIMING_RAEA_PLAYABLE__: { title?: string; cta?: string } | undefined;
const config = typeof __BEIMING_RAEA_PLAYABLE__ === "object" && __BEIMING_RAEA_PLAYABLE__ ? __BEIMING_RAEA_PLAYABLE__ : {};


function pick(comps: RegisteredComposition[]): RegisteredComposition {
  const screen = innerWidth / Math.max(1, innerHeight);
  return comps.reduce((a, b) => (Math.abs(Math.log((b.width / b.height) / screen)) < Math.abs(Math.log((a.width / a.height) / screen)) ? b : a));
}

/** The 3D is drawn under the page, so the page elements holding it are cleared and the innermost solid background
 *  among them becomes the 3D's clear colour, as the native engine shows the page's background behind the 3D. */
function boot(make3d?: MakeDraw3d, makeSound?: MakeSound) {
  const comps = getCompositions();
  if (!comps.length) throw new Error("beiming-raea playable: the game registered no composition (registerRoot)");
  // a still (tools/parity.ts): one composition at one frame, no one playing, as `beiming-raea render --frame` draws it
  const still = network === "preview" ? new URLSearchParams(location.hash.slice(1)) : undefined;
  const fixed = still?.has("still") ? comps.find((c) => c.id === still.get("comp")) ?? comps[0] : undefined;
  let comp = fixed ?? pick(comps);

  document.head.insertAdjacentHTML("beforeend", `<style>html,body{margin:0;height:100%;overflow:hidden;background:#000;touch-action:none;user-select:none;-webkit-user-select:none}[${UNDER}]{background:transparent!important}#beiming-raea-stage{position:absolute;transform-origin:0 0;overflow:hidden}#beiming-raea-stage>canvas,#beiming-raea-page{position:absolute;inset:0;width:100%;height:100%}</style>`);
  const stage = document.createElement("div");
  stage.id = "beiming-raea-stage";
  const canvas = document.createElement("canvas");
  const page = document.createElement("div");
  page.id = "beiming-raea-page";
  stage.append(canvas, page);
  document.body.append(stage);

  const d3 = make3d?.(canvas);
  // a still is silent
  const sound = fixed ? undefined : makeSound?.();
  // beiming-raea/tone's graph and events, which the native entry renders beside the composition (runtime/bundle entry.rs)
  const ToneOut = (globalThis as { __beiming_raeaToneOut?: () => null }).__beiming_raeaToneOut;
  if (!d3) canvas.style.visibility = "hidden";

  const layout = () => {
    if (comps.length > 1 && !fixed) comp = pick(comps);
    const s = Math.min(innerWidth / comp.width, innerHeight / comp.height);
    Object.assign(stage.style, {
      width: `${comp.width}px`,
      height: `${comp.height}px`,
      left: `${(innerWidth - comp.width * s) / 2}px`,
      top: `${(innerHeight - comp.height * s) / 2}px`,
      transform: `scale(${s})`,
    });
    d3?.fit(comp.width, comp.height, s);
  };
  layout();
  addEventListener("resize", layout);

  const input = new Input(stage, () => comp);
  const root = createRoot(page);
  const timeline: InputTimeline = {};
  let frame = 0;
  let timedOut = false;
  let running = false;
  let visible = true;
  let last = 0;
  let acc = 0;
  let over = false;
  let shown = false;
  let firstDrawn = false;
  // the ad events so far, for tools/check.ts to read back
  const events: string[] = ((globalThis as { __beiming_raeaAdEvents?: string[] }).__beiming_raeaAdEvents = []);
  // the preview page inside beiming-raea's review (a sandboxed frame) tells the review each event, which shows them beside it
  const tell = (kind: string) => {
    if (network === "preview" && window.parent !== window) window.parent.postMessage({ beiming_raeaPlayable: kind }, "*");
  };
  onAdEvent((e) => {
    events.push(e.kind);
    if (e.kind === "end") {
      over = true;
      sound?.end();
    }
    tell(e.kind);
  });
  // the player took over from the game's own hand
  input.onFirstTouch(() => {
    sound?.unlock();
    tell("touch");
  });

  // the page at this frame, and its sound
  const render = () => {
    const C = comp.component;
    flushSync(() =>
      root.render(
        <Clock frame={frame} fps={comp.fps} width={comp.width} height={comp.height} durationInFrames={comp.durationInFrames} input={timeline} defaultProps={comp.defaultProps}>
          <C {...comp.defaultProps} />
          {ToneOut ? <ToneOut /> : null}
          <EndCard show={timedOut} title={config.title} cta={config.cta} />
        </Clock>,
      ),
    );
    sound?.frame(page, frame / comp.fps);
  };
  const draw = () => {
    render();
    if (d3) {
      const any = d3.sync(page, frame / comp.fps);
      // the page's own background colour behind the 3D, untouched by the tone curve as natively
      stage.style.background = backgroundUnder3d(page) ?? "#000000";
      canvas.style.visibility = any ? "visible" : "hidden";
      if (any) d3.draw();
    }
    // a preview build says when its first frame was drawn (tools/check.ts reads it: startup on a slow phone)
    if (!firstDrawn && network === "preview") console.info(`beiming-raea playable: first frame at ${Math.round(performance.now())} ms`);
    firstDrawn = true;
  };

  const tick = (now: number) => {
    requestAnimationFrame(tick);
    if (!running || !visible) {
      last = now;
      return;
    }
    const step = 1000 / comp.fps;
    acc += Math.min(250, now - last);
    last = now;
    let stepped = false;
    // the game stops stepping once it is over (its EndCard showed, or time ran out): the card stays on the last frame
    while (acc >= step && !over) {
      acc -= step;
      timeline[frame] = input.now();
      if (frame + 1 >= comp.durationInFrames) {
        timedOut = true;
        sound?.end();
        break;
      }
      frame++;
      stepped = true;
      // a frame stepped past without being drawn (a slow phone): its page still renders when the game has sound, so an
      // <Sfx> that fires on it sounds
      if (sound && acc >= step && !over) render();
    }
    if (stepped || (timedOut && !shown)) {
      shown = timedOut;
      draw();
    }
  };

  if (fixed) {
    frame = Math.min(Number(still!.get("still")), comp.durationInFrames - 1);
    draw();
    (globalThis as { __beiming_raeaStill?: boolean }).__beiming_raeaStill = true;
    return;
  }
  draw();
  whenReady(
    () => {
      running = true;
      last = performance.now();
      tell("ready");
    },
    (on) => {
      if (on !== visible) tell(on ? "viewable" : "hidden");
      visible = on;
      sound?.visible(on);
    },
  );
  requestAnimationFrame(tick);
}

/** Plays the registered game, its 3D drawn by `make3d` (none for a 2D game) and its sound by `makeSound` (none for a
 *  silent one) */
export function start(make3d?: MakeDraw3d, makeSound?: MakeSound) {
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => boot(make3d, makeSound));
  else boot(make3d, makeSound);
}
