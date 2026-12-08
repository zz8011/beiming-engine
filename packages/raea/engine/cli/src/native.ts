// The agent shell's own verbs (init ...) on the native `beiming-raea`, which runs this file on its JavaScriptCore with Node's core
// (runtime/react/src/scene.rs shell(), beiming_raea_native::js::run_node), so each verb has one source: this package's handler.
// The host's ops it needs are answered here, one more with each verb ported (docs/agent-surfaces.md); the rest refuse.
//
//   native.ts BEIMING_RAEA VERB ARGS...    BEIMING_RAEA: the native beiming-raea's path, for the engine's own verbs
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname } from "node:path";
import { brandKit, pixelsOf } from "./brand";
import { readSite, stylesOf } from "./scrape";
import { wordsOf } from "./heard";
import { evenLevels, markJumps, speechOf, toSound, type PaceOptions } from "./pace";
import { timing } from "./cutplan";
import { harness, library, show, task } from "./app";
import { fromCwd } from "./show";
import { clothesHost } from "./wardrobe";
import { componentsHost } from "./catalog";
import { beiming_raeaHandler, type Engine, type Host } from "./index";

const [beiming_raea, ...args] = process.argv.slice(2);
const cwd = process.cwd();
const at = (p: string) => fromCwd(cwd, p);

/** The project's shape: its cut's (cuts.json's edit), else a 1080x1920 vertical at 30 fps */
function shape() {
  const file = at("cuts.json");
  const edit = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { edit?: { width?: number; height?: number; fps?: number } }).edit : undefined;
  return edit?.width && edit.height && edit.fps ? { width: edit.width, height: edit.height, fps: edit.fps } : { width: 1080, height: 1920, fps: 30 };
}

/** The engine's own verb run for its effect (`beiming-raea media still ...`); its answer, or why it refused */
function engineRun(a: string[]): string {
  const r = spawnSync(beiming_raea, a, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`beiming-raea ${a.join(" ")}: ${(r.stdout + r.stderr).trim()}`);
  return r.stdout;
}

/** The engine's own answer as JSON (`beiming-raea media probe|cuts ...`) */
const engineJson = (a: string[]): any => JSON.parse(engineRun(a));

const VIDEO = ["mp4", "mov", "m4v", "mkv", "webm"];
/** a take with sound alone (a voice recording, a bed): cut on its words as a video is, played as <Audio> (#89) */
const AUDIO = ["wav", "mp3", "m4a", "aac", "flac", "aif", "aiff", "ogg", "opus"];
const extOf = (f: string) => extname(f).slice(1).toLowerCase();
const isAudio = (f: string) => AUDIO.includes(extOf(f));

/** Every take under media/ and footage/ (not footage/originals/, which the render reads in its light copies' place): its
 *  path from the project's root */
function takes(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of existsSync(at(dir)) ? readdirSync(at(dir), { withFileTypes: true }) : []) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (p !== "footage/originals") walk(p);
      } else if (VIDEO.includes(extOf(e.name)) || AUDIO.includes(extOf(e.name))) out.push(p);
    }
  };
  // media/ is a project's own; footage/ is what beiming-raea cloud fetched (its light copies: originals/ follow on their own)
  walk("media");
  walk("footage");
  return out.sort();
}

