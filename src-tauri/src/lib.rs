use base64::{engine::general_purpose, Engine as _};
use serde::Serialize;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl};

#[derive(Serialize, Clone)]
pub struct AgentOutputPayload {
    pub agent: String,
    pub content: String,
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

// 올 오토 배포 엔진: 산출물 분석 -> Blender 자동 렌더링 + VS Code 프로젝트 폴더 자동 생성 및 오픈
#[tauri::command]
fn auto_deploy_outputs(mission: String, outputs: Vec<(String, String)>) -> Result<String, String> {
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
        .unwrap_or_else(|_| env::temp_dir().join("Jarvis_Projects").join(&folder_name));

    fs::create_dir_all(&base_dir).map_err(|e| format!("작업 폴더 생성 실패: {}", e))?;

    let mut code_files_count = 0;
    let mut blender_script_to_run: Option<String> = None;

    for (agent_name, raw_text) in &outputs {
        let mut rest = raw_text.as_str();
        let mut block_idx = 0;

        while let Some(start_idx) = rest.find("```") {
            let before_block = &rest[..start_idx];
            let after_ticks = &rest[start_idx + 3..];
            let code_start = after_ticks.find('\n').map(|i| i + 1).unwrap_or(0);
            let body = &after_ticks[code_start..];

            if let Some(end_idx) = body.find("```") {
                let mut extracted = body[..end_idx].trim().to_string();
                let lines: Vec<&str> = extracted.lines().collect();
                let clean_start = lines
                    .iter()
                    .position(|l| {
                        let t = l.trim();
                        !["python", "py", "lua", "ts", "tsx", "js", "rust", "json"].contains(&t) && !t.is_empty()
                    })
                    .unwrap_or(0);
                extracted = lines[clean_start..].join("\n");

                if !extracted.trim().is_empty() {
                    block_idx += 1;

                    // Blender 3D 스크립트 감지
                    if extracted.contains("import bpy") || extracted.contains("bpy.ops.") {
                        blender_script_to_run = Some(extracted.clone());
                    }

                    let custom_rel_path = extract_file_path_hint(before_block, &extracted);
                    let target_file = if let Some(rel) = custom_rel_path {
                        base_dir.join(rel)
                    } else {
                        let ext = detect_extension(raw_text, &extracted);
                        base_dir.join(format!("{}_{}.{}", agent_name.to_lowercase(), block_idx, ext))
                    };

                    if let Some(parent) = target_file.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    fs::write(&target_file, &extracted).map_err(|e| format!("파일 저장 실패: {}", e))?;
                    code_files_count += 1;
                }

                rest = &body[end_idx + 3..];
            } else {
                break;
            }
        }
    }

    let mut actions_done: Vec<String> = Vec::new();

    // 1) Blender 3D 코드가 있으면 즉시 Blender 실행
    if let Some(mut bpy_code) = blender_script_to_run {
        bpy_code = bpy_code.replace("use_empty=True", "use_empty=False");
        let script_path = base_dir.join("auto_scene.py");
        let wrapped_script = format!(
            r#"import bpy
for obj in list(bpy.data.objects):
    if obj.type == 'MESH':
        bpy.data.objects.remove(obj, do_unlink=True)

user_code = {raw_py_str}
exec(user_code, {{"__name__": "__main__", "bpy": bpy}})

bpy.ops.object.select_all(action='DESELECT')
for obj in bpy.data.objects:
    if obj.type == 'MESH':
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj

for area in bpy.context.screen.areas:
    if area.type == 'VIEW_3D':
        for region in area.regions:
            if region.type == 'WINDOW':
                with bpy.context.temp_override(area=area, region=region):
                    bpy.ops.view3d.view_selected(use_all_regions=False)
"#,
            raw_py_str = serde_json::to_string(&bpy_code).unwrap_or_else(|_| "\"\"".to_string())
        );

        let _ = fs::write(&script_path, &wrapped_script);
        if let Some(blender_exe) = find_blender_executable() {
            let _ = Command::new(blender_exe).arg("--python").arg(&script_path).spawn();
            actions_done.push("Blender 3D 자동 렌더링 시작".to_string());
        }
    }

    // 2) 일반 코드 파일이 1개 이상 있으면 VS Code 프로젝트 자동 오픈
    if code_files_count > 0 {
        let mut c = Command::new("cmd");
        c.args(["/C", "code"]);
        c.arg(&base_dir);
        let _ = c.spawn();
        actions_done.push(format!("VS Code 프로젝트({}개 파일) 자동 오픈", code_files_count));
    }

    if actions_done.is_empty() {
        Ok("응답 텍스트 수집 완료".to_string())
    } else {
        Ok(format!("올 오토 실행 완료: {}", actions_done.join(" + ")))
    }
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

fn detect_extension(raw_response: &str, code: &str) -> &'static str {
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

#[tauri::command]
async fn set_ai_webviews_visibility(app: tauri::AppHandle, visible: bool, width: f64, height: f64) -> Result<String, String> {
    let window = app
        .windows()
        .values()
        .next()
        .cloned()
        .ok_or("활성화된 앱 창이 없습니다.")?;

    let top_offset = 65.0;
    let w = if width > 300.0 { width } else { 1200.0 };
    let h = if height > 300.0 { height } else { 800.0 };
    let panel_width = w / 3.0;
    let panel_height = h - top_offset;

    let targets = [
        ("webview-claude", "https://claude.ai", 0.0),
        ("webview-gemini", "https://gemini.google.com", panel_width),
        ("webview-chatgpt", "https://chatgpt.com", panel_width * 2.0),
    ];

    for (label, url, x_pos) in targets {
        let target_pos = if visible {
            LogicalPosition::new(x_pos, top_offset)
        } else {
            LogicalPosition::new(-3000.0, top_offset)
        };
        let target_size = if visible {
            LogicalSize::new(panel_width, panel_height)
        } else {
            LogicalSize::new(900.0, 700.0)
        };

        if let Some(existing) = app.get_webview(label) {
            let _ = existing.set_position(target_pos);
            let _ = existing.set_size(target_size);
        } else {
            let app_clone = app.clone();
            let agent_key = label.replace("webview-", "");
            let chunk_buffer: Arc<Mutex<HashMap<usize, String>>> = Arc::new(Mutex::new(HashMap::new()));

            let builder = WebviewBuilder::new(label, WebviewUrl::External(url.parse().unwrap()))
                .on_document_title_changed(move |_wv, title| {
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

    Ok(if visible {
        "로그인 창 표시됨".to_string()
    } else {
        "올 오토 자율 지휘 대기 중".to_string()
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

                    const lastNode = candidates[candidates.length - 1].cloneNode(true);
                    lastNode.querySelectorAll('pre').forEach(pre => {
                        const codeEl = pre.querySelector('code');
                        const rawCode = codeEl ? codeEl.textContent : pre.textContent;
                        pre.textContent = "\n```python\n" + rawCode.trim() + "\n```\n";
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
            set_ai_webviews_visibility,
            execute_custom_step,
            sync_ai_outputs
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}