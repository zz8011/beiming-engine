// 标准答案程序：直接包含 Cycles 内核的真实头文件、调用真实函数（不抄函数体），按函数标识分发。
// 用法：ref <函数标识> < 输入 > 输出。输入是小端 float32 流，每组 n_in 个；输出每组 n_out 个。
// 退出码：0 成功；1 函数标识不认识；2 最后一组不完整。
// 要闭包结构体或查找表的函数，在这里填好真的 MicrofacetBsdf、FresnelF82Tint 和内核全局数据，再调真函数；面光填真的 KernelLight 与 Ray；
// 阴影射线的起点偏移填真的 ShaderData 与一个三角形的内核数据（顶点、角法线的压缩码、物体）。
/* kernel/light/sample.h 经 util/half.h 在 arm64 上直接用 NEON 的内建函数（__ARM_NEON 那一支），头文件本身不包含 arm_neon.h：
 * Cycles 的构建靠 util/simd.h 带进来，这里没开 SSE 那一套，先自己包含 */
#if defined(__ARM_NEON)
#  include <arm_neon.h>
#endif
#include "kernel/device/cpu/compat.h"
#include "kernel/device/cpu/globals.h"
#include "kernel/types.h"
#include "kernel/closure/bsdf.h"
#include "kernel/closure/bsdf_diffuse.h"
#include "kernel/closure/bsdf_microfacet.h"
#include "kernel/closure/bssrdf.h"
#include "kernel/closure/emissive.h"
#include "kernel/closure/volume.h"
#include "kernel/closure/volume_util.h"
#include "kernel/light/area.h"
#include "kernel/light/point.h"
#include "kernel/light/sample.h"
#include "kernel/light/sun.h"
#include "kernel/bvh/util.h"
#include "kernel/integrator/shade_surface.h"
#include "kernel/integrator/shade_volume.h"
#include "kernel/sample/mapping.h"
#include "util/projection.h"
#include "util/math_intersect.h"
#include "util/transform.h"

// 宿主侧的预计算表原文（static const float 数组），Cycles 的 scene/shader.cpp 也是这样包含它的
#include "scene/shader.tables"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

using namespace ccl;

struct Entry {
  const char *id;
  int n_in, n_out;
  void (*fn)(const float *i, float *o);
};

static float2 get2(const float *i) { return make_float2(i[0], i[1]); }
static float3 get3(const float *i) { return make_float3(i[0], i[1], i[2]); }
static void put2(float *o, const float2 v) { o[0] = v.x; o[1] = v.y; }
static void put3(float *o, const float3 v) { o[0] = v.x; o[1] = v.y; o[2] = v.z; }

/* 内核全局数据：只填查表用到的 lookup_table 与 data.tables。表按 scene/tables.cpp 的 add_table 那样原样拷进一个
 * float 数组，偏移写进 data.tables（Cycles 会按块对齐偏移，偏移取多少不影响查到的值）。
 * 不构造整个 ThreadKernelGlobalsCPU：它的构造函数和成员（性能统计、Cycles 的分配器）要链接宿主库。用到的两个成员都是
 * 平凡类型，零初始化的存储就是它们的默认值。 */
static std::vector<float> lut;
alignas(ThreadKernelGlobalsCPU) static unsigned char kg_storage[sizeof(ThreadKernelGlobalsCPU)];
static KernelGlobals kg = reinterpret_cast<const ThreadKernelGlobalsCPU *>(kg_storage);

static int add_table(const float *data, const size_t size)
{
  const int offset = int(lut.size());
  lut.insert(lut.end(), data, data + size);
  return offset;
}

static void init_tables()
{
  ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
  g->data.tables.ggx_E = add_table(table_ggx_E, 1024);
  g->data.tables.ggx_Eavg = add_table(table_ggx_Eavg, 32);
  g->data.tables.ggx_gen_schlick_ior_s = add_table(table_ggx_gen_schlick_ior_s, 4096);
  g->data.tables.ggx_gen_schlick_s = add_table(table_ggx_gen_schlick_s, 4096);
  g->data.tables.ggx_glass_E = add_table(table_ggx_glass_E, 4096);
  g->data.tables.ggx_glass_Eavg = add_table(table_ggx_glass_Eavg, 256);
  g->data.tables.ggx_glass_inv_E = add_table(table_ggx_glass_inv_E, 4096);
  g->data.tables.ggx_glass_inv_Eavg = add_table(table_ggx_glass_inv_Eavg, 256);
  g->lookup_table.data = lut.data();
  g->lookup_table.width = int(lut.size());
}

/* 金属闭包：照 Metallic 节点的 F82 分支（kernel/svm/closure.h）那样，先 bsdf_microfacet_ggx_setup，ior 取 1，
 * 再挂上 F82-tint 菲涅耳（无薄膜）。b 直接给，相当于 bsdf_microfacet_setup_fresnel_f82_tint 已经算过它。 */
struct Metal {
  ShaderClosure sc = {};
  FresnelF82Tint fresnel = {};
  MicrofacetBsdf *bsdf = (MicrofacetBsdf *)&sc;

  Metal(const float3 N, const float alpha)
  {
    bsdf->N = N;
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = bsdf->alpha_y = alpha;
    bsdf->ior = 1.0f;
    bsdf_microfacet_ggx_setup(bsdf);
  }
  Metal(const float3 N, const float alpha, const float3 f0, const float3 b, const float energy_scale) : Metal(N, alpha)
  {
    fresnel.f0 = f0;
    fresnel.b = b;
    bsdf->fresnel_type = MicrofacetFresnel::F82_TINT;
    bsdf->fresnel = &fresnel;
    bsdf->energy_scale = energy_scale;
  }
  Metal(const float3 N, const float3 T, const float alpha_x, const float alpha_y)
  {
    bsdf->N = N;
    bsdf->T = T;
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = alpha_x;
    bsdf->alpha_y = alpha_y;
    bsdf->ior = 1.0f;
    bsdf_microfacet_ggx_setup(bsdf);
  }
  Metal(const float3 N, const float3 T, const float alpha_x, const float alpha_y, const float3 f0, const float3 b, const float energy_scale)
      : Metal(N, T, alpha_x, alpha_y)
  {
    fresnel.f0 = f0;
    fresnel.b = b;
    bsdf->fresnel_type = MicrofacetFresnel::F82_TINT;
    bsdf->fresnel = &fresnel;
    bsdf->energy_scale = energy_scale;
  }
};

/* 电介质高光：照原理化 BSDF 的高光分支（kernel/svm/closure.h）那样，先 bsdf_microfacet_ggx_setup（只有反射），
 * 再挂上广义 Schlick 菲涅耳（无薄膜）。输入依次是 ior、f0、f90、exponent、reflection_tint、transmission_tint（14 个 float） */
struct Dielectric {
  ShaderClosure sc = {};
  FresnelGeneralizedSchlick fresnel = {};
  MicrofacetBsdf *bsdf = (MicrofacetBsdf *)&sc;

  Dielectric(const float3 N, const float alpha, const float *i, const float energy_scale = 1.0f)
      : Dielectric(N, zero_float3(), alpha, alpha, i, energy_scale)
  {
  }
  Dielectric(const float3 N, const float3 T, const float alpha_x, const float alpha_y, const float *i, const float energy_scale = 1.0f)
  {
    bsdf->N = N;
    bsdf->T = T;
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = alpha_x;
    bsdf->alpha_y = alpha_y;
    bsdf->ior = i[0];
    bsdf_microfacet_ggx_setup(bsdf);
    fresnel.f0 = get3(i + 1);
    fresnel.f90 = get3(i + 4);
    fresnel.exponent = i[7];
    fresnel.reflection_tint = get3(i + 8);
    fresnel.transmission_tint = get3(i + 11);
    bsdf->fresnel_type = MicrofacetFresnel::GENERALIZED_SCHLICK;
    bsdf->fresnel = &fresnel;
    bsdf->energy_scale = energy_scale;
  }
};

/* 玻璃闭包：CLOSURE_BSDF_MICROFACET_GGX_GLASS_ID + GENERALIZED_SCHLICK（无薄膜、各向同性）。
 * 输入 i 依次是 ior、f0、f90、exponent、reflection_tint、transmission_tint（14 个 float） */
struct Glass {
  ShaderClosure sc = {};
  FresnelGeneralizedSchlick fresnel = {};
  MicrofacetBsdf *bsdf = (MicrofacetBsdf *)&sc;

  Glass(const float3 N, const float alpha, const float *i, const float energy_scale = 1.0f)
  {
    bsdf->N = N;
    bsdf->T = zero_float3();
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = bsdf->alpha_y = alpha;
    bsdf->ior = i[0];
    bsdf_microfacet_ggx_glass_setup(bsdf);
    fresnel.f0 = get3(i + 1);
    fresnel.f90 = get3(i + 4);
    fresnel.exponent = i[7];
    fresnel.reflection_tint = get3(i + 8);
    fresnel.transmission_tint = get3(i + 11);
    bsdf->fresnel_type = MicrofacetFresnel::GENERALIZED_SCHLICK;
    bsdf->fresnel = &fresnel;
    bsdf->energy_scale = energy_scale;
  }
};

/* 纯折射闭包：CLOSURE_BSDF_MICROFACET_GGX_REFRACTION_ID + FRESNEL_NONE */
struct Refraction {
  ShaderClosure sc = {};
  MicrofacetBsdf *bsdf = (MicrofacetBsdf *)&sc;

