//! The few things that differ between Windows and macOS: where the home folder is, and which
//! folders hold the user's command line tools.

use std::env;
use std::path::PathBuf;

/// The user's home folder.
pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let variable = "USERPROFILE";
    #[cfg(not(windows))]
    let variable = "HOME";
    env::var_os(variable)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

/// Folders where macOS command line tools are usually installed: Homebrew, Cargo, and the
/// per-user folders the Claude and Codex installers use.
#[cfg(not(windows))]
pub fn unix_tool_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
        .into_iter()
        .map(PathBuf::from)
        .collect();
    if let Some(home) = home_dir() {
        dirs.extend([".local/bin", ".cargo/bin", ".codex/bin"].map(|dir| home.join(dir)));
    }
    dirs
}

/// The first program called `name` on PATH or in the usual tool folders.
#[cfg(not(windows))]
pub fn find_unix_tool(name: &str) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .chain(unix_tool_dirs())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

/// An app opened from Finder or the Dock starts with a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin),
/// not the one the user's shell sets up, so Homebrew, Node, Cargo and the AI CLIs are not found.
/// This adds the login shell's PATH and the usual tool folders. Call it before any thread starts.
#[cfg(target_os = "macos")]
pub fn extend_macos_path() {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let mut dirs: Vec<PathBuf> = Vec::new();
    let shell = env::var_os("SHELL").unwrap_or_else(|| "/bin/zsh".into());
    let login_path = Command::new(&shell)
        .args(["-l", "-c", "printf %s \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()
        .and_then(|mut child| {
            // A slow or broken shell profile must not hold up the app's start.
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break child.wait_with_output().ok(),
                    Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                }
            }
        })
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok());
    if let Some(text) = login_path {
        dirs.extend(env::split_paths(text.trim()));
    }
    dirs.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    dirs.extend(unix_tool_dirs());

    let mut unique: Vec<PathBuf> = Vec::new();
    for dir in dirs.into_iter().filter(|dir| dir.is_absolute()) {
        if !unique.contains(&dir) {
            unique.push(dir);
        }
    }
    if let Ok(path) = env::join_paths(unique) {
        env::set_var("PATH", path);
    }
}
