//! Curvature- and detail-tier-adaptive tessellation helpers.
//!
//! Provides a single source of truth (`DetailTier`) for converting target
//! chordal (sagitta) error budgets and primitive radii/curvatures into
//! monotonically increasing segment counts (`draft < hero < macro`).

use crate::math::Vec3;
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;

/// Tessellation detail tier for curved primitives, fillets, lofts, and sweeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DetailTier {
    Draft,
    #[default]
    Hero,
    Macro,
}

impl DetailTier {
    /// Parse a detail tier name (`draft`, `hero`, `macro`; case-insensitive).
    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "draft" | "low" | "preview" => Ok(Self::Draft),
            "hero" | "high" | "prod" | "production" => Ok(Self::Hero),
            "macro" | "ultra" | "closeup" | "close_up" => Ok(Self::Macro),
            other => Err(format!(
                "unknown detail tier '{other}' (valid: draft, hero, macro)"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Hero => "hero",
            Self::Macro => "macro",
        }
    }

    /// Relative base chordal (sagitta) error ratio `delta / R` at unit radius `R = 1.0`.
    #[inline]
    pub fn base_sagitta_ratio(self) -> f64 {
        match self {
            Self::Draft => 0.020,
            Self::Hero => 0.003,
            Self::Macro => 0.0007,
        }
    }

    /// Maximum allowed sagitta (chordal deviation) for a circle of `radius`.
    /// Scales mildly sub-linearly with radius so larger hero curves automatically
    /// receive finer tessellation while preserving `draft > hero > macro` error ordering.
    #[inline]
    pub fn chord_sagitta_error(self, radius: f64) -> f64 {
        let r = if radius.is_finite() && radius > 1e-9 {
            radius
        } else {
            1.0
        };
        let scale_factor = r.max(0.05).powf(0.25);
        r * (self.base_sagitta_ratio() / scale_factor)
    }

    /// Compute exact chord-bounded segment count for a full circle of `radius`.
    /// Guarantees `draft < hero < macro` for identical radii within safe clamps.
    pub fn circle_segments(self, radius: f64, min_clamp: usize, max_clamp: usize) -> usize {
        let (tier_floor, tier_ceil) = match self {
            Self::Draft => (16usize, 48usize),
            Self::Hero => (48usize, 96usize),
            Self::Macro => (96usize, 128usize),
        };
        let r = if radius.is_finite() && radius > 1e-9 {
            radius
        } else {
            1.0
        };
        let delta = self.chord_sagitta_error(r);
        let cos_val = (1.0 - delta / r).clamp(-1.0, 0.999_999);
        let raw = (PI / cos_val.acos()).ceil() as usize;
        // Round up to even count for clean axis symmetry in Booleans & views.
        let even = if raw % 2 == 1 { raw + 1 } else { raw };
        let lo = tier_floor.max(min_clamp).min(max_clamp);
        let hi = tier_ceil.min(max_clamp).max(lo);
        even.clamp(lo, hi)
    }

    /// Adaptive `(u_segs, v_segs)` for a UV sphere of `radius`.
    pub fn sphere_segments(self, radius: f64) -> (usize, usize) {
        let (u_lo, u_hi) = match self {
            Self::Draft => (16usize, 32usize),
            Self::Hero => (48usize, 64usize),
            Self::Macro => (80usize, 96usize),
        };
        let r = if radius.is_finite() && radius > 1e-9 {
            radius
        } else {
            1.0
        };
        let delta = self.chord_sagitta_error(r);
        let cos_val = (1.0 - delta / r).clamp(-1.0, 0.999_999);
        let raw = (PI / cos_val.acos()).ceil() as usize;
        let even = if raw % 2 == 1 { raw + 1 } else { raw };
        let u = even.clamp(u_lo, u_hi);
        let v = (u / 2).clamp(8, 48);
        (u, v)
    }

