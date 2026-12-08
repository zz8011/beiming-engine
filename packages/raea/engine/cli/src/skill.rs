//! `beiming_raea skill` and `beiming_raea skills install` (docs/skills.feature SK6): the agent skills this beiming_raea ships, version-matched.
//! An agent can hold a skill from an older or newer install than its `beiming_raea`; the copy's front matter names the version it
//! came with (`version:`, stamped by tools/release.sh and by `skills install`), and when that differs from
//! `beiming_raea --version` the agent reads `beiming_raea skill` instead.
use super::*;

pub const USAGE: &str = "beiming_raea skill [NAME] [--reference cli|feed|files|sdk] | beiming_raea skills install --agent claude|codex|kimi|gemini|grokbot [--pin MOVE]... [--no-mcp] [--no-hooks]   (the agent skill this beiming_raea ships, for its version, which beiming_raea --version prints: an agent whose copy names another version reads this; install puts beiming_raea's skills where that agent reads skills, adds the blender MCP server unless --no-mcp, makes each --pin MOVE a /MOVE of its own, and adds beiming_raea's hooks to that agent unless --no-hooks (beiming_raea hook AGENT: media opened in the Mac's viewer goes to beiming_raea show, and the quick check after a composition is saved); a skill folder that's a link is left as it is; grokbot, the Grok Bot app, keeps its skills on its own computer, so its copy is staged on this Mac (BEIMING_RAEA_GROKBOT_HOME moves it) with the grokbot:// links that finish it in Grok Bot, and gets no hooks or MCP server)";

/// `beiming_raea doctor [--fix] [DIR]` (SK10): what doesn't match this beiming_raea, an agent's skill reinstalled by --fix.
pub fn doctor(args: &[String]) -> R<String> {
    let again = |agent: &str| install(&["install".into(), "--agent".into(), agent.into(), "--no-mcp".into()]);
    beiming_raea_app_workspace::doctor::doctor(args, &tools::agent_skills::agents(), &version(), &again)
}

/// This beiming_raea's version: the release's (share/beiming_raea/VERSION), or the crate's for a build from a checkout.
pub fn version() -> String {
    std::fs::read_to_string(beiming_raea_io_home::home().join("VERSION"))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| format!("{}-checkout", env!("CARGO_PKG_VERSION")))
}

/// The skills beiming_raea ships: an install's share/beiming_raea/skills, or a checkout's skills/skills (the beiming_raea-skills submodule).
fn shipped() -> R<PathBuf> {
    let home = beiming_raea_io_home::home();
    ["skills", "skills/skills"].iter().map(|d| home.join(d)).find(|d| d.join("beiming_raea/SKILL.md").is_file()).ok_or_else(|| format!("no skills under {}: reinstall beiming_raea (curl -fsSL https://beiming_raea.io/install | sh), or in a checkout, git submodule update --init skills", home.display()))
}

/// SKILL.md with `version: V` in its front matter (replacing one that's there), so a copy says which beiming_raea it came with.
pub fn stamp(text: &str, v: &str) -> String {
    let Some(rest) = text.strip_prefix("---\n") else { return text.to_string() };
    let Some(end) = rest.find("\n---\n") else { return text.to_string() };
    let lines: Vec<&str> = rest[..end].lines().filter(|l| !l.starts_with("version:")).collect();
    format!("---\n{}\nversion: {v}\n---\n{}", lines.join("\n"), &rest[end + 5..])
}

/// `beiming_raea skill [NAME] [--reference cli|feed|files|sdk]`: the shipped skill's text, or one of its references.
pub fn skill(args: &[String]) -> R<String> {
    let name = args.first().filter(|a| !a.starts_with("--")).map(String::as_str).unwrap_or("beiming_raea");
    let reference = args.iter().position(|a| a == "--reference").map(|i| args.get(i + 1).cloned().ok_or("--reference takes cli, feed, files or sdk"));
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !ok(name) {
        return Err(format!("no skill {name:?}"));
    }
    let dir = shipped()?.join(name);
    if !dir.join("SKILL.md").is_file() {
        return Err(format!("no skill {name:?}{}: {}", if name == "beiming_raea-bevy" { " (beiming_raea-bevy is the beiming_raea skill's 3D guide now: 3d.md beside its SKILL.md)" } else { "" }, installed_names()?.join(", ")));
    }
    match reference {
        Some(r) => {
            let r = r?;
            let path = dir.join("reference").join(format!("{r}.md"));
            if !ok(&r) || !path.is_file() {
                return Err(format!("no reference {r:?} in {name}: cli, feed, files or sdk"));
            }
            std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))
        }
        None => Ok(stamp(&std::fs::read_to_string(dir.join("SKILL.md")).map_err(|e| e.to_string())?, &version())),
    }
}

fn installed_names() -> R<Vec<String>> {
    // beiming_raea-work is internal (work.beiming_raea.io's pages); beiming_raea-skills' _template starts a skill and isn't one
    let ok = |e: &std::fs::DirEntry, n: &str| n != "beiming_raea-work" && !n.starts_with('_') && e.path().join("SKILL.md").is_file();
    let mut v: Vec<String> = std::fs::read_dir(shipped()?).map_err(|e| e.to_string())?.flatten().filter_map(|e| Some(e.file_name().to_string_lossy().into_owned()).filter(|n| ok(&e, n))).collect();
    v.sort();
    Ok(v)
}

