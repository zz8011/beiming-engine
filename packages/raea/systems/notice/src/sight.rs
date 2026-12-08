//! Where a shot's cameras see a point: in frame, in front, not behind any part, and how many pixels a metre there
//! covers. Every frame's camera is asked, against the scene's real triangles (a BVH over every part's), not boxes.

use bevy::math::{Mat4, Vec3, Vec4};
use beiming_raea_core_scene::{Item, parts_of, vec3};
use serde_json::Value;

/// One frame's camera: world to view, its eye, the focal scale (1 / tan of half the vertical field of view) and the
/// fog's far edge.
#[derive(Clone, Copy, Debug)]
pub struct Cam {
    pub view: Mat4,
    pub eye: Vec3,
    pub focal: f32,
    pub far: f32,
}

/// The frame's camera (its first PerspectiveCamera: Camera3d's fov in degrees, its position and lookAt).
pub fn camera(its: &[Item]) -> Option<Cam> {
    let c = its.iter().find(|i| i.kind == "camera")?;
    let p = vec3(&c.props, "position", [0.0, 0.0, 5.0]);
    let l = vec3(&c.props, "lookAt", [0.0, 0.0, 0.0]);
    let fov = c.props.get("fov").and_then(Value::as_f64).unwrap_or(50.0) as f32;
    let eye = Vec3::new(p[0] as f32, p[1] as f32, p[2] as f32);
    let at = Vec3::new(l[0] as f32, l[1] as f32, l[2] as f32);
    let far = its.iter().find(|i| i.kind == "fog").and_then(|f| f.props.get("far").and_then(Value::as_f64)).unwrap_or(f64::MAX) as f32;
    Some(Cam { view: look_at(eye, at), eye, focal: 1.0 / (fov.to_radians() * 0.5).tan(), far })
}

fn look_at(eye: Vec3, at: Vec3) -> Mat4 {
    let f = (at - eye).normalize_or(Vec3::NEG_Z);
    let s = f.cross(Vec3::Y).normalize_or(Vec3::X);
    let u = s.cross(f);
    Mat4::from_cols(Vec4::new(s.x, u.x, -f.x, 0.0), Vec4::new(s.y, u.y, -f.y, 0.0), Vec4::new(s.z, u.z, -f.z, 0.0), Vec4::new(-eye.dot(s), -eye.dot(u), eye.dot(f), 1.0))
}

struct Node {
    lo: Vec3,
    hi: Vec3,
    /// a leaf's first triangle and count; an inner node's two children
    a: u32,
    b: u32,
    leaf: bool,
}

/// Every part's triangles in a bounding-volume hierarchy, for rays.
pub struct Scene {
    tris: Vec<[Vec3; 3]>,
    nodes: Vec<Node>,
}

/// A leaf holds at most this many triangles.
const LEAF: usize = 4;

impl Scene {
    /// The parts of a frame (every mesh and model, the excused ones too: a wall left out of the checks still hides).
    pub fn of(its: &[Item]) -> Scene {
        let (parts, ..) = parts_of(its, &vec![false; its.len()]);
        Scene::new(parts.into_iter().flat_map(|p| p.tris).collect())
    }

    /// Its triangles' count.
    pub fn len(&self) -> usize {
        self.tris.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tris.is_empty()
    }

    /// The distance from `p` to the nearest surface, up to `look`: along the 26 directions of a cube's faces, edges and
    /// corners, each bisected to under a millimetre at a few centimetres. A fingertip's distance from what a hand holds.
    pub fn reach(&self, p: Vec3, look: f32) -> f32 {
        let mut best = look;
        for x in -1..=1i32 {
            for y in -1..=1i32 {
                for z in -1..=1i32 {
                    if (x, y, z) == (0, 0, 0) {
                        continue;
                    }
                    let d = Vec3::new(x as f32, y as f32, z as f32).normalize();
                    if !self.blocked(p, p + d * best, 0.0) {
                        continue;
                    }
                    let (mut lo, mut hi) = (0.0, best);
                    for _ in 0..7 {
                        let m = (lo + hi) / 2.0;
                        if self.blocked(p, p + d * m, 0.0) { hi = m } else { lo = m }
                    }
                    best = hi;
                }
            }
        }
        best
    }

    pub fn new(tris: Vec<[Vec3; 3]>) -> Scene {
        let mut s = Scene { tris, nodes: Vec::new() };
        if !s.tris.is_empty() {
            let n = s.tris.len();
            s.build(0, n);
        }
        s
    }

    fn build(&mut self, a: usize, b: usize) -> u32 {
        let (mut lo, mut hi) = (Vec3::splat(f32::MAX), Vec3::splat(f32::MIN));
        let (mut clo, mut chi) = (Vec3::splat(f32::MAX), Vec3::splat(f32::MIN));
        for t in &self.tris[a..b] {
            for p in t {
                lo = lo.min(*p);
                hi = hi.max(*p);
            }
            let c = (t[0] + t[1] + t[2]) / 3.0;
            clo = clo.min(c);
            chi = chi.max(c);
        }
        let me = self.nodes.len();
        self.nodes.push(Node { lo, hi, a: a as u32, b: (b - a) as u32, leaf: true });
        if b - a <= LEAF {
            return me as u32;
        }
        let e = chi - clo;
        let k = if e.x >= e.y && e.x >= e.z { 0 } else if e.y >= e.z { 1 } else { 2 };
        let mid = (a + b) / 2;
        self.tris[a..b].select_nth_unstable_by(mid - a, |p, q| (p[0][k] + p[1][k] + p[2][k]).total_cmp(&(q[0][k] + q[1][k] + q[2][k])));
        let left = self.build(a, mid);
        let right = self.build(mid, b);
        self.nodes[me] = Node { lo, hi, a: left, b: right, leaf: false };
        me as u32
    }

