// 过渡期薄转发：EXR 单部件扫描线读写已落到 core/comp/exr.mjs（PERF-03 的 RAW 快速写出）。
// 这里只做 re-export，读写格式、通道名契约与报错文案逐字不变，既有调用方无需改动。
export { isPassChannel, readExr, writeExr } from '../../../core/comp/exr.mjs';
