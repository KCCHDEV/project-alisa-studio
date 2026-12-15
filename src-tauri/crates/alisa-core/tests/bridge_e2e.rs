//! End-to-end: Anthropic client → Alisa bridge → mock OpenAI provider.

use alisa_core::config::{project_key, ClaudeCodeSettings, ALISA_CONFIG_FILE};
use alisa_core::service::CoreService;
use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Seen {
    bodies: Vec<Value>,
    auth: Vec<String>,
}

async fn mock_provider(seen: Arc<Mutex<Seen>>) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |headers: HeaderMap, body: Bytes| {
            let seen = seen.clone();
            async move {
                let body: Value = serde_json::from_slice(&body).unwrap();
                {
                    let mut seen = seen.lock().unwrap();
                    seen.auth.push(headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string());
                    seen.bodies.push(body.clone());
                }
                if body["model"] == "broken/route" {
                    return (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": { "message": "quota exhausted" } }))).into_response();
                }
                if body["stream"] == true {
                    let chunks = [
                        json!({ "id": "c1", "choices": [{ "index": 0, "delta": { "role": "assistant", "content": "Hi " } }] }),
                        json!({ "id": "c1", "choices": [{ "index": 0, "delta": { "content": "สวัสดี" } }] }),
                        json!({ "id": "c1", "choices": [{ "index": 0, "delta": { "tool_calls": [{ "index": 0, "id": "call_1", "type": "function", "function": { "name": "Bash", "arguments": "{\"comm" } }] } }] }),
                        json!({ "id": "c1", "choices": [{ "index": 0, "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": "and\":\"ls\"}" } }] } }] }),
                        json!({ "id": "c1", "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }] }),
                        json!({ "id": "c1", "choices": [], "usage": { "prompt_tokens": 40, "completion_tokens": 7 } }),
                    ];
                    let mut text = String::new();
                    for chunk in chunks {
                        text.push_str(&format!("data: {chunk}\n\n"));
                    }
                    text.push_str("data: [DONE]\n\n");
                    return Response::builder().header("content-type", "text/event-stream").body(axum::body::Body::from(text)).unwrap();
                }
                Json(json!({
                    "id": "chatcmpl-1",
                    "choices": [{ "index": 0, "finish_reason": "stop", "message": { "role": "assistant", "content": "pong" } }],
                    "usage": { "prompt_tokens": 12, "completion_tokens": 1 }
                }))
                .into_response()
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}/v1")
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("alisa-e2e-{name}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn claude_code_requests_are_translated_both_ways() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let upstream = mock_provider(seen.clone()).await;
    let config_dir = temp_dir("config");
    let project = temp_dir("project");
    std::fs::write(
        config_dir.join(ALISA_CONFIG_FILE),
        json!({
            "activeProviderId": "omniroute",
            "providers": [{ "id": "omniroute", "name": "OmniRoute", "baseURL": upstream, "apiKey": "sk-real-provider-key", "model": "auto/best-coding" }]
        })
        .to_string(),
    )
    .unwrap();

    let service = CoreService::new(&config_dir);
    let bridge_url = service.start(0).await.unwrap();
    let project_path = project.to_str().unwrap().to_string();
    let mut settings = service.store().project(&project_path);
    settings.claude_code = ClaudeCodeSettings { enabled: true, small_model: "auto/fast".into(), ..Default::default() };
    service.save_project(settings).unwrap();
    let (env, unset) = service.claude_env(&project_path).unwrap();
    assert_eq!(env["ANTHROPIC_BASE_URL"], bridge_url);
    assert!(unset.contains(&"ANTHROPIC_API_KEY".to_string()));
    let token = env["ANTHROPIC_AUTH_TOKEN"].clone();
    let client = reqwest::Client::new();

    // Non-streaming turn, with a Claude model name mapped to the main route.
    let response = client
        .post(format!("{bridge_url}/v1/messages?beta=true"))
        .bearer_auth(&token)
        .json(&json!({ "model": "claude-sonnet-4-5", "max_tokens": 20, "messages": [{ "role": "user", "content": "ping" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let message: Value = response.json().await.unwrap();
    assert_eq!(message["type"], "message");
    assert_eq!(message["content"][0]["text"], "pong");
    assert_eq!(message["stop_reason"], "end_turn");
    assert_eq!(message["usage"]["input_tokens"], 12);
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.bodies[0]["model"], "auto/best-coding");
        assert_eq!(seen.auth[0], "Bearer sk-real-provider-key", "the bridge adds the provider key");
    }

    // Streaming turn through x-api-key auth, a Haiku name mapped to the small route.
    let response = client
        .post(format!("{bridge_url}/v1/messages"))
        .header("x-api-key", &token)
        .json(&json!({ "model": "claude-3-5-haiku-20241022", "max_tokens": 100, "stream": true, "messages": [{ "role": "user", "content": "list files" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.headers()["content-type"].to_str().unwrap().starts_with("text/event-stream"));
    let text = response.text().await.unwrap();
    let events: Vec<Value> = text
        .split("\n\n")
        .filter_map(|block| block.lines().find_map(|line| line.strip_prefix("data: ")))
        .map(|data| serde_json::from_str(data).unwrap())
        .collect();
    let types: Vec<&str> = events.iter().map(|event| event["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        [
            "message_start", "ping", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
            "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"
        ]
    );
    assert_eq!(events[4]["delta"]["text"], "สวัสดี");
    assert_eq!(events[6]["content_block"]["name"], "Bash");
    assert_eq!(events[7]["delta"]["partial_json"], "{\"command\":\"ls\"}");
    assert_eq!(events[9]["delta"]["stop_reason"], "tool_use");
    assert_eq!(events[9]["usage"]["output_tokens"], 7);
    assert_eq!(seen.lock().unwrap().bodies[1]["model"], "auto/fast");

    // Wrong token.
    let response = client
        .post(format!("{bridge_url}/v1/messages"))
        .bearer_auth("not-the-token")
        .json(&json!({ "model": "x", "max_tokens": 1, "messages": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["type"], "authentication_error");

    // Upstream errors keep their status so Claude Code retries 429s itself.
    let response = client
        .post(format!("{bridge_url}/v1/messages"))
        .bearer_auth(&token)
        .json(&json!({ "model": "broken/route", "max_tokens": 1, "messages": [{ "role": "user", "content": "x" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["type"], "rate_limit_error");
    assert!(body["error"]["message"].as_str().unwrap().contains("quota exhausted"));

    // Token counting and the model list.
    let response = client
        .post(format!("{bridge_url}/v1/messages/count_tokens"))
        .bearer_auth(&token)
        .json(&json!({ "model": "x", "messages": [{ "role": "user", "content": "hello there, general kenobi" }] }))
        .send()
        .await
        .unwrap();
    assert!(response.json::<Value>().await.unwrap()["input_tokens"].as_u64().unwrap() > 0);
    let models: Value = client.get(format!("{bridge_url}/v1/models")).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
    assert_eq!(models["data"][0]["id"], "auto/best-coding");
    assert_eq!(models["data"][1]["id"], "auto/fast");

    // The ping used by the settings screen.
    let ping = service.ping(&project_path).await;
    assert!(ping.ok, "{:?}", ping.error);
    assert_eq!(ping.reply, "pong");

    // Every turn was counted for this project: two plain ones, the stream, and
    // the failed one. The wrong-token request belongs to no project.
    let mut usage = service.usage_view(&project_path, 0);
    for _ in 0..60 {
        if usage.today.requests >= 4 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        usage = service.usage_view(&project_path, 0);
    }
    assert_eq!(usage.today.requests, 4, "{usage:?}");
    assert_eq!(usage.today.errors, 1);
    assert_eq!(usage.today.input_tokens, 12 + 40 + 12);
    assert_eq!(usage.today.output_tokens, 1 + 7 + 1);
    let models: Vec<&str> = usage.by_model.iter().map(|model| model.model.as_str()).collect();
    assert!(models.contains(&"auto/best-coding") && models.contains(&"auto/fast"), "{models:?}");
    assert!(usage.recent.iter().any(|turn| turn.streamed && turn.input_tokens == 40 && turn.output_tokens == 7 && !turn.estimated && turn.status == 200));
    let failed = usage.recent.iter().find(|turn| turn.status == 429).expect("the failed turn is listed");
    assert!(failed.error.as_deref().unwrap_or_default().contains("quota exhausted"));
    assert_eq!(usage.daily.last().unwrap().totals.requests, 4);
    // Only counts reach the disk: no prompt text, provider key or bridge token.
    let saved = std::fs::read_to_string(config_dir.join(alisa_core::usage::USAGE_FILE)).unwrap();
    for secret in ["list files", "single word", "sk-real-provider-key", token.as_str()] {
        assert!(!saved.contains(secret), "{secret} was written to the usage log");
    }
    service.usage_clear(&project_path).unwrap();
    assert_eq!(service.usage_view(&project_path, 0).today.requests, 0);

    // Turning routing off revokes the token immediately.
    let mut settings = service.store().project(&project_path);
    settings.claude_code.enabled = false;
    service.save_project(settings).unwrap();
    let response = client
        .post(format!("{bridge_url}/v1/messages"))
        .bearer_auth(&token)
        .json(&json!({ "model": "x", "max_tokens": 1, "messages": [{ "role": "user", "content": "x" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    let status = service.status();
    assert!(status.stats.requests >= 3);
    assert_eq!(project_key(&project_path), project_key(&format!("{project_path}/")));

    service.stop();
    std::fs::remove_dir_all(config_dir).ok();
    std::fs::remove_dir_all(project).ok();
}
