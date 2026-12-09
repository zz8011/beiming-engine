//! `beiming_raea make motion` without the rest of the CLI, for working on this crate while the workspace's other crates are mid-change:
//! `lane build -- cargo run --release -p beiming_raea-app-motion --example motion -- "LINE" --seeds 4 -o CLIP.json`
fn main() {
    let args: Vec<String> = std::iter::once("motion".to_string()).chain(std::env::args().skip(1)).collect();
    match beiming_raea_app_motion::motion(&args) {
        Ok(s) => println!("{s}"),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1)
        }
    }
}
