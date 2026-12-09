// Moved to @beiming-raea/render/3d (docs/sdk.feature S1d): this path re-exports it until M5's codemod.
export * from "@beiming-raea/render/3d";
// /3d has always given physics's components too; @beiming-raea/render/3d leaves them to @beiming-raea/physics
export { Physics, Body, Part, Echoes, ZFight, MeshSequence, Goo, useGoo, gooSpec, useBake, usePhysics, bodyPose, physicsRequest, part, teleport, snapPose, lastBeat, hash01, about, quatAxis, quatMul, type PhysicsProps, type BodyProps, type PartProps, type PartInfo, type PartMaterial, type Glitch, type Impulse, type Shape, type Baked, type MeshSequenceProps, type GooProps, type GooObject, type GooBake } from "@beiming-raea/physics/physics";
