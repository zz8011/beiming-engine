// The timing of `beiming-raea cut` (12-05, Shane: "when we assemble the clips or video footage we should be hyper focused on
// framing and timing. both seem to go wayside or not even done ... it could be done procedurally"). The agent chooses
// the lines and their order; this times them, from the take's words and its sound level every 10 ms, as a short-form
// editor would (auto-editor's dead-space pass, a breath kept at each join, loudness matched per line):
//
//   toSound   each word's edges moved onto its sound: a transcriber's word times run into the pauses around it
//             (parakeet's 80 ms frames: "question?" timed 2.88-4.16 s and said 2.63-3.18 s), so a cut on them keeps
//             dead air, and captions show a word after it's said
//   joins     every cut point sits in quiet by the sound check's own measure (sdk/goal packs/sound.ts: 18 dB under the
//             line's speech, or within 6 dB of a street's floor), a breath kept: ~0.06 s before a line's first sound,
//             ~0.10 s after its last (0.18 s after a sentence's end), so the join between two lines is ~0.16-0.24 s
//   pauses    a pause inside a line longer than 0.45 s (0.3 s in the cut's first 3 s, the hook) is cut down to a breath
//   fillers   "um", "uh" and a false start ("I I think": the first "I") come out, only with quiet on both sides
//   level     each clip's gainDb brings its speech to the cut's median (the sound check errs at 6 dB apart)
//   jump      a clip that follows one of the same take with its time skipped is marked jump: the edit reframes it
//
// Pure: native.ts reads the words and levels and writes cuts.ts.

/** a word in its take's seconds */
export type Word = { text: string; from: number; to: number };
/** a take's sound level every 10 ms (dB), from `start` seconds */
export type Levels = { start: number; db: number[] };
/** a stretch of quiet in a take: from its first quiet 10 ms to the first sound after it (s) */
export type Gap = { from: number; to: number };

export interface PaceOptions {
  /** the edit's frame rate: every cut point lands on its grid (30) */
  fps?: number;
  /** what's kept before a line's first sound (s): 0.06 */
  lead?: number;
  /** what's kept after a line's last sound (s): 0.10, so a join keeps ~0.16 s of breath */
  tail?: number;
  /** after a sentence's end (. ? !): 0.18 */
  sentence?: number;
  /** a pause inside a line longer than this is cut down to a breath (s): 0.45 */
  pause?: number;
  /** in the cut's first `hook` seconds: 0.3 */
  hookPause?: number;
  hook?: number;
  /** pauses inside lines, fillers and false starts left as they are */
  keepPauses?: boolean;
}

const DEFAULTS = { fps: 30, lead: 0.06, tail: 0.1, sentence: 0.18, pause: 0.45, hookPause: 0.3, hook: 3, keepPauses: false };

/** as the sound check measures (packs/sound.ts): speech is its loud 10 ms frames (90th percentile), a take's floor its
 *  quietest (10th), and quiet is 18 dB under the speech, or within 6 dB of the floor, never closer than 8 to the speech */
const SPEECH_Q = 0.9;
const FLOOR_Q = 0.1;
export const quietUnder = (floor: number, ref: number) => Math.min(ref - 8, Math.max(ref - 18, floor + 6));
/** the fewest quiet frames that make a gap: a cut point needs 20 ms of quiet either side (the check's 40 ms peak) */
const LEAST = 5;
/** a word's edge is moved onto its sound past this much quiet (s): a shorter quiet is a stop inside the word */
const TRIM = 0.12;
/** the least speech a clip cut out of a line holds (s): shorter, it joins its neighbour and keeps the pause */
const MIN_RUN = 0.8;
/** the least quiet after a word that is a pause a line can end in (s): shorter is a breath inside a sentence */
const PAUSE_MIN = 0.15;
/** the least speech a clip's level is measured on (s), and the most gain evening gives (dB) */
const MEASURE = 1;
const MOST_GAIN = 9;

