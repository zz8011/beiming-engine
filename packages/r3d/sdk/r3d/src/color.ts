// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-r3d/color (bevy_color): colours.
export { toHex } from "./3d";
export { Srgba, LinearRgba, Hsla, Okhsla, Oklaba, Oklcha, Xyza } from "@beiming-r3d/render/bevy3d";
export { kelvin } from "@beiming-r3d/render/daylight";
