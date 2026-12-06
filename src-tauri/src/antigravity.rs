use super::model_settings::{supported_effort, ModelCatalog, ModelChoice, ModelSettings};
use super::{RunCancellation, CANCEL_POLL_INTERVAL, RUN_STOPPED};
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
#[cfg(windows)]
const SERVER_EXE: &str = "agy_acp_server.exe";
#[cfg(not(windows))]
const SERVER_EXE: &str = "agy_acp_server.par";
const SESSION_MARKER: &str = "gemini-session-confirmed";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(600);
const CONNECTION_REQUIRED: &str = "상단 GEMINI 버튼을 눌러 Google 계정을 연결하세요.";
const SIGN_IN_REQUIRED: &str = "상단 GEMINI 버튼을 눌러 Google 계정으로 로그인하세요.";

#[derive(Default)]
pub struct GoogleConnection(Mutex<Option<Connection>>);

impl GoogleConnection {
    pub fn was_connected(data_dir: &Path) -> bool {
        data_dir.join(SESSION_MARKER).is_file()
            && data_dir.join("antigravity").join(SERVER_VERSION).join(SERVER_EXE).is_file()
    }

    fn record_session_status<T>(data_dir: &Path, result: &Result<T, String>) {
        let marker = data_dir.join(SESSION_MARKER);
        match result {
            Ok(_) => {
                let _ = fs::write(marker, b"confirmed\n");
            }
            Err(error) if Self::requires_sign_in(error) => {
                let _ = fs::remove_file(marker);
            }
            Err(_) => {}
        }
    }

    pub fn check_saved_session(&self, data_dir: &Path) -> Result<(), String> {
        let check = || self.with_connection(data_dir, false, None, |connection| {
            if connection.first_session.is_none() {
                connection.first_session = Some(connection.new_session(None).map_err(RpcError::message)?);
            }
            Ok(())
        });
        let result = match check() {
            Err(error) if !Self::requires_sign_in(&error) => check(),
            result => result,
        };
        Self::record_session_status(data_dir, &result);
        result
    }

    pub fn requires_sign_in(error: &str) -> bool {
        matches!(error, CONNECTION_REQUIRED | SIGN_IN_REQUIRED)
    }

    pub fn connect(&self, data_dir: &Path, on_login: impl FnOnce()) -> Result<(), String> {
        let result = self.with_connection(data_dir, true, None, |connection| {
            match connection.new_session(None) {
                Ok(session) => connection.first_session = Some(session),
                Err(error) if error.is_auth_required() => {
                    on_login();
                    connection.sign_in()?;
                    connection.first_session =
                        Some(connection.new_session(None).map_err(RpcError::message)?);
                }
                Err(error) => return Err(error.message()),
            }
            Ok(())
        });
        Self::record_session_status(data_dir, &result);
        result
    }

    pub fn models(&self, data_dir: &Path, model: Option<&str>) -> Result<ModelCatalog, String> {
        self.with_connection(data_dir, false, None, |connection| {
            let session = connection.prepare_session(model, None)?;
            let catalog = ModelCatalog {
                models: session.model_choices(),
                fast_available: session.fast_choice().is_some(),
            };
            connection.first_session = Some(session);
            Ok(catalog)
        })
    }

    pub fn prompt(
        &self, data_dir: &Path, text: &str, settings: &ModelSettings, cancellation: &RunCancellation,
    ) -> Result<String, String> {
        let result = self.with_connection(data_dir, false, Some(cancellation), |connection| {
            connection.prompt(vec![json!({"type": "text", "text": text})], settings, cancellation)
        });
        Self::record_session_status(data_dir, &result);
        result
    }

    pub fn prompt_with_image(
        &self,
        data_dir: &Path,
        text: &str,
        image_base64: &str,
        settings: &ModelSettings,
        cancellation: &RunCancellation,
    ) -> Result<String, String> {
        self.with_connection(data_dir, false, Some(cancellation), |connection| {
            connection.prompt(vec![
                json!({"type": "text", "text": text}),
                json!({"type": "image", "mimeType": "image/png", "data": image_base64}),
            ], settings, cancellation)
        })
    }

    fn with_connection<T>(
        &self,
        data_dir: &Path,
        allow_install: bool,
        cancellation: Option<&RunCancellation>,
        run: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut slot = self
            .0
            .lock()
            .map_err(|_| "Gemini 연결 상태를 읽을 수 없습니다.".to_string())?;
        if let Some(cancellation) = cancellation {
            cancellation.check()?;
        }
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
            *slot = Some(Connection::start(&exe, cancellation)?);
        }
        let result = run(slot.as_mut().expect("connection was initialized"));
        if result.is_err() {
            *slot = None;
        }
        result
    }
}

