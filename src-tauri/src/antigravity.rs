use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const SERVER_VERSION: &str = "1.5.2";
const SERVER_EXE: &str = "agy_acp_server.exe";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(600);
const CONNECTION_REQUIRED: &str = "상단 GEMINI 버튼을 눌러 Google 계정을 연결하세요.";
const SIGN_IN_REQUIRED: &str = "상단 GEMINI 버튼을 눌러 Google 계정으로 로그인하세요.";

#[derive(Default)]
pub struct GoogleConnection(Mutex<Option<Connection>>);

impl GoogleConnection {
    pub fn check_saved_session(&self, data_dir: &Path) -> bool {
        self.with_connection(data_dir, false, |connection| {
            if connection.first_session.is_none() {
                connection.first_session =
                    Some(connection.new_session().map_err(RpcError::message)?);
            }
            Ok(())
        })
        .is_ok()
    }

    pub fn requires_sign_in(error: &str) -> bool {
        matches!(error, CONNECTION_REQUIRED | SIGN_IN_REQUIRED)
    }

    pub fn connect(&self, data_dir: &Path, on_login: impl FnOnce()) -> Result<(), String> {
        self.with_connection(data_dir, true, |connection| {
            match connection.new_session() {
                Ok(session) => connection.first_session = Some(session),
                Err(error) if error.is_auth_required() => {
                    on_login();
                    connection.sign_in()?;
                    connection.first_session =
                        Some(connection.new_session().map_err(RpcError::message)?);
                }
                Err(error) => return Err(error.message()),
            }
            Ok(())
        })
    }

    pub fn prompt(&self, data_dir: &Path, text: &str) -> Result<String, String> {
        self.with_connection(data_dir, false, |connection| {
            connection.prompt(vec![json!({"type": "text", "text": text})])
        })
    }

    pub fn prompt_with_image(
        &self,
        data_dir: &Path,
        text: &str,
        image_base64: &str,
    ) -> Result<String, String> {
        self.with_connection(data_dir, false, |connection| {
            connection.prompt(vec![
                json!({"type": "text", "text": text}),
                json!({"type": "image", "mimeType": "image/png", "data": image_base64}),
            ])
        })
    }

    fn with_connection<T>(
        &self,
        data_dir: &Path,
        allow_install: bool,
        run: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut slot = self
            .0
            .lock()
            .map_err(|_| "Gemini 연결 상태를 읽을 수 없습니다.".to_string())?;
        if slot
            .as_mut()
            .is_some_and(|connection| !matches!(connection.child.try_wait(), Ok(None)))
        {
            *slot = None;
        }
        if slot.is_none() {
            let install_dir = data_dir.join("antigravity").join(SERVER_VERSION);
            let exe = install_dir.join(SERVER_EXE);
            if !exe.is_file() {
                if !allow_install {
                    return Err(CONNECTION_REQUIRED.to_string());
                }
                install_server(&install_dir)?;
            }
            *slot = Some(Connection::start(&exe)?);
        }
        let result = run(slot.as_mut().expect("connection was initialized"));
        if result.is_err() {
            *slot = None;
        }
        result
    }
}

