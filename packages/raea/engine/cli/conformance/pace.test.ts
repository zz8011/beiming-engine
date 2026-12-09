// pace.ts on made-up words and levels: a short run between two long pauses joins a neighbour; level evening measures
// only clips with a second of speech and gives a short clip its own take's gain
import { expect, test } from "bun:test";
import { evenLevels, pace, type Levels } from "../src/pace";

/** levels at 10 ms: speech (-20 dB) inside each word, quiet (-70 dB) elsewhere, over `seconds` */
function levels(ws: { from: number; to: number }[], seconds: number): Levels {
  const db = Array.from({ length: Math.round(seconds * 100) }, (_, i) => (ws.some((w) => i / 100 >= w.from && i / 100 < w.to) ? -20 : -70));
  return { start: 0, db };
}

test("a word alone between two long pauses joins a neighbour instead of flicking by", () => {
  const ws = [
    { text: "Sounds", from: 0.5, to: 0.9 },
    { text: "great.", from: 0.95, to: 1.4 },
    // 0.7 s pause
    { text: "Available", from: 2.1, to: 2.55 },
    // 0.6 s pause
    { text: "times", from: 3.15, to: 3.5 },
    { text: "the", from: 3.55, to: 3.7 },
    { text: "same", from: 3.75, to: 4.0 },
    { text: "day.", from: 4.05, to: 4.5 },
  ];
  const { pieces, trims } = pace(ws, levels(ws, 6), [[0, 6]], { hook: 0 });
  expect(pieces.length).toBe(2);
  for (const p of pieces) expect(ws[p.words[1]].to - ws[p.words[0]].from).toBeGreaterThanOrEqual(0.8);
  // the shorter pause (after "Available") is the one kept; the longer one is still cut
  expect(pieces[1].words[0]).toBe(2);
  expect(trims.filter((t) => t.kind === "pause").length).toBe(1);
});

test("a clip too short to measure takes its own take's gain, and gain stays within 9 dB", () => {
  const clips = [
    { take: "A", file: "A.mp4", from: 0, to: 3, line: "a" },
    { take: "A", file: "A.mp4", from: 4, to: 4.5, line: "b" },
    { take: "B", file: "B.mp4", from: 0, to: 3, line: "c" },
    { take: "C", file: "C.mp4", from: 0, to: 3, line: "d" },
  ];
  const lv: Record<string, { db: number; seconds: number }> = { a: { db: -30, seconds: 2.5 }, b: { db: -45, seconds: 0.4 }, c: { db: -18, seconds: 2.5 }, d: { db: -18, seconds: 2.5 } };
  const out = evenLevels(clips, (c) => lv[c.line]);
  expect(out[0].gainDb).toBe(9);
  expect(out[1].gainDb).toBe(9);
  expect(out[2].gainDb).toBeUndefined();
});

test("a line stopping mid-sentence with no pause runs on to its sentence's end; a tight seam never crosses a word", () => {
  const ws = [
    { text: "get", from: 0.5, to: 0.66 },
    { text: "them", from: 0.66, to: 0.82 },
    { text: "delivered", from: 0.82, to: 1.06 },
    { text: "for", from: 1.06, to: 1.22 },
    { text: "free?", from: 1.22, to: 1.46 },
    // a pause, then the next sentence
    { text: "Uh", from: 2.0, to: 2.3 },
    { text: "sounds", from: 2.3, to: 2.6 },
  ];
  // the sound of "for" starts 60 ms after its transcript time, so halfway between the sounds would be inside it
  const l = levels([{ from: 0.5, to: 1.06 }, { from: 1.12, to: 1.46 }, { from: 2.0, to: 2.6 }], 3.5);
  const { pieces } = pace(ws, l, [[0, 2]], { hook: 0 });
  expect(pieces.length).toBe(1);
  expect(pieces[0].words).toEqual([0, 4]);
  expect(pieces[0].to).toBeGreaterThanOrEqual(1.46);
  // a line ending where the sentence goes on for more than three words is cut at the boundary, not inside the next word
  const long = [...ws.slice(0, 3), { text: "for", from: 1.06, to: 1.22 }, { text: "all", from: 1.22, to: 1.4 }, { text: "your", from: 1.4, to: 1.55 }, { text: "pets", from: 1.55, to: 1.8 }, { text: "today.", from: 1.8, to: 2.2 }];
  const l2 = levels([{ from: 0.5, to: 1.06 }, { from: 1.12, to: 2.2 }], 3);
  const r = pace(long, l2, [[0, 2]], { hook: 0 });
  expect(r.pieces[0].to).toBeLessThanOrEqual(1.06 + 1 / 30);
});
