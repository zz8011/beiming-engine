//! beiming_raea goal's verbs in beiming_raea's command line (docs/goal.feature): `beiming_raea goal check|tasks|seen|judge` and `beiming_raea make place`
//! run by the loop's runner (sdk/goal/src/run.ts, on beiming_raea's JavaScriptCore with Node's core), the render moment (a
//! render's video checked at its end), and how what the person typed is regrouped: the asset tools under `beiming_raea make`
//! dispatched as their own verbs, and a verb that moved refused with where it went. beiming_raea-cli runs them (verbs.rs,
//! usage.rs re-export them), so its own crate stays under the size limit.

use std::path::Path;

/// `beiming_raea goal`'s verbs (docs/goal.feature): the loop's runner, sdk/goal/src/run.ts, run here on beiming_raea's JavaScriptCore
/// with Node's core. `goal gates` (the record and critic gates the packs read) is apps/make's, and `goal next` this
/// binary's own (next()).
pub const GOAL_TS: &[&str] = &["check", "tasks"];

/// Verbs that asked a model for its opinion of the work, or the agent to say it looked (docs/check.feature): gone, and
/// said so with where their part went, so an old skill or AGENTS.md that names one is set right at once.
pub fn gone(args: &[String]) -> Option<String> {
    let v = |i: usize| args.get(i).map(String::as_str);
    let what = match (v(0), v(1)) {
        (Some("ask"), _) => "beiming_raea ask",
        (Some("judge"), _) => "beiming_raea judge",
        (Some("goal"), Some("seen")) => "beiming_raea goal seen",
        (Some("goal"), Some("judge")) => "beiming_raea goal judge",
        (Some("goal"), Some("gates")) => "beiming_raea goal gates",
        (Some("check"), _) if args.iter().any(|a| a == "--taste" || a == "--quick") => "beiming_raea check --taste",
        _ => return None,
    };
    Some(format!("{what} is gone (docs/check.feature): `beiming_raea check` is the one check, and a render checks its own output at its end. How the work should look and sound is the beiming_raea skill's and its guides', read while you make it; nothing grades it after."))
}

