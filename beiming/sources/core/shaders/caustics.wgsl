// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: Apache-2.0
//
// 关焦散用的共享函数，照 Cycles（Blender v5.2.3）内核源码移植；这些源文件都是 Apache-2.0。行号指 intern/cycles/ 下的文件。纯函数，
// 不带绑定。内核只在编译开关 caustics_reflective_off、caustics_refractive_off 的变体里拼进它（path/src/gpu.rs 的 CAUSTICS），开着焦散
// 的内核逐字不变；要用 microfacet.wgsl 的 generalized_schlick_fresnel_cos_t、FresnelRT 与 util.wgsl 的几个函数。函数级比对外壳把它
// 与同目录的 WGSL 文件拼在一起编译。

// kernel/closure/bsdf_microfacet.h:1210-1257: bsdf_thin_glass_fresnel 带上 reflective、refractive 两个开关（关焦散：Cycles 的
// generalized_schlick_setup 把关掉那一边的反射染色或透射染色写 0，见同文件 :110-125）。两个都开时与 microfacet.wgsl 的
// bsdf_thin_glass_fresnel 相同
fn bsdf_thin_glass_fresnel_caustics(reflective: bool, refractive: bool, reflection_tint: vec3f, transmission_tint: vec3f, ior: f32, cos_theta_i: f32) -> FresnelRT {
  let f0 = vec3f(F0_from_ior(ior)) * reflection_tint;
  let fr = generalized_schlick_fresnel_cos_t(ior, cos_theta_i, f0, vec3f(1.0), -ior, select(vec3f(0.0), vec3f(1.0), reflective), select(vec3f(0.0), vec3f(1.0), refractive));
  let r1 = fr.reflectance;
  let t1 = fr.transmittance;
  let cos_theta_t = fr.cos_theta_t;
  if (all(r1 == vec3f(0.0)) && all(t1 == vec3f(0.0))) {
    return FresnelRT(vec3f(0.0), vec3f(0.0));
  }

  let r2 = r1;
  let t2 = t1;

  let c = select(power_vec3(transmission_tint, -1.0 / cos_theta_t), vec3f(0.0), cos_theta_t == 0.0);

  let r2c = r2 * c;
  let r_transmittance = safe_divide_color(c * t1 * t2, vec3f(1.0) - r2c * r2c);
  let r_reflectance = r1 + r_transmittance * r2 * c;
  return FresnelRT(r_reflectance, r_transmittance);
}
