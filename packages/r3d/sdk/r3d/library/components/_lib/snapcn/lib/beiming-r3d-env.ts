// From snapcn (https://github.com/shadcn-labs/snapcn), MIT, (c) 2026 Sri Nath: see ../../../CREDITS.md. Changed for beiming-r3d: imports, fonts, an environment stand-in.
// stands in for Remotion's getRemotionEnvironment: beiming-r3d renders headlessly, never a studio or a player
export const getRemotionEnvironment = () => ({ isStudio: false, isPlayer: false, isRendering: true, isReadOnlyStudio: false, isClientSideRendering: false });
