//! Translation between the Anthropic Messages API (what Claude Code speaks) and
//! the OpenAI Chat Completions API (what OmniRoute, OpenRouter, Ollama and most
//! gateways speak).
//!
//! Everything here is pure: JSON in, JSON out. The HTTP side lives in
//! `bridge.rs`, which keeps this module easy to test exhaustively.

use serde_json::{json, Map, Value};

/// Which upstream model a Claude Code request should reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelRoute {
    /// Route for normal turns (Sonnet/Opus class requests).
    pub main: String,
    /// Route for Claude Code's background calls (Haiku class requests).
    pub small: String,
}

impl ModelRoute {
    pub fn new(main: impl Into<String>, small: impl Into<String>) -> Self {
        let main = main.into();
        let small = small.into();
        let small = if small.trim().is_empty() { main.clone() } else { small };
        Self { main, small }
    }

    /// Claude Code names Anthropic models (`claude-sonnet-…`, `claude-3-5-haiku-…`).
    /// Those are mapped onto the configured routes; any other name is assumed to be
    /// a route the user chose on purpose (for example through `ANTHROPIC_MODEL`)
    /// and is passed through untouched.
    pub fn resolve(&self, requested: &str) -> String {
        let requested = requested.trim();
        if requested.is_empty() {
            return self.main.clone();
        }
        let lower = requested.to_ascii_lowercase();
        if lower.starts_with("claude") || lower.starts_with("anthropic/claude") {
            if lower.contains("haiku") {
                return self.small.clone();
            }
            return self.main.clone();
        }
        requested.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslateError(pub String);

impl std::fmt::Display for TranslateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TranslateError {}

fn invalid(message: impl Into<String>) -> TranslateError {
    TranslateError(message.into())
}

/// Flatten Anthropic's `system` (a string or an array of text blocks).
pub fn system_text(system: &Value) -> String {
    match system {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}

fn image_part(block: &Value) -> Option<Value> {
    let source = block.get("source")?;
    match source.get("type").and_then(Value::as_str) {
        Some("base64") => {
            let media = source.get("media_type").and_then(Value::as_str).unwrap_or("image/png");
            let data = source.get("data").and_then(Value::as_str)?;
            Some(json!({ "type": "image_url", "image_url": { "url": format!("data:{media};base64,{data}") } }))
        }
        Some("url") => {
            let url = source.get("url").and_then(Value::as_str)?;
            Some(json!({ "type": "image_url", "image_url": { "url": url } }))
        }
        _ => None,
    }
}

fn document_text(block: &Value) -> String {
    let title = block.get("title").and_then(Value::as_str).unwrap_or("document");
    match block.pointer("/source/type").and_then(Value::as_str) {
        Some("text") => block
            .pointer("/source/data")
            .and_then(Value::as_str)
            .map(|data| format!("[{title}]\n{data}"))
            .unwrap_or_default(),
        _ => format!("[{title}: binary document omitted by the Alisa bridge]"),
    }
}

/// Text of a `tool_result` block, plus any images it carried.
fn tool_result_content(block: &Value) -> (String, Vec<Value>) {
    let mut text = String::new();
    let mut images = Vec::new();
    match block.get("content") {
        Some(Value::String(value)) => text.push_str(value),
        Some(Value::Array(parts)) => {
            for part in parts {
                match part.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if !text.is_empty() {
                            text.push('\n');
                        }
                        text.push_str(part.get("text").and_then(Value::as_str).unwrap_or(""));
                    }
                    Some("image") => {
                        if let Some(image) = image_part(part) {
                            images.push(image);
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    if block.get("is_error").and_then(Value::as_bool) == Some(true) {
        text = format!("Error: {text}");
    }
    if text.is_empty() {
        text = if images.is_empty() { "(no output)".into() } else { "(see attached image)".into() };
    }
    (text, images)
}

fn push_user(messages: &mut Vec<Value>, content: &Value) -> Result<(), TranslateError> {
    match content {
        Value::String(text) => {
            messages.push(json!({ "role": "user", "content": text }));
            Ok(())
        }
        Value::Array(blocks) => {
            // OpenAI requires `tool` messages to follow the assistant turn that
            // asked for them, so tool results are emitted before any other part of
            // the same Anthropic user turn.
            let mut parts: Vec<Value> = Vec::new();
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("tool_result") => {
                        let id = block.get("tool_use_id").and_then(Value::as_str).unwrap_or_default();
                        let (text, images) = tool_result_content(block);
                        messages.push(json!({ "role": "tool", "tool_call_id": id, "content": text }));
                        if !images.is_empty() {
                            parts.push(json!({ "type": "text", "text": format!("Images returned by tool call {id}:") }));
                            parts.extend(images);
                        }
                    }
                    Some("text") => {
                        let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                        if !text.is_empty() {
                            parts.push(json!({ "type": "text", "text": text }));
                        }
                    }
                    Some("image") => {
                        if let Some(image) = image_part(block) {
                            parts.push(image);
                        }
                    }
                    Some("document") => parts.push(json!({ "type": "text", "text": document_text(block) })),
                    // Thinking blocks never appear in user turns; unknown block types
                    // are dropped rather than failing the whole request.
                    _ => {}
                }
            }
            if !parts.is_empty() {
                let all_text = parts.iter().all(|part| part.get("type").and_then(Value::as_str) == Some("text"));
                if all_text {
                    let joined = parts
                        .iter()
                        .filter_map(|part| part.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    messages.push(json!({ "role": "user", "content": joined }));
                } else {
                    messages.push(json!({ "role": "user", "content": parts }));
                }
            }
            Ok(())
        }
        Value::Null => Ok(()),
        _ => Err(invalid("user message content must be a string or an array of blocks")),
    }
}

fn push_assistant(messages: &mut Vec<Value>, content: &Value) -> Result<(), TranslateError> {
    match content {
        Value::String(text) => {
            messages.push(json!({ "role": "assistant", "content": text }));
            Ok(())
        }
        Value::Array(blocks) => {
            let mut texts: Vec<&str> = Vec::new();
            let mut tool_calls: Vec<Value> = Vec::new();
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                        if !text.is_empty() {
                            texts.push(text);
                        }
                    }
                    Some("tool_use") | Some("server_tool_use") => {
                        let id = block.get("id").and_then(Value::as_str).unwrap_or_default();
                        let name = block.get("name").and_then(Value::as_str).unwrap_or_default();
                        let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                        tool_calls.push(json!({
                            "id": id,
                            "type": "function",
                            "function": { "name": name, "arguments": input.to_string() },
                        }));
                    }
                    // Thinking blocks carry Anthropic signatures that no other
                    // provider can verify, so they are not replayed upstream.
                    _ => {}
                }
            }
            let mut message = Map::new();
            message.insert("role".into(), json!("assistant"));
            let text = texts.join("\n\n");
            if tool_calls.is_empty() {
                message.insert("content".into(), json!(text));
            } else {
                message.insert("content".into(), if text.is_empty() { Value::Null } else { json!(text) });
                message.insert("tool_calls".into(), Value::Array(tool_calls));
            }
            messages.push(Value::Object(message));
            Ok(())
        }
        Value::Null => Ok(()),
        _ => Err(invalid("assistant message content must be a string or an array of blocks")),
    }
}

/// A system entry inside `messages`. Before the first user/assistant turn it
/// joins the leading system prompt (some chat templates accept only one system
/// message, at the start); later it stays in place as a system message.
fn push_system(messages: &mut Vec<Value>, content: &Value) {
    let text = system_text(content);
    if text.is_empty() {
        return;
    }
    let only_system_so_far = messages.iter().all(|message| message.get("role").and_then(Value::as_str) == Some("system"));
    if only_system_so_far {
        if let Some(first) = messages.first_mut() {
            let joined = format!("{}\n\n{text}", first.get("content").and_then(Value::as_str).unwrap_or_default());
            first["content"] = json!(joined);
            return;
        }
    }
    messages.push(json!({ "role": "system", "content": text }));
}

fn translate_tools(tools: &Value) -> Vec<Value> {
    tools
        .as_array()
        .map(|tools| {
            tools
                .iter()
                // Anthropic server tools (web search, code execution…) have no
                // input schema and cannot be emulated by a chat-completions model.
                .filter(|tool| tool.get("input_schema").is_some())
                .filter_map(|tool| {
                    let name = tool.get("name").and_then(Value::as_str)?;
                    let mut function = Map::new();
                    function.insert("name".into(), json!(name));
                    if let Some(description) = tool.get("description").and_then(Value::as_str) {
                        function.insert("description".into(), json!(description));
                    }
                    function.insert("parameters".into(), tool.get("input_schema").cloned().unwrap_or_else(|| json!({ "type": "object" })));
                    Some(json!({ "type": "function", "function": Value::Object(function) }))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn translate_tool_choice(choice: &Value) -> Option<Value> {
    match choice.get("type").and_then(Value::as_str)? {
        "auto" => Some(json!("auto")),
        "any" => Some(json!("required")),
        "none" => Some(json!("none")),
        "tool" => {
            let name = choice.get("name").and_then(Value::as_str)?;
            Some(json!({ "type": "function", "function": { "name": name } }))
        }
        _ => None,
    }
}

/// Translate an Anthropic `POST /v1/messages` body into an OpenAI
/// `POST /chat/completions` body.
pub fn to_openai_request(body: &Value, route: &ModelRoute) -> Result<Value, TranslateError> {
    let object = body.as_object().ok_or_else(|| invalid("request body must be a JSON object"))?;
    let requested_model = object.get("model").and_then(Value::as_str).unwrap_or("");

    let mut messages: Vec<Value> = Vec::new();
    if let Some(system) = object.get("system") {
        let text = system_text(system);
        if !text.is_empty() {
            messages.push(json!({ "role": "system", "content": text }));
        }
    }
    let source = object
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("messages must be an array"))?;
    for message in source {
        let content = message.get("content").unwrap_or(&Value::Null);
        match message.get("role").and_then(Value::as_str) {
            Some("user") => push_user(&mut messages, content)?,
            Some("assistant") => push_assistant(&mut messages, content)?,
            // Recent Claude Code versions put system entries inside `messages`.
            Some("system") | Some("developer") => push_system(&mut messages, content),
            Some(other) => return Err(invalid(format!("unsupported message role: {other}"))),
            None => return Err(invalid("every message needs a role")),
        }
    }

    let mut out = Map::new();
    out.insert("model".into(), json!(route.resolve(requested_model)));
    out.insert("messages".into(), Value::Array(messages));
    if let Some(max_tokens) = object.get("max_tokens").and_then(Value::as_u64) {
        out.insert("max_tokens".into(), json!(max_tokens));
    }
    for key in ["temperature", "top_p"] {
        if let Some(value) = object.get(key).filter(|value| value.is_number()) {
            out.insert(key.into(), value.clone());
        }
    }
    if let Some(stop) = object.get("stop_sequences").and_then(Value::as_array).filter(|stop| !stop.is_empty()) {
        out.insert("stop".into(), Value::Array(stop.clone()));
    }
    if let Some(tools) = object.get("tools") {
        let tools = translate_tools(tools);
        if !tools.is_empty() {
            out.insert("tools".into(), Value::Array(tools));
            if let Some(choice) = object.get("tool_choice") {
                if let Some(choice) = translate_tool_choice(choice) {
                    out.insert("tool_choice".into(), choice);
                }
                if choice.get("disable_parallel_tool_use").and_then(Value::as_bool) == Some(true) {
                    out.insert("parallel_tool_calls".into(), json!(false));
                }
            }
        }
    }
    if object.get("stream").and_then(Value::as_bool) == Some(true) {
        out.insert("stream".into(), json!(true));
        out.insert("stream_options".into(), json!({ "include_usage": true }));
    }
    Ok(Value::Object(out))
}

/// Tool arguments arrive as a JSON string. Anthropic wants an object.
pub fn parse_tool_arguments(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(object)) => Value::Object(object),
        Ok(other) => json!({ "value": other }),
        // Keep the raw text so the tool reports a precise validation error instead
        // of silently running with no input.
        Err(_) => json!({ "_raw_arguments": trimmed }),
    }
}

/// Map an OpenAI `finish_reason` onto an Anthropic `stop_reason`.
pub fn map_stop_reason(finish_reason: Option<&str>, has_tool_calls: bool) -> &'static str {
    if has_tool_calls {
        return "tool_use";
    }
    match finish_reason {
        Some("length") => "max_tokens",
        Some("tool_calls") | Some("function_call") => "tool_use",
        _ => "end_turn",
    }
}

fn new_message_id(upstream: Option<&str>) -> String {
    match upstream.filter(|id| !id.is_empty()) {
        Some(id) if id.starts_with("msg_") => id.to_string(),
        Some(id) => format!("msg_{id}"),
        None => format!("msg_{}", uuid::Uuid::new_v4().simple()),
    }
}

fn new_tool_id() -> String {
    format!("toolu_{}", uuid::Uuid::new_v4().simple())
}

fn message_text(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// Translate a non-streaming OpenAI completion into an Anthropic message.
pub fn from_openai_response(response: &Value, display_model: &str) -> Value {
    let choice = response.pointer("/choices/0").cloned().unwrap_or(Value::Null);
    let message = choice.get("message").cloned().unwrap_or(Value::Null);
    let mut content: Vec<Value> = Vec::new();
    let text = message_text(&message);
    if !text.is_empty() {
        content.push(json!({ "type": "text", "text": text }));
    }
    let mut has_tools = false;
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            let id = call.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_string).unwrap_or_else(new_tool_id);
            let name = call.pointer("/function/name").and_then(Value::as_str).unwrap_or_default();
            let input = match call.pointer("/function/arguments") {
                Some(Value::String(raw)) => parse_tool_arguments(raw),
                Some(Value::Object(object)) => Value::Object(object.clone()),
                _ => json!({}),
            };
            content.push(json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
            has_tools = true;
        }
    }
    if content.is_empty() {
        content.push(json!({ "type": "text", "text": "" }));
    }
    let finish = choice.get("finish_reason").and_then(Value::as_str);
    json!({
        "id": new_message_id(response.get("id").and_then(Value::as_str)),
        "type": "message",
        "role": "assistant",
        "model": display_model,
        "content": content,
        "stop_reason": map_stop_reason(finish, has_tools),
        "stop_sequence": Value::Null,
        "usage": {
            "input_tokens": response.pointer("/usage/prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
            "output_tokens": response.pointer("/usage/completion_tokens").and_then(Value::as_u64).unwrap_or(0),
        },
    })
}

/// Anthropic error type for an HTTP status.
pub fn error_type_for_status(status: u16) -> &'static str {
    match status {
        400 | 413 | 422 => "invalid_request_error",
        401 => "authentication_error",
        403 => "permission_error",
        404 => "not_found_error",
        429 => "rate_limit_error",
        529 | 503 => "overloaded_error",
        _ => "api_error",
    }
}

pub fn anthropic_error(status: u16, message: impl Into<String>) -> Value {
    json!({ "type": "error", "error": { "type": error_type_for_status(status), "message": message.into() } })
}

/// Pull a readable message out of an upstream error body.
pub fn upstream_error_message(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        for pointer in ["/error/message", "/error", "/message", "/detail"] {
            if let Some(text) = value.pointer(pointer).and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    return text.trim().to_string();
                }
            }
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        "Upstream returned an empty error".into()
    } else {
        trimmed.chars().take(600).collect()
    }
}

/// Rough token estimate (about four characters per token). Used for
/// `count_tokens` and for the `message_start` usage before the real numbers
/// arrive at the end of the stream.
pub fn estimate_tokens(body: &Value) -> u64 {
    let mut chars = 0usize;
    if let Some(system) = body.get("system") {
        chars += system_text(system).chars().count();
    }
    if let Some(messages) = body.get("messages") {
        chars += messages.to_string().chars().count();
    }
    if let Some(tools) = body.get("tools") {
        chars += tools.to_string().chars().count();
    }
    ((chars as u64) / 4).max(1)
}

/// One Server-Sent Event in Anthropic's streaming format.
#[derive(Debug, Clone, PartialEq)]
pub struct SseEvent {
    pub event: &'static str,
    pub data: Value,
}

impl SseEvent {
    fn new(event: &'static str, data: Value) -> Self {
        Self { event, data }
    }

