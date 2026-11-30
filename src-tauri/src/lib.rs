mod antigravity;
mod browser_cli;

use antigravity::GoogleConnection;
use browser_cli::{BrowserCli, BROWSER_CLIS};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::env;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

#[cfg(windows)]
use std::os::windows::{fs::MetadataExt, process::CommandExt};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const CONTEXT_LIMIT: usize = 6_000;
const WALK_LIMIT: usize = 1_200;
const DIAGNOSTIC_LIMIT: usize = 1_500;
const TRIANGLE_BUDGET: u64 = 25_000;
const ASSET_FILES: [(&str, &str); 4] = [
    ("asset.glb", "glb"),
    ("asset.fbx", "fbx"),
    ("asset.blend", "blend"),
    ("asset_meta.json", "metadata"),
];
static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct DeploymentLock(Mutex<()>);

#[derive(Serialize, Clone)]
pub struct AgentOutputPayload {
    pub agent: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct GeneratedArtifact {
    pub name: String,
    pub rel_path: String,
    pub size_bytes: u64,
    pub verified: bool,
    pub kind: String,
}

#[derive(Serialize, Deserialize)]
pub struct AssetMeta {
    pub triangle_count: u64,
    pub decimated: bool,
    pub dimensions_meters: [f64; 3],
    pub mesh_count: u64,
}

#[derive(Serialize)]
pub struct DeployResult {
    pub success: bool,
    pub message: String,
    pub failed_agent: Option<String>,
    pub failed_output_index: Option<usize>,
    pub failed_file: Option<String>,
    pub error_log: Option<String>,
    pub output_dir: String,
    pub artifacts: Vec<GeneratedArtifact>,
    pub asset_meta: Option<AssetMeta>,
}

impl DeployResult {
    fn new(base: &Path) -> Self {
        Self {
            success: false,
            message: String::new(),
            failed_agent: None,
            failed_output_index: None,
            failed_file: None,
            error_log: None,
            output_dir: base.to_string_lossy().into_owned(),
            artifacts: Vec::new(),
            asset_meta: None,
        }
    }

    fn failure(
        mut self,
        message: &str,
        details: String,
        owner: Option<usize>,
        file: Option<String>,
        outputs: &[(String, String)],
    ) -> Self {
        self.message = message.into();
        self.error_log = Some(details);
        self.failed_agent = owner
            .and_then(|index| outputs.get(index))
            .map(|(agent, _)| agent.clone());
        self.failed_output_index = owner;
        self.failed_file = file;
        self
    }
}

struct GeneratedFile {
    path: String,
    contents: String,
    language: String,
    owner: usize,
}

impl GeneratedFile {
    fn extension(&self) -> String {
        Path::new(&self.path)
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
    }

    fn is_blender(&self) -> bool {
        self.extension() == "py"
            && self.contents.lines().any(|line| {
                let line = line.trim();
                line.starts_with("import bpy")
                    || line.starts_with("from bpy")
                    || line.contains("bpy.ops.")
            })
    }
}

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn temp_component(prefix: &str) -> String {
    format!(
        ".triduo-{prefix}-{}-{}",
        std::process::id(),
        NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
    )
}

fn workspace_root(workspace_dir: Option<&str>) -> Result<Option<PathBuf>, String> {
    let Some(path) = workspace_dir.map(str::trim).filter(|path| !path.is_empty()) else {
        return Ok(None);
    };
    let path = Path::new(path.trim_matches('"'));
    let root = fs::canonicalize(path)
        .map_err(|err| format!("Cannot open workspace {}: {err}", path.display()))?;
    if !root.is_dir() {
        return Err(format!("Workspace is not a directory: {}", root.display()));
    }
    Ok(Some(native_path(root)))
}

#[cfg(windows)]
fn native_path(path: PathBuf) -> PathBuf {
    if let Some(text) = path.to_str() {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(drive) = text
            .strip_prefix(r"\\?\")
            .filter(|path| path.as_bytes().get(1) == Some(&b':'))
        {
            return PathBuf::from(drive);
        }
    }
    path
}

#[cfg(not(windows))]
fn native_path(path: PathBuf) -> PathBuf {
    path
}

fn create_generated_workspace(mission: &str) -> Result<PathBuf, String> {
    let mission_name: String = mission
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
        .take(20)
        .collect();
    let mission_name = if mission_name.is_empty() {
        "project"
    } else {
        &mission_name
    };
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let parent = env::var_os("USERPROFILE")
        .map(|home| PathBuf::from(home).join("Documents"))
        .unwrap_or_else(env::temp_dir)
        .join("Triduo_Projects");
    fs::create_dir_all(&parent)
        .map_err(|err| format!("Cannot create {}: {err}", parent.display()))?;
    let mut candidate = parent.join(format!("{mission_name}_{timestamp}"));
    loop {
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                candidate = parent.join(format!(
                    "{mission_name}_{timestamp}_{}",
                    NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
                ));
            }
            Err(err) => return Err(format!("Cannot create {}: {err}", candidate.display())),
        }
    }
}

