//! Token usage of Claude Code turns that went through the bridge, per project.
//!
//! Each turn adds its numbers to an hourly bucket (UTC hour since the epoch)
//! for its project and model, and to a short list of recent turns. Prompts,
//! replies and keys are never stored: only counts, the model, timing and the
//! status. Hourly buckets let the UI group by its own local day.
//!
//! The log lives in `ALISA_CONFIG_DIR/alisa-usage.json`, owned by the Rust core.

use crate::config::{now_ms, write_atomic};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const USAGE_FILE: &str = "alisa-usage.json";
/// Buckets older than this are dropped.
const KEEP_HOURS: u64 = 24 * 92;
/// Recent turns kept per project.
const RECENT: usize = 40;
const HOUR_MS: u64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;

/// One Claude Code request through the bridge.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvent {
    pub at: u64,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub latency_ms: u64,
    /// HTTP status sent back to Claude Code (200, or the error's status).
    pub status: u16,
    pub streamed: bool,
    /// The provider sent no usage numbers, so these are estimates.
    pub estimated: bool,
    /// Short reason for a failed turn; never prompt text.
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageTotals {
    pub requests: u64,
    pub errors: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Sum, so an average is `latency_ms / requests`.
    pub latency_ms: u64,
}

impl UsageTotals {
    fn add(&mut self, other: &UsageTotals) {
        self.requests += other.requests;
        self.errors += other.errors;
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.latency_ms += other.latency_ms;
    }

