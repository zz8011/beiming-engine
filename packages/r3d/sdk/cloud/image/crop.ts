// components/crop.ts: where the people are in a take over a span, and the window of the take a panel of any shape shows
// so each one framed is whole, its eyes a third down, and no one else is cut by the panel's edge. Shot.tsx and Cut.tsx
// lay out every layout from it (a split's two halves, a stack's speaker half, an insert's shot), from the faces the
// box's prep found (footage/faces.json, image/faces.py), so no crop is a number an agent typed. Pure: no React.
//
// A take's faces: {"w", "h", "t": [seconds], "s": [[[cx, ey, fw, fh, score], ...], ...]}, shares of the picture, each
// sample's largest first (faces.py).

export type Take = { w: number; h: number; t: number[]; s: number[][][] };
/** someone in a take over a span: where their face sits (median), its largest size, and how often they're seen */
export type Person = { cx: number; ey: number; fw: number; fh: number; seen: number; left: number; right: number };
/** the part of a take a panel shows, in shares of the take: its left and top edges and its width and height */
export type Win = { left: number; top: number; vw: number; vh: number; zoom: number };

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0.5;
};

/** a face this share of the take's height or more is someone in the shot; smaller, a passer-by */
export const IN_SHOT = 0.05;
/** room kept round the framed face, in its own widths, either side */
export const ROOM = 1 / 3;
/** the most a panel zooms into a take past cover. The render reads the originals, and a street take is a phone's 4K: 4x
 *  of it is 960 px across for a 1080 panel, which holds. (faces.json is measured on the light copies, so it can't say
 *  the original's size.) */
export const MOST_ZOOM = 4;

/** the people in a take between `a` and `b` seconds, the most seen first: each sample's faces joined to the nearest
 *  person already found (within a face width and a half across), so one person is one entry across the span */
export function people(take: Take | undefined, a: number, b: number): Person[] {
  if (!take) return [];
  const runs: { cx: number[]; ey: number[]; fw: number[]; fh: number[]; n: number }[] = [];
  let samples = 0;
  for (let i = 0; i < take.t.length; i++) {
    if (take.t[i] < a - 0.5 || take.t[i] > b + 0.5) continue;
    samples++;
    for (const f of take.s[i] ?? []) {
      if (f[3] < IN_SHOT) continue;
      const near = runs.find((r) => Math.abs(median(r.cx) - f[0]) < 1.5 * Math.max(f[2], median(r.fw)));
      const r = near ?? (runs.push({ cx: [], ey: [], fw: [], fh: [], n: 0 }), runs[runs.length - 1]);
      r.cx.push(f[0]);
      r.ey.push(f[1]);
      r.fw.push(f[2]);
      r.fh.push(f[3]);
      r.n++;
    }
  }
  return runs
    .map((r) => {
      const fw = Math.max(...r.fw);
      return { cx: median(r.cx), ey: median(r.ey), fw, fh: Math.max(...r.fh), seen: samples ? r.n / samples : 0, left: Math.min(...r.cx) - fw / 2, right: Math.max(...r.cx) + fw / 2 };
    })
    .filter((p) => p.seen >= 0.3)
    .sort((p, q) => q.seen * q.fw - p.seen * p.fw);
}

/** the person `who` names: a number is the face nearest that share across the take (0 left, 1 right), "left" and
 *  "right" the leftmost and rightmost, anything else (or nothing) the largest */
export function pick(ps: Person[], who?: number | string): Person | undefined {
  if (!ps.length) return undefined;
  if (typeof who === "number") return ps.reduce((p, q) => (Math.abs(q.cx - who) < Math.abs(p.cx - who) ? q : p));
  if (who === "left") return ps.reduce((p, q) => (q.cx < p.cx ? q : p));
  if (who === "right") return ps.reduce((p, q) => (q.cx > p.cx ? q : p));
  return ps[0];
}

/** the window of `take` a panel `bw` x `bh` shows framed on `on`: the largest that holds the face whole with room and
 *  cuts no one else (each other face either whole inside or wholly out), zoomed in up to MOST_ZOOM to leave the others
 *  out when they'd be cut; the eyes a third down. With `alone`, zoomed until no one else shows, when that's possible */
