use std::env;
use std::path::PathBuf;
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[derive(Clone, Copy)]
pub struct BrowserCli {
    pub agent: &'static str,
    pub label: &'static str,
    pub prompt_args: &'static [&'static str],
    binary: &'static str,
    install_path: (&'static str, &'static str),
    installer: &'static str,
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

    pub fn connect(self, progress: impl Fn(&str)) -> Result<(), String> {
        if self.find_executable().is_none() {
            progress(&format!("{} 연결 구성 요소를 내려받는 중…", self.label));
            self.install()?;
        }
        let mut command = self.command()?;
        if self.is_signed_in() {
            return Ok(());
        }

        progress(&format!(
            "{} 브라우저 로그인 시작 중… 브라우저에서 로그인하세요.",
            self.label
        ));
        command.args(self.login_args);
        let status = wait_hidden(&mut command, Duration::from_secs(300))
            .map_err(|error| format!("{} 로그인 실행 오류: {error}", self.label))?;
        if !status.success() || !self.is_signed_in() {
            return Err(format!(
                "{} 로그인 완료를 확인하지 못했습니다 ({}). 연결 버튼을 눌러 다시 시도하세요.",
                self.label, status
            ));
        }
        Ok(())
    }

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
        let mut command = Command::new("powershell.exe");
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
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(super::CREATE_NO_WINDOW);
    let mut child = command.spawn()?;
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "제한 시간이 지났습니다.",
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}