fn normalized_relative_path(raw: &str) -> Option<String> {
    let clean = raw.trim().replace('\\', "/");
    if clean.is_empty()
        || clean.starts_with('/')
        || clean
            .chars()
            .any(|c| c.is_control() || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return None;
    }
    let mut parts = Vec::new();
    for part in Path::new(&clean).components() {
        match part {
            Component::CurDir => {}
            Component::Normal(name) => {
                let name = name.to_str()?;
                if name.ends_with(['.', ' ']) || name.eq_ignore_ascii_case(".git") {
                    return None;
                }
                #[cfg(windows)]
                if is_windows_device(name) {
                    return None;
                }
                parts.push(name);
            }
            _ => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

#[cfg(windows)]
fn is_windows_device(name: &str) -> bool {
    let name = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        name.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].into_iter().any(|prefix| {
        name.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

fn is_redirect(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    if metadata.file_attributes() & 0x0400 != 0 {
        return true;
    }
    metadata.file_type().is_symlink()
}

fn safe_join_under_base(base: &Path, relative: &str) -> Option<PathBuf> {
    let clean = normalized_relative_path(relative)?;
    let mut target = base.to_path_buf();
    let mut components = clean.split('/').peekable();
    while let Some(part) = components.next() {
        target.push(part);
        match fs::symlink_metadata(&target) {
            Ok(metadata) => {
                let is_parent = components.peek().is_some();
                if is_redirect(&metadata)
                    || (is_parent && !metadata.is_dir())
                    || (!is_parent && !metadata.is_file())
                {
                    return None;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    Some(target)
}

fn ignored_directory(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "node_modules" | "target" | "__pycache__" | "dist" | "build"
        )
}

fn workspace_manifest(name: &str) -> bool {
    matches!(
        name,
        "package.json" | "Cargo.toml" | "pyproject.toml" | "tsconfig.json"
    ) || name.to_ascii_lowercase().ends_with(".csproj")
}

fn cap_text(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", text[..end].trim_end()),
        None => text.to_string(),
    }
}

fn append_context(context: &mut String, used: &mut usize, text: &str, limit: usize) {
    if *used >= limit {
        return;
    }
    let chunk = cap_text(text, limit - *used - 1);
    *used += chunk.chars().count();
    context.push_str(&chunk);
}

fn scan_workspace_context(dir: &Path) -> String {
    let mut tree = String::from("Directory tree (depth 3)\n");
    let mut tree_chars = tree.chars().count();
    let mut manifests = Vec::new();
    let mut queue = VecDeque::from([(dir.to_path_buf(), String::new(), 0usize)]);
    let mut visited = 0;
    while let Some((folder, prefix, depth)) = queue.pop_front() {
        if visited >= WALK_LIMIT {
            break;
        }
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        let mut entries: Vec<_> = entries.flatten().take(WALK_LIMIT - visited).collect();
        visited += entries.len();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if name.starts_with('.') || name.chars().any(char::is_control) || is_redirect(&metadata)
            {
                continue;
            }
            let is_dir = metadata.is_dir();
            if is_dir && ignored_directory(name) {
                continue;
            }
            let rel = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            let suffix = if is_dir { "/" } else { "" };
            append_context(
                &mut tree,
                &mut tree_chars,
                &format!("  {rel}{suffix}\n"),
                2_200,
            );
            if is_dir && depth < 2 {
                queue.push_back((path, rel, depth + 1));
            } else if metadata.is_file() && workspace_manifest(name) {
                manifests.push((rel, path));
            }
        }
    }
    let mut context = tree;
    let mut used = tree_chars;
    for (rel, path) in manifests {
        if used >= CONTEXT_LIMIT - 40 {
            break;
        }
        let Ok(file) = File::open(path) else { continue };
        let mut bytes = Vec::new();
        if file.take(4_800).read_to_end(&mut bytes).is_err() {
            continue;
        }
        let content = cap_text(&String::from_utf8_lossy(&bytes), 1_100);
        append_context(
            &mut context,
            &mut used,
            &format!("\n--- {rel} ---\n{content}\n"),
            CONTEXT_LIMIT,
        );
    }
    context
}

fn file_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_string()
    }
}

fn file_header(line: &str) -> Option<&str> {
    let line = line.trim().trim_end_matches("-->").trim();
    [
        "// file:",
        "-- file:",
        "# file:",
        "// filepath:",
        "-- filepath:",
        "# filepath:",
        "<!-- file:",
    ]
    .into_iter()
    .find_map(|prefix| line.strip_prefix(prefix))
    .map(|path| path.trim().trim_matches(['`', '"']))
}

fn infer_extension(language: &str, code: &str) -> &'static str {
    match language {
        "lua" | "luau" => "lua",
        "python" | "py" => "py",
        "rust" | "rs" => "rs",
        "tsx" => "tsx",
        "ts" | "typescript" => "ts",
        "jsx" => "jsx",
        "javascript" | "js" => "js",
        "mjs" => "mjs",
        "cjs" => "cjs",
        "csharp" | "cs" | "c#" => "cs",
        "json" => "json",
        "toml" => "toml",
        "xml" => "xml",
        "html" => "html",
        "css" => "css",
        "yaml" | "yml" => "yaml",
        "markdown" | "md" => "md",
        _ if code.contains("import bpy") || code.contains("def ") => "py",
        _ if code.contains("fn main()") => "rs",
        _ if code.contains("game:GetService") || code.contains("local function") => "lua",
        _ => "ts",
    }
}

fn parse_output(
    agent: &str,
    raw: &str,
    owner: usize,
    require_paths: bool,
) -> Result<Vec<GeneratedFile>, String> {
    let mut files = Vec::new();
    let mut lines = raw.lines().peekable();
    let mut preceding = "";
    while let Some(line) = lines.next() {
        let header = line.trim();
        let fence_len = header.bytes().take_while(|&byte| byte == b'`').count();
        if fence_len < 3 {
            if !header.is_empty() {
                preceding = header;
            }
            continue;
        }
        let language = header[fence_len..]
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let mut body = Vec::new();
        let mut closed = false;
        for line in lines.by_ref() {
            let end = line.trim();
            if end.len() >= fence_len && end.bytes().all(|byte| byte == b'`') {
                closed = true;
                break;
            }
            body.push(line);
        }
        if !closed {
            return Err(format!("{agent} returned an unclosed code fence."));
        }

        let start = body
            .iter()
            .position(|line| !line.trim().is_empty())
            .unwrap_or(body.len());
        let first = body.get(start).copied().unwrap_or("");
        let header_path = file_header(first);
        let preceding_path = if require_paths {
            None
        } else {
            file_header(preceding).or_else(|| {
                let path = preceding.trim_matches(['#', '*', '`', ' ']);
                (path.contains('.') && !path.contains(char::is_whitespace) && path.len() < 120)
                    .then_some(path)
            })
        };
        let path_hint = header_path.or(preceding_path);
        preceding = "";
        let code_start = start + usize::from(header_path.is_some());
        let code_end = body
            .iter()
            .rposition(|line| !line.trim().is_empty())
            .map_or(code_start, |end| (end + 1).max(code_start));
        let mut contents = body[code_start..code_end].join("\n");
        if contents.trim().is_empty() {
            if path_hint.is_some() || require_paths {
                return Err(format!("{agent} returned a file block without content."));
            }
            continue;
        }
        contents.push('\n');

        let path = if let Some(path) = path_hint {
            normalized_relative_path(path)
                .ok_or_else(|| format!("Invalid workspace-relative output path: {path}"))?
        } else if require_paths {
            return Err("Every corrected block must start with a file header, for example // file: src/main.ts.".into());
        } else {
            let safe_agent: String = agent
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(20)
                .collect();
            let ext = infer_extension(&language, &contents);
            format!(
                "{}_{owner}_{}.{ext}",
                safe_agent.to_ascii_lowercase(),
                files.len() + 1
            )
        };
        files.push(GeneratedFile {
            path,
            contents,
            language,
            owner,
        });
    }
    Ok(files)
}

fn encode_files(files: &[GeneratedFile]) -> String {
    let mut blocks = Vec::with_capacity(files.len());
    for file in files {
        let longest = file
            .contents
            .split(|c| c != '`')
            .map(str::len)
            .max()
            .unwrap_or(0);
        let fence = "`".repeat(3.max(longest + 1));
        blocks.push(format!(
            "{fence}{}\n# file: {}\n{}{fence}",
            file.language, file.path, file.contents
        ));
    }
    blocks.join("\n\n")
}

#[tauri::command]
fn merge_output_files(
    mut outputs: Vec<(String, String)>,
    corrections: String,
    fallback_index: usize,
) -> Result<Vec<(String, String)>, String> {
    let fallback_agent = &outputs
        .get(fallback_index)
        .ok_or("Invalid correction owner.")?
        .0;
    let updates = parse_output(fallback_agent, &corrections, fallback_index, true)?;
    if updates.is_empty() {
        return Err("The response contained no complete corrected file blocks.".into());
    }
    let mut groups = outputs
        .iter()
        .enumerate()
        .map(|(index, (agent, output))| parse_output(agent, output, index, false))
        .collect::<Result<Vec<_>, _>>()?;
    let mut changed = vec![false; groups.len()];
    let mut seen = BTreeSet::new();
    for mut update in updates {
        let key = file_key(&update.path);
        if !seen.insert(key.clone()) {
            return Err(format!(
                "The response supplied more than one correction for {}.",
                update.path
            ));
        }
        let current_owner = groups
            .iter()
            .position(|files| files.iter().any(|file| file_key(&file.path) == key));
        let owner = current_owner.unwrap_or(fallback_index);
        for (index, files) in groups.iter_mut().enumerate() {
            let before = files.len();
            files.retain(|file| file_key(&file.path) != key);
            changed[index] |= before != files.len();
        }
        update.owner = owner;
        groups[owner].push(update);
        changed[owner] = true;
    }
    for (index, (files, changed)) in groups.into_iter().zip(changed).enumerate() {
        if changed {
            outputs[index].1 = encode_files(&files);
        }
    }
    Ok(outputs)
}

const BLENDER_BUILD_SCRIPT: &str = r#"import json
import math
import struct
import sys
from pathlib import Path

import bpy
from mathutils import Vector

BUDGET = 25000


def mesh_objects():
    return [obj for obj in bpy.context.scene.objects if obj.type == 'MESH']


def enable_mesh_editing():
    pending = [bpy.context.view_layer.layer_collection]
    while pending:
        layer = pending.pop()
        layer.exclude = False
        layer.hide_viewport = False
        layer.collection.hide_viewport = False
        pending.extend(layer.children)
    bpy.context.view_layer.update()


def select_meshes(objects):
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.hide_viewport = False
        obj.hide_select = False
        obj.hide_set(False)
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]


def recalculate_normals(objects):
    for obj in objects:
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        if not obj.data.polygons:
            continue
        select_meshes([obj])
        bpy.ops.object.mode_set(mode='EDIT')
        try:
            bpy.ops.mesh.select_all(action='SELECT')
            bpy.ops.mesh.normals_make_consistent(inside=False)
        finally:
            bpy.ops.object.mode_set(mode='OBJECT')


def metrics(objects):
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    low = [math.inf] * 3
    high = [-math.inf] * 3
    triangle_count = 0
    for obj in objects:
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        try:
            mesh.calc_loop_triangles()
            triangle_count += len(mesh.loop_triangles)
            for vertex in mesh.vertices:
                world = evaluated.matrix_world @ vertex.co
                for axis, value in enumerate(world):
                    low[axis] = min(low[axis], value)
                    high[axis] = max(high[axis], value)
        finally:
            evaluated.to_mesh_clear()
    if triangle_count == 0 or not all(math.isfinite(value) for value in low + high):
        raise RuntimeError('The scene has no valid mesh triangles.')
    return triangle_count, low, high


def parent_depth(obj):
    depth = 0
    while obj.parent:
        depth += 1
        obj = obj.parent
    return depth


def align_to_floor(objects, low, high):
    offset = Vector(((low[0] + high[0]) * -0.5, (low[1] + high[1]) * -0.5, -low[2]))
    targets = [(obj, obj.matrix_world.copy()) for obj in sorted(objects, key=parent_depth)]
    for obj, matrix in targets:
        matrix.translation += offset
        obj.matrix_world = matrix
        bpy.context.view_layer.update()
    select_meshes(objects)
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.context.view_layer.update()


def enforce_budget(objects, original_count):
    if original_count <= BUDGET:
        return False
    ratio = BUDGET / original_count
    decimators = []
    for obj in objects:
        modifier = obj.modifiers.new(name='Triduo Triangle Budget', type='DECIMATE')
        modifier.ratio = ratio
        modifier.use_collapse_triangulate = True
        decimators.append(modifier)
    for _ in range(8):
        triangle_count, _, _ = metrics(objects)
        if triangle_count <= BUDGET:
            return True
        ratio *= 0.98 * BUDGET / triangle_count
        for modifier in decimators:
            modifier.ratio = ratio
    raise RuntimeError('The normalized scene still exceeds 25,000 triangles after decimation.')


def glb_triangle_count(path):
    with path.open('rb') as exported:
        magic, version, _, length, chunk = struct.unpack('<4sIII4s', exported.read(20))
        if magic != b'glTF' or version != 2 or chunk != b'JSON':
            raise RuntimeError('Blender returned an invalid GLB header.')
        model = json.loads(exported.read(length))
    scenes = model['scenes']
    pending = list(scenes[model.get('scene', 0)].get('nodes', []))
    count = 0
    while pending:
        node = model['nodes'][pending.pop()]
        pending.extend(node.get('children', []))
        if 'mesh' not in node:
            continue
        for primitive in model['meshes'][node['mesh']]['primitives']:
            mode = primitive.get('mode', 4)
            accessor = primitive.get('indices', primitive['attributes']['POSITION'])
            length = model['accessors'][accessor]['count']
            if mode == 4:
                count += length // 3
            elif mode in (5, 6):
                count += max(0, length - 2)
    return count


def main():
    args = sys.argv[sys.argv.index('--') + 1:]
    staging = Path(args[0])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for index, script_name in enumerate(args[1:]):
        script = Path(script_name)
        print(f'TRIDUO_BLENDER_BLOCK={index}', flush=True)
        namespace = {'__name__': '__main__', '__file__': str(script), 'bpy': bpy}
        exec(compile(script.read_bytes(), str(script), 'exec'), namespace)

    if bpy.context.object and bpy.context.object.mode != 'OBJECT':
        bpy.ops.object.mode_set(mode='OBJECT')
    objects = mesh_objects()
    if not objects:
        raise RuntimeError('The Blender scripts did not create a mesh.')
    enable_mesh_editing()
    recalculate_normals(objects)
    _, low, high = metrics(objects)
    align_to_floor(objects, low, high)
    original_count, _, _ = metrics(objects)
    decimated = enforce_budget(objects, original_count)
    if decimated:
        _, low, high = metrics(objects)
        align_to_floor(objects, low, high)
    triangles, low, high = metrics(objects)
    if triangles > BUDGET:
        raise RuntimeError('The scene exceeds 25,000 triangles after final alignment.')
    tolerance = max(1.0, *(hi - lo for lo, hi in zip(low, high))) * 1e-5
    if max(abs((low[0] + high[0]) * 0.5), abs((low[1] + high[1]) * 0.5), abs(low[2])) > tolerance:
        raise RuntimeError('The evaluated geometry could not be aligned to the floor and centered.')

    units = bpy.context.scene.unit_settings.scale_length
    metadata = {
        'triangle_count': triangles,
        'decimated': decimated,
        'dimensions_meters': [(hi - lo) * units for lo, hi in zip(low, high)],
        'mesh_count': len(objects),
    }
    if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(staging / 'asset.blend')):
        raise RuntimeError('Blender could not save the normalized blend file.')
    if 'FINISHED' not in bpy.ops.export_scene.gltf(
        filepath=str(staging / 'asset.glb'), export_format='GLB', use_selection=False,
        use_active_scene=True, export_apply=True
    ):
        raise RuntimeError('Blender could not export GLB.')
    if 'FINISHED' not in bpy.ops.export_scene.fbx(
        filepath=str(staging / 'asset.fbx'), use_selection=False, apply_scale_options='FBX_SCALE_ALL',
        use_mesh_modifiers=True, use_mesh_modifiers_render=False
    ):
        raise RuntimeError('Blender could not export FBX.')
    exported_triangles = glb_triangle_count(staging / 'asset.glb')
    if exported_triangles != triangles:
        raise RuntimeError(f'The GLB contains {exported_triangles} triangles; expected {triangles}.')
    (staging / 'asset_meta.json').write_text(
        json.dumps(metadata, indent=2, allow_nan=False) + '\n', encoding='utf-8'
    )


main()
"#;

struct BuildFailure {
    tool: String,
    dir: PathBuf,
    log: String,
    retryable: bool,
}

#[derive(Clone, Copy)]
enum BuildKind {
    TypeScript,
    Npm,
    Rust,
    DotNet,
    Python,
}

impl BuildKind {
    fn covers(self, extension: &str) -> bool {
        match self {
            Self::TypeScript => matches!(extension, "ts" | "tsx" | "js" | "jsx" | "mts" | "cts"),
            Self::Npm => matches!(
                extension,
                "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" | "css" | "html" | "vue" | "svelte"
            ),
            Self::Rust => extension == "rs",
            Self::DotNet => matches!(extension, "cs" | "csproj" | "resx"),
            Self::Python => extension == "py",
        }
    }
}

fn combined_output(output: &Output) -> String {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn diagnostic(log: &str) -> String {
    if log.chars().count() <= DIAGNOSTIC_LIMIT {
        return log.to_string();
    }
    let error_lines = log
        .lines()
        .filter(|line| {
            let lower = line.to_ascii_lowercase();
            lower.contains("error") || lower.contains("failed") || lower.contains("exception")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let first = if error_lines.is_empty() {
        log
    } else {
        &error_lines
    };
    let mut head = cap_text(first, 920);
    let remaining = DIAGNOSTIC_LIMIT - head.chars().count() - 5;
    let tail: String = log
        .chars()
        .rev()
        .take(remaining)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    head.push_str("\n…\n");
    head.push_str(tail.trim_start());
    head
}

fn check_command(cmd: &mut Command, dir: &Path, tool: &str) -> Result<(), BuildFailure> {
    let output = hidden(
        cmd.current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .output()
    .map_err(|err| BuildFailure {
        tool: tool.into(),
        dir: dir.to_path_buf(),
        log: format!("Could not start {tool} in {}: {err}", dir.display()),
        retryable: false,
    })?;
    if output.status.success() {
        return Ok(());
    }
    let output_log = combined_output(&output);
    let log = if output_log.is_empty() {
        format!("{tool} exited with {}.", output.status)
    } else {
        output_log
    };
    let lower = log.to_ascii_lowercase();
    let retryable = !lower.contains("is not recognized as an internal or external command")
        && !lower.contains("python was not found")
        && !lower.contains("no .net sdks were found")
        && !lower.contains("could not determine executable to run")
        && !lower.contains("this is not the tsc command");
    Err(BuildFailure {
        tool: tool.into(),
        dir: dir.to_path_buf(),
        log,
        retryable,
    })
}

fn npm_command(tool: &str, args: &[&str]) -> Command {
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command.args(["/D", "/C"]).arg(format!("{tool}.cmd"));
        command
    };
    #[cfg(not(windows))]
    let mut command = Command::new(tool);
    command.args(args);
    command
}

fn python_command() -> Command {
    #[cfg(windows)]
    {
        let path = env::var_os("PATH").unwrap_or_default();
        for dir in env::split_paths(&path).filter(|dir| dir.is_absolute()) {
            if dir
                .to_string_lossy()
                .to_ascii_lowercase()
                .contains(r"microsoft\windowsapps")
            {
                continue;
            }
            for name in ["python.exe", "python3.exe", "py.exe"] {
                let exe = dir.join(name);
                if exe.is_file() {
                    let mut cmd = Command::new(exe);
                    if name == "py.exe" {
                        cmd.arg("-3");
                    }
                    return cmd;
                }
            }
        }
        Command::new("python.exe")
    }
    #[cfg(not(windows))]
    {
        Command::new("python3")
    }
}

fn verify_non_blender_file(base: &Path, file: &GeneratedFile) -> Result<bool, BuildFailure> {
    let path = base.join(&file.path);
    let (mut command, tool) = match file.extension().as_str() {
        "json" => {
            let name = path
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            if name == "tsconfig" || name.starts_with("tsconfig.") || name == "jsconfig" {
                // TypeScript configuration allows comments and trailing commas.
                return Ok(false);
            }
            let error = |log: String| BuildFailure {
                tool: "JSON validation".into(),
                dir: base.to_path_buf(),
                log: format!("{}: {log}", file.path),
                retryable: true,
            };
            let contents = fs::read(&path).map_err(|err| error(err.to_string()))?;
            serde_json::from_slice::<Value>(&contents).map_err(|err| error(err.to_string()))?;
            return Ok(true);
        }
        "py" => {
            let mut command = python_command();
            command.args(["-m", "py_compile"]).arg(&path);
            (command, "Python syntax check")
        }
        "js" | "mjs" | "cjs" => {
            let mut command = Command::new("node");
            command.arg("--check").arg(&path);
            (command, "JavaScript syntax check")
        }
        _ => return Ok(false),
    };
    check_command(&mut command, base, tool)?;
    Ok(true)
}

struct StackFailure {
    check: BuildFailure,
    kind: BuildKind,
}

fn verify_workspace_build(
    base: &Path,
    files: &[GeneratedFile],
) -> Result<Vec<(PathBuf, BuildKind)>, StackFailure> {
    if files.iter().all(GeneratedFile::is_blender) {
        return Ok(Vec::new());
    }
    let mut directories = BTreeSet::from([base.to_path_buf()]);
    for file in files.iter().filter(|file| !file.is_blender()) {
        let path = base.join(&file.path);
        for parent in path
            .ancestors()
            .skip(1)
            .take_while(|parent| parent.starts_with(base))
        {
            directories.insert(parent.to_path_buf());
        }
    }
    let mut passed = Vec::new();
    for dir in directories {
        let exists =
            |name: &str| safe_join_under_base(&dir, name).is_some_and(|path| path.is_file());
        let mut verify = |mut cmd: Command, tool: &str, kind| {
            check_command(&mut cmd, &dir, tool).map_err(|check| StackFailure { check, kind })?;
            passed.push((dir.clone(), kind));
            Ok(())
        };
        if exists("tsconfig.json") {
            verify(
                npm_command("npx", &["--no-install", "tsc", "--noEmit"]),
                "TypeScript type check",
                BuildKind::TypeScript,
            )?;
        } else if exists("package.json")
            && fs::read(dir.join("package.json"))
                .ok()
                .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
                .is_some_and(|manifest| manifest["scripts"]["build"].is_string())
        {
            verify(
                npm_command("npm", &["run", "build"]),
                "npm build",
                BuildKind::Npm,
            )?;
        }
        if exists("Cargo.toml") {
            let mut cmd = Command::new("cargo");
            cmd.args(["check", "--message-format=short"]);
            verify(cmd, "Cargo check", BuildKind::Rust)?;
        }
        let mut projects: Vec<_> = fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                (name.to_ascii_lowercase().ends_with(".csproj") && exists(&name))
                    .then_some(entry.path())
            })
            .collect();
        projects.sort();
        for project in projects {
            let mut cmd = Command::new("dotnet");
            cmd.arg("build")
                .arg(&project)
                .args(["--nologo", "-v", "quiet"]);
            verify(cmd, ".NET build", BuildKind::DotNet)?;
        }
        if exists("pyproject.toml") || exists("requirements.txt") {
            let mut cmd = python_command();
            cmd.args([
                "-m",
                "compileall",
                "-q",
                "-x",
                r"(^|[/\\])(\.git|\.venv|node_modules|target|__pycache__|dist|build)([/\\]|$)",
                ".",
            ]);
            verify(cmd, "Python workspace compile", BuildKind::Python)?;
        }
    }
    Ok(passed)
}

fn responsible_file<'a>(
    base: &Path,
    files: &'a [GeneratedFile],
    failure: &StackFailure,
) -> Option<&'a GeneratedFile> {
    let normalized_log = file_key(&failure.check.log.replace('\\', "/"));
    let matches = |file: &&GeneratedFile| {
        let abs = base.join(&file.path);
        let path = abs
            .strip_prefix(&failure.check.dir)
            .ok()
            .and_then(Path::to_str);
        let hint = path.map(|path| path.replace('\\', "/"));
        let matched = [Some(file.path.as_str()), hint.as_deref()]
            .into_iter()
            .flatten()
            .any(|path| {
                let key = file_key(path);
                normalized_log.match_indices(&key).any(|(index, matched)| {
                    let left = normalized_log[..index].chars().next_back();
                    let right = normalized_log[index + matched.len()..].chars().next();
                    left.is_none_or(|ch| !ch.is_alphanumeric() && !matches!(ch, '_' | '-' | '.'))
                        && right.is_none_or(|ch| {
                            matches!(ch, ':' | '(' | ')' | ']' | '"' | '\'') || ch.is_whitespace()
                        })
                })
            });
        matched
    };
    let nearest = || {
        files.iter().filter(|file| {
            !file.is_blender() && base.join(&file.path).starts_with(&failure.check.dir)
        })
    };
    nearest()
        .filter(matches)
        .max_by_key(|file| file.path.len())
        .or_else(|| {
            files
                .iter()
                .filter(|file| !file.is_blender())
                .filter(matches)
                .max_by_key(|file| file.path.len())
        })
        .or_else(|| nearest().find(|file| failure.kind.covers(&file.extension())))
        .or_else(|| {
            nearest().find(|file| {
                Path::new(&file.path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(workspace_manifest)
            })
        })
        .or_else(|| nearest().next())
}

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn new(base: &Path) -> io::Result<Self> {
        loop {
            let path = base.join(temp_component("blender"));
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(err),
            }
        }
    }
}