    fn of(event: &UsageEvent) -> Self {
        Self {
            requests: 1,
            // A turn the user cancelled (499) is not a failure.
            errors: u64::from(event.status >= 400 && event.status != crate::bridge::CLIENT_CLOSED),
            input_tokens: event.input_tokens,
            output_tokens: event.output_tokens,
            latency_ms: event.latency_ms,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ProjectLog {
    /// UTC hour index → model → totals.
    hours: BTreeMap<u64, BTreeMap<String, UsageTotals>>,
    recent: VecDeque<UsageEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UsageFile {
    version: u32,
    projects: BTreeMap<String, ProjectLog>,
}

impl Default for UsageFile {
    fn default() -> Self {
        Self { version: 1, projects: BTreeMap::new() }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub model: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DayUsage {
    /// Local calendar day, `YYYY-MM-DD`.
    pub day: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

/// What the settings screen shows for one project.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UsageView {
    pub today: UsageTotals,
    pub last7_days: UsageTotals,
    pub last30_days: UsageTotals,
    /// Last 30 days, most tokens first.
    pub by_model: Vec<ModelUsage>,
    /// The last 14 local days, oldest first, including empty ones.
    pub daily: Vec<DayUsage>,
    /// Newest first.
    pub recent: Vec<UsageEvent>,
}

pub struct UsageLog {
    path: PathBuf,
    file: Mutex<UsageFile>,
}

impl UsageLog {
    pub fn new(config_dir: &Path) -> Self {
        let path = config_dir.join(USAGE_FILE);
        let file = fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str::<UsageFile>(&text).ok()).unwrap_or_default();
        Self { path, file: Mutex::new(file) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Add one turn for the project with this key, and save.
    pub fn record(&self, project_key: &str, mut event: UsageEvent) {
        if let Some(error) = event.error.as_mut() {
            *error = error.chars().take(240).collect();
        }
        event.model = event.model.chars().take(160).collect();
        let Ok(mut file) = self.file.lock() else { return };
        let log = file.projects.entry(project_key.to_string()).or_default();
        let hour = event.at / HOUR_MS;
        log.hours.entry(hour).or_default().entry(event.model.clone()).or_default().add(&UsageTotals::of(&event));
        let newest = log.hours.keys().next_back().copied().unwrap_or(hour);
        let oldest = newest.saturating_sub(KEEP_HOURS);
        log.hours.retain(|bucket, _| *bucket >= oldest);
        log.recent.push_front(event);
        log.recent.truncate(RECENT);
        let _ = self.save(&file);
    }

    pub fn clear(&self, project_key: &str) -> Result<(), String> {
        let mut file = self.file.lock().map_err(|_| "The usage log is unavailable".to_string())?;
        file.projects.remove(project_key);
        self.save(&file)
    }

    fn save(&self, file: &UsageFile) -> Result<(), String> {
        let text = serde_json::to_vec(file).map_err(|error| error.to_string())?;
        write_atomic(&self.path, &text)
    }

    /// Totals for a project, with days in the caller's time zone
    /// (`utc_offset_minutes`: +420 for UTC+7).
    pub fn view(&self, project_key: &str, utc_offset_minutes: i32) -> UsageView {
        self.view_at(project_key, utc_offset_minutes, now_ms())
    }

    pub fn view_at(&self, project_key: &str, utc_offset_minutes: i32, now: u64) -> UsageView {
        let file = self.file.lock().map(|file| file.clone()).unwrap_or_default();
        let empty = ProjectLog::default();
        let log = file.projects.get(project_key).unwrap_or(&empty);
        let offset = i64::from(utc_offset_minutes.clamp(-14 * 60, 14 * 60)) * 60_000;
        let local_day = |ms: i64| (ms + offset).div_euclid(DAY_MS);
        let today = local_day(now as i64);

        let mut view = UsageView {
            today: UsageTotals::default(),
            last7_days: UsageTotals::default(),
            last30_days: UsageTotals::default(),
            by_model: Vec::new(),
            daily: Vec::new(),
            recent: log.recent.iter().take(20).cloned().collect(),
        };
        let mut models: BTreeMap<&str, UsageTotals> = BTreeMap::new();
        let mut days: BTreeMap<i64, UsageTotals> = BTreeMap::new();
        for (hour, per_model) in &log.hours {
            // An hour starts at the same local day as all its minutes except for
            // zones with a half-hour offset; its start decides.
            let day = local_day((*hour * HOUR_MS) as i64);
            let age = today - day;
            if !(0..30).contains(&age) {
                continue;
            }
            for (model, totals) in per_model {
                view.last30_days.add(totals);
                models.entry(model).or_default().add(totals);
                if age < 7 {
                    view.last7_days.add(totals);
                }
                if age == 0 {
                    view.today.add(totals);
                }
                if age < 14 {
                    days.entry(day).or_default().add(totals);
                }
            }
        }
        view.by_model = models.into_iter().map(|(model, totals)| ModelUsage { model: model.to_string(), totals }).collect();
        view.by_model.sort_by(|left, right| (right.totals.input_tokens + right.totals.output_tokens).cmp(&(left.totals.input_tokens + left.totals.output_tokens)));
        view.daily = (0..14).rev().map(|age| today - age).map(|day| DayUsage { day: civil_date(day), totals: days.get(&day).copied().unwrap_or_default() }).collect();
        view
    }
}

/// `YYYY-MM-DD` for a day count since 1970-01-01 (Howard Hinnant's algorithm).
pub fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("alisa-usage-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn event(at: u64, model: &str, input: u64, output: u64, status: u16) -> UsageEvent {
        UsageEvent { at, model: model.into(), input_tokens: input, output_tokens: output, latency_ms: 100, status, streamed: true, estimated: false, error: None }
    }

    #[test]
    fn dates_follow_the_calendar() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(19_782), "2024-02-29");
        assert_eq!(civil_date(20_437), "2025-12-15");
        assert_eq!(civil_date(-1), "1969-12-31");
    }

    #[test]
    fn groups_turns_by_local_day_model_and_window() {
        let dir = temp_dir();
        let log = UsageLog::new(&dir);
        // 2025-12-15 10:00 UTC = 17:00 in UTC+7.
        let now = 20_437 * 86_400_000 + 10 * 3_600_000;
        log.record("p", event(now - 60_000, "auto/best", 1000, 50, 200));
        // 2025-12-14 20:00 UTC is 03:00 on the 15th in UTC+7, but the 14th in UTC.
        log.record("p", event(now - 14 * 3_600_000, "auto/fast", 10, 5, 200));
        log.record("p", event(now - 3 * 86_400_000, "auto/best", 400, 40, 502));
        log.record("p", event(now - 40 * 86_400_000, "auto/best", 9, 9, 200));
        log.record("other", event(now, "x", 1, 1, 200));

        let local = log.view_at("p", 420, now);
        assert_eq!(local.today, UsageTotals { requests: 2, errors: 0, input_tokens: 1010, output_tokens: 55, latency_ms: 200 });
        assert_eq!(local.last7_days.requests, 3);
        assert_eq!(local.last7_days.errors, 1);
        assert_eq!(local.last30_days.requests, 3, "a turn 40 days old is outside every window");
        assert_eq!(local.by_model[0].model, "auto/best");
        assert_eq!(local.by_model[0].totals.input_tokens, 1400);
        assert_eq!(local.daily.len(), 14);
        assert_eq!(local.daily.last().unwrap().day, "2025-12-15");
        assert_eq!(local.daily.last().unwrap().totals.requests, 2);
        assert_eq!(local.recent.len(), 4);
        assert_eq!(local.recent[0].model, "auto/best", "newest first");

        let utc = log.view_at("p", 0, now);
        assert_eq!(utc.today.requests, 1, "in UTC the 20:00 turn belongs to the day before");

        // It survives a restart, and clearing one project leaves the others.
        let reopened = UsageLog::new(&dir);
        assert_eq!(reopened.view_at("p", 420, now), local);
        reopened.clear("p").unwrap();
        assert_eq!(reopened.view_at("p", 420, now).last30_days.requests, 0);
        assert_eq!(UsageLog::new(&dir).view_at("other", 0, now).today.requests, 1);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn keeps_a_bounded_history_without_prompt_text() {
        let dir = temp_dir();
        let log = UsageLog::new(&dir);
        let now = 20_437 * 86_400_000;
        for index in 0..60 {
            let mut turn = event(now + index, "m", 1, 1, 500);
            turn.error = Some("x".repeat(1000));
            log.record("p", turn);
        }
        log.record("p", event(now - 200 * 86_400_000, "old", 1, 1, 200));
        let file: serde_json::Value = serde_json::from_str(&fs::read_to_string(log.path()).unwrap()).unwrap();
        let project = &file["projects"]["p"];
        assert_eq!(project["recent"].as_array().unwrap().len(), RECENT);
        assert_eq!(project["recent"][1]["error"].as_str().unwrap().len(), 240);
        let hours = project["hours"].as_object().unwrap();
        assert_eq!(hours.len(), 1, "buckets older than the retention window are dropped: {hours:?}");
        fs::remove_dir_all(dir).ok();
    }
}
