// beiming-raea/r3f: React Three Fiber both ways (docs/r3f.feature). <R3F> draws an R3F scene with beiming-raea (R3F as beiming-raea's input);
// <BeimingRaea> draws a beiming-raea composition's 3D inside an R3F <Canvas>, and Scene3d (the three.js host) draws beiming-raea's parts for
// any three.js app (beiming-raea as R3F's input). <Three program> draws a plain three.js program, its renderer beiming-raea's stand-in.
// loadShapes brings in beiming-raea's solids (minus, hull, extrude, Text3D) for both.
export { R3F, type R3FProps } from "./input/R3F";
export { Three, type ThreeProps } from "./input/Three";
export { convert, type Converted } from "./input/scene";
export { BeimingRaea, type BeimingRaeaProps } from "./output/BeimingRaea";
export { Scene3d, type Settings } from "./three/scene";
export { KINDS, PRIMITIVES, type Status } from "./three/kinds";
export { CLASSES, type InputStatus } from "./input/kinds";
export { loadShapes, shapesReady } from "./three/geometry";
export { elementsOf, COMPONENTS, type Part, type Props } from "./parts";
export { toThree, toBeimingRaea, relativeOf, EXPOSURE } from "./units";