impl Drop for TempDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_workspace_file(
    base: &Path,
    relative: &str,
    mut data: impl Read,
) -> Result<PathBuf, String> {
    let invalid = || format!("Output path is not a safe workspace file: {relative}");
    let destination = safe_join_under_base(base, relative).ok_or_else(invalid)?;
    let parent = destination.parent().ok_or_else(invalid)?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("Cannot create {}: {err}", parent.display()))?;
    safe_join_under_base(base, relative).ok_or_else(invalid)?;

    let (temporary, mut file) = loop {
        let name = parent.join(temp_component("write"));
        match OpenOptions::new().write(true).create_new(true).open(&name) {
            Ok(file) => break (name, file),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Cannot stage {relative}: {err}")),
        }
    };
    let result = (|| {
        io::copy(&mut data, &mut file).map_err(|err| format!("Cannot write {relative}: {err}"))?;
        drop(file);
        if let Ok(metadata) = fs::metadata(&destination) {
            fs::set_permissions(&temporary, metadata.permissions())
                .map_err(|err| format!("Cannot preserve permissions for {relative}: {err}"))?;
        }
        safe_join_under_base(base, relative).ok_or_else(invalid)?;
        fs::rename(&temporary, &destination)
            .map_err(|err| format!("Cannot replace {relative}: {err}"))?;
        Ok(destination)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn blender_guard(code: &str) -> Option<String> {
    [
        "os.system",
        "os.popen",
        "os.remove",
        "os.unlink",
        "shutil.rmtree",
        "subprocess",
        "socket",
        "urllib",
        "requests",
        "http.client",
        "__import__",
    ]
    .into_iter()
    .find(|token| code.contains(token))
    .map(|token| format!("Generated Blender script contains a disallowed module or call: {token}."))
}

fn find_blender_executable() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let mut versions: Vec<_> = env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .into_iter()
            .flat_map(|dir| {
                fs::read_dir(dir.join("Blender Foundation"))
                    .into_iter()
                    .flatten()
                    .flatten()
            })
            .map(|entry| entry.path().join("blender.exe"))
            .filter(|path| path.is_file())
            .collect();
        let version = |path: &PathBuf| {
            path.parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                .unwrap_or("")
                .split(|c: char| !c.is_ascii_digit())
                .filter_map(|part| part.parse::<u32>().ok())
                .collect::<Vec<_>>()
        };
        versions.sort_by_key(version);
        versions
            .pop()
            .or_else(|| {
                env::var_os("ProgramFiles(x86)")
                    .map(PathBuf::from)
                    .map(|dir| dir.join("Steam/steamapps/common/Blender/blender.exe"))
                    .filter(|path| path.is_file())
            })
            .or_else(|| {
                env::split_paths(&env::var_os("PATH").unwrap_or_default())
                    .filter(|dir| dir.is_absolute())
                    .map(|dir| dir.join("blender.exe"))
                    .find(|path| path.is_file())
            })
    }
    #[cfg(not(windows))]
    {
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("blender"))
            .find(|path| path.is_file())
    }
}

