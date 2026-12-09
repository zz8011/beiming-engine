// components/Framed.tsx: a take cropped to the edit's shape around the person in it, from footage/faces.json (the
// box's prep finds every take's faces at its keyframes: image/faces.py). 12-05, Shane: "the ai fucks up the composition
// of subjects in frame all the time": each crop was a number the agent guessed (objectPosition), and a 9:16 cut showed
// a bench while the woman talking was cut off at the edge.
//
//   <Framed src={c.src} startFrom={f0} endAt={f1} />          the clip's largest face, whole, eyes a third down
//   <Framed ... at={0.7} />                                    the face nearest 70% across the take (the guest, not the host)
//   <Framed ... punchIn={1.15} />                              tighter, still on the face
//
// The crop holds still for the clip (an editor's locked-off reframe), and follows only when the face moves further
// than one still crop can hold, smoothed over a second. A take with no faces is centred.
import type React from "react";
import { Video, useCurrentFrame, useVideoConfig } from "beiming-raea";
import FACES from "../footage/faces.json";

type Take = { w: number; h: number; t: number[]; s: number[][][] };
const TRACKS = FACES as unknown as Record<string, Take>;

type Props = {
  src: string;
  /** the take's first and last frame used, in the edit's frames (as Video takes them) */
  startFrom?: number;
  endAt?: number;
  /** which face when several: the one nearest this share across the take (0 left, 1 right); default the largest */
  at?: number;
  /** 1 = the whole height of the take; above 1 = tighter, centred on the face */
  punchIn?: number;
  volume?: number;
  /** the clip's level change in dB (cuts.ts gives it, evening the cut's voices) */
  gainDb?: number;
  playbackRate?: number;
  muted?: boolean;
  style?: React.CSSProperties;
};

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0.5;
};
/** the face's room from the crop's edge: a third of its own width either side */
const ROOM = 1 / 3;

/** the take's face at each sample from `a` to `b` seconds: [t, cx, ey, fw], and every other face's span across the
 *  take ([t, left, right]) */
function path(take: Take, a: number, b: number, near?: number): { p: [number, number, number, number][]; others: [number, number, number][] } {
  const out: [number, number, number, number][] = [];
  const others: [number, number, number][] = [];
  let last: number | undefined = near;
  for (let i = 0; i < take.t.length; i++) {
    const t = take.t[i];
    if (t < a - 1 || t > b + 1) continue;
    const fs = take.s[i];
    if (!fs?.length) continue;
    // the face asked for (nearest `at`), followed from sample to sample, else the largest; a sample where no face is in
    // reach of them (a face width and a half, or 8% of the take) doesn't have them, and the crop holds: it never jumps
    // to someone else (12-05: the host at 0.4 went undetected for a second, the guest at 0.61 was nearest, and the crop
    // swung to him mid-shot, under the hook)
    const g = last === undefined ? fs[0] : fs.reduce((p, q) => (Math.abs(q[0] - last!) < Math.abs(p[0] - last!) ? q : p));
    const f = last === undefined || Math.abs(g[0] - last) <= Math.max(1.5 * g[2], 0.08) ? g : undefined;
    for (const o of fs) if (o !== f) others.push([t, o[0] - o[2] / 2, o[0] + o[2] / 2]);
    if (!f) continue;
    last = f[0];
    out.push([t, f[0], f[1], f[2]]);
  }
  return { p: out, others };
}

/** the crop's left edge nearest `ideal` that keeps the framed face (lo..hi across the take) inside it and cuts no other
 *  face: each other face either whole in the crop or wholly out of it (12-05, a street interview: the crop on the host cut the
 *  man beside her in half at the right edge). `ideal` when no such edge exists */
function cleanLeft(ideal: number, vw: number, lo: number, hi: number, others: [number, number][]): number {
  const most = Math.max(0, 1 - vw);
  const a = clamp(hi - vw, 0, most);
  const b = clamp(lo, 0, most);
  if (a > b || !others.length) return ideal;
  const cuts = (l: number) => others.some(([x1, x2]) => (l > x1 && l < x2) || (l + vw > x1 && l + vw < x2));
  const tries = [ideal, ...others.flatMap(([x1, x2]) => [x2 + 0.005, x1 - 0.005, x1 - vw - 0.005, x2 - vw + 0.005])];
  const ok = tries.filter((l) => l >= a && l <= b && l >= 0 && l <= most && !cuts(l));
  return ok.length ? ok.reduce((x, y) => (Math.abs(y - ideal) < Math.abs(x - ideal) ? y : x)) : ideal;
}

