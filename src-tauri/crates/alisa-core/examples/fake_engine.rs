//! A stand-in for the `docker` CLI, used by `tests/sandbox_fake_engine.rs` so
//! the sandbox lifecycle can be tested on machines without Docker.
//!
//! State lives in the JSON file named by `ALISA_FAKE_ENGINE_STATE`; every call
//! is appended to `<state>.log` as one JSON array of arguments.

use serde_json::{json, Value};
use std::io::{BufRead, Write};

fn load(path: &str) -> Value {
    std::fs::read_to_string(path).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_else(|| json!({}))
}

fn save(path: &str, state: &Value) {
    std::fs::write(path, state.to_string()).expect("write fake engine state");
}

fn fail(message: String) -> ! {
    eprintln!("{message}");
    std::process::exit(1);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let state_path = std::env::var("ALISA_FAKE_ENGINE_STATE").unwrap_or_else(|_| fail("ALISA_FAKE_ENGINE_STATE is not set".into()));
    if let Ok(mut log) = std::fs::OpenOptions::new().create(true).append(true).open(format!("{state_path}.log")) {
        let _ = writeln!(log, "{}", json!(args));
    }
    let mut state = load(&state_path);
    let command = args.first().map(String::as_str).unwrap_or_default();
    match command {
        "--version" => println!("Docker version 99.0.0-fake, build alisa"),
        "version" => println!("99.0.0-fake"),
        "container" if args.get(1).map(String::as_str) == Some("inspect") => {
            let name = args.last().cloned().unwrap_or_default();
            match state.get(&name) {
                Some(container) => println!("{}|{}", container["running"].as_bool().unwrap_or(false), container["image"].as_str().unwrap_or_default()),
                None => fail(format!("Error: No such container: {name}")),
            }
        }
        "run" => {
            let name = args.iter().position(|arg| arg == "--name").and_then(|index| args.get(index + 1)).cloned().unwrap_or_else(|| fail("--name is required".into()));
            if state.get(&name).is_some() {
                fail(format!("Conflict. The container name \"/{name}\" is already in use"));
            }
            let image = args.get(args.len().saturating_sub(3)).cloned().unwrap_or_default();
            state[&name] = json!({ "running": true, "image": image, "args": args });
            save(&state_path, &state);
            println!("f4k3c0nta1ner");
        }
        "start" | "stop" | "rm" => {
            let name = args.last().cloned().unwrap_or_default();
            if state.get(&name).is_none() {
                fail(format!("Error: No such container: {name}"));
            }
            match command {
                "start" => state[&name]["running"] = json!(true),
                "stop" => state[&name]["running"] = json!(false),
                _ => {
                    state.as_object_mut().map(|map| map.remove(&name));
                }
            }
            save(&state_path, &state);
            println!("{name}");
        }
        "exec" => {
            // exec [--interactive] [--env K=V] [--workdir DIR] NAME COMMAND...
            let mut index = 1;
            let mut workdir = String::from("/");
            while let Some(arg) = args.get(index) {
                match arg.as_str() {
                    "--interactive" => index += 1,
                    "--env" => index += 2,
                    "--workdir" => {
                        workdir = args.get(index + 1).cloned().unwrap_or_default();
                        index += 2;
                    }
                    _ => break,
                }
            }
            let name = args.get(index).cloned().unwrap_or_default();
            if !state.get(&name).and_then(|container| container["running"].as_bool()).unwrap_or(false) {
                fail(format!("Error response from daemon: container {name} is not running"));
            }
            let rest = &args[index + 1..];
            if rest.len() == 3 && rest[1] == "-lc" {
                println!("ran in {workdir}: {}", rest[2]);
                return;
            }
            // An interactive shell: answer each line until `exit`.
            println!("fake shell in {name}:{workdir}");
            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                let line = line.trim_end_matches('\r');
                if line == "exit" {
                    break;
                }
                println!("sandbox$ {line}");
                let _ = std::io::stdout().flush();
            }
        }
        other => fail(format!("fake engine: unsupported command {other}")),
    }
}
