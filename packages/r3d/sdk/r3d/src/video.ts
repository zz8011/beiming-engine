// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-r3d/video (beiming-r3d's own; Bevy has no video crate): time-shifted sequences and footage.
export { Sequence, Series, Loop, Freeze, type SequenceProps, type SequenceLayout, type SeriesSequenceProps, type LoopProps, type FreezeProps } from "@beiming-r3d/video/timeline";
export { Video, type VideoProps, type VideoMatte, type MediaProps } from "@beiming-r3d/video/media";