    pub fn encode(&self) -> String {
        format!("event: {}\ndata: {}\n\n", self.event, self.data)
    }
}

#[derive(Debug, Default)]
struct PendingTool {
    openai_index: Option<i64>,
    id: String,
    name: String,
    arguments: String,
}

/// Turns OpenAI streaming chunks into Anthropic streaming events.
///
/// Text is streamed live. Tool calls are buffered until the upstream turn ends,
/// because gateways disagree about when they send a call's id, name and argument
/// fragments, and Anthropic requires each content block to be complete and in
/// order. Claude Code only acts on a tool call once it is complete, so nothing
/// visible is lost.
#[derive(Debug)]
pub struct StreamTranslator {
    message_id: String,
    model: String,
    input_estimate: u64,
    started: bool,
    finished: bool,
    next_index: usize,
    open_text: Option<usize>,
    text_chars: usize,
    tools: Vec<PendingTool>,
    finish_reason: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

impl StreamTranslator {
    pub fn new(model: impl Into<String>, input_estimate: u64) -> Self {
        Self {
            message_id: new_message_id(None),
            model: model.into(),
            input_estimate,
            started: false,
            finished: false,
            next_index: 0,
            open_text: None,
            text_chars: 0,
            tools: Vec::new(),
            finish_reason: None,
            input_tokens: None,
            output_tokens: None,
        }
    }

