// From remocn (https://github.com/Remocn/remocn), MIT, (c) 2026 Remocn: see ../../CREDITS.md. Changed for beiming-raea: imports and fonts.
import { loadFont as load } from "beiming-raea/text";
export const fontFamily = "Bricolage Grotesque";
export const loadFont = (..._: unknown[]) => ({ ...load("Bricolage Grotesque"), waitUntilDone: () => Promise.resolve() });
