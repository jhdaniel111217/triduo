//! Opens a generated web page in headless Edge (or Chrome) and captures a
//! screenshot and the browser console, so an agent can review what users see.

use super::{
    check_command_timed, npm_command, run_child_command_timed, safe_join_under_base,
    RunCancellation,
};

/// A file that exists under root, reached without leaving it or following links.
fn existing_file(root: &Path, relative: &str) -> Option<PathBuf> {
    safe_join_under_base(root, relative).filter(|path| path.is_file())
}
use serde_json::Value;
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const VIEWPORT: (u32, u32) = (1280, 800);
const BUILD_TIMEOUT: Duration = Duration::from_secs(600);
const BROWSER_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_SCREENSHOT_SIZE: u64 = 5 * 1024 * 1024;
const MAX_CONSOLE_LINES: usize = 40;
/// Virtual time a saved example gets to type, click, and wait for the page.
const CHECK_TIME_BUDGET_MS: u32 = 20_000;
const CHECK_SCRIPT_PATH: &str = "/__triduo_check.js";
const CHECK_RESULT_MARKER: &str = "id=\"__triduo_check_result\">";
const BUILD_OUTPUT_DIRS: [&str; 3] = ["dist", "build", "out"];
const SKIPPED_DIRS: [&str; 8] = [
    "node_modules", "target", "dist", "build", "out", "__pycache__", "venv", "public",
];

/// A web page in the workspace: either static files served as-is, or an npm
/// project whose build writes an index.html into one of BUILD_OUTPUT_DIRS.
pub struct WebEntry {
    pub dir: PathBuf,
    pub needs_build: bool,
}

pub struct Capture {
    pub screenshot: PathBuf,
    pub image: Vec<u8>,
    pub console: Vec<String>,
    temp: PathBuf,
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.temp);
    }
}

fn manifest(dir: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(dir.join("package.json")).ok()?).ok()
}

fn entry_in(dir: &Path) -> Option<WebEntry> {
    let has = |relative: &str| existing_file(dir, relative).is_some();
    if let Some(manifest) = manifest(dir) {
        if manifest["scripts"]["build"].is_string() && (has("index.html") || has("public/index.html")) {
            return Some(WebEntry { dir: dir.to_path_buf(), needs_build: true });
        }
    }
    has("index.html").then(|| WebEntry { dir: dir.to_path_buf(), needs_build: false })
}

/// Finds the page to preview in the workspace root or one folder below it.
pub fn web_entry(base: &Path) -> Option<WebEntry> {
    if let Some(entry) = entry_in(base) {
        return Some(entry);
    }
    let mut dirs: Vec<_> = fs::read_dir(base)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            !name.starts_with('.') && !SKIPPED_DIRS.contains(&name.as_str())
        })
        .map(|entry| entry.path())
        .collect();
    dirs.sort();
    dirs.iter().find_map(|dir| entry_in(dir))
}

/// The index.html of a page without a build step that loads its JavaScript as ES modules. Browsers
/// block module scripts on file://, so such a page stays blank when the user opens it from disk, even
/// though it works in Triduo's own preview server.
pub fn module_script_page(base: &Path) -> Option<PathBuf> {
    let entry = web_entry(base).filter(|entry| !entry.needs_build)?;
    let page = entry.dir.join("index.html");
    let html = fs::read_to_string(&page).ok()?.to_ascii_lowercase();
    html.split("<script")
        .skip(1)
        .filter_map(|rest| rest.split_once('>').map(|(attributes, _)| attributes))
        .any(|attributes| {
            let compact: String = attributes.chars().filter(|c| !c.is_whitespace()).collect();
            ["type=\"module\"", "type='module'", "type=module"].iter().any(|form| compact.contains(form))
        })
        .then_some(page)
}

fn served_root(entry: &WebEntry, cancellation: &RunCancellation) -> Result<PathBuf, String> {
    if !entry.needs_build {
        return Ok(entry.dir.clone());
    }
    if !entry.dir.join("node_modules").is_dir() {
        check_command_timed(
            &mut npm_command("npm", &["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"]),
            &entry.dir, "npm install", cancellation, Some(BUILD_TIMEOUT),
        )
        .map_err(|failure| format!("Cannot install the web project for preview.\n{}", failure.log))?;
    }
    check_command_timed(
        &mut npm_command("npm", &["run", "build"]),
        &entry.dir, "npm build", cancellation, Some(BUILD_TIMEOUT),
    )
    .map_err(|failure| format!("The web project did not build for preview.\n{}", failure.log))?;
    BUILD_OUTPUT_DIRS
        .iter()
        .map(|name| entry.dir.join(name))
        .find(|dir| existing_file(dir, "index.html").is_some())
        .ok_or_else(|| "The web build did not produce an index.html in dist, build, or out.".into())
}

