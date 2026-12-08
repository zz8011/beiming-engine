// 标准答案程序的成像一组（ref.cpp 包含它，表名 imaging_table）：像素滤波的三个滤波函数与建表、内核查滤波表、贡献的夹取、自适应采样的
// 样本分类、误差与扩张，相机在快门里变焦。
// 滤波函数与建表在宿主侧的 scene/film.cpp 里，是 static 函数：build.mjs 从源码缓存原样截出那一段，生成 cycles_film_filter.h；
// 这里直接调那几个真函数，不抄函数体。查表与夹取调内核的真函数（kernel/util/lookup_table.h、kernel/film/light_passes.h）。
#pragma once

#include "kernel/camera/camera.h"
#include "kernel/film/adaptive_sampling.h"
#include "kernel/film/light_passes.h"
#include "kernel/sample/pattern.h"
#include "kernel/util/lookup_table.h"

#include "cycles_film_filter.h"

/* 查表比对用的三张滤波表，接在 lut 的末尾：盒式宽 2、高斯宽 1.5、Blackman-Harris 宽 1.5（与 fncheck/registry.mjs 的
 * FILTER_TABLES 同序）。被测一侧拿 filter_table 一项按同样的参数建出的表（就是这三张）查 */
static const float filter_tables_fixed[3][2] = {{float(FILTER_BOX), 2.0f}, {float(FILTER_GAUSSIAN), 1.5f}, {float(FILTER_BLACKMAN_HARRIS), 1.5f}};
static int filter_table_offset[3];

static void init_imaging_tables()
{
  ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
  for (int k = 0; k < 3; k++) {
    const vector<float> t = filter_table(FilterType(int(filter_tables_fixed[k][0])), filter_tables_fixed[k][1]);
    filter_table_offset[k] = add_table(t.data(), t.size());
  }
  g->lookup_table.data = lut.data();
  g->lookup_table.width = int(lut.size());
}

/* 夹取：两个上限写进内核全局数据的 integrator（就是 Cycles 内核读的那两格），再调真函数 */
static void clamp_light(const float *i, float *o)
{
  ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
  g->data.integrator.sample_clamp_direct = i[4];
  g->data.integrator.sample_clamp_indirect = i[5];
  Spectrum L = get3(i);
  film_clamp_light(kg, &L, int(i[3]));
  put3(o, L);
}

/* 自适应采样：几个像素的渲染缓冲，三个通道照 Cycles 的排法写进内核全局数据的 film（combined 4 个数、自适应辅助 4 个数、样本数 1 个数），
 * 胶片曝光取 Cycles 的缺省 1（核心的场景包不带它，见 shaders/adaptive.wgsl），再调真函数 */
static const int ADAPTIVE_STRIDE = 9;
static void adaptive_film()
{
  ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
  g->data.film.pass_combined = 0;
  g->data.film.pass_adaptive_aux_buffer = 4;
  g->data.film.pass_sample_count = 8;
  g->data.film.pass_stride = ADAPTIVE_STRIDE;
  g->data.film.exposure = 1.0f;
}

/* 误差：film_adaptive_sampling_convergence_check 只交出「误差 < 阈值」。收敛的最小阈值是误差往上的下一个浮点数，对阈值的位二分出它、
 * 退一位就是真函数算出的误差。每问一次先把收敛标记清回 0（真函数写它；reset 为 0 时已收敛的像素不再判）。误差不是有限数时交非数 */
static void adaptive_error(const float *i, float *o)
{
  adaptive_film();
  float buffer[ADAPTIVE_STRIDE] = {i[0], i[1], i[2], 0.0f, i[3], i[4], i[5], 0.0f, __uint_as_float(uint(i[6]))};
  const auto converged = [&](const uint bits) {
    buffer[7] = 0.0f;
    return film_adaptive_sampling_convergence_check(kg, buffer, 0, 0, __uint_as_float(bits), 0, 0, 1);
  };
  uint lo = 0, hi = 0x7f800000u;
  if (!converged(hi)) {
    o[0] = __uint_as_float(0x7fc00000u);
    return;
  }
  while (hi - lo > 1) {
    const uint mid = lo + (hi - lo) / 2;
    (converged(mid) ? hi : lo) = mid;
  }
  o[0] = __uint_as_float(hi - 1);
}

/* 扩张：16 个像素排成一行（filter_x，y = 0、行宽 16）或一列（filter_y，x = 0、行宽 1），收敛标记放进自适应辅助的 w，扫完读回 */
static void adaptive_filter(const float *i, float *o, const bool column)
{
  adaptive_film();
  float buffer[16 * ADAPTIVE_STRIDE] = {};
  for (int k = 0; k < 16; k++) buffer[k * ADAPTIVE_STRIDE + 7] = i[k];
  if (column) film_adaptive_sampling_filter_y(kg, buffer, 0, 0, 16, 0, 1);
  else film_adaptive_sampling_filter_x(kg, buffer, 0, 0, 16, 0, 16);
  for (int k = 0; k < 16; k++) o[k] = buffer[k * ADAPTIVE_STRIDE + 7];
}

