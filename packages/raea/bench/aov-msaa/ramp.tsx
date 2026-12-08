// #159: a multisampled 3D camera (no AO or <AntiAliasing>) whose post-processing changes on every frame (a bloom ramp),
// rendered with --aov and with BEIMING_RAEA_PASS (check.sh). Its frames read the camera's rows through beiming-raea-sys-post's sync.
import { AbsoluteFill, interpolate, registerRoot, Composition, useCurrentFrame } from "beiming-raea";
import { Bloom, Canvas3D, ToneMapping, manifold } from "beiming-raea/3d";
import { Camera3d } from "beiming-raea/camera";
import { AmbientLight, DirectionalLight } from "beiming-raea/light";
import { Mesh3d } from "beiming-raea/mesh";
import { StandardMaterial } from "beiming-raea/pbr";
import { Transform } from "beiming-raea/transform";

const GROUND = manifold.box(20, 1, 20).move(0, -0.5, 0);
const BOX = manifold.box(1.5, 1.5, 1.5);

function Ramp() {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: "#202830" }}>
      <Canvas3D>
        <Camera3d transform={Transform.fromXyz(6, 3, 8).lookingAt([0, 0.8, 0], [0, 1, 0])} projection={{ Perspective: { fov: 0.8, near: 0.1, far: 100 } }} />
        <DirectionalLight name="sun" transform={Transform.fromXyz(10, 20, 5).lookingAt([0, 0, 0], [0, 1, 0])} illuminance={20000} shadow_maps_enabled />
        <AmbientLight brightness={200} />
        <Mesh3d name="ground" shape={GROUND}><StandardMaterial base_color="#6a7a50" perceptual_roughness={0.9} /></Mesh3d>
        <Mesh3d name="box" shape={BOX} transform={Transform.fromXyz(-1.5 + f * 0.2, 0.75, 0)}><StandardMaterial base_color="#d03020" emissive="#ffe0a0" emissive_intensity={4} /></Mesh3d>
        <ToneMapping mode="agx" />
        <Bloom intensity={interpolate(f, [0, 9], [0.1, 0.6])} threshold={0.8} />
      </Canvas3D>
    </AbsoluteFill>
  );
}

registerRoot(() => <Composition id="ramp" component={Ramp} width={320} height={180} fps={30} durationInFrames={10} />);
