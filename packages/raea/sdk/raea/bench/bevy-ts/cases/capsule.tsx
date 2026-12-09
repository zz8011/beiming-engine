// gap: G9
// Bevy's Capsule3d primitive as a component: a red capsule in the middle.
// probe: 32 32 r>200 g<60
// probe: 32 20 r>200 g<60
import { AbsoluteFill, Composition, registerRoot } from "beiming-raea";
import { Canvas3D } from "beiming-raea/3d";
import { StandardMaterial } from "beiming-raea/pbr";
import { Capsule3d, Mesh3d } from "beiming-raea/mesh";
import { Transform } from "beiming-raea/transform";
import { Camera3d } from "beiming-raea/camera";

function Shot() {
  return (
    <AbsoluteFill style={{ background: "#000" }}>
      <Canvas3D layered>
        <Camera3d transform={Transform.fromXyz(0, 0, 6).lookingAt([0, 0, 0])} projection={{ Perspective: { fov: 0.698131700797732 } }} />
        <Mesh3d name="pill"><Capsule3d radius={0.5} half_length={0.75} /><StandardMaterial base_color="#ff0000" unlit /></Mesh3d>
      </Canvas3D>
    </AbsoluteFill>
  );
}
registerRoot(() => <Composition id="main" component={Shot} durationInFrames={2} fps={30} width={64} height={64} />);
