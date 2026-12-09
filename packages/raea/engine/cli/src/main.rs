//! `beiming_raea render EDIT.tsx -o OUT.mp4|OUT.png|DIR|OUT.sql [--frame N | --at A,B]` and the rest of beiming_raea's command line
//! (lib.rs's `main`), with the allocator every beiming_raea process counts with.

/// ZeroHeap Z1: every allocation counted per thread while BEIMING_RAEA_ZEROHEAP=1 (one relaxed load more otherwise)
#[global_allocator]
static ALLOC: beiming_raea_core_alloc::Counting = beiming_raea_core_alloc::Counting;

fn main() {
    std::process::exit(beiming_raea_cli::main());
}
