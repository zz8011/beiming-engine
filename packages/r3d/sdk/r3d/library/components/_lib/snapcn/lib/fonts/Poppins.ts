// From snapcn (https://github.com/shadcn-labs/snapcn), MIT, (c) 2026 Sri Nath: see ../../../../CREDITS.md. Changed for beiming-r3d: imports, fonts, an environment stand-in.
import { loadFont as load } from "beiming-r3d/text";
export const fontFamily = "Poppins";
export const loadFont = (..._: unknown[]) => ({ ...load("Poppins"), waitUntilDone: () => Promise.resolve() });
