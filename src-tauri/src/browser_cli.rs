#[cfg(windows)]
use std::env;
use std::io;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[derive(Clone, Copy)]
pub struct BrowserCli {
    pub agent: &'static str,
    pub label: &'static str,
    pub prompt_args: &'static [&'static str],
    binary: &'static str,
    #[cfg_attr(not(windows), allow(dead_code))]
    install_path: (&'static str, &'static str),
    #[cfg_attr(not(windows), allow(dead_code))]
    installer: &'static str,
    /// The macOS and Linux install script, run with `curl | bash`.
    #[cfg_attr(windows, allow(dead_code))]
    unix_installer: &'static str,
    login_args: &'static [&'static str],
    status_args: &'static [&'static str],
}

const CHATGPT: BrowserCli = BrowserCli {
    agent: "chatgpt",
    label: "CHATGPT",
    prompt_args: &["exec", "-"],
    binary: "codex",
    install_path: ("LOCALAPPDATA", r"Programs\OpenAI\Codex\bin"),
    installer: "https://chatgpt.com/codex/install.ps1",
    unix_installer: "https://chatgpt.com/codex/install.sh",
    login_args: &["login"],
    status_args: &["login", "status"],
};

const CLAUDE: BrowserCli = BrowserCli {
    agent: "claude",
    label: "CLAUDE",
    prompt_args: &["-p"],
    binary: "claude",
    install_path: ("USERPROFILE", r".local\bin"),
    installer: "https://claude.ai/install.ps1",
    unix_installer: "https://claude.ai/install.sh",
    login_args: &["auth", "login"],
    status_args: &["auth", "status"],
};

pub const BROWSER_CLIS: [BrowserCli; 2] = [CHATGPT, CLAUDE];

impl BrowserCli {
    pub fn for_agent(agent: &str) -> Result<Self, String> {
        BROWSER_CLIS
            .into_iter()
            .find(|cli| cli.agent == agent)
            .ok_or_else(|| format!("지원하지 않는 에이전트: {agent}"))
    }

    pub fn command(self) -> Result<Command, String> {
        self.find_executable().map(Command::new).ok_or_else(|| {
            format!(
                "{} CLI를 찾을 수 없습니다. 상단 {} 버튼을 눌러 계정을 연결하세요.",
                self.label, self.label
            )
        })
    }

    pub fn is_signed_in(self) -> bool {
        self.command().ok().is_some_and(|mut command| {
            command.args(self.status_args);
            wait_hidden(&mut command, Duration::from_secs(10)).is_ok_and(|status| status.success())
        })
    }

    pub fn connect(
        self,
        progress: impl Fn(&str),
        claude_login: &ClaudeLogin,
        notify_claude: impl Fn(),
    ) -> Result<(), String> {
        if self.find_executable().is_none() {
            progress(&format!("{} 연결 구성 요소를 내려받는 중…", self.label));
            self.install()?;
        }
        if self.is_signed_in() {
            return Ok(());
        }

        let timeout = Duration::from_secs(300);
        let mut command = self.command()?;
        let status = if self.agent == "claude" {
            #[cfg(windows)]
            if let Some(native) = claude_npm_binary(&command) {
                command = Command::new(native);
            }
            command.args(self.login_args);
            progress("Finish CLAUDE sign-in in your browser.");
            claude_login.run(command, timeout, notify_claude)?
        } else {
            progress(&format!(
                "{} 브라우저 로그인 시작 중… 브라우저에서 로그인하세요.",
                self.label
            ));
            command.args(self.login_args);
            wait_hidden(&mut command, timeout)
                .map_err(|error| format!("{} 로그인 실행 오류: {error}", self.label))?
        };
        if !status.success() || !self.is_signed_in() {
            return Err(format!(
                "{} 로그인 완료를 확인하지 못했습니다 ({}). 연결 버튼을 눌러 다시 시도하세요.",
                self.label, status
            ));
        }
        Ok(())
    }

    #[cfg(not(windows))]
    fn find_executable(self) -> Option<PathBuf> {
        super::platform::find_unix_tool(self.binary)
    }

    #[cfg(windows)]
    fn find_executable(self) -> Option<PathBuf> {
        let (root_variable, directory) = self.install_path;
        let native_dir = env::var_os(root_variable).map(|root| PathBuf::from(root).join(directory));
        let npm_dir = env::var_os("APPDATA").map(|root| PathBuf::from(root).join("npm"));
        let path = env::var_os("PATH").unwrap_or_default();
        let executable = format!("{}.exe", self.binary);
        let shim = format!("{}.cmd", self.binary);
        native_dir
            .into_iter()
            .chain(env::split_paths(&path))
            .chain(npm_dir)
            .filter(|directory| directory.is_absolute())
            .flat_map(|directory| [directory.join(&executable), directory.join(&shim)])
            .find(|candidate| candidate.is_file())
    }

