// 保留此转发入口：已上锁 measured 卡 time.timeline（beiming/cards/time/timeline/evaluate.mjs）引用它，锁卡不许改，等该卡下次正式晋升时一起去掉。
// 兼容薄转发入口：具体实现统一收拢在 core/kernel/time.mjs（BM-SPEC-2026-CORE-02 §1.2 & §4.2 INV-01）。
export {
  frameToRationalSeconds,
  frameToSampleIndex,
  frameToSeconds,
  globalFrame,
  hold,
  normalizeFrameSub,
  parseRationalFps,
  shotShutterAt,
  shutterFrameSamples,
  shutterSubs,
} from '../../../core/kernel/time.mjs';