/* 相机在快门里变焦：Cycles 的透视运动。快门打开、正中、关上三个时刻的视角各编成一个光栅到相机的投影（scene/camera.cpp 第 251 到 265 行
 * 与第 411 到 419 行），kernel/camera/camera.h 的 camera_sample_perspective 按射线的时刻在相邻两个之间插值。光栅到屏幕取恒等（视平面
 * 与相机框都是 [0, 1]²、分辨率 1×1 时，scene/camera.cpp 第 235 到 247 行算出来就是它；三个时刻共用这一个），光栅点 (0, 1) 落在视场
 * 上沿，那里射线方向的 y / z 就是那一刻半视角的正切。景深关着（光圈 0），相机不动；近、远裁剪取 0.1 与 100（读数与它们无关） */
static float perspective_motion_half_tan(const float pre, const float center, const float post, const float time)
{
  ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
  const float nearclip = 0.1f, farclip = 100.0f;
  KernelCamera &cam = g->data.cam;
  cam = {};
  cam.rastertocamera = projection_inverse(projection_perspective(center, nearclip, farclip));
  cam.perspective_pre = projection_inverse(projection_perspective(pre, nearclip, farclip));
  cam.perspective_post = projection_inverse(projection_perspective(post, nearclip, farclip));
  cam.have_perspective_motion = 1;
  cam.cameratoworld = transform_identity();
  cam.differential_scale = 1.0f;
  Ray ray = {};
  ray.time = time;
  camera_sample_perspective(kg, make_float2(0.0f, 1.0f), zero_float2(), &ray);
  return ray.D.y / ray.D.z;
}

/* 输入是相邻两个关键时刻的视角 a、b 与之间的位置 s：o[0] 放在快门前半段（打开那一刻 a、正中 b，时刻 s / 2），o[1] 放在后半段
 * （正中 a、关上那一刻 b，时刻 1/2 + s / 2），两支插值各比一次 */
static void half_tan_between(const float *i, float *o)
{
  o[0] = perspective_motion_half_tan(i[0], i[1], i[1], i[2] * 0.5f);
  o[1] = perspective_motion_half_tan(i[0], i[0], i[1], 0.5f + i[2] * 0.5f);
}

static_assert(FILTER_TABLE_SIZE == 1024, "filter_table 一项的输出个数照 kernel/types.h 写成 1024");

static const Entry imaging_table[] = {
    {"filter_func_box", 2, 1, [](const float *i, float *o) { o[0] = filter_func_box(i[0], i[1]); }},
    {"filter_func_gaussian", 2, 1, [](const float *i, float *o) { o[0] = filter_func_gaussian(i[0], i[1]); }},
    {"filter_func_blackman_harris", 2, 1, [](const float *i, float *o) { o[0] = filter_func_blackman_harris(i[0], i[1]); }},
    {"filter_table", 2, 1024, [](const float *i, float *o) {
       const vector<float> t = filter_table(FilterType(int(i[0])), i[1]);
       memcpy(o, t.data(), sizeof(float) * FILTER_TABLE_SIZE);
     }},
    {"filter_table_read_box", 1, 1, [](const float *i, float *o) { o[0] = lookup_table_read(kg, i[0], filter_table_offset[0], FILTER_TABLE_SIZE); }},
    {"filter_table_read_gaussian", 1, 1, [](const float *i, float *o) { o[0] = lookup_table_read(kg, i[0], filter_table_offset[1], FILTER_TABLE_SIZE); }},
    {"filter_table_read_blackman_harris", 1, 1, [](const float *i, float *o) { o[0] = lookup_table_read(kg, i[0], filter_table_offset[2], FILTER_TABLE_SIZE); }},
    {"film_clamp_light", 6, 3, clamp_light},
    {"sample_is_class_A", 1, 1, [](const float *i, float *o) { o[0] = sample_is_class_A(SAMPLING_PATTERN_SOBOL_BURLEY, int(i[0])) ? 2.0f : 1.0f; }},
    {"film_adaptive_sampling_error", 7, 1, adaptive_error},
    {"film_adaptive_sampling_filter_x", 16, 16, [](const float *i, float *o) { adaptive_filter(i, o, false); }},
    {"film_adaptive_sampling_filter_y", 16, 16, [](const float *i, float *o) { adaptive_filter(i, o, true); }},
    {"half_tan_between", 3, 2, half_tan_between},
};
