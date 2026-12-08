// From snapcn (https://github.com/shadcn-labs/snapcn), MIT, (c) 2026 Sri Nath: see ../../../../CREDITS.md. Changed for beiming-raea: imports, fonts, an environment stand-in.
import { loadFont as load } from "beiming-raea/text";
export const fontFamily = "Instrument Serif";
export const loadFont = (..._: unknown[]) => ({ ...load("Instrument Serif"), waitUntilDone: () => Promise.resolve() });
