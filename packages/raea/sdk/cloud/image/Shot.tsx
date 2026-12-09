// components/Shot.tsx: one moment of a cut, laid out from what the agent says is on screen, every time the same way. Put
// there by the box's prep beside Framed.tsx. 12-05, Shane: framing and timing aren't enough, "it's also composition of
// footage and assets": agents built each cut's layout by hand and by guess (a split on one face, a product card over the
// guest's face, a cutaway with nobody talking under it). The agent picks the moment and the layout; this places it.
//
//   <Shot layout="face" src={take} startFrom={f0} endAt={f1} who={0.7} />      the speaker framed (Framed.tsx)
//   <Shot layout="split" src={take} ... pair={["left", "right"]} />            two people of one wide take, one a half
//   <Shot layout="insert" src={take} ... asset="media/product.png" />           the speaker, the product in the clear
//   <Shot layout="stack" src={take} ... asset="media/screen.mp4" />            the asset on top, the speaker below
//   <Shot layout="fit" src={take} ... />                                       the whole take over a dimmed copy
//   <Shot layout="broll" src={take} ... asset="footage/broll.mp4" />           the cutaway, the take still heard (L-cut)
//
// Each falls back when the take can't hold it, from the faces prep found (footage/faces.json): a split with fewer than
// two people in the moment, or two who can't each be shown whole and alone, is the face of the first; an insert with no
// clear place off every face is a stack. Never type a crop, a top or a left: change what's on screen instead.
import type React from "react";
import { AbsoluteFill, Audio, Img, Video, interpolate, useCurrentFrame, useVideoConfig } from "beiming-raea";
import FACES from "../footage/faces.json";
import Framed from "./Framed";
import { RADIUS, zones } from "./brand";
import { type Take, type Win, css, holdsAlone, onScreen, people, pick, windowOn } from "./crop";

export type Layout = "face" | "split" | "stack" | "fit" | "insert" | "broll";
type Who = number | string;

export type ShotProps = {
  layout: Layout;
  /** the take this moment is heard from (and shown from, but for a cutaway) */
  src: string;
  /** the take's first and last frame used, in the edit's frames (as Video takes them) */
  startFrom?: number;
  endAt?: number;
  /** face, insert, stack: who's framed: a share across the take (0 left, 1 right), "left", "right", or the largest */
  who?: Who;
  /** split: the two people, top first (the leftmost on top when unset) */
  pair?: [Who, Who];
  /** insert: the product or logo picture; stack: what goes on top (a picture or a video); broll: the cutaway's take */
  asset?: string;
  /** broll and stack: where the asset's video starts, in the edit's frames */
  assetFrom?: number;
  /** insert: the picture's width over its height (1) and its width as a share of the frame's (0.38) */
  aspect?: number;
  size?: number;
  /** insert: px boxes [x, y, w, h] it must keep off besides faces (the caption band is kept by default) */
  keep?: [number, number, number, number][];
  /** face: tighter than the take's whole height (Framed's punchIn) */
  punchIn?: number;
  volume?: number;
  /** the clip's level change in dB (cuts.ts's gainDb) */
  gainDb?: number;
  muted?: boolean;
};

const TRACKS = FACES as unknown as Record<string, Take>;
/** the share of a split's span each of its two must be seen in */
const SPLIT_SEEN = 0.85;
const nameOf = (src: string) => src.split("/").pop()!.replace(/\.[^.]+$/, "");
const isVideo = (src: string) => /\.(mp4|mov|m4v|webm|mkv)$/i.test(src);

/** a take's window in a panel at x, y, w x h: the Video cropped to it, its box clipped by the panel */
function Panel({ src, win, x, y, w, h, startFrom, endAt, volume, gainDb, muted, dim }: { src: string; win: Win; x: number; y: number; w: number; h: number; startFrom?: number; endAt?: number; volume?: number; gainDb?: number; muted?: boolean; dim?: boolean }) {
  const c = css(win, w, h);
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, height: h, overflow: "hidden", opacity: dim ? 0.45 : 1 }}>
      <Video
        src={src}
        startFrom={startFrom}
        endAt={endAt}
        volume={volume}
        gainDb={gainDb}
        muted={muted}
        style={{ position: "absolute", left: c.left, top: c.top, width: c.width, height: c.height, objectFit: "cover", objectPosition: c.objectPosition, ...(dim ? { filter: "blur(40px)" } : {}) }}
      />
    </div>
  );
}

/** the clearest place for a box `bw` x `bh` in a frame `W` x `H`: off every face (with a third of its width round it),
 *  then off `keep`, then off the bodies below the faces, inside the app's zones; null when every place covers a face */
