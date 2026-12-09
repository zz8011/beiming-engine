// 合成收尾（comp）的统一入口：拼接与色彩分流、编码预设、事件混音与母带、交付六件套。
export * from './stitch.mjs';
export * from './encode.mjs';
export { openFileSink, openEncoderSink, openSink, startEncoderSink } from './sink.mjs';
export * from './audio.mjs';
export * from './deliver.mjs';
export { composeMixedFilm, measureOverlayAnchorCenter, renderAnchoredOverlayFrames } from './mixed.mjs';
export { composeLayerLookFilm } from './layer-look.mjs';
export { bakeAgxLut, SHAPER } from './lut/bake-agx.mjs';
export { ensureViewChain } from './lut/view-chain.mjs';
export * from './profiles.mjs';
export { MAX_SERVE_LINE_BYTES, WORKER_PATH, executeCompJob, reapWorkerTree, reapWorkerTreeSync, resolveArtifactRef, runCompWorkerJob, runCompWorkerJobSync } from './worker.mjs';
