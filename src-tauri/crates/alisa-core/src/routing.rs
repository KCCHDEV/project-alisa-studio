//! Codex and OpenCode through one OpenAI-compatible gateway (OmniRoute by
//! default), for the processes Alisa starts only.
//!
//! Nothing is written to `~/.codex/config.toml`, `~/.config/opencode` or any
//! other file: Codex gets `-c` overrides on its command line and OpenCode gets
//! `OPENCODE_CONFIG_CONTENT`, both read once at start by that one process. The
//! key travels only in the child's environment (`OMNIROUTE_API_KEY`), never on
//! a command line or in a banner.
//!
//! * Codex: `-c key=value` values that are not valid TOML are taken as plain
//!   strings (`codex-rs/utils/cli/src/config_override.rs`), so none of these
//!   needs quotes, which PowerShell would strip. The provider uses the
//!   Responses API (`wire_api = "responses"`), which OmniRoute serves at
//!   `/v1/responses`; Codex no longer supports `chat`.
//! * OpenCode: the inline config layer ranks above the user's own files and
//!   accepts the documented `provider` / `npm` / `options` shape with
//!   `{env:NAME}` substitution; model ids are `provider/model`, split at the
//!   first slash, so `alisa/auto/best-coding` works.

use serde_json::json;
use std::collections::BTreeMap;

/// The child's variable holding the gateway key (OmniRoute's documented name).
pub const KEY_VAR: &str = "OMNIROUTE_API_KEY";
/// Codex insists the variable exists; a gateway without auth ignores this value.
const NO_KEY: &str = "alisa-local";
/// Provider id inside Codex and OpenCode. Not `openai`, `ollama` or `lmstudio`,
/// which Codex reserves, and not `omniroute`, so a user's own entry of that
/// name is left alone.
pub const PROVIDER_ID: &str = "alisa";

/// Where the agents go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gateway {
    /// Alisa's provider profile id.
    pub id: String,
    pub name: String,
    /// OpenAI-compatible base URL, ending in `/v1` for OmniRoute.
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub small_model: String,
}

/// Model ids must survive a command line unquoted (Windows npm shims hand the
/// arguments to cmd.exe again) and look like ids.
pub fn validate_names(model: &str, small_model: &str) -> Result<(), String> {
    for value in [model, small_model] {
        if value.len() > 200 || !value.chars().all(|c| c.is_ascii_alphanumeric() || "._:/@+-".contains(c)) {
            return Err(format!("{value:?} is not a model id (letters, digits and . _ : / @ + - only)"));
        }
    }
    Ok(())
}

impl Gateway {
    pub fn check(&self) -> Result<(), String> {
        let url = self.base_url.trim();
        let scheme_ok = url.starts_with("http://") || url.starts_with("https://");
        if !scheme_ok || url.len() > 300 || !url.chars().all(|c| c.is_ascii_alphanumeric() || ":/._-[]~".contains(c)) {
            return Err(format!("{} cannot be passed to agents (use a plain http(s)://host:port/v1 URL)", self.base_url));
        }
        if self.model.trim().is_empty() {
            return Err("Choose a model for agents (or set one on the provider)".into());
        }
        validate_names(&self.model, &self.small_model)
    }

    fn url(&self) -> String {
        self.base_url.trim().trim_end_matches('/').to_string()
    }

    fn small(&self) -> &str {
        if self.small_model.trim().is_empty() { self.model.trim() } else { self.small_model.trim() }
    }

    /// Variables every routed agent process gets.
    pub fn env(&self) -> BTreeMap<String, String> {
        let key = if self.api_key.trim().is_empty() { NO_KEY.to_string() } else { self.api_key.trim().to_string() };
        BTreeMap::from([(KEY_VAR.to_string(), key)])
    }