#[cfg(target_os = "macos")]
pub fn find_browser() -> Option<PathBuf> {
    let roots = [Some(PathBuf::from("/Applications")), super::platform::home_dir().map(|home| home.join("Applications"))];
    [
        "Google Chrome.app/Contents/MacOS/Google Chrome",
        "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    .iter()
    .flat_map(|relative| roots.iter().flatten().map(move |root| root.join(relative)))
    .find(|path| path.is_file())
}

#[cfg(not(target_os = "macos"))]
pub fn find_browser() -> Option<PathBuf> {
    let roots = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .iter()
        .filter_map(|name| env::var_os(name).map(PathBuf::from))
        .collect::<Vec<_>>();
    [r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe"]
        .iter()
        .flat_map(|relative| roots.iter().map(move |root| root.join(relative)))
        .find(|path| path.is_file())
}

/// Builds the page if needed, serves it on 127.0.0.1, and captures it in a headless browser.
pub fn capture(base: &Path, cancellation: &RunCancellation) -> Result<Capture, String> {
    let entry = web_entry(base).ok_or("The workspace has no web page to preview.")?;
    let browser = find_browser().ok_or("Install Microsoft Edge or Google Chrome to preview web pages.")?;
    let root = served_root(&entry, cancellation)?;
    let server = PreviewServer::start(root).map_err(|err| format!("Cannot start the preview server: {err}"))?;

    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temp = env::temp_dir().join(format!("triduo-web-preview-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&temp).map_err(|err| format!("Cannot create a preview folder: {err}"))?;
    let mut capture = Capture {
        screenshot: temp.join("web_preview.png"),
        image: Vec::new(),
        console: Vec::new(),
        temp,
    };

    // A separate profile keeps the capture away from the user's open browser windows.
    let mut cmd = Command::new(browser);
    cmd.args([
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--enable-logging=stderr",
        "--v=0",
        "--virtual-time-budget=5000",
    ])
    .arg(format!("--user-data-dir={}", capture.temp.join("profile").display()))
    .arg(format!("--window-size={},{}", VIEWPORT.0, VIEWPORT.1))
    .arg(format!("--screenshot={}", capture.screenshot.display()))
    .arg(format!("http://127.0.0.1:{}/", server.port));
    let output = run_child_command_timed(&mut cmd, None, cancellation, Some(BROWSER_TIMEOUT))
        .map_err(|err| format!("The browser could not capture the page: {err}"))?;
    drop(server);

    capture.console = String::from_utf8_lossy(&output.stderr)
        .lines()
        .filter_map(|line| line.split_once(":CONSOLE").map(|(_, message)| message.trim().to_string()))
        // Built-in browser extensions log through the same channel; only the page's messages matter.
        .filter(|message| !message.contains("extension://"))
        .take(MAX_CONSOLE_LINES)
        .collect();
    let size = fs::metadata(&capture.screenshot)
        .map_err(|_| "The browser did not write a screenshot.".to_string())?
        .len();
    if size > MAX_SCREENSHOT_SIZE {
        return Err("The page screenshot is larger than 5 MiB.".into());
    }
    capture.image = fs::read(&capture.screenshot).map_err(|err| format!("Cannot read the screenshot: {err}"))?;
    if !capture.image.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("The browser did not write a PNG screenshot.".into());
    }
    Ok(capture)
}

/// One saved example: a script that drives the page and says whether it behaved as expected.
pub struct ExampleCheck {
    pub id: String,
    pub script: String,
}

/// What one saved example found. `actual` explains a failure in the page's own words.
#[derive(serde::Serialize)]
pub struct ExampleOutcome {
    pub id: String,
    pub pass: bool,
    pub expected: String,
    pub actual: String,
}

/// Helpers every example script can call, and the code that runs it once the page has loaded.
const CHECK_HARNESS: &str = r#"(() => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const shown = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const label = (el) => (el.innerText ?? el.textContent ?? el.value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  function lookup(target) {
    if (target instanceof Element) return target;
    try { const el = document.querySelector(target); if (el) return el; } catch {}
    const wanted = String(target).replace(/\s+/g, " ").trim().toLowerCase();
    for (const tag of document.querySelectorAll("label")) {
      if (label(tag).includes(wanted)) {
        const control = tag.control || tag.querySelector("input, select, textarea");
        if (control) return control;
      }
    }
    for (const el of document.querySelectorAll("input, textarea, select")) {
      const names = [el.placeholder, el.getAttribute("aria-label"), el.name, el.id, el.title].filter(Boolean);
      if (names.some((name) => name.toLowerCase().includes(wanted))) return el;
    }
    const all = [...document.body.querySelectorAll("*")].filter((el) => shown(el) && !["SCRIPT", "STYLE"].includes(el.tagName));
    const clickable = (el) => el.matches("button, a, [role=button], input[type=submit], input[type=button], summary, [onclick]");
    const exact = all.filter((el) => label(el) === wanted);
    const partial = all.filter((el) => label(el).includes(wanted));
    for (const group of [exact.filter(clickable), exact, partial.filter(clickable), partial]) {
      if (group.length) return group.sort((a, b) => label(a).length - label(b).length || b.querySelectorAll("*").length - a.querySelectorAll("*").length)
        .find((el) => !group.some((other) => other !== el && el.contains(other) && label(other) === label(el))) ?? group[0];
    }
    return null;
  }
  async function find(target, ms = 3000) {
    for (let waited = 0; ; waited += 100) {
      const el = lookup(target);
      if (el) return el;
      if (waited >= ms) throw new Error(`Could not find "${target}" on the page.`);
      await wait(100);
    }
  }
  function setValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  async function fill(target, value) {
    const el = await find(target);
    el.focus?.();
    if (el instanceof HTMLSelectElement) {
      const option = [...el.options].find((item) => item.value === String(value) || label(item) === String(value).trim().toLowerCase());
      setValue(el, option ? option.value : String(value));
    } else {
      setValue(el, String(value));
    }
    el.blur?.();
    await wait(80);
  }
  async function click(target) {
    const el = await find(target);
    el.scrollIntoView?.({ block: "center" });
    el.click();
    await wait(150);
  }
  async function check(target, on = true) {
    const el = await find(target);
    if (el.checked !== on) el.click();
    await wait(80);
  }
  async function press(target, key) {
    const el = await find(target);
    for (const type of ["keydown", "keypress", "keyup"]) el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true }));
    if (key === "Enter") el.form?.requestSubmit?.();
    await wait(150);
  }
  // Synchronous, so a check works whether or not it awaits text().
  function text(target) {
    if (target === undefined) return document.body.innerText;
    const el = lookup(target);
    if (!el) throw new Error(`Could not find "${target}" on the page.`);
    return el.value !== undefined && el.matches("input, textarea, select") ? String(el.value) : (el.innerText ?? el.textContent ?? "");
  }
  const num = (value) => {
    const match = String(value).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : NaN;
  };
  const report = (result) => {
    const box = document.createElement("pre");
    box.id = "__triduo_check_result";
    box.textContent = encodeURIComponent(JSON.stringify(result));
    document.documentElement.appendChild(box);
  };
  const begin = async () => {
    await wait(400);
    let result;
    try {
      result = await (async () => {
/*SCRIPT*/
      })();
    } catch (error) {
      result = { pass: false, actual: `The check stopped: ${error && error.message ? error.message : error}` };
    }
    if (typeof result === "boolean") result = { pass: result };
    if (!result || typeof result !== "object") result = { pass: false, actual: "The check did not return a result." };
    report({ pass: result.pass === true, expected: String(result.expected ?? ""), actual: String(result.actual ?? "") });
  };
  if (document.readyState === "complete") begin(); else window.addEventListener("load", begin);
})();
"#;

