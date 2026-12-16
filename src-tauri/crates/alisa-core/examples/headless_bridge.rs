//! Run the Alisa core without the desktop shell, for manual testing of the
//! Claude Code bridge:
//!
//! ```sh
//! cargo run -p alisa-core --example headless_bridge -- <config-dir> <project-dir> [seconds]
//! ```
//!
//! It reads Alisa's providers from `<config-dir>/.alisa-config.json`, turns on
//! translate-mode routing for `<project-dir>`, prints the environment Claude
//! Code needs as one JSON line (with `pluginArgs` for the project's enabled
//! plugins), and serves for `seconds` (default 300).

use alisa_core::config::ClaudeCodeSettings;
use alisa_core::service::CoreService;
use serde_json::json;
use std::io::Write;
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let usage = "usage: headless_bridge <config-dir> <project-dir> [seconds]";
    let config_dir = args.next().ok_or(usage)?;
    let project = args.next().ok_or(usage)?;
    let seconds: u64 = args.next().map(|value| value.parse().map_err(|_| usage.to_string())).transpose()?.unwrap_or(300);

    let service = CoreService::new(&config_dir);
    let bridge_url = service.start(0).await?;
    let mut settings = service.store().project(&project);
    if !settings.claude_code.enabled {
        settings.claude_code = ClaudeCodeSettings { enabled: true, ..settings.claude_code };
    }
    service.save_project(settings)?;
    let (env, unset) = service.claude_env(&project)?;
    // Plugins enabled for the project (see the `plugins` example), as `claude` flags.
    let plugin_args = service.agent_launch_args(&project, "claude");
    println!("{}", json!({ "bridgeUrl": bridge_url, "env": env, "unset": unset, "pluginArgs": plugin_args }));
    std::io::stdout().flush().map_err(|error| error.to_string())?;

    tokio::time::sleep(Duration::from_secs(seconds)).await;
    let stats = service.status().stats;
    eprintln!("{}", serde_json::to_string(&stats).unwrap_or_default());
    service.stop();
    Ok(())
}
