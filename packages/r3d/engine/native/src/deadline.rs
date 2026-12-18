//! A child process waited for until a deadline (node.rs's spawnSync `timeout`): its output read as it comes, on threads
//! of their own, so a program that prints more than a pipe holds never stalls on a full pipe while it's waited on.

use std::io::Read;
use std::process::{Child, ExitStatus};
use std::time::{Duration, Instant};

/// `child` waited for at most `limit`: its exit status (None when it ran past the limit, and was killed, or couldn't
/// be waited on) and everything it printed to stdout and stderr
pub fn wait(child: &mut Child, limit: Duration) -> (Option<ExitStatus>, Vec<u8>, Vec<u8>) {
    let out = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let until = Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if Instant::now() >= until => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => break None,
        }
    };
    (status, out.join().unwrap_or_default(), err.join().unwrap_or_default())
}

/// One pipe read to its end on a thread of its own
fn drain(pipe: Option<Box<dyn Read + Send>>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    })
}
