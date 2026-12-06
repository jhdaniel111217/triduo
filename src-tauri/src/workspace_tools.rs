//! Takes a finished workspace somewhere else: into a code editor, or onto GitHub as a private
//! repository the user owns.

use serde::Serialize;
#[cfg(windows)]
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// GitHub rejects files above this size in a normal push.
const GITHUB_FILE_LIMIT: u64 = 100 * 1024 * 1024;

const DEFAULT_GITIGNORE: &str = "node_modules/\ndist/\nbuild/\n.env\n.env.*\n__pycache__/\n.venv/\ntarget/\n";

#[derive(Serialize)]
pub struct Editor {
    pub id: &'static str,
    pub label: &'static str,
}

const EDITORS: [(&str, &str, &str, &str); 2] = [
    // id, label, executable, folder under Program Files or LOCALAPPDATA\Programs
    ("vscode", "VS Code", "Code.exe", "Microsoft VS Code"),
    ("cursor", "Cursor", "Cursor.exe", "cursor"),
];

/// The editor's app bundle in /Applications or ~/Applications.
#[cfg(target_os = "macos")]
fn editor_executable(id: &str) -> Option<PathBuf> {
    let app = match id {
        "vscode" => "Visual Studio Code.app",
        "cursor" => "Cursor.app",
        _ => return None,
    };
    [Some(PathBuf::from("/Applications")), super::platform::home_dir().map(|home| home.join("Applications"))]
        .into_iter()
        .flatten()
        .map(|dir| dir.join(app))
        .find(|candidate| candidate.is_dir())
}

/// The editor's command on PATH.
#[cfg(all(not(windows), not(target_os = "macos")))]
fn editor_executable(id: &str) -> Option<PathBuf> {
    let name = match id {
        "vscode" => "code",
        "cursor" => "cursor",
        _ => return None,
    };
    super::platform::find_unix_tool(name)
}

/// The editor's own program, from its usual install folders or from its command on PATH.
#[cfg(windows)]
fn editor_executable(id: &str) -> Option<PathBuf> {
    let (_, _, exe, folder) = EDITORS.iter().find(|editor| editor.0 == id)?;
    let installed = [
        env::var_os("LOCALAPPDATA").map(|root| PathBuf::from(root).join("Programs").join(folder)),
        env::var_os("ProgramFiles").map(|root| PathBuf::from(root).join(folder)),
    ];
    let command = if id == "vscode" { "code.cmd" } else { "cursor.cmd" };
    // A command shim such as ...\Microsoft VS Code\bin\code.cmd sits a few folders below the program.
    let from_path = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .map(|directory| directory.join(command))
        .filter(|shim| shim.is_file())
        .flat_map(|shim| shim.ancestors().skip(1).take(4).map(Path::to_path_buf).collect::<Vec<_>>())
        .map(Some)
        .collect::<Vec<_>>();
    installed
        .into_iter()
        .chain(from_path)
        .flatten()
        .map(|directory| directory.join(exe))
        .find(|candidate| candidate.is_file())
}

pub fn installed_editors() -> Vec<Editor> {
    EDITORS
        .iter()
        .filter(|(id, ..)| editor_executable(id).is_some())
        .map(|&(id, label, ..)| Editor { id, label })
        .collect()
}