export function clearSpot(W: number, H: number, faces: [number, number, number, number][], keep: [number, number, number, number][], bw: number, bh: number): [number, number] | null {
  const z = zones(W, H);
  const m = 0.04 * W;
  const x0 = z.left + m;
  const x1 = W - Math.max(z.right, z.left) - m - bw;
  const y0 = z.top + m;
  const y1 = H - z.bottom - m - bh;
  if (x1 < x0 || y1 < y0) return null;
  const over = (ax: number, ay: number, b: [number, number, number, number]) => Math.max(0, Math.min(ax + bw, b[0] + b[2]) - Math.max(ax, b[0])) * Math.max(0, Math.min(ay + bh, b[1] + b[3]) - Math.max(ay, b[1]));
  const padded = faces.map((f) => [f[0] - f[2] / 3, f[1] - f[3] / 3, f[2] * (5 / 3), f[3] * (5 / 3)] as [number, number, number, number]);
  const bodies = faces.map((f) => [f[0] - f[2] * 0.9, f[1] + f[3], f[2] * 2.8, H] as [number, number, number, number]);
  let best: [number, number] | null = null;
  let cost = Infinity;
  const step = Math.max(8, Math.round(W / 60));
  for (let y = y0; y <= y1; y += step)
    for (let x = x0; x <= x1; x += step) {
      if (padded.some((f) => over(x, y, f) > 0)) continue;
      const c = keep.reduce((s, k) => s + over(x, y, k), 0) * 3 + bodies.reduce((s, b) => s + over(x, y, b), 0) * 0.5 + Math.abs(y + bh / 2 - H / 3) * bw * 0.02;
      if (c < cost) {
        cost = c;
        best = [x, y];
      }
    }
  return best;
}

