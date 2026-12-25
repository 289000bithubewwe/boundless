fn main() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let res = std::path::Path::new(&manifest).join("app.res");
    println!("cargo:rerun-if-changed=app.res");
    if res.exists() {
        println!("cargo:rustc-link-arg-bins={}", res.display());
    }
}