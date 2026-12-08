// <Title>: a hook, a title or an offer line on a cut, placed by beiming-raea's <Region> inside the app's UI zones (the same
// zones the check holds text to) and clear of the face when the edit knows where it is. Put there by the box's prep,
// beside Framed.tsx: 12-05, agents typed each title's top (140-190 px) into the app's top 220 px, over faces, run after
// run. Change the look freely; never give it a top or left.
import type React from "react";
import { Region, useRegion, useVideoConfig } from "beiming-raea";

type Props = {
  children: React.ReactNode;
  /** the band: "top" (default) for a hook, "bottom" for an offer or a CTA, "center" for a card */
  region?: "top" | "bottom" | "center";
  /** the size in px at 1080 wide (64) */
  size?: number;
  /** merged over the title's own style (colour, font, a backing box); not its place */
  style?: React.CSSProperties;
};

/** how tall the title's lines are in a box `w` px wide: about 0.56 em a letter in a bold face, its line height and the
 *  backing box's padding (`pad`, px top and bottom together) */
export function heightIn(text: string, w: number, size: number, pad = 0): number {
  const perLine = Math.max(1, Math.floor(w / (0.56 * size)));
  const words = text.split(/\s+/).filter(Boolean);
  let lines = 1;
  let at = 0;
  for (const x of words) {
    const n = [...x].length;
    if (at && at + 1 + n > perLine) {
      lines++;
      at = n;
    } else at += (at ? 1 : 0) + n;
  }
  return lines * size * 1.1 + pad;
}

/** the title's own text, for measuring */
const textOf = (c: React.ReactNode): string => (typeof c === "string" || typeof c === "number" ? String(c) : Array.isArray(c) ? c.map(textOf).join("") : "");

/** draws `children` when the band it's in has room for them (when `fits`) or when the band before had none (`else`) */
function Fit({ need, seen, children, when }: { need: number; seen: { top?: boolean }; children: React.ReactNode; when: "fits" | "else" }) {
  const box = useRegion();
  if (when === "fits") {
    seen.top = !!box && box.h >= need;
    return seen.top ? <>{children}</> : null;
  }
  return seen.top ? null : <>{children}</>;
}

export default function Title({ children, region = "top", size = 64, style }: Props) {
  const align = (r: string) => (r === "bottom" ? "flex-end" : r === "center" ? "center" : "flex-start");
  const { width } = useVideoConfig();
  const px = size * (width / 1080);
  const pad = 2 * (typeof style?.padding === "string" ? parseFloat(style.padding) || 0 : typeof style?.padding === "number" ? style.padding : 0);
  // a hook at the top when the band over the face holds it; else in the middle, over the body and never the face
  // (12-05: street takes put the face right under the app's top zone, the top band had no height, and the hook ran down
  // over the face from it)
  // shared by the two bands in this frame's render: the top one draws first and says whether it held the hook
  const seen: { top?: boolean } = {};
  const text = textOf(children);
  const el = (
    <div
      style={{
        maxWidth: "100%",
        textAlign: "center",
        fontFamily: "var(--brand-font-heading, var(--brand-font, inherit))",
        fontWeight: 800,
        fontSize: size,
        lineHeight: 1.1,
        color: "var(--brand-text, #fff)",
        textShadow: "0 4px 24px rgba(0,0,0,0.55)",
        ...style,
        position: undefined,
        top: undefined,
        left: undefined,
      }}
    >
      {children}
    </div>
  );
  if (region !== "top")
    return (
      <Region name={region} style={{ display: "flex", flexDirection: "column", justifyContent: align(region), alignItems: "center" }}>
        {el}
      </Region>
    );
  return (
    <>
      <Region name="top" style={{ display: "flex", flexDirection: "column", justifyContent: "flex-start", alignItems: "center" }}>
        <FitTop text={text} px={px} pad={pad} seen={seen}>
          {el}
        </FitTop>
      </Region>
      <Region name="center" style={{ display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center" }}>
        <Fit need={0} seen={seen} when="else">
          {el}
        </Fit>
      </Region>
    </>
  );
}

/** Fit at the top, its need measured in the band's own width */
function FitTop({ text, px, pad, seen, children }: { text: string; px: number; pad: number; seen: { top?: boolean }; children: React.ReactNode }) {
  const box = useRegion();
  const need = box ? heightIn(text, box.w, px, pad) : Infinity;
  return (
    <Fit need={need} seen={seen} when="fits">
      {children}
    </Fit>
  );
}