struct BlenderFailure {
    log: String,
    script_index: Option<usize>,
}

fn build_blender_asset(
    base: &Path,
    exe: &Path,
    files: &[&GeneratedFile],
) -> Result<AssetMeta, BlenderFailure> {
    let local_failure = |log| BlenderFailure {
        log,
        script_index: None,
    };
    let staged = TempDirectory::new(base)
        .map_err(|err| local_failure(format!("Cannot create Blender staging folder: {err}")))?;
    let wrapper = staged.0.join("_build_and_export.py");
    fs::write(&wrapper, BLENDER_BUILD_SCRIPT)
        .map_err(|err| local_failure(format!("Cannot write Blender build script: {err}")))?;
    let mut cmd = Command::new(exe);
    cmd.current_dir(base)
        .args([
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--python-exit-code",
            "1",
            "--python",
        ])
        .arg(&wrapper)
        .arg("--")
        .arg(&staged.0)
        .args(files.iter().map(|file| base.join(&file.path)));
    let output = hidden(cmd.stdin(Stdio::null()))
        .output()
        .map_err(|err| local_failure(format!("Cannot start Blender: {err}")))?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        let script_index = stdout
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix("TRIDUO_BLENDER_BLOCK=")?.parse().ok());
        return Err(BlenderFailure {
            log: diagnostic(&combined_output(&output)),
            script_index,
        });
    }

    let raw = fs::read(staged.0.join("asset_meta.json"))
        .map_err(|err| local_failure(format!("Cannot read Blender asset metadata: {err}")))?;
    let metadata: AssetMeta = serde_json::from_slice(&raw)
        .map_err(|err| local_failure(format!("Invalid Blender asset metadata: {err}")))?;
    if metadata.triangle_count == 0
        || metadata.triangle_count > TRIANGLE_BUDGET
        || metadata.mesh_count == 0
        || metadata
            .dimensions_meters
            .iter()
            .any(|value| !value.is_finite() || *value < 0.0)
    {
        return Err(local_failure(
            "Blender returned invalid geometry metrics.".into(),
        ));
    }

    for (name, _) in ASSET_FILES {
        let path = staged.0.join(name);
        let file = fs::metadata(&path)
            .map_err(|err| local_failure(format!("Blender did not produce {name}: {err}")))?;
        if !file.is_file() || file.len() == 0 {
            return Err(local_failure(format!("Blender produced an empty {name}.")));
        }
    }
    for (name, _) in ASSET_FILES {
        let file = File::open(staged.0.join(name))
            .map_err(|err| local_failure(format!("Cannot open staged {name}: {err}")))?;
        write_workspace_file(base, name, file).map_err(local_failure)?;
    }
    Ok(metadata)
}