export function windowOn(take: Take, bw: number, bh: number, on: Person | undefined, others: Person[], alone = false): Win {
  const box = bw / bh;
  const src = take.w / take.h;
  // the window at zoom 1 (object-fit: cover), in shares of the take
  const vw1 = Math.min(1, box / src);
  const vh1 = Math.min(1, src / box);
  if (!on) return { left: (1 - vw1) / 2, top: (1 - vh1) / 2, vw: vw1, vh: vh1, zoom: 1 };
  const lo = on.left - on.fw * ROOM;
  const hi = on.right + on.fw * ROOM;
  const cuts = (l: number, vw: number) => others.some((o) => (l > o.left && l < o.right) || (l + vw > o.left && l + vw < o.right));
  const shows = (l: number, vw: number) => others.some((o) => o.right > l && o.left < l + vw);
  for (let zoom = 1; zoom <= MOST_ZOOM + 1e-6; zoom += 0.05) {
    const vw = vw1 / zoom;
    const vh = vh1 / zoom;
    if (hi - lo > vw) break; // the face and its room no longer fit: the last zoom that held it is the answer below
    const ideal = clamp(on.cx - vw / 2, 0, 1 - vw);
    // the left edges that keep the face and its room: from hi - vw to lo, inside the take
    const a = clamp(hi - vw, 0, 1 - vw);
    const b = clamp(lo, 0, 1 - vw);
    if (a > b) continue;
    const tries = [ideal, a, b, ...others.flatMap((o) => [o.right + 0.005, o.left - vw - 0.005])].map((l) => clamp(l, a, b));
    const ok = tries.filter((l) => !cuts(l, vw) && (!alone || !shows(l, vw)));
    if (ok.length) {
      const left = ok.reduce((x, y) => (Math.abs(y - ideal) < Math.abs(x - ideal) ? y : x));
      const top = clamp(on.ey - vh / 3, 0, 1 - vh);
      return { left, top, vw, vh, zoom };
    }
  }
  // no window shows them alone: the clean one that shows others too
  if (alone) return windowOn(take, bw, bh, on, others, false);
  // nothing clean: the face whole at zoom 1, centred on it (the check says what it cuts)
  return { left: clamp(on.cx - vw1 / 2, 0, 1 - vw1), top: clamp(on.ey - vh1 / 3, 0, 1 - vh1), vw: vw1, vh: vh1, zoom: 1 };
}

/** whether a window can show `on` alone (no one else in it), for a split's halves */
export function holdsAlone(take: Take, bw: number, bh: number, on: Person, others: Person[]): boolean {
  const w = windowOn(take, bw, bh, on, others, true);
  return !others.some((o) => o.right > w.left && o.left < w.left + w.vw) && on.left >= w.left - 1e-3 && on.right <= w.left + w.vw + 1e-3;
}

/** a window as CSS for a <Video> filling a panel: the video's own box (px, inside the panel, overflow hidden), cover
 *  fitted, and its object-position. The render's manifest then holds the window exactly (box, clip, position) */
export function css(win: Win, bw: number, bh: number): { left: number; top: number; width: number; height: number; objectPosition: string } {
  const width = bw * win.zoom;
  const height = bh * win.zoom;
  // the window at zoom 1 (cover of the enlarged box), and where the panel sits inside it
  const vw1 = win.vw * win.zoom;
  const vh1 = win.vh * win.zoom;
  // the enlarged box shows [l1, l1 + vw1] of the take; the panel the middle `vw` of it at offset (left - l1)
  const l1 = clamp(win.left - (vw1 - win.vw) / 2, 0, 1 - vw1);
  const t1 = clamp(win.top - (vh1 - win.vh) / 3, 0, 1 - vh1);
  const px = vw1 >= 1 ? 50 : (l1 / (1 - vw1)) * 100;
  const py = vh1 >= 1 ? 50 : (t1 / (1 - vh1)) * 100;
  const left = -((win.left - l1) / vw1) * width;
  const top = -((win.top - t1) / vh1) * height;
  return { left, top, width, height, objectPosition: `${+px.toFixed(3)}% ${+py.toFixed(3)}%` };
}

/** a face's box on screen (px), when its take's window `win` fills the panel at `x`, `y`, `bw` x `bh` */
export function onScreen(p: Pick<Person, "cx" | "ey" | "fw" | "fh">, win: Win, x: number, y: number, bw: number, bh: number): [number, number, number, number] {
  const sx = bw / win.vw;
  const sy = bh / win.vh;
  const top = p.ey - 0.4 * p.fh; // the eyes sit about 0.4 of the way down a face's box (YuNet's)
  return [x + (p.cx - p.fw / 2 - win.left) * sx, y + (top - win.top) * sy, p.fw * sx, p.fh * sy];
}
