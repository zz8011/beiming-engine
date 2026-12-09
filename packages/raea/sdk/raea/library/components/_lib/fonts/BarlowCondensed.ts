// From remocn (https://github.com/Remocn/remocn), MIT, (c) 2026 Remocn: see ../../CREDITS.md. Changed for beiming-raea: imports and fonts.
import { loadFont as load } from "beiming-raea/text";
export const fontFamily = "Barlow Condensed";
export const loadFont = (..._: unknown[]) => ({ ...load("Barlow Condensed"), waitUntilDone: () => Promise.resolve() });
