//! `beiming_r3d-gen`: `beiming_r3d gen` on its own (the same verbs, without beiming_r3d's local models).
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match beiming_r3d_io_gen::cli::command(&args, None) {
        Ok(out) => println!("{out}"),
        Err(e) => {
            println!("REFUSED  {e}");
            std::process::exit(1);
        }
    }
}
