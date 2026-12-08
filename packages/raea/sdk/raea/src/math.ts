// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-raea/math (bevy_math, bevy_curve): numbers through time: easing, interpolation, springs, curves.
export * from "@beiming-raea/math/easing";
export * from "@beiming-raea/math/interpolate";
export * from "@beiming-raea/math/spring";
export { curve, curveFn, type Curve, type CurveName } from "@beiming-raea/math/animate";
export { quatAxis, quatMul, hash01 } from "@beiming-raea/physics/physics";
export { Affine2 } from "@beiming-raea/render/bevy3d";