    /// `message_start` and an initial `ping`. Safe to call more than once.
    pub fn start(&mut self) -> Vec<SseEvent> {
        if self.started {
            return Vec::new();
        }
        self.started = true;
        vec![
            SseEvent::new(
                "message_start",
                json!({
                    "type": "message_start",
                    "message": {
                        "id": self.message_id,
                        "type": "message",
                        "role": "assistant",
                        "model": self.model,
                        "content": [],
                        "stop_reason": Value::Null,
                        "stop_sequence": Value::Null,
                        "usage": { "input_tokens": self.input_estimate, "output_tokens": 1 },
                    },
                }),
            ),
            SseEvent::new("ping", json!({ "type": "ping" })),
        ]
    }

    fn close_text(&mut self, events: &mut Vec<SseEvent>) {
        if let Some(index) = self.open_text.take() {
            events.push(SseEvent::new("content_block_stop", json!({ "type": "content_block_stop", "index": index })));
        }
    }

    fn tool_slot(&mut self, call: &Value, position: usize) -> usize {
        let index = call.get("index").and_then(Value::as_i64);
        let id = call.get("id").and_then(Value::as_str).filter(|id| !id.is_empty());
        if let Some(index) = index {
            if let Some(found) = self.tools.iter().position(|tool| tool.openai_index == Some(index)) {
                return found;
            }
        } else if let Some(id) = id {
            if let Some(found) = self.tools.iter().position(|tool| tool.id == id) {
                return found;
            }
        } else if !self.tools.is_empty() {
            // No index and no id: a continuation of the latest call.
            return self.tools.len() - 1;
        }
        self.tools.push(PendingTool { openai_index: index.or(Some(position as i64 + 10_000)), ..Default::default() });
        self.tools.len() - 1
    }

