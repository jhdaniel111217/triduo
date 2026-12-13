fn main() {
    // The macOS window settings (traffic-light position) live here; rebuild when they change.
    println!("cargo:rerun-if-changed=tauri.macos.conf.json");
    tauri_build::build()
}
