// <Captions>: a cut's captions from its words, built in (beiming-raea docs/check.feature: a rule built into a component can't
// be broken, so its check is a backstop). The words are the edit's own (useWords: what's left after the cut, in this
// Sequence's frames), so a caption never says what isn't heard, and never lags a trim. They are grouped as approved
// pieces group them, drawn in the brand's caption style, inside a Region (the safe area, clear of the face and the
// platforms' buttons), and marked as captions for a layered export. Everything about the look can be changed.
import type { CSSProperties, ReactNode } from "react";
import { useClockState, useCurrentFrame, type TimelineWord } from "@beiming-raea/app/clock";
import { Region, type RegionName } from "./region";
import { useWords } from "./words";

export interface CaptionsProps {
  /** the band they sit in (Region): "bottom" by default, "top" when something owns the bottom */
  region?: RegionName;
  /** the cut's words, in frames on its clock, when the edit's own (useWords, from the words.json `beiming-raea cut` writes) aren't
   *  this cut's: an edit holding several cuts passes each its words (12-05: agents with six cuts in one edit wrote their
   *  own captions at a typed top, in the app's zones, for want of this) */
  said?: readonly TimelineWord[];
  /** the most words a caption holds (3) */
  words?: number;
  /** a pause longer than this many frames starts a new caption (8) */
  pause?: number;
  /** how a misheard word is written on screen, keyed by how the transcript has it, case ignored ({ "dutch": "Dutch" }) */
  fix?: Record<string, string>;
  /** the size in px at 1080 wide, scaled with the frame's width (84; never under 60) */
  size?: number;
  /** light the word being said in the brand's accent (true) */
  accent?: boolean;
  /** merged over the caption's own style */
  style?: CSSProperties;
  /** Tailwind or CSS classes on the caption */
  className?: string;
  /** draws one caption yourself: its words, and which one is being said (-1 between words) */
  children?: (words: TimelineWord[], saying: number) => ReactNode;
}

/** The edit's words in captions: a new one after `max` words, after a word ending in punctuation, and after a pause of
 *  more than `pause` frames. */
export function groupWords(words: TimelineWord[], max = 3, pause = 8): TimelineWord[][] {
  const groups: TimelineWord[][] = [];
  for (const w of words) {
    const g = groups[groups.length - 1];
    const prev = g?.[g.length - 1];
    if (!g || g.length >= max || /[.,?!;:]$/.test(prev!.text) || w.from - prev!.to > pause) groups.push([w]);
    else g.push(w);
  }
  return groups;
}

/** The caption on screen at frame `f`: from its first word until the next starts, or `pause` frames after its last. */
export function captionAt(groups: TimelineWord[][], f: number, pause = 8): number {
  return groups.findIndex((g, n) => f >= g[0].from && f < Math.min(groups[n + 1]?.[0].from ?? Infinity, g[g.length - 1].to + pause));
}

const spell = (fix: Record<string, string> | undefined, text: string) => {
  if (!fix) return text;
  const bare = text.replace(/[.,?!;:]+$/, "");
  const said = fix[bare] ?? fix[bare.toLowerCase()];
  return said === undefined ? text : said + text.slice(bare.length);
};

/** Captions of everything said in the edit, in the brand's caption style, in a safe band. */
export function Captions({ region = "bottom", said, words: max = 3, pause = 8, fix, size = 84, accent = true, style, className, children }: CaptionsProps) {
  const f = useCurrentFrame();
  const { width } = useClockState("Captions").config;
  const own = useWords();
  const groups = groupWords([...(said ?? own)], max, pause);
  const i = captionAt(groups, f, pause);
  const g = i < 0 ? null : groups[i].map((w) => ({ ...w, text: spell(fix, w.text) }));
  const saying = g ? g.findIndex((w) => f >= w.from && f < Math.max(w.to, w.from + 4)) : -1;
  const px = Math.max(60, size) * (width / 1080);
  // a band too small for a line (the face fills it) is refused and draws nothing; the captions then go at the bottom of
  // the whole safe area instead, so no word goes uncaptioned (12-05: a close shot's bottom band was refused, and a
  // clip played with no captions while the ones round it ran)
  const held: { band?: boolean } = {};
  const line = (
    <CaptionLine g={g} saying={saying} px={px} accent={accent} style={style} className={className}>
      {children}
    </CaptionLine>
  );
  return (
    <>
      <Region name={region} style={{ display: "flex", flexDirection: "column", justifyContent: region === "top" ? "flex-start" : "flex-end", alignItems: "center" }}>
        <Held held={held}>{line}</Held>
      </Region>
      <Region name="full" style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center" }}>
        <Unheld held={held}>{line}</Unheld>
      </Region>
    </>
  );
}

/** marks that its band drew (a refused Region draws no children) */
function Held({ held, children }: { held: { band?: boolean }; children: ReactNode }) {
  held.band = true;
  return <>{children}</>;
}
/** draws only when the band before it was refused */
function Unheld({ held, children }: { held: { band?: boolean }; children: ReactNode }) {
  return held.band ? null : <>{children}</>;
}

function CaptionLine({ g, saying, px, accent, style, className, children }: { g: TimelineWord[] | null; saying: number; px: number; accent: boolean; style?: CSSProperties; className?: string; children?: CaptionsProps["children"] }) {
  return (
    <>
      {g ? (
        <div
          data-beiming-raea-role="caption"
          className={className}
          style={{
            maxWidth: "100%",
            textAlign: "center",
            fontFamily: "var(--brand-font-heading, var(--brand-font, inherit))",
            fontWeight: 800,
            fontSize: px,
            lineHeight: 1.05,
            color: "var(--brand-text, #fff)",
            textShadow: "0 4px 24px rgba(0,0,0,0.55)",
            overflowWrap: "break-word",
            ...style,
          }}
        >
          {children
            ? children(g, saying)
            : g.map((w, j) => (
                <span key={j} style={accent && j === saying ? { color: "var(--brand-accent, #ffd400)" } : undefined}>
                  {w.text + (j < g.length - 1 ? " " : "")}
                </span>
              ))}
        </div>
      ) : null}
    </>
  );
}
