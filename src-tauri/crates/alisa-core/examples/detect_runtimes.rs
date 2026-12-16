//! Print what Alisa sees on this machine: Docker, Podman and WSL.
//!
//! `cargo run -p alisa-core --example detect_runtimes`

#[tokio::main]
async fn main() {
    let report = alisa_core::runtime::detect().await;
    println!("{}", serde_json::to_string_pretty(&report).expect("serialize runtime report"));
}