export default function Framed({ src, startFrom = 0, endAt, at, punchIn = 1, volume, gainDb, playbackRate, muted, style }: Props) {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const name = src.split("/").pop()!.replace(/\.[^.]+$/, "");
  const take = TRACKS[name];
  const a = startFrom / fps;
  const b = endAt !== undefined ? endAt / fps : a + 600;
  const now = a + (frame / fps) * (playbackRate ?? 1);
  let pos = "50% 50%";
  let transform: string | undefined;
  let origin: string | undefined;
  if (take) {
    const k = Math.max(1, punchIn);
    // the share of the take the box shows across and down (object-fit: cover), before and after the punch-in
    const box = width / height;
    const src_ = take.w / take.h;
    const vw = Math.min(1, box / src_) / k;
    const vh = Math.min(1, src_ / box) / k;
    const { p, others } = path(take, a, b, at);
    if (p.length) {
      const xs = p.map((s) => s[1]);
      const fw = Math.max(...p.map((s) => s[3]));
      // one still crop when every sample's face fits it with room either side; else follow, smoothed over a second
      const fits = Math.max(...xs) - Math.min(...xs) + fw * (1 + 2 * ROOM) <= vw;
      const near = p.filter((s) => Math.abs(s[0] - now) <= 0.5);
      const cx = fits ? median(xs) : median((near.length ? near : p).map((s) => s[1]));
      const ey = median((fits || !near.length ? p : near).map((s) => s[2]));
      // the crop's left and top edges, in shares of the take: the face across its middle, the eyes a third down
      // the framed face's span the crop must hold (every sample's when still, the nearest second's when following),
      // and the other faces there, which it mustn't cut
      const held = fits || !near.length ? p : near;
      const lo = Math.min(...held.map((s) => s[1] - s[3] / 2));
      const hi = Math.max(...held.map((s) => s[1] + s[3] / 2));
      const span = (fits ? others : others.filter((o) => Math.abs(o[0] - now) <= 0.5)).map((o) => [o[1], o[2]] as [number, number]);
      const left = cleanLeft(clamp(cx - vw / 2, 0, 1 - vw), vw, lo, hi, span);
      const top = clamp(ey - vh / 3, 0, 1 - vh);
      if (k === 1) {
        pos = `${vw >= 1 ? 50 : (left / (1 - vw)) * 100}% ${vh >= 1 ? 50 : (top / (1 - vh)) * 100}%`;
      } else {
        // cover at 1, then scaled about the point that puts the chosen window in the box
        const vw1 = vw * k;
        const vh1 = vh * k;
        const l1 = cleanLeft(clamp(cx - vw1 / 2, 0, 1 - vw1), vw1, lo, hi, span);
        const t1 = clamp(ey - vh1 / 3, 0, 1 - vh1);
        pos = `${vw1 >= 1 ? 50 : (l1 / (1 - vw1)) * 100}% ${vh1 >= 1 ? 50 : (t1 / (1 - vh1)) * 100}%`;
        // the window's left edge at the box's left: scale about the point o where (o - l1)/vw1 = (o - left)/vw
        const ox = vw1 === vw ? 0.5 : (left * vw1 - l1 * vw) / (vw1 - vw);
        const oy = vh1 === vh ? 0.5 : (top * vh1 - t1 * vh) / (vh1 - vh);
        transform = `scale(${k})`;
        origin = `${clamp((ox - l1) / vw1) * 100}% ${clamp((oy - t1) / vh1) * 100}%`;
      }
    }
  }
  return (
    <Video
      src={src}
      startFrom={startFrom}
      endAt={endAt}
      volume={volume}
      gainDb={gainDb}
      playbackRate={playbackRate}
      muted={muted}
      style={{ width: "100%", height: "100%", objectFit: "cover", ...style, objectPosition: pos, ...(transform ? { transform, transformOrigin: origin } : {}) }}
    />
  );
}
