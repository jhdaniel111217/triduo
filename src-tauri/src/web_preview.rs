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

/// A minimal static file server for one capture, bound to loopback only.
struct PreviewServer {
    port: u16,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl PreviewServer {
    fn start(root: PathBuf) -> io::Result<Self> {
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
                        thread::spawn(move || {
                            let _ = serve(stream, &root);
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

fn serve(mut stream: TcpStream, root: &Path) -> io::Result<()> {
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
    let (status, kind, body) = match file.and_then(|file| fs::read(&file).ok().map(|body| (file, body))) {
        Some((file, body)) => ("200 OK", content_type(&file), body),
        None => ("404 Not Found", "text/plain; charset=utf-8", b"Not found".to_vec()),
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
}