    /// Feed one parsed OpenAI chunk (`data:` payload).
    pub fn push(&mut self, chunk: &Value) -> Vec<SseEvent> {
        let mut events = self.start();
        if let Some(usage) = chunk.get("usage").filter(|usage| usage.is_object()) {
            if let Some(prompt) = usage.get("prompt_tokens").and_then(Value::as_u64) {
                self.input_tokens = Some(prompt);
            }
            if let Some(completion) = usage.get("completion_tokens").and_then(Value::as_u64) {
                self.output_tokens = Some(completion);
            }
        }
        let Some(choice) = chunk.pointer("/choices/0") else {
            return events;
        };
        let delta = choice.get("delta").or_else(|| choice.get("message"));
        if let Some(delta) = delta {
            let text = match delta.get("content") {
                Some(Value::String(text)) => text.clone(),
                Some(Value::Array(parts)) => parts.iter().filter_map(|part| part.get("text").and_then(Value::as_str)).collect(),
                _ => String::new(),
            };
            if !text.is_empty() {
                let index = match self.open_text {
                    Some(index) => index,
                    None => {
                        let index = self.next_index;
                        self.next_index += 1;
                        self.open_text = Some(index);
                        events.push(SseEvent::new(
                            "content_block_start",
                            json!({ "type": "content_block_start", "index": index, "content_block": { "type": "text", "text": "" } }),
                        ));
                        index
                    }
                };
                self.text_chars += text.chars().count();
                events.push(SseEvent::new(
                    "content_block_delta",
                    json!({ "type": "content_block_delta", "index": index, "delta": { "type": "text_delta", "text": text } }),
                ));
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for (position, call) in calls.iter().enumerate() {
                    let slot = self.tool_slot(call, position);
                    let tool = &mut self.tools[slot];
                    if let Some(id) = call.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                        if tool.id.is_empty() {
                            tool.id = id.to_string();
                        }
                    }
                    if let Some(name) = call.pointer("/function/name").and_then(Value::as_str).filter(|name| !name.is_empty()) {
                        if tool.name.is_empty() {
                            tool.name = name.to_string();
                        }
                    }
                    match call.pointer("/function/arguments") {
                        Some(Value::String(fragment)) => tool.arguments.push_str(fragment),
                        Some(Value::Object(object)) => tool.arguments = Value::Object(object.clone()).to_string(),
                        _ => {}
                    }
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish_reason = Some(reason.to_string());
        }
        events
    }

    /// Close every block and end the message. Idempotent.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        if self.finished {
            return Vec::new();
        }
        let mut events = self.start();
        self.finished = true;
        self.close_text(&mut events);
        let tools = std::mem::take(&mut self.tools);
        let has_tools = tools.iter().any(|tool| !tool.name.is_empty());
        for tool in tools.into_iter().filter(|tool| !tool.name.is_empty()) {
            let index = self.next_index;
            self.next_index += 1;
            let id = if tool.id.is_empty() { new_tool_id() } else { tool.id };
            let input = parse_tool_arguments(&tool.arguments);
            events.push(SseEvent::new(
                "content_block_start",
                json!({ "type": "content_block_start", "index": index, "content_block": { "type": "tool_use", "id": id, "name": tool.name, "input": {} } }),
            ));
            events.push(SseEvent::new(
                "content_block_delta",
                json!({ "type": "content_block_delta", "index": index, "delta": { "type": "input_json_delta", "partial_json": input.to_string() } }),
            ));
            events.push(SseEvent::new("content_block_stop", json!({ "type": "content_block_stop", "index": index })));
        }
        if self.next_index == 0 {
            // Anthropic clients expect at least one content block.
            events.push(SseEvent::new(
                "content_block_start",
                json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
            ));
            events.push(SseEvent::new("content_block_stop", json!({ "type": "content_block_stop", "index": 0 })));
            self.next_index = 1;
        }
        let output_tokens = self.output_tokens.unwrap_or(((self.text_chars as u64) / 4).max(1));
        let input_tokens = self.input_tokens.unwrap_or(self.input_estimate);
        events.push(SseEvent::new(
            "message_delta",
            json!({
                "type": "message_delta",
                "delta": { "stop_reason": map_stop_reason(self.finish_reason.as_deref(), has_tools), "stop_sequence": Value::Null },
                "usage": { "input_tokens": input_tokens, "output_tokens": output_tokens },
            }),
        ));
        events.push(SseEvent::new("message_stop", json!({ "type": "message_stop" })));
        events
    }

