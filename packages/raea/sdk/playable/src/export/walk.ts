// `beiming-raea playable`'s lint, the part that renders (docs/playables.feature PA4): run by `beiming-raea run` on an entry that imports
// the game first, so its compositions are registered. Each composition is rendered at 12 frames through its length,
// and every 3D kind it draws is held to what the playable host draws (kinds.ts). Returns its shapes and the kinds, and
// its sound (PA6): whether it plays a beiming-raea/tone graph or media, and every generated sound it describes, with what the
// asset store makes it from (the native renderer's params: its seconds and the generator's settings, runtime/sound
// generated_params), so the export makes each one and carries it in the page.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Clock, getCompositions } from "beiming-raea";
import { describedAssets } from "@beiming-raea/asset/assets";
import { PLAYABLE_KINDS } from "../host/kinds";

export default function walk() {
  const kinds: Record<string, number> = {};
  let tone = false;
  let media = false;
  const ToneOut = (globalThis as { __beiming_raeaToneOut?: () => unknown }).__beiming_raeaToneOut;
  const comps = getCompositions().map((c) => {
    const step = Math.max(1, Math.floor(c.durationInFrames / 12));
    for (let f = 0; f < c.durationInFrames; f += step) {
      const html = renderToStaticMarkup(
        createElement(Clock, { frame: f, fps: c.fps, width: c.width, height: c.height, durationInFrames: c.durationInFrames }, createElement(c.component, c.defaultProps), ToneOut ? createElement(ToneOut as never) : null),
      );
      for (const m of html.matchAll(/data-3d="([A-Za-z0-9]+)"/g)) kinds[m[1]] = (kinds[m[1]] ?? 0) + 1;
      tone ||= html.includes("data-tone-");
      media ||= /<audio[^>]* src="/.test(html);
    }
    return { id: c.id, width: c.width, height: c.height, fps: c.fps, frames: c.durationInFrames };
  });
  const assets = [...describedAssets().values()].map((a) => {
    const params = { ...(a.options ?? {}), seconds: a.seconds };
    return { src: a.src, model: a.kind, prompt: a.prompt, seed: typeof a.options?.seed === "number" ? a.options.seed : 1, params };
  });
  // a beiming-raea/ecs World made (as the game's module loaded, or as it rendered): the page carries Bevy's world (PA12)
  const ecs = (globalThis as { __beiming_raeaEcsUsed?: boolean }).__beiming_raeaEcsUsed === true;
  return { comps, kinds: Object.keys(kinds), refused: Object.keys(kinds).filter((k) => !PLAYABLE_KINDS.has(k)), sound: { tone, media: media || assets.length > 0, assets }, ecs };
}
