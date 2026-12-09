// components/EndCard.tsx: a cut's last card from the brand template (components/brand.ts): the brand's surface, its logo,
// the CTA in the brief's own words and the offer on the brand's button, every part inside the app's zones. Put there by
// the box's prep beside Shot.tsx. Change the look freely; never give a part a top or a left.
import type React from "react";
import { AbsoluteFill, Img, interpolate, useCurrentFrame, useVideoConfig } from "beiming-raea";
import { COLORS, FONTS, RADIUS, logo as brandLogo, zones } from "./brand";

type Props = {
  /** the call to action, word for word from the brief */
  cta: string;
  /** the offer (a code, a discount), on the brand's button */
  offer?: string;
  /** the logo's file; the brand kit's when unset, none when it has none */
  logo?: string | null;
  /** a product picture above the CTA */
  asset?: string;
  /** merged over the card's surface */
  style?: React.CSSProperties;
};

/** the offer's size: 64 px at 1080 wide, less when its line (about 0.6 em a letter in a bold face, and the button's
 *  padding) wouldn't fit `inner`; never under 56 px (the check calls less small print): a longer offer wraps, evenly */
export const offerSize = (offer: string, inner: number, s: number) => Math.max(56 * s, Math.min(64 * s, (inner - 96 * s) / (0.6 * Math.max(1, offer.length))));

export default function EndCard({ cta, offer, logo, asset, style }: Props) {
  const f = useCurrentFrame();
  const { width: W, height: H } = useVideoConfig();
  const z = zones(W, H);
  const s = W / 1080;
  const mark = logo === undefined ? brandLogo("dark") : logo;
  // the card's inner width: inside the app's zones and the card's own margin
  const inner = W - z.left - Math.max(z.left, z.right) - 80 * s;
  const rise = (d: number) => ({
    opacity: interpolate(f, [d, d + 8], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }),
    transform: `translateY(${interpolate(f, [d, d + 10], [24 * s, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}px)`,
  });
  return (
    <AbsoluteFill data-shot="end" style={{ background: COLORS.surface, ...style }}>
      <div
        style={{
          position: "absolute",
          left: z.left + 40 * s,
          right: Math.max(z.left, z.right) + 40 * s,
          top: z.top + 40 * s,
          bottom: z.bottom + 40 * s,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 56 * s,
          textAlign: "center",
        }}
      >
        {mark ? <Img src={mark} style={{ maxWidth: 560 * s, maxHeight: 220 * s, objectFit: "contain", ...rise(0) }} /> : null}
        {asset ? <Img src={asset} style={{ maxWidth: 620 * s, maxHeight: 520 * s, objectFit: "contain", borderRadius: RADIUS * s, ...rise(4) }} /> : null}
        <div style={{ fontFamily: FONTS.heading, fontWeight: 800, fontSize: 88 * s, lineHeight: 1.08, color: COLORS.text, ...rise(6) }}>{cta}</div>
        {offer ? (
          // the offer on one line when it fits at 56 px or more, else wrapped evenly (12-05: "Code SAVE60 · $60 off" broke
          // over two with one word alone, and shrunk to fit it was 40 px, small print)
          <div style={{ fontFamily: FONTS.heading, fontWeight: 800, fontSize: offerSize(offer, inner, s), lineHeight: 1.1, maxWidth: inner, textWrap: "balance", color: COLORS.buttonText, background: COLORS.button, borderRadius: RADIUS * s * 2, padding: `${28 * s}px ${48 * s}px`, ...rise(12) }}>{offer}</div>
        ) : null}
      </div>
    </AbsoluteFill>
  );
}