    /// `-c` overrides that point Codex at the gateway, before any other argument.
    pub fn codex_args(&self) -> Vec<String> {
        let provider = |field: &str, value: &str| format!("model_providers.{PROVIDER_ID}.{field}={value}");
        [
            format!("model_provider={PROVIDER_ID}"),
            provider("name", "Alisa"),
            provider("base_url", &self.url()),
            provider("env_key", KEY_VAR),
            provider("wire_api", "responses"),
            provider("requires_openai_auth", "false"),
            format!("model={}", self.model.trim()),
        ]
        .into_iter()
        .flat_map(|value| ["-c".to_string(), value])
        .collect()
    }

    /// `OPENCODE_CONFIG_CONTENT` for OpenCode.
    pub fn opencode_config(&self) -> String {
        let mut models = serde_json::Map::new();
        for id in [self.model.trim(), self.small()] {
            models.insert(id.to_string(), json!({ "name": id }));
        }
        json!({
            "$schema": "https://opencode.ai/config.json",
            "provider": {
                PROVIDER_ID: {
                    "npm": "@ai-sdk/openai-compatible",
                    "name": format!("{} (Alisa)", self.name),
                    "options": { "baseURL": self.url(), "apiKey": format!("{{env:{KEY_VAR}}}") },
                    "models": models,
                }
            },
            "model": format!("{PROVIDER_ID}/{}", self.model.trim()),
            "small_model": format!("{PROVIDER_ID}/{}", self.small()),
        })
        .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gateway() -> Gateway {
        Gateway { id: "omniroute".into(), name: "OmniRoute".into(), base_url: "http://localhost:20128/v1/".into(), api_key: "sk-test".into(), model: "auto/best-coding".into(), small_model: String::new() }
    }

    #[test]
    fn codex_gets_plain_overrides_and_no_key() {
        let args = gateway().codex_args();
        assert_eq!(args.iter().filter(|arg| *arg == "-c").count(), 7);
        assert!(args.contains(&"model_provider=alisa".to_string()));
        assert!(args.contains(&"model_providers.alisa.base_url=http://localhost:20128/v1".to_string()));
        assert!(args.contains(&"model_providers.alisa.env_key=OMNIROUTE_API_KEY".to_string()));
        assert!(args.contains(&"model_providers.alisa.wire_api=responses".to_string()));
        assert!(args.contains(&"model=auto/best-coding".to_string()));
        assert!(!args.iter().any(|arg| arg.contains("sk-test") || arg.contains('"') || arg.contains('\'')));
        assert_eq!(gateway().env()["OMNIROUTE_API_KEY"], "sk-test");
        assert_eq!(Gateway { api_key: String::new(), ..gateway() }.env()["OMNIROUTE_API_KEY"], "alisa-local");
    }

    #[test]
    fn opencode_config_reads_the_key_from_the_environment() {
        let text = gateway().opencode_config();
        assert!(!text.contains("sk-test"));
        let config: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(config["model"], "alisa/auto/best-coding");
        assert_eq!(config["small_model"], "alisa/auto/best-coding");
        let provider = &config["provider"]["alisa"];
        assert_eq!(provider["npm"], "@ai-sdk/openai-compatible");
        assert_eq!(provider["options"]["baseURL"], "http://localhost:20128/v1");
        assert_eq!(provider["options"]["apiKey"], "{env:OMNIROUTE_API_KEY}");
        assert!(provider["models"]["auto/best-coding"].is_object());
    }

    #[test]
    fn unsafe_values_are_refused() {
        assert!(gateway().check().is_ok());
        for url in ["ftp://x/v1", "http://x/v1?a=1&b=2", "http://x/v1 \"", "http://x/%41"] {
            assert!(Gateway { base_url: url.into(), ..gateway() }.check().is_err(), "{url}");
        }
        for model in ["", "a b", "x&y", "m\"", "50%"] {
            assert!(Gateway { model: model.into(), ..gateway() }.check().is_err(), "{model}");
        }
    }
}
