use std::io::Write;
use std::process::{Command, Stdio};

fn parse_glb_json(glb: &[u8]) -> serde_json::Value {
    assert!(glb.len() >= 20, "GLB too short");
    assert_eq!(&glb[0..4], b"glTF");
    let json_len = u32::from_le_bytes([glb[12], glb[13], glb[14], glb[15]]) as usize;
    assert_eq!(&glb[16..20], b"JSON");
    serde_json::from_slice(&glb[20..20 + json_len]).expect("valid GLB JSON chunk")
}

#[test]
fn test_cli_detail_tier_micro_bevel_crease_and_semantic_slots() {
    let bin = env!("CARGO_BIN_EXE_beiming-for3d");
    let dir = std::env::temp_dir().join(format!("for3d_aesthetics_cli_{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);

    // 1. --detail draft < hero < macro increases cylinder triangle count monotonically
    let mut face_counts = Vec::new();
    for tier in ["draft", "hero", "macro"] {
        let mut child = Command::new(bin)
            .args(["eval", "--detail", tier, "--json"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn for3d");
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"p = cyl(1.0, 2.0)\n")
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "tier={tier} stderr={}", String::from_utf8_lossy(&out.stderr));
        let obs: serde_json::Value = serde_json::from_slice(&out.stdout).expect("obs json");
        assert!(obs["ok"].as_bool().unwrap());
        assert!(obs["text"].as_str().unwrap().contains(&format!("detail={tier}")));
        let faces = obs["parts"]["p"]["faces"].as_u64().unwrap();
        face_counts.push(faces);
    }
    assert!(
        face_counts[0] < face_counts[1] && face_counts[1] < face_counts[2],
        "expected draft < hero < macro faces, got {face_counts:?}"
    );

    // 2. End-to-end DSL with micro_bevel, balance_uv, unwrap(mode="triplanar"), semantic presets, and --crease-angle 35
    let glb_path = dir.join("hero_assembly.glb");
    let script = r#"
        detail("hero")
        housing = box(2.0, 1.2, 0.8) | micro_bevel(0.03) | unwrap(mode="triplanar") | mat("anodized_metal")
        shaft = cyl(0.2, 1.6, at=(0, 0, 0.9)) | mat("brushed_steel")
        lens = sphere(0.35, at=(0.6, 0, 0.5)) | mat("frosted_glass")
        base = box(2.6, 1.8, 0.2, z0=-0.6) | mat("matte_ceramic")
        led = box(0.4, 0.08, 0.08, at=(0, 0.62, 0.2)) | mat("emissive_accent")
    "#;
    let mut child = Command::new(bin)
        .args([
            "eval",
            "--scene",
            "--crease-angle",
            "35",
            "--out",
            glb_path.to_str().unwrap(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn hero assembly");
    child.stdin.as_mut().unwrap().write_all(script.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "stderr={}", String::from_utf8_lossy(&out.stderr));
    let glb = std::fs::read(&glb_path).expect("read hero_assembly.glb");
    let json = parse_glb_json(&glb);
    let mats = json["materials"].as_array().expect("materials");
    for expected in [
        "anodized_metal",
        "brushed_steel",
        "frosted_glass",
        "matte_ceramic",
        "emissive_accent",
    ] {
        assert!(
            mats.iter().any(|m| m["name"].as_str() == Some(expected)),
            "missing material '{expected}' in CLI-exported GLB"
        );
    }

    // 3. Invalid --detail and --crease-angle fail cleanly with exit code 2
    let bad_detail = Command::new(bin)
        .args(["eval", "--detail", "ultra_bogus"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(bad_detail.status.code(), Some(2));
    let bad_crease = Command::new(bin)
        .args(["eval", "--crease-angle", "240"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(bad_crease.status.code(), Some(2));

    let _ = std::fs::remove_dir_all(&dir);
    println!("aesthetics_cli_test PASS: N=3 face_counts={face_counts:?}");
}