/// The goal verbs' usage, under the help's (usage.rs reads each verb's flags from it).
pub const GOAL_USAGE: &str = "beiming_raea check [FILE...] [--at edit|render|publish|done] [--goal NAME] [--only ID,...] [--manifest render.json] [--json]   (the one check (docs/check.feature): every rule each goal of brief.ts holds at that moment, real faults only, one line a rule a file; with no goal, the floor. A render runs it on its output at its end and keeps OUT.check.json beside it; publish and done read that and never run it again. review/goal.json; exit 1 on an error. `beiming_raea goal check` is its old name)
       beiming_raea goal tasks [DIR] [--json] | beiming_raea goal tasks [DIR] --apply EDITS.json|- | beiming_raea goal tasks [DIR] --put PUT.json|-   (the brief's plan as the brief's run gives it: open tasks by id, or all as JSON; --apply writes edits by task id back where each task is written, refusing one made by code; a project with no plan gets plan.ts, imported by brief.ts; --put {plan, base} writes the whole plan back only while the brief's is still base)
       beiming_raea goal next [DIR]   (the two or three useful next steps for the project, from its brief, its goals, compositions, renders and checks)";

/// One of GOAL_TS's verbs (or `make place`): printed as it says, and the process exits with its code (1 on an
/// error-level finding, 2 when it couldn't run), so the hook and beiming_raea cloud read the outcome from the exit alone
pub fn goal_ts(args: &[String]) -> Result<String, String> {
    let code = goal_run(args)?;
    std::process::exit(code)
}

/// The render moment (docs/goal.feature MK34): `beiming_raea goal check OUT --at render` on the video a render just wrote, its
/// findings printed after the render's, 1 on an error. Not for a render inside another (BEIMING_RAEA_RECORD=off: a review's
/// tiles, a quick check's stills) or one on beiming_raea cloud's farm (BEIMING_RAEA_GOAL_RENDER=0: the box that sent it runs it).
pub fn render_moment(args: &[String]) -> i32 {
    let off = |k: &str| std::env::var(k).is_ok_and(|v| v == "0" || v == "off");
    if args.first().map(String::as_str) != Some("render") || off("BEIMING_RAEA_GOAL_RENDER") || off("BEIMING_RAEA_RECORD") {
        return 0;
    }
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let Some(out) = flag("-o").filter(|o| matches!(Path::new(o).extension().and_then(|e| e.to_str()), Some("mp4" | "mov" | "webm")) && Path::new(o).is_file()) else {
        return 0;
    };
    let mut a: Vec<String> = vec!["goal".into(), "check".into(), out, "--at".into(), "render".into()];
    if let Some(m) = flag("--manifest") {
        a.extend(["--manifest".into(), m]);
    }
    match goal_run(&a) {
        // an ERROR is a fault in the deliverable: fix its cause in the composition before this render is handed over
        Ok(1) => 1,
        Ok(_) => 0,
        // no runner (an install without the SDK): the render stands, and says so
        Err(e) => {
            println!("beiming_raea check: {e}");
            0
        }
    }
}

/// `beiming_raea goal VERB ...` (and `beiming_raea make place`) run by sdk/goal/src/run.ts on beiming_raea's JavaScriptCore; its output
/// printed, its exit returned
fn goal_run(args: &[String]) -> Result<i32, String> {
    let script = beiming_raea_io_home::home().join("sdk/goal/src/run.ts");
    if !script.is_file() {
        return Err(format!("no goal runner at {}: reinstall beiming_raea (curl -fsSL https://beiming_raea.io/install | sh)", script.display()));
    }
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    // what doctor says of brief.ts's goals (core/brief keeps the types and their doctor): said before anything runs
    let doctor: Vec<String> = beiming_raea_app_make::brief_path(Path::new("."))
        .filter(|b| beiming_raea_app_make::has_goal(b))
        .and_then(|b| beiming_raea_app_make::read_goals(&b).ok())
        .filter(|gs| !gs.is_empty())
        .map(|gs| beiming_raea_core_brief::goal::doctor_all(&beiming_raea_core_brief::goal::Goals::Many(gs)))
        .unwrap_or_default();
    // SAFETY: set before the runner's thread starts, and nothing else here reads the environment meanwhile
    unsafe {
        if std::env::var_os("BEIMING_RAEA_REAL").is_none() {
            std::env::set_var("BEIMING_RAEA_REAL", &me);
        }
        std::env::set_var("BEIMING_RAEA_GOAL_DOCTOR", serde_json::to_string(&doctor).unwrap_or_default());
    }
    // `--apply -`: the edits on stdin, read here and handed to the run (it has no pipe of its own)
    let stdin = if args.windows(2).any(|w| (w[0] == "--apply" || w[0] == "--put") && w[1] == "-") { std::io::read_to_string(std::io::stdin()).unwrap_or_default() } else { String::new() };
    let r = beiming_raea_native::js::run_node(&script, &args[1..], stdin, std::time::Duration::from_secs(6 * 3600));
    print!("{}", r.stdout);
    eprint!("{}", r.stderr);
    Ok(r.exit)
}

/// The asset tools under `beiming_raea make` (docs/goal.feature GL0): each runs as its own verb inside beiming_raea, so `beiming_raea make
/// clothes ...` is dispatched as `clothes ...` once regroup() has read it, and the help's `beiming_raea make clothes` lines are
/// clothes's usage. The rest of `beiming_raea make` (blockout, refs, gen, pick, prep, kit, framing, lenschart, place) is the
/// make verb's own.
pub const MAKE_TOOLS: &[&str] = &["clothes", "motion", "solid", "wear", "splat", "physics", "bake", "sao", "tokensynth", "sounds", "component"];

/// What the person typed, as beiming_raea dispatches it: `make TOOL ...` as `TOOL ...`. A verb that moved is refused with where
/// it went, never run under its old name.
pub fn regroup(args: Vec<String>) -> Result<Vec<String>, String> {
    let a0 = args.first().map(String::as_str);
    let a1 = args.get(1).map(String::as_str);
    match (a0, a1) {
        (Some("make"), Some(t)) if MAKE_TOOLS.contains(&t) => Ok(args[1..].to_vec()),
        (Some(t), _) if MAKE_TOOLS.contains(&t) => Err(format!("beiming_raea {t} is now beiming_raea make {t}: the asset tools are under make, the loop under goal (beiming_raea help)")),
        (Some("part"), _) => Err("beiming_raea part is gone: beiming_raea make component add NAME".into()),
        (Some("next"), _) => Err(concat!("beiming_raea ", "next is now beiming_raea goal next").into()),
        (Some("make"), Some(v @ ("check" | "seen" | "look" | "judge" | "gates"))) => Err(format!("beiming_raea make {v} is now beiming_raea goal {}: make is the asset tools, goal the loop that checks them", if v == "look" { "seen" } else { v })),
        (Some("make"), Some("plan")) => Err(concat!("beiming_raea make ", "plan is now beiming_raea make blockout; a project's tasks are beiming_raea goal tasks").into()),
        _ => Ok(args),
    }
}

/// The help as the person reads it: each asset tool's lines as `beiming_raea make TOOL` (their crates keep their own words).
pub fn under_make(help: &str) -> String {
    let mut out = help.to_string();
    for t in MAKE_TOOLS {
        for end in [' ', '\n', ']', ')'] {
            out = out.replace(&format!("beiming_raea {t}{end}"), &format!("beiming_raea make {t}{end}"));
        }
    }
    out.replace("beiming_raea make make ", "beiming_raea make ")
}

/// The verb a usage line's `beiming_raea WORD NEXT` names: an asset tool's own under make, else WORD.
pub fn verb_at<'a>(toks: &[&'a str], i: usize) -> (&'a str, usize) {
    match (toks.get(i + 1), toks.get(i + 2)) {
        (Some(&"make"), Some(t)) if MAKE_TOOLS.contains(t) => (t, 3),
        (Some(w), _) => (w, 2),
        _ => ("", 1),
    }
}
