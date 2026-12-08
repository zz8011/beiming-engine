// The cornell set drawn by beiming-raea with nothing baked: the "before" frame (docs/bake.feature BK0, apps/lightbake/sets.json).
import { AbsoluteFill, Composition, registerRoot } from "beiming-raea";
import { Look, Parts } from "./parts/cornell";

function Shot() {
  return (
    <AbsoluteFill style={{ background: "#000000" }}>
      <Look />
      <Parts />
    </AbsoluteFill>
  );
}

registerRoot(() => <Composition id="cornell" component={Shot} width={1280} height={720} fps={30} durationInFrames={1} />);