    /// Adaptive `(major_segs, minor_segs)` for a torus.
    pub fn torus_segments(self, major_r: f64, minor_r: f64) -> (usize, usize) {
        let (maj_lo, maj_hi, min_lo, min_hi) = match self {
            Self::Draft => (16usize, 32usize, 8usize, 16usize),
            Self::Hero => (48usize, 72usize, 24usize, 36usize),
            Self::Macro => (80usize, 96usize, 40usize, 48usize),
        };
        let maj_raw = {
            let r = if major_r.is_finite() && major_r > 1e-9 {
                major_r
            } else {
                1.0
            };
            let delta = self.chord_sagitta_error(r);
            let cos_val = (1.0 - delta / r).clamp(-1.0, 0.999_999);
            let n = (PI / cos_val.acos()).ceil() as usize;
            if n % 2 == 1 { n + 1 } else { n }
        };
        let min_raw = {
            let r = if minor_r.is_finite() && minor_r > 1e-9 {
                minor_r
            } else {
                0.25
            };
            let delta = self.chord_sagitta_error(r);
            let cos_val = (1.0 - delta / r).clamp(-1.0, 0.999_999);
            let n = (PI / cos_val.acos()).ceil() as usize;
            if n % 2 == 1 { n + 1 } else { n }
        };
        (maj_raw.clamp(maj_lo, maj_hi), min_raw.clamp(min_lo, min_hi))
    }

    /// Adaptive circumferential segment count for a revolve profile `(r, z)`.
    pub fn revolve_segments(self, profile: &[(f64, f64)]) -> usize {
        let max_r = profile
            .iter()
            .map(|&(r, _)| if r.is_finite() { r.abs() } else { 0.0 })
            .fold(0.0f64, f64::max);
        self.circle_segments(max_r.max(1e-3), 6, 128)
    }

    /// Adaptive segment count for a loft using the maximum radial extent across sections.
    pub fn loft_segments(self, sections: &[(f64, Vec<(f64, f64)>)]) -> usize {
        let max_r = sections
            .iter()
            .flat_map(|(_, poly)| poly.iter())
            .map(|&(x, y)| {
                if x.is_finite() && y.is_finite() {
                    x.hypot(y)
                } else {
                    0.0
                }
            })
            .fold(0.0f64, f64::max);
        self.circle_segments(max_r.max(1e-3), 8, 128)
    }

    /// Adaptive ring segment count for tubes and arc-tubes of `tube_radius`.
    pub fn tube_ring_segments(self, tube_radius: f64) -> usize {
        let (lo, hi) = match self {
            Self::Draft => (8usize, 16usize),
            Self::Hero => (20usize, 32usize),
            Self::Macro => (40usize, 64usize),
        };
        let r = if tube_radius.is_finite() && tube_radius > 1e-9 {
            tube_radius
        } else {
            0.1
        };
        let delta = self.chord_sagitta_error(r);
        let cos_val = (1.0 - delta / r).clamp(-1.0, 0.999_999);
        let n = (PI / cos_val.acos()).ceil() as usize;
        let even = if n % 2 == 1 { n + 1 } else { n };
        even.clamp(lo, hi)
    }

    /// Adaptive arc segment count for an elliptical arc tube spanning `span_deg`.
    pub fn arc_segments(self, rx: f64, rz: f64, span_deg: f64) -> usize {
        let r = rx.abs().max(rz.abs()).max(1e-3);
        let full = self.circle_segments(r, 8, 128);
        let frac = (span_deg.abs() / 360.0).clamp(0.1, 2.0);
        let scaled = ((full as f64) * frac).ceil() as usize;
        let (lo, hi) = match self {
            Self::Draft => (6usize, 32usize),
            Self::Hero => (24usize, 72usize),
            Self::Macro => (48usize, 128usize),
        };
        scaled.clamp(lo, hi)
    }

    /// Adaptive curve sample count for Bezier / NURBS control polylines based on total turning angle.
    pub fn curve_segments(self, ctrl: &[Vec3]) -> usize {
        let mut total_turn = 0.0f64;
        if ctrl.len() >= 3 {
            for i in 1..(ctrl.len() - 1) {
                let d0 = ctrl[i] - ctrl[i - 1];
                let d1 = ctrl[i + 1] - ctrl[i];
                if d0.len_sq() > 1e-18 && d1.len_sq() > 1e-18 {
                    let dot = d0.normalized().dot(d1.normalized()).clamp(-1.0, 1.0);
                    total_turn += dot.acos();
                }
            }
        }
        let max_turn_step = match self {
            Self::Draft => 18.0_f64.to_radians(),
            Self::Hero => 6.0_f64.to_radians(),
            Self::Macro => 2.5_f64.to_radians(),
        };
        let (lo, hi) = match self {
            Self::Draft => (10usize, 32usize),
            Self::Hero => (28usize, 72usize),
            Self::Macro => (64usize, 128usize),
        };
        let by_turn = (total_turn / max_turn_step).ceil() as usize;
        by_turn.clamp(lo, hi)
    }

