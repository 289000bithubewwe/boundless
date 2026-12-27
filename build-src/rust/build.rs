fn main() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let manifest_dir = std::path::Path::new(&manifest);
    // The `sfx` module is compiled into the shared library for both binaries.
    // A clean checkout has no sfx_payload.bin yet, so seed a tiny placeholder
    // for the desktop binary; build-self-extract.ps1 replaces it with the real
    // BLSF archive before compiling boundlss-self-extract.
    let payload = manifest_dir.join("sfx_payload.bin");
    if !payload.exists() {
        std::fs::write(&payload, b"BLSF\0\0\0\0").expect("create placeholder sfx_payload.bin");
    }
    println!("cargo:rerun-if-changed=sfx_payload.bin");

    let res = manifest_dir.join("app.res");
    println!("cargo:rerun-if-changed=app.res");
    if res.exists() {
        println!("cargo:rustc-link-arg-bins={}", res.display());
    }
}