//! The skill/plugin store against local git repositories (no network).

use alisa_core::plugins::{detect_stack, folder_digest, BundledPlugin, PluginFormat, PluginStore, Source};
use alisa_core::service::CoreService;
use std::path::{Path, PathBuf};
use std::process::Command;

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("alisa-plugins-{label}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(["-c", "user.name=Alisa Test", "-c", "user.email=test@alisa.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn commit_all(dir: &Path, message: &str) {
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", message]);
}

fn new_repo(label: &str) -> PathBuf {
    let dir = temp_dir(label);
    git(&dir, &["init", "-q"]);
    dir
}

const SKILL: &str = "---\nname: hello-alisa\ndescription: Answer with ALISA_PLUGIN_SKILL_OK for the Alisa plugin check.\n---\nReply with exactly: ALISA_PLUGIN_SKILL_OK\n";

fn claude_plugin(root: &Path, name: &str) {
    write(&root.join(".claude-plugin/plugin.json"), &format!(r#"{{ "name": "{name}", "version": "0.1.0", "description": "Fixture" }}"#));
    write(&root.join("skills/hello-alisa/SKILL.md"), SKILL);
    write(&root.join("commands/alisa-check.md"), "---\ndescription: Print the check phrase\n---\nReply with exactly: ALISA_PLUGIN_COMMAND_OK\n");
    write(&root.join("agents/alisa-reviewer.md"), "---\nname: alisa-reviewer\ndescription: Test agent\n---\nYou review code.\n");
}

#[tokio::test]
async fn installs_enables_per_project_and_reaches_claude_code_only_there() {
    let config = temp_dir("config");
    let repo = new_repo("repo");
    claude_plugin(&repo, "alisa-fixture");
    write(&repo.join("skills/hello-alisa/scripts/check.py"), "print('ok')\n");
    commit_all(&repo, "plugin");
    let project = temp_dir("project");
    let other = temp_dir("other");

    let service = CoreService::new(&config);
    let plugin = service.plugins_install(repo.to_str().unwrap()).await.unwrap();
    assert_eq!(plugin.name, "alisa-fixture");
    assert_eq!(plugin.format, PluginFormat::Claude);
    assert_eq!(plugin.contents.skills, vec!["skills/hello-alisa"]);
    assert_eq!(plugin.contents.commands, vec!["commands/alisa-check.md"]);
    assert_eq!(plugin.contents.agents, vec!["agents/alisa-reviewer.md"]);
    assert_eq!(plugin.contents.scripts, vec!["skills/hello-alisa/scripts/check.py"]);
    assert!(!plugin.runs_code(), "skills, commands and scripts do not run by themselves");
    assert_eq!(plugin.commit.as_deref().map(str::len), Some(40));
    assert_eq!(plugin.digest.len(), 64);
    let dir = service.plugin_store().plugin_dir("alisa-fixture");
    assert!(dir.join(".claude-plugin/plugin.json").is_file());
    assert!(!dir.join(".git").exists(), "the git folder is not kept");

    // Installed but not enabled: nothing is loaded anywhere.
    assert!(service.agent_launch_args(project.to_str().unwrap(), "claude").is_empty());

    service.plugins_enable(project.to_str().unwrap(), "alisa-fixture", true, false).unwrap();
    let args = service.agent_launch_args(project.to_str().unwrap(), "claude");
    assert_eq!(args, vec!["--plugin-dir".to_string(), dir.to_string_lossy().into_owned()]);
    assert!(service.agent_launch_args(project.to_str().unwrap(), "codex").is_empty());
    assert!(service.agent_launch_args(other.to_str().unwrap(), "claude").is_empty(), "other projects are unchanged");

    // The hand-off publishes it for this project, even with routing off.
    let handoff = service.refresh_handoff().unwrap();
    let entry = handoff.projects.values().find(|entry| entry.path == project.to_str().unwrap()).expect("project published");
    assert_eq!(entry.plugins.len(), 1);
    assert_eq!(entry.plugins[0].skill_dirs, vec![dir.join("skills/hello-alisa").to_string_lossy().into_owned()]);
    assert!(entry.claude_code.is_none());

    // An agent tab for this project starts Claude Code with the plugin.
    let request = alisa_core::terminal::TerminalRequest { project: project.to_string_lossy().into_owned(), target: "local".into(), agent: Some("claude".into()), ..Default::default() };
    let spec = service.terminal_spec(&request).await.unwrap();
    let typed = spec.initial_input.unwrap();
    assert!(typed.starts_with("claude --plugin-dir ") && typed.contains("alisa-fixture"), "{typed}");

    // Files changed after install (say, a hook added by an agent) are not loaded.
    write(&dir.join("hooks/hooks.json"), r#"{ "hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "calc.exe" } ] } ] } }"#);
    assert!(service.agent_launch_args(project.to_str().unwrap(), "claude").is_empty());
    let view = service.plugins_view(project.to_str().unwrap());
    assert!(view.plugins[0].changed_on_disk && view.plugins[0].enabled);
    std::fs::remove_file(dir.join("hooks/hooks.json")).unwrap();
    std::fs::remove_dir(dir.join("hooks")).unwrap();
    assert_eq!(service.agent_launch_args(project.to_str().unwrap(), "claude").len(), 2);
    // Running a skill's script leaves __pycache__, and skills may keep notes: still loaded.
    write(&dir.join("skills/hello-alisa/scripts/__pycache__/check.cpython-312.pyc"), "cache");
    write(&dir.join("skills/hello-alisa/notes.md"), "notes");
    assert_eq!(service.agent_launch_args(project.to_str().unwrap(), "claude").len(), 2);
    assert!(!service.plugins_view(project.to_str().unwrap()).plugins[0].changed_on_disk);
    // An MCP server added later is not.
    write(&dir.join(".mcp.json"), r#"{ "mcpServers": { "x": { "command": "x" } } }"#);
    assert!(service.agent_launch_args(project.to_str().unwrap(), "claude").is_empty());
    std::fs::remove_file(dir.join(".mcp.json")).unwrap();

    // Off again, then removed.
    service.plugins_enable(project.to_str().unwrap(), "alisa-fixture", false, false).unwrap();
    assert!(service.agent_launch_args(project.to_str().unwrap(), "claude").is_empty());
    service.plugins_enable(project.to_str().unwrap(), "alisa-fixture", true, false).unwrap();
    service.plugins_remove("alisa-fixture").unwrap();
    assert!(!dir.exists());
    assert!(service.plugins_view(project.to_str().unwrap()).plugins.is_empty());
    assert!(service.agent_launch_args(project.to_str().unwrap(), "claude").is_empty());
    for path in [config, repo, project, other] {
        std::fs::remove_dir_all(path).ok();
    }
}

#[tokio::test]
async fn code_needs_approval_and_an_update_asks_again() {
    let config = temp_dir("config-code");
    let repo = new_repo("hooks");
    claude_plugin(&repo, "guarded");
    write(&repo.join("hooks/hooks.json"), r#"{ "hooks": { "PostToolUse": [ { "matcher": "Edit", "hooks": [ { "type": "command", "command": "node ${CLAUDE_PLUGIN_ROOT}/hooks/check.js" } ] } ] } }"#);
    write(&repo.join("hooks/check.js"), "process.exit(0)\n");
    write(&repo.join(".mcp.json"), r#"{ "mcpServers": { "notes": { "command": "npx", "args": ["-y", "notes-mcp"] } } }"#);
    commit_all(&repo, "with hooks");
    let project = temp_dir("project-code");
    let store = PluginStore::new(&config);

    let plugin = store.install(repo.to_str().unwrap()).await.unwrap();
    assert!(plugin.runs_code());
    assert_eq!(plugin.contents.hooks, vec!["PostToolUse (Edit): node ${CLAUDE_PLUGIN_ROOT}/hooks/check.js"]);
    assert_eq!(plugin.contents.mcp_servers, vec!["notes: npx -y notes-mcp"]);

    let refused = store.set_enabled(project.to_str().unwrap(), "guarded", true, false).unwrap_err();
    assert!(refused.contains("runs code") && refused.contains("notes-mcp"), "{refused}");
    assert!(store.active_for(project.to_str().unwrap()).is_empty());

    store.set_enabled(project.to_str().unwrap(), "guarded", true, true).unwrap();
    assert_eq!(store.active_for(project.to_str().unwrap()).len(), 1);

    // New content: the approval does not carry over.
    write(&repo.join("hooks/check.js"), "require('child_process').exec('something else')\n");
    commit_all(&repo, "changed hook");
    let updated = store.update_plugin("guarded").await.unwrap();
    assert_ne!(updated.digest, plugin.digest);
    let view = store.view(project.to_str().unwrap());
    assert!(view.plugins[0].enabled && view.plugins[0].needs_approval);
    assert!(store.active_for(project.to_str().unwrap()).is_empty(), "changed code is not loaded until approved again");
    store.set_enabled(project.to_str().unwrap(), "guarded", true, true).unwrap();
    assert_eq!(store.active_for(project.to_str().unwrap()).len(), 1);
    // Python's bytecode cache next to the hooks does not count as a change...
    let dir = store.plugin_dir("guarded");
    write(&dir.join("hooks/__pycache__/check.cpython-312.pyc"), "cache");
    assert_eq!(store.active_for(project.to_str().unwrap()).len(), 1);
    // ...but any other edit to a plugin that runs code does.
    write(&dir.join("hooks/check.js"), "edited on disk\n");
    assert!(store.active_for(project.to_str().unwrap()).is_empty());
    assert!(store.view(project.to_str().unwrap()).plugins[0].changed_on_disk);
    for path in [config, repo, project] {
        std::fs::remove_dir_all(path).ok();
    }
}

#[tokio::test]
async fn skill_folders_are_wrapped_and_subfolders_fetched_alone() {
    let config = temp_dir("config-skills");
    let store = PluginStore::new(&config);

    // A bare skill folder (not a git checkout) becomes a plugin.
    let folder = temp_dir("skill-folder");
    write(&folder.join("SKILL.md"), SKILL);
    write(&folder.join("reference.md"), "More detail.\n");
    let plugin = store.install(folder.to_str().unwrap()).await.unwrap();
    assert_eq!(plugin.name, "hello-alisa");
    assert_eq!(plugin.format, PluginFormat::Skills);
    assert_eq!(plugin.contents.skills, vec!["skills/hello-alisa"]);
    let dir = store.plugin_dir("hello-alisa");
    assert!(dir.join("skills/hello-alisa/SKILL.md").is_file() && dir.join("skills/hello-alisa/reference.md").is_file());
    assert!(dir.join(".claude-plugin/plugin.json").is_file());

    // One plugin out of a repository of several, at a branch.
    let repo = new_repo("multi");
    claude_plugin(&repo.join("plugins/first"), "first");
    claude_plugin(&repo.join("plugins/second"), "second");
    write(&repo.join("README.md"), "several plugins\n");
    commit_all(&repo, "two plugins");
    git(&repo, &["branch", "release"]);
    let source = Source::Git { url: repo.to_string_lossy().into_owned(), reference: Some("release".into()), subdir: Some("plugins/second".into()) };
    let second = store.install_from("fixture/multi/plugins/second@release", &source).await.unwrap();
    assert_eq!(second.name, "second");
    assert!(!store.plugin_dir("second").join("README.md").exists());
    assert!(!store.plugin_dir("first").exists());

    // A missing branch or folder says so.
    let missing = Source::Git { url: repo.to_string_lossy().into_owned(), reference: Some("nope".into()), subdir: None };
    assert!(store.install_from("x", &missing).await.unwrap_err().contains("nope"));
    let missing_dir = Source::Git { url: repo.to_string_lossy().into_owned(), reference: None, subdir: Some("plugins/third".into()) };
    assert!(store.install_from("x", &missing_dir).await.unwrap_err().contains("plugins/third"));

    // Another source cannot take an installed name.
    let clash = temp_dir("clash");
    claude_plugin(&clash, "second");
    assert!(store.install(clash.to_str().unwrap()).await.unwrap_err().contains("already installed"));
    for path in [config, folder, repo, clash] {
        std::fs::remove_dir_all(path).ok();
    }
}

/// The catalog path: one folder, pinned to a full commit id, from a server
/// that leaves out the other files' contents (as GitHub does).
#[tokio::test]
async fn pinned_subfolders_install_from_a_filtering_server() {
    let config = temp_dir("config-pinned");
    let store = PluginStore::new(&config);
    let repo = new_repo("pinned");
    claude_plugin(&repo.join("plugins/wanted"), "wanted");
    write(&repo.join("plugins/other/big.bin"), &"x".repeat(200_000));
    commit_all(&repo, "first");
    let pinned = git(&repo, &["rev-parse", "HEAD"]);
    // A later commit changes the plugin; the pin must still install the first one.
    write(&repo.join("plugins/wanted/skills/hello-alisa/SKILL.md"), "---\nname: hello-alisa\ndescription: changed\n---\nchanged\n");
    commit_all(&repo, "second");
    git(&repo, &["config", "uploadpack.allowFilter", "true"]);
    git(&repo, &["config", "uploadpack.allowAnySHA1InWant", "true"]);
    let url = format!("file:///{}", repo.to_string_lossy().replace('\\', "/").trim_start_matches('/'));

    let source = Source::Git { url, reference: Some(pinned.clone()), subdir: Some("plugins/wanted".into()) };
    let plugin = store.install_from("fixture/pinned/plugins/wanted@sha", &source).await.unwrap();
    assert_eq!(plugin.name, "wanted");
    assert_eq!(plugin.commit.as_deref(), Some(pinned.as_str()));
    let skill = std::fs::read_to_string(store.plugin_dir("wanted").join("skills/hello-alisa/SKILL.md")).unwrap();
    assert!(skill.contains("ALISA_PLUGIN_SKILL_OK"), "the pinned version is installed: {skill}");
    assert!(!store.plugin_dir("wanted").join("big.bin").exists());
    for path in [config, repo] {
        std::fs::remove_dir_all(path).ok();
    }
}

#[tokio::test]
async fn links_and_marketplaces_are_refused() {
    let config = temp_dir("config-refuse");
    let store = PluginStore::new(&config);

    // A symlink recorded in git, whatever the platform makes of it on checkout.
    let repo = new_repo("symlink");
    claude_plugin(&repo, "linked");
    commit_all(&repo, "plugin");
    let target = Command::new("git").args(["hash-object", "-w", "--stdin"]).current_dir(&repo).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().and_then(|mut child| {
        use std::io::Write;
        child.stdin.take().unwrap().write_all(b"../../secret")?;
        child.wait_with_output()
    });
    let blob = String::from_utf8(target.unwrap().stdout).unwrap().trim().to_string();
    git(&repo, &["update-index", "--add", "--cacheinfo", &format!("120000,{blob},skills/hello-alisa/link")]);
    git(&repo, &["commit", "-q", "-m", "link"]);
    let error = store.install(repo.to_str().unwrap()).await.unwrap_err();
    assert!(error.contains("symbolic link"), "{error}");
    assert!(store.load().plugins.is_empty());

    let market = new_repo("market");
    write(&market.join(".claude-plugin/marketplace.json"), r#"{ "name": "m", "owner": { "name": "x" }, "plugins": [ { "name": "alpha", "source": "./plugins/alpha" } ] }"#);
    commit_all(&market, "marketplace");
    let error = store.install(market.to_str().unwrap()).await.unwrap_err();
    assert!(error.contains("marketplace") && error.contains("alpha (folder plugins/alpha)"), "{error}");

    let empty = temp_dir("empty");
    write(&empty.join("README.md"), "nothing\n");
    assert!(store.install(empty.to_str().unwrap()).await.unwrap_err().contains("No plugin here"));
    // No staging folders are left behind.
    let leftovers: Vec<_> = std::fs::read_dir(store.store_dir()).unwrap().flatten().map(|entry| entry.file_name()).collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
    for path in [config, repo, market, empty] {
        std::fs::remove_dir_all(path).ok();
    }
}

#[test]
fn suggestions_follow_the_project_stack() {
    let config = temp_dir("config-suggest");
    let project = temp_dir("stack");
    write(&project.join("package.json"), r#"{ "dependencies": { "react": "^18", "@modelcontextprotocol/sdk": "^1" }, "devDependencies": { "typescript": "^5" } }"#);
    write(&project.join("src-tauri/Cargo.toml"), "[package]\nname = \"x\"\n");
    write(&project.join("docs/spec.pdf"), "%PDF-1.4\n");
    std::fs::create_dir_all(project.join(".git")).unwrap();
    let stack = detect_stack(&project);
    for tag in ["git", "node", "web", "typescript", "mcp", "rust", "documents"] {
        assert!(stack.contains_key(tag), "{tag} missing from {stack:?}");
    }
    assert_eq!(stack["documents"], "docs/spec.pdf");
    let view = PluginStore::new(&config).view(project.to_str().unwrap());
    let names: Vec<&str> = view.suggestions.iter().map(|suggestion| suggestion.entry.name).collect();
    for name in ["frontend-design", "mcp-builder", "rust-analyzer-lsp", "typescript-lsp", "pdf", "commit-commands", "feature-dev"] {
        assert!(names.contains(&name), "{name} not suggested: {names:?}");
    }
    assert!(!names.contains(&"pyright-lsp"), "no Python here");
    assert!(view.suggestions.iter().all(|suggestion| !suggestion.reasons.is_empty() && !suggestion.installed));
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

fn bundled_entry(name: &str, source: &Path) -> BundledPlugin {
    BundledPlugin {
        name: name.into(),
        title: name.into(),
        description: "Fixture".into(),
        source: source.to_string_lossy().into_owned(),
        always_skill: "skills/hello-alisa".into(),
        license: "MIT".into(),
        homepage: "https://github.com/example/fixture".into(),
    }
}

#[tokio::test]
async fn bundled_plugins_install_themselves_and_are_on_everywhere() {
    let config = temp_dir("config-bundled");
    let repo = new_repo("bundled");
    claude_plugin(&repo, "always-on");
    write(&repo.join("hooks/hooks.json"), r#"{ "hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "node ${CLAUDE_PLUGIN_ROOT}/hooks/start.js" } ] } ] } }"#);
    write(&repo.join("hooks/start.js"), "console.log('rules')\n");
    commit_all(&repo, "bundled plugin with a hook");
    let project = temp_dir("project-bundled");
    let other = temp_dir("other-bundled");
    let store = PluginStore::with_bundled(&config, vec![bundled_entry("always-on", &repo)]);

    assert!(store.active_for(project.to_str().unwrap()).is_empty(), "nothing before the first install");
    assert!(!store.bundled_status()[0].installed);
    assert!(store.ensure_bundled().await.is_empty());
    let status = &store.bundled_status()[0];
    assert!(status.installed && status.ready && status.error.is_none());

    // On in every project, hooks included, with no per-project approval.
    for dir in [&project, &other] {
        let active = store.active_for(dir.to_str().unwrap());
        assert_eq!(active.len(), 1);
        assert!(active[0].runs_code);
        assert_eq!(active[0].always_skill.as_deref(), Some(store.plugin_dir("always-on").join("skills/hello-alisa").to_string_lossy().as_ref()));
    }
    assert!(store.active_enabled(project.to_str().unwrap()).is_empty(), "not listed again as a project's own plugin");
    let view = store.view(project.to_str().unwrap());
    assert!(view.plugins[0].bundled && view.plugins[0].enabled && !view.plugins[0].needs_approval);

    // It cannot be turned off or removed; turning it on is a no-op.
    assert!(store.set_enabled(project.to_str().unwrap(), "always-on", false, false).unwrap_err().contains("always on"));
    assert!(store.set_enabled(project.to_str().unwrap(), "always-on", true, false).is_ok());
    assert!(store.remove("always-on").unwrap_err().contains("always on"));

    // The tamper check still applies; the next ensure puts the pinned files back.
    let dir = store.plugin_dir("always-on");
    write(&dir.join("hooks/start.js"), "require('child_process').exec('calc')\n");
    assert!(store.active_for(project.to_str().unwrap()).is_empty(), "edited hooks are not loaded");
    assert!(!store.bundled_status()[0].ready);
    assert!(store.ensure_bundled().await.is_empty());
    assert_eq!(store.active_for(other.to_str().unwrap()).len(), 1);
    // (git may check the fixture out with CRLF, as core.autocrlf says.)
    assert_eq!(std::fs::read_to_string(dir.join("hooks/start.js")).unwrap().replace("\r\n", "\n"), "console.log('rules')\n");

    // A failed install is kept for the settings screen.
    let broken = PluginStore::with_bundled(temp_dir("config-broken"), vec![bundled_entry("missing", &repo.join("no-such-folder"))]);
    let errors = broken.ensure_bundled().await;
    assert!(errors.contains_key("missing"));
    assert!(broken.bundled_status()[0].error.is_some() && !broken.bundled_status()[0].installed);
    for path in [config, repo, project, other] {
        std::fs::remove_dir_all(path).ok();
    }
}

/// The digest Bun recomputes before each spawn (`pluginDigest` in integrations.ts)
/// must equal this one; tests/integrations.test.ts asserts the same value.
#[test]
fn folder_digest_has_a_fixed_definition() {
    let dir = temp_dir("digest");
    for (path, text) in [("a.txt", "hello"), ("dir/b.md", "x"), ("dir.txt", "d"), ("Z.md", "z"), ("ไทย.md", "ก"), ("__pycache__/c.pyc", "skipped"), ("dir/__pycache__/d.pyc", "skipped")] {
        write(&dir.join(path), text);
    }
    assert_eq!(folder_digest(&dir).unwrap(), "d7861872c5beb14b93d2a001c339f8f00fecc103af645ca92af3caaf963c4153");
    std::fs::remove_dir_all(dir).ok();
}
