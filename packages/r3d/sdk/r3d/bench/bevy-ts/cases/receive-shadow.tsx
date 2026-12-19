// gap: G6
// A sun from the side throws a floating cube's shadow onto the ground about 2 m along +x (x ~ 12 on screen: the camera looks straight down, so +x is to the left).
// receiveShadow={false} on the ground: the ground there is as lit as on the other side (x 50).
// probe: 12 32 r>120
// probe: 50 32 r>120
import { AbsoluteFill, Composition, registerRoot } from "beiming-r3d";
import { Canvas3D } from "beiming-r3d/3d";
import { StandardMaterial } from "beiming-r3d/pbr";
import { Cuboid, Mesh3d } from "beiming-r3d/mesh";
import { DirectionalLight } from "beiming-r3d/light";
import { Transform } from "beiming-r3d/transform";
import { Camera3d } from "beiming-r3d/camera";

function Shot() {
  return (
    <AbsoluteFill style={{ background: "#000" }}>
      <Canvas3D layered>
        <Camera3d transform={Transform.fromXyz(0, 10, 0.01).lookingAt([0, 0, 0])} projection={{ Perspective: { fov: 0.698131700797732 } }} />
        <DirectionalLight transform={Transform.fromXyz(-4, 6, 0).lookingAt([0, 0, 0])} illuminance={16000} shadow_maps_enabled />
        <Mesh3d name="ground" receiveShadow={false}><Cuboid half_size={[6, 0.05, 6]} /><StandardMaterial base_color="#ffffff" perceptual_roughness={1} /></Mesh3d>
        <Mesh3d transform={Transform.fromXyz(0, 3, 0)} name="cube"><Cuboid half_size={[0.6, 0.6, 0.6]} /><StandardMaterial base_color="#202020" /></Mesh3d>
      </Canvas3D>
    </AbsoluteFill>
  );
}
registerRoot(() => <Composition id="main" component={Shot} durationInFrames={2} fps={30} width={64} height={64} />);
