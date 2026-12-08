//! `beiming_raea-voice`: beiming_raea voice on its own (what `beiming_raea voice` runs), for a build that needs none of the engine.
fn main() {
    let args: Vec<String> = std::iter::once("voice".to_string()).chain(std::env::args().skip(1)).collect();
    match beiming_raea_app_voice::cli(&args) {
        Ok(s) if s.is_empty() => {}
        Ok(s) => println!("{s}"),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
