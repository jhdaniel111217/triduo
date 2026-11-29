use base64::{engine::general_purpose, Engine as _};
use serde::Serialize;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl};

#[derive(Serialize, Clone)]
pub struct AgentOutputPayload {
    pub agent: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct DeployResult {
    pub success: bool,
    pub message: String,
    pub failed_agent: Option<String>,
    pub error_log: Option<String>,
}

fn get_isolated_profile_dir(agent_label: &str) -> PathBuf {
    let base = env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| env::temp_dir());
    let dir = base.join("Triduo").join("isolated_sessions").join(agent_label);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn find_blender_executable() -> Option<PathBuf> {
    let base_dir = PathBuf::from("C:/Program Files/Blender Foundation");
    if let Ok(entries) = fs::read_dir(base_dir) {
        let mut versions: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path().join("blender.exe"))
            .filter(|path| path.exists())
            .collect();

        versions.sort();
        if let Some(latest) = versions.pop() {
            return Some(latest);
        }
    }

    let steam_path = PathBuf::from("C:/Program Files (x86)/Steam/steamapps/common/Blender/blender.exe");
    if steam_path.exists() {
        return Some(steam_path);
    }

    None
}

#[tauri::command]
fn launch_local_tool(tool: String) -> Result<String, String> {
    let mut cmd = match tool.as_str() {
        "vscode" => {
            let mut c = Command::new("cmd");
            c.args(["/C", "code"]);
            c
        }
        "blender" => {
            if let Some(detected) = find_blender_executable() {
                Command::new(detected)
            } else {
                return Err("Blender 실행 파일을 찾지 못했습니다.".to_string());
            }
        }
        _ => return Err(format!("지원하지 않는 툴: {}", tool)),
    };

    cmd.spawn()
        .map(|_| format!("{} 실행 완료", tool))
        .map_err(|e| format!("{} 실행 실패: {}", tool, e))
}

#[tauri::command]
async fn clear_agent_sessions(app: tauri::AppHandle) -> Result<String, String> {
    let targets = [
        ("webview-claude", "https://claude.ai"),
        ("webview-gemini", "https://gemini.google.com"),
        ("webview-chatgpt", "https://chatgpt.com"),
    ];

    for (label, url) in targets {
        if let Some(wv) = app.get_webview(label) {
            let _ = wv.clear_all_browsing_data();
            let _ = wv.eval("localStorage.clear(); sessionStorage.clear();");
            if let Ok(parsed_url) = url.parse() {
                let _ = wv.navigate(parsed_url);
            }
        }
    }
    Ok("모든 AI 세션 쿠키 및 로컬 캐시가 파기되고 초기화되었습니다.".to_string())
}

#[tauri::command]
async fn check_auth_status(app: tauri::AppHandle) -> Result<String, String> {
    for agent in ["gemini", "chatgpt", "claude"] {
        let label = format!("webview-{}", agent);
        if let Some(wv) = app.get_webview(&label) {
            let script = format!(
                r#"
                (function() {{
                    const hasEditor = !!document.querySelector('div[contenteditable="true"], textarea#prompt-textarea, rich-textarea');
                    const isLoginPage = location.pathname.includes('/login') || location.pathname.includes('/auth') || !!document.querySelector('input[type="password"]');
                    const status = (hasEditor && !isLoginPage) ? "1" : "0";
                    document.title = "__JAUTH__:{agent}:" + status;
                }})();
                "#
            );
            let _ = wv.eval(&script);
        }
    }
    Ok("ok".to_string())
}

#[tauri::command]
fn window_control(window: tauri::Window, action: String) {
    match action.as_str() {
        "minimize" => {
            let _ = window.minimize();
        }
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
        }
        "close" => {
            let _ = window.close();
        }
        _ => {}
    }
}

fn verify_non_blender_file(file_path: &Path, ext: &str) -> Option<String> {
    match ext {
        "json" => {
            if let Ok(content) = fs::read_to_string(file_path) {
                if let Err(e) = serde_json::from_str::<serde_json::Value>(&content) {
                    return Some(format!("JSON 문법 오류 ({}): {}", file_path.display(), e));
                }
            }
            None
        }
        "py" => {
            if let Ok(output) = Command::new("python")
                .args(["-m", "py_compile"])
                .arg(file_path)
                .output()
            {
                if !output.status.success() {
                    let err = String::from_utf8_lossy(&output.stderr).to_string();
                    return Some(format!("Python 문법 오류:\n{}", err));
                }
            }
            None
        }
        "js" | "mjs" | "cjs" => {
            if let Ok(output) = Command::new("node")
                .arg("--check")
                .arg(file_path)
                .output()
            {
                if !output.status.success() {
                    let err = String::from_utf8_lossy(&output.stderr).to_string();
                    return Some(format!("JavaScript 문법 오류:\n{}", err));
                }
            }
            None
        }
        _ => None,
    }
}

