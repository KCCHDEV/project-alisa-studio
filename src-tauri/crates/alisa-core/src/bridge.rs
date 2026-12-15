//! The Claude Code bridge: a loopback HTTP server that speaks the Anthropic
//! Messages API to Claude Code and the OpenAI Chat Completions API to the
//! configured provider (OmniRoute by default).
//!
//! * Bound to 127.0.0.1 on a random port, so nothing else on the network sees it.
//! * Every request must carry a per-project token. The token decides which
//!   project's settings (provider and model routes) apply.
//! * The provider's real API key never leaves this process.

use crate::anthropic::{
    anthropic_error, estimate_tokens, from_openai_response, to_openai_request, upstream_error_message, ModelRoute, SseEvent,
    SseLineParser, StreamTranslator,
};
use crate::usage::{UsageEvent, UsageLog};
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

/// Where one project's Claude Code traffic goes.
#[derive(Debug, Clone)]
pub struct Upstream {
    pub provider_name: String,
    /// OpenAI-compatible base URL, e.g. `http://127.0.0.1:10009/v1`.
    pub base_url: String,
    pub api_key: String,
    pub route: ModelRoute,
}

/// Looks up the upstream for a project key. Called on every request, so a
/// provider or model change in Alisa applies to the very next Claude Code turn.
pub type UpstreamResolver = Arc<dyn Fn(&str) -> Result<Upstream, String> + Send + Sync>;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStats {
    pub requests: u64,
    pub streamed: u64,
    pub errors: u64,
    pub last_model: Option<String>,
    pub last_provider: Option<String>,
    pub last_error: Option<String>,
    pub last_request_at: Option<u64>,
}

pub struct BridgeState {
    tokens: RwLock<HashMap<String, String>>,
    resolver: UpstreamResolver,
    client: reqwest::Client,
    stats: Mutex<BridgeStats>,
    /// Give up on an upstream stream that has been silent this long.
    stall_timeout: Duration,
    /// Where each turn's token counts go, when the app keeps them.
    usage: RwLock<Option<Arc<UsageLog>>>,
}

impl BridgeState {
    pub fn new(resolver: UpstreamResolver) -> Arc<Self> {
        Self::with_stall_timeout(resolver, Duration::from_secs(300))
    }

    pub fn with_stall_timeout(resolver: UpstreamResolver, stall_timeout: Duration) -> Arc<Self> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .expect("HTTP client");
        Arc::new(Self {
            tokens: RwLock::new(HashMap::new()),
            resolver,
            client,
            stats: Mutex::new(BridgeStats::default()),
            stall_timeout,
            usage: RwLock::new(None),
        })
    }

    /// Record every turn's token counts in this log from now on.
    pub fn set_usage_log(&self, log: Arc<UsageLog>) {
        if let Ok(mut slot) = self.usage.write() {
            *slot = Some(log);
        }
    }

    fn record_usage(&self, project: &str, event: UsageEvent) {
        let log = self.usage.read().ok().and_then(|slot| slot.clone());
        if let Some(log) = log {
            log.record(project, event);
        }
    }

    /// Replace the token → project map.
    pub fn set_tokens(&self, tokens: HashMap<String, String>) {
        if let Ok(mut current) = self.tokens.write() {
            *current = tokens;
        }
    }

    pub fn stats(&self) -> BridgeStats {
        self.stats.lock().map(|stats| stats.clone()).unwrap_or_default()
    }

    fn authorize(&self, headers: &HeaderMap) -> Option<String> {
        let mut presented: Vec<&str> = Vec::new();
        if let Some(value) = headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()) {
            if let Some(token) = value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer ")) {
                presented.push(token.trim());
            }
        }
        if let Some(value) = headers.get("x-api-key").and_then(|value| value.to_str().ok()) {
            presented.push(value.trim());
        }
        let tokens = self.tokens.read().ok()?;
        for candidate in presented {
            for (token, project) in tokens.iter() {
                if constant_time_eq(candidate.as_bytes(), token.as_bytes()) {
                    return Some(project.clone());
                }
            }
        }
        None
    }

    fn record(&self, update: impl FnOnce(&mut BridgeStats)) {
        if let Ok(mut stats) = self.stats.lock() {
            update(&mut stats);
        }
    }

    fn record_error(&self, message: &str) {
        self.record(|stats| {
            stats.errors += 1;
            stats.last_error = Some(message.chars().take(400).collect());
        });
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn error_response(status: u16, message: impl Into<String>) -> Response {
    let code = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    (code, Json(anthropic_error(status, message))).into_response()
}

pub fn router(state: Arc<BridgeState>) -> Router {
    Router::new()
        .route("/", get(health))
        .route("/health", get(health))
        .route("/v1/messages", post(messages))
        .route("/v1/messages/count_tokens", post(count_tokens))
        .route("/v1/models", get(models))
        .fallback(not_found)
        // Long Claude Code sessions with screenshots exceed axum's 2 MB default.
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "service": "alisa-claude-bridge", "version": env!("CARGO_PKG_VERSION") }))
}