/// Copies a folder, following links.
fn copy(from: &Path, to: &Path) -> R<()> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for e in std::fs::read_dir(from).map_err(|e| e.to_string())?.flatten() {
        let (src, dst) = (e.path(), to.join(e.file_name()));
        if src.is_dir() {
            copy(&src, &dst)?;
        } else if src.is_file() {
            std::fs::copy(&src, &dst).map_err(|e| format!("{}: {e}", src.display()))?;
        }
    }
    Ok(())
}

/// `beiming_raea skills install --agent claude|codex|kimi|gemini|grokbot`: beiming_raea's skills, stamped with this version, where that
/// agent reads them; each replaces the copy that was there, but a link (a checkout of beiming_raea-skills) is the person's to keep.
pub fn install(args: &[String]) -> R<String> {
    if args.first().map(String::as_str) != Some("install") {
        return Err(format!("usage: {USAGE}"));
    }
    let agent = args.iter().position(|a| a == "--agent").and_then(|i| args.get(i + 1)).ok_or("which agent: --agent claude|codex|kimi|gemini|grokbot")?;
    let to = tools::agent_skills::folder(agent)?;
    let (from, v) = (shipped()?, version());
    let mut out = String::new();
    for name in installed_names()? {
        let dst = to.join(&name);
        if dst.is_symlink() { out += &format!("{}: a link, left as it is\n", dst.display()); continue; }
        if dst.exists() {
            std::fs::remove_dir_all(&dst).map_err(|e| format!("{}: {e}", dst.display()))?;
        }
        copy(&from.join(&name), &dst)?;
        let md = dst.join("SKILL.md");
        let text = std::fs::read_to_string(&md).map_err(|e| e.to_string())?;
        std::fs::write(&md, stamp(&text, &v)).map_err(|e| e.to_string())?;
        out += &format!("{}: {name} {v}\n", dst.display());
    }
    let old = to.join("beiming_raea-bevy"); // an older beiming_raea's copy (stamped `version:`), whose text is the beiming_raea skill's 3d.md now
    if std::fs::read_to_string(old.join("SKILL.md")).is_ok_and(|t| t.contains("\nversion: ")) && std::fs::remove_dir_all(&old).is_ok() { out += &format!("{}: removed, now beiming_raea's 3d.md\n", old.display()); }
    // pinned moves (SK10): a skill per move, so an agent's /quieter loads the one guide
    for (i, a) in args.iter().enumerate() {
        if a == "--pin" {
            let m = args.get(i + 1).ok_or("--pin takes a move: quieter, bolder, layout, adapt...")?;
            out += &tools::agent_mcp::pin(&to, m, &v)?;
        }
    }
    // Grok Bot (SK13): no hooks or MCP server; its copy gets a preface and the links that finish it (agent_grokbot.rs)
    if agent == "grokbot" { return tools::agent_grokbot::stage(&to, out); }
    // every agent's hooks (A5d, SK10), in its own config: --no-hooks leaves it alone
    if !args.iter().any(|a| a == "--no-hooks") { out += &tools::agent_hooks::install(agent)?; }
    // the MCP servers beiming_raea offers (SK11): blender, for a running Blender; --no-mcp leaves the agent's servers alone
    if !args.iter().any(|a| a == "--no-mcp") {
        out += &tools::agent_mcp::offer(agent)?;
        out += "\n";
    }
    Ok(format!("{out}{agent} reads them in its next session"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamp_puts_one_version_in_the_front_matter() {
        let md = "---\nname: beiming_raea\nversion: 0.0.1\ndescription: d\n---\n\n# beiming_raea\n";
        assert_eq!(stamp(md, "0.1.0-canary.3"), "---\nname: beiming_raea\ndescription: d\nversion: 0.1.0-canary.3\n---\n\n# beiming_raea\n");
        assert_eq!(stamp("# no front matter\n", "1"), "# no front matter\n");
    }

    #[test]
    fn the_skill_and_its_references_come_from_this_beiming_raea() {
        let core = skill(&[]).unwrap();
        assert!(core.starts_with("---\nname: beiming_raea\n") && core.contains(&format!("\nversion: {}\n---\n", version())), "{}", &core[..200.min(core.len())]);
        assert!(skill(&["--reference".into(), "cli".into()]).unwrap().contains("beiming_raea render"));
        assert!(skill(&["beiming_raea-bevy".into()]).unwrap_err().contains("3d.md") && installed_names().unwrap() == ["beiming_raea"]);
        assert!(skill(&["../x".into()]).is_err());
        assert!(skill(&["--reference".into(), "../../x".into()]).is_err());
        // Grok Bot's Add new skill takes a file of at most 256 KB: the shipped SKILL.md with its preface fits
        assert!(tools::agent_grokbot::with_preface(&core, Path::new("/h")).len() < tools::agent_grokbot::MAX_SKILL);
    }
}
