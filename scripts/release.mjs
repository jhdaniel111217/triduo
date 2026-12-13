// Publishes a Triduo release that installed copies update to.
//
//   npm run release -- 0.2.0 "What changed in this version"
//
// It sets the version, builds a signed installer for the system it runs on (a .exe on Windows, a .dmg
// on a Mac), writes latest.json for the updater, and uploads them to a GitHub release with the gh CLI. The signing key stays outside the repository:
// TRIDUO_UPDATER_KEY names its file, by default ~/.tauri/triduo-updater.key.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const [version, notes = `Triduo ${version}`] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) fail("Give the new version, for example: npm run release -- 0.2.0 \"What changed\"");

const configPath = path.join(root, "src-tauri", "tauri.conf.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const endpoint = config.plugins?.updater?.endpoints?.[0] ?? "";
const repo = endpoint.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\//)?.[1];
if (!repo || repo.startsWith("GITHUB_OWNER/")) fail("Set the GitHub repository in the updater endpoint in src-tauri/tauri.conf.json first.");

const keyPath = process.env.TRIDUO_UPDATER_KEY ?? path.join(os.homedir(), ".tauri", "triduo-updater.key");
if (!fs.existsSync(keyPath)) fail(`The update signing key is missing: ${keyPath}`);
try {
  execFileSync("gh", ["--version"], { stdio: "ignore", shell: true });
} catch {
  fail("Install the GitHub CLI (gh) and sign in with: gh auth login");
}

// The version lives in three files; keep them the same.
setVersion(configPath, /("version":\s*")[^"]+(")/);
setVersion(path.join(root, "package.json"), /("version":\s*")[^"]+(")/);
setVersion(path.join(root, "src-tauri", "Cargo.toml"), /^(version\s*=\s*")[^"]+(")/m);

// Each system builds its own installer: run this on Windows for the .exe and on a Mac for the .dmg,
// in either order. The second run adds its files to the same release and its entry to latest.json.
const mac = process.platform === "darwin";
const target = mac
  ? { bundles: "app,dmg", platform: "darwin-aarch64" }
  : { bundles: "nsis", platform: "windows-x86_64" };

console.log(`Building Triduo ${version} for ${mac ? "macOS" : "Windows"}…`);
execFileSync("npm", ["run", "tauri", "build", "--", "--bundles", target.bundles], {
  cwd: root,
  stdio: "inherit",
  shell: true,
  env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(keyPath, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" },
});

const bundleRoot = path.join(root, "src-tauri", "target", "release", "bundle");
const outDir = path.join(bundleRoot, "release");
fs.mkdirSync(outDir, { recursive: true });
const assets = [];
let update;

if (mac) {
  // The updater downloads the zipped .app; people download the .dmg.
  const archive = path.join(bundleRoot, "macos", `${config.productName}.app.tar.gz`);
  const dmg = path.join(bundleRoot, "dmg", `${config.productName}_${version}_aarch64.dmg`);
  if (!fs.existsSync(archive) || !fs.existsSync(`${archive}.sig`) || !fs.existsSync(dmg)) {
    fail("The build did not produce the .dmg, the .app.tar.gz and its signature.");
  }
  const archiveName = `${config.productName}_${version}_aarch64.app.tar.gz`;
  fs.copyFileSync(archive, path.join(outDir, archiveName));
  fs.copyFileSync(dmg, path.join(outDir, path.basename(dmg)));
  // The homepage links to releases/latest/download/Triduo_aarch64.dmg, the same name in every release.
  fs.copyFileSync(dmg, path.join(outDir, `${config.productName}_aarch64.dmg`));
  assets.push(archiveName, path.basename(dmg), `${config.productName}_aarch64.dmg`);
  update = { signature: fs.readFileSync(`${archive}.sig`, "utf8").trim(), file: archiveName };
} else {
  const installer = `${config.productName}_${version}_x64-setup.exe`;
  const installerPath = path.join(bundleRoot, "nsis", installer);
  if (!fs.existsSync(installerPath) || !fs.existsSync(`${installerPath}.sig`)) fail(`The build did not produce ${installer} and its signature.`);
  fs.copyFileSync(installerPath, path.join(outDir, installer));
  // The homepage links to releases/latest/download/Triduo_x64-setup.exe, the same name in every release.
  fs.copyFileSync(installerPath, path.join(outDir, `${config.productName}_x64-setup.exe`));
  assets.push(installer, `${config.productName}_x64-setup.exe`);
  update = { signature: fs.readFileSync(`${installerPath}.sig`, "utf8").trim(), file: installer };
}

// latest.json lists every system's update; keep the other system's entry if that build ran first.
const tag = `v${version}`;
let exists = true;
try {
  execFileSync("gh", ["release", "view", tag, "--repo", repo], { stdio: "ignore", shell: true });
} catch {
  exists = false;
}
const manifestPath = path.join(outDir, "latest.json");
let manifest = { version, notes, pub_date: new Date().toISOString(), platforms: {} };
if (exists) {
  try {
    execFileSync("gh", ["release", "download", tag, "--repo", repo, "--pattern", "latest.json", "--dir", `"${outDir}"`, "--clobber"],
      { stdio: "ignore", shell: true });
    manifest = { ...JSON.parse(fs.readFileSync(manifestPath, "utf8")), pub_date: manifest.pub_date };
  } catch {
    // No latest.json in the release yet: start a new one.
  }
}
manifest.platforms[target.platform] = {
  signature: update.signature,
  url: `https://github.com/${repo}/releases/download/${tag}/${update.file}`,
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

const files = [...assets, "latest.json"].map((name) => `"${path.join(outDir, name)}"`);
console.log(`Uploading ${tag} (${mac ? "macOS" : "Windows"}) to ${repo}…`);
if (exists) {
  execFileSync("gh", ["release", "upload", tag, ...files, "--repo", repo, "--clobber"], { stdio: "inherit", shell: true });
} else {
  execFileSync("gh", ["release", "create", tag, ...files, "--repo", repo, "--title", `"Triduo ${version}"`, "--notes", JSON.stringify(notes)],
    { stdio: "inherit", shell: true });
}
console.log(`Released Triduo ${version}: https://github.com/${repo}/releases/tag/${tag}`);

function setVersion(file, pattern) {
  const text = fs.readFileSync(file, "utf8");
  if (!pattern.test(text)) fail(`Could not find the version in ${file}.`);
  fs.writeFileSync(file, text.replace(pattern, `$1${version}$2`));
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
