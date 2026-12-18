//! A cache by key in two generations of at most `cap` bytes each, for what's costly to make and too big to keep all
//! of: core/shape's meshes (`cached`) and runtime/calls' built Manifolds (docs/render-memory.feature). One asked for
//! again moves to the newest generation and stays; one made and never asked for again goes a generation later, so two
//! generations at most are held. An entry's weight is its holder's to say; its key counts too.

use std::collections::HashMap;

pub struct Generations<V> {
    now: HashMap<String, (V, usize)>,
    old: HashMap<String, (V, usize)>,
    /// the newest generation's bytes
    bytes: usize,
    cap: usize,
}

impl<V: Clone> Generations<V> {
    pub fn new(cap: usize) -> Self {
        Generations { now: HashMap::new(), old: HashMap::new(), bytes: 0, cap }
    }

    /// What's held for `key`, in either generation: one from the older is held again in the newest.
    pub fn get(&mut self, key: &str) -> Option<V> {
        if let Some((v, _)) = self.now.get(key) {
            return Some(v.clone());
        }
        let (v, weight) = self.old.remove(key)?;
        self.hold(key, v.clone(), weight);
        Some(v)
    }

    /// `v`, weighing `weight` bytes, held for `key` in the newest generation, which becomes the older one when it
    /// would pass the cap.
    pub fn hold(&mut self, key: &str, v: V, weight: usize) {
        let bytes = weight + key.len();
        if self.bytes + bytes > self.cap && !self.now.is_empty() {
            self.old = std::mem::take(&mut self.now);
            self.bytes = 0;
        }
        self.bytes += bytes;
        self.now.insert(key.to_string(), (v, weight));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn held_entries_go_a_generation_at_a_time_and_what_is_asked_again_stays() {
        // entries of a quarter of a generation each
        let mut g = Generations::new(4000);
        g.hold("kept", 1u8, 996);
        for i in 0..12 {
            g.hold(&format!("bar {i:02}"), 1u8, 994);
            assert!(g.get("kept").is_some(), "asked each time, it stays (after bar {i})");
        }
        assert!(g.get("bar 00").is_none(), "made once and never asked again, it went");
        assert!(g.now.len() + g.old.len() <= 8, "two generations at most: {} + {}", g.now.len(), g.old.len());
    }
}
