// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-raea/audio (bevy_audio; beiming-raea plays it with seedling on its own mixer): sound.
export { Audio, type AudioProps, type VolumeProp } from "@beiming-raea/video/media";
export * from "@beiming-raea/audio/mix";
export * from "@beiming-raea/audio/song";
export * from "@beiming-raea/audio/seedling";
export * from "@beiming-raea/audio/speech";
export * as Tone from "@beiming-raea/audio/tone";
export * as music from "@beiming-raea/audio/music";
