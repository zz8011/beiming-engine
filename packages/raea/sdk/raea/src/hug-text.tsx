// Text in a box that hugs each line, as TikTok draws its text (12-03, Shane: "we need to ALLOW, albeit it's not
// required, this kind of text box wrapping on multi-line text"): every line on its own fill as wide as its words, one
// shape round them all, its outer corners rounded and, where a wider line meets a narrower one, the corner curved in.
// For captions and hooks alike. Lines are given (a caption's lines are made by the words file: captionLines), so where
// each breaks is the editor's. Each line is measured after layout (getBoundingClientRect), and the shape is drawn
// behind them as one SVG path; until it's measured (or where nothing measures) each line has its own rounded fill.
//
// Emoji in it are drawn in colour on any machine (EmojiText, which captions can use too).
//
//   <HugText lines={["This textbox has smooth", "rounded corners, like", "the textboxes on TikTok."]}
//            fill="#E8423F" color="#fff" className="font-brand text-[64px] font-bold" />
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";

/** the colour emoji faces, Apple's on a Mac and Noto's on Linux (the farm), named ahead of any text face: a text face
 *  with its own outline of an emoji (DejaVu Sans has 😩) would otherwise draw it in one colour */
export const EMOJI_FONTS = "'Apple Color Emoji', 'Noto Color Emoji', 'Segoe UI Emoji'";
// an emoji with what joins it: modifiers, variation selectors, ZWJ sequences, keycaps and flags
const EMOJI = /(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*)+/gu;

/** text with each run of emoji in the colour emoji faces (EMOJI_FONTS), the rest in the text's own font */
export function EmojiText({ text }: { text: string }): ReactNode {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(EMOJI)) {
    if (m.index! > at) out.push(text.slice(at, m.index));
    out.push(<span key={m.index} style={{ fontFamily: EMOJI_FONTS }}>{m[0]}</span>);
    at = m.index! + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out.length === 1 && typeof out[0] === "string" ? out[0] : <>{out}</>;
}

export type HugTextProps = {
  /** the lines, top to bottom */
  lines: string[];
  /** the box's colour */
  fill?: string;
  /** the text's colour */
  color?: string;
  /** how round the corners are, in px (clamped where two lines' widths differ by less) */
  radius?: number;
  /** room each side of a line's words, and above and below them, in px */
  padX?: number;
  padY?: number;
  /** where the lines sit against each other */
  align?: "center" | "left" | "right";
  /** classes for the text (its font, size, weight): the box is sized from them */
  className?: string;
  style?: CSSProperties;
};

type Box = { x0: number; x1: number; y0: number; y1: number };

/** one outline round boxes stacked top to bottom: clockwise, its convex corners rounded by r and its concave ones
 *  filleted by r, each corner's r no more than half the step it turns on or half a line's height */
export function hugPath(boxes: Box[], r: number): string {
  if (!boxes.length) return "";
  // the boxes made to touch: each boundary halfway between one line's bottom and the next one's top
  const b = boxes.map((x) => ({ ...x }));
  for (let i = 0; i + 1 < b.length; i++) {
    const m = (b[i].y1 + b[i + 1].y0) / 2;
    b[i].y1 = m;
    b[i + 1].y0 = m;
  }
  const h = Math.min(...b.map((x) => x.y1 - x.y0));
  const R = Math.max(0, Math.min(r, h / 2));
  const f = (n: number) => +n.toFixed(2);
  const arc = (rr: number, x: number, y: number, convex: boolean) => `A${f(rr)} ${f(rr)} 0 0 ${convex ? 1 : 0} ${f(x)} ${f(y)}`;
  const top = b[0];
  const out: string[] = [`M${f(top.x0 + R)} ${f(top.y0)}`, `H${f(top.x1 - R)}`, arc(R, top.x1, top.y0 + R, true)];
  // down the right side
  for (let i = 0; i + 1 < b.length; i++) {
    const y = b[i].y1;
    const a = b[i].x1;
    const c = b[i + 1].x1;
    const d = Math.abs(c - a);
    if (d < 1) continue;
    const rr = Math.min(R, d / 2);
    out.push(`V${f(y - rr)}`);
    if (c > a) out.push(arc(rr, a + rr, y, false), `H${f(c - rr)}`, arc(rr, c, y + rr, true));
    else out.push(arc(rr, a - rr, y, true), `H${f(c + rr)}`, arc(rr, c, y + rr, false));
  }
  const last = b[b.length - 1];
  out.push(`V${f(last.y1 - R)}`, arc(R, last.x1 - R, last.y1, true), `H${f(last.x0 + R)}`, arc(R, last.x0, last.y1 - R, true));
  // up the left side
  for (let i = b.length - 2; i >= 0; i--) {
    const y = b[i].y1;
    const lo = b[i + 1].x0;
    const up = b[i].x0;
    const d = Math.abs(up - lo);
    if (d < 1) continue;
    const rr = Math.min(R, d / 2);
    out.push(`V${f(y + rr)}`);
    if (up < lo) out.push(arc(rr, lo - rr, y, false), `H${f(up + rr)}`, arc(rr, up, y - rr, true));
    else out.push(arc(rr, lo + rr, y, true), `H${f(up - rr)}`, arc(rr, up, y - rr, false));
  }
  out.push(`V${f(top.y0 + R)}`, arc(R, top.x0 + R, top.y0, true), "Z");
  return out.join(" ");
}

export function HugText({ lines, fill = "#ffffff", color = "#111111", radius = 18, padX = 22, padY = 8, align = "center", className, style }: HugTextProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const spans = useRef<(HTMLSpanElement | null)[]>([]);
  const [boxes, setBoxes] = useState<Box[] | null>(null);
  const key = lines.join("\n");
  useLayoutEffect(() => {
    const w = wrap.current?.getBoundingClientRect();
    if (!w) return;
    const got = spans.current.slice(0, lines.length).map((s) => s?.getBoundingClientRect());
    if (got.some((r) => !r || !r.width)) return;
    setBoxes(got.map((r) => ({ x0: r!.left - w.left, x1: r!.right - w.left, y0: r!.top - w.top, y1: r!.bottom - w.top })));
  }, [key]);
  const items = align === "center" ? "center" : align === "left" ? "flex-start" : "flex-end";
  return (
    <div ref={wrap} className={className} style={{ position: "relative", display: "inline-flex", flexDirection: "column", alignItems: items, color, ...style }}>
      {boxes && (
        <svg style={{ position: "absolute", left: 0, top: 0 }} width={Math.ceil(Math.max(...boxes.map((x) => x.x1)))} height={Math.ceil(Math.max(...boxes.map((x) => x.y1)))} viewBox={`0 0 ${Math.ceil(Math.max(...boxes.map((x) => x.x1)))} ${Math.ceil(Math.max(...boxes.map((x) => x.y1)))}`}>
          <path d={hugPath(boxes, radius)} fill={fill} />
        </svg>
      )}
      {lines.map((l, i) => (
        <span
          key={i}
          ref={(el) => {
            spans.current[i] = el;
          }}
          style={{ position: "relative", display: "inline-block", whiteSpace: "pre", padding: `${padY}px ${padX}px`, ...(boxes ? {} : { background: fill, borderRadius: radius }) }}
        >
          <EmojiText text={l} />
        </span>
      ))}
    </div>
  );
}