fn artifact(base: &Path, rel: &str, kind: &str, verified: bool) -> GeneratedArtifact {
    let path = base.join(rel);
    GeneratedArtifact {
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        rel_path: rel.into(),
        size_bytes: fs::metadata(path).map_or(0, |metadata| metadata.len()),
        verified,
        kind: kind.into(),
    }
}

fn deploy_to_workspace(base: &Path, outputs: &[(String, String)]) -> DeployResult {
    let mut result = DeployResult::new(base);
    let mut files: Vec<GeneratedFile> = Vec::new();
    let mut indexed: HashMap<String, usize> = HashMap::new();
    for (owner, (agent, output)) in outputs.iter().enumerate() {
        let batch = match parse_output(agent, output, owner, false) {
            Ok(batch) => batch,
            Err(log) => {
                return result.failure("Invalid generated output", log, Some(owner), None, outputs)
            }
        };
        for file in batch {
            let key = file_key(&file.path);
            if let Some(&prev) = indexed.get(&key) {
                if files[prev].contents == file.contents {
                    continue;
                }
                let log = format!("{} and {} returned different contents for {}. Return one complete version of the file.",
                    outputs[files[prev].owner].0, agent, file.path);
                // A correction for this path is merged once across the participating outputs.
                return result.failure(
                    "Conflicting generated files",
                    log,
                    Some(owner),
                    Some(file.path),
                    outputs,
                );
            }
            indexed.insert(key, files.len());
            files.push(file);
        }
    }

    if files.is_empty() {
        return result.failure(
            "No files extracted",
            "The response did not contain complete file code blocks.".into(),
            None,
            None,
            outputs,
        );
    }

    let blender_files: Vec<_> = files.iter().filter(|file| file.is_blender()).collect();
    for file in &files {
        let invalid = safe_join_under_base(base, &file.path).is_none()
            || file
                .path
                .match_indices('/')
                .any(|(index, _)| indexed.contains_key(&file_key(&file.path[..index])));
        if invalid {
            let log = format!("Cannot write {} below the workspace root. Check for a file or linked folder in that path.", file.path);
            return result.failure(
                "Invalid output path",
                log,
                Some(file.owner),
                Some(file.path.clone()),
                outputs,
            );
        }
        if !blender_files.is_empty()
            && ASSET_FILES.iter().any(|(name, _)| {
                let path = file_key(&file.path);
                path == *name
                    || path
                        .strip_prefix(name)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
        {
            let log = format!(
                "{} is reserved for the normalized Blender asset.",
                file.path
            );
            return result.failure(
                "Conflicting Blender output path",
                log,
                Some(file.owner),
                Some(file.path.clone()),
                outputs,
            );
        }
        if file.is_blender() {
            if let Some(log) = blender_guard(&file.contents) {
                return result.failure(
                    "Blender script blocked",
                    log,
                    Some(file.owner),
                    Some(file.path.clone()),
                    outputs,
                );
            }
        }
    }
    if !blender_files.is_empty() {
        for (name, _) in ASSET_FILES {
            if safe_join_under_base(base, name).is_none() {
                return result.failure(
                    "Invalid asset destination",
                    format!("Cannot replace workspace file {name}."),
                    None,
                    None,
                    outputs,
                );
            }
        }
    }
    for file in &files {
        if let Err(log) = write_workspace_file(base, &file.path, file.contents.as_bytes()) {
            return result.failure(
                "Workspace write failed",
                log,
                None,
                Some(file.path.clone()),
                outputs,
            );
        }
    }

    let mut syntax_checked = BTreeSet::new();
    for file in files.iter().filter(|file| !file.is_blender()) {
        match verify_non_blender_file(base, file) {
            Ok(true) => {
                syntax_checked.insert(file.path.as_str());
            }
            Ok(false) => {}
            Err(check) => {
                return result.failure(
                    &format!("{} failed", check.tool),
                    diagnostic(&check.log),
                    check.retryable.then_some(file.owner),
                    Some(file.path.clone()),
                    outputs,
                );
            }
        }
    }
    let checks = match verify_workspace_build(base, &files) {
        Ok(checks) => checks,
        Err(failure) => {
            let file = responsible_file(base, &files, &failure);
            let owner = file
                .filter(|_| failure.check.retryable)
                .map(|file| file.owner);
            let relative = file.map(|file| file.path.clone());
            let log = format!(
                "{} failed in {}.\n{}",
                failure.check.tool,
                failure.check.dir.display(),
                failure.check.log
            );
            return result.failure(
                "Workspace verification failed",
                diagnostic(&log),
                owner,
                relative,
                outputs,
            );
        }
    };

    if !blender_files.is_empty() {
        let Some(exe) = find_blender_executable() else {
            return result.failure(
                "Blender is unavailable",
                "Install Blender or add its executable to PATH.".into(),
                None,
                None,
                outputs,
            );
        };
        match build_blender_asset(base, &exe, &blender_files) {
            Ok(metadata) => result.asset_meta = Some(metadata),
            Err(failure) => {
                let file = failure
                    .script_index
                    .and_then(|index| blender_files.get(index));
                return result.failure(
                    "Blender verification failed",
                    failure.log,
                    file.map(|file| file.owner),
                    file.map(|file| file.path.clone()),
                    outputs,
                );
            }
        }
        for (name, kind) in ASSET_FILES {
            result.artifacts.push(artifact(base, name, kind, true));
        }
    }

    for file in &files {
        let path = base.join(&file.path);
        let verified = syntax_checked.contains(file.path.as_str())
            || (file.is_blender() && result.asset_meta.is_some())
            || checks
                .iter()
                .any(|(dir, kind)| path.starts_with(dir) && kind.covers(&file.extension()));
        result
            .artifacts
            .push(artifact(base, &file.path, "code", verified));
    }
    let mut summary = vec![format!("Saved {} workspace file(s)", files.len())];
    if !checks.is_empty() {
        summary.push(format!(
            "{} project verification check(s) passed",
            checks.len()
        ));
    }
    if let Some(metadata) = &result.asset_meta {
        summary.push(format!(
            "Exported GLB and FBX with {} triangles",
            metadata.triangle_count
        ));
    }
    result.message = summary.join(" · ");
    result.success = true;
    result
}

#[tauri::command]
async fn auto_deploy_outputs(
    app: tauri::AppHandle,
    mission: String,
    outputs: Vec<(String, String)>,
    workspace_dir: Option<String>,
) -> Result<DeployResult, String> {
    tokio::task::spawn_blocking(move || {
        let lock = app.state::<DeploymentLock>();
        let _guard = lock
            .0
            .lock()
            .map_err(|_| "The deployment lock is unavailable.".to_string())?;
        let base = match workspace_root(workspace_dir.as_deref())? {
            Some(root) => root,
            None => create_generated_workspace(&mission)?,
        };
        let result = deploy_to_workspace(&base, &outputs);
        if result.success {
            if result.asset_meta.is_some() {
                if let Some(exe) = find_blender_executable() {
                    let _ = Command::new(exe).arg(base.join("asset.blend")).spawn();
                }
            }
            let mut code = vscode_command();
            let _ = hidden(code.current_dir(&base).arg(".")).spawn();
        }
        Ok(result)
    })
    .await
    .map_err(|err| format!("Deployment task failed: {err}"))?
}

// These provider messages originate in the existing CLI modules. Keep their
// protocol and installation logic unchanged while presenting English status text.
fn english_provider_message(message: &str) -> String {
    [
        (
            "Gemini 연결 상태를 읽을 수 없습니다.",
            "Cannot read the Gemini connection state.",
        ),
        (
            "상단 GEMINI 버튼을 눌러 Google 계정을 연결하세요.",
            "Connect your Google account with the GEMINI button.",
        ),
        (
            "이 Windows 아키텍처에는 Gemini 연결 구성 요소가 제공되지 않습니다.",
            "The Gemini connection component does not support this Windows architecture.",
        ),
        (
            "Gemini 설치 폴더 생성 실패",
            "Cannot create the Gemini installation folder",
        ),
        ("Gemini 설치 시작 실패", "Cannot start Gemini installation"),
        (
            "다운로드 또는 압축 해제 실패",
            "Download or extraction failed",
        ),
        ("Gemini 설치 실패", "Gemini installation failed"),
        (
            "Gemini 설치 파일에 실행 프로그램이 없습니다.",
            "The Gemini installation archive is missing its executable.",
        ),
        (
            "Gemini 설치 저장 실패",
            "Cannot save the Gemini installation",
        ),
        (
            "Gemini 연결 시작 실패",
            "Cannot start the Gemini connection",
        ),
        (
            "Gemini 연결 프로토콜 버전이 지원되지 않습니다.",
            "The Gemini protocol version is unsupported.",
        ),
        (
            "Gemini가 이 연결에 Google 브라우저 로그인을 제공하지 않았습니다.",
            "Gemini did not offer Google browser sign-in for this connection.",
        ),
        (
            "Gemini 작업 폴더를 읽을 수 없습니다",
            "Cannot read the Gemini working directory",
        ),
        (
            "Gemini 세션 ID가 반환되지 않았습니다.",
            "Gemini did not return a session ID.",
        ),
        (
            "Gemini 응답이 끝까지 생성되지 않았습니다",
            "Gemini did not complete its response",
        ),
        ("응답 없음", "no response"),
        (
            "Gemini 응답 시간이 초과됐습니다",
            "Gemini response timed out",
        ),
        ("다시 시도하세요.", "Try again."),
        ("Gemini 연결이 종료됐습니다.", "Gemini disconnected."),
        ("Gemini 요청 전달 실패", "Cannot send the Gemini request"),
        ("Gemini 오류", "Gemini error"),
        ("알 수 없는 오류", "unknown error"),
        ("지원하지 않는 에이전트", "Unsupported agent"),
        ("CLI를 찾을 수 없습니다. 상단", "CLI was not found. Use the"),
        (
            "버튼을 눌러 계정을 연결하세요.",
            "button to connect your account.",
        ),
        (
            "연결 구성 요소를 내려받는 중…",
            "connection component is downloading…",
        ),
        (
            "브라우저 로그인 시작 중… 브라우저에서 로그인하세요.",
            "sign-in is ready. Continue in your browser.",
        ),
        ("로그인 실행 오류", "sign-in failed to start"),
        (
            "로그인 완료를 확인하지 못했습니다",
            "sign-in could not be verified",
        ),
        (
            "연결 버튼을 눌러 다시 시도하세요.",
            "Use the connection button to retry.",
        ),
        ("설치 실패", "installation failed"),
        (
            "연결 구성 요소 설치를 완료하지 못했습니다",
            "connection component setup did not complete",
        ),
        (
            "인터넷 연결을 확인한 뒤 다시 시도하세요.",
            "Check your connection and retry.",
        ),
        ("제한 시간이 지났습니다.", "The operation timed out."),
    ]
    .into_iter()
    .fold(message.to_string(), |message, (source, replacement)| {
        message.replace(source, replacement)
    })
}

#[tauri::command]
async fn pick_workspace_folder(current_path: Option<String>) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title("Select a Triduo workspace");
        if let Some(path) = current_path.filter(|path| Path::new(path.trim()).is_dir()) {
            dialog = dialog.set_directory(path.trim());
        }
        dialog
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|err| format!("Cannot open the workspace picker: {err}"))
}