    /// Whether anything lies on the segment from `a` to `b` (its first `skip` metres and last millimetre left out).
    pub fn blocked(&self, a: Vec3, b: Vec3, skip: f32) -> bool {
        let len = (b - a).length();
        if self.nodes.is_empty() || len <= skip + 0.001 {
            return false;
        }
        let d = (b - a) / len;
        let inv = d.recip();
        let (t0, t1) = (skip, len - 0.001);
        let mut stack = vec![0u32];
        while let Some(i) = stack.pop() {
            let n = &self.nodes[i as usize];
            if !slab(a, inv, n.lo, n.hi, t0, t1) {
                continue;
            }
            if n.leaf {
                for t in &self.tris[n.a as usize..(n.a + n.b) as usize] {
                    if hit(a, d, t).is_some_and(|t| t > t0 && t < t1) {
                        return true;
                    }
                }
            } else {
                stack.push(n.a);
                stack.push(n.b);
            }
        }
        false
    }
}

fn slab(o: Vec3, inv: Vec3, lo: Vec3, hi: Vec3, mut t0: f32, mut t1: f32) -> bool {
    for k in 0..3 {
        let (a, b) = ((lo[k] - o[k]) * inv[k], (hi[k] - o[k]) * inv[k]);
        let (a, b) = if a <= b { (a, b) } else { (b, a) };
        // a ray along a box's face (inv infinite, 0 * inf NaN) counts as inside on that axis
        if a.is_nan() || b.is_nan() {
            if o[k] < lo[k] || o[k] > hi[k] {
                return false;
            }
            continue;
        }
        t0 = t0.max(a);
        t1 = t1.min(b);
        if t0 > t1 {
            return false;
        }
    }
    true
}

/// Möller-Trumbore: the distance along `d` from `o` to triangle `t`, either side facing.
fn hit(o: Vec3, d: Vec3, t: &[Vec3; 3]) -> Option<f32> {
    let (e1, e2) = (t[1] - t[0], t[2] - t[0]);
    let p = d.cross(e2);
    let det = e1.dot(p);
    if det.abs() < 1e-12 {
        return None;
    }
    let s = o - t[0];
    let u = s.dot(p) / det;
    if !(0.0..=1.0).contains(&u) {
        return None;
    }
    let q = s.cross(e1);
    let v = d.dot(q) / det;
    if v < 0.0 || u + v > 1.0 {
        return None;
    }
    Some(e2.dot(q) / det)
}

/// A point where a fault would show, and the way its surface faces when that's known (a z-fight's faces).
#[derive(Clone, Copy, Debug)]
pub struct Spot {
    pub at: Vec3,
    pub facing: Option<Vec3>,
    /// what of the fault this spot carries: metres (a gap, a depth) or square metres (a z-fight's patch)
    pub size: f32,
}

/// What the shot's cameras saw of a fault.
#[derive(Clone, Debug, Default)]
pub struct Seen {
    /// frames asked, and frames on which some spot showed
    pub frames: usize,
    pub shown: usize,
    /// the most pixels it covered on one frame: a length's pixels, or a patch's side (the square root of its pixels)
    pub px: f32,
    /// the nearest it came to the camera, metres (0 when never seen)
    pub near: f32,
    /// the camera it shows largest to (its index), and where its spots show there: x and y from -1 to 1, y up
    pub best: Option<usize>,
    pub marks: Vec<[f32; 2]>,
}

/// Pixels a metre covers at view depth `z`, on a picture `h` pixels tall.
fn px_per_m(c: &Cam, z: f32, h: f32) -> f32 {
    c.focal * h * 0.5 / z
}

/// Each camera asked whether any spot shows (in frame with a margin, in front, nearer than the fog, facing it, not
/// behind a part), and how large: a gap's or depth's metres as pixels, a patch's area as pixels squared summed over the
/// spots that show.
pub fn seen(spots: &[Spot], area: bool, cams: &[Cam], scene: &Scene, w: f32, h: f32) -> Seen {
    let mut s = Seen { frames: cams.len(), ..Seen::default() };
    for (ci, c) in cams.iter().enumerate() {
        let (mut px, mut any, mut near) = (0f32, false, f32::MAX);
        let mut marks = Vec::new();
        for p in spots {
            let q = c.view.transform_point3(p.at);
            let z = -q.z;
            if z <= 0.05 || z >= c.far {
                continue;
            }
            let (x, y) = (q.x / z * c.focal * h / w, q.y / z * c.focal);
            if x.abs() > 1.02 || y.abs() > 1.02 {
                continue;
            }
            if p.facing.is_some_and(|n| n.dot(c.eye - p.at) <= 0.0) {
                continue;
            }
            // off the surface toward the eye first: the spot's own faces aren't in its way
            if scene.blocked(p.at, c.eye, 0.003) {
                continue;
            }
            any = true;
            marks.push([x, y]);
            near = near.min(z);
            let k = px_per_m(c, z, h);
            px = if area { px + p.size * k * k } else { px.max(p.size * k) };
        }
        if any {
            s.shown += 1;
            let px = if area { px.sqrt() } else { px };
            if s.best.is_none() || px > s.px {
                (s.best, s.marks) = (Some(ci), marks);
            }
            s.px = s.px.max(px);
            s.near = if s.near == 0.0 { near } else { s.near.min(near) };
        }
    }
    s
}