  Refraction(const float3 N, const float alpha, const float ior)
  {
    bsdf->N = N;
    bsdf->T = zero_float3();
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = bsdf->alpha_y = alpha;
    bsdf->ior = ior;
    bsdf_microfacet_ggx_refraction_setup(bsdf);
  }
};

/* 常菲涅耳纯反射闭包：CLOSURE_BSDF_MICROFACET_GGX_ID + FRESNEL_NONE（薄壁玻璃反射叶用） */
struct ConstantReflect {
  ShaderClosure sc = {};
  MicrofacetBsdf *bsdf = (MicrofacetBsdf *)&sc;

  ConstantReflect(const float3 N, const float alpha, const float energy_scale = 1.0f)
  {
    bsdf->N = N;
    bsdf->T = zero_float3();
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = bsdf->alpha_y = alpha;
    bsdf->ior = 1.0f;
    bsdf_microfacet_ggx_setup(bsdf);
    bsdf->energy_scale = energy_scale;
  }
};

/* 薄壁玻璃透射闭包：CLOSURE_BSDF_THIN_GLASS_TRANSMISSION_ID + FRESNEL_NONE（N_neg 为 -valid_reflection_N） */
struct ThinGlassTrans {
  ShaderClosure sc = {};
  MicrofacetBsdf *bsdf = (MicrofacetBsdf *)&sc;

  ThinGlassTrans(const float3 N_neg, const float alpha, const float energy_scale = 1.0f)
  {
    bsdf->N = N_neg;
    bsdf->T = zero_float3();
    bsdf->weight = one_spectrum();
    bsdf->sample_weight = 1.0f;
    bsdf->alpha_x = bsdf->alpha_y = saturatef(alpha);
    bsdf->ior = 1.0f;
    bsdf->fresnel_type = MicrofacetFresnel::NONE;
    bsdf->energy_scale = energy_scale;
    bsdf->type = CLOSURE_BSDF_THIN_GLASS_TRANSMISSION_ID;
  }
};

/* 漫反射闭包：bsdf_diffuse_setup 只填 N 与 type */
static ShaderClosure diffuse(const float3 N)
{
  ShaderClosure sc = {};
  sc.N = N;
  sc.type = CLOSURE_BSDF_DIFFUSE_ID;
  sc.weight = one_spectrum();
  sc.sample_weight = 1.0f;
  return sc;
}

/* 凹凸阴影项要的着色点：bump_shadowing_term 只读 sd->N、sd->type、sd->flag。ShaderData 很大（带整个闭包数组），
 * 放在静态存储里（零初始化），每组只改这三样；图元取三角形（不是曲线），凹凸校正标志开着（Blender 的默认，内核里视为开） */
static ShaderData bump_sd;
static const ShaderData *bump_shader_data(const float3 Ns)
{
  bump_sd.N = Ns;
  bump_sd.type = PRIMITIVE_TRIANGLE;
  bump_sd.flag = SD_USE_BUMP_MAP_CORRECTION;
  return &bump_sd;
}

/* 求值：返回零时 Cycles 不写 *pdf，这里预置 0 */
static void eval_out(float *o, const Spectrum eval, const float pdf)
{
  put3(o, eval);
  o[3] = pdf;
}

/* 采样：返回 LABEL_NONE 时 Cycles 不保证 eval、wo、pdf 有意义（半球检查不过时 wo 已经写了），这里一律写 0 */
static void sample_out(float *o, const int label, const Spectrum eval, const float3 wo, const float pdf)
{
  o[0] = float(label);
  put3(o + 1, label == LABEL_NONE ? zero_spectrum() : eval);
  put3(o + 4, label == LABEL_NONE ? zero_float3() : wo);
  o[7] = label == LABEL_NONE ? 0.0f : pdf;
}

/* 矩形面光：输入依次是 co、axis_u、len_u、axis_v、len_v、dir、invarea（15 个 float），无聚拢（normalize_spread = 0），
 * tan_half_spread 只在椭圆那一支读，取 0。KernelLight 里有联合体，先整块清零 */
static KernelLight area_light(const float *i)
{
  KernelLight k;
  memset(&k, 0, sizeof(k));
  k.type = LIGHT_AREA;
  k.co = get3(i);
  k.area.axis_u = get3(i + 3);
  k.area.len_u = i[6];
  k.area.axis_v = get3(i + 7);
  k.area.len_v = i[10];
  k.area.dir = get3(i + 11);
  k.area.invarea = i[14];
  return k;
}

/* 点光：输入依次是 co、spot.radius、spot.eval_fac（5 个 float），不是球形（is_sphere 为假）。平行光：co、sun.one_minus_cosangle、
 * sun.eval_fac；求交后的求值另要 sun.angle（半角）与 sun.pdf。KernelLight 里有联合体，先整块清零 */
static KernelLight point_light(const float *i)
{
  KernelLight k;
  memset(&k, 0, sizeof(k));
  k.type = LIGHT_POINT;
  k.co = get3(i);
  k.spot.radius = i[3];
  k.spot.eval_fac = i[4];
  k.spot.is_sphere = false;
  return k;
}
static KernelLight sun_light(const float3 co, const float one_minus_cosangle, const float eval_fac, const float angle, const float pdf)
{
  KernelLight k;
  memset(&k, 0, sizeof(k));
  k.type = LIGHT_SUN;
  k.co = co;
  k.sun.one_minus_cosangle = one_minus_cosangle;
  k.sun.eval_fac = eval_fac;
  k.sun.angle = angle;
  k.sun.pdf = pdf;
  return k;
}
/* 点光、平行光的采样：LightSample 的 P、Ng、t、D、pdf、eval_fac（12 个 float） */
static void lamp_sample_out(float *o, const LightSample &ls)
{
  put3(o, ls.P);
  put3(o + 3, float3(ls.Ng));
  o[6] = ls.t;
  put3(o + 7, ls.D);
  o[10] = ls.pdf;
  o[11] = ls.eval_fac;
}

/* 阴影射线起点偏移要的一个三角形：物体 0、图元 0，顶点 V 与角法线（SD_OBJECT_HAS_CORNER_NORMALS）放进内核数据，世界空间
 * （SD_OBJECT_TRANSFORM_APPLIED，不再变换）。Cycles 的角法线是压缩码（util/types_normal.h 的 packed_normal：两个 16 位整数），
 * 输入直接给码的两半 dx、dy（每个法线两个 float），连同解码之后的法线 N（被测一侧用它；生成一侧照 SIMD 版逐步舍入算出来）；这里
 * 先按码解一遍，与给的 N 不逐位相同时整组输出非数（输入的生成写错了），不拿码去对不上的法线比。物体的 shadow_terminator_geometry_offset 取 cutoff */
static KernelObject tri_object;
static packed_uint3 tri_vindex_data[1];
static packed_float3 tri_verts_data[3];
static packed_normal tri_normal_data[3];
static ShaderData tri_sd;
static bool set_triangle(const float *V, const float *N, const float *codes, const float cutoff)
{
  ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
  tri_object = {};
  tri_object.position_offset = 0;
  tri_object.normal_offset = 0;
  tri_object.shadow_terminator_geometry_offset = cutoff;
  tri_vindex_data[0] = make_packed_uint3(0, 1, 2);
  for (int k = 0; k < 3; k++) {
    tri_verts_data[k] = get3(V + 3 * k);
    tri_normal_data[k].value = uint(codes[2 * k]) | (uint(codes[2 * k + 1]) << 16);
  }
  /* 解码照 Cycles 在处理器上取角法线的那一份（geom/attribute.h 的 attribute_data_fetch_normals 用 SIMD 版，舍入与标量版不同） */
  float4 nx, ny, nz;
  packed_normal_decode_simd(make_int4(int(tri_normal_data[0].value), int(tri_normal_data[1].value), int(tri_normal_data[2].value), 0), nx, ny, nz);
  const float dec[9] = {nx.x, ny.x, nz.x, nx.y, ny.y, nz.y, nx.z, ny.z, nz.z};
  bool same = true;
  for (int k = 0; k < 9; k++) {
    same = same && dec[k] == N[k];
  }
  g->objects.data = &tri_object;
  g->objects.width = 1;
  g->tri_vindex.data = tri_vindex_data;
  g->tri_vindex.width = 1;
  g->tri_verts.data = tri_verts_data;
  g->tri_verts.width = 3;
  g->attributes_normal.data = tri_normal_data;
  g->attributes_normal.width = 3;
  tri_sd = {};
  tri_sd.type = PRIMITIVE_TRIANGLE;
  tri_sd.shader = SHADER_SMOOTH_NORMAL;
  tri_sd.object = 0;
  tri_sd.prim = 0;
  tri_sd.object_flag = SD_OBJECT_TRANSFORM_APPLIED | SD_OBJECT_HAS_CORNER_NORMALS;
  return same;
}

/* 采样：返回 false 时 Cycles 只写了一部分字段（ls->P 已是灯心），这里一律写 0 */
static void light_sample_out(float *o, const bool ok, const LightSample &ls)
{
  o[0] = float(ok);
  put3(o + 1, ok ? float3(ls.P) : zero_float3());
  put3(o + 4, ok ? ls.D : zero_float3());
  o[7] = ok ? ls.t : 0.0f;
  o[8] = ok ? ls.pdf : 0.0f;
  o[9] = ok ? ls.eval_fac : 0.0f;
}