export default function Shot(p: ShotProps) {
  const { width: W, height: H, fps } = useVideoConfig();
  const frame = useCurrentFrame();
  const take = TRACKS[nameOf(p.src)];
  const a = (p.startFrom ?? 0) / fps;
  const b = p.endAt !== undefined ? p.endAt / fps : a + 600;
  const ps = people(take, a, b);
  const av = { startFrom: p.startFrom, endAt: p.endAt, volume: p.volume, gainDb: p.gainDb, muted: p.muted };

  const face = () => {
    const at = typeof p.who === "number" ? p.who : p.who === "left" || p.who === "right" ? pick(ps, p.who)?.cx : undefined;
    // `who` beyond a place across (a person's id, "speaker") goes to Framed as it is: its take graph knows them
    const extra = typeof p.who === "string" && p.who !== "left" && p.who !== "right" ? ({ who: p.who } as Record<string, unknown>) : {};
    return (
      <AbsoluteFill data-shot="face">
        <Framed src={p.src} {...av} at={at} punchIn={p.punchIn} {...extra} />
      </AbsoluteFill>
    );
  };
  const speakerIn = (x: number, y: number, w: number, h: number, alone = false) => {
    const on = pick(ps, p.who);
    const win = take ? windowOn(take, w, h, on, ps.filter((q) => q !== on), alone) : { left: 0, top: 0, vw: 1, vh: 1, zoom: 1 };
    return { on, win, el: take ? <Panel src={p.src} win={win} x={x} y={y} w={w} h={h} {...av} /> : <Video src={p.src} {...av} style={{ position: "absolute", left: x, top: y, width: w, height: h, objectFit: "cover" }} /> };
  };
  const pic = (src: string, fit: "cover" | "contain", from?: number) =>
    isVideo(src) ? (
      <Video src={src} startFrom={from} muted style={{ width: "100%", height: "100%", objectFit: fit }} />
    ) : (
      <Img src={src} style={{ width: "100%", height: "100%", objectFit: fit }} />
    );

  switch (p.layout) {
    case "face":
      return face();

    case "split": {
      const half = H / 2;
      // both people in nearly the whole span: a split with one half empty for a second is the fault the check names
      // (12-05: the guest's face went at 175 s, a 4 s split showed one face for its last second)
      const two = ps.filter((q) => q.seen >= SPLIT_SEEN);
      const [t0, t1] = p.pair ? [pick(two, p.pair[0]), pick(two, p.pair[1])] : [...two.slice(0, 2)].sort((q, r) => q.cx - r.cx);
      const ok = take && t0 && t1 && t0 !== t1 && holdsAlone(take, W, half, t0, ps.filter((q) => q !== t0)) && holdsAlone(take, W, half, t1, ps.filter((q) => q !== t1));
      if (!ok) return face();
      const w0 = windowOn(take!, W, half, t0, ps.filter((q) => q !== t0), true);
      const w1 = windowOn(take!, W, half, t1, ps.filter((q) => q !== t1), true);
      return (
        <AbsoluteFill data-shot="split" style={{ background: "#000" }}>
          <Panel src={p.src} win={w0} x={0} y={0} w={W} h={half} {...av} />
          <Panel src={p.src} win={w1} x={0} y={half} w={W} h={half} {...av} muted />
          <div style={{ position: "absolute", left: 0, top: half - 3, width: W, height: 6, background: "var(--brand-background, #101010)" }} />
        </AbsoluteFill>
      );
    }

    case "insert": {
      if (!p.asset) return face();
      const s = speakerIn(0, 0, W, H);
      const bw = Math.round((p.size ?? 0.38) * W);
      const bh = Math.round(bw / (p.aspect ?? 1));
      const z = zones(W, H);
      const keep = p.keep ?? [[0, H - z.bottom - 0.16 * H, W, 0.16 * H] as [number, number, number, number]];
      const faces = ps.map((q) => onScreen(q, s.win, 0, 0, W, H));
      const at = clearSpot(W, H, faces, keep, bw, bh);
      if (!at) return <Shot {...p} layout="stack" />;
      const k = interpolate(frame, [0, 6], [0.92, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
      const o = interpolate(frame, [0, 4], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
      return (
        <AbsoluteFill data-shot="insert">
          {s.el}
          <div style={{ position: "absolute", left: at[0], top: at[1], width: bw, height: bh, borderRadius: RADIUS * (W / 1080) * 1.4, overflow: "hidden", boxShadow: "0 18px 48px rgba(0,0,0,0.45)", background: "#fff", opacity: o, transform: `scale(${k})` }}>
            {pic(p.asset, "contain", p.assetFrom)}
          </div>
        </AbsoluteFill>
      );
    }

    case "stack": {
      const half = Math.round(H / 2);
      const s = speakerIn(0, half, W, H - half);
      return (
        <AbsoluteFill data-shot="stack" style={{ background: "var(--brand-background, #101010)" }}>
          <div style={{ position: "absolute", left: 0, top: 0, width: W, height: half, overflow: "hidden" }}>{p.asset ? pic(p.asset, isVideo(p.asset) ? "cover" : "contain", p.assetFrom) : null}</div>
          {s.el}
        </AbsoluteFill>
      );
    }

    case "fit": {
      const h = Math.round((W * (take?.h ?? 9)) / (take?.w ?? 16));
      const whole: Win = { left: 0, top: 0, vw: 1, vh: 1, zoom: 1 };
      const back = take ? windowOn(take, W, H, undefined, []) : whole;
      return (
        <AbsoluteFill data-shot="fit" style={{ background: "#000" }}>
          <Panel src={p.src} win={back} x={0} y={0} w={W} h={H} startFrom={p.startFrom} endAt={p.endAt} muted dim />
          <Panel src={p.src} win={whole} x={0} y={Math.round((H - h) / 2)} w={W} h={h} {...av} />
        </AbsoluteFill>
      );
    }

    case "broll": {
      // the cutaway seen, the take heard: the speaker talks on under it (an L-cut), so a cutaway never plays in silence
      const src = p.asset ?? p.src;
      const own = TRACKS[nameOf(src)];
      const bp = own ? people(own, (p.assetFrom ?? 0) / fps, (p.assetFrom ?? 0) / fps + (b - a)) : [];
      const win = own ? windowOn(own, W, H, bp[0], bp.slice(1)) : undefined;
      const push = interpolate(frame, [0, Math.max(1, (b - a) * fps)], [1, 1.06], { extrapolateRight: "clamp" });
      return (
        <AbsoluteFill data-shot="broll" style={{ background: "#000" }}>
          {isVideo(src) && win ? (
            <Panel src={src} win={win} x={0} y={0} w={W} h={H} startFrom={p.assetFrom} muted />
          ) : isVideo(src) ? (
            <Video src={src} startFrom={p.assetFrom} muted style={{ width: "100%", height: "100%", objectFit: "cover" }} />
          ) : (
            <Img src={src} style={{ width: "100%", height: "100%", objectFit: "cover", transform: `scale(${push})` }} />
          )}
          {p.asset && !p.muted ? <Audio src={p.src} startFrom={p.startFrom} endAt={p.endAt} volume={p.volume} gainDb={p.gainDb} /> : null}
        </AbsoluteFill>
      );
    }
  }
}

