//! Environment for Claude Code processes that Alisa starts for one project.
//!
//! Scoping is the whole point: these variables are applied **only** to child
//! processes Alisa spawns (its CLI agent runs, its integrated terminal, and the
//! "Open Claude Code" window). Nothing is written to `~/.claude/settings.json`,
//! a project's `.claude/` folder, the registry or the user's shell profile, so a
//! `claude` started anywhere else keeps talking to Anthropic as before.
//!
//! Variable names were checked against the installed Claude Code 2.1.x binary.

use crate::anthropic::ModelRoute;
use crate::config::{BridgeMode, ClaudeCodeSettings, ProviderProfile};
use std::collections::BTreeMap;

/// Variables removed from the child's environment so a real Anthropic key from
/// the user's shell can never be sent to the gateway (or win over the bridge
/// token).
pub const UNSET_FOR_CLAUDE: &[&str] = &["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

/// What a Claude Code process should talk to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeTarget {
    pub base_url: String,
    pub token: String,
    pub route: ModelRoute,
}

/// The model routes for a project: explicit settings first, then the provider's
/// own default model.
pub fn route_for(settings: &ClaudeCodeSettings, provider: &ProviderProfile) -> ModelRoute {
    let main = if settings.model.trim().is_empty() { provider.model.trim().to_string() } else { settings.model.trim().to_string() };
    ModelRoute::new(main, settings.small_model.trim().to_string())
}

/// Claude Code appends `/v1/messages` itself, so a gateway URL that already ends
/// in `/v1` must lose it.
pub fn anthropic_base_url(provider_base_url: &str) -> String {
    let trimmed = provider_base_url.trim().trim_end_matches('/');
    trimmed.strip_suffix("/v1").unwrap_or(trimmed).to_string()
}

/// Decide where Claude Code should send requests.
///
/// * `Translate` points it at Alisa's loopback bridge with a per-project token.
/// * `Direct` points it straight at the provider, which must speak Anthropic.
pub fn target_for(
    settings: &ClaudeCodeSettings,
    provider: &ProviderProfile,
    bridge_url: Option<&str>,
    bridge_token: &str,
) -> Result<ClaudeTarget, String> {
    let route = route_for(settings, provider);
    if route.main.is_empty() {
        return Err("Choose a model route for Claude Code (or set one on the provider)".into());
    }
    match settings.mode {
        BridgeMode::Translate => {
            let url = bridge_url.ok_or("The Alisa bridge is not running, so Claude Code cannot be routed yet")?;
            Ok(ClaudeTarget { base_url: url.trim_end_matches('/').to_string(), token: bridge_token.to_string(), route })
        }
        BridgeMode::Direct => {
            if provider.base_url.trim().is_empty() {
                return Err("The selected provider has no base URL".into());
            }
            Ok(ClaudeTarget { base_url: anthropic_base_url(&provider.base_url), token: provider.api_key.clone(), route })
        }
    }
}

/// The variables to set on a Claude Code child process.
pub fn claude_code_env(target: &ClaudeTarget, settings: &ClaudeCodeSettings) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    env.insert("ANTHROPIC_BASE_URL".into(), target.base_url.clone());
    // `ANTHROPIC_AUTH_TOKEN` is sent as `Authorization: Bearer …`, which is what
    // OpenAI-style gateways and the bridge both expect.
    env.insert("ANTHROPIC_AUTH_TOKEN".into(), if target.token.is_empty() { "alisa".into() } else { target.token.clone() });
    env.insert("ANTHROPIC_MODEL".into(), target.route.main.clone());
    env.insert("ANTHROPIC_DEFAULT_OPUS_MODEL".into(), target.route.main.clone());
    env.insert("ANTHROPIC_DEFAULT_SONNET_MODEL".into(), target.route.main.clone());
    env.insert("ANTHROPIC_DEFAULT_HAIKU_MODEL".into(), target.route.small.clone());
    env.insert("ANTHROPIC_SMALL_FAST_MODEL".into(), target.route.small.clone());
    env.insert("CLAUDE_CODE_SUBAGENT_MODEL".into(), target.route.main.clone());
    if settings.disable_nonessential_traffic {
        env.insert("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into());
    }
    // Experimental `anthropic-beta` features are what Anthropic-compatible
    // gateways most often reject. (The translate bridge ignores them anyway.)
    env.insert("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS".into(), "1".into());
    // Lets scripts and the user see that this shell is routed by Alisa.
    env.insert("ALISA_CLAUDE_BRIDGE".into(), match settings.mode {
        BridgeMode::Translate => "translate".into(),
        BridgeMode::Direct => "direct".into(),
    });
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider() -> ProviderProfile {
        ProviderProfile {
            id: "omniroute".into(),
            name: "OmniRoute".into(),
            base_url: "http://127.0.0.1:10009/v1/".into(),
            api_key: "sk-omni".into(),
            model: "auto/best-coding".into(),
        }
    }

    #[test]
    fn translate_mode_targets_the_bridge_with_its_token() {
        let settings = ClaudeCodeSettings { enabled: true, small_model: "auto/fast".into(), ..Default::default() };
        let target = target_for(&settings, &provider(), Some("http://127.0.0.1:41000/"), "tok").unwrap();
        assert_eq!(target.base_url, "http://127.0.0.1:41000");
        assert_eq!(target.token, "tok");
        let env = claude_code_env(&target, &settings);
        assert_eq!(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:41000");
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "tok");
        assert_eq!(env["ANTHROPIC_MODEL"], "auto/best-coding");
        assert_eq!(env["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "auto/fast");
        assert_eq!(env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
        assert_eq!(env["ALISA_CLAUDE_BRIDGE"], "translate");
        assert!(!env.contains_key("ANTHROPIC_API_KEY"));
    }

    #[test]
    fn translate_mode_needs_a_running_bridge() {
        let settings = ClaudeCodeSettings { enabled: true, ..Default::default() };
        assert!(target_for(&settings, &provider(), None, "tok").is_err());
    }

    #[test]
    fn direct_mode_strips_v1_and_uses_the_provider_key() {
        let settings = ClaudeCodeSettings { enabled: true, mode: BridgeMode::Direct, model: "claude-via-omni".into(), ..Default::default() };
        let target = target_for(&settings, &provider(), None, "unused").unwrap();
        assert_eq!(target.base_url, "http://127.0.0.1:10009");
        assert_eq!(target.token, "sk-omni");
        assert_eq!(target.route.main, "claude-via-omni");
        assert_eq!(target.route.small, "claude-via-omni");
        assert_eq!(anthropic_base_url("https://gw.example.com/api"), "https://gw.example.com/api");
    }

    #[test]
    fn a_route_is_required() {
        let mut empty = provider();
        empty.model = String::new();
        let settings = ClaudeCodeSettings { enabled: true, ..Default::default() };
        assert!(target_for(&settings, &empty, Some("http://x"), "t").is_err());
    }
}