#[tauri::command]
fn auto_deploy_outputs(mission: String, outputs: Vec<(String, String)>) -> Result<DeployResult, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let safe_name: String = mission
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-' || ('가'..='힣').contains(c))
        .take(20)
        .collect();
    let folder_name = if safe_name.is_empty() {
        format!("triduo_{}", ts)
    } else {
        format!("{}_{}", safe_name, ts)
    };

    let base_dir = env::var("USERPROFILE")
        .map(|p| PathBuf::from(p).join("Documents").join("Triduo_Projects").join(&folder_name))
        .unwrap_or_else(|_| env::temp_dir().join("Triduo_Projects").join(&folder_name));

    fs::create_dir_all(&base_dir).map_err(|e| format!("작업 폴더 생성 실패: {}", e))?;

    let mut code_files_count = 0;
    let mut blender_script_info: Option<(String, String)> = None;
    let mut generated_files: Vec<(String, PathBuf, String)> = Vec::new();

    for (agent_name, raw_text) in &outputs {
        let mut rest = raw_text.as_str();
        let mut block_idx = 0;

        while let Some(start_idx) = rest.find("```") {
            let before_block = &rest[..start_idx];
            let after_ticks = &rest[start_idx + 3..];
            let first_line_lang = after_ticks.lines().next().unwrap_or("").trim().to_lowercase();
            let code_start = after_ticks.find('\n').map(|i| i + 1).unwrap_or(0);
            let body = &after_ticks[code_start..];

            if let Some(end_idx) = body.find("```") {
                let mut extracted = body[..end_idx].trim().to_string();
                let lines: Vec<&str> = extracted.lines().collect();
                let clean_start = lines
                    .iter()
                    .position(|l| {
                        let t = l.trim();
                        !["python", "py", "lua", "luau", "ts", "tsx", "js", "rust", "json"].contains(&t)
                            && !t.is_empty()
                    })
                    .unwrap_or(0);
                extracted = lines[clean_start..].join("\n");

                if !extracted.trim().is_empty() {
                    block_idx += 1;

                    let is_blender = extracted.contains("import bpy") || extracted.contains("bpy.ops.");
                    if is_blender {
                        blender_script_info = Some((agent_name.clone(), extracted.clone()));
                    }

                    let custom_rel_path = extract_file_path_hint(before_block, &extracted);
                    let target_file = if let Some(rel) = custom_rel_path {
                        base_dir.join(rel)
                    } else {
                        let ext = detect_extension(&first_line_lang, raw_text, &extracted);
                        base_dir.join(format!("{}_{}.{}", agent_name.to_lowercase(), block_idx, ext))
                    };

                    if let Some(parent) = target_file.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    fs::write(&target_file, &extracted).map_err(|e| format!("파일 저장 실패: {}", e))?;
                    code_files_count += 1;

                    if !is_blender {
                        let ext = target_file
                            .extension()
                            .and_then(|e| e.to_str())
                            .unwrap_or("txt")
                            .to_lowercase();
                        generated_files.push((agent_name.clone(), target_file, ext));
                    }
                }

                rest = &body[end_idx + 3..];
            } else {
                break;
            }
        }
    }

    for (owner_agent, file_path, ext) in &generated_files {
        if let Some(err_msg) = verify_non_blender_file(file_path, ext) {
            return Ok(DeployResult {
                success: false,
                message: format!(
                    "코드 문법 오류 감지 ({} · {}) -> 자동 복구 시작",
                    owner_agent.to_uppercase(),
                    file_path.file_name().unwrap_or_default().to_string_lossy()
                ),
                failed_agent: Some(owner_agent.clone()),
                error_log: Some(err_msg),
            });
        }
    }

    let mut actions_done: Vec<String> = Vec::new();

    if let Some((bpy_agent, mut bpy_code)) = blender_script_info {
        bpy_code = bpy_code.replace("bpy.ops.wm.read_factory_settings", "# disabled: read_factory_settings");
        let script_path = base_dir.join("auto_scene.py");

        let verify_script = format!(
            r#"import bpy, sys, traceback
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)

try:
    user_code = {raw_py_str}
    exec(user_code, {{"__name__": "__main__", "bpy": bpy}})
except Exception:
    traceback.print_exc()
    sys.exit(1)
"#,
            raw_py_str = serde_json::to_string(&bpy_code).unwrap_or_else(|_| "\"\"".to_string())
        );

        let wrapped_script = format!(
            r#"import bpy
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)

