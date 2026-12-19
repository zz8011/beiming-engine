// beiming-r3d/r3f: React Three Fiber both ways (docs/r3f.feature). <R3F> draws an R3F scene with beiming-r3d (R3F as beiming-r3d's input);
// <BeimingR3d> draws a beiming-r3d composition's 3D inside an R3F <Canvas>, and Scene3d (the three.js host) draws beiming-r3d's parts for
// any three.js app (beiming-r3d as R3F's input). <Three program> draws a plain three.js program, its renderer beiming-r3d's stand-in.
// loadShapes brings in beiming-r3d's solids (minus, hull, extrude, Text3D) for both.
export { R3F, type R3FProps } from "./input/R3F";
export { Three, type ThreeProps } from "./input/Three";
export { convert, type Converted } from "./input/scene";
export { BeimingR3d, type BeimingR3dProps } from "./output/BeimingR3d";
export { Scene3d, type Settings } from "./three/scene";
export { KINDS, PRIMITIVES, type Status } from "./three/kinds";
export { CLASSES, type InputStatus } from "./input/kinds";
export { loadShapes, shapesReady } from "./three/geometry";
export { elementsOf, COMPONENTS, type Part, type Props } from "./parts";
export { toThree, toBeimingR3d, relativeOf, EXPOSURE } from "./units";
