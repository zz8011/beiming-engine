// From snapcn (https://github.com/shadcn-labs/snapcn), MIT, (c) 2026 Sri Nath: see ../../../CREDITS.md. Changed for beiming-raea: imports, fonts, an environment stand-in.
// stands in for Remotion's getRemotionEnvironment: beiming-raea renders headlessly, never a studio or a player
export const getRemotionEnvironment = () => ({ isStudio: false, isPlayer: false, isRendering: true, isReadOnlyStudio: false, isClientSideRendering: false });