// Release artifacts and hashes are published by Google in the ACP Registry.
fn install_server(install_dir: &Path) -> Result<(), String> {
    let (arch, sha256) = match env::consts::ARCH {
        "x86_64" => (
            "x86_64",
            "5cbadd4f4df698572473d8890fc26ec2dc1724501f06e3a963941daec2bd21d6",
        ),
        "aarch64" => (
            "arm64",
            "8a4b2ea8df2ffefae33309348752e9119d21a6d36090c0eb48631c2e8f5781ab",
        ),
        _ => {
            return Err(
                "이 Windows 아키텍처에는 Gemini 연결 구성 요소가 제공되지 않습니다.".to_string(),
            )
        }
    };
    let url = format!("https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-{SERVER_VERSION}-windows-{arch}.zip");
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let staging = install_dir.with_extension(format!("installing-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&staging).map_err(|error| format!("Gemini 설치 폴더 생성 실패: {error}"))?;

    let result = (|| {
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$archive = Join-Path $env:TRIDUO_AGY_STAGE 'server.zip'
Invoke-WebRequest -UseBasicParsing -Uri $env:TRIDUO_AGY_URL -OutFile $archive -TimeoutSec 240
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $env:TRIDUO_AGY_SHA256) {
    throw 'Antigravity archive checksum mismatch'
}
Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $env:TRIDUO_AGY_STAGE 'server')
"#,
        ]);
        cmd.env("TRIDUO_AGY_STAGE", &staging)
            .env("TRIDUO_AGY_URL", url)
            .env("TRIDUO_AGY_SHA256", sha256);
        #[cfg(windows)]
        cmd.creation_flags(super::CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|error| format!("Gemini 설치 시작 실패: {error}"))?;
        if !output.status.success() {
            let details = String::from_utf8_lossy(&output.stderr);
            let message = details
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("다운로드 또는 압축 해제 실패");
            return Err(format!("Gemini 설치 실패: {message}"));
        }
        let extracted = staging.join("server");
        if !extracted.join(SERVER_EXE).is_file() {
            return Err("Gemini 설치 파일에 실행 프로그램이 없습니다.".to_string());
        }
        if let Err(error) = fs::rename(extracted, install_dir) {
            // Another Triduo instance may have finished installing the same release.
            if !install_dir.join(SERVER_EXE).is_file() {
                return Err(format!("Gemini 설치 저장 실패: {error}"));
            }
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(staging);
    result
}

struct Connection {
    child: Child,
    input: ChildStdin,
    output: mpsc::Receiver<Value>,
    next_id: u64,
    auth_methods: Vec<Value>,
    first_session: Option<String>,
}

enum RpcError {
    Process(String),
    Remote(Value),
}

impl RpcError {
    fn is_auth_required(&self) -> bool {
        matches!(self, Self::Remote(error) if error["code"].as_i64() == Some(-32000))
    }

    fn message(self) -> String {
        match self {
            error if error.is_auth_required() => SIGN_IN_REQUIRED.to_string(),
            Self::Process(message) => message,
            Self::Remote(error) => format!(
                "Gemini 오류: {}",
                error["message"].as_str().unwrap_or("알 수 없는 오류")
            ),
        }
    }
}

impl Connection {
    fn start(exe: &Path) -> Result<Self, String> {
        let mut cmd = Command::new(exe);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(super::CREATE_NO_WINDOW);
        let mut child = cmd
            .spawn()
            .map_err(|error| format!("Gemini 연결 시작 실패: {error}"))?;
        let input = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, output) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(message) = serde_json::from_str(&line) {
                    if sender.send(message).is_err() {
                        break;
                    }
                }
            }
        });
        let mut connection = Self {
            child,
            input,
            output,
            next_id: 0,
            auth_methods: Vec::new(),
            first_session: None,
        };
        let (result, _) = connection.request("initialize", json!({
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": {"name": "triduo", "title": "Triduo", "version": env!("CARGO_PKG_VERSION")}
        }), REQUEST_TIMEOUT).map_err(RpcError::message)?;
        if result["protocolVersion"].as_u64() != Some(1) {
            return Err("Gemini 연결 프로토콜 버전이 지원되지 않습니다.".to_string());
        }
        connection.auth_methods = result["authMethods"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        Ok(connection)
    }

    fn sign_in(&mut self) -> Result<(), String> {
        if !self.auth_methods.iter().any(|method| {
            method["id"] == "oauth-personal"
                && matches!(method["type"].as_str(), None | Some("agent"))
        }) {
            return Err(
                "Gemini가 이 연결에 Google 브라우저 로그인을 제공하지 않았습니다.".to_string(),
            );
        }
        self.request(
            "authenticate",
            json!({"methodId": "oauth-personal"}),
            LOGIN_TIMEOUT,
        )
        .map_err(RpcError::message)?;
        Ok(())
    }

    fn new_session(&mut self) -> Result<String, RpcError> {
        let cwd = env::current_dir().map_err(|error| {
            RpcError::Process(format!("Gemini 작업 폴더를 읽을 수 없습니다: {error}"))
        })?;
        let (result, _) = self.request(
            "session/new",
            json!({"cwd": cwd, "mcpServers": []}),
            REQUEST_TIMEOUT,
        )?;
        result["sessionId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| RpcError::Process("Gemini 세션 ID가 반환되지 않았습니다.".to_string()))
    }

    fn prompt(&mut self, prompt: Vec<Value>) -> Result<String, String> {
        let session_id = match self.first_session.take() {
            Some(session_id) => session_id,
            None => self.new_session().map_err(RpcError::message)?,
        };
        let (result, text) = self
            .request(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": prompt
                }),
                PROMPT_TIMEOUT,
            )
            .map_err(RpcError::message)?;
        if result["stopReason"] != "end_turn" || text.trim().is_empty() {
            return Err(format!(
                "Gemini 응답이 끝까지 생성되지 않았습니다 ({})",
                result["stopReason"].as_str().unwrap_or("응답 없음")
            ));
        }
        Ok(text.trim().to_string())
    }

    fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<(Value, String), RpcError> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        let is_prompt = method == "session/prompt";
        let mut deadline = Instant::now() + timeout;
        // Allow another timeout window for a streaming prompt, with a fixed upper bound.
        let hard_deadline = if is_prompt { deadline + timeout } else { deadline };
        let mut received_progress = false;
        let mut text = String::new();
        loop {
            let wait = deadline.saturating_duration_since(Instant::now());
            let response = if wait.is_zero() {
                Err(mpsc::RecvTimeoutError::Timeout)
            } else {
                self.output.recv_timeout(wait)
            };
            let message = response.map_err(|error| {
                RpcError::Process(match error {
                    mpsc::RecvTimeoutError::Timeout => {
                        let detail = if !is_prompt {
                            ""
                        } else if deadline == hard_deadline {
                            " The request reached its maximum duration."
                        } else if received_progress {
                            " Gemini stopped sending updates before completing the response."
                        } else {
                            " Gemini sent no text updates for this request."
                        };
                        format!("Gemini 응답 시간이 초과됐습니다 ({method}).{detail} 다시 시도하세요.")
                    }
                    mpsc::RecvTimeoutError::Disconnected => {
                        "Gemini 연결이 종료됐습니다. 다시 시도하세요.".to_string()
                    }
                })
            })?;
            if let Some(server_method) = message["method"].as_str() {
                if let Some(server_id) = message.get("id") {
                    let reply = if server_method == "session/request_permission" {
                        json!({"jsonrpc": "2.0", "id": server_id, "result": {"outcome": {"outcome": "cancelled"}}})
                    } else {
                        json!({"jsonrpc": "2.0", "id": server_id, "error": {"code": -32601, "message": "Method not supported"}})
                    };
                    self.send(&reply)?;
                } else if is_prompt
                    && server_method == "session/update"
                    && message["params"]["sessionId"] == params["sessionId"]
                {
                    let update = &message["params"]["update"];
                    if update["content"]["type"] == "text" {
                        let kind = update["sessionUpdate"].as_str();
                        let chunk = update["content"]["text"].as_str().unwrap_or_default();
                        if kind == Some("agent_message_chunk") {
                            text.push_str(chunk);
                        }
                        if matches!(kind, Some("agent_message_chunk" | "agent_thought_chunk"))
                            && !chunk.trim().is_empty()
                        {
                            received_progress = true;
                            deadline = (Instant::now() + timeout).min(hard_deadline);
                        }
                    }
                }
            } else if message["id"].as_u64() == Some(id) {
                return match message.get("error") {
                    Some(error) => Err(RpcError::Remote(error.clone())),
                    None => Ok((message["result"].clone(), text)),
                };
            }
        }
    }

    fn send(&mut self, message: &Value) -> Result<(), RpcError> {
        writeln!(self.input, "{message}")
            .map_err(|error| RpcError::Process(format!("Gemini 요청 전달 실패: {error}")))
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
