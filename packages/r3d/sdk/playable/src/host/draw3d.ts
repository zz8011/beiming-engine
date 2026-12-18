// What the host asks of whatever draws a playable's 3D (docs/playables.feature PA15): the export bundles a drawer
// only when its lint found a 3D kind, so a 2D game's page carries no renderer at all.

/** One drawer on the stage's canvas, under the page */
export interface Draw3d {
  /** The canvas sized to the composition, drawn at the screen's pixels (`scale` of the composition's) */
  fit(width: number, height: number, scale: number): void;
  /** The page's data-3d parts at this frame, read into the drawer's scene; true when there is any 3D to draw */
  sync(page: HTMLElement, seconds: number): boolean;
  /** Draws the scene synced last */
  draw(): void;
}

/** Makes the drawer on the stage's canvas */
export type MakeDraw3d = (canvas: HTMLCanvasElement) => Draw3d;
