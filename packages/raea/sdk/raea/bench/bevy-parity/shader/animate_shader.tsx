// Bevy v0.20.0 examples/shader/animate_shader.rs in beiming-raea's TSX (docs/control.feature FC0a, FC2a): a 1 m cube at
// (0, 0.5, 0) with the example's own Material, assets/shaders/animate_shader.wesl as written (no bindings: it reads
// globals.time and blends four colours in Oklab across the face's UVs), the camera at (-2, 2.5, 5), in Bevy's default
// 1280 x 720 window.
import { Composition, registerRoot, staticFile } from "beiming-raea";
import { Transform } from "beiming-raea/transform";
import { Camera3d } from "beiming-raea/camera";
import { Cuboid, Mesh3d } from "beiming-raea/mesh";
import { Material } from "@beiming-raea/render/bevy3d"; // beiming-raea/pbr once scene-loop lands (its pbr.ts commit)

function Shot() {
  return (
    <>
      <Mesh3d transform={Transform.fromXyz(0, 0.5, 0)}>
        <Cuboid half_size={[0.5, 0.5, 0.5]} />
        <Material fragment={staticFile("shaders/animate_shader.wesl")} />
      </Mesh3d>
      <Camera3d transform={Transform.fromXyz(-2, 2.5, 5).lookingAt([0, 0, 0])} />
    </>
  );
}

registerRoot(() => <Composition id="main" component={Shot} durationInFrames={61} fps={60} width={1280} height={720} />);
