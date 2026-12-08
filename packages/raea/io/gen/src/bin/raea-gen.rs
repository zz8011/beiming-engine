//! `beiming_raea-gen`: `beiming_raea gen` on its own (the same verbs, without beiming_raea's local models).
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match beiming_raea_io_gen::cli::command(&args, None) {
        Ok(out) => println!("{out}"),
        Err(e) => {
            println!("REFUSED  {e}");
            std::process::exit(1);
        }
    }
}