async fn not_found() -> Response {
    error_response(404, "The Alisa bridge implements /v1/messages, /v1/messages/count_tokens and /v1/models only")
}

async fn count_tokens(State(state): State<Arc<BridgeState>>, headers: HeaderMap, body: Bytes) -> Response {
    if state.authorize(&headers).is_none() {
        return error_response(401, "Invalid Alisa bridge token");
    }
    match serde_json::from_slice::<Value>(&body) {
        Ok(request) => Json(json!({ "input_tokens": estimate_tokens(&request) })).into_response(),
        Err(error) => error_response(400, format!("Request body is not valid JSON: {error}")),
    }
}

async fn models(State(state): State<Arc<BridgeState>>, headers: HeaderMap) -> Response {
    let Some(project) = state.authorize(&headers) else {
        return error_response(401, "Invalid Alisa bridge token");
    };
    match (state.resolver)(&project) {
        Ok(upstream) => {
            let mut ids = vec![upstream.route.main.clone()];
            if upstream.route.small != upstream.route.main {
                ids.push(upstream.route.small.clone());
            }
            let data: Vec<Value> = ids
                .iter()
                .map(|id| json!({ "type": "model", "id": id, "display_name": format!("{id} via {}", upstream.provider_name), "created_at": "2025-01-01T00:00:00Z" }))
                .collect();
            Json(json!({ "data": data, "has_more": false, "first_id": ids.first(), "last_id": ids.last() })).into_response()
        }
        Err(error) => error_response(503, error),
    }
}

