// A playable's beiming-raea/tone graph played by Tone.js (docs/playables.feature PA6). beiming-raea/tone (sdk/audio tone/) is Tone's
// API: each node in its graph is a Tone class by name with Tone's options, so the page's graph is built here from
// Tone itself, and each event the page shows is the call that made it (an attack, a release, a param ramp, a player's
// start). The export bundles this only for a game with a graph; Tone.js comes from the project's node_modules
// (`beiming-raea add tone@15.1.22`) as three.js does. A generated sample (TokenSynth's notes, SAO) was made at export: its
// src is the one beiming-raea/asset gives the same description, and the page carries it (sound.ts).
import * as Tone from "tone";
import { lyria, sao, tokensynthNote } from "@beiming-raea/asset/assets";
import type { MakeTone, ToneEv } from "./sound";

type Spec = { id: number; kind: string; options: Record<string, any>; name?: string };
type Graph = { nodes: Spec[]; edges: [number, number, number][]; mods: [number, number, string][] };

/** A file as beiming-raea/tone wrote it (instruments.ts src): a path, or a generated sound's description */
function srcOf(u: unknown): string | null {
  if (typeof u === "string") return u;
  if (!u || typeof u !== "object") return null;
  const g = u as { generate?: string; prompt?: string; seconds?: number; midi?: number; velocity?: number; seed?: number; precision?: any };
  if (!g.prompt) return null;
  if (g.generate === "tokensynth") return tokensynthNote(g.prompt, g.midi ?? 60, { seconds: g.seconds, velocity: g.velocity, seed: g.seed, precision: g.precision }).src;
  if (g.generate === "sao") return sao(g.prompt, { seconds: g.seconds }).src;
  if (g.generate === "lyria") return lyria(g.prompt, { seconds: g.seconds }).src;
  return null;
}

/** The instruments Tone's PolySynth takes as its voice (its Monophonic ones, which Tone doesn't export as a class) */
const VOICES = new Set(["Synth", "MonoSynth", "FMSynth", "AMSynth", "DuoSynth", "MembraneSynth", "MetalSynth"]);

/** beiming-raea's own option names, which Tone's constructors don't take */
function toneOptions(o: Record<string, any>): Record<string, any> {
  const { poly: _p, maxPolyphony: _m, urls: _u, url: _l, baseUrl: _b, ...rest } = o;
  return rest;
}

/** One node of the graph: what connects into it, what it connects from, and how an event plays on it */
interface Node {
  input: Tone.ToneAudioNode | Tone.Param<any> | Tone.Signal<any>;
  output: Tone.ToneAudioNode;
  inst?: any;
  poly?: boolean;
  /** a Player's file, and the players started from it */
  buffer?: Tone.ToneAudioBuffer;
  players?: Tone.Player[];
}

