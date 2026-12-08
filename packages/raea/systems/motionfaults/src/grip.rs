//! A hand that holds something and hasn't closed on it: a thumb left beside a ladder post, a finger off a grip.
//! Given a hand's fingertips' distances to the nearest surface (beiming_raea-sys-notice's `Scene::reach`), which of them are
//! open. A hand holds when two or more tips rest on a surface; while it does, a tip left OFF or more away hasn't
//! closed round what it holds.

/// A fingertip this close to a surface is on it.
pub const ON: f32 = 0.015;
/// While a hand holds, a tip this far off any surface hasn't closed on what it holds. Gambit's ladder lab before
/// 68a505a ("the thumb not wrapping round what the hand holds"): with the fingers on the grab post, the thumb 50-54 mm
/// off it and the index 26-46 mm; after, the thumb 22 mm at most (closed over the fingers, a finger's thickness out)
/// and the fingertips 1-2 mm.
pub const OFF: f32 = 0.03;
/// How far out a surface is looked for from a tip.
pub const LOOK: f32 = 0.06;

/// The tips (their places in `d`) open while the hand holds; none when it doesn't.
pub fn open(d: &[f32]) -> Vec<usize> {
    if d.iter().filter(|&&x| x <= ON).count() < 2 {
        return Vec::new();
    }
    (0..d.len()).filter(|&i| d[i] >= OFF).collect()
}

#[cfg(test)]
mod tests {
    use super::open;

    #[test]
    fn the_ladder_labs_thumb_before_and_after_its_fix() {
        // thumb, index, middle, ring, pinky: frame 200 of fp-lab-ladder-hand-r, right hand
        assert_eq!(open(&[0.052, 0.046, 0.008, 0.002, 0.001]), vec![0, 1], "before 68a505a: thumb and index off the post");
        assert!(open(&[0.022, 0.002, 0.002, 0.002, 0.001]).is_empty(), "after: the thumb closed over the fingers");
    }

    #[test]
    fn a_hand_that_holds_nothing_is_never_open() {
        assert!(open(&[0.06, 0.06, 0.06, 0.06, 0.06]).is_empty(), "in the air");
        assert!(open(&[0.003, 0.05, 0.05, 0.05, 0.05]).is_empty(), "one tip touching is a touch, not a hold");
    }
}