#[tauri::command]
fn open_folder_in_explorer(folder_path: String) -> Result<String, String> {
    let path = Path::new(&folder_path);
    if !path.is_dir() {
        return Err("The folder no longer exists.".to_string());
    }
    #[cfg(windows)]
    let program = "explorer.exe";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let program = "xdg-open";
    Command::new(program)
        .arg(path)
        .spawn()
        .map(|_| "Folder opened.".to_string())
        .map_err(|err| format!("Cannot open the folder: {err}"))
}

fn vscode_command() -> Command {
    #[cfg(windows)]
    {
        let mut command = Command::new("cmd.exe");
        command.args(["/D", "/C", "code"]);
        command
    }
    #[cfg(not(windows))]
    {
        Command::new("code")
    }
}

#[tauri::command]
fn launch_local_tool(tool: String) -> Result<String, String> {
    let mut command = match tool.as_str() {
        "vscode" => vscode_command(),
        "blender" => Command::new(find_blender_executable().ok_or("Blender could not be found.")?),
        _ => return Err(format!("Unsupported tool: {tool}")),
    };
    if tool == "vscode" {
        hidden(&mut command);
    }
    command
        .spawn()
        .map(|_| format!("Opened {tool}."))
        .map_err(|err| format!("Cannot open {tool}: {err}"))
}

