// A playable's sound (docs/playables.feature PA6): what the game's page holds each frame, played through Web Audio once
// the person has touched the ad (networks keep sound off until then, and a browser won't start it before a gesture).
// The page says it as the native renderer reads it: each <Audio> an <audio> element with its src, its source time,
// volume, rate and loop (sdk/video media.tsx), and a beiming-raea/tone graph and the events due this frame as
// <audio data-tone-graph> and <audio data-tone-evs> (sdk/audio tone/composition.tsx), which the export bundles a Tone.js
// player for (tone.ts) only when the game has them. An imported file is in the page already (a data URL); a generated
// one (asset:sao/..., asset:tokensynth/...) was made at export and is in __beiming_raeaSounds by its src.

/** One beiming-raea/tone event as the page writes it (sdk/audio tone/core.ts Ev) */
export type ToneEv = { k: string; n: number; t: number; e: string; f?: number[]; d?: number; v?: number; o?: number; p?: string; val?: number; ramp?: number; curve?: string };

/** What plays a beiming-raea/tone graph (tone.ts): on its own context, which media share */
export interface TonePlayer {
  context: AudioContext;
  /** The graph as the page writes it, again whenever it changes */
  graph(json: string): void;
  /** One event, at an AudioContext time */
  play(ev: ToneEv, when: number): void;
  /** Called in the first gesture: the context started */
  unlock(): void;
}

export type MakeTone = (decode: (src: string) => Promise<AudioBuffer | null>) => TonePlayer;

export interface Sound {
  /** The page as just drawn, at the game's time in seconds */
  frame(page: HTMLElement, seconds: number): void;
  /** The first touch: sound may start */
  unlock(): void;
  /** The ad shown or hidden */
  visible(on: boolean): void;
  /** The game over: everything fades */
  end(): void;
}

export type MakeSound = () => Sound;

/** What played, for tools/check.ts to read back: beiming-raea/tone events, clips started, files decoded and not */
export type SoundStats = { events: number; clips: number; decoded: number; failed: number };

const sounds = (): Record<string, string> => (globalThis as { __beiming_raeaSounds?: Record<string, string> }).__beiming_raeaSounds ?? {};

/** A data URL's bytes */
function bytes(url: string): ArrayBuffer | null {
  const at = url.indexOf(",");
  if (!url.startsWith("data:") || at < 0) return null;
  const body = url.slice(at + 1);
  if (!url.slice(0, at).endsWith(";base64")) return new TextEncoder().encode(decodeURIComponent(body)).buffer as ArrayBuffer;
  const s = atob(body);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}

/** One <Audio> playing: its source, its gain, and where it was asked to be */
type Voice = { src: AudioBufferSourceNode | null; gain: GainNode; at: number; asked: number; started: boolean };