// Release artifacts and hashes are published by Google in the ACP Registry.
#[cfg(windows)]
fn server_release() -> Result<(String, &'static str), String> {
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
    Ok((
        format!("https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-{SERVER_VERSION}-windows-{arch}.zip"),
        sha256,
    ))
}

#[cfg(target_os = "macos")]
fn server_release() -> Result<(String, &'static str), String> {
    let (arch, sha256) = match env::consts::ARCH {
        "aarch64" => (
            "arm64",
            "123a16d5c40a8ac99e20f01a62b68dd860fd96b1c528dfb8eaa37ca8733d4845",
        ),
        "x86_64" => (
            "x86_64",
            "92addb5580577b5356d35484d72d1a113d9c5312ad766bcb304983aa8e3fbb06",
        ),
        _ => return Err("이 Mac에는 Gemini 연결 구성 요소가 제공되지 않습니다.".to_string()),
    };
    Ok((
        format!("https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-{SERVER_VERSION}-darwin-{arch}.zip"),
        sha256,
    ))
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn server_release() -> Result<(String, &'static str), String> {
    Err("이 운영체제에서는 Gemini 연결이 아직 지원되지 않습니다.".to_string())
}

/// Downloads the release archive into `staging`, checks its hash, and unpacks it into `staging/server`.
#[cfg(windows)]
fn download_command(staging: &Path, url: &str, sha256: &str) -> Command {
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
    cmd.env("TRIDUO_AGY_STAGE", staging)
        .env("TRIDUO_AGY_URL", url)
        .env("TRIDUO_AGY_SHA256", sha256);
    cmd.creation_flags(super::CREATE_NO_WINDOW);
    cmd
}

/// Downloads the release archive into `staging`, checks its hash, and unpacks it into `staging/server`.
#[cfg(not(windows))]
fn download_command(staging: &Path, url: &str, sha256: &str) -> Command {
    let mut cmd = Command::new("/bin/sh");
    cmd.args([
        "-c",
        r#"set -e
archive="$TRIDUO_AGY_STAGE/server.zip"
curl -fsSL --max-time 240 -o "$archive" "$TRIDUO_AGY_URL"
actual=$(shasum -a 256 "$archive" | awk '{print $1}')
if [ "$actual" != "$TRIDUO_AGY_SHA256" ]; then
    echo 'Antigravity archive checksum mismatch' >&2
    exit 1
fi
unzip -q "$archive" -d "$TRIDUO_AGY_STAGE/server"
"#,
    ]);
    cmd.env("TRIDUO_AGY_STAGE", staging)
        .env("TRIDUO_AGY_URL", url)
        .env("TRIDUO_AGY_SHA256", sha256);
    cmd
}

fn install_server(install_dir: &Path) -> Result<(), String> {
    let (url, sha256) = server_release()?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let staging = install_dir.with_extension(format!("installing-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&staging).map_err(|error| format!("Gemini 설치 폴더 생성 실패: {error}"))?;

    let result = (|| {
        let output = download_command(&staging, &url, sha256)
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
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let program = extracted.join(SERVER_EXE);
            fs::set_permissions(&program, fs::Permissions::from_mode(0o755))
                .map_err(|error| format!("Gemini 실행 권한 설정 실패: {error}"))?;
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
    first_session: Option<Session>,
}

struct Session {
    id: String,
    config: Value,
    legacy_models: Value,
    selected_model: Option<String>,
}

impl Session {
    fn model_option(&self) -> Option<&Value> {
        self.option("model").filter(|option| option_values(option).any(|value| value["value"].is_string()))
    }

    fn legacy_model_choices(&self) -> impl Iterator<Item = &Value> {
        self.legacy_models["availableModels"].as_array().into_iter().flatten()
    }

    fn model_choices(&self) -> Vec<ModelChoice> {
        let choices = |value: &Value, key: &str| {
            let id = value[key].as_str()?;
            Some(ModelChoice::new(id, value["name"].as_str().unwrap_or(id)))
        };
        if let Some(option) = self.model_option() {
            option_values(option).filter_map(|value| choices(value, "value")).collect()
        } else {
            self.legacy_model_choices().filter_map(|value| choices(value, "modelId")).collect()
        }
    }

    fn fast_choice(&self) -> Option<(&Value, Value)> {
        for option in self.config.as_array()?.iter().filter(|option| {
            option["category"] == "speed" || option["id"] == "speed" || option["id"] == "fast_mode"
        }) {
            if option["type"] == "boolean" {
                return Some((option, Value::Bool(true)));
            }
            if option["type"] == "select" {
                if let Some(value) = option_values(option).find(|choice| {
                    choice["value"].is_string() && (choice["value"].as_str().is_some_and(|value| value.eq_ignore_ascii_case("fast"))
                        || choice["name"].as_str().is_some_and(|name| name.trim().eq_ignore_ascii_case("fast")))
                }) {
                    return Some((option, value["value"].clone()));
                }
            }
        }
        None
    }

    fn option(&self, category: &str) -> Option<&Value> {
        self.config.as_array()?.iter().find(|option| {
            option["type"] == "select" && (option["category"] == category || option["id"] == category
                || (category == "thought_level" && option["id"] == "thinking_level"))
        })
    }
}

fn option_values(option: &Value) -> impl Iterator<Item = &Value> {
    option["options"].as_array().into_iter().flatten().flat_map(|value| {
        value["options"].as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(value))
    })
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
    fn start(exe: &Path, cancellation: Option<&RunCancellation>) -> Result<Self, String> {
        let mut cmd = Command::new(exe);
        // The macOS server looks for its files next to itself.
        #[cfg(not(windows))]
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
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
            "clientCapabilities": {"session": {"configOptions": {"boolean": {}}}},
            "clientInfo": {"name": "triduo", "title": "Triduo", "version": env!("CARGO_PKG_VERSION")}
        }), REQUEST_TIMEOUT, cancellation).map_err(RpcError::message)?;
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
            None,
        )
        .map_err(RpcError::message)?;
        Ok(())
    }

    fn new_session(&mut self, cancellation: Option<&RunCancellation>) -> Result<Session, RpcError> {
        let cwd = env::current_dir().map_err(|error| {
            RpcError::Process(format!("Gemini 작업 폴더를 읽을 수 없습니다: {error}"))
        })?;
        let (result, _) = self.request(
            "session/new",
            json!({"cwd": cwd, "mcpServers": []}),
            REQUEST_TIMEOUT,
            cancellation,
        )?;
        let id = result["sessionId"].as_str().ok_or_else(|| {
            RpcError::Process("Gemini 세션 ID가 반환되지 않았습니다.".to_string())
        })?;
        Ok(Session {
            id: id.into(),
            config: result["configOptions"].clone(),
            legacy_models: result["models"].clone(),
            selected_model: None,
        })
    }

    fn prepare_session(
        &mut self, model: Option<&str>, cancellation: Option<&RunCancellation>,
    ) -> Result<Session, String> {
        let mut session = match self.first_session.take() {
            Some(session) if model.is_some() || session.selected_model.is_none() => session,
            _ => self.new_session(cancellation).map_err(RpcError::message)?,
        };
        if let Some(model) = model.filter(|model| session.selected_model.as_deref() != Some(*model)) {
            self.set_session_model(&mut session, model, cancellation)?;
            session.selected_model = Some(model.into());
        }
        Ok(session)
    }

    fn set_session_model(
        &mut self, session: &mut Session, model: &str, cancellation: Option<&RunCancellation>,
    ) -> Result<(), String> {
        if session.model_option().is_some() {
            return self.set_session_choice(session, "model", model, cancellation);
        }
        if session.legacy_models["currentModelId"] == model {
            return Ok(());
        }
        if !session.legacy_model_choices().any(|choice| choice["modelId"] == model) {
            return Err(format!("Gemini does not offer the selected model ({model}) on this account."));
        }
        let (result, _) = self.request("session/set_model", json!({
            "sessionId": session.id, "modelId": model
        }), REQUEST_TIMEOUT, cancellation).map_err(RpcError::message)?;
        if result["configOptions"].is_array() {
            session.config = result["configOptions"].clone();
        }
        Ok(())
    }

    fn apply_session_option(
        &mut self, session: &mut Session, option: &Value, value: Value, cancellation: Option<&RunCancellation>,
    ) -> Result<(), String> {
        if option["currentValue"] == value {
            return Ok(());
        }
        let id = option["id"].as_str().ok_or("Gemini returned an invalid configuration option.")?;
        let mut params = json!({"sessionId": session.id, "configId": id, "value": value});
        if value.is_boolean() {
            params["type"] = json!("boolean");
        }
        let (result, _) = self.request("session/set_config_option", params, REQUEST_TIMEOUT, cancellation)
            .map_err(RpcError::message)?;
        session.config = result["configOptions"].clone();
        if session.config.as_array().is_some_and(|options| {
            options.iter().any(|option| option["id"] == id && option["currentValue"] == value)
        }) {
            Ok(())
        } else {
            Err(format!("Gemini did not confirm the selected {id} ({value})."))
        }
    }

    fn set_session_choice(
        &mut self, session: &mut Session, category: &str, value: &str, cancellation: Option<&RunCancellation>,
    ) -> Result<(), String> {
        let option = session.option(category)
            .ok_or_else(|| format!("Gemini does not expose a {category} selector for this session."))?;
        if option["currentValue"] != value && !option_values(option).any(|choice| choice["value"] == value) {
            return Err(format!("Gemini does not offer {value} for {category} on this account."));
        }
        let option = option.clone();
        self.apply_session_option(session, &option, json!(value), cancellation)
    }

    fn prompt(
        &mut self, prompt: Vec<Value>, settings: &ModelSettings, cancellation: &RunCancellation,
    ) -> Result<String, String> {
        let mut session = self.prepare_session(settings.model.as_deref(), Some(cancellation))?;
        let effort = settings.effort.as_deref().and_then(|requested| {
            let options = option_values(session.option("thought_level")?)
                .filter_map(|choice| choice["value"].as_str());
            supported_effort(requested, options).map(str::to_owned)
        });
        if let Some(effort) = effort {
            self.set_session_choice(&mut session, "thought_level", &effort, Some(cancellation))?;
        }
        if settings.fast {
            let (option, value) = session.fast_choice()
                .ok_or("Fast is unavailable for this Gemini model. Choose another model or turn Fast off.")?;
            let option = option.clone();
            self.apply_session_option(&mut session, &option, value, Some(cancellation))?;
        }
        let (result, text) = self
            .request(
                "session/prompt",
                json!({
                    "sessionId": session.id,
                    "prompt": prompt
                }),
                PROMPT_TIMEOUT,
                Some(cancellation),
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
        cancellation: Option<&RunCancellation>,
    ) -> Result<(Value, String), RpcError> {
        let is_canceled = || cancellation.is_some_and(RunCancellation::is_canceled);
        if is_canceled() {
            return Err(RpcError::Process(RUN_STOPPED.into()));
        }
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
            if is_canceled() {
                return Err(RpcError::Process(RUN_STOPPED.into()));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            let wait = if cancellation.is_some() { remaining.min(CANCEL_POLL_INTERVAL) } else { remaining };
            let response = if wait.is_zero() {
                Err(mpsc::RecvTimeoutError::Timeout)
            } else {
                self.output.recv_timeout(wait)
            };
            if matches!(response, Err(mpsc::RecvTimeoutError::Timeout)) && wait < remaining {
                continue;
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_grouped_models_and_antigravity_thinking_options() {
        let session = Session { id: "example".into(), config: json!([
            {"id": "model", "type": "select", "options": [
                {"group": "gemini", "options": [{"value": "neon", "name": "Gemini Neon"}]}
            ]},
            {"id": "thinking_level", "type": "select", "options": [
                {"value": "low", "name": "Low"}, {"value": "extra", "name": "XHigh"}
            ]}
        ]), legacy_models: Value::Null, selected_model: None };
        let models: Vec<_> = option_values(session.option("model").unwrap()).collect();
        assert_eq!(models[0]["value"], "neon");
        let levels = option_values(session.option("thought_level").unwrap())
            .filter_map(|value| value["value"].as_str());
        assert_eq!(supported_effort("xhigh", levels), Some("extra"));
    }

    #[test]
    fn uses_only_explicit_fast_options() {
        let mut session = Session {
            id: "example".into(),
            config: json!([{"id": "accelerate", "category": "speed", "type": "boolean"}]),
            legacy_models: Value::Null,
            selected_model: None,
        };
        assert_eq!(session.fast_choice().unwrap().1, json!(true));
        session.config = json!([{"id": "speed", "type": "select", "options": [
            {"value": "standard", "name": "Standard"}, {"value": "ultrafast", "name": "Ultrafast"}
        ]}]);
        assert!(session.fast_choice().is_none());
        session.config[0]["options"].as_array_mut().unwrap().push(json!({"value": "accelerated", "name": "Fast"}));
        assert_eq!(session.fast_choice().unwrap().1, json!("accelerated"));
    }

    #[test]
    fn lists_legacy_models_when_the_new_selector_is_missing_or_empty() {
        let legacy = json!({
            "currentModelId": "neon",
            "availableModels": [{"modelId": "neon", "name": "Gemini Neon"}]
        });
        for config in [Value::Null, json!([{"id": "model", "type": "select", "options": []}])] {
            let session = Session { id: "example".into(), config, legacy_models: legacy.clone(), selected_model: None };
            let models = session.model_choices();
            assert_eq!(models.len(), 1);
            assert_eq!(models[0].value, "neon");
            assert_eq!(models[0].label, "Gemini Neon");
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
