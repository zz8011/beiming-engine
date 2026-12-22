// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Parameterized budget profiles for deterministic 3D asset and WebGPU scene gating.

const SHARED = {
  max_draw_calls: 80,
  min_fps: 55,
  max_frame_p95_ms: 17.5,
  max_flipped_normals_pct: 0.5,
  max_ground_contact_err_mm: 2.0,
  z_fighting_dist_m: 0.0005,
  allow_open: false,
};

export const BUDGET_PROFILES = Object.freeze({
  web_hero: Object.freeze({ ...SHARED, max_glb_gzip_mb: 6, max_triangles: 45000, max_vram_mb: 64 }),
  web_prop: Object.freeze({ ...SHARED, max_glb_gzip_mb: 8, max_triangles: 25000, max_vram_mb: 32 }),
  web_scene: Object.freeze({ ...SHARED, max_glb_gzip_mb: 22, max_triangles: 300000, max_vram_mb: 256 }),
  mobile_safe: Object.freeze({ ...SHARED, max_glb_gzip_mb: 4, max_triangles: 15000, max_draw_calls: 40, max_vram_mb: 32 }),
});

export function resolveBudget(profile) {
  return typeof profile === 'string' && Object.hasOwn(BUDGET_PROFILES, profile)
    ? BUDGET_PROFILES[profile]
    : null;
}