/// Builds the page once, then runs each saved example in a fresh headless browser profile, so
/// one example's saved data cannot help or hurt the next.
pub fn run_checks(base: &Path, checks: &[ExampleCheck], cancellation: &RunCancellation) -> Result<Vec<ExampleOutcome>, String> {
    let entry = web_entry(base).ok_or("Saved examples need a web page (an index.html) in the project.")?;
    let browser = find_browser().ok_or("Install Microsoft Edge or Google Chrome to check saved examples.")?;
    let root = served_root(&entry, cancellation)?;
    let mut outcomes = Vec::new();
    for check in checks {
        cancellation.check()?;
        let script = CHECK_HARNESS.replace("/*SCRIPT*/", &check.script);
        let server = PreviewServer::start_with_check(root.clone(), Some(Arc::from(script)))
            .map_err(|err| format!("Cannot start the preview server: {err}"))?;
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let profile = env::temp_dir().join(format!("triduo-example-{}-{nonce}", std::process::id()));
        let mut cmd = Command::new(&browser);
        cmd.args([
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--dump-dom",
        ])
        .arg(format!("--virtual-time-budget={CHECK_TIME_BUDGET_MS}"))
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(format!("--window-size={},{}", VIEWPORT.0, VIEWPORT.1))
        .arg(format!("http://127.0.0.1:{}/", server.port));
        let output = run_child_command_timed(&mut cmd, None, cancellation, Some(BROWSER_TIMEOUT));
        drop(server);
        let _ = fs::remove_dir_all(&profile);
        let output = output.map_err(|err| format!("The browser could not run a saved example: {err}"))?;
        outcomes.push(read_outcome(&check.id, &String::from_utf8_lossy(&output.stdout)));
    }
    Ok(outcomes)
}