    /// Adaptive bevel/fillet segment count for rounded edges.
    #[inline]
    pub fn fillet_segments(self) -> usize {
        match self {
            Self::Draft => 2,
            Self::Hero => 4,
            Self::Macro => 6,
        }
    }
}

/// Compute the theoretical sagitta (maximum chordal error) of an `n`-sided regular polygon on radius `r`.
#[inline]
pub fn circle_sagitta(radius: f64, segs: usize) -> f64 {
    let n = segs.max(3) as f64;
    radius.max(0.0) * (1.0 - (PI / n).cos())
}

/// Refine a 3D sweep polyline by subdividing curved spans according to `tier` while keeping
/// sharp corners (`turn >= 60 deg`) exact. Straight collinear segments are left untouched.
pub fn refine_sweep_path_for_tier(path: &[Vec3], tier: DetailTier) -> Vec<Vec3> {
    if path.len() < 3 {
        return path.to_vec();
    }
    let subdivs = match tier {
        DetailTier::Draft => 1usize,
        DetailTier::Hero => 2usize,
        DetailTier::Macro => 4usize,
    };
    if subdivs <= 1 {
        return path.to_vec();
    }
    let sharp_cos = 60.0_f64.to_radians().cos();
    let straight_cos = 2.0_f64.to_radians().cos();
    let mut is_curved = vec![false; path.len().saturating_sub(1)];
    for i in 1..(path.len() - 1) {
        let d0 = path[i] - path[i - 1];
        let d1 = path[i + 1] - path[i];
        if d0.len_sq() > 1e-18 && d1.len_sq() > 1e-18 {
            let dot = d0.normalized().dot(d1.normalized()).clamp(-1.0, 1.0);
            if dot > sharp_cos && dot < straight_cos {
                is_curved[i - 1] = true;
                is_curved[i] = true;
            }
        }
    }
    let max_out = 256usize;
    let mut out = Vec::with_capacity(path.len() * subdivs.min(4));
    for i in 0..(path.len() - 1) {
        let p0 = path[i];
        let p1 = path[i + 1];
        out.push(p0);
        if is_curved[i] && out.len() + subdivs < max_out {
            // Centripetal-like Catmull-Rom interpolation clamped against overshoot
            let prev = if i > 0 { path[i - 1] } else { p0 * 2.0 - p1 };
            let next = if i + 2 < path.len() {
                path[i + 2]
            } else {
                p1 * 2.0 - p0
            };
            let prev_d = p0 - prev;
            let curr_d = p1 - p0;
            let next_d = next - p1;
            let keep_prev = prev_d.len_sq() > 1e-18
                && curr_d.len_sq() > 1e-18
                && prev_d.normalized().dot(curr_d.normalized()) > sharp_cos;
            let keep_next = next_d.len_sq() > 1e-18
                && curr_d.len_sq() > 1e-18
                && next_d.normalized().dot(curr_d.normalized()) > sharp_cos;
            let m0 = if keep_prev { (p1 - prev) * 0.5 } else { curr_d };
            let m1 = if keep_next { (next - p0) * 0.5 } else { curr_d };
            for s in 1..subdivs {
                let t = (s as f64) / (subdivs as f64);
                let t2 = t * t;
                let t3 = t2 * t;
                let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
                let h10 = t3 - 2.0 * t2 + t;
                let h01 = -2.0 * t3 + 3.0 * t2;
                let h11 = t3 - t2;
                out.push(p0 * h00 + m0 * h10 + p1 * h01 + m1 * h11);
            }
        }
    }
    if let Some(&last) = path.last() {
        out.push(last);
    }
    out
}