async fn messages(State(state): State<Arc<BridgeState>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(project) = state.authorize(&headers) else {
        return error_response(401, "Invalid Alisa bridge token. Start Claude Code from Alisa so it receives this project's token.");
    };
    let started_at = Instant::now();
    let request: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => return error_response(400, format!("Request body is not valid JSON: {error}")),
    };
    let requested_model = request.get("model").and_then(Value::as_str).unwrap_or_default().to_string();
    let input_estimate = estimate_tokens(&request);
    // A turn that fails before the provider answers still counts, without tokens.
    let failed = |model: &str, status: u16, error: &str, streamed: bool| UsageEvent {
        at: crate::config::now_ms(),
        model: model.to_string(),
        input_tokens: 0,
        output_tokens: 0,
        latency_ms: started_at.elapsed().as_millis() as u64,
        status,
        streamed,
        estimated: false,
        error: Some(error.to_string()),
    };
    let upstream = match (state.resolver)(&project) {
        Ok(upstream) => upstream,
        Err(error) => {
            state.record_error(&error);
            state.record_usage(&project, failed(&requested_model, 503, &error, false));
            return error_response(503, error);
        }
    };
    let openai = match to_openai_request(&request, &upstream.route) {
        Ok(value) => value,
        Err(error) => {
            state.record_usage(&project, failed(&requested_model, 400, &error.0, false));
            return error_response(400, error.0);
        }
    };
    let display_model = request.get("model").and_then(Value::as_str).filter(|model| !model.is_empty()).unwrap_or(&upstream.route.main).to_string();
    let routed_model = openai.get("model").and_then(Value::as_str).unwrap_or_default().to_string();
    let streaming = openai.get("stream").and_then(Value::as_bool) == Some(true);
    state.record(|stats| {
        stats.requests += 1;
        if streaming {
            stats.streamed += 1;
        }
        stats.last_model = Some(routed_model.clone());
        stats.last_provider = Some(upstream.provider_name.clone());
        stats.last_request_at = Some(crate::config::now_ms());
    });

    let url = format!("{}/chat/completions", upstream.base_url.trim_end_matches('/'));
    let mut builder = state
        .client
        .post(&url)
        .header(header::ACCEPT, if streaming { "text/event-stream" } else { "application/json" })
        .json(&openai);
    if !upstream.api_key.is_empty() {
        builder = builder.bearer_auth(&upstream.api_key);
    }
    let response = match builder.send().await {
        Ok(response) => response,
        Err(error) => {
            let message = format!("Cannot reach {} at {url}: {error}", upstream.provider_name);
            state.record_error(&message);
            state.record_usage(&project, failed(&routed_model, 502, &message, streaming));
            return error_response(502, message);
        }
    };
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        let message = format!("{} returned HTTP {} for model `{routed_model}`: {}", upstream.provider_name, status.as_u16(), upstream_error_message(&text));
        state.record_error(&message);
        state.record_usage(&project, failed(&routed_model, status.as_u16(), &message, streaming));
        return error_response(status.as_u16(), message);
    }

    let is_event_stream = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));

    if !streaming {
        return match response.json::<Value>().await {
            Ok(value) => {
                let prompt = value.pointer("/usage/prompt_tokens").and_then(Value::as_u64);
                let completion = value.pointer("/usage/completion_tokens").and_then(Value::as_u64);
                let reply = from_openai_response(&value, &display_model);
                state.record_usage(
                    &project,
                    UsageEvent {
                        at: crate::config::now_ms(),
                        model: routed_model.clone(),
                        input_tokens: prompt.unwrap_or(input_estimate),
                        output_tokens: completion.or_else(|| reply.pointer("/usage/output_tokens").and_then(Value::as_u64)).unwrap_or(0),
                        latency_ms: started_at.elapsed().as_millis() as u64,
                        status: 200,
                        streamed: false,
                        estimated: prompt.is_none() || completion.is_none(),
                        error: None,
                    },
                );
                Json(reply).into_response()
            }
            Err(error) => {
                let message = format!("{} sent an unreadable response: {error}", upstream.provider_name);
                state.record_error(&message);
                state.record_usage(&project, failed(&routed_model, 502, &message, false));
                error_response(502, message)
            }
        };
    }

    let (sender, receiver) = mpsc::channel::<Bytes>(64);
    let task_state = state.clone();
    let usage_model = routed_model.clone();
    tokio::spawn(async move {
        let mut translator = StreamTranslator::new(display_model, input_estimate);
        let (status, error) = relay_stream(&task_state, &sender, &mut translator, response, is_event_stream).await;
        let (input_tokens, output_tokens, exact) = translator.usage();
        task_state.record_usage(
            &project,
            UsageEvent {
                at: crate::config::now_ms(),
                model: usage_model,
                input_tokens,
                output_tokens,
                latency_ms: started_at.elapsed().as_millis() as u64,
                status,
                streamed: true,
                estimated: !exact,
                error,
            },
        );
    });

    let body = futures_util::stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|chunk| (Ok::<Bytes, std::convert::Infallible>(chunk), receiver))
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-alisa-routed-model", routed_model)
        .body(Body::from_stream(body))
        .unwrap_or_else(|_| error_response(500, "Cannot build the streaming response"))
}

/// Claude Code closed the stream (the user pressed Esc); not a failure.
pub const CLIENT_CLOSED: u16 = 499;

/// Copy the provider's stream to Claude Code. Returns the turn's status and,
/// for a failed one, why.
async fn relay_stream(
    state: &BridgeState,
    sender: &mpsc::Sender<Bytes>,
    translator: &mut StreamTranslator,
    response: reqwest::Response,
    is_event_stream: bool,
) -> (u16, Option<String>) {
    let closed = (CLIENT_CLOSED, Some("Claude Code closed the stream".to_string()));
    if !send_events(sender, translator.start()).await {
        return closed;
    }
    if !is_event_stream {
        // The provider ignored `stream: true` and answered with one JSON
        // document. Replay it as a stream.
        return match response.json::<Value>().await {
            Ok(value) => {
                let mut events = translator.push(&value);
                events.extend(translator.finish());
                send_events(sender, events).await;
                (200, None)
            }
            Err(error) => {
                let message = format!("Unreadable provider response: {error}");
                state.record_error(&message);
                send_events(sender, translator.fail(502, message.clone())).await;
                (502, Some(message))
            }
        };
    }
    let mut parser = SseLineParser::new();
    let mut upstream_stream = response.bytes_stream();
    let started = Instant::now();
    loop {
        let next = tokio::time::timeout(state.stall_timeout, upstream_stream.next()).await;
        let chunk = match next {
            Err(_) => {
                let message = format!("The provider sent nothing for {}s; the turn was stopped", state.stall_timeout.as_secs());
                state.record_error(&message);
                send_events(sender, translator.fail(504, message.clone())).await;
                return (504, Some(message));
            }
            Ok(None) => break,
            Ok(Some(Err(error))) => {
                let message = format!("The provider stream broke after {}s: {error}", started.elapsed().as_secs());
                state.record_error(&message);
                send_events(sender, translator.fail(502, message.clone())).await;
                return (502, Some(message));
            }
            Ok(Some(Ok(chunk))) => chunk,
        };
        for payload in parser.feed(&chunk) {
            match handle_payload(translator, &payload) {
                PayloadOutcome::Events(events) => {
                    if !send_events(sender, events).await {
                        return closed; // Dropping the stream cancels upstream.
                    }
                }
                PayloadOutcome::Done => {
                    send_events(sender, translator.finish()).await;
                    return (200, None);
                }
                PayloadOutcome::Failed(events, message) => {
                    state.record_error(&message);
                    send_events(sender, events).await;
                    return (502, Some(message));
                }
            }
        }
    }
    for payload in parser.finish() {
        if let PayloadOutcome::Events(events) = handle_payload(translator, &payload) {
            if !send_events(sender, events).await {
                return closed;
            }
        }
    }
    send_events(sender, translator.finish()).await;
    (200, None)
}

