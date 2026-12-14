// Backs the sidebar AI usage meter. `ai_usage_read_file` reads the optional
// user-chosen JSON override; `ai_usage_claude` reads the Claude Code OAuth
// token itself (it never reaches the frontend or the log) and asks Anthropic's
// undocumented usage endpoint for the subscription windows. Read-only: the
// token is never refreshed or written back.
use crate::state::AppState;
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tauri::State;

const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const CACHE_WINDOW: Duration = Duration::from_secs(5 * 60);
const RATE_LIMIT_BACKOFF: Duration = Duration::from_secs(15 * 60);

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    pub label: String,
    pub pct_used: f64,
    pub resets_at: Option<String>,
}

/// Cache gated from the last *attempt* (success or failure) so a failing or
/// rate-limited endpoint is never polled faster than `CACHE_WINDOW`.
#[derive(Default)]
pub struct UsageCache {
    last_attempt: Option<Instant>,
    wait: Duration,
    in_flight: bool,
    rows: Vec<UsageRow>,
    last_error: Option<String>,
}

#[tauri::command]
pub fn ai_usage_read_file(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_absolute() {
        return Err("usage file path must be absolute".to_string());
    }
    std::fs::read_to_string(&p).map_err(|e| format!("failed to read {path}: {e}"))
}

fn credentials_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .ok_or_else(|| "could not locate the home directory".to_string())?;
    Ok(PathBuf::from(home).join(".claude").join(".credentials.json"))
}

fn token_from_credentials(json: &str, now_ms: u64) -> Result<String, String> {
    let v: Value = serde_json::from_str(json).map_err(|_| "Claude credentials are unreadable".to_string())?;
    let oauth = v
        .get("claudeAiOauth")
        .ok_or_else(|| "Claude is not signed in with a subscription".to_string())?;
    let token = oauth
        .get("accessToken")
        .and_then(Value::as_str)
        .ok_or_else(|| "Claude is not signed in with a subscription".to_string())?;
    if let Some(expires) = oauth.get("expiresAt").and_then(Value::as_u64) {
        if expires <= now_ms {
            return Err("Claude token expired, run claude".to_string());
        }
    }
    Ok(token.to_string())
}

fn window_row(label: &str, v: &Value) -> Option<UsageRow> {
    let pct = v.get("utilization")?.as_f64()?;
    let resets_at = v.get("resets_at").and_then(Value::as_str).map(str::to_string);
    Some(UsageRow { label: label.to_string(), pct_used: pct, resets_at })
}

/// 5h and 7d windows plus the Fable per-model weekly window when present.
/// Null windows/fields drop that row rather than failing the whole parse.
fn parse_usage(v: &Value) -> Vec<UsageRow> {
    let mut rows = Vec::new();
    for (key, label) in [("five_hour", "5h"), ("seven_day", "7d")] {
        if let Some(row) = v.get(key).and_then(|w| window_row(label, w)) {
            rows.push(row);
        }
    }
    let fable = v.as_object().and_then(|o| {
        o.iter()
            .find(|(k, _)| k.to_lowercase().contains("fable"))
            .and_then(|(_, w)| window_row("Fable", w))
    });
    let fable = fable.or_else(|| {
        v.get("limits")?
            .as_array()?
            .iter()
            .find(|item| item.to_string().to_lowercase().contains("fable"))
            .and_then(|item| window_row("Fable", item))
    });
    rows.extend(fable);
    rows
}

enum FetchError {
    RateLimited,
    Other(String),
}

async fn fetch_usage(token: &str) -> Result<Vec<UsageRow>, FetchError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| FetchError::Other(format!("could not build http client: {e}")))?;
    let resp = client
        .get(USAGE_URL)
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .send()
        .await
        .map_err(|e| FetchError::Other(format!("usage request failed: {e}")))?;
    if resp.status().as_u16() == 429 {
        return Err(FetchError::RateLimited);
    }
    if !resp.status().is_success() {
        return Err(FetchError::Other(format!("usage endpoint returned {}", resp.status())));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| FetchError::Other(format!("usage response unreadable: {e}")))?;
    let rows = parse_usage(&body);
    if rows.is_empty() {
        return Err(FetchError::Other("usage response had no usable windows".to_string()));
    }
    Ok(rows)
}