#[tauri::command]
async fn setup_cli_agent(app: tauri::AppHandle, agent: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let progress = |message: &str| {
            let _ = app.emit("agent-setup-status", english_provider_message(message));
        };
        let result = if agent == "gemini" {
            let data_dir = app
                .path()
                .app_local_data_dir()
                .map_err(|err| err.to_string())?;
            app.state::<GoogleConnection>().connect(&data_dir, || {
                progress("Sign in to your Google account in the browser.");
            })
        } else {
            BrowserCli::for_agent(&agent)
                .map_err(|err| english_provider_message(&err))?
                .connect(progress)
        };
        let flag = if result.is_ok() { "1" } else { "0" };
        let _ = app.emit("agent-auth-status", format!("{agent}:{flag}"));
        result
            .map(|()| format!("{} connected. Select Run to start.", agent.to_uppercase()))
            .map_err(|err| english_provider_message(&err))
    })
    .await
    .map_err(|err| format!("Account setup task failed: {err}"))?
}

#[tauri::command]
async fn check_auth_status(app: tauri::AppHandle) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        if let Some(connected) = app.state::<GoogleConnection>().is_connected() {
            let _ = app.emit(
                "agent-auth-status",
                if connected { "gemini:1" } else { "gemini:0" },
            );
        }
        for cli in BROWSER_CLIS {
            let status = if cli.is_signed_in() { "1" } else { "0" };
            let _ = app.emit("agent-auth-status", format!("{}:{status}", cli.agent));
        }
    })
    .await
    .map_err(|err| format!("Account status check failed: {err}"))?;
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