static const Entry table[] = {
    {"bsdf_lambda_from_sqr_alpha_tan_n_ggx", 1, 1, [](const float *i, float *o) { o[0] = bsdf_lambda_from_sqr_alpha_tan_n<MicrofacetType::GGX>(i[0]); }},
    {"bsdf_lambda_ggx", 2, 1, [](const float *i, float *o) { o[0] = bsdf_lambda<MicrofacetType::GGX>(i[0], i[1]); }},
    {"bsdf_aniso_lambda_ggx", 5, 1, [](const float *i, float *o) { o[0] = bsdf_aniso_lambda<MicrofacetType::GGX>(i[0], i[1], get3(i + 2)); }},
    {"bsdf_G_mono_ggx", 2, 1, [](const float *i, float *o) { o[0] = bsdf_G<MicrofacetType::GGX>(i[0], i[1]); }},
    {"bsdf_G_combined_ggx", 3, 1, [](const float *i, float *o) { o[0] = bsdf_G<MicrofacetType::GGX>(i[0], i[1], i[2]); }},
    {"bsdf_D_ggx", 2, 1, [](const float *i, float *o) { o[0] = bsdf_D<MicrofacetType::GGX>(i[0], i[1]); }},
    {"bsdf_aniso_D_ggx", 5, 1, [](const float *i, float *o) { o[0] = bsdf_aniso_D<MicrofacetType::GGX>(i[0], i[1], get3(i + 2)); }},
    {"fresnel_f82_Fss", 6, 3, [](const float *i, float *o) { put3(o, fresnel_f82_Fss(get3(i), get3(i + 3))); }},
    {"fresnel_f82tint_B", 6, 3, [](const float *i, float *o) { put3(o, fresnel_f82tint_B(get3(i), get3(i + 3))); }},
    {"fresnel_f82_B", 6, 3, [](const float *i, float *o) { put3(o, fresnel_f82_B(get3(i), get3(i + 3))); }},
    {"fresnel_f82_B_f32", 2, 1, [](const float *i, float *o) { o[0] = fresnel_f82_B(i[0], i[1]); }},
    {"fresnel_f82", 7, 3, [](const float *i, float *o) { put3(o, fresnel_f82(i[0], get3(i + 1), get3(i + 4))); }},
    {"fresnel_f82_f32", 3, 1, [](const float *i, float *o) { o[0] = fresnel_f82(i[0], i[1], i[2]); }},
    {"make_orthonormals", 3, 6, [](const float *i, float *o) { float3 a, b; make_orthonormals(get3(i), &a, &b); put3(o, a); put3(o + 3, b); }},
    {"to_global", 12, 3, [](const float *i, float *o) { put3(o, to_global(get3(i), get3(i + 3), get3(i + 6), get3(i + 9))); }},
    {"disk_to_hemisphere", 2, 3, [](const float *i, float *o) { put3(o, disk_to_hemisphere(get2(i))); }},
    {"lookup_table_read_ggx_Eavg", 1, 1, [](const float *i, float *o) { o[0] = lookup_table_read(kg, i[0], kernel_data.tables.ggx_Eavg, 32); }},
    {"lookup_table_read_2D_ggx_E", 2, 1, [](const float *i, float *o) { o[0] = lookup_table_read_2D(kg, i[0], i[1], kernel_data.tables.ggx_E, 32, 32); }},
    {"sample_uniform_disk", 2, 2, [](const float *i, float *o) { put2(o, sample_uniform_disk(get2(i))); }},
    {"microfacet_ggx_sample_vndf", 7, 3, [](const float *i, float *o) { put3(o, microfacet_ggx_sample_vndf(get3(i), i[3], i[4], get2(i + 5))); }},
    {"microfacet_fresnel_f82", 7, 3, [](const float *i, float *o) {
       Metal m(make_float3(0.0f, 0.0f, 1.0f), 0.5f, get3(i + 1), get3(i + 4), 1.0f);
       Spectrum r, t;
       float cos_theta_t;
       microfacet_fresnel(kg, m.bsdf, i[0], &cos_theta_t, &r, &t);
       put3(o, r);
     }},
    {"microfacet_ggx_preserve_energy", 10, 4, [](const float *i, float *o) {
       Metal m(get3(i), i[6]);
       microfacet_ggx_preserve_energy(kg, m.bsdf, get3(i + 3), get3(i + 7));
       o[0] = m.bsdf->energy_scale;
       put3(o + 1, m.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_f82_tint", 13, 7, [](const float *i, float *o) {
       Metal m(get3(i), i[6]);
       m.fresnel.f0 = get3(i + 7);
       bsdf_microfacet_setup_fresnel_f82_tint(kg, m.bsdf, get3(i + 3), &m.fresnel, get3(i + 10), true);
       put3(o, m.fresnel.b);
       o[3] = m.bsdf->energy_scale;
       put3(o + 4, m.bsdf->weight);
     }},
    /* 同上一项，不做能量补偿（preserve_energy 为假） */
    {"bsdf_microfacet_setup_fresnel_f82_tint_plain", 13, 7, [](const float *i, float *o) {
       Metal m(get3(i), i[6]);
       m.fresnel.f0 = get3(i + 7);
       bsdf_microfacet_setup_fresnel_f82_tint(kg, m.bsdf, get3(i + 3), &m.fresnel, get3(i + 10), false);
       put3(o, m.fresnel.b);
       o[3] = m.bsdf->energy_scale;
       put3(o + 4, m.bsdf->weight);
     }},
    {"bsdf_microfacet_eval_ggx", 16, 4, [](const float *i, float *o) {
       Metal m(get3(i), i[9], get3(i + 10), get3(i + 13), 1.0f);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &m.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_ggx_eval", 17, 4, [](const float *i, float *o) {
       Metal m(get3(i), i[9], get3(i + 10), get3(i + 13), i[16]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_ggx_eval(kg, &m.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx", 18, 8, [](const float *i, float *o) {
       Metal m(get3(i), i[9], get3(i + 10), get3(i + 13), 1.0f);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       /* rand.z 只用来在反射与折射之间选；金属 pdf_reflect 为 1，取 0 一定选反射 */
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &m.sc, get3(i + 3), get3(i + 6), make_float3(i[16], i[17], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_ggx_sample", 19, 8, [](const float *i, float *o) {
       Metal m(get3(i), i[9], get3(i + 10), get3(i + 13), i[16]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_ggx_sample(kg, &m.sc, get3(i + 3), get3(i + 6), make_float3(i[17], i[18], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"fresnel_dielectric_polarized", 2, 2, [](const float *i, float *o) { put2(o, fresnel_dielectric_polarized(i[0], i[1], nullptr, nullptr)); }},
    {"fresnel_dielectric_ccl", 2, 1, [](const float *i, float *o) { o[0] = fresnel_dielectric(i[0], i[1], nullptr); }},
    {"fresnel_dielectric_Fss", 1, 1, [](const float *i, float *o) { o[0] = fresnel_dielectric_Fss(i[0]); }},
    {"ior_from_F0", 1, 1, [](const float *i, float *o) { o[0] = ior_from_F0(i[0]); }},
    {"F0_from_ior", 1, 1, [](const float *i, float *o) { o[0] = F0_from_ior(i[0]); }},
    {"principled_specular_f0_eta", 2, 2, [](const float *i, float *o) {
       /* kernel/svm/closure.h:426-436 原理化分支按高光等级调折射率的那一段（内联在 svm_node_closure_bsdf 里，不是函数），
        * 照式子组装；specular_ior_level 在 Cycles 里先夹到不小于 0，这里的输入都不小于 0 */
       const float ior = i[0], specular_ior_level = i[1];
       float eta = ior;
       float f0 = F0_from_ior(eta);
       if (specular_ior_level != 0.5f) {
         f0 *= 2.0f * specular_ior_level;
         eta = ior_from_F0(f0);
         if (ior < 1.0f) {
           eta = 1.0f / eta;
         }
       }
       o[0] = f0;
       o[1] = eta;
     }},
    {"inverse_lerp", 3, 1, [](const float *i, float *o) { o[0] = inverse_lerp(i[0], i[1], i[2]); }},
    {"average", 3, 1, [](const float *i, float *o) { o[0] = average(get3(i)); }},
    /* kernel/svm/closure.h:307-308、582-583 内联的 alpha = sqr(roughness)，不是函数：用 Cycles 的 sqr */
    {"roughness_to_alpha", 1, 1, [](const float *i, float *o) { o[0] = sqr(i[0]); }},
    {"filter_glossy_roughness", 2, 1, [](const float *i, float *o) {
       /* kernel/integrator/surface_shader.h:189-202 surface_shader_prepare_closures 里滤光泽那一段（内联，不是函数），照式子组装；
        * 输入依次是 kernel_data.integrator.filter_glossy、路径状态的 min_ray_pdf。blur_pdf 不小于 1 时 Cycles 不模糊，记 0 */
       const float blur_pdf = i[0] * i[1];
       o[0] = blur_pdf < 1.0f ? sqrtf(1.0f - blur_pdf) * 0.5f : 0.0f;
     }},
    {"safe_divide_color", 6, 3, [](const float *i, float *o) { put3(o, safe_divide_color(get3(i), get3(i + 3))); }},
    {"closure_layering_weight", 6, 3, [](const float *i, float *o) { put3(o, closure_layering_weight(get3(i), get3(i + 3))); }},
    {"lookup_table_read_3D_ggx_gen_schlick_ior_s", 3, 1, [](const float *i, float *o) { o[0] = lookup_table_read_3D(kg, i[0], i[1], i[2], kernel_data.tables.ggx_gen_schlick_ior_s, 16, 16, 16); }},
    {"lookup_table_read_3D_ggx_gen_schlick_s", 3, 1, [](const float *i, float *o) { o[0] = lookup_table_read_3D(kg, i[0], i[1], i[2], kernel_data.tables.ggx_gen_schlick_s, 16, 16, 16); }},
    {"generalized_schlick_fresnel", 15, 6, [](const float *i, float *o) {
       /* 输入依次是 ior、cos_theta_i、f0、f90、exponent、reflection_tint、transmission_tint */
       FresnelGeneralizedSchlick f = {};
       f.f0 = get3(i + 2);
       f.f90 = get3(i + 5);
       f.exponent = i[8];
       f.reflection_tint = get3(i + 9);
       f.transmission_tint = get3(i + 12);
       Spectrum r, t;
       float cos_theta_t = 0.0f;
       generalized_schlick_fresnel(kg, &f, i[0], i[1], &cos_theta_t, &r, &t);
       put3(o, r);
       put3(o + 3, t);
     }},
    {"microfacet_fresnel_generalized_schlick", 15, 3, [](const float *i, float *o) {
       Dielectric d(make_float3(0.0f, 0.0f, 1.0f), 0.5f, i + 1);
       Spectrum r, t;
       float cos_theta_t;
       microfacet_fresnel(kg, d.bsdf, i[0], &cos_theta_t, &r, &t);
       put3(o, r);
     }},
    {"bsdf_microfacet_estimate_albedo_generalized_schlick", 21, 3, [](const float *i, float *o) {
       Dielectric d(get3(i), i[6], i + 7);
       put3(o, bsdf_microfacet_estimate_albedo(kg, get3(i + 3), d.bsdf, true, true));
     }},
    {"bsdf_microfacet_estimate_albedo_f82_tint", 10, 3, [](const float *i, float *o) {
       Metal m(get3(i), i[6], get3(i + 7), zero_float3(), 1.0f);
       put3(o, bsdf_microfacet_estimate_albedo(kg, get3(i + 3), m.bsdf, true, true));
     }},
    {"bsdf_microfacet_setup_fresnel_generalized_schlick", 21, 7, [](const float *i, float *o) {
       Dielectric d(get3(i), i[6], i + 7);
       bsdf_microfacet_setup_fresnel_generalized_schlick(kg, d.bsdf, get3(i + 3), &d.fresnel, true);
       put3(o, d.fresnel.f0);
       o[3] = d.bsdf->energy_scale;
       put3(o + 4, d.bsdf->weight);
     }},
    /* 同上一项，不做能量补偿（preserve_energy 为假） */
    {"bsdf_microfacet_setup_fresnel_generalized_schlick_plain", 21, 7, [](const float *i, float *o) {
       Dielectric d(get3(i), i[6], i + 7);
       bsdf_microfacet_setup_fresnel_generalized_schlick(kg, d.bsdf, get3(i + 3), &d.fresnel, false);
       put3(o, d.fresnel.f0);
       o[3] = d.bsdf->energy_scale;
       put3(o + 4, d.bsdf->weight);
     }},
    {"bsdf_microfacet_eval_ggx_generalized_schlick", 24, 4, [](const float *i, float *o) {
       Dielectric d(get3(i), i[9], i + 10);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &d.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_ggx_eval_generalized_schlick", 25, 4, [](const float *i, float *o) {
       Dielectric d(get3(i), i[9], i + 10, i[24]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_ggx_eval(kg, &d.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx_generalized_schlick", 26, 8, [](const float *i, float *o) {
       Dielectric d(get3(i), i[9], i + 10);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       /* rand.z 只用来在反射与折射之间选；只有反射时 pdf_reflect 为 1，取 0 一定选反射 */
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &d.sc, get3(i + 3), get3(i + 6), make_float3(i[24], i[25], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_ggx_sample_generalized_schlick", 27, 8, [](const float *i, float *o) {
       Dielectric d(get3(i), i[9], i + 10, i[24]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_ggx_sample(kg, &d.sc, get3(i + 3), get3(i + 6), make_float3(i[25], i[26], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_blur", 3, 2, [](const float *i, float *o) {
       Metal m(make_float3(0.0f, 0.0f, 1.0f), 0.5f);
       m.bsdf->alpha_x = i[0];
       m.bsdf->alpha_y = i[1];
       bsdf_blur(&m.sc, i[2]);
       o[0] = m.bsdf->alpha_x;
       o[1] = m.bsdf->alpha_y;
     }},
    {"sample_cos_hemisphere", 5, 4, [](const float *i, float *o) {
       float3 wo;
       float pdf;
       sample_cos_hemisphere(get3(i), get2(i + 3), &wo, &pdf);
       put3(o, wo);
       o[3] = pdf;
     }},
    {"bsdf_diffuse_eval", 6, 4, [](const float *i, float *o) {
       const ShaderClosure sc = diffuse(get3(i));
       float pdf = 0.0f;
       const Spectrum e = bsdf_diffuse_eval(&sc, zero_float3(), get3(i + 3), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_diffuse_sample", 8, 8, [](const float *i, float *o) {
       const ShaderClosure sc = diffuse(get3(i));
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f;
       const int label = bsdf_diffuse_sample(&sc, get3(i + 3), zero_float3(), get2(i + 6), &eval, &wo, &pdf);
       /* 几何法线下面的方向：Cycles 照写 wo、label，eval 与 pdf 为 0，原样输出 */
       o[0] = float(label);
       put3(o + 1, eval);
       put3(o + 4, wo);
       o[7] = pdf;
     }},
    {"emissive_pdf", 6, 1, [](const float *i, float *o) { o[0] = emissive_pdf(get3(i), get3(i + 3)); }},
    {"emissive_simple_eval", 6, 3, [](const float *i, float *o) { put3(o, emissive_simple_eval(get3(i), get3(i + 3))); }},
    {"ensure_valid_specular_reflection", 9, 3, [](const float *i, float *o) { put3(o, ensure_valid_specular_reflection(get3(i), get3(i + 3), get3(i + 6))); }},
    {"maybe_ensure_valid_specular_reflection", 9, 3, [](const float *i, float *o) {
       /* 输入依次是 Ng（sd->Ng）、I（sd->wi）、N；着色点同凹凸阴影项：三角形（不是曲线），凹凸校正标志开着 */
       bump_sd.type = PRIMITIVE_TRIANGLE;
       bump_sd.flag = SD_USE_BUMP_MAP_CORRECTION;
       bump_sd.Ng = get3(i);
       bump_sd.wi = get3(i + 3);
       put3(o, maybe_ensure_valid_specular_reflection(&bump_sd, get3(i + 6)));
     }},
    {"bump_shadowing_term", 11, 1, [](const float *i, float *o) {
       /* 输入依次是 Ns（sd->N）、N（sc->N）、I、is_eval、is_diffuse；漫反射类取 CLOSURE_BSDF_DIFFUSE_ID，别的取 GGX 反射 */
       const ShaderData *sd = bump_shader_data(get3(i));
       ShaderClosure sc = {};
       sc.N = get3(i + 3);
       sc.type = i[10] != 0.0f ? CLOSURE_BSDF_DIFFUSE_ID : CLOSURE_BSDF_MICROFACET_GGX_ID;
       o[0] = bump_shadowing_term(sd, &sc, get3(i + 6), i[9] != 0.0f);
     }},
    {"safe_asinf", 1, 1, [](const float *i, float *o) { o[0] = safe_asinf(i[0]); }},
    /* 矩形面光采样映射里的 cosf(au)、sinf(au)（kernel/light/area.h:67）：Cycles 在处理器上直接调 C 库 */
    {"sincosf", 1, 2, [](const float *i, float *o) { o[0] = sinf(i[0]); o[1] = cosf(i[0]); }},
    {"sinf", 1, 1, [](const float *i, float *o) { o[0] = sinf(i[0]); }},
    {"cosf", 1, 1, [](const float *i, float *o) { o[0] = cosf(i[0]); }},
    /* 着色法线的单位化：triangle_smooth_normal（kernel/geom/triangle.h:162）用的 safe_normalize */
    {"safe_normalize", 3, 3, [](const float *i, float *o) { put3(o, safe_normalize(get3(i))); }},
    {"ray_quad_intersect", 20, 7, [](const float *i, float *o) {
       float3 P = zero_float3();
       float t = 0.0f, u = 0.0f, v = 0.0f;
       const bool hit = ray_quad_intersect(get3(i), get3(i + 3), i[6], i[7], get3(i + 8), get3(i + 11), get3(i + 14), get3(i + 17), &P, &t, &u, &v, false);
       o[0] = float(hit);
       put3(o + 1, P);
       o[4] = t;
       o[5] = u;
       o[6] = v;
     }},
    {"area_light_rect_sample", 16, 4, [](const float *i, float *o) {
       float3 light_p = get3(i + 3);
       o[0] = area_light_rect_sample(get3(i), &light_p, get3(i + 6), i[9], get3(i + 10), i[13], get2(i + 14), true);
       put3(o + 1, light_p);
     }},
    {"area_light_rect_sample_pdf", 16, 1, [](const float *i, float *o) {
       float3 light_p = get3(i + 3);
       o[0] = area_light_rect_sample(get3(i), &light_p, get3(i + 6), i[9], get3(i + 10), i[13], get2(i + 14), false);
     }},
    {"area_light_rect_sample_solid_angle", 16, 1, [](const float *i, float *o) {
       float3 light_p = get3(i + 3);
       o[0] = 1.0f / area_light_rect_sample(get3(i), &light_p, get3(i + 6), i[9], get3(i + 10), i[13], get2(i + 14), false);
     }},
    /* 远场立体角的真值：area_light_rect_sample（kernel/light/area.h:28-57）求 S 的那几行原样照抄成双精度（不是 Cycles 的函数，
     * 是它的式子在双精度里的值）。被测一侧在远场改用 Van Oosterom–Strackee 算 S（对 Cycles 原式的有意偏离，理由见登记表），
     * 单精度的原式在这里只剩几个末位，拿它比不出被测一侧对不对，所以比真值 */
    {"area_light_rect_solid_angle_f64", 16, 1, [](const float *i, float *o) {
       const double P[3] = {i[0], i[1], i[2]}, L[3] = {i[3], i[4], i[5]}, x[3] = {i[6], i[7], i[8]}, y[3] = {i[10], i[11], i[12]};
       const double len_u = i[9], len_v = i[13];
       double z[3] = {x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]};
       const double dir[3] = {L[0] - P[0], L[1] - P[1], L[2] - P[2]};
       auto dot = [](const double *a, const double *b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; };
       double z0 = dot(dir, z);
       if (z0 > 0.0) {
         z0 = -z0;
       }
       const double xc = dot(dir, x), yc = dot(dir, y);
       const double x0 = xc - 0.5 * len_u, x1 = xc + 0.5 * len_u, y0 = yc - 0.5 * len_v, y1 = yc + 0.5 * len_v;
       double nz[4] = {-y0, x1, y1, -x0};
       for (double &c : nz) {
         c /= std::sqrt(c * c + z0 * z0);
       }
       double S = 0.0;
       for (int k = 0; k < 4; k++) {
         S -= std::asin(std::clamp(-nz[k] * nz[(k + 1) % 4], -1.0, 1.0));
       }
       o[0] = float(S);
     }},
    {"area_light_sample", 20, 10, [](const float *i, float *o) {
       const KernelLight k = area_light(i + 5);
       LightSample ls{};
       const bool ok = area_light_sample<false>(&k, get2(i), get3(i + 2), &ls);
       light_sample_out(o, ok, ls);
     }},
    {"area_light_eval_from_intersection", 22, 2, [](const float *i, float *o) {
       const KernelLight k = area_light(i + 7);
       const LightEval e = area_light_eval_from_intersection(&k, get3(i), get3(i + 3), i[6]);
       o[0] = e.eval_fac;
       o[1] = e.pdf;
     }},
    {"area_light_intersect", 23, 2, [](const float *i, float *o) {
       const KernelLight k = area_light(i + 8);
       Ray ray{};
       ray.P = get3(i);
       ray.D = get3(i + 3);
       ray.tmin = i[6];
       ray.tmax = i[7];
       float t = 0.0f;
       const bool hit = area_light_intersect(&k, &ray, &t);
       o[0] = float(hit);
       o[1] = hit ? t : 0.0f;
     }},
    /* 法线的存储精度（util/types_normal.h）：码拆成两半 dx、dy 各一个 float */
    {"packed_normal_encode", 3, 2, [](const float *i, float *o) {
       const packed_normal n(get3(i));
       o[0] = float(n.value & 0xFFFFu);
       o[1] = float(n.value >> 16);
     }},
    {"packed_normal_decode", 2, 3, [](const float *i, float *o) {
       packed_normal n;
       n.value = uint(i[0]) | (uint(i[1]) << 16);
       put3(o, n.decode());
     }},
    {"packed_normal_decode_simd", 2, 3, [](const float *i, float *o) {
       float4 nx, ny, nz;
       packed_normal_decode_simd(make_int4(int(uint(i[0]) | (uint(i[1]) << 16)), 0, 0, 0), nx, ny, nz);
       put3(o, make_float3(nx.x, ny.x, nz.x));
     }},
    {"point_light_sample", 10, 12, [](const float *i, float *o) {
       const KernelLight k = point_light(i);
       LightSample ls{};
       point_light_sample(&k, get2(i + 5), get3(i + 7), zero_float3(), 0, &ls);
       lamp_sample_out(o, ls);
     }},
    {"point_light_eval_from_intersection", 12, 2, [](const float *i, float *o) {
       const KernelLight k = point_light(i + 7);
       const LightEval e = point_light_eval_from_intersection(&k, get3(i), get3(i + 3), i[6], zero_float3(), 0);
       o[0] = e.eval_fac;
       o[1] = e.pdf;
     }},
    {"sun_light_sample", 7, 12, [](const float *i, float *o) {
       const KernelLight k = sun_light(get3(i), i[3], i[4], 0.0f, 0.0f);
       LightSample ls{};
       sun_light_sample(&k, get2(i + 5), &ls);
       lamp_sample_out(o, ls);
     }},
    {"sun_light_eval_from_intersection", 9, 2, [](const float *i, float *o) {
       const KernelLight k = sun_light(get3(i), 0.0f, i[4], i[3], i[5]);
       const LightEval e = sun_light_eval_from_intersection(&k, get3(i + 6));
       o[0] = e.eval_fac;
       o[1] = e.pdf;
     }},
    /* 输入依次是 V0..V2（9）、解码之后的角法线 N0..N2（9）、三个压缩码的两半（6）、sd->u、sd->v、Ng */
    {"shadow_ray_smooth_surface_offset", 29, 3, [](const float *i, float *o) {
       if (!set_triangle(i, i + 9, i + 18, 0.0f)) {
         put3(o, make_float3(NAN, NAN, NAN));
         return;
       }
       tri_sd.u = i[24];
       tri_sd.v = i[25];
       put3(o, shadow_ray_smooth_surface_offset(kg, &tri_sd, get3(i + 26)));
     }},
    /* 输入依次是 sd->P、sd->N、sd->Ng、L、cutoff（13）、V0..V2（9）、角法线（9）、压缩码（6）、sd->u、sd->v；输出挪过的起点与 skip_self */
    {"shadow_ray_offset", 39, 4, [](const float *i, float *o) {
       if (!set_triangle(i + 13, i + 22, i + 31, i[12])) {
         put3(o, make_float3(NAN, NAN, NAN));
         o[3] = NAN;
         return;
       }
       tri_sd.P = get3(i);
       tri_sd.N = get3(i + 3);
       tri_sd.Ng = get3(i + 6);
       tri_sd.u = i[37];
       tri_sd.v = i[38];
       bool skip_self = true;
       put3(o, shadow_ray_offset(kg, &tri_sd, get3(i + 9), &skip_self));
       o[3] = float(skip_self);
     }},
    /* 阴影射线的起点（kernel/bvh/util.h 的 ray_offset，util/math_intersect.h 的 ray_triangle_intersect_self，
     * kernel/integrator/shade_surface.h 的 integrate_surface_ray_offset）。最后一项照真的内核数据填一个三角形（物体 0、图元 0，
     * 顶点在世界空间：SD_OBJECT_TRANSFORM_APPLIED），着色点只填它读的 type、object、prim、object_flag 与 Ng */
    {"ray_offset", 6, 3, [](const float *i, float *o) { put3(o, ray_offset(get3(i), get3(i + 3))); }},
    {"ray_triangle_intersect_self", 15, 1, [](const float *i, float *o) {
       const float3 verts[3] = {get3(i + 6), get3(i + 9), get3(i + 12)};
       o[0] = float(ray_triangle_intersect_self(get3(i), get3(i + 3), verts));
     }},
    {"integrate_surface_ray_offset", 18, 3, [](const float *i, float *o) {
       ThreadKernelGlobalsCPU *g = reinterpret_cast<ThreadKernelGlobalsCPU *>(kg_storage);
       tri_vindex_data[0] = make_packed_uint3(0, 1, 2);
       for (int k = 0; k < 3; k++) {
         tri_verts_data[k] = get3(i + 9 + 3 * k);
       }
       tri_object = {};
       g->objects.data = &tri_object;
       g->objects.width = 1;
       g->tri_vindex.data = tri_vindex_data;
       g->tri_vindex.width = 1;
       g->tri_verts.data = tri_verts_data;
       g->tri_verts.width = 3;
       ShaderData sd = {};
       sd.type = PRIMITIVE_TRIANGLE;
       sd.object = 0;
       sd.prim = 0;
       sd.object_flag = SD_OBJECT_TRANSFORM_APPLIED;
       sd.Ng = get3(i + 6);
       put3(o, integrate_surface_ray_offset(kg, &sd, get3(i), get3(i + 3)));
     }},
    {"ray_triangle_intersect", 17, 4, [](const float *i, float *o) {
       float u = 0.0f, v = 0.0f, t = 0.0f;
       const bool hit = ray_triangle_intersect(get3(i), get3(i + 3), i[6], i[7], get3(i + 8), get3(i + 11), get3(i + 14), &u, &v, &t);
       o[0] = float(hit);
       o[1] = hit ? u : 0.0f;
       o[2] = hit ? v : 0.0f;
       o[3] = hit ? t : 0.0f;
     }},
    /* 共用边 b–c 的两个三角形 (a, b, c) 与 (c, b, d)：有没有一个打中 */
    {"ray_triangle_intersect_pair", 20, 1, [](const float *i, float *o) {
       float u, v, t;
       const bool h1 = ray_triangle_intersect(get3(i), get3(i + 3), i[6], i[7], get3(i + 8), get3(i + 11), get3(i + 14), &u, &v, &t);
       const bool h2 = ray_triangle_intersect(get3(i), get3(i + 3), i[6], i[7], get3(i + 14), get3(i + 11), get3(i + 17), &u, &v, &t);
       o[0] = float(h1 || h2);
     }},
    /* 各向异性工具与原理化各向异性参数 */
    {"make_orthonormals_tangent", 6, 6, [](const float *i, float *o) {
       float3 a, b;
       make_orthonormals_tangent(get3(i), get3(i + 3), &a, &b);
       put3(o, a);
       put3(o + 3, b);
     }},
    {"rotate_around_axis", 7, 3, [](const float *i, float *o) {
       put3(o, rotate_around_axis(get3(i), get3(i + 3), i[6]));
     }},
    {"principled_anisotropy", 9, 5, [](const float *i, float *o) {
       /* kernel/svm/closure.h:306-319 内联段 + bsdf_microfacet_ggx_setup 末尾对 alpha_x/alpha_y 的 saturate */
       const float roughness = i[0], anisotropic = i[1], anisotropic_rotation = i[2];
       const float3 T_in = get3(i + 3), N = get3(i + 6);
       float alpha_x = sqr(roughness);
       float alpha_y = sqr(roughness);
       float3 T = zero_float3();
       if (anisotropic > 0.0f) {
         T = T_in;
         const float aspect = sqrtf(1.0f - anisotropic * 0.9f);
         alpha_x /= aspect;
         alpha_y *= aspect;
         if (anisotropic_rotation != 0.0f) {
           T = rotate_around_axis(T, N, anisotropic_rotation * M_2PI_F);
         }
       }
       Metal m(N, T, alpha_x, alpha_y);
       o[0] = m.bsdf->alpha_x;
       o[1] = m.bsdf->alpha_y;
       put3(o + 2, m.bsdf->T);
     }},
    /* 各向异性 GGX 闭包（F82-tint 与广义 Schlick，无薄膜、纯反射） */
    {"microfacet_ggx_preserve_energy_aniso", 11, 4, [](const float *i, float *o) {
       Metal m(get3(i), zero_float3(), i[6], i[7]);
       microfacet_ggx_preserve_energy(kg, m.bsdf, get3(i + 3), get3(i + 8));
       o[0] = m.bsdf->energy_scale;
       put3(o + 1, m.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_f82_tint_aniso", 14, 7, [](const float *i, float *o) {
       Metal m(get3(i), zero_float3(), i[6], i[7]);
       m.fresnel.f0 = get3(i + 8);
       bsdf_microfacet_setup_fresnel_f82_tint(kg, m.bsdf, get3(i + 3), &m.fresnel, get3(i + 11), true);
       put3(o, m.fresnel.b);
       o[3] = m.bsdf->energy_scale;
       put3(o + 4, m.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_f82_tint_aniso_plain", 14, 7, [](const float *i, float *o) {
       Metal m(get3(i), zero_float3(), i[6], i[7]);
       m.fresnel.f0 = get3(i + 8);
       bsdf_microfacet_setup_fresnel_f82_tint(kg, m.bsdf, get3(i + 3), &m.fresnel, get3(i + 11), false);
       put3(o, m.fresnel.b);
       o[3] = m.bsdf->energy_scale;
       put3(o + 4, m.bsdf->weight);
     }},
    {"bsdf_microfacet_estimate_albedo_f82_tint_aniso", 11, 3, [](const float *i, float *o) {
       Metal m(get3(i), zero_float3(), i[6], i[7], get3(i + 8), zero_float3(), 1.0f);
       put3(o, bsdf_microfacet_estimate_albedo(kg, get3(i + 3), m.bsdf, true, true));
     }},
    {"bsdf_microfacet_eval_ggx_aniso", 20, 4, [](const float *i, float *o) {
       Metal m(get3(i), get3(i + 3), i[12], i[13], get3(i + 14), get3(i + 17), 1.0f);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &m.sc, get3(i + 6), get3(i + 9), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_ggx_eval_aniso", 21, 4, [](const float *i, float *o) {
       Metal m(get3(i), get3(i + 3), i[12], i[13], get3(i + 14), get3(i + 17), i[20]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_ggx_eval(kg, &m.sc, get3(i + 6), get3(i + 9), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx_aniso", 22, 8, [](const float *i, float *o) {
       Metal m(get3(i), get3(i + 3), i[12], i[13], get3(i + 14), get3(i + 17), 1.0f);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &m.sc, get3(i + 6), get3(i + 9), make_float3(i[20], i[21], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_ggx_sample_aniso", 23, 8, [](const float *i, float *o) {
       Metal m(get3(i), get3(i + 3), i[12], i[13], get3(i + 14), get3(i + 17), i[20]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_ggx_sample(kg, &m.sc, get3(i + 6), get3(i + 9), make_float3(i[21], i[22], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_estimate_albedo_generalized_schlick_aniso", 22, 3, [](const float *i, float *o) {
       Dielectric d(get3(i), zero_float3(), i[6], i[7], i + 8);
       put3(o, bsdf_microfacet_estimate_albedo(kg, get3(i + 3), d.bsdf, true, true));
     }},
    {"bsdf_microfacet_setup_fresnel_generalized_schlick_aniso", 22, 7, [](const float *i, float *o) {
       Dielectric d(get3(i), zero_float3(), i[6], i[7], i + 8);
       bsdf_microfacet_setup_fresnel_generalized_schlick(kg, d.bsdf, get3(i + 3), &d.fresnel, true);
       put3(o, d.fresnel.f0);
       o[3] = d.bsdf->energy_scale;
       put3(o + 4, d.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_plain", 22, 7, [](const float *i, float *o) {
       Dielectric d(get3(i), zero_float3(), i[6], i[7], i + 8);
       bsdf_microfacet_setup_fresnel_generalized_schlick(kg, d.bsdf, get3(i + 3), &d.fresnel, false);
       put3(o, d.fresnel.f0);
       o[3] = d.bsdf->energy_scale;
       put3(o + 4, d.bsdf->weight);
     }},
    {"bsdf_microfacet_eval_ggx_generalized_schlick_aniso", 28, 4, [](const float *i, float *o) {
       Dielectric d(get3(i), get3(i + 3), i[12], i[13], i + 14);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &d.sc, get3(i + 6), get3(i + 9), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_ggx_eval_generalized_schlick_aniso", 29, 4, [](const float *i, float *o) {
       Dielectric d(get3(i), get3(i + 3), i[12], i[13], i + 14, i[28]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_ggx_eval(kg, &d.sc, get3(i + 6), get3(i + 9), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx_generalized_schlick_aniso", 30, 8, [](const float *i, float *o) {
       Dielectric d(get3(i), get3(i + 3), i[12], i[13], i + 14);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &d.sc, get3(i + 6), get3(i + 9), make_float3(i[28], i[29], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_ggx_sample_generalized_schlick_aniso", 31, 8, [](const float *i, float *o) {
       Dielectric d(get3(i), get3(i + 3), i[12], i[13], i + 14, i[28]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_ggx_sample(kg, &d.sc, get3(i + 6), get3(i + 9), make_float3(i[29], i[30], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    /* 透射 / 玻璃 / 折射 / 薄壁玻璃（N2a） */
    {"refract_angle", 8, 3, [](const float *i, float *o) {
       put3(o, refract_angle(get3(i), get3(i + 3), i[6], i[7]));
     }},
    {"fresnel_dielectric_ccl_cos_t", 2, 2, [](const float *i, float *o) {
       float cos_t = 0.0f;
       o[0] = fresnel_dielectric(i[0], i[1], &cos_t);
       o[1] = cos_t;
     }},
    {"generalized_schlick_fresnel_cos_t", 15, 7, [](const float *i, float *o) {
       FresnelGeneralizedSchlick f = {};
       f.f0 = get3(i + 2);
       f.f90 = get3(i + 5);
       f.exponent = i[8];
       f.reflection_tint = get3(i + 9);
       f.transmission_tint = get3(i + 12);
       Spectrum r = zero_spectrum(), t = zero_spectrum();
       float cos_t = 0.0f;
       generalized_schlick_fresnel(kg, &f, i[0], i[1], &cos_t, &r, &t);
       put3(o, r);
       put3(o + 3, t);
       o[6] = cos_t;
     }},
    {"lookup_table_read_ggx_glass_E", 3, 1, [](const float *i, float *o) {
       o[0] = lookup_table_read_3D(kg, i[0], i[1], i[2], kg->data.tables.ggx_glass_E, 16, 16, 16);
     }},
    {"lookup_table_read_ggx_glass_Eavg", 2, 1, [](const float *i, float *o) {
       o[0] = lookup_table_read_2D(kg, i[0], i[1], kg->data.tables.ggx_glass_Eavg, 16, 16);
     }},
    {"lookup_table_read_ggx_glass_inv_E", 3, 1, [](const float *i, float *o) {
       o[0] = lookup_table_read_3D(kg, i[0], i[1], i[2], kg->data.tables.ggx_glass_inv_E, 16, 16, 16);
     }},
    {"lookup_table_read_ggx_glass_inv_Eavg", 2, 1, [](const float *i, float *o) {
       o[0] = lookup_table_read_2D(kg, i[0], i[1], kg->data.tables.ggx_glass_inv_Eavg, 16, 16);
     }},
    {"microfacet_ggx_preserve_energy_glass", 11, 4, [](const float *i, float *o) {
       float g_in[14] = {i[7], 0, 0, 0, 1, 1, 1, -1.5f, 1, 1, 1, 1, 1, 1};
       Glass g(get3(i), i[6], g_in);
       microfacet_ggx_preserve_energy(kg, g.bsdf, get3(i + 3), get3(i + 8));
       o[0] = g.bsdf->energy_scale;
       put3(o + 1, g.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_generalized_schlick_glass", 21, 7, [](const float *i, float *o) {
       Glass g(get3(i), i[6], i + 7);
       bsdf_microfacet_setup_fresnel_generalized_schlick(kg, g.bsdf, get3(i + 3), &g.fresnel, true);
       put3(o, g.fresnel.f0);
       o[3] = g.bsdf->energy_scale;
       put3(o + 4, g.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_generalized_schlick_glass_plain", 21, 7, [](const float *i, float *o) {
       Glass g(get3(i), i[6], i + 7);
       bsdf_microfacet_setup_fresnel_generalized_schlick(kg, g.bsdf, get3(i + 3), &g.fresnel, false);
       put3(o, g.fresnel.f0);
       o[3] = g.bsdf->energy_scale;
       put3(o + 4, g.bsdf->weight);
     }},
    {"bsdf_microfacet_setup_fresnel_constant", 10, 4, [](const float *i, float *o) {
       ConstantReflect c(get3(i), i[6]);
       bsdf_microfacet_setup_fresnel_constant(kg, c.bsdf, get3(i + 3), get3(i + 7));
       o[0] = c.bsdf->energy_scale;
       put3(o + 1, c.bsdf->weight);
     }},
    {"bsdf_microfacet_estimate_albedo_refraction", 7, 3, [](const float *i, float *o) {
       Refraction r(get3(i), 0.25f, i[6]);
       put3(o, bsdf_microfacet_estimate_albedo(kg, get3(i + 3), r.bsdf, false, true));
     }},
    {"bsdf_microfacet_eval_ggx_glass", 24, 4, [](const float *i, float *o) {
       Glass g(get3(i), i[9], i + 10);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &g.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_ggx_eval_glass", 25, 4, [](const float *i, float *o) {
       Glass g(get3(i), i[9], i + 10, i[24]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_ggx_eval(kg, &g.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx_glass", 27, 8, [](const float *i, float *o) {
       Glass g(get3(i), i[9], i + 10);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &g.sc, get3(i + 3), get3(i + 6), get3(i + 24), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_ggx_sample_glass", 28, 8, [](const float *i, float *o) {
       Glass g(get3(i), i[9], i + 10, i[24]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_ggx_sample(kg, &g.sc, get3(i + 3), get3(i + 6), get3(i + 25), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_eval_ggx_refraction", 11, 4, [](const float *i, float *o) {
       Refraction r(get3(i), i[9], i[10]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &r.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx_refraction", 13, 8, [](const float *i, float *o) {
       Refraction r(get3(i), i[9], i[10]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &r.sc, get3(i + 3), get3(i + 6), make_float3(i[11], i[12], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_eval_ggx_constant", 10, 4, [](const float *i, float *o) {
       ConstantReflect c(get3(i), i[9]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_eval<MicrofacetType::GGX>(kg, &c.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_ggx_eval_constant", 11, 4, [](const float *i, float *o) {
       ConstantReflect c(get3(i), i[9], i[10]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_microfacet_ggx_eval(kg, &c.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_microfacet_sample_ggx_constant", 12, 8, [](const float *i, float *o) {
       ConstantReflect c(get3(i), i[9]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_sample<MicrofacetType::GGX>(kg, &c.sc, get3(i + 3), get3(i + 6), make_float3(i[10], i[11], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_microfacet_ggx_sample_constant", 13, 8, [](const float *i, float *o) {
       ConstantReflect c(get3(i), i[9], i[10]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_microfacet_ggx_sample(kg, &c.sc, get3(i + 3), get3(i + 6), make_float3(i[11], i[12], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    {"bsdf_thin_glass_fresnel", 8, 6, [](const float *i, float *o) {
       Spectrum refl = zero_spectrum(), trans = zero_spectrum();
       FresnelThinFilm tf = {0.0f, 0.0f};
       bsdf_thin_glass_fresnel(kg, true, true, get3(i), get3(i + 3), tf, i[6], i[7], &refl, &trans);
       put3(o, refl);
       put3(o + 3, trans);
     }},
    {"bsdf_thin_glass_fresnel_caustics", 10, 6, [](const float *i, float *o) {
       Spectrum refl = zero_spectrum(), trans = zero_spectrum();
       FresnelThinFilm tf = {0.0f, 0.0f};
       bsdf_thin_glass_fresnel(kg, i[0] > 0.5f, i[1] > 0.5f, get3(i + 2), get3(i + 5), tf, i[8], i[9], &refl, &trans);
       put3(o, refl);
       put3(o + 3, trans);
     }},
    {"bsdf_thin_glass_transmission_roughness", 2, 1, [](const float *i, float *o) {
       o[0] = bsdf_thin_glass_transmission_roughness(i[0], i[1]);
     }},
    {"bsdf_thin_glass_transmission_eval", 11, 4, [](const float *i, float *o) {
       ThinGlassTrans tg(get3(i), i[9], i[10]);
       float pdf = 0.0f;
       const Spectrum e = bsdf_thin_glass_transmission_eval(kg, &tg.sc, get3(i + 3), get3(i + 6), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_thin_glass_transmission_sample", 13, 8, [](const float *i, float *o) {
       ThinGlassTrans tg(get3(i), i[9], i[10]);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f, eta;
       float2 rough;
       const int label = bsdf_thin_glass_transmission_sample(kg, &tg.sc, get3(i + 3), get3(i + 6), make_float3(i[11], i[12], 0.0f), &eval, &wo, &pdf, &rough, &eta);
       sample_out(o, label, eval, wo, pdf);
     }},
    // N2b 次表面散射与半透漫射（Cycles volume.h / volume_util.h / bssrdf.h / subsurface_disk.h / subsurface_random_walk.h / bsdf_diffuse.h）
    {"volume_color_transmittance", 4, 3, [](const float *i, float *o) {
       put3(o, volume_color_transmittance(get3(i), i[3]));
     }},
    {"volume_sample_channel_pdf", 6, 3, [](const float *i, float *o) {
       put3(o, volume_sample_channel_pdf(get3(i), get3(i + 3)));
     }},
    {"volume_sample_channel", 7, 5, [](const float *i, float *o) {
       float rand = i[6];
       Spectrum pdf = zero_spectrum();
       const int ch = volume_sample_channel(get3(i), get3(i + 3), &rand, &pdf);
       o[0] = float(ch);
       o[1] = rand;
       put3(o + 2, pdf);
     }},
    {"phase_henyey_greenstein", 2, 1, [](const float *i, float *o) {
       o[0] = phase_henyey_greenstein(i[0], i[1]);
     }},
    {"phase_henyey_greenstein_sample", 6, 4, [](const float *i, float *o) {
       float pdf = 0.0f;
       const float3 wo = phase_henyey_greenstein_sample(get3(i), i[3], get2(i + 4), &pdf);
       put3(o, wo);
       o[3] = pdf;
     }},
    {"bssrdf_dipole_compute_Rd", 2, 1, [](const float *i, float *o) {
       o[0] = bssrdf_dipole_compute_Rd(i[0], i[1]);
     }},
    {"bssrdf_dipole_compute_alpha_prime", 2, 1, [](const float *i, float *o) {
       o[0] = bssrdf_dipole_compute_alpha_prime(i[0], i[1]);
     }},
    {"bssrdf_setup_radius_random_walk", 7, 3, [](const float *i, float *o) {
       Bssrdf b = {};
       b.radius = get3(i);
       b.albedo = get3(i + 3);
       b.ior = i[6];
       bssrdf_setup_radius(&b, CLOSURE_BSSRDF_RANDOM_WALK_ID);
       put3(o, b.radius);
     }},
    {"bssrdf_setup_radius_burley", 7, 3, [](const float *i, float *o) {
       Bssrdf b = {};
       b.radius = get3(i);
       b.albedo = get3(i + 3);
       b.ior = i[6];
       bssrdf_setup_radius(&b, CLOSURE_BSSRDF_BURLEY_ID);
       put3(o, b.radius);
     }},
    {"bssrdf_setup_radius_skin", 7, 3, [](const float *i, float *o) {
       Bssrdf b = {};
       b.radius = get3(i);
       b.albedo = get3(i + 3);
       b.ior = i[6];
       bssrdf_setup_radius(&b, CLOSURE_BSSRDF_RANDOM_WALK_SKIN_ID);
       put3(o, b.radius);
     }},
    {"bssrdf_burley_fitting", 1, 1, [](const float *i, float *o) {
       o[0] = bssrdf_burley_fitting(i[0]);
     }},
    {"bssrdf_burley_eval", 2, 1, [](const float *i, float *o) {
       o[0] = bssrdf_burley_eval(i[0], i[1]);
     }},
    {"bssrdf_burley_pdf", 2, 1, [](const float *i, float *o) {
       o[0] = bssrdf_burley_pdf(i[0], i[1]);
     }},
    {"bssrdf_burley_root_find", 1, 1, [](const float *i, float *o) {
       o[0] = bssrdf_burley_root_find(i[0]);
     }},
    {"bssrdf_burley_sample", 2, 2, [](const float *i, float *o) {
       float r = 0.0f, h = 0.0f;
       bssrdf_burley_sample(i[0], i[1], &r, &h);
       o[0] = r;
       o[1] = h;
     }},
    {"bssrdf_num_channels", 3, 1, [](const float *i, float *o) {
       o[0] = bssrdf_num_channels(get3(i));
     }},
    {"bssrdf_sample", 4, 2, [](const float *i, float *o) {
       float r = 0.0f, h = 0.0f;
       bssrdf_sample(get3(i), i[3], &r, &h);
       o[0] = r;
       o[1] = h;
     }},
    {"bssrdf_eval", 4, 3, [](const float *i, float *o) {
       put3(o, bssrdf_eval(get3(i), i[3]));
     }},
    {"bssrdf_pdf", 4, 1, [](const float *i, float *o) {
       o[0] = bssrdf_pdf(get3(i), i[3]);
     }},
    {"subsurface_disk_eval", 5, 3, [](const float *i, float *o) {
       put3(o, subsurface_disk_eval(get3(i), i[3], i[4]));
     }},
    {"subsurface_random_walk_remap_chiang", 3, 2, [](const float *i, float *o) {
       float st = 0.0f, al = 0.0f;
       subsurface_random_walk_remap(i[0], i[1], i[2], &st, &al);
       o[0] = st;
       o[1] = al;
     }},
    {"subsurface_random_walk_remap_vdh", 7, 6, [](const float *i, float *o) {
       Spectrum st = zero_spectrum(), al = zero_spectrum();
       subsurface_random_walk_remap(get3(i), get3(i + 3), i[6], &st, &al);
       put3(o, st);
       put3(o + 3, al);
     }},
    {"subsurface_random_walk_coefficients_vdh", 10, 9, [](const float *i, float *o) {
       Spectrum st = zero_spectrum(), al = zero_spectrum(), tp = get3(i + 7);
       subsurface_random_walk_coefficients(get3(i), get3(i + 3), i[6], true, &st, &al, &tp);
       put3(o, st);
       put3(o + 3, al);
       put3(o + 6, tp);
     }},
    {"subsurface_random_walk_coefficients_chiang", 10, 9, [](const float *i, float *o) {
       Spectrum st = zero_spectrum(), al = zero_spectrum(), tp = get3(i + 7);
       subsurface_random_walk_coefficients(get3(i), get3(i + 3), i[6], false, &st, &al, &tp);
       put3(o, st);
       put3(o + 3, al);
       put3(o + 6, tp);
     }},
    {"eval_phase_dwivedi", 3, 1, [](const float *i, float *o) {
       o[0] = eval_phase_dwivedi(i[0], i[1], i[2]);
     }},
    {"sample_phase_dwivedi", 3, 1, [](const float *i, float *o) {
       o[0] = sample_phase_dwivedi(i[0], i[1], i[2]);
     }},
    {"diffusion_length_dwivedi", 1, 1, [](const float *i, float *o) {
       o[0] = diffusion_length_dwivedi(i[0]);
     }},
    {"direction_from_cosine", 5, 3, [](const float *i, float *o) {
       put3(o, direction_from_cosine(get3(i), i[3], i[4]));
     }},
    {"subsurface_random_walk_pdf", 5, 6, [](const float *i, float *o) {
       Spectrum T = zero_spectrum();
       const Spectrum pdf = subsurface_random_walk_pdf(get3(i), i[3], i[4] > 0.5f, &T);
       put3(o, pdf);
       put3(o + 3, T);
     }},
    {"bsdf_translucent_eval", 6, 4, [](const float *i, float *o) {
       ShaderClosure sc = {};
       DiffuseBsdf *bsdf = (DiffuseBsdf *)&sc;
       bsdf->type = CLOSURE_BSDF_TRANSLUCENT_ID;
       bsdf->N = get3(i);
       float pdf = 0.0f;
       const Spectrum e = bsdf_translucent_eval(&sc, make_float3(0.0f, 0.0f, 1.0f), get3(i + 3), &pdf);
       eval_out(o, e, pdf);
     }},
    {"bsdf_translucent_sample", 8, 8, [](const float *i, float *o) {
       ShaderClosure sc = {};
       DiffuseBsdf *bsdf = (DiffuseBsdf *)&sc;
       bsdf->type = CLOSURE_BSDF_TRANSLUCENT_ID;
       bsdf->N = get3(i);
       Spectrum eval = zero_spectrum();
       float3 wo = zero_float3();
       float pdf = 0.0f;
       const int label = bsdf_translucent_sample(&sc, get3(i + 3), make_float3(0.0f, 0.0f, 1.0f), get2(i + 6), &eval, &wo, &pdf);
       sample_out(o, label, eval, wo, pdf);
     }},
    // 均质体积：有界指数分布采样/PDF、等角采样/PDF、解析自发光积分、面光有效射线区间
    {"sample_exponential_distribution", 4, 1, [](const float *i, float *o) {
       o[0] = sample_exponential_distribution(i[0], i[1], Interval<float>{i[2], i[3]});
     }},
    {"pdf_exponential_distribution", 6, 3, [](const float *i, float *o) {
       put3(o, pdf_exponential_distribution(i[0], get3(i + 1), Interval<float>{i[4], i[5]}));
     }},
    {"volume_equiangular_sample", 12, 2, [](const float *i, float *o) {
       Ray ray = {};
       ray.P = get3(i);
       ray.D = get3(i + 3);
       EquiangularCoefficients coeffs = {};
       coeffs.P = get3(i + 6);
       coeffs.t_range = {i[9], i[10]};
       float pdf = 0.0f;
       o[0] = volume_equiangular_sample(&ray, coeffs, i[11], &pdf);
       o[1] = pdf;
     }},
    {"volume_equiangular_pdf", 12, 1, [](const float *i, float *o) {
       Ray ray = {};
       ray.P = get3(i);
       ray.D = get3(i + 3);
       EquiangularCoefficients coeffs = {};
       coeffs.P = get3(i + 6);
       coeffs.t_range = {i[9], i[10]};
       o[0] = volume_equiangular_pdf(&ray, coeffs, i[11]);
     }},
    {"volume_emission_integrate", 7, 3, [](const float *i, float *o) {
       VolumeShaderCoefficients coeff = {};
       coeff.emission = get3(i);
       coeff.sigma_t = get3(i + 3);
       const int flag = (i[3] > 0.0f || i[4] > 0.0f || i[5] > 0.0f) ? SD_EXTINCTION : 0;
       put3(o, volume_emission_integrate(&coeff, flag, i[6]));
     }},
    {"ray_plane_valid_segment", 11, 3, [](const float *i, float *o) {
       Interval<float> tr = {i[9], i[10]};
       const bool ok = ray_plane_intersect(get3(i), get3(i + 3), get3(i + 6), &tr);
       o[0] = tr.min;
       o[1] = tr.max;
       o[2] = ok ? 1.0f : 0.0f;
     }},
};

// 成像一组（像素滤波、夹取）另放一个文件，表名 imaging_table
#include "ref_imaging.h"
// 材质节点一组，表名 svm_table
#include "ref_svm.h"

static_assert(sizeof(float) == 4, "float32 required");  // 只在小端主机上用（arm64、x86-64），不做字节序转换

int main(int argc, char **argv)
{
  const Entry *e = nullptr;
  for (const Entry &t : table) {
    if (argc == 2 && strcmp(t.id, argv[1]) == 0) e = &t;
  }
  for (const Entry &t : imaging_table) {
    if (argc == 2 && strcmp(t.id, argv[1]) == 0) e = &t;
  }
  for (const Entry &t : svm_table) {
    if (argc == 2 && strcmp(t.id, argv[1]) == 0) e = &t;
  }
  if (!e) {
    fprintf(stderr, "unknown function id: %s\n", argc == 2 ? argv[1] : "(none)");
    return 1;
  }
  init_tables();
  init_imaging_tables();
  init_svm();
  std::vector<float> in(e->n_in), out(e->n_out);
  for (;;) {
    const size_t got = fread(in.data(), sizeof(float), e->n_in, stdin);
    if (got == 0) break;
    if (got != size_t(e->n_in)) {
      fprintf(stderr, "truncated input: last group has %zu of %d floats\n", got, e->n_in);
      return 2;
    }
    e->fn(in.data(), out.data());
    fwrite(out.data(), sizeof(float), e->n_out, stdout);
  }
  return 0;
}
