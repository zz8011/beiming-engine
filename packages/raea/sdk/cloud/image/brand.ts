// components/brand.ts: the brand template every composed cut takes, read from the project's brand files, never typed per
// cut: brand/brand.json (`beiming-raea brand SITE` writes it: colours by role, fonts, the CTA button, the logos in media/brand/;
// prep writes {} when there's none) and brand/brand.css's --brand-* variables, which beiming-raea loads with every page. One
// template, so every cut of a project looks the same: fonts, colours, the caption style, the logo, the end card and the
// app's safe zones.
import KIT from "../brand/brand.json";

type Logo = { file: string; type?: string; on?: "light" | "dark" | "any"; width?: number | null; height?: number | null };
type Kit = {
  name?: string;
  palette?: { accent?: string | null; surface?: string | null; text_on_surface?: string | null; text_on_accent?: string | null; primary?: string | null };
  button?: { bg?: string | null; color?: string | null; radius?: number | null } | null;
  logos?: Logo[];
  radius?: number | null;
};
const kit = (KIT ?? {}) as Kit;

/** the brand's colours, as CSS: the kit's, else brand.css's variables, else neutral */
export const COLORS = {
  surface: kit.palette?.surface ?? "var(--brand-background, #101010)",
  text: kit.palette?.text_on_surface ?? "var(--brand-text, #ffffff)",
  accent: kit.palette?.accent ?? "var(--brand-accent, #ffd23f)",
  onAccent: kit.palette?.text_on_accent ?? "var(--brand-background, #101010)",
  button: kit.button?.bg ?? kit.palette?.accent ?? "var(--brand-accent, #ffd23f)",
  buttonText: kit.button?.color ?? kit.palette?.text_on_accent ?? "var(--brand-background, #101010)",
};
export const FONTS = {
  heading: "var(--brand-font-heading, var(--brand-font, inherit))",
  body: "var(--brand-font, inherit)",
};
export const RADIUS = kit.button?.radius ?? kit.radius ?? 14;

/** the brand's logo for a background: one made for it ("light" for a light one), else any; null when the kit has none */
export function logo(on: "light" | "dark" = "dark"): string | null {
  const ls = kit.logos ?? [];
  const l = ls.find((x) => x.on === on) ?? ls.find((x) => !x.on || x.on === "any") ?? ls[0];
  return l?.file ?? null;
}

/** the caption style every cut takes: the brand's heading font, white with a shadow, the word being said and the key
 *  words in the accent */
export const CAPTION = { size: 84, accent: COLORS.accent, color: "var(--brand-text, #fff)" };

/** the app's UI zones (its header, buttons, caption and bar), px at this size: the same table beiming-raea's check and Region
 *  hold text to (the box image's sdk/video zones.ts), so nothing placed here lands where the check says it can't */
export function zones(width: number, height: number): { top: number; right: number; bottom: number; left: number } {
  const r = width / height;
  const s = width / 1080;
  if (r < 0.7) return { top: 220 * s, right: 140 * s, bottom: 420 * s, left: 60 * s };
  if (r < 0.9) return { top: 110 * s, right: 60 * s, bottom: 170 * s, left: 60 * s };
  if (r < 1.2) return { top: 70 * s, right: 60 * s, bottom: 120 * s, left: 60 * s };
  return { top: (120 * height) / 1080, right: (60 * width) / 1920, bottom: (120 * height) / 1080, left: (60 * width) / 1920 };
}
