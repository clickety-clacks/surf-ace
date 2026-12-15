use std::{env, process::Command};

fn main() {
    for name in ["SURF_ACE_BUILD_COMMIT", "SURF_ACE_BUILD_VERSION"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    // A checkout build identifies the source under test. Packaging passes
    // both values explicitly from the verified product revision and version.
    let git = |args: &[&str]| {
        let output = Command::new("git").args(args).output().ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
    };
    if let Some(head) = git(&["rev-parse", "--git-path", "HEAD"]) {
        println!("cargo:rerun-if-changed={head}");
    }
    if let Some(branch) = git(&["symbolic-ref", "-q", "HEAD"]) {
        if let Some(path) = git(&["rev-parse", "--git-path", &branch]) {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    let commit = env::var("SURF_ACE_BUILD_COMMIT")
        .ok()
        .or_else(|| git(&["rev-parse", "HEAD"]))
        .expect("Set SURF_ACE_BUILD_COMMIT when building outside a Git checkout");
    let version =
        env::var("SURF_ACE_BUILD_VERSION").unwrap_or_else(|_| env!("CARGO_PKG_VERSION").into());
    println!("cargo:rustc-env=SURF_ACE_BUILD_COMMIT={commit}");
    println!("cargo:rustc-env=SURF_ACE_BUILD_VERSION={version}");
}