/// Reads the result the harness wrote into the page from the browser's DOM dump.
fn read_outcome(id: &str, dom: &str) -> ExampleOutcome {
    let failed = |actual: &str| ExampleOutcome { id: id.into(), pass: false, expected: String::new(), actual: actual.into() };
    let Some(start) = dom.rfind(CHECK_RESULT_MARKER).map(|index| index + CHECK_RESULT_MARKER.len()) else {
        return failed("The page did not finish loading, or the check did not run in time.");
    };
    let encoded = &dom[start..dom[start..].find('<').map_or(dom.len(), |end| start + end)];
    let Some(result) = percent_decode(encoded.trim()).and_then(|json| serde_json::from_str::<Value>(&json).ok()) else {
        return failed("The check returned a result Triduo could not read.");
    };
    let field = |name: &str| result[name].as_str().unwrap_or_default().chars().take(400).collect::<String>();
    ExampleOutcome { id: id.into(), pass: result["pass"] == true, expected: field("expected"), actual: field("actual") }
}

/// A minimal static file server for one capture, bound to loopback only. With a check script, it
/// adds that script to every HTML page it serves.
struct PreviewServer {
    port: u16,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl PreviewServer {
    fn start(root: PathBuf) -> io::Result<Self> {
        Self::start_with_check(root, None)
    }

    fn start_with_check(root: PathBuf, check: Option<Arc<str>>) -> io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let handle = thread::spawn(move || {
            while !flag.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let root = root.clone();
                        let check = check.clone();
                        thread::spawn(move || {
                            let _ = serve(stream, &root, check.as_deref());
                        });
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self { port, stop, handle: Some(handle) })
    }
}

impl Drop for PreviewServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn percent_decode(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Resolves a request path to a file under root. Paths without an extension
/// fall back to index.html so client-side routes render.
fn resolve(root: &Path, request_path: &str) -> Option<PathBuf> {
    let relative = percent_decode(request_path)?;
    let relative = relative.trim_matches('/');
    if relative.is_empty() {
        return existing_file(root, "index.html");
    }
    existing_file(root, relative)
        .or_else(|| existing_file(root, &format!("{relative}/index.html")))
        .or_else(|| {
            let last = relative.rsplit('/').next().unwrap_or(relative);
            (!last.contains('.')).then(|| existing_file(root, "index.html")).flatten()
        })
}

/// Adds the check script tag just before </body>, or at the end when the page has none.
fn with_check_tag(html: Vec<u8>) -> Vec<u8> {
    let tag = format!("<script src=\"{CHECK_SCRIPT_PATH}\"></script>");
    let mut page = String::from_utf8_lossy(&html).into_owned();
    match page.to_ascii_lowercase().rfind("</body>") {
        Some(index) => page.insert_str(index, &tag),
        None => page.push_str(&tag),
    }
    page.into_bytes()
}

fn serve(mut stream: TcpStream, root: &Path, check: Option<&str>) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request = String::new();
    reader.read_line(&mut request)?;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header)? == 0 || header.trim().is_empty() {
            break;
        }
    }
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let path = target.split(['?', '#']).next().unwrap_or("/");
    let file = matches!(method, "GET" | "HEAD").then(|| resolve(root, path)).flatten();
    let (status, kind, body) = match (check, file.and_then(|file| fs::read(&file).ok().map(|body| (file, body)))) {
        (Some(script), _) if path == CHECK_SCRIPT_PATH => ("200 OK", "text/javascript; charset=utf-8", script.as_bytes().to_vec()),
        (Some(_), Some((file, body))) if content_type(&file).starts_with("text/html") => ("200 OK", content_type(&file), with_check_tag(body)),
        (_, Some((file, body))) => ("200 OK", content_type(&file), body),
        (_, None) => ("404 Not Found", "text/plain; charset=utf-8", b"Not found".to_vec()),
    };
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    if method != "HEAD" {
        stream.write_all(&body)?;
    }
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_example_results_from_the_page() {
        let dom = "<html><body><p>Total</p><pre id=\"__triduo_check_result\">%7B%22pass%22%3Afalse%2C%22expected%22%3A%2212000%22%2C%22actual%22%3A%2211000%22%7D</pre></body></html>";
        let outcome = read_outcome("a", dom);
        assert!(!outcome.pass);
        assert_eq!((outcome.expected.as_str(), outcome.actual.as_str()), ("12000", "11000"));
        assert!(!read_outcome("b", "<html></html>").pass);
        let tagged = String::from_utf8(with_check_tag(b"<html><BODY>x</BODY></html>".to_vec())).unwrap();
        assert_eq!(tagged, "<html><BODY>x<script src=\"/__triduo_check.js\"></script></BODY></html>");
    }

    #[test]
    fn resolves_files_directories_and_client_routes() {
        let root = env::temp_dir().join(format!("triduo-web-resolve-{}", std::process::id()));
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("index.html"), "home").unwrap();
        fs::write(root.join("docs/index.html"), "docs").unwrap();
        fs::write(root.join("app.js"), "js").unwrap();

        assert_eq!(resolve(&root, "/"), Some(root.join("index.html")));
        assert_eq!(resolve(&root, "/app.js"), Some(root.join("app.js")));
        assert_eq!(resolve(&root, "/docs/"), Some(root.join("docs").join("index.html")));
        assert_eq!(resolve(&root, "/settings/profile"), Some(root.join("index.html")));
        assert_eq!(resolve(&root, "/missing.png"), None);
        assert_eq!(resolve(&root, "/../secret.txt"), None);
        assert_eq!(resolve(&root, "/%2e%2e/secret.txt"), None);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn finds_static_and_built_pages() {
        let base = env::temp_dir().join(format!("triduo-web-entry-{}", std::process::id()));
        fs::create_dir_all(base.join("frontend")).unwrap();
        assert!(web_entry(&base).is_none());

        fs::write(base.join("frontend/index.html"), "<h1>hi</h1>").unwrap();
        fs::write(base.join("frontend/package.json"), r#"{"scripts":{"build":"vite build"}}"#).unwrap();
        let entry = web_entry(&base).unwrap();
        assert_eq!(entry.dir, base.join("frontend"));
        assert!(entry.needs_build);

        fs::write(base.join("index.html"), "<h1>root</h1>").unwrap();
        let entry = web_entry(&base).unwrap();
        assert_eq!(entry.dir, base);
        assert!(!entry.needs_build);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn flags_module_scripts_only_on_pages_without_a_build() {
        let base = env::temp_dir().join(format!("triduo-module-page-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("index.html"), "<script src=\"app.js\"></script><script>var x = 1;</script>").unwrap();
        assert!(module_script_page(&base).is_none());

        fs::write(base.join("index.html"), "<script defer TYPE = 'module' src=\"./src/app.js\"></script>").unwrap();
        assert_eq!(module_script_page(&base), Some(base.join("index.html")));

        fs::write(base.join("package.json"), r#"{"scripts":{"build":"vite build"}}"#).unwrap();
        assert!(module_script_page(&base).is_none());
        let _ = fs::remove_dir_all(base);
    }
}