pub fn open_in_editor(editor: &str, folder: &Path) -> Result<(), String> {
    if !folder.is_dir() {
        return Err("The folder no longer exists.".into());
    }
    let exe = editor_executable(editor).ok_or("That editor is not installed.")?;
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg("-a").arg(exe);
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(exe);
    command
        .arg(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Cannot open the editor: {err}"))
}

/// The GitHub CLI, on PATH or where Homebrew puts it.
#[cfg(not(windows))]
fn github_cli() -> Option<PathBuf> {
    super::platform::find_unix_tool("gh")
}

#[cfg(not(windows))]
fn git_executable() -> Option<PathBuf> {
    super::platform::find_unix_tool("git")
}

/// The GitHub CLI, where its installer puts it or on PATH.
#[cfg(windows)]
fn github_cli() -> Option<PathBuf> {
    let installed = env::var_os("ProgramFiles")
        .map(|root| PathBuf::from(root).join(r"GitHub CLI\gh.exe"))
        .filter(|path| path.is_file());
    installed.or_else(|| {
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .map(|directory| directory.join("gh.exe"))
            .find(|candidate| candidate.is_file())
    })
}

#[cfg(windows)]
fn git_executable() -> Option<PathBuf> {
    let installed = env::var_os("ProgramFiles")
        .map(|root| PathBuf::from(root).join(r"Git\cmd\git.exe"))
        .filter(|path| path.is_file());
    installed.or_else(|| {
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .map(|directory| directory.join("git.exe"))
            .find(|candidate| candidate.is_file())
    })
}

/// Runs a tool in the workspace without a console window and returns its output, or its error text.
fn run(program: &Path, args: &[&str], dir: &Path) -> Result<String, String> {
    let mut command = Command::new(program);
    command.args(args).current_dir(dir).stdin(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(super::CREATE_NO_WINDOW);
    let output = command
        .output()
        .map_err(|err| format!("Cannot run {}: {err}", program.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

/// Opens a Terminal window where the user signs in to GitHub, installing the GitHub CLI with
/// Homebrew first if needed.
#[cfg(target_os = "macos")]
fn open_github_sign_in(gh: Option<&Path>) -> Result<(), String> {
    let quoted = |path: &Path| format!("'{}'", path.display().to_string().replace('\'', r"'\''"));
    let script = match gh {
        Some(gh) => format!("{} auth login --web --git-protocol https", quoted(gh)),
        None => "brew install gh && gh auth login --web --git-protocol https".to_string(),
    };
    let apple_string = script.replace('\\', "\\\\").replace('"', "\\\"");
    Command::new("osascript")
        .args([
            "-e",
            &format!("tell application \"Terminal\" to do script \"{apple_string}\""),
            "-e",
            "tell application \"Terminal\" to activate",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Cannot open GitHub sign-in: {err}"))
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn open_github_sign_in(_gh: Option<&Path>) -> Result<(), String> {
    Err("Run `gh auth login --web` in a terminal to sign in to GitHub.".into())
}

/// Opens a console where the user signs in to GitHub, installing the GitHub CLI first if needed.
#[cfg(windows)]
fn open_github_sign_in(gh: Option<&Path>) -> Result<(), String> {
    let quoted = |path: &Path| format!("'{}'", path.display().to_string().replace('\'', "''"));
    let script = match gh {
        Some(gh) => format!("& {} auth login --web --git-protocol https", quoted(gh)),
        None => "winget install --id GitHub.cli --exact; \
                 & (Join-Path $env:ProgramFiles 'GitHub CLI\\gh.exe') auth login --web --git-protocol https"
            .to_string(),
    };
    let mut command = Command::new("powershell.exe");
    command.args(["-NoLogo", "-NoProfile", "-NoExit", "-Command", &script]);
    #[cfg(windows)]
    command.creation_flags(CREATE_NEW_CONSOLE);
    command
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Cannot open GitHub sign-in: {err}"))
}

#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x00000010;

/// Words that start a request but say nothing about the project, such as "Build a".
const FILLER_WORDS: [&str; 9] = ["build", "make", "create", "write", "generate", "design", "a", "an", "the"];

/// A short GitHub repository name from the request's first words: "Build a simple tip calculator
/// web page: ..." becomes simple-tip-calculator-web-page. The folder's name serves when the request
/// has no Latin words.
fn repository_name(hint: &str, folder: &Path) -> String {
    let words = |text: &str| -> Vec<String> {
        text.split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
            .filter(|word| !word.is_empty())
            .map(str::to_ascii_lowercase)
            .collect()
    };
    let shorten = |words: Vec<String>| {
        let mut name = String::new();
        let meaningful = words.iter().skip_while(|word| FILLER_WORDS.contains(&word.as_str()));
        for word in meaningful.take(5) {
            if !name.is_empty() && name.len() + 1 + word.len() > 40 {
                break;
            }
            if !name.is_empty() {
                name.push('-');
            }
            name.push_str(&word.chars().take(40).collect::<String>());
        }
        name
    };
    let from_hint = shorten(words(hint));
    if !from_hint.is_empty() {
        return from_hint;
    }
    let from_folder = shorten(words(&folder.file_name().unwrap_or_default().to_string_lossy()));
    if from_folder.is_empty() { "triduo-project".into() } else { from_folder }
}

/// A commit subject from the user's message: its first line, cut to 72 characters.
fn commit_subject(message: &str) -> String {
    let line = message.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("Update from Triduo");
    if line.chars().count() <= 72 {
        line.to_string()
    } else {
        format!("{}…", line.chars().take(71).collect::<String>().trim_end())
    }
}

/// Files git would push that GitHub will refuse.
fn oversized_files(git: &Path, dir: &Path) -> Result<Vec<String>, String> {
    let listed = run(git, &["ls-files", "-z"], dir)?;
    Ok(listed
        .split('\0')
        .filter(|path| !path.is_empty())
        .filter(|path| fs::metadata(dir.join(path)).is_ok_and(|meta| meta.len() > GITHUB_FILE_LIMIT))
        .map(str::to_string)
        .collect())
}

/// Commits the workspace and pushes it to GitHub, creating a private repository on the first push.
/// Returns the repository's web address.
/// The first commit is named after the request (name_hint); later ones after the latest message.
pub fn publish_to_github(folder: &Path, name_hint: &str, message: &str) -> Result<String, String> {
    if !folder.is_dir() {
        return Err("The folder no longer exists.".into());
    }
    let gh = github_cli();
    let signed_in = gh.as_deref().is_some_and(|gh| run(gh, &["auth", "status"], folder).is_ok());
    let Some(gh) = gh.filter(|_| signed_in) else {
        open_github_sign_in(github_cli().as_deref())?;
        return Err("Sign in to GitHub in the window that opened, then select Push to GitHub again.".into());
    };
    let git = git_executable().ok_or("Install Git (git-scm.com) to push to GitHub.")?;

    if !folder.join(".git").exists() {
        // A folder inside another repository belongs to that project; pushing it alone would split it.
        if run(&git, &["rev-parse", "--is-inside-work-tree"], folder).is_ok() {
            return Err("This folder is inside another git repository. Push that repository from your own tools.".into());
        }
        run(&git, &["init", "-b", "main"], folder)?;
    }
    let gitignore = folder.join(".gitignore");
    if !gitignore.exists() {
        fs::write(&gitignore, DEFAULT_GITIGNORE).map_err(|err| format!("Cannot write .gitignore: {err}"))?;
    }
    run(&git, &["add", "-A"], folder)?;
    let too_large = oversized_files(&git, folder)?;
    if !too_large.is_empty() {
        return Err(format!(
            "GitHub refuses files over 100 MB: {}. Remove them or add them to .gitignore, then push again.",
            too_large.join(", ")
        ));
    }

    // Commits need an author. Without one in the user's git settings, use their GitHub account.
    let mut identity = Vec::new();
    if run(&git, &["config", "user.email"], folder).map_or(true, |email| email.is_empty()) {
        let account = run(&gh, &["api", "user", "--jq", ".id,.login"], folder)?;
        let mut lines = account.lines();
        let (id, login) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
        identity = vec![
            format!("user.name={login}"),
            format!("user.email={id}+{login}@users.noreply.github.com"),
        ];
    }
    let staged = run(&git, &["diff", "--cached", "--quiet"], folder).is_err();
    if staged {
        let first = run(&git, &["rev-parse", "--verify", "HEAD"], folder).is_err();
        let subject = commit_subject(if first { name_hint } else { message });
        let mut args: Vec<&str> = identity.iter().flat_map(|setting| ["-c", setting.as_str()]).collect();
        args.extend(["commit", "-m", subject.as_str()]);
        run(&git, &args, folder)?;
    } else if run(&git, &["rev-parse", "--verify", "HEAD"], folder).is_err() {
        return Err("The folder has no files to push.".into());
    }

    if run(&git, &["remote", "get-url", "origin"], folder).is_err() {
        let base = repository_name(name_hint, folder);
        let mut created = Err(String::new());
        for attempt in 1..=5 {
            let name = if attempt == 1 { base.clone() } else { format!("{base}-{attempt}") };
            created = run(&gh, &["repo", "create", &name, "--private", "--source", ".", "--remote", "origin"], folder);
            match &created {
                Ok(_) => break,
                Err(error) if error.contains("already exists") => continue,
                Err(_) => break,
            }
        }
        created.map_err(|error| format!("Cannot create the GitHub repository: {error}"))?;
    }

    // Push with the GitHub CLI's sign-in for this command only, leaving the user's git settings alone.
    let helper = format!("credential.https://github.com.helper=!'{}' auth git-credential", gh.display().to_string().replace('\\', "/"));
    run(&git, &["-c", "credential.https://github.com.helper=", "-c", &helper, "push", "-u", "origin", "HEAD"], folder)
        .map_err(|error| format!("Cannot push to GitHub: {error}"))?;
    run(&gh, &["repo", "view", "--json", "url", "--jq", ".url"], folder)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_repositories_from_the_title_or_folder() {
        let folder = Path::new(r"C:\Projects\Buildacompleteperson_1796543380344");
        assert_eq!(
            repository_name("Build a simple tip calculator web page: enter the bill amount", folder),
            "simple-tip-calculator-web-page"
        );
        assert_eq!(repository_name("Personal finance app (WonFlow)!", folder), "personal-finance-app-wonflow");
        assert_eq!(repository_name("집 만들어줘", folder), "buildacompleteperson_1796543380344");
        assert_eq!(repository_name("", Path::new("")), "triduo-project");
    }

    #[test]
    fn writes_commit_subjects_from_the_message() {
        assert_eq!(commit_subject("\n  Add a 25% tip option\nand more"), "Add a 25% tip option");
        assert_eq!(commit_subject(""), "Update from Triduo");
        let long = "word ".repeat(30);
        assert!(commit_subject(&long).ends_with('…') && commit_subject(&long).chars().count() <= 72);
    }
}
