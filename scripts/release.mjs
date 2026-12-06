// Publishes a Triduo release that installed copies update to.
//
//   npm run release -- 0.2.0 "What changed in this version"
//
// It sets the version, builds a signed Windows installer, writes latest.json for the updater, and
// uploads both to a GitHub release with the gh CLI. The signing key stays outside the repository:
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

console.log(`Building Triduo ${version}…`);
execFileSync("npm", ["run", "tauri", "build", "--", "--bundles", "nsis"], {
  cwd: root,
  stdio: "inherit",
  shell: true,
  env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(keyPath, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" },
});

const bundleDir = path.join(root, "src-tauri", "target", "release", "bundle", "nsis");
const installer = `${config.productName}_${version}_x64-setup.exe`;
const installerPath = path.join(bundleDir, installer);
const signaturePath = `${installerPath}.sig`;
if (!fs.existsSync(installerPath) || !fs.existsSync(signaturePath)) fail(`The build did not produce ${installer} and its signature.`);

const manifestPath = path.join(bundleDir, "latest.json");
fs.writeFileSync(manifestPath, JSON.stringify({
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: fs.readFileSync(signaturePath, "utf8").trim(),
      url: `https://github.com/${repo}/releases/download/v${version}/${installer}`,
    },
  },
}, null, 2));

// The homepage links to releases/latest/download/Triduo_x64-setup.exe, which needs the same file name
// in every release.
const stablePath = path.join(bundleDir, `${config.productName}_x64-setup.exe`);
fs.copyFileSync(installerPath, stablePath);

console.log(`Uploading v${version} to ${repo}…`);
execFileSync("gh", ["release", "create", `v${version}`, `"${installerPath}"`, `"${stablePath}"`, `"${manifestPath}"`,
  "--repo", repo, "--title", `"Triduo ${version}"`, "--notes", JSON.stringify(notes)], { stdio: "inherit", shell: true });
console.log(`Released Triduo ${version}: https://github.com/${repo}/releases/tag/v${version}`);

function setVersion(file, pattern) {
  const text = fs.readFileSync(file, "utf8");
  if (!pattern.test(text)) fail(`Could not find the version in ${file}.`);
  fs.writeFileSync(file, text.replace(pattern, `$1${version}$2`));
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