/** A take named by its path (with or without its extension), file name, stem or folder */
function takeOf(name: string): string {
  const t = name.trim().replace(/^\.?\//, "");
  const all = takes();
  const bare = (p: string) => p.slice(0, p.length - extname(p).length);
  const found = all.find((p) => p === t || bare(p) === t) ?? all.find((p) => basename(p) === t || basename(bare(p)) === t || p.endsWith(`/${t}`) || p.includes(`${t}/`));
  if (!found) throw new Error(`no take "${name}" under media/ or footage/ (${all.join(", ") || "none"})`);
  return found;
}

type Word = { text: string; from: number; to: number };

/** A take's transcript: its words.json (TAKE.words.json, or words.json in its folder), [{text, start_ms, end_ms}] */
function wordsFile(take: string): string {
  const own = at(`${take.slice(0, take.length - extname(take).length)}.words.json`);
  const folder = at(`${dirname(take)}/words.json`);
  return existsSync(own) || !existsSync(folder) ? own : folder;
}

/** A take's words in its own seconds; with `hear`, a take with no transcript is transcribed first (parakeet-mlx, local),
 *  into TAKE.words.json, kept */
function words(take: string, hear = false): Word[] {
  const file = wordsFile(take);
  if (!existsSync(file)) {
    if (!hear) return [];
    hearTake(take, file);
  }
  return (JSON.parse(readFileSync(file, "utf8")) as { text: string; start_ms: number; end_ms: number }[])
    .filter((w) => w.text?.trim())
    .map((w) => ({ text: w.text.trim(), from: w.start_ms / 1000, to: w.end_ms / 1000 }));
}

/** A tool a clean Mac lacks, found or installed once by beiming-raea's tools/ensure.sh (docs/app.feature AP6), which sits in
 *  share/beiming-raea/tools beside a release's bin/beiming-raea, or in the tree a built beiming-raea is in; the bare name if there's none */
function ensure(name: string): string {
  const real = realpathSync(beiming_raea);
  const script = [`${dirname(real)}/../share/beiming-raea/tools/ensure.sh`, `${dirname(real)}/../../tools/ensure.sh`].find(existsSync);
  if (!script) return name;
  const r = spawnSync("bash", [script, name], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : name;
}

function hearTake(take: string, out: string) {
  // parakeet-mlx is Apple silicon's (MLX); elsewhere beiming-raea has no transcriber yet, so the two ways that work there
  if (process.platform !== "darwin")
    throw new Error(`cutting ${take} by its words needs its transcript, and beiming-raea transcribes only on a Mac so far: give it one as ${basename(out)} ([{ "text", "start_ms", "end_ms" }], beside it), or cut it by time: --at A-B`);
  const dir = mkdtempSync(`${tmpdir()}/beiming-raea-hear-`);
  try {
    const wav = `${dir}/take.wav`;
    const a = spawnSync(beiming_raea, ["media", "audio", at(take), "--rate", "16000", "--mono", "-o", wav], { encoding: "utf8" });
    if (a.status !== 0) throw new Error(`no sound to transcribe in ${take}: ${(a.stdout + a.stderr).trim()}`);
    const p = spawnSync(ensure("parakeet-mlx"), [wav, "--output-format", "json", "--output-dir", dir], { encoding: "utf8" });
    if (p.status !== 0) throw new Error(`transcribing ${take} needs parakeet-mlx (tools/ensure.sh installs it: ${(p.stderr ?? "").trim().split("\n").pop()}), or cut it by time: --at A-B`);
    const heard = JSON.parse(readFileSync(`${dir}/take.json`, "utf8")) as { sentences: { tokens: { text: string; start: number; end: number }[] }[] };
    const ws = heard.sentences.flatMap((s) => wordsOf(s.tokens)).map((w) => ({ text: w.text, start_ms: Math.round(w.start * 1000), end_ms: Math.round(w.end * 1000) }));
    writeFileSync(out, JSON.stringify(ws) + "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// how each line is timed (cutplan.ts): the light copy, the take's jump cuts and sound level, pace.ts
const { cutPlan, takeLevels } = timing({ at, engineRun, engineJson, isAudio });

/** A clip's length in the edit's frames: cuts.ts's `frames` */
const framesOf = (from: number, to: number, fps: number) => Math.max(1, Math.round((to - from) * fps));
const ms = (s: number) => Math.round(s * 1000) / 1000;

type Clip = { take: string; file: string; from: number; to: number; line: string; kind?: "video" | "audio"; gainDb?: number; jump?: boolean };
/** a cutaway: a picture laid over the join after clip `after` (its index in the cut), `l` seconds over that clip's end
 *  (its sound runs on under it: an L cut) and `j` over the next one's start (whose sound starts under it: a J cut) */
type Cutaway = Clip & { after: number; l: number; j: number };

/** how `beiming-raea cut` is asked to cut */
type CutAsk = { take: string; lines: string[]; spans: number[][]; keep: Clip[]; cutaways?: Cutaway[]; cutaway?: boolean; j?: number; breath?: number; keepPauses?: boolean; gain?: boolean };

/** A take's words with their edges on their sound (pace.ts toSound): for the timeline's words, and a clip's level */
function heardWords(file: string): Word[] {
  return toSound(words(file), takeLevels(file));
}

/** `beiming-raea cut`'s host step: the clips for the lines (or --at spans) paced (pace.ts), their levels evened and jump cuts
 *  marked, the words in the edit's frames, and what was cut */
function cut(a: CutAsk) {
  const file = takeOf(a.take);
  if (!a.lines.length && !a.spans.length) throw new Error(`cut needs lines ("what's said") or spans (--at A-B, in the take's seconds)`);
  const edit = shape();
  const stem = basename(file, extname(file));
  const kind = isAudio(file) ? "audio" as const : "video" as const;
  let clips: Clip[] = [...a.keep];
  const cutaways: Cutaway[] = [...(a.cutaways ?? [])];
  const seconds = (cs: Clip[]) => cs.reduce((n, c) => n + framesOf(c.from, c.to, edit.fps), 0) / edit.fps;
  // the breath kept at a join: 40% before a line's first sound, 60% after its last
  const b = a.breath;
  const o: PaceOptions = { fps: edit.fps, keepPauses: a.keepPauses, ...(b !== undefined ? { lead: b * 0.4, tail: b * 0.6, sentence: b * 0.6 + 0.08 } : {}) };
  const notes: string[] = [];
  let trims: Trim[] = [];
  let before = 0;
  if (a.lines.length) {
    const r = cutPlan(file, words(file, true), a.lines, o, seconds(clips));
    notes.push(...r.notes);
    trims = r.trims;
    // what the lines would have run to cut as said, from each one's first word to its last
    const ws = heardWords(file);
    before = linesIn(ws, a.lines).spans.reduce((n, [i, j]) => n + ws[j].to - ws[i].from + 0.4, 0);
    for (const p of r.pieces) {
      clips.push({ take: stem, file, from: ms(p.from), to: ms(p.to), line: p.line, kind });
      if (p.tight) notes.push(`"${p.line.slice(0, 40)}" has no pause at one end (its words run on): that end is cut between two words; look at it`);
    }
  }
  const { dur } = probeOf(file);
  for (const [s, e] of a.spans) {
    const [from, to] = [Math.max(s, 0), dur > 0 ? Math.min(e, dur) : e];
    if (!(to > from)) throw new Error(`the span ${s}-${e} is outside ${file} (${dur.toFixed(1)} s)`);
    if (a.cutaway) {
      const k = clips.length - 1;
      if (k < 0) throw new Error("a cutaway is laid over the cut's clips: cut a line first, then the cutaway with --append");
      const j = Math.min(Math.max(a.j ?? 0, 0), to - from);
      const l = ms(to - from - j);
      if (l > clips[k].to - clips[k].from) throw new Error(`the cutaway runs ${l.toFixed(2)} s over the last clip's end, and it's ${(clips[k].to - clips[k].from).toFixed(2)} s long: give it less, or --j to put some over the next line`);
      cutaways.push({ take: stem, file, from: ms(from), to: ms(to), line: "", kind: "video", after: k, l, j: ms(j) });
      continue;
    }
    const line = heardWords(file).filter((w) => w.from >= from - 0.02 && w.to <= to + 0.08).map((w) => w.text).join(" ");
    clips.push({ take: stem, file, from: ms(from), to: ms(to), line, kind });
  }
  // a jump cut is hidden by a cutaway over its join; the rest are marked for the edit to reframe
  clips = markJumps(clips, edit.fps).map((c, k) => (c.jump && cutaways.some((x) => x.after === k - 1) ? (({ jump: _, ...r }) => r)(c) : c));
  if (a.gain !== false)
    clips = evenLevels(clips, (c) => {
      const inside = heardWords(c.file).filter((w) => w.to > c.from && w.from < c.to).map((w) => ({ ...w, from: Math.max(w.from, c.from), to: Math.min(w.to, c.to) }));
      return inside.length ? { db: speechOf(takeLevels(c.file), inside), seconds: inside.reduce((n, w) => n + w.to - w.from, 0) } : null;
    });
  // the words in the edit's frames, for captions (useWords()): each word that sounds inside its clip
  let t = 0;
  const timeline: { text: string; from: number; to: number }[] = [];
  const said: string[] = [];
  clips.forEach((c, k) => {
    const n = framesOf(c.from, c.to, edit.fps);
    const f = (s: number) => t + Math.round((s - c.from) * edit.fps);
    for (const w of heardWords(c.file)) if ((w.from + w.to) / 2 >= c.from && (w.from + w.to) / 2 <= c.to) timeline.push({ text: w.text, from: Math.max(f(w.from), t), to: Math.max(Math.min(f(w.to), t + n), Math.max(f(w.from), t) + 1) });
    const marks = [c.jump ? "jump" : "", c.gainDb ? `${c.gainDb > 0 ? "+" : ""}${c.gainDb} dB` : ""].filter(Boolean).join(", ");
    said.push(`${String(k + 1).padStart(2)}  ${(t / edit.fps).toFixed(2).padStart(5)}-${((t + n) / edit.fps).toFixed(2).padStart(5)} s  ${c.take}  "${c.line}"${marks ? `  (${marks})` : ""}`);
    t += n;
  });
  for (const x of cutaways) said.push(`    cutaway ${x.take} ${x.from.toFixed(2)}-${x.to.toFixed(2)} s over the join after clip ${x.after + 1}: ${x.l.toFixed(2)} s before it${x.j ? `, ${x.j.toFixed(2)} s after` : ""}`);
  const cutOut = trims.filter((x) => x.kind !== "pause");
  const pauses = trims.filter((x) => x.kind === "pause");
  const paced = [
    pauses.length ? `${pauses.length} long pause${pauses.length === 1 ? "" : "s"} cut to a breath (${pauses.reduce((n, x) => n + x.seconds, 0).toFixed(1)} s out)` : "",
    ...cutOut.map((x) => `${x.kind} "${x.said}" at ${x.at.toFixed(2)} s out`),
  ].filter(Boolean);
  const head = `cuts.ts: ${clips.length} clips, ${(t / edit.fps).toFixed(1)} s (${t} frames at ${edit.fps} fps)${before ? `; the lines as said ran ${before.toFixed(1)} s` : ""}; words.json for captions`;
  const tail = [
    ...(paced.length ? [`paced: ${paced.join("; ")} (--keep-pauses keeps them)`] : []),
    ...(clips.some((c) => c.jump) ? ["jump: a clip marked jump follows the same take with its time skipped: reframe it (punchIn(i) in cuts.ts), or lay a cutaway over the join"] : []),
  ];
  return { edit, cuts: clips, cutaways, words: timeline, perception: perception(edit, clips), said: [head, ...said, ...tail, ...notes.map((n) => `note: ${n}`)].join("\n") };
}

/** beiming-raea-perceive, as `beiming-raea song` finds it (beiming-raea-io-assets perceive_bin): $BEIMING_RAEA_PERCEIVE, else beside beiming-raea, else on PATH */
function perceive(): string {
  // beiming-raea's path (a bare name, as a test may pass, is found on PATH)
  const self = beiming_raea.includes("/") ? beiming_raea : (process.env.PATH ?? "").split(delimiter).map((d) => `${d}/${beiming_raea}`).find((p) => existsSync(p)) ?? beiming_raea;
  // beiming-raea-perceive.exe on Windows (#43)
  const name = process.platform === "win32" ? "beiming-raea-perceive.exe" : "beiming-raea-perceive";
  const beside = existsSync(self) ? `${dirname(realpathSync(self))}/${name}` : "";
  return process.env.BEIMING_RAEA_PERCEIVE || (existsSync(beside) ? beside : name);
}

/** `beiming-raea frame`'s host step: how a take fits the edit's shape, from where its face is at a moment (beiming-raea-perceive's
 *  layout of one still): a talking take (FaceFrame), a screen wider than the edit (ScreenFit), or a plain cover */
type Box = { x: number; y: number; w: number; h: number };

/** Where the face is in a take at a moment, as shares of its picture (beiming-raea-perceive's layout of a still), if there's one */
function faceAt(file: string, t: number): Box | undefined {
  const dir = mkdtempSync(`${tmpdir()}/beiming-raea-face-`);
  try {
    const still = `${dir}/still.jpg`;
    engineRun(["media", "still", at(file), "--at", t.toFixed(2), "-o", still]);
    const r = spawnSync(perceive(), ["see-layout", still], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`finding the face needs beiming-raea-perceive (beside beiming-raea; BEIMING_RAEA_PERCEIVE names another): ${(r.stderr || r.error?.message || "").trim()}`);
    const zones = (JSON.parse(r.stdout.split("\n")[0] || "{}").layout?.zones ?? []) as { face?: Box }[];
    return zones.find((z) => z.face)?.face;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The take's length and picture size (beiming-raea media probe) */
function probeOf(file: string): { dur: number; sw: number; sh: number } {
  const p = engineJson(["media", "probe", at(file)]);
  return { dur: (p.duration as number) || 0, sw: (p.video?.width as number) || 0, sh: (p.video?.height as number) || 0 };
}

/** perception.json for the clips (what <Region> and the checks place parts by): for each clip, keyed by its first frame,
 *  the face at its middle mapped through the edit's centred cover crop into the edit's pixels, and the safe band (220 px
 *  under the top, 420 over the bottom at 1920 high). A take beiming-raea-perceive can't read gets the band alone. */
function perception(edit: { width: number; height: number; fps: number }, clips: Clip[]) {
  const k = edit.height / 1920;
  const safe = { top: Math.round(220 * k), bottom: Math.round(edit.height - 420 * k) };
  const seen = new Map<string, Box | undefined>();
  const out: Record<string, { safe: typeof safe; face?: Box }> = {};
  let t = 0;
  for (const c of clips) {
    const mid = (c.from + c.to) / 2;
    const key = `${c.file}|${Math.floor(mid * 10)}`;
    // a sound-only clip has no face to find: the band alone
    if (!seen.has(key) && (c.kind === "audio" || isAudio(c.file))) seen.set(key, undefined);
    if (!seen.has(key)) {
      let face: Box | undefined;
      try {
        const f = faceAt(c.file, mid);
        const { sw, sh } = probeOf(c.file);
        if (f && sw && sh) {
          const s = Math.max(edit.width / sw, edit.height / sh);
          const [ox, oy] = [(edit.width - sw * s) / 2, (edit.height - sh * s) / 2];
          face = { x: Math.round(f.x * sw * s + ox), y: Math.round(f.y * sh * s + oy), w: Math.round(f.w * sw * s), h: Math.round(f.h * sh * s) };
        }
      } catch {
        face = undefined;
      }
      seen.set(key, face);
    }
    const face = seen.get(key);
    out[String(t)] = face ? { safe, face } : { safe };
    t += framesOf(c.from, c.to, edit.fps);
  }
  return out;
}

function frame(a: { take: string; at?: number }): string {
  const file = takeOf(a.take);
  const { dur, sw, sh } = probeOf(file);
  const t = Math.min(Math.max(a.at ?? dur / 2, 0), Math.max(dur - 0.1, 0));
  const edit = shape();
  const face = faceAt(file, t);
  const [aspect, editAspect] = [sw / Math.max(sh, 1), edit.width / edit.height];
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const lines = [`${file} at ${t.toFixed(1)} s: ${sw}x${sh} (${aspect.toFixed(2)}:1); the edit is ${edit.width}x${edit.height}`];
  if (face)
    lines.push(`a face at x ${pct(face.x + face.w / 2)} y ${pct(face.y + face.h / 2)}, ${pct(face.h)} of the height: a talking take. <FaceFrame src={...} /> (beiming-raea make component add face-frame) finds the face and keeps it framed for the edit's shape as it moves; punchIn={1.15} to tighten on a key line`);
  else if (aspect > editAspect * 1.3)
    lines.push(`no face, and wider than the edit: a cover crop keeps only the middle ${pct(editAspect / aspect)} of its width. <ScreenFit src={...} aspect={${aspect.toFixed(3)}} /> (beiming-raea make component add screen-fit) shows it whole, with room above and below for a headline and captions`);
  else lines.push(`no face here: it fills the frame as it is (a <Video> with objectFit "cover"); try another --at if a person should be in it`);
  return lines.join("\n");
}

/** `beiming-raea bug`'s report (bug.ts) to beiming-raea's server, with beiming-raea's version and the OS added; BEIMING_RAEA_API names the server
 *  (https://beiming-raea.io, where beiming-raea's server takes reports). No account: the server takes a report from anyone. */
function bug(a: { report: Record<string, unknown>; dry?: boolean }) {
  const version = (spawnSync(beiming_raea, ["--version"], { encoding: "utf8" }).stdout ?? "").trim().split(/\s+/).pop() || undefined;
  const mac = process.platform === "darwin" ? (spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout ?? "").trim() : "";
  const sent = { ...a.report, beiming_raea: version, os: mac ? `macOS ${mac}` : `${process.platform} ${process.arch}` };
  if (a.dry) return { sent };
  const api = (process.env.BEIMING_RAEA_API ?? "https://beiming-raea.io").replace(/\/$/, "");
  const r = spawnSync("curl", ["-sS", "--max-time", "20", "-X", "POST", "-H", "content-type: application/json", "--data-binary", "@-", "-w", "\n%{http_code}", `${api}/v1/bugs/agent`], { input: JSON.stringify(sent), encoding: "utf8" });
  const text = r.stdout ?? "";
  const cut = text.lastIndexOf("\n");
  const status = Number(text.slice(cut + 1)) || 0;
  let answer: { id?: string; count?: number; known?: boolean; message?: string } = {};
  try {
    answer = JSON.parse(text.slice(0, cut));
  } catch {
    answer = { message: (r.stderr ?? "").trim() || text.slice(0, 200) };
  }
  return { ...answer, status, sent };
}

/** One request by curl (the host steps are synchronous): its body and where it ended up, or why it failed */
function curl(url: string, o: { out?: string; secs?: number } = {}): { body: string; url: string } {
  // a browser's agent: some sites send a bare page, or none, to anything else
  const a = ["-sS", "-L", "--compressed", "--max-time", String(o.secs ?? 30), "-w", "\n%{http_code} %{url_effective}", "-A", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"];
  if (o.out) a.push("-o", o.out);
  const r = spawnSync("curl", [...a, url], { encoding: "utf8", maxBuffer: 64 << 20 });
  const text = r.stdout ?? "";
  const cut = text.lastIndexOf("\n");
  const [body, tail] = [text.slice(0, cut), text.slice(cut + 1)];
  const [code, final] = [Number(tail.split(" ")[0]), tail.slice(tail.indexOf(" ") + 1)];
  if (r.status !== 0 || !(code >= 200 && code < 300)) throw Object.assign(new Error(`${url}: ${code || r.stderr.trim()} ${body.slice(0, 200)}`), { code });
  return { body, url: final || url };
}

/** A logo's size: an SVG's viewBox or width/height, a raster's pixels from its header (else, on a Mac, by sips) */
function sizeOf(file: string): { width?: number; height?: number } {
  if (file.endsWith(".svg")) {
    const head = readFileSync(file, "utf8").slice(0, 2000);
    const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(head);
    return vb ? { width: Math.round(+vb[1]), height: Math.round(+vb[2]) } : {};
  }
  const own = pixelsOf(readFileSync(file));
  if (own || process.platform !== "darwin") return own ?? {};
  const r = spawnSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { encoding: "utf8" });
  const n = (k: string) => Number(new RegExp(`${k}: (\\d+)`).exec(r.stdout ?? "")?.[1]) || undefined;
  return { width: n("pixelWidth"), height: n("pixelHeight") };
}

/** `beiming-raea brand DOMAIN|URL`: the brand's website read on this machine (scrape.ts: its HTML and CSS, no beiming-raea API), its
 *  logos saved in media/brand/ and the kit written (brand.ts: BRAND.md, brand/brand.json, brand/brand.css,
 *  brand/styleguide.json). What a plain fetch couldn't see is said, and a kit with nothing in it refuses. */
function brand(a: { brand: string }): string {
  const q = a.brand.trim();
  if (!/[.:]/.test(q)) throw new Error(`beiming-raea brand: give the brand's website (its domain or URL, e.g. ${q.toLowerCase().replace(/\s+/g, "")}.com); beiming-raea reads the site itself`);
  const page = curl(/^https?:\/\//.test(q) ? q : `https://${q}`);
  const { links, inline } = stylesOf(page.body, page.url);
  const sheets = [...inline];
  for (const l of links.slice(0, 16)) {
    try {
      const sheet = curl(l);
      sheets.push(sheet.body);
      // one level of @import (a theme's tokens are often a sheet of their own)
      for (const m of sheet.body.matchAll(/@import\s+(?:url\()?["']?([^"')\s;]+)/g))
        if (!/fonts\.googleapis/.test(m[1])) sheets.push(curl(new URL(m[1], sheet.url).href).body);
    } catch {
      // a sheet the CDN won't give is left out
    }
  }
  const site = readSite(page.body, sheets, page.url);
  const d = site.brand.domain;
  mkdirSync(at("media/brand"), { recursive: true });
  const logos: { file: string; type?: string; mode?: string; width?: number; height?: number }[] = [];
  for (const l of site.logos) {
    const ext = l.svg ? "svg" : (/\.(svg|png|jpe?g|webp|ico|gif)$/i.exec(l.url.split(/[?#]/)[0])?.[1] ?? "png").toLowerCase();
    const file = `media/brand/${d}-${l.type}${logos.some((x) => x.type === l.type) ? `-${logos.length + 1}` : ""}.${ext}`;
    try {
      if (l.svg) writeFileSync(at(file), l.svg.includes("xmlns") ? l.svg : l.svg.replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"'));
      else curl(l.url, { out: at(file) });
      logos.push({ file, type: l.type, ...sizeOf(at(file)) });
    } catch {
      // a logo the site won't give is left out, not guessed
    }
  }
  const kit = brandKit({ brand: site.brand, styleguide: site.styleguide, logos, thin: site.thin });
  for (const [f, text] of Object.entries(kit.files)) {
    mkdirSync(dirname(at(f)), { recursive: true });
    writeFileSync(at(f), text);
  }
  if (!site.styleguide)
    throw new Error(`beiming-raea brand: ${page.url} gave no colours or faces to a plain fetch (${site.thin.join("; ")}). BRAND.md says what to do: open the site in your browser tool, read the live page's computed styles, and write brand/brand.css and brand/brand.json yourself`);
  return kit.said;
}

const host: Host = (op, a) => {
  switch (op) {
    case "shape":
      return shape();
    case "words": {
      const { file, out } = a as { file: string; out?: string };
      const dest = out ? at(out) : at(`${file.slice(0, file.length - extname(file).length)}.words.json`);
      hearTake(file, dest);
      return `${basename(dest)}: ${(JSON.parse(readFileSync(dest, "utf8")) as unknown[]).length} words`;
    }
    case "frame":
      return frame(a as Parameters<typeof frame>[0]);
    case "cut":
      return cut(a as Parameters<typeof cut>[0]);
    case "brand":
      return brand(a as Parameters<typeof brand>[0]);
    case "library":
      return library(a);
    case "show":
      return show(a);
    case "playable":
      return playable(a as { file: string });
    case "clothes":
      return clothesHost(beiming_raea, cwd, process.env, a);
    case "components":
      return componentsHost(beiming_raea, process.env, a);
    case "bug":
      return bug(a as { report: Record<string, unknown>; dry?: boolean });
    case "harness":
      return harness();
    case "task":
      return task(a);
    default:
      throw new Error(`beiming-raea: this step (${op}) isn't in the native beiming-raea yet`);
  }
};

const engine: Engine = async (a) => {
  const r = spawnSync(beiming_raea, a, { cwd, encoding: "utf8" });
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
};

const fs = {
  exists: async (p: string) => existsSync(p),
  readFile: async (p: string) => readFileSync(p, "utf8"),
  writeFile: async (p: string, data: string) => writeFileSync(p, data),
  mkdir: async (p: string, o?: { recursive?: boolean }) => void mkdirSync(p, o),
};

const r = await beiming_raeaHandler(host, engine)(args, { cwd, fs });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.exitCode;

/** `beiming-raea show GAME.tsx --playable` (show.ts): the game's preview page, exported by `beiming-raea playable` into a folder of its
 *  own (the show copies it into the app's media) */
function playable(a: { file: string }): { page: string } {
  const out = mkdtempSync(`${tmpdir()}/beiming-raea-playable-`);
  const r = spawnSync(beiming_raea, ["playable", a.file, "-o", out, "--networks", "preview"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`beiming-raea playable refused ${basename(a.file)}: ${`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().slice(0, 1200)}`);
  const page = readdirSync(out).find((f) => f.endsWith("-preview.html"));
  if (!page) throw new Error(`beiming-raea playable made no preview page for ${basename(a.file)}`);
  return { page: `${out}/${page}` };
}