/** The page's sound, its beiming-raea/tone graph played by `makeTone` when the export bundled one */
export function sound(makeTone?: MakeTone): MakeSound {
  return () => {
    // the page's <audio> elements describe sound for this player: the browser never loads them (an asset:... src isn't
    // a URL it can, and a data URL would be decoded twice)
    const make = document.createElement.bind(document);
    document.createElement = ((tag: string, o?: ElementCreationOptions) => {
      const el = make(tag, o);
      if (tag.toLowerCase() === "audio") (el as HTMLAudioElement).preload = "none";
      return el;
    }) as typeof document.createElement;
    const stats: SoundStats = ((globalThis as { __beiming_raeaSound?: SoundStats }).__beiming_raeaSound = { events: 0, clips: 0, decoded: 0, failed: 0 });
    const buffers = new Map<string, Promise<AudioBuffer | null>>();
    let ctx: AudioContext | null = null;
    const decode = (src: string): Promise<AudioBuffer | null> => {
      let b = buffers.get(src);
      if (!b) {
        const data = bytes(src.startsWith("data:") ? src : (sounds()[src] ?? ""));
        b =
          data && ctx
            ? ctx.decodeAudioData(data).then(
                (d) => (stats.decoded++, d),
                (e) => (stats.failed++, console.warn(`beiming-raea playable: ${src.slice(0, 60)} doesn't decode`, e), null),
              )
            : Promise.resolve(null);
        if (!data) console.warn(`beiming-raea playable: no sound for ${src.slice(0, 60)} in the page`);
        buffers.set(src, b);
      }
      return b;
    };
    const tone = makeTone?.(decode);
    ctx = tone?.context ?? new AudioContext();
    const c = ctx;
    const voices = new Map<string, Voice>();
    const heard = new Set<string>();
    let unlocked = false;
    let shown = true;
    let over = false;
    let graph = "";

    // a browser starts sound only inside a gesture, and WebKit counts the end of a touch, not its start: every gesture
    // tries until the context runs
    const resume = () => {
      if (unlocked && shown && c.state !== "running") void c.resume();
    };
    for (const e of ["pointerup", "touchend", "click", "keydown"]) addEventListener(e, resume, { passive: true });

    const start = (key: string, v: Voice, el: HTMLElement) => {
      const src = el.getAttribute("src") ?? "";
      v.started = true;
      void decode(src).then((buf) => {
        if (!buf || voices.get(key) !== v || over) return;
        const s = c.createBufferSource();
        s.buffer = buf;
        s.loop = el.dataset.loop === "true";
        s.playbackRate.value = Number(el.dataset.playbackRate ?? 1) || 1;
        s.connect(v.gain);
        // where it is now: its source time when asked, plus what has played since
        const offset = v.at + (c.currentTime - v.asked) * s.playbackRate.value;
        s.start(0, s.loop ? offset % buf.duration : Math.min(offset, buf.duration));
        v.src = s;
        stats.clips++;
      });
    };
    const stop = (v: Voice) => {
      v.gain.gain.setTargetAtTime(0, c.currentTime, 0.005);
      v.src?.stop(c.currentTime + 0.05);
    };

    return {
      frame(page, seconds) {
        if (over) return;
        const g = page.querySelector<HTMLElement>("audio[data-tone-graph]")?.dataset.toneGraph;
        if (tone && g && g !== graph) {
          graph = g;
          tone.graph(g);
        }
        if (!unlocked || c.state !== "running") return;
        // the beiming-raea/tone events due: the page shows each for a few frames, played once, as late as the frame allows
        if (tone)
          for (const el of page.querySelectorAll<HTMLElement>("audio[data-tone-evs]"))
            for (const ev of JSON.parse(el.dataset.toneEvs ?? "[]") as ToneEv[]) {
              if (heard.has(ev.k)) continue;
              heard.add(ev.k);
              stats.events++;
              tone.play(ev, c.currentTime + 0.01 + Math.max(0, ev.t - seconds));
            }
        if (heard.size > 4096) for (const k of [...heard].slice(0, 2048)) heard.delete(k);
        // each <Audio> on the page: one voice a clip (its src, the frame it starts on, its name)
        const here = new Set<string>();
        for (const el of page.querySelectorAll<HTMLElement>("audio[src]")) {
          const key = `${el.getAttribute("src")}|${el.dataset.from ?? ""}|${el.dataset.name ?? ""}`;
          here.add(key);
          const vol = el.dataset.ended === "true" ? 0 : Math.max(0, Number(el.dataset.volume ?? 1));
          let v = voices.get(key);
          if (!v) {
            const gain = c.createGain();
            gain.gain.value = vol;
            gain.connect(c.destination);
            v = { src: null, gain, at: 0, asked: 0, started: false };
            voices.set(key, v);
          }
          // until it plays (its file decoding), where the page last asked it to be
          if (!v.src) {
            v.at = Number(el.dataset.sourceTime ?? 0);
            v.asked = c.currentTime;
          }
          v.gain.gain.setTargetAtTime(vol, c.currentTime, 0.01);
          if (!v.started && el.dataset.ended !== "true") start(key, v, el);
        }
        for (const [key, v] of voices)
          if (!here.has(key)) {
            stop(v);
            voices.delete(key);
          }
      },
      unlock() {
        unlocked = true;
        tone?.unlock();
        resume();
      },
      visible(on) {
        shown = on;
        if (!on) void c.suspend();
        else resume();
      },
      end() {
        over = true;
        for (const v of voices.values()) {
          v.gain.gain.setTargetAtTime(0, c.currentTime, 0.15);
          v.src?.stop(c.currentTime + 1);
        }
        voices.clear();
      },
    };
  };
}
