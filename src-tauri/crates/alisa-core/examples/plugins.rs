//! Use the skill/plugin store without the desktop app:
//!
//! ```sh
//! cargo run -p alisa-core --example plugins -- <config-dir> list <project-dir>
//! cargo run -p alisa-core --example plugins -- <config-dir> install <source>
//! cargo run -p alisa-core --example plugins -- <config-dir> enable <project-dir> <name> [--allow-code]
//! cargo run -p alisa-core --example plugins -- <config-dir> disable <project-dir> <name>
//! cargo run -p alisa-core --example plugins -- <config-dir> remove <name>
//! ```
//!
//! `<source>` is what the app's install box takes: `owner/repo[/folder][@ref]`,
//! a GitHub URL, or a folder on this computer.

use alisa_core::plugins::PluginStore;

#[tokio::main]
async fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let usage = "usage: plugins <config-dir> list <project> | install <source> | enable <project> <name> [--allow-code] | disable <project> <name> | remove <name>";
    let store = PluginStore::new(args.first().ok_or(usage)?);
    let rest: Vec<&str> = args.iter().skip(1).map(String::as_str).collect();
    let print = |value: serde_json::Value| println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default());
    match rest.as_slice() {
        ["list", project] => print(serde_json::to_value(store.view(project)).map_err(|error| error.to_string())?),
        ["install", source] => print(serde_json::to_value(store.install(source).await?).map_err(|error| error.to_string())?),
        ["enable", project, name, flags @ ..] => {
            store.set_enabled(project, name, true, flags.contains(&"--allow-code"))?;
            print(serde_json::to_value(store.active_for(project)).map_err(|error| error.to_string())?);
        }
        ["disable", project, name] => {
            store.set_enabled(project, name, false, false)?;
            print(serde_json::to_value(store.active_for(project)).map_err(|error| error.to_string())?);
        }
        ["remove", name] => store.remove(name)?,
        _ => return Err(usage.into()),
    }
    Ok(())
}