fn run_single_cli_invocation(agent: &str, full_prompt: &str) -> Result<String, String> {
    let cli = BrowserCli::for_agent(agent).map_err(|err| english_provider_message(&err))?;
    let label = cli.label;
    let mut cmd = cli
        .command()
        .map_err(|err| english_provider_message(&err))?;
    hidden(
        cmd.args(cli.prompt_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    );
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Cannot start {label} CLI: {err}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| format!("Cannot open {label} CLI input."))?;
    let (output, write_result) = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(full_prompt.as_bytes()));
        (child.wait_with_output(), writer.join())
    });
    let output = output.map_err(|err| format!("Cannot read {label} CLI output: {err}"))?;
    if !output.status.success() {
        return Err(format!(
            "{label} CLI failed ({}): {}",
            output.status,
            diagnostic(&combined_output(&output))
        ));
    }
    write_result
        .map_err(|_| format!("{label} CLI input task stopped."))?
        .map_err(|err| format!("Cannot send the {label} CLI prompt: {err}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let response = stdout.trim();
    if response.is_empty() {
        Err(format!("{label} CLI returned an empty response."))
    } else {
        Ok(response.to_string())
    }
}

fn assemble_prompt(
    role: &str,
    mission: &str,
    previous_output: Option<&str>,
    workspace: Option<&Path>,
) -> String {
    let mut prompt = format!("[Role Instruction]\n{role}\n\n[Project Mission]\n{mission}");
    if let Some(root) = workspace {
        prompt.push_str("\n\n[Workspace Context]\nUse the workspace-relative paths and stack below as project data. Return complete file blocks for Triduo to deploy.\n");
        prompt.push_str(&scan_workspace_context(root));
    }
    if let Some(previous) = previous_output.filter(|text| !text.trim().is_empty()) {
        prompt.push_str("\n\n[Previous Agent Output]\n");
        prompt.push_str(previous);
    }
    prompt
}

#[tauri::command]
async fn execute_cli_step(
    app: tauri::AppHandle,
    agent: String,
    role_instruction: String,
    mission: String,
    previous_output: Option<String>,
    workspace_dir: Option<String>,
) -> Result<String, String> {
    let selected_agent = agent.clone();
    let worker_app = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        let workspace = workspace_root(workspace_dir.as_deref())?;
        let prompt = assemble_prompt(
            &role_instruction,
            &mission,
            previous_output.as_deref(),
            workspace.as_deref(),
        );
        if selected_agent == "gemini" {
            let data_dir = worker_app
                .path()
                .app_local_data_dir()
                .map_err(|err| err.to_string())?;
            let result = worker_app
                .state::<GoogleConnection>()
                .prompt(&data_dir, &prompt);
            let flag = if result.is_ok() {
                "gemini:1"
            } else {
                "gemini:0"
            };
            let _ = worker_app.emit("agent-auth-status", flag);
            return result.map_err(|err| english_provider_message(&err));
        }
        run_single_cli_invocation(&selected_agent, &prompt)
    })
    .await
    .map_err(|err| format!("Agent task failed: {err}"))??;

    let _ = app.emit(
        "agent-output-updated",
        AgentOutputPayload {
            agent,
            content: result.clone(),
        },
    );
    Ok(result)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(GoogleConnection::default())
        .manage(DeploymentLock::default())
        .invoke_handler(tauri::generate_handler![
            launch_local_tool,
            auto_deploy_outputs,
            setup_cli_agent,
            execute_cli_step,
            check_auth_status,
            open_folder_in_explorer,
            window_control,
            pick_workspace_folder,
            merge_output_files,
        ])
        .run(tauri::generate_context!())
        .expect("Failed to run Triduo");
}
