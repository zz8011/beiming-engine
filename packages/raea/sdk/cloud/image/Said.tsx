// components/Said.tsx: a cut's captions in the brand's caption style with its key words lit, through beiming-raea's <Captions>
// (the cut's own words, in a safe band, marked as captions for the check and the layered export). Put there by the box's
// prep beside Shot.tsx. The word being said is lit in the accent; a key word (a number, a price, a percentage, or one of
// `keys`: the product's name, the brief's must-say) is lit from the moment it's said. An emoji goes
// after a word only where `emoji` names it: never chosen by guess.
import { Captions, type RegionName } from "beiming-raea";
import { CAPTION } from "./brand";

type Word = { text: string; from: number; to: number };
type Props = {
  /** the cut's words, in its frames (`beiming-raea cut` gives them) */
  said: readonly Word[];
  /** the key words and phrases to light, case ignored ("the product's name", "96 hours") */
  keys?: string[];
  /** an emoji after a word, by the word, case ignored ({ "love": "❤️" }) */
  emoji?: Record<string, string>;
  /** the band (Region): "bottom" by default; "center" over a split's or a stack's seam */
  region?: RegionName;
  /** the size in px at 1080 wide (the brand's caption size) */
  size?: number;
  /** how a misheard word is written, as Captions takes it */
  fix?: Record<string, string>;
};

const bare = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}%$€£']/gu, "");
/** a word worth lighting by itself: a number, a price, a percentage */
const NUMBER = /\d|%|\$|€|£/;

/** which of `ws` are key: a number, or part of a run of words that spells one of `keys` */
export function keyed(ws: readonly Word[], keys: string[] = []): boolean[] {
  const out = ws.map((w) => NUMBER.test(w.text));
  const phrases = keys.map((k) => k.split(/\s+/).map(bare).filter(Boolean)).filter((k) => k.length);
  for (let i = 0; i < ws.length; i++)
    for (const k of phrases) if (k.every((p, j) => bare(ws[i + j]?.text ?? "") === p)) for (let j = 0; j < k.length; j++) out[i + j] = true;
  return out;
}

export default function Said({ said, keys, emoji, region = "bottom", size = CAPTION.size, fix }: Props) {
  const hot = keyed(said, keys);
  const at = new Map(said.map((w, i) => [w, i]));
  const em = Object.fromEntries(Object.entries(emoji ?? {}).map(([k, v]) => [bare(k), v]));
  return (
    <Captions said={said as Word[]} region={region} size={size} fix={fix}>
      {(ws, saying) =>
        ws.map((w, j) => {
          // the caption's words are copies (spelled by `fix`): found again among the cut's by their frames
          const i = at.get(said.find((x) => x.from === w.from && x.to === w.to) as Word) ?? -1;
          const key = i >= 0 && hot[i];
          const lit = j === saying || (key && saying >= j);
          const e = em[bare(w.text)];
          return (
            // a key word is lit, never drawn bigger: a bigger word made the line taller than the band Captions keeps it in,
            // and its letters reached the app's bottom zone (12-05, a composed street cut: 1 px into the 420 px)
            <span key={j} style={{ color: lit ? CAPTION.accent : undefined }}>
              {w.text}
              {e ? ` ${e}` : ""}
              {j < ws.length - 1 ? " " : ""}
            </span>
          );
        })
      }
    </Captions>
  );
}
