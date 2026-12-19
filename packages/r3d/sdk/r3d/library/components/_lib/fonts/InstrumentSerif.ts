// From remocn (https://github.com/Remocn/remocn), MIT, (c) 2026 Remocn: see ../../CREDITS.md. Changed for beiming-r3d: imports and fonts.
import { loadFont as load } from "beiming-r3d/text";
export const fontFamily = "Instrument Serif";
export const loadFont = (..._: unknown[]) => ({ ...load("Instrument Serif"), waitUntilDone: () => Promise.resolve() });