export const pct = (xs: number[], q: number) => {
  if (!xs.length) return -100;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const idx = (l: Levels, t: number) => Math.round((t - l.start) * 100);
const dbAt = (l: Levels, i: number) => l.db[i] ?? -100;
const span = (l: Levels, a: number, b: number) => l.db.slice(Math.max(0, idx(l, a)), Math.max(0, idx(l, b)));

/** speech's level over words: their loud frames */
export function speechOf(l: Levels, ws: Word[]): number {
  return pct(ws.flatMap((w) => span(l, w.from, w.to)), SPEECH_Q);
}

/** the level under which a stretch around [a, b] is quiet, for speech at `ref` */
export function underAt(l: Levels, a: number, b: number, ref: number): number {
  return quietUnder(pct(span(l, a - 0.5, b + 0.5), FLOOR_Q), ref);
}

/** the quiet stretches of LEAST frames or more in [a, b] */
export function gapsIn(l: Levels, under: number, a: number, b: number): Gap[] {
  const out: Gap[] = [];
  let run = -1;
  const i0 = Math.max(0, idx(l, a));
  const i1 = Math.min(l.db.length, idx(l, b));
  for (let i = i0; i <= i1; i++) {
    const quiet = i < i1 && dbAt(l, i) <= under;
    if (quiet && run < 0) run = i;
    if (!quiet && run >= 0) {
      if (i - run >= LEAST) out.push({ from: l.start + run / 100, to: l.start + i / 100 });
      run = -1;
    }
  }
  return out;
}

const r3 = (t: number) => Math.round(t * 1000) / 1000;

/** words with their edges moved onto their sound: a word's start later past quiet it was timed into, its end earlier;
 *  never shorter than 80 ms (a word the levels don't hear keeps its times). Speech is each word's neighbourhood's. */
export function toSound(ws: Word[], l: Levels): Word[] {
  if (!l.db.length) return ws.map((w) => ({ ...w }));
  return ws.map((w) => {
    const ref = pct(span(l, w.from - 1, w.to + 1), SPEECH_Q);
    const under = underAt(l, w.from, w.to, ref);
    const loud = (i: number) => dbAt(l, i) > under;
    let a = idx(l, w.from);
    let b = idx(l, w.to) - 1;
    let a1 = a;
    while (a1 <= b && !loud(a1)) a1++;
    let b1 = b;
    while (b1 >= a1 && !loud(b1)) b1--;
    const at = (i: number, k: number) => ({ text: w.text, from: r3(l.start + i / 100), to: r3(l.start + k / 100) });
    // under 80 ms of sound: a word timed past its sound (parakeet put "that?" at 23.68-24.40 s, said by 23.68), so it
    // sits on the sound it has, or the sound it touches; a word with neither keeps its times (whispered, or masked)
    if (b1 - a1 < 7) {
      if (b1 >= a1) return at(Math.max(a, a1 - 2), Math.min(b + 1, Math.max(b1 + 3, a1 + 8)));
      if (loud(a - 1)) return at(a, Math.min(b + 1, a + 8));
      if (loud(b + 1)) return at(Math.max(a, b - 7), b + 1);
      return { ...w };
    }
    // a stretch of quiet shorter than TRIM at an edge is the word's own (a stop, a soft consonant): kept
    if ((a1 - a) / 100 >= TRIM) a = a1 - 2;
    if ((b - b1) / 100 >= TRIM) b = b1 + 2;
    return { text: w.text, from: r3(l.start + a / 100), to: r3(l.start + (b + 1) / 100) };
  });
}

const FILLERS = new Set(["um", "umm", "uh", "uhm", "uhh", "erm", "er", "ah", "hmm", "mm", "mhm"]);
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
const endsSentence = (s: string) => /[.?!]["')\]]*$/.test(s.trim());

/** a stretch of a take a cut keeps: its words [first, last] (indexes into the take's words) and its in and out (s) */
export type Piece = { words: [number, number]; from: number; to: number; line: string; jump?: boolean; gainDb?: number; tight?: boolean };

/** What's cut out of a line, said: a filler or a false start, or a pause made shorter. */
export type Trim = { kind: "filler" | "false start" | "pause"; at: number; seconds: number; said: string };

/** The pieces a run of lines keeps, in order, each line given as its words [first, last] in the take, timed as above;
 *  `start` is where the first of them lands in the edit (s), for the hook's tighter pauses. */
export function pace(ws0: Word[], l: Levels, lines: [number, number][], o: PaceOptions = {}, start = 0): { pieces: Piece[]; trims: Trim[] } {
  const p = { ...DEFAULTS, ...o };
  const ws = toSound(ws0, l);
  const n = ws.length;
  const trims: Trim[] = [];
  const pieces: Piece[] = [];
  let t = start;
  const grid = (x: number, lo: number, hi: number) => {
    // the edit's frame nearest x that keeps inside [lo, hi], else the nearest frame
    const f = x * p.fps;
    const c = [Math.round(f), Math.floor(f), Math.ceil(f)].map((k) => k / p.fps).filter((v) => v >= lo - 1e-6 && v <= hi + 1e-6);
    return r3(c.length ? c[0] : Math.round(f) / p.fps);
  };
  for (const [i, j0] of lines) {
    const ref = speechOf(l, ws.slice(i, j0 + 1));
    const under = underAt(l, ws[i].from, ws[j0].to, ref);
    const mid = (w: Word) => Math.min(0.1, (w.to - w.from) / 2);
    /** the quiet between word k and k + 1 (k = -1: before the first; k = n - 1: after the last): the longest stretch */
    const gapAfter = (k: number): Gap | null => {
      const a = k < 0 ? Math.max(0, ws[0].from - 1) : ws[k].to - mid(ws[k]);
      const b = k + 1 >= n ? ws[n - 1].to + 1 : ws[k + 1].from + mid(ws[k + 1]);
      const gs = gapsIn(l, under, a, b);
      if (!gs.length) return null;
      if (k < 0) return gs[gs.length - 1];
      if (k + 1 >= n) return gs[0];
      return gs.reduce((x, y) => (y.to - y.from > x.to - x.from ? y : x));
    };
    // a cut between two words with no quiet between: halfway between their sounds, never past the transcript's own
    // boundary (12-05: "delivered" and "for" touched at 99.12 s, the halfway of their sounds was 99.20 s, and the clip
    // ended inside "for")
    const seam = (k: number) => {
      if (k < 0) return r3(Math.max(0, ws[0].from - 0.02));
      if (k + 1 >= n) return r3(ws[n - 1].to + 0.02);
      const mid = (ws[k].to + ws[k + 1].from) / 2;
      const [lo, hi] = [ws0[k].to, ws0[k + 1].from];
      if (lo > hi) return r3(hi);
      // the quietest 10 ms between them, the nearest the middle on a tie: two words with no pause between still dip
      // somewhere, and a cut halfway can land on the first one's tail (12-05: "platform." ran on to "Yeah" with no
      // quiet, and the cut halfway was 5 dB under the speech, the word's tail cut)
      let best = Math.min(hi, Math.max(lo, mid));
      let low = Infinity;
      for (let i = idx(l, lo); i <= idx(l, hi); i++) {
        const t = l.start + i / 100;
        const d = dbAt(l, i);
        if (d < low - 0.5 || (Math.abs(d - low) <= 0.5 && Math.abs(t - mid) < Math.abs(best - mid))) {
          if (d < low - 0.5) low = d;
          best = t;
        }
      }
      return r3(Math.min(hi, Math.max(lo, best)));
    };
    // a line that stops mid-sentence with no quiet after it ends where its sentence does, when that's three words or
    // fewer and 0.8 s away (12-05: "...and get them delivered" ran straight into "for free?")
    const pausesAfter = (k: number) => {
      const g = gapAfter(k);
      return !!g && g.to - g.from >= PAUSE_MIN;
    };
    let j = j0;
    if (!endsSentence(ws[j].text) && !pausesAfter(j))
      for (let e = j + 1; e < n && e <= j + 3 && ws[e].to - ws[j].to <= 0.8; e++)
        if (endsSentence(ws[e].text) && pausesAfter(e)) {
          j = e;
          break;
        }
    // where to cut in before word k, and out after word k: in the quiet beside it, a breath from its sound
    // never into the transcript's neighbour word, on the frame grid: the check reads the transcript's word times, so a
    // cut in a short quiet its words don't have lands inside a word for it (12-05: "for" at 99.12 s, the cut at 99.20 s)
    // and holding its own word whole by the transcript too (12-05: "Available" 171.84-172.24 s by its words, its sound
    // over by 172.0 s, the cut at 172.03 s: inside the word for the check)
    const fl = (t: number) => Math.floor(t * p.fps + 1e-6) / p.fps;
    const ce = (t: number) => Math.ceil(t * p.fps - 1e-6) / p.fps;
    const notBefore = (k: number, at: number) => r3(Math.max(Math.min(at, fl(ws0[k].from)), k > 0 ? ce(ws0[k - 1].to) : 0));
    const notAfter = (k: number, at: number) => r3(Math.min(Math.max(at, ce(ws0[k].to)), k + 1 < n ? fl(ws0[k + 1].from) : Infinity));
    const cutIn = (k: number) => {
      const g = gapAfter(k - 1);
      if (!g) return { at: notBefore(k, grid(seam(k - 1), 0, Infinity)), tight: true };
      const [lo, hi] = [g.from + 0.02, g.to - 0.03];
      return { at: notBefore(k, grid(Math.min(hi, Math.max(lo, g.to - p.lead)), lo, hi)), tight: false };
    };
    const cutOut = (k: number) => {
      const g = gapAfter(k);
      if (!g) return { at: notAfter(k, grid(seam(k), 0, Infinity)), tight: true };
      const [lo, hi] = [g.from + 0.02, g.to - 0.03];
      const keep = endsSentence(ws[k].text) ? p.sentence : p.tail;
      return { at: notAfter(k, grid(Math.min(hi, Math.max(lo, g.from + keep)), lo, hi)), tight: false };
    };
    // the words kept: fillers and false starts with quiet both sides come out
    const keep = new Array<boolean>(j - i + 1).fill(true);
    const quietBoth = (a: number, b: number) => (a === i || gapAfter(a - 1) !== null) && (b === j || gapAfter(b) !== null);
    if (!p.keepPauses) {
      for (let k = i; k <= j; k++) {
        if (FILLERS.has(norm(ws[k].text)) && j > i && quietBoth(k, k)) {
          keep[k - i] = false;
          trims.push({ kind: "filler", at: ws[k].from, seconds: r3(ws[k].to - ws[k].from), said: ws[k].text });
        }
      }
      for (let k = i; k <= j; k++)
        for (let m = 1; m <= 3 && k + 2 * m - 1 <= j; m++) {
          const same = Array.from({ length: m }, (_, q) => norm(ws[k + q].text) === norm(ws[k + m + q].text) && norm(ws[k + q].text) !== "").every(Boolean);
          if (same && keep[k - i] && quietBoth(k, k + m - 1)) {
            for (let q = 0; q < m; q++) keep[k + q - i] = false;
            trims.push({ kind: "false start", at: ws[k].from, seconds: r3(ws[k + m - 1].to - ws[k].from), said: ws.slice(k, k + m).map((w) => w.text).join(" ") });
            break;
          }
        }
    }
    // runs of kept words, split again at a long pause (shorter in the hook: the cut's first seconds)
    const runs: [number, number][] = [];
    const paused = new Map<number, Trim>(); // the pause after word k, cut down
    for (let k = i; k <= j; k++) {
      if (!keep[k - i]) continue;
      const last = runs[runs.length - 1];
      const cut = last && last[1] === k - 1 && !p.keepPauses ? long(k - 1, t + ws[k - 1].to - ws[i].from) : null;
      if (last && last[1] === k - 1 && !cut) last[1] = k;
      else {
        if (cut) paused.set(k - 1, cut);
        runs.push([k, k]);
      }
    }
    // a run under MIN_RUN of speech would flick by as a clip of its own (12-05: "Available", 0.47 s between two cut
    // pauses): it keeps a pause and joins its neighbour across the shorter one
    for (let r = 0; r < runs.length && runs.length > 1; r++) {
      const [a, b] = runs[r];
      if (ws[b].to - ws[a].from >= MIN_RUN) continue;
      const left = r > 0 && runs[r - 1][1] === a - 1 ? paused.get(a - 1) : undefined;
      const right = r + 1 < runs.length && runs[r + 1][0] === b + 1 ? paused.get(b) : undefined;
      if (!left && !right) continue;
      if (left && (!right || left.seconds <= right.seconds)) {
        runs[r - 1][1] = b;
        runs.splice(r, 1);
        paused.delete(a - 1);
        r = Math.max(-1, r - 2);
      } else {
        runs[r][1] = runs[r + 1][1];
        runs.splice(r + 1, 1);
        paused.delete(b);
        r -= 1;
      }
    }
    trims.push(...paused.values());
    for (const [a, b] of runs) {
      const ci = cutIn(a);
      const co = cutOut(b);
      if (co.at <= ci.at) continue;
      pieces.push({ words: [a, b], from: ci.at, to: co.at, line: ws0.slice(a, b + 1).map((w) => w.text).join(" "), ...(ci.tight || co.tight ? { tight: true } : {}) });
      t += co.at - ci.at;
    }
    /** the pause after word k is longer than the cut keeps there (`at`: where it falls in the edit) */
    function long(k: number, at: number): Trim | null {
      const g = gapAfter(k);
      if (!g || g.to - g.from <= (at < p.hook ? p.hookPause : p.pause)) return null;
      return { kind: "pause", at: r3(g.from), seconds: r3(g.to - g.from), said: `${ws[k].text} | ${ws[k + 1].text}` };
    }
  }
  // two lines that follow each other in the take with a short pause between are one clip: no cut where none is needed
  // (two cut points in a pause shorter than the breath they keep would play its middle twice)
  for (let k = pieces.length - 1; k > 0; k--) {
    const [a, b] = [pieces[k - 1], pieces[k]];
    const between = b.from - a.to;
    const inHook = pieces.slice(0, k).reduce((s, x) => s + x.to - x.from, start) < p.hook;
    if (b.words[0] === a.words[1] + 1 && between <= (inHook ? p.hookPause : p.pause) - p.lead - p.tail) {
      pieces.splice(k - 1, 2, { ...a, words: [a.words[0], b.words[1]], to: b.to, line: `${a.line} ${b.line}`, ...(a.tight || b.tight ? { tight: true } : {}) });
    }
  }
  // a pause made shorter: what was taken out of it is the pause less what the two cuts keep
  for (const x of trims) if (x.kind === "pause") x.seconds = r3(Math.max(0, x.seconds - p.lead - p.tail));
  return { pieces, trims };
}

/** Which words of a take each line is: found word for word in its transcript, in order, else where 70% of its words
 *  are said in a window its length (and a note says so), that window's ends trimmed of words the line doesn't have (a
 *  filler before it, the next line's first word after it). Words are compared as letters and digits, a word's digits
 *  apart from its letters ("about$1,200." is "about 1200"). [first, last] word of each line, in the take's words. */
export function linesIn(ws: { text: string }[], lines: string[]): { spans: [number, number][]; notes: string[] } {
  const parts = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, "").replace(/(\p{L})(\p{N})|(\p{N})(\p{L})/gu, "$1$3 $2$4").split(/\s+/).filter(Boolean);
  // the take's words as tokens, each with the word it's part of
  const toks: string[] = [];
  const owner: number[] = [];
  ws.forEach((w, k) => parts(w.text).forEach((t) => (toks.push(t), owner.push(k))));
  let from = 0;
  const spans: [number, number][] = [];
  const notes: string[] = [];
  lines.forEach((line, k) => {
    const want = parts(line);
    if (!want.length) throw new Error(`line ${k + 1} is empty`);
    const fits = (i: number) => want.every((t, o) => toks[i + o] === t);
    const close = () => {
      const n = want.length;
      if (n < 3 || toks.length < n) return undefined;
      const score = (i: number) => want.filter((t) => toks.slice(i, i + n).includes(t)).length;
      let best = 0;
      for (let i = 1; i <= toks.length - n; i++) {
        const [s, b] = [score(i), score(best)];
        if (s > b || (s === b && Math.abs(i - from) < Math.abs(best - from))) best = i;
      }
      return score(best) * 10 >= n * 7 ? best : undefined;
    };
    let exact: number | undefined;
    for (let i = from; i < toks.length && exact === undefined; i++) if (fits(i)) exact = i;
    for (let i = 0; i < toks.length && exact === undefined; i++) if (fits(i)) exact = i;
    let i = exact ?? close();
    if (i === undefined) {
      const near = toks.flatMap((t, n) => (t === want[0] ? [ws.slice(owner[n], owner[n] + 10).map((w) => w.text).join(" ")] : [])).slice(0, 3);
      throw new Error(`line ${k + 1} isn't in the transcript word for word: "${line}"; it says near there: ${near.length ? near.join(" | ") : "(no match for its first word)"}`);
    }
    let j = Math.min(i + want.length - 1, toks.length - 1);
    if (exact === undefined) {
      while (i < j && !want.includes(toks[i])) i++;
      while (j > i && !want.includes(toks[j])) j--;
    }
    const [a, b] = [owner[i], owner[j]];
    if (exact === undefined) notes.push(`line ${k + 1} isn't said word for word; cut where the take says "${ws.slice(a, b + 1).map((w) => w.text).join(" ")}"`);
    from = j + 1;
    spans.push([a, b]);
  });
  return { spans, notes };
}

/** a clip as cuts.ts holds it */
export type Clip = { take: string; file: string; from: number; to: number; line: string; kind?: "video" | "audio"; gainDb?: number; jump?: boolean };

/** each clip that follows another of the same take with its time skipped (forward or back): jump, so the edit reframes it
 *  (a punch-in, every other one, or a cutaway over the join); the rest lose the mark */
export function markJumps<C extends Clip>(clips: C[], fps = 30): C[] {
  return clips.map((c, k) => {
    const prev = clips[k - 1];
    const { jump: _, ...rest } = c;
    const jump = !!prev && prev.file === c.file && Math.abs(c.from - prev.to) > 1.5 / fps;
    return (jump ? { ...rest, jump: true } : rest) as C;
  });
}

/** the gainDb that brings each voice clip's speech to the clips' median, 1 dB or more off it, within +-MOST_GAIN dB.
 *  A level is measured only on MEASURE s of speech or more (one word's level is mostly its edges); a shorter clip takes
 *  the gain of the nearest measured clip of its own take, so one take never jumps in level at a join (12-05: a 0.47 s
 *  "Available" was given +12 dB between two clips at 0). `levelOf` gives a clip's speech level and its seconds of words. */
export function evenLevels<C extends Clip>(clips: C[], levelOf: (c: C) => { db: number; seconds: number } | null): C[] {
  const lv = clips.map((c) => {
    const x = c.to - c.from >= 0.4 ? levelOf(c) : null;
    return x && x.db > -90 && x.seconds >= MEASURE ? x.db : null;
  });
  const known = lv.filter((x): x is number => x !== null);
  if (known.length < 2) return clips;
  const mid = pct(known, 0.5);
  const gain = (k: number) => Math.max(-MOST_GAIN, Math.min(MOST_GAIN, Math.round((mid - (lv[k] as number)) * 2) / 2));
  return clips.map((c, k) => {
    const { gainDb: _, ...rest } = c;
    let g: number | null = lv[k] !== null ? gain(k) : null;
    if (g === null) {
      // the nearest measured clip of the same take, either side
      for (let d = 1; d < clips.length && g === null; d++)
        for (const q of [k - d, k + d]) if (q >= 0 && q < clips.length && lv[q] !== null && clips[q].file === c.file && g === null) g = gain(q);
    }
    if (g === null) return c;
    return (Math.abs(g) >= 1 ? { ...rest, gainDb: g } : rest) as C;
  });
}

/** the level every 10 ms of 16-bit PCM samples */
export function levelsOf(pcm: Int16Array, rate = 16000): number[] {
  const hop = Math.round(rate / 100);
  const out: number[] = [];
  for (let s = 0; s + hop <= pcm.length; s += hop) {
    let e = 0;
    for (let k = s; k < s + hop; k++) e += (pcm[k] / 32768) ** 2;
    out.push(Math.round(10 * Math.log10(e / hop + 1e-10) * 10) / 10);
  }
  return out;
}

/** a mono 16-bit WAV's samples and rate (`beiming-raea media audio --mono` writes one) */
export function wavSamples(buf: Uint8Array): { pcm: Int16Array; rate: number } {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let rate = 16000;
  for (let o = 12; o + 8 <= buf.length; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === "fmt ") {
      if (v.getUint16(o + 10, true) !== 1 || v.getUint16(o + 22, true) !== 16) throw new Error("not mono 16-bit PCM");
      rate = v.getUint32(o + 12, true);
    }
    if (id === "data") {
      const n = Math.floor(Math.min(size, buf.length - o - 8) / 2);
      const copy = buf.slice(o + 8, o + 8 + n * 2);
      return { pcm: new Int16Array(copy.buffer, copy.byteOffset, n), rate };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error("a WAV with no data");
}