    /// Tokens for this turn as `(input, output, exact)`: the provider's numbers
    /// when it sent them (`stream_options.include_usage`), estimates otherwise.
    pub fn usage(&self) -> (u64, u64, bool) {
        let exact = self.input_tokens.is_some() && self.output_tokens.is_some();
        let output = self.output_tokens.unwrap_or(((self.text_chars as u64) / 4).max(1));
        (self.input_tokens.unwrap_or(self.input_estimate), output, exact)
    }

    /// End the stream with an Anthropic `error` event.
    pub fn fail(&mut self, status: u16, message: impl Into<String>) -> Vec<SseEvent> {
        let mut events = self.start();
        self.finished = true;
        events.push(SseEvent::new("error", anthropic_error(status, message)));
        events
    }
}

/// Incremental parser for an upstream `text/event-stream` body.
///
/// Bytes are buffered until a full line arrives, so a multi-byte character split
/// across network chunks is never decoded in halves.
#[derive(Debug, Default)]
pub struct SseLineParser {
    buffer: Vec<u8>,
    data: Vec<String>,
}

impl SseLineParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns every complete event's `data` payload.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut payloads = Vec::new();
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = self.buffer.drain(..=position).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line).into_owned();
            if line.is_empty() {
                if !self.data.is_empty() {
                    payloads.push(self.data.join("\n"));
                    self.data.clear();
                }
                continue;
            }
            if let Some(rest) = line.strip_prefix("data:") {
                self.data.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            }
            // `event:`, `id:`, `retry:` and `:` comments carry nothing we need.
        }
        payloads
    }

    /// Flush a trailing event that was not followed by a blank line.
    pub fn finish(&mut self) -> Vec<String> {
        let mut payloads = Vec::new();
        if !self.buffer.is_empty() {
            let rest = std::mem::take(&mut self.buffer);
            payloads.extend(self.feed(&[rest.as_slice(), b"\n"].concat()));
        }
        if !self.data.is_empty() {
            payloads.push(self.data.join("\n"));
            self.data.clear();
        }
        payloads
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route() -> ModelRoute {
        ModelRoute::new("auto/best-coding", "auto/fast")
    }

    #[test]
    fn resolves_claude_names_onto_routes_and_passes_others_through() {
        let route = route();
        assert_eq!(route.resolve("claude-sonnet-4-5-20250929"), "auto/best-coding");
        assert_eq!(route.resolve("claude-opus-4-1"), "auto/best-coding");
        assert_eq!(route.resolve("claude-3-5-haiku-20241022"), "auto/fast");
        assert_eq!(route.resolve("deepseek/deepseek-chat"), "deepseek/deepseek-chat");
        assert_eq!(route.resolve(""), "auto/best-coding");
        assert_eq!(ModelRoute::new("main", "").resolve("claude-haiku-4-5"), "main");
    }

    #[test]
    fn accepts_system_entries_inside_messages() {
        let body = json!({
            "model": "claude-sonnet-4-5",
            "system": [{ "type": "text", "text": "You are Claude Code." }],
            "messages": [
                { "role": "system", "content": "Project rules." },
                { "role": "user", "content": "hi" },
                { "role": "assistant", "content": "hello" },
                { "role": "system", "content": [{ "type": "text", "text": "Reminder." }] },
                { "role": "user", "content": "again" }
            ]
        });
        let out = to_openai_request(&body, &route()).unwrap();
        let messages = out["messages"].as_array().unwrap();
        let roles: Vec<&str> = messages.iter().map(|message| message["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["system", "user", "assistant", "system", "user"]);
        assert_eq!(messages[0]["content"], "You are Claude Code.\n\nProject rules.");
        assert_eq!(messages[3]["content"], "Reminder.");
        // Without a top-level system prompt the first entry becomes it.
        let out = to_openai_request(&json!({ "messages": [{ "role": "system", "content": "Only rules." }, { "role": "user", "content": "x" }] }), &route()).unwrap();
        assert_eq!(out["messages"][0], json!({ "role": "system", "content": "Only rules." }));
        assert!(to_openai_request(&json!({ "messages": [{ "role": "tool", "content": "x" }] }), &route()).is_err());
    }

    #[test]
    fn translates_system_tools_and_tool_round_trip() {
        let body = json!({
            "model": "claude-sonnet-4-5",
            "max_tokens": 1024,
            "system": [{ "type": "text", "text": "You are Claude Code." }, { "type": "text", "text": "Be brief.", "cache_control": { "type": "ephemeral" } }],
            "tools": [
                { "name": "Read", "description": "Read a file", "input_schema": { "type": "object", "properties": { "path": { "type": "string" } } } },
                { "type": "web_search_20250305", "name": "web_search" }
            ],
            "tool_choice": { "type": "auto", "disable_parallel_tool_use": true },
            "stop_sequences": ["END"],
            "stream": true,
            "messages": [
                { "role": "user", "content": "read README" },
                { "role": "assistant", "content": [
                    { "type": "thinking", "thinking": "hmm", "signature": "sig" },
                    { "type": "text", "text": "Reading." },
                    { "type": "tool_use", "id": "toolu_1", "name": "Read", "input": { "path": "README.md" } }
                ] },
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "toolu_1", "content": [{ "type": "text", "text": "# Alisa" }] },
                    { "type": "text", "text": "summarise it" }
                ] }
            ]
        });
        let out = to_openai_request(&body, &route()).unwrap();
        assert_eq!(out["model"], "auto/best-coding");
        assert_eq!(out["max_tokens"], 1024);
        assert_eq!(out["stream"], true);
        assert_eq!(out["stream_options"]["include_usage"], true);
        assert_eq!(out["stop"], json!(["END"]));
        assert_eq!(out["tool_choice"], "auto");
        assert_eq!(out["parallel_tool_calls"], false);
        let tools = out["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1, "server tools without a schema are dropped");
        assert_eq!(tools[0]["function"]["name"], "Read");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages[0], json!({ "role": "system", "content": "You are Claude Code.\n\nBe brief." }));
        assert_eq!(messages[1], json!({ "role": "user", "content": "read README" }));
        assert_eq!(messages[2]["role"], "assistant");
        assert_eq!(messages[2]["content"], "Reading.");
        assert_eq!(messages[2]["tool_calls"][0]["id"], "toolu_1");
        assert_eq!(messages[2]["tool_calls"][0]["function"]["arguments"], "{\"path\":\"README.md\"}");
        assert_eq!(messages[3], json!({ "role": "tool", "tool_call_id": "toolu_1", "content": "# Alisa" }));
        assert_eq!(messages[4], json!({ "role": "user", "content": "summarise it" }));
    }

    #[test]
    fn marks_failed_tool_results_and_keeps_images() {
        let body = json!({
            "model": "claude-haiku-4-5",
            "messages": [{ "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "file not found" },
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAAA" } }
            ] }]
        });
        let out = to_openai_request(&body, &route()).unwrap();
        assert_eq!(out["model"], "auto/fast");
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "Error: file not found");
        assert_eq!(messages[1]["content"][0]["image_url"]["url"], "data:image/png;base64,AAAA");
    }

    #[test]
    fn maps_tool_choice_variants() {
        assert_eq!(translate_tool_choice(&json!({ "type": "any" })), Some(json!("required")));
        assert_eq!(translate_tool_choice(&json!({ "type": "none" })), Some(json!("none")));
        assert_eq!(
            translate_tool_choice(&json!({ "type": "tool", "name": "Bash" })),
            Some(json!({ "type": "function", "function": { "name": "Bash" } }))
        );
    }

    #[test]
    fn rejects_bad_requests() {
        assert!(to_openai_request(&json!([]), &route()).is_err());
        assert!(to_openai_request(&json!({ "model": "x" }), &route()).is_err());
        assert!(to_openai_request(&json!({ "messages": [{ "role": "tool", "content": "x" }] }), &route()).is_err());
        assert!(to_openai_request(&json!({ "messages": [{ "content": "no role" }] }), &route()).is_err());
    }

    #[test]
    fn translates_non_streaming_completion_with_tool_calls() {
        let response = json!({
            "id": "chatcmpl-9",
            "choices": [{
                "finish_reason": "tool_calls",
                "message": { "role": "assistant", "content": "Let me check.", "tool_calls": [
                    { "id": "call_1", "type": "function", "function": { "name": "Bash", "arguments": "{\"command\":\"ls\"}" } }
                ] }
            }],
            "usage": { "prompt_tokens": 120, "completion_tokens": 9 }
        });
        let out = from_openai_response(&response, "claude-sonnet-4-5");
        assert_eq!(out["id"], "msg_chatcmpl-9");
        assert_eq!(out["model"], "claude-sonnet-4-5");
        assert_eq!(out["stop_reason"], "tool_use");
        assert_eq!(out["content"][0], json!({ "type": "text", "text": "Let me check." }));
        assert_eq!(out["content"][1]["input"], json!({ "command": "ls" }));
        assert_eq!(out["usage"], json!({ "input_tokens": 120, "output_tokens": 9 }));

        let empty = from_openai_response(&json!({ "choices": [{ "finish_reason": "length", "message": { "content": "" } }] }), "m");
        assert_eq!(empty["stop_reason"], "max_tokens");
        assert_eq!(empty["content"], json!([{ "type": "text", "text": "" }]));
    }

    #[test]
    fn parses_tool_arguments_defensively() {
        assert_eq!(parse_tool_arguments(""), json!({}));
        assert_eq!(parse_tool_arguments("{\"a\":1}"), json!({ "a": 1 }));
        assert_eq!(parse_tool_arguments("[1]"), json!({ "value": [1] }));
        assert_eq!(parse_tool_arguments("{oops"), json!({ "_raw_arguments": "{oops" }));
    }

    fn names(events: &[SseEvent]) -> Vec<&'static str> {
        events.iter().map(|event| event.event).collect()
    }

    #[test]
    fn streams_text_then_buffered_tool_calls_in_order() {
        let mut translator = StreamTranslator::new("claude-sonnet-4-5", 50);
        let mut events = translator.start();
        events.extend(translator.push(&json!({ "choices": [{ "delta": { "role": "assistant", "content": "Hel" } }] })));
        events.extend(translator.push(&json!({ "choices": [{ "delta": { "content": "lo" } }] })));
        events.extend(translator.push(&json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_a", "function": { "name": "Read", "arguments": "{\"pa" } }] } }] })));
        events.extend(translator.push(&json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 1, "id": "call_b", "function": { "name": "Glob", "arguments": "" } }] } }] })));
        events.extend(translator.push(&json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": "th\":\"a\"}" } }] } }] })));
        events.extend(translator.push(&json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 1, "function": { "arguments": "{\"pattern\":\"*\"}" } }] } }] })));
        events.extend(translator.push(&json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] })));
        events.extend(translator.push(&json!({ "choices": [], "usage": { "prompt_tokens": 77, "completion_tokens": 12 } })));
        events.extend(translator.finish());

        assert_eq!(
            names(&events),
            vec![
                "message_start", "ping",
                "content_block_start", "content_block_delta", "content_block_delta",
                "content_block_stop",
                "content_block_start", "content_block_delta", "content_block_stop",
                "content_block_start", "content_block_delta", "content_block_stop",
                "message_delta", "message_stop",
            ]
        );
        assert_eq!(events[3].data["delta"]["text"], "Hel");
        assert_eq!(events[6].data["content_block"]["id"], "call_a");
        assert_eq!(events[6].data["index"], 1);
        assert_eq!(events[7].data["delta"]["partial_json"], "{\"path\":\"a\"}");
        assert_eq!(events[9].data["content_block"]["name"], "Glob");
        assert_eq!(events[10].data["delta"]["partial_json"], "{\"pattern\":\"*\"}");
        assert_eq!(events[12].data["delta"]["stop_reason"], "tool_use");
        assert_eq!(events[12].data["usage"], json!({ "input_tokens": 77, "output_tokens": 12 }));
        assert!(translator.finish().is_empty(), "finish is idempotent");
    }

    #[test]
    fn empty_stream_still_produces_a_valid_message() {
        let mut translator = StreamTranslator::new("m", 3);
        let events = translator.finish();
        assert_eq!(
            names(&events),
            vec!["message_start", "ping", "content_block_start", "content_block_stop", "message_delta", "message_stop"]
        );
        assert_eq!(events[4].data["delta"]["stop_reason"], "end_turn");
    }

    #[test]
    fn stream_failure_is_an_error_event() {
        let mut translator = StreamTranslator::new("m", 3);
        let events = translator.fail(429, "slow down");
        assert_eq!(names(&events), vec!["message_start", "ping", "error"]);
        assert_eq!(events[2].data["error"]["type"], "rate_limit_error");
        assert!(translator.finish().is_empty());
    }

    #[test]
    fn sse_parser_handles_split_chunks_crlf_and_utf8() {
        let mut parser = SseLineParser::new();
        let thai = "data: {\"t\":\"สวัสดี\"}\r\n\r\n".as_bytes();
        let (head, tail) = thai.split_at(14);
        assert!(parser.feed(b": keep-alive\n\n").is_empty());
        assert!(parser.feed(head).is_empty());
        assert_eq!(parser.feed(tail), vec!["{\"t\":\"สวัสดี\"}".to_string()]);
        assert_eq!(parser.feed(b"event: x\ndata: a\ndata: b\n\ndata: [DONE]\n\n"), vec!["a\nb".to_string(), "[DONE]".to_string()]);
        assert!(parser.feed(b"data: tail").is_empty());
        assert_eq!(parser.finish(), vec!["tail".to_string()]);
    }

    #[test]
    fn extracts_upstream_error_messages() {
        assert_eq!(upstream_error_message("{\"error\":{\"message\":\"bad key\"}}"), "bad key");
        assert_eq!(upstream_error_message("{\"error\":\"nope\"}"), "nope");
        assert_eq!(upstream_error_message("  plain  "), "plain");
        assert_eq!(anthropic_error(429, "x")["error"]["type"], "rate_limit_error");
        assert_eq!(error_type_for_status(401), "authentication_error");
    }

    #[test]
    fn encodes_sse_events() {
        let event = SseEvent::new("ping", json!({ "type": "ping" }));
        assert_eq!(event.encode(), "event: ping\ndata: {\"type\":\"ping\"}\n\n");
        assert!(estimate_tokens(&json!({ "messages": [{ "role": "user", "content": "hello world, this is a test" }] })) > 1);
    }
}
