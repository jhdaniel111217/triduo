//! Reads a Figma design from a link in the request, so agents can build from the designer's frame.
//! It uses the Figma REST API with the user's personal access token and the system curl, which
//! ships with Windows 10 and later, macOS, and Linux.

use crate::{run_child_command_timed, RunCancellation};
use serde_json::Value;
use std::process::Command;
use std::time::Duration;

/// The largest frame image Triduo sends to an agent.
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

/// A Figma file key and, when the link points at one, the frame's node id ("12:34").
#[derive(Debug, PartialEq, Eq)]
pub struct FigmaLink {
    pub key: String,
    pub node: Option<String>,
}

/// Finds the first Figma design link in the text: figma.com/design/, /file/, or /proto/ links.
pub fn find_link(text: &str) -> Option<FigmaLink> {
    let start = text.find("figma.com/")?;
    let link: String = text[start..].chars().take_while(|ch| !ch.is_whitespace() && !"\"'<>)".contains(*ch)).collect();
    let mut parts = link.split(['/', '?', '#']).skip(1);
    if !matches!(parts.next(), Some("design" | "file" | "proto")) {
        return None;
    }
    let key = parts.next().filter(|key| !key.is_empty() && key.chars().all(|ch| ch.is_ascii_alphanumeric()))?;
    let node = link
        .split(['?', '&', '#'])
        .find_map(|part| part.strip_prefix("node-id="))
        .map(|id| id.replace("%3A", ":").replace("%3a", ":").replace('-', ":"))
        .filter(|id| !id.is_empty() && id.chars().all(|ch| ch.is_ascii_digit() || ch == ':'));
    Some(FigmaLink { key: key.into(), node })
}

fn curl() -> Command {
    let mut command = Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    command.args(["--silent", "--show-error", "--fail-with-body", "--location", "--max-time", "60"]);
    command
}

/// Calls the Figma API. The token goes in through stdin, so it never shows in the process list.
fn api(path: &str, token: &str, cancellation: &RunCancellation) -> Result<Value, String> {
    let mut command = curl();
    command.args(["--header", "@-", &format!("https://api.figma.com/v1/{path}")]);
    let output = run_child_command_timed(&mut command, Some(&format!("X-Figma-Token: {token}\n")), cancellation, Some(Duration::from_secs(90)))
        .map_err(|err| format!("Cannot reach Figma: {err}"))?;
    let body: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
    if !output.status.success() || body["err"].is_string() || body["status"].as_u64().is_some_and(|status| status >= 400) {
        let reason = body["err"].as_str().or(body["message"].as_str()).unwrap_or("no reason given");
        return Err(match body["status"].as_u64() {
            Some(403) => "Figma refused the access token. Check that it is correct and can read this file.".into(),
            Some(404) => "Figma could not find this file. Check the link and that your account can open it.".into(),
            _ => format!("Figma did not return the design: {reason}"),
        });
    }
    Ok(body)
}

/// The frame to show: the one the link names, or the first frame on the file's first page.
fn frame_id(link: &FigmaLink, token: &str, cancellation: &RunCancellation) -> Result<String, String> {
    if let Some(node) = &link.node {
        return Ok(node.clone());
    }
    let file = api(&format!("files/{}?depth=2", link.key), token, cancellation)?;
    file["document"]["children"][0]["children"]
        .as_array()
        .and_then(|children| children.iter().find(|child| child["type"] == "FRAME").or(children.first()))
        .and_then(|frame| frame["id"].as_str())
        .map(str::to_string)
        .ok_or_else(|| "The Figma file's first page has no frame. Link to a frame instead (right-click it > Copy link).".into())
}

/// Renders the linked frame to PNG through the Figma API and downloads it.
pub fn frame_png(link: &FigmaLink, token: &str, cancellation: &RunCancellation) -> Result<Vec<u8>, String> {
    let id = frame_id(link, token, cancellation)?;
    let images = api(&format!("images/{}?ids={}&format=png&scale=1", link.key, id.replace(':', "%3A")), token, cancellation)?;
    let url = images["images"]
        .as_object()
        .and_then(|images| images.values().find_map(Value::as_str))
        .ok_or("Figma could not render this frame.")?;
    if !url.starts_with("https://") {
        return Err("Figma returned an unexpected image address.".into());
    }
    let mut command = curl();
    command.arg(url);
    let output = run_child_command_timed(&mut command, None, cancellation, Some(Duration::from_secs(90)))
        .map_err(|err| format!("Cannot download the Figma frame: {err}"))?;
    if !output.status.success() || !output.stdout.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("The Figma frame did not download as an image.".into());
    }
    if output.stdout.len() > MAX_IMAGE_BYTES {
        return Err("The Figma frame is too large to read. Link to one screen-sized frame instead of a whole page.".into());
    }
    Ok(output.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_file_keys_and_frame_ids_from_figma_links() {
        assert_eq!(
            find_link("Build this: https://www.figma.com/design/AbC123xyz/Landing?node-id=12-34&t=x please"),
            Some(FigmaLink { key: "AbC123xyz".into(), node: Some("12:34".into()) })
        );
        assert_eq!(
            find_link("https://figma.com/file/Key9/Old-Link"),
            Some(FigmaLink { key: "Key9".into(), node: None })
        );
        assert_eq!(find_link("https://www.figma.com/community/plugin/1"), None);
        assert_eq!(find_link("no link here"), None);
    }
}
