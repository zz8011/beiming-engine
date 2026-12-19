//! `beiming_r3d render EDIT.tsx -o OUT.mp4|OUT.png|DIR|OUT.sql [--frame N | --at A,B]` and the rest of beiming_r3d's command line
//! (lib.rs's `main`), with the allocator every beiming_r3d process counts with.

/// ZeroHeap Z1: every allocation counted per thread while BEIMING_R3D_ZEROHEAP=1 (one relaxed load more otherwise)
#[global_allocator]
static ALLOC: beiming_r3d_core_alloc::Counting = beiming_r3d_core_alloc::Counting;

fn main() {
    std::process::exit(beiming_r3d_cli::main());
}
