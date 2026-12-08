// The app's UI zones: where a feed's own buttons and words sit over a video, so text beiming-raea draws keeps out of them. The
// same table as the check's (apps/check/text zones(), sdk/guides/craft/floor.md): <Region> places inside it and the
// floor measures against it, so a part the component placed is never in the zone the check holds it to (12-05: Region
// kept 8% at the top while the check wanted 220 px, and every title it placed was an error).

/** [top, right, bottom, left] in px at 1080 wide, by shape */
const TABLE: Record<string, [number, number, number, number]> = {
  "9:16": [220, 140, 420, 60],
  "4:5": [110, 60, 170, 60],
  "1:1": [70, 60, 120, 60],
};

/** The right-hand buttons (like, comment, share) start this far down the frame: above it the right edge is clear */
export const RAIL = 0.45;

export interface Zones {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** The zones of a frame this size, px */
export function uiZones(width: number, height: number): Zones {
  const r = width / height;
  const shape = r < 0.7 ? "9:16" : r < 0.9 ? "4:5" : r < 1.2 ? "1:1" : "16:9";
  if (shape === "16:9") {
    const [v, h] = [(120 * height) / 1080, (60 * width) / 1920];
    return { top: v, right: h, bottom: v, left: h };
  }
  const s = width / 1080;
  const [top, right, bottom, left] = TABLE[shape].map((v) => v * s);
  return { top, right, bottom, left };
}

/** The right zone for a box reaching down to `bottom` px: the rail's where it reaches the rail, else the left's */
export function rightZone(z: Zones, height: number, bottom: number): number {
  return bottom > RAIL * height ? z.right : z.left;
}