export const tone: MakeTone = (decode) => {
  const context = Tone.getContext().rawContext as unknown as AudioContext;
  let nodes = new Map<number, Node>();
  let built: Tone.ToneAudioNode[] = [];

  const make = (s: Spec): Node => {
    const o = s.options ?? {};
    const T = (Tone as any)[s.kind];
    if (s.kind === "Player") {
      const out = new Tone.Volume(o.volume ?? 0);
      const n: Node = { input: out, output: out, players: [] };
      const src = srcOf(o.url);
      if (src) void decode(src).then((b) => b && (n.buffer = new Tone.ToneAudioBuffer(b)));
      return n;
    }
    if (s.kind === "Sampler") {
      // its samples are decoded first (a data URL fetched would be a request some networks block), then it's made
      const out = new Tone.Volume(o.volume ?? 0);
      const n: Node = { input: out, output: out, poly: true };
      const entries = Object.entries((o.urls ?? {}) as Record<string, unknown>);
      void Promise.all(entries.map(([, u]) => (srcOf(u) ? decode(srcOf(u)!) : Promise.resolve(null)))).then((bufs) => {
        const urls: Record<number, Tone.ToneAudioBuffer> = {};
        bufs.forEach((b, i) => b && (urls[Number(entries[i][0])] = new Tone.ToneAudioBuffer(b)));
        const s2 = new Tone.Sampler({ urls, attack: o.attack ?? 0, release: o.release ?? 0.1, curve: o.curve ?? "exponential" }).connect(out);
        built.push(s2);
        n.inst = s2;
      });
      return n;
    }
    if (typeof T !== "function") {
      console.warn(`beiming-raea playable: Tone has no ${s.kind}; it passes its input through`);
      const g = new Tone.Gain(1);
      return { input: g, output: g };
    }
    const opts = toneOptions(o);
    if (o.poly && VOICES.has(s.kind)) {
      const p = new Tone.PolySynth(T, opts);
      p.maxPolyphony = o.maxPolyphony ?? 32;
      return { input: p, output: p, inst: p, poly: true };
    }
    const n = new T(opts);
    const instrument = typeof n.triggerAttack === "function";
    // an LFO and Tone's moving effects (Chorus, Tremolo, AutoFilter, ...) run only once started
    if (!instrument && typeof n.start === "function") n.start();
    return { input: n, output: n, inst: instrument ? n : undefined };
  };

  return {
    context,
    graph(json) {
      const g = JSON.parse(json) as Graph;
      for (const n of built) n.dispose();
      built = [];
      nodes = new Map();
      const dest = Tone.getDestination();
      for (const s of g.nodes) {
        if (s.id === 0) {
          dest.volume.value = s.options?.volume ?? 0;
          dest.mute = !!s.options?.mute;
          nodes.set(0, { input: dest, output: dest });
          continue;
        }
        const n = make(s);
        nodes.set(s.id, n);
        if (n.output !== dest) built.push(n.output);
      }
      for (const [a, b] of g.edges) {
        const from = nodes.get(a)?.output;
        const to = nodes.get(b)?.input;
        if (from && to) from.connect(to as Tone.InputNode);
      }
      // an LFO moving a parameter: [lfo, node, parameter]
      for (const [lfo, node, param] of g.mods) {
        const from = nodes.get(lfo)?.output;
        const target = (nodes.get(node)?.inst ?? nodes.get(node)?.output) as any;
        if (from && target?.[param]) from.connect(target[param]);
      }
    },
    play(ev: ToneEv, when: number) {
      const n = nodes.get(ev.n);
      if (!n) return;
      const at = Math.max(when, Tone.now());
      const f = ev.f ?? [];
      const noise = n.inst instanceof Tone.NoiseSynth;
      try {
        switch (ev.e) {
          case "a":
            if (noise) n.inst.triggerAttack(at, ev.v ?? 1);
            else n.inst?.triggerAttack(n.poly ? f : f[0], at, ev.v ?? 1);
            break;
          case "r":
            n.inst?.triggerRelease(n.poly ? f : at, n.poly ? at : undefined);
            break;
          case "ra":
            if (n.poly) n.inst?.releaseAll(at);
            else n.inst?.triggerRelease(at);
            break;
          case "ar":
            if (noise) n.inst.triggerAttackRelease(ev.d ?? 0.1, at, ev.v ?? 1);
            else n.inst?.triggerAttackRelease(n.poly ? f : f[0], ev.d ?? 0.1, at, ev.v ?? 1);
            break;
          case "start": {
            if (!n.buffer) break;
            const p = new Tone.Player(n.buffer).connect(n.output);
            n.players!.push(p);
            p.onstop = () => {
              n.players = n.players!.filter((x) => x !== p);
              p.dispose();
            };
            p.start(at, ev.o ?? 0, ev.d);
            break;
          }
          case "stop":
            for (const p of n.players ?? []) p.stop(at);
            break;
          case "param": {
            const target = (n.inst ?? n.output) as any;
            const p = ev.p ?? "";
            if (p === "mute") target.mute = (ev.val ?? 0) > 0;
            else if (target[p] && typeof target[p].setValueAtTime === "function") {
              const param = target[p] as Tone.Param<any>;
              if (ev.ramp && ev.ramp > 0) {
                if (ev.curve === "exp") param.exponentialRampTo(ev.val ?? 0, ev.ramp, at);
                else param.linearRampTo(ev.val ?? 0, ev.ramp, at);
              } else param.setValueAtTime(ev.val ?? 0, at);
            } else target.set?.({ [p]: ev.val });
            break;
          }
        }
      } catch (e) {
        console.warn(`beiming-raea playable: a ${ev.e} on ${ev.n} didn't play`, e);
      }
    },
    unlock() {
      void Tone.start();
    },
  };
};