user_code = {raw_py_str}
exec(user_code, {{"__name__": "__main__", "bpy": bpy}})

bpy.ops.object.select_all(action='DESELECT')
for obj in bpy.data.objects:
    if obj.type == 'MESH':
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj

if bpy.context.screen:
    for area in bpy.context.screen.areas:
        if area.type == 'VIEW_3D':
            for region in area.regions:
                if region.type == 'WINDOW':
                    with bpy.context.temp_override(area=area, region=region):
                        bpy.ops.view3d.view_selected(use_all_regions=False)
"#,
            raw_py_str = serde_json::to_string(&bpy_code).unwrap_or_else(|_| "\"\"".to_string())
        );

        if let Some(blender_exe) = find_blender_executable() {
            let verify_path = base_dir.join("_verify_scene.py");
            let _ = fs::write(&verify_path, &verify_script);

            if let Ok(output) = Command::new(&blender_exe)
                .args(["--background", "--python"])
                .arg(&verify_path)
                .output()
            {
                let _ = fs::remove_file(&verify_path);
                let stderr_str = String::from_utf8_lossy(&output.stderr).to_string();
                let stdout_str = String::from_utf8_lossy(&output.stdout).to_string();
                let combined_log = format!("{}\n{}", stdout_str, stderr_str);

                if !output.status.success() || combined_log.contains("Traceback (most recent call last)") {
                    let err_snippet = combined_log
                        .find("Traceback (most recent call last)")
                        .map(|idx| combined_log[idx..].chars().take(1200).collect::<String>())
                        .unwrap_or_else(|| {
                            combined_log
                                .chars()
                                .rev()
                                .take(800)
                                .collect::<String>()
                                .chars()
                                .rev()
                                .collect()
                        });

                    return Ok(DeployResult {
                        success: false,
                        message: format!("Blender 스크립트 오류 감지 ({}) -> 자동 복구 시작", bpy_agent.to_uppercase()),
                        failed_agent: Some(bpy_agent),
                        error_log: Some(err_snippet),
                    });
                }
            }

            let _ = fs::write(&script_path, &wrapped_script);
            let _ = Command::new(blender_exe).arg("--python").arg(&script_path).spawn();
            actions_done.push("Blender 3D 검증 및 자동 렌더링 시작".to_string());
        }
    }

    if code_files_count > 0 {
        let mut c = Command::new("cmd");
        c.args(["/C", "code"]);
        c.arg(&base_dir);
        let _ = c.spawn();
        actions_done.push(format!("VS Code 프로젝트({}개 파일) 무결성 검증 및 오픈", code_files_count));
    }

    let msg = if actions_done.is_empty() {
        "응답 텍스트 수집 완료".to_string()
    } else {
        format!("올 오토 실행 완료: {}", actions_done.join(" + "))
    };

    Ok(DeployResult {
        success: true,
        message: msg,
        failed_agent: None,
        error_log: None,
    })
}

fn extract_file_path_hint(before_text: &str, code: &str) -> Option<String> {
    if let Some(first_line) = code.lines().next() {
        let trimmed = first_line.trim();
        for prefix in ["// file:", "-- file:", "# file:", "// filepath:", "-- filepath:", "# filepath:"] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let clean = rest.trim().trim_matches('`').trim_matches('"');
                if !clean.is_empty() && !clean.contains("..") {
                    return Some(clean.to_string());
                }
            }
        }
    }

    if let Some(last_line) = before_text.lines().rev().find(|l| !l.trim().is_empty()) {
        let cleaned = last_line
            .trim()
            .trim_start_matches('#')
            .trim()
            .trim_matches('*')
            .trim_matches('`')
            .trim();
        if cleaned.contains('.') && !cleaned.contains(' ') && cleaned.len() < 80 && !cleaned.contains("..") {
            return Some(cleaned.to_string());
        }
    }

    None
}