#[tauri::command]
pub async fn ai_usage_claude(state: State<'_, AppState>) -> Result<Vec<UsageRow>, String> {
    // Local failures (no/expired token) are not network attempts: they don't
    // touch the cache gate, so signing back in is picked up on the next poll.
    let json = std::fs::read_to_string(credentials_path()?)
        .map_err(|_| "Claude credentials not found, run claude".to_string())?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let token = token_from_credentials(&json, now_ms)?;

    {
        let mut cache = state.ai_usage_cache.lock().unwrap();
        let gated = cache.in_flight || cache.last_attempt.is_some_and(|t| t.elapsed() < cache.wait);
        if gated {
            return if cache.rows.is_empty() {
                Err(cache.last_error.clone().unwrap_or_else(|| "usage unavailable".to_string()))
            } else {
                Ok(cache.rows.clone())
            };
        }
        cache.in_flight = true;
        cache.last_attempt = Some(Instant::now());
        cache.wait = CACHE_WINDOW;
    } // guard dropped before the await

    let result = fetch_usage(&token).await;

    let mut cache = state.ai_usage_cache.lock().unwrap();
    cache.in_flight = false;
    match result {
        Ok(rows) => {
            cache.rows = rows;
            cache.last_error = None;
        }
        Err(e) => {
            cache.last_error = Some(match e {
                FetchError::RateLimited => {
                    cache.wait = RATE_LIMIT_BACKOFF;
                    "Claude usage endpoint is rate limited".to_string()
                }
                FetchError::Other(m) => m,
            });
        }
    }
    if cache.rows.is_empty() {
        Err(cache.last_error.clone().unwrap_or_else(|| "usage unavailable".to_string()))
    } else {
        Ok(cache.rows.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_windows_and_fable() {
        let v = json!({
            "five_hour": {"utilization": 30.0, "resets_at": "2026-01-20T13:00:00+00:00"},
            "seven_day": {"utilization": 63.5, "resets_at": null},
            "seven_day_fable": {"utilization": 41.0, "resets_at": "2026-01-22T04:00:00+00:00"}
        });
        let rows = parse_usage(&v);
        assert_eq!(rows.iter().map(|r| r.label.as_str()).collect::<Vec<_>>(), ["5h", "7d", "Fable"]);
        assert_eq!(rows[1].pct_used, 63.5);
        assert_eq!(rows[1].resets_at, None);
    }

    #[test]
    fn null_windows_are_dropped_not_fatal() {
        let v = json!({
            "five_hour": null,
            "seven_day": {"utilization": null, "resets_at": null},
            "seven_day_opus": null,
            "seven_day_fable": {"utilization": 12.0}
        });
        let rows = parse_usage(&v);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].label, "Fable");
    }

    #[test]
    fn finds_fable_in_limits_list() {
        let v = json!({
            "five_hour": {"utilization": 1.0},
            "limits": [{"name": "Opus weekly", "utilization": 5.0}, {"name": "Fable weekly", "utilization": 9.0}]
        });
        let rows = parse_usage(&v);
        assert_eq!(rows.last().unwrap().pct_used, 9.0);
    }

    #[test]
    fn rows_serialize_camel_case() {
        let s = serde_json::to_string(&UsageRow { label: "5h".into(), pct_used: 1.0, resets_at: None }).unwrap();
        assert!(s.contains("pctUsed") && s.contains("resetsAt"));
    }

    #[test]
    fn token_is_read_and_expiry_is_checked() {
        let j = r#"{"claudeAiOauth":{"accessToken":"tok","expiresAt":2000}}"#;
        assert_eq!(token_from_credentials(j, 1000).unwrap(), "tok");
        assert!(token_from_credentials(j, 3000).unwrap_err().contains("expired"));
        assert!(token_from_credentials("{}", 1).is_err());
    }

    #[test]
    fn read_file_rejects_relative_paths() {
        assert!(ai_usage_read_file("usage.json".to_string()).is_err());
    }
}
