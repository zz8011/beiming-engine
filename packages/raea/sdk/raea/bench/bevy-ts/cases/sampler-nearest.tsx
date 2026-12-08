// gap: SH5
// How a map is read (a texture field's { path, sampler }, beiming-raea-sys-sampler): checker2.png, a 2 x 2 checker (white
// top left), stretched over a 2 m square that fills most of the frame, filter "nearest": hard: the pixels either side of the middle are white and black.
// probe: 29 20 r>150 g>150
// probe: 35 20 r<40 g<40
// probe: 35 44 r>150
import { AbsoluteFill, Composition, registerRoot } from "beiming-raea";

import { Mesh3d, Plane3d } from "beiming-raea/mesh";
import { Transform } from "beiming-raea/transform";
import { Camera3d } from "beiming-raea/camera";
import { StandardMaterial } from "beiming-raea/pbr";

function Shot() {
  return (
    <AbsoluteFill style={{ background: "#000" }}>
      <>
        <Camera3d transform={Transform.fromXyz(0, 0, 3).lookingAt([0, 0, 0])} projection={{ Perspective: { fov: 0.698131700797732 } }} />
        <Mesh3d>
          <Plane3d normal={[0, 0, 1]} half_size={[1, 1]} />
          <StandardMaterial base_color="#cccccc" base_color_texture={{ path: "checker2.png", sampler: { filter: "nearest" } }} unlit />
        </Mesh3d>
      </>
    </AbsoluteFill>
  );
}
registerRoot(() => <Composition id="main" component={Shot} durationInFrames={2} fps={30} width={64} height={64} />);