    fn install(self) -> Result<(), String> {
        #[cfg(not(windows))]
        let mut command = {
            let mut command = Command::new("/bin/bash");
            command.args([
                "-c",
                r#"set -o pipefail; curl -fsSL --max-time 120 "$TRIDUO_CLI_INSTALLER" | bash"#,
            ]);
            command.env("TRIDUO_CLI_INSTALLER", self.unix_installer);
            command
        };
        #[cfg(windows)]
        let mut command = Command::new("powershell.exe");
        #[cfg(windows)]
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$installer = Invoke-RestMethod -Uri $env:TRIDUO_CLI_INSTALLER -TimeoutSec 60
& ([scriptblock]::Create([string]$installer))
"#,
        ]);
        #[cfg(windows)]
        command.env("TRIDUO_CLI_INSTALLER", self.installer);
        if self.agent == "chatgpt" {
            command.env("CODEX_NON_INTERACTIVE", "1");
        }
        let status = wait_hidden(&mut command, Duration::from_secs(300))
            .map_err(|error| format!("{} 설치 실패: {error}", self.label))?;
        if !status.success() || self.find_executable().is_none() {
            return Err(format!("{} 연결 구성 요소 설치를 완료하지 못했습니다 ({}). 인터넷 연결을 확인한 뒤 다시 시도하세요.", self.label, status));
        }
        Ok(())
    }
}

fn wait_hidden(command: &mut Command, timeout: Duration) -> std::io::Result<ExitStatus> {
    wait_for_child(spawn_hidden(command)?, timeout)
}

fn spawn_hidden(command: &mut Command) -> io::Result<Child> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(super::CREATE_NO_WINDOW);
    command.spawn()
}

#[cfg(windows)]
fn claude_npm_binary(cli: &Command) -> Option<PathBuf> {
    let program = std::path::Path::new(cli.get_program());
    if !program.extension()?.eq_ignore_ascii_case("cmd") {
        return None;
    }
    let native = program
        .parent()?
        .join(r"node_modules\@anthropic-ai\claude-code\bin\claude.exe");
    native.is_file().then_some(native)
}

#[derive(Default)]
pub struct ClaudeLogin {
    cancel_request: Mutex<Option<mpsc::Sender<()>>>,
}

struct ClaudeAttemptGuard<'a>(&'a ClaudeLogin);

impl Drop for ClaudeAttemptGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.cancel_request.lock() {
            *active = None;
        }
    }
}

impl ClaudeLogin {
    pub fn cancel(&self) -> Result<(), String> {
        let active = self
            .cancel_request
            .lock()
            .map_err(|_| "Claude sign-in is unavailable.")?;
        if let Some(request) = active.as_ref() {
            let _ = request.send(());
        }
        Ok(())
    }

    fn run(
        &self,
        mut command: Command,
        timeout: Duration,
        notify: impl Fn(),
    ) -> Result<ExitStatus, String> {
        let (cancel_tx, cancel_rx) = mpsc::channel();
        {
            let mut active = self
                .cancel_request
                .lock()
                .map_err(|_| "Claude sign-in is unavailable.")?;
            if active.is_some() {
                return Err("A Claude sign-in attempt is already running.".into());
            }
            *active = Some(cancel_tx);
        }
        let _guard = ClaudeAttemptGuard(self);
        let mut child = spawn_hidden(&mut command)
            .map_err(|err| format!("Cannot start Claude Code sign-in: {err}"))?;
        notify();
        let deadline = Instant::now() + timeout;
        let result = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => {}
                Err(err) => break Err(format!("Cannot check Claude Code sign-in: {err}")),
            }
            if Instant::now() >= deadline {
                break Err("Claude sign-in timed out. Select CLAUDE to try again.".into());
            }
            if cancel_rx.recv_timeout(Duration::from_millis(100)).is_ok() {
                break Err("Claude sign-in canceled.".into());
            }
        };
        if result.is_err() {
            terminate(&mut child);
        }
        result
    }
}

fn terminate(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn wait_for_child(mut child: Child, timeout: Duration) -> io::Result<ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            terminate(&mut child);
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "제한 시간이 지났습니다.",
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn observes_browser_only_login_completion() {
        let mut command = Command::new("powershell.exe");
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "exit 0",
        ]);
        let login = ClaudeLogin::default();
        assert!(login
            .run(command, Duration::from_secs(10), || {})
            .unwrap()
            .success());
        assert!(login.cancel_request.lock().unwrap().is_none());
    }

    #[test]
    fn cancels_browser_only_login_and_clears_the_attempt() {
        let mut command = Command::new("powershell.exe");
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep -Seconds 20",
        ]);
        let login = ClaudeLogin::default();
        let error = login
            .run(command, Duration::from_secs(10), || login.cancel().unwrap())
            .unwrap_err();
        assert_eq!(error, "Claude sign-in canceled.");
        assert!(login.cancel_request.lock().unwrap().is_none());
    }
}
