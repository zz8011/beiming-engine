// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: Apache-2.0
//
// 自适应采样：样本的分类、像素的误差与收敛之后的邻域扩张，照 Cycles（Blender v5.2.3）内核源码逐行移植；这些源文件都是 Apache-2.0。
// 行号指 intern/cycles/ 下的文件。纯函数，不带绑定。内核只在编译开关 adaptive_sampling 的变体里拼进它（path/src/gpu.rs 的 ADAPTIVE），
// 读写输出缓冲的入口在 path/shaders/film.wgsl；函数级比对外壳把它与同目录的 WGSL 文件拼在一起编译。

// kernel/sample/pattern.h:163-187: sample_is_class_A。样本分成 A、B 两类，每 4 个连续的样本号里恰有 2 个是 A 类；
// A 类样本颜色的累加和乘 2 与全部样本的累加和比，估计这个像素还剩多少噪声
fn sample_is_class_A(sample: u32) -> bool {
  return (countOneBits(sample & 0xaaaaaaaau) & 1u) != 0u;
}

// kernel/film/adaptive_sampling.h:56-86: film_adaptive_sampling_convergence_check 里的误差（「A hierarchical automatic stopping
// condition for Monte Carlo global illumination」2.1 节），收敛与否由调用处比：误差小于阈值（film.wgsl 的 adaptive_check）。
// I 是全部样本颜色的累加和，A 是 A 类样本颜色累加和的 2 倍，sample 是样本数。原式的 intensity_scale 是 exposure / sample：
// 场景包不带 Cycles 的胶片曝光，取它的缺省值 1。
// 北冥：三个分量之和是负数时原式开方得非数、判不收敛；着色语言里负数开方的结果不确定，这里直接返回浮点最大值，判法相同
fn film_adaptive_sampling_error(I: vec3f, A: vec3f, sample: f32) -> f32 {
  let intensity_scale = 1.0 / sample;

  let error_difference = (abs(I.x - A.x) + abs(I.y - A.y) + abs(I.z - A.z)) * intensity_scale;
  let intensity = (I.x + I.y + I.z) * intensity_scale;
  if (intensity < 0.0) {
    return 3.4028234663852886e38;
  }

  var error_normalize: f32;
  if (intensity < 1.0) {
    error_normalize = sqrt(intensity);
  }
  else {
    error_normalize = intensity;
  }

  return error_difference / (0.0001 + error_normalize);
}

// kernel/film/adaptive_sampling.h:91-157: film_adaptive_sampling_filter_x、_y（两趟的盒式扩张）落在一个像素上的结果：自己或前后
// 相邻的像素还要采（收敛标记是 0），这个像素就要采（标记写 0），否则标记不变。原文一条线程顺着一行（一列）原地改，改出来的不再
// 往后传，所以每个像素看的是改之前的三个；内核一个像素一条线程，读一格、写另一格（film.wgsl 的 adaptive_filter_x、_y）。
// 画面边上缺的邻居传 1（已收敛）
fn film_adaptive_sampling_dilate(prev: f32, flag: f32, next: f32) -> f32 {
  if (prev == 0.0 || flag == 0.0 || next == 0.0) {
    return 0.0;
  }
  return flag;
}

// 函数级比对用：一行 16 个像素的收敛标记逐个过 film_adaptive_sampling_dilate（两端缺的邻居当已收敛），对 Cycles 的 filter_x
// 扫一行、filter_y 扫一列
fn film_adaptive_sampling_filter_row(a: vec4f, b: vec4f, c: vec4f, d: vec4f) -> array<f32, 16> {
  var v = array<f32, 16>(a.x, a.y, a.z, a.w, b.x, b.y, b.z, b.w, c.x, c.y, c.z, c.w, d.x, d.y, d.z, d.w);
  var o: array<f32, 16>;
  for (var i = 0; i < 16; i++) {
    var prev = 1.0;
    var next = 1.0;
    if (i > 0) {
      prev = v[i - 1];
    }
    if (i < 15) {
      next = v[i + 1];
    }
    o[i] = film_adaptive_sampling_dilate(prev, v[i], next);
  }
  return o;
}
