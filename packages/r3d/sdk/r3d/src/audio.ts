// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-r3d/audio (bevy_audio; beiming-r3d plays it with seedling on its own mixer): sound.
export { Audio, type AudioProps, type VolumeProp } from "@beiming-r3d/video/media";
export * from "@beiming-r3d/audio/mix";
export * from "@beiming-r3d/audio/song";
export * from "@beiming-r3d/audio/seedling";
export * from "@beiming-r3d/audio/speech";
export * as Tone from "@beiming-r3d/audio/tone";
export * as music from "@beiming-r3d/audio/music";
