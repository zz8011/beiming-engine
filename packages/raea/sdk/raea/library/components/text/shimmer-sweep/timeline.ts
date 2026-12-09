// From remocn (https://github.com/Remocn/remocn), MIT, (c) 2026 Remocn: see ../../CREDITS.md. Changed for beiming-raea: imports and fonts.
import { defineTimeline } from "../../_lib/timeline";

// The shine crossing the text once. Frames on the 30 fps scene timeline,
// after `speed`. The ids are public: a saved `timing` prop refers to them.

export type ShimmerSweepElementId = "sweep";

export interface ShimmerSweepTimingProps {
  text: string;
}

/** Share of the scene the sweep takes; the rest holds the plain text. */
const SWEEP = 0.8;

export const shimmerSweepTimeline = defineTimeline<
  ShimmerSweepElementId,
  ShimmerSweepTimingProps
>(({ text }, { length }) => [
  {
    id: "sweep",
    lane: "Shine",
    label: text,
    start: 0,
    length: length * SWEEP,
  },
]);