enum PayloadOutcome {
    Events(Vec<SseEvent>),
    Done,
    Failed(Vec<SseEvent>, String),
}

fn handle_payload(translator: &mut StreamTranslator, payload: &str) -> PayloadOutcome {
    let trimmed = payload.trim();
    if trimmed == "[DONE]" {
        return PayloadOutcome::Done;
    }
    if trimmed.is_empty() {
        return PayloadOutcome::Events(Vec::new());
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(chunk) => {
            if let Some(error) = chunk.get("error").filter(|error| !error.is_null()) {
                let message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| error.to_string());
                let status = error.get("code").and_then(Value::as_u64).filter(|code| (400..600).contains(code)).unwrap_or(502) as u16;
                return PayloadOutcome::Failed(translator.fail(status, message.clone()), message);
            }
            PayloadOutcome::Events(translator.push(&chunk))
        }
        // A garbled line is skipped; the stream usually recovers.
        Err(_) => PayloadOutcome::Events(Vec::new()),
    }
}

async fn send_events(sender: &mpsc::Sender<Bytes>, events: Vec<SseEvent>) -> bool {
    for event in events {
        if sender.send(Bytes::from(event.encode())).await.is_err() {
            return false;
        }
    }
    true
}

/// Bind a loopback listener. Port 0 picks a free port.
pub async fn bind(port: u16) -> std::io::Result<TcpListener> {
    TcpListener::bind(("127.0.0.1", port)).await
}

/// Serve until `shutdown` resolves.
pub async fn serve(listener: TcpListener, state: Arc<BridgeState>, shutdown: impl Future<Output = ()> + Send + 'static) -> std::io::Result<()> {
    axum::serve(listener, router(state)).with_graceful_shutdown(shutdown).await
}

/// Result of a test request sent through the bridge.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub model: String,
    pub reply: String,
    pub error: Option<String>,
}

/// Send a tiny request through a running bridge, exactly as Claude Code would.
pub async fn ping(bridge_url: &str, token: &str, model: &str) -> PingResult {
    let started = Instant::now();
    let client = reqwest::Client::new();
    let request = json!({
        "model": model,
        "max_tokens": 32,
        "messages": [{ "role": "user", "content": "Reply with the single word: pong" }],
    });
    let result = client
        .post(format!("{}/v1/messages", bridge_url.trim_end_matches('/')))
        .bearer_auth(token)
        .timeout(Duration::from_secs(60))
        .json(&request)
        .send()
        .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(response) => {
            let status = response.status();
            let value = response.json::<Value>().await.unwrap_or(Value::Null);
            if status.is_success() {
                let reply = value
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|blocks| blocks.iter().filter_map(|block| block.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(""))
                    .unwrap_or_default();
                PingResult { ok: true, latency_ms, model: model.into(), reply: reply.chars().take(200).collect(), error: None }
            } else {
                let message = value.pointer("/error/message").and_then(Value::as_str).unwrap_or("request failed").to_string();
                PingResult { ok: false, latency_ms, model: model.into(), reply: String::new(), error: Some(format!("HTTP {}: {message}", status.as_u16())) }
            }
        }
        Err(error) => PingResult { ok: false, latency_ms, model: model.into(), reply: String::new(), error: Some(error.to_string()) },
    }
}
