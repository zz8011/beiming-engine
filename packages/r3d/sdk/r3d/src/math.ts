// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-r3d/math (bevy_math, bevy_curve): numbers through time: easing, interpolation, springs, curves.
export * from "@beiming-r3d/math/easing";
export * from "@beiming-r3d/math/interpolate";
export * from "@beiming-r3d/math/spring";
export { curve, curveFn, type Curve, type CurveName } from "@beiming-r3d/math/animate";
export { quatAxis, quatMul, hash01 } from "@beiming-r3d/physics/physics";
export { Affine2 } from "@beiming-r3d/render/bevy3d";