fn detect_extension(fence_lang: &str, raw_response: &str, code: &str) -> &'static str {
    match fence_lang {
        "lua" | "luau" => "lua",
        "python" | "py" => "py",
        "rust" | "rs" => "rs",
        "tsx" => "tsx",
        "ts" | "typescript" => "ts",
        "js" | "javascript" => "js",
        "json" => "json",
        _ => {
            if raw_response.contains("```lua") || code.contains("game:GetService") || code.contains("local function") {
                "lua"
            } else if raw_response.contains("```python") || code.contains("import bpy") || code.contains("def ") {
                "py"
            } else if raw_response.contains("```rust") || code.contains("fn main()") {
                "rs"
            } else if raw_response.contains("```tsx") {
                "tsx"
            } else {
                "ts"
            }
        }
    }
}

#[tauri::command]
async fn focus_single_agent_webview(
    app: tauri::AppHandle,
    target_agent: Option<String>,
    width: f64,
    height: f64,
) -> Result<String, String> {
    let window = app
        .windows()
        .values()
        .next()
        .cloned()
        .ok_or("활성화된 앱 창이 없습니다.")?;

    let w = if width > 400.0 { width } else { 1200.0 };
    let h = if height > 400.0 { height } else { 800.0 };

    let modal_w = (w * 0.46).clamp(460.0, 580.0);
    let header_h = 44.0;
    let total_modal_h = (h - 120.0).clamp(500.0, 720.0);
    let webview_h = total_modal_h - header_h;

    let modal_x = (w - modal_w) / 2.0;
    let modal_y = ((h - total_modal_h) / 2.0).max(60.0) + header_h;

    let targets = [
        ("claude", "webview-claude", "https://claude.ai"),
        ("gemini", "webview-gemini", "https://gemini.google.com"),
        ("chatgpt", "webview-chatgpt", "https://chatgpt.com"),
    ];

    for (key, label, url) in targets {
        let is_selected = target_agent.as_deref() == Some(key);

        let target_pos = if is_selected {
            LogicalPosition::new(modal_x, modal_y)
        } else {
            LogicalPosition::new(-3500.0, 80.0)
        };
        let target_size = if is_selected {
            LogicalSize::new(modal_w, webview_h)
        } else {
            LogicalSize::new(960.0, 720.0)
        };

        if let Some(existing) = app.get_webview(label) {
            let _ = existing.set_position(target_pos);
            let _ = existing.set_size(target_size);
        } else {
            let app_clone = app.clone();
            let app_esc_clone = app.clone();
            let app_auth_clone = app.clone();
            let agent_key = key.to_string();
            let chunk_buffer: Arc<Mutex<HashMap<usize, String>>> = Arc::new(Mutex::new(HashMap::new()));
            let isolated_dir = get_isolated_profile_dir(&agent_key);

            let builder = WebviewBuilder::new(label, WebviewUrl::External(url.parse().unwrap()))
                .data_directory(isolated_dir)
                .initialization_script(
                    r#"
                    window.addEventListener('keydown', function(e) {
                        if (e.key === 'Escape') {
                            document.title = '__JCLOSE_MODAL__:' + Date.now();
                        }
                    }, true);
                    "#,
                )
                .on_document_title_changed(move |_wv, title| {
                    if title.starts_with("__JCLOSE_MODAL__:") {
                        let _ = app_esc_clone.emit("close-auth-modal", ());
                        return;
                    }

                    if let Some(rest) = title.strip_prefix("__JAUTH__:") {
                        let _ = app_auth_clone.emit("agent-auth-status", rest.to_string());
                        return;
                    }

                    if let Some(rest) = title.strip_prefix("__JCHUNK__:") {
                        let parts: Vec<&str> = rest.splitn(3, ':').collect();
                        if parts.len() == 3 {
                            if let (Ok(idx), Ok(total)) = (parts[0].parse::<usize>(), parts[1].parse::<usize>()) {
                                let mut map = chunk_buffer.lock().unwrap();
                                if idx == 0 {
                                    map.clear();
                                }
                                map.insert(idx, parts[2].to_string());

                                if map.len() == total {
                                    let mut full_b64 = String::new();
                                    for i in 0..total {
                                        if let Some(part) = map.get(&i) {
                                            full_b64.push_str(part);
                                        }
                                    }
                                    map.clear();

                                    if let Ok(bytes) = general_purpose::STANDARD.decode(&full_b64) {
                                        if let Ok(decoded) = String::from_utf8(bytes) {
                                            let _ = app_clone.emit(
                                                "agent-output-updated",
                                                AgentOutputPayload {
                                                    agent: agent_key.clone(),
                                                    content: decoded,
                                                },
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                });

            window
                .add_child(builder, target_pos, target_size)
                .map_err(|e| format!("{} 초기화 실패: {}", label, e))?;
        }
    }

    Ok(match target_agent {
        Some(ag) => format!("{} 보안 세션 인증 중 · ESC 또는 닫기 버튼으로 복귀", ag.to_uppercase()),
        None => "시스템 준비 완료 · 자율 지휘 대기 중".to_string(),
    })
}

#[tauri::command]
async fn execute_custom_step(
    app: tauri::AppHandle,
    agent: String,
    role_instruction: String,
    mission: String,
    previous_output: Option<String>,
) -> Result<String, String> {
    let label = format!("webview-{}", agent);

    let full_prompt = match previous_output {
        Some(prev) if !prev.trim().is_empty() => format!(
            "[지시 역할]\n{}\n\n[전체 프로젝트 목표]\n{}\n\n[이전 단계 AI의 산출물]\n{}",
            role_instruction, mission, prev
        ),
        _ => format!(
            "[지시 역할]\n{}\n\n[전체 프로젝트 목표]\n{}",
            role_instruction, mission
        ),
    };

    let escaped = serde_json::to_string(&full_prompt).unwrap_or_else(|_| "\"\"".to_string());
    let script = format!(
        r#"
        (function() {{
            const text = {escaped};
            const el = document.querySelector('div[contenteditable="true"], textarea');
            if (!el) return;
            el.focus();
            if (el.tagName === 'TEXTAREA') {{
                el.value = text;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
            }} else {{
                document.execCommand('insertText', false, text);
            }}
            setTimeout(() => {{
                const btn = document.querySelector('button[aria-label*="Send"], button[data-testid="send-button"], button[aria-label*="보내기"]');
                if (btn && !btn.disabled) {{
                    btn.click();
                }} else {{
                    el.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }}));
                }}
            }}, 200);
        }})();
        "#
    );

    if let Some(wv) = app.get_webview(&label) {
        let _ = wv.eval(&script);
        Ok(format!("{} 에이전트에게 작업 전송 완료", agent.to_uppercase()))
    } else {
        Err(format!("{} 웹뷰를 찾을 수 없습니다.", agent))
    }
}

#[tauri::command]
async fn sync_ai_outputs(app: tauri::AppHandle, target_agent: Option<String>) -> Result<String, String> {
    let labels: Vec<String> = match target_agent {
        Some(agent) => vec![format!("webview-{}", agent)],
        None => vec![
            "webview-gemini".to_string(),
            "webview-chatgpt".to_string(),
            "webview-claude".to_string(),
        ],
    };

    for label in labels {
        if let Some(wv) = app.get_webview(&label) {
            let script = r#"
                (function() {
                    const candidates = document.querySelectorAll('model-response, [data-message-author-role="assistant"], .font-claude-message, .markdown, main article');
                    if (candidates.length === 0) return;

                    const origTitle = document.title;
                    const lastNode = candidates[candidates.length - 1].cloneNode(true);
                    lastNode.querySelectorAll('pre').forEach(pre => {
                        const codeEl = pre.querySelector('code');
                        const langClass = codeEl ? (codeEl.className.match(/language-(\w+)/)?.[1] || "") : "";
                        const rawCode = codeEl ? codeEl.textContent : pre.textContent;
                        pre.textContent = "\n```" + langClass + "\n" + rawCode.trim() + "\n```\n";
                    });

                    const extracted = (lastNode.textContent || "").trim();
                    if (!extracted) return;

                    const utf8Bytes = new TextEncoder().encode(extracted);
                    let binStr = "";
                    for (let i = 0; i < utf8Bytes.length; i++) {
                        binStr += String.fromCharCode(utf8Bytes[i]);
                    }
                    const fullB64 = btoa(binStr);

                    const chunkSize = 1500;
                    const total = Math.ceil(fullB64.length / chunkSize);
                    for (let i = 0; i < total; i++) {
                        const slice = fullB64.slice(i * chunkSize, (i + 1) * chunkSize);
                        setTimeout(() => {
                            document.title = `__JCHUNK__:${i}:${total}:${slice}`;
                            if (i === total - 1) {
                                setTimeout(() => { document.title = origTitle; }, 60);
                            }
                        }, i * 80);
                    }
                })();
            "#;
            let _ = wv.eval(script);
        }
    }

    Ok("응답 수거 완료".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            launch_local_tool,
            auto_deploy_outputs,
            focus_single_agent_webview,
            execute_custom_step,
            sync_ai_outputs,
            clear_agent_sessions,
            check_auth_status,
            window_control
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}