// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-raea/state (bevy_state): states and their transitions, stepped by frame.
export * from "@beiming-raea/app/machine";
export { useGameState, useGameEvents, stepAll, type Playtest } from "@beiming-raea/app/games";
