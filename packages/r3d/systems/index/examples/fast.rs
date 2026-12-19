//! `beiming_r3d index` without building all of beiming_r3d, to measure the fast pass (docs/index.feature IX1, IX14):
//!   fast add FOLDER | fast search WORDS... | fast status | fast remove ID | fast serve   (cli.rs USAGE)
fn main() {
    std::process::exit(beiming_r3d_sys_index::cli::cli(&std::env::args().skip(1).collect::<Vec<_>>()));
}
