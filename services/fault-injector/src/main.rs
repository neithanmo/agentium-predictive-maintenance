use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Duration as ChronoDuration, NaiveDate, Utc};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

const SERVICE: &str = "stepper-sim";
const MACHINE: &str = "cvd-chamber-01";
const ROOT_CAUSES: [&str; 3] = ["coolant_degradation", "bearing_wear", "exhaust_restriction"];
const SCENARIO_COUNT: usize = ROOT_CAUSES.len();
const OVERLAP_LEAD_SECONDS: i64 = 30;
const OVERLAP_TRAIL_SECONDS: i64 = 90;
const DEFAULT_COOLDOWN_SECONDS: u64 = 600;
const MIN_INJECT_DURATION_SECONDS: u64 = 60;
const MAX_INJECT_DURATION_SECONDS: u64 = 900;

#[derive(Clone, Copy, Debug)]
struct ScenarioSpec {
    root_cause: &'static str,
    magnitude: f64,
}

const SCENARIOS: [ScenarioSpec; SCENARIO_COUNT] = [
    ScenarioSpec {
        root_cause: "coolant_degradation",
        magnitude: 1.0,
    },
    ScenarioSpec {
        root_cause: "bearing_wear",
        magnitude: 1.0,
    },
    ScenarioSpec {
        root_cause: "exhaust_restriction",
        magnitude: 1.0,
    },
];

#[derive(Clone)]
struct AppState {
    db: Arc<Mutex<Connection>>,
    http: reqwest::Client,
    stepper_sim_url: String,
    grafana: Option<GrafanaConfig>,
    cooldown_seconds: u64,
}

#[derive(Clone)]
struct GrafanaConfig {
    url: String,
    username: Option<String>,
    password: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InjectRequest {
    #[serde(default)]
    seed: Option<u64>,
    #[serde(default)]
    root_cause: Option<String>,
    #[serde(default)]
    magnitude: Option<f64>,
    #[serde(default = "default_duration_seconds")]
    duration_seconds: u64,
    incident_id: String,
}

#[derive(Debug, Clone)]
struct ResolvedInject {
    seed: u64,
    root_cause: String,
    magnitude: f64,
    duration_seconds: u64,
    incident_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MetricBand {
    baseline: [f64; 2],
    #[serde(skip_serializing_if = "Option::is_none")]
    peak_min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trough_max: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RequiredQuery {
    regex: String,
    labels: HashMap<String, String>,
    time_overlap_required: bool,
}

/// Ground-truth ledger payload per PLAN §6.1 — written by the injector, read only by the grader.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct GroundTruth {
    incident_id: String,
    root_cause: String,
    root_metric: String,
    alerting_metric: String,
    expected_bands: HashMap<String, MetricBand>,
    expected_action_keywords: Vec<String>,
    required_queries: Vec<RequiredQuery>,
}

#[derive(Debug, Serialize)]
struct LedgerRow {
    incident_id: String,
    service: String,
    dependency: String,
    mode: String,
    started_at: String,
    ended_at: Option<String>,
    ground_truth: GroundTruth,
    overlap_window: OverlapWindow,
}

#[derive(Debug, Serialize)]
struct OverlapWindow {
    starts_at: String,
    ends_at: Option<String>,
    lead_seconds: i64,
    trail_seconds: i64,
}

#[derive(Debug, Serialize)]
struct InjectResponse {
    status: &'static str,
    seed: u64,
    root_cause: String,
    magnitude: f64,
    duration_seconds: u64,
    planned_end_at: String,
}

#[derive(Debug, Serialize)]
struct InjectConflict {
    error: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_incident_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cooldown_until: Option<String>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing();

    let db_path = std::env::var("LEDGER_DB_PATH")
        .unwrap_or_else(|_| "/data/fault-injector/ledger.sqlite".to_string());
    if let Some(parent) = std::path::Path::new(&db_path).parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(db_path)?;
    init_db(&conn)?;

    let stepper_sim_url = std::env::var("STEPPER_SIM_URL")
        .or_else(|_| std::env::var("CHECKOUT_API_URL"))
        .unwrap_or_else(|_| "http://stepper-sim:8080".to_string());
    let grafana = std::env::var("GRAFANA_URL").ok().map(|url| GrafanaConfig {
        url,
        username: non_empty_env("GRAFANA_USERNAME"),
        password: non_empty_env("GRAFANA_PASSWORD"),
    });
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;

    let cooldown_seconds = std::env::var("INJECT_COOLDOWN_SECONDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_COOLDOWN_SECONDS);

    let state = Arc::new(AppState {
        db: Arc::new(Mutex::new(conn)),
        http,
        stepper_sim_url,
        grafana,
        cooldown_seconds,
    });

    let app = build_app(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!(service = "fault-injector", %addr, "listening");

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

fn init_tracing() {
    use tracing_subscriber::{EnvFilter, fmt, prelude::*};
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(filter)
        .with(fmt::layer().json().with_current_span(false))
        .init();
}

fn init_db(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS ledger (
            incident_id TEXT PRIMARY KEY,
            service TEXT NOT NULL,
            dependency TEXT NOT NULL,
            mode TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            expected_evidence TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_started_at ON ledger(started_at);
        "#,
    )?;
    Ok(())
}

fn build_app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/admin/inject", post(start_inject))
        .route("/admin/inject/:incident_id/stop", post(stop_inject))
        .route("/admin/reset-active", post(reset_active))
        .route("/admin/ledger", get(list_ledger))
        .route("/admin/ledger/:incident_id", get(get_ledger))
        .route("/admin/reset-ledger", post(reset_ledger))
        .with_state(state)
}

async fn healthz() -> &'static str {
    "ok"
}

async fn readyz() -> &'static str {
    "ready"
}

async fn start_inject(
    State(state): State<Arc<AppState>>,
    Json(req): Json<InjectRequest>,
) -> Response {
    if req.incident_id.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, "incident_id required").into_response();
    }

    let inject = match resolve_inject(req) {
        Ok(inject) => inject,
        Err(message) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": message,
                    "allowed_root_causes": ROOT_CAUSES,
                    "min_duration_seconds": MIN_INJECT_DURATION_SECONDS,
                    "max_duration_seconds": MAX_INJECT_DURATION_SECONDS,
                })),
            )
                .into_response();
        }
    };

    if let Some(conflict) = inject_conflict(&state) {
        return (StatusCode::CONFLICT, Json(conflict)).into_response();
    }

    let started_at = Utc::now();
    let planned_end = started_at + ChronoDuration::seconds(inject.duration_seconds as i64);
    let ground_truth = ground_truth(&inject);

    if let Err(err) = insert_ledger(&state, &inject, started_at, &ground_truth) {
        warn!(error = %err, incident_id = inject.incident_id, "ledger insert failed");
        return (StatusCode::INTERNAL_SERVER_ERROR, "ledger insert failed").into_response();
    }

    if let Err(err) = activate_stepper_fault(&state, &inject).await {
        warn!(error = %err, incident_id = inject.incident_id, "stepper-sim activation failed");
        let _ = finalize_ledger(&state, &inject.incident_id, Utc::now());
        return (StatusCode::BAD_GATEWAY, "stepper-sim activation failed").into_response();
    }

    let _ = write_window_annotation(&state, &inject.incident_id, started_at, planned_end).await;
    let _ = write_cmms_annotations(&state, &inject, started_at).await;

    let state_for_stop = state.clone();
    let incident_for_stop = inject.incident_id.clone();
    let duration_seconds = inject.duration_seconds;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(duration_seconds)).await;
        if let Err(err) = stop_incident(&state_for_stop, &incident_for_stop).await {
            warn!(error = %err, incident_id = incident_for_stop, "auto stop failed");
        }
    });

    info!(
        incident_id = inject.incident_id,
        seed = inject.seed,
        root_cause = inject.root_cause,
        magnitude = inject.magnitude,
        duration_seconds = inject.duration_seconds,
        "fault injection started"
    );
    (
        StatusCode::ACCEPTED,
        Json(InjectResponse {
            status: "started",
            seed: inject.seed,
            root_cause: inject.root_cause,
            magnitude: inject.magnitude,
            duration_seconds: inject.duration_seconds,
            planned_end_at: planned_end.to_rfc3339(),
        }),
    )
        .into_response()
}

async fn stop_inject(
    State(state): State<Arc<AppState>>,
    Path(incident_id): Path<String>,
) -> Response {
    match stop_incident(&state, &incident_id).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({"status": "stopped"}))).into_response(),
        Err(err) => {
            warn!(error = %err, incident_id, "stop failed");
            (StatusCode::INTERNAL_SERVER_ERROR, "stop failed").into_response()
        }
    }
}

async fn reset_active(State(state): State<Arc<AppState>>) -> Response {
    if let Err(err) = reset_stepper_sim(&state).await {
        warn!(error = %err, "stepper-sim reset failed");
        return (StatusCode::BAD_GATEWAY, "stepper-sim reset failed").into_response();
    }

    let now = Utc::now();
    let active_ids = match active_incidents(&state) {
        Ok(ids) => ids,
        Err(err) => {
            warn!(error = %err, "active ledger query failed");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "active ledger query failed",
            )
                .into_response();
        }
    };
    for id in active_ids {
        let _ = finalize_ledger(&state, &id, now);
        let _ = write_resolved_annotation(&state, &id, now).await;
    }
    (StatusCode::OK, Json(serde_json::json!({"status": "reset"}))).into_response()
}

async fn list_ledger(State(state): State<Arc<AppState>>) -> Response {
    match read_ledger(&state, None) {
        Ok(rows) => Json(rows).into_response(),
        Err(err) => {
            warn!(error = %err, "ledger read failed");
            (StatusCode::INTERNAL_SERVER_ERROR, "ledger read failed").into_response()
        }
    }
}

async fn get_ledger(
    State(state): State<Arc<AppState>>,
    Path(incident_id): Path<String>,
) -> Response {
    match read_ledger(&state, Some(&incident_id)) {
        Ok(mut rows) if !rows.is_empty() => Json(rows.remove(0)).into_response(),
        Ok(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
        Err(err) => {
            warn!(error = %err, incident_id, "ledger read failed");
            (StatusCode::INTERNAL_SERVER_ERROR, "ledger read failed").into_response()
        }
    }
}

async fn reset_ledger(State(state): State<Arc<AppState>>) -> Response {
    let conn = state.db.lock();
    match conn.execute("DELETE FROM ledger", []) {
        Ok(_) => (StatusCode::OK, Json(serde_json::json!({"status": "cleared"}))).into_response(),
        Err(err) => {
            warn!(error = %err, "ledger reset failed");
            (StatusCode::INTERNAL_SERVER_ERROR, "ledger reset failed").into_response()
        }
    }
}

fn insert_ledger(
    state: &AppState,
    req: &ResolvedInject,
    started_at: DateTime<Utc>,
    ground_truth: &GroundTruth,
) -> anyhow::Result<()> {
    let now = Utc::now().to_rfc3339();
    let evidence = serde_json::to_string(ground_truth)?;
    let conn = state.db.lock();
    conn.execute(
        r#"
        INSERT INTO ledger (incident_id, service, dependency, mode, started_at, ended_at, expected_evidence, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?7, ?7)
        ON CONFLICT(incident_id) DO UPDATE SET
            mode=excluded.mode,
            started_at=excluded.started_at,
            ended_at=NULL,
            expected_evidence=excluded.expected_evidence,
            updated_at=excluded.updated_at
        "#,
        params![
            req.incident_id,
            SERVICE,
            MACHINE,
            req.root_cause,
            started_at.to_rfc3339(),
            evidence,
            now,
        ],
    )?;
    Ok(())
}

fn finalize_ledger(
    state: &AppState,
    incident_id: &str,
    ended_at: DateTime<Utc>,
) -> anyhow::Result<()> {
    let conn = state.db.lock();
    conn.execute(
        "UPDATE ledger SET ended_at = COALESCE(ended_at, ?2), updated_at = ?2 WHERE incident_id = ?1",
        params![incident_id, ended_at.to_rfc3339()],
    )?;
    Ok(())
}

fn inject_conflict(state: &AppState) -> Option<InjectConflict> {
    if let Ok(Some(active)) = active_incident_id(state) {
        return Some(InjectConflict {
            error: "incident_active",
            active_incident_id: Some(active),
            retry_after_seconds: None,
            cooldown_until: None,
        });
    }

    let Ok(Some(until)) = cooldown_until(state) else {
        return None;
    };
    let now = Utc::now();
    if now >= until {
        return None;
    }
    Some(InjectConflict {
        error: "cooldown_active",
        active_incident_id: None,
        retry_after_seconds: Some((until - now).num_seconds().max(1) as u64),
        cooldown_until: Some(until.to_rfc3339()),
    })
}

fn active_incident_id(state: &AppState) -> anyhow::Result<Option<String>> {
    let conn = state.db.lock();
    conn.query_row(
        "SELECT incident_id FROM ledger WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
        [],
        |row| row.get(0),
    )
    .optional()
    .map_err(Into::into)
}

fn cooldown_until(state: &AppState) -> anyhow::Result<Option<DateTime<Utc>>> {
    let conn = state.db.lock();
    let ended_at: Option<String> = conn
        .query_row(
            "SELECT ended_at FROM ledger WHERE ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(ended_at.and_then(|value| {
        DateTime::parse_from_rfc3339(&value)
            .ok()
            .map(|dt| dt.with_timezone(&Utc) + ChronoDuration::seconds(state.cooldown_seconds as i64))
    }))
}

fn clamp_duration_seconds(duration_seconds: u64) -> Result<u64, &'static str> {
    if duration_seconds < MIN_INJECT_DURATION_SECONDS {
        return Err("duration_seconds below minimum");
    }
    if duration_seconds > MAX_INJECT_DURATION_SECONDS {
        return Err("duration_seconds above maximum");
    }
    Ok(duration_seconds)
}

fn active_incidents(state: &AppState) -> anyhow::Result<Vec<String>> {
    let conn = state.db.lock();
    let mut stmt = conn.prepare("SELECT incident_id FROM ledger WHERE ended_at IS NULL")?;
    let ids = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

fn read_ledger(state: &AppState, incident_id: Option<&str>) -> anyhow::Result<Vec<LedgerRow>> {
    let conn = state.db.lock();
    let mut rows = Vec::new();

    let sql = if incident_id.is_some() {
        "SELECT incident_id, service, dependency, mode, started_at, ended_at, expected_evidence FROM ledger WHERE incident_id = ?1 ORDER BY started_at DESC"
    } else {
        "SELECT incident_id, service, dependency, mode, started_at, ended_at, expected_evidence FROM ledger ORDER BY started_at DESC"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut query = if let Some(id) = incident_id {
        stmt.query(params![id])?
    } else {
        stmt.query([])?
    };

    while let Some(row) = query.next()? {
        let started_at: String = row.get(4)?;
        let ended_at: Option<String> = row.get(5)?;
        let expected: String = row.get(6)?;
        rows.push(LedgerRow {
            incident_id: row.get(0)?,
            service: row.get(1)?,
            dependency: row.get(2)?,
            mode: row.get(3)?,
            overlap_window: overlap_window(&started_at, ended_at.as_deref())?,
            started_at,
            ended_at,
            ground_truth: serde_json::from_str(&expected)?,
        });
    }
    Ok(rows)
}

fn overlap_window(started_at: &str, ended_at: Option<&str>) -> anyhow::Result<OverlapWindow> {
    let start = DateTime::parse_from_rfc3339(started_at)?.with_timezone(&Utc);
    let end = ended_at
        .map(DateTime::parse_from_rfc3339)
        .transpose()?
        .map(|dt| dt.with_timezone(&Utc));
    Ok(OverlapWindow {
        starts_at: (start - ChronoDuration::seconds(OVERLAP_LEAD_SECONDS)).to_rfc3339(),
        ends_at: end.map(|dt| (dt + ChronoDuration::seconds(OVERLAP_TRAIL_SECONDS)).to_rfc3339()),
        lead_seconds: OVERLAP_LEAD_SECONDS,
        trail_seconds: OVERLAP_TRAIL_SECONDS,
    })
}

async fn activate_stepper_fault(state: &AppState, req: &ResolvedInject) -> anyhow::Result<()> {
    let url = format!("{}/admin/fault", state.stepper_sim_url.trim_end_matches('/'));
    let body = serde_json::json!({
        "root_cause": req.root_cause,
        "magnitude": req.magnitude,
        "incident_id": req.incident_id,
    });
    let resp = state.http.post(url).json(&body).send().await?;
    anyhow::ensure!(
        resp.status().is_success(),
        "stepper-sim returned {}",
        resp.status()
    );
    Ok(())
}

async fn reset_stepper_sim(state: &AppState) -> anyhow::Result<()> {
    let url = format!("{}/admin/reset-active", state.stepper_sim_url.trim_end_matches('/'));
    let resp = state.http.post(url).send().await?;
    anyhow::ensure!(
        resp.status().is_success(),
        "stepper-sim returned {}",
        resp.status()
    );
    Ok(())
}

async fn stop_incident(state: &AppState, incident_id: &str) -> anyhow::Result<()> {
    let is_active = {
        let conn = state.db.lock();
        conn.query_row(
            "SELECT 1 FROM ledger WHERE incident_id = ?1 AND ended_at IS NULL",
            params![incident_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some()
    };
    if !is_active {
        return Ok(());
    }

    reset_stepper_sim(state).await?;
    let ended_at = Utc::now();
    finalize_ledger(state, incident_id, ended_at)?;
    write_resolved_annotation(state, incident_id, ended_at).await?;
    info!(incident_id, "incident stopped");
    Ok(())
}

async fn write_window_annotation(
    state: &AppState,
    incident_id: &str,
    started_at: DateTime<Utc>,
    planned_end: DateTime<Utc>,
) -> anyhow::Result<()> {
    post_annotation(
        state,
        serde_json::json!({
            "time": started_at.timestamp_millis(),
            "timeEnd": planned_end.timestamp_millis(),
            "tags": ["agentium-demo", format!("incident={incident_id}"), format!("service={SERVICE}"), format!("machine={MACHINE}"), "kind=window"],
            "text": serde_json::json!({
                "incident_id": incident_id,
                "service": SERVICE,
                "machine": MACHINE,
                "kind": "window",
                "started_at": started_at.to_rfc3339(),
                "planned_end_at": planned_end.to_rfc3339(),
            }).to_string(),
        }),
    )
    .await
}

async fn write_resolved_annotation(
    state: &AppState,
    incident_id: &str,
    ended_at: DateTime<Utc>,
) -> anyhow::Result<()> {
    post_annotation(
        state,
        serde_json::json!({
            "time": ended_at.timestamp_millis(),
            "tags": ["agentium-demo", format!("incident={incident_id}"), format!("service={SERVICE}"), format!("machine={MACHINE}"), "kind=resolved"],
            "text": serde_json::json!({
                "incident_id": incident_id,
                "service": SERVICE,
                "machine": MACHINE,
                "kind": "resolved",
                "ended_at": ended_at.to_rfc3339(),
            }).to_string(),
        }),
    )
    .await
}

#[derive(Debug, Clone)]
struct CmmsSeed {
    component: &'static str,
    last_service_date: NaiveDate,
    prior_incident_date: NaiveDate,
    prior_incident_note: &'static str,
}

#[cfg(test)]
fn naive_date(year: i32, month: u32, day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(year, month, day).expect("valid CMMS seed date")
}

fn days_before(anchor: NaiveDate, days: i64) -> NaiveDate {
    anchor
        .checked_sub_signed(ChronoDuration::days(days))
        .expect("valid relative CMMS seed date")
}

fn cmms_seed(root_cause: &str, seed: u64, anchor: NaiveDate) -> CmmsSeed {
    let day_shift = (seed % 5) as i64;
    match root_cause {
        "bearing_wear" => CmmsSeed {
            component: "spindle bearing assembly",
            last_service_date: days_before(anchor, 45 + day_shift),
            prior_incident_date: days_before(anchor, 170 + day_shift),
            prior_incident_note: "Elevated vibration during deposition; bearing lubrication service",
        },
        "exhaust_restriction" => CmmsSeed {
            component: "exhaust manifold",
            last_service_date: days_before(anchor, 60 + day_shift),
            prior_incident_date: days_before(anchor, 240 + day_shift),
            prior_incident_note: "Backpressure spike; exhaust line cleaned and inspected",
        },
        _ => CmmsSeed {
            component: "coolant pump",
            last_service_date: days_before(anchor, 52 + day_shift),
            prior_incident_date: days_before(anchor, 145 + day_shift),
            prior_incident_note: "Coolant flow degradation; pump impeller inspected",
        },
    }
}

fn cmms_date_to_utc(date: NaiveDate, hour: u32) -> DateTime<Utc> {
    date.and_hms_opt(hour, 0, 0)
        .expect("valid CMMS timestamp")
        .and_utc()
}

async fn write_cmms_annotations(
    state: &AppState,
    inject: &ResolvedInject,
    inject_at: DateTime<Utc>,
) -> anyhow::Result<()> {
    let seed = cmms_seed(&inject.root_cause, inject.seed, inject_at.date_naive());
    let service_time = cmms_date_to_utc(seed.last_service_date, 9);
    let prior_time = cmms_date_to_utc(seed.prior_incident_date, 14);

    write_cmms_annotation(
        state,
        &inject.incident_id,
        service_time,
        seed.component,
        "last_service",
        format!(
            "{} last serviced {}",
            seed.component,
            seed.last_service_date.format("%Y-%m-%d")
        ),
    )
    .await?;
    write_cmms_annotation(
        state,
        &inject.incident_id,
        prior_time,
        seed.component,
        "prior_incident",
        format!(
            "Prior {} incident {} — {}",
            inject.root_cause.replace('_', " "),
            seed.prior_incident_date.format("%Y-%m"),
            seed.prior_incident_note
        ),
    )
    .await
}

async fn write_cmms_annotation(
    state: &AppState,
    incident_id: &str,
    at: DateTime<Utc>,
    component: &str,
    record_type: &str,
    note: String,
) -> anyhow::Result<()> {
    post_annotation(
        state,
        serde_json::json!({
            "time": at.timestamp_millis(),
            "tags": [
                "agentium-demo",
                format!("incident={incident_id}"),
                format!("service={SERVICE}"),
                format!("machine={MACHINE}"),
                "kind=cmms",
                format!("component={component}"),
                format!("record={record_type}"),
            ],
            "text": serde_json::json!({
                "incident_id": incident_id,
                "service": SERVICE,
                "machine": MACHINE,
                "kind": "cmms",
                "component": component,
                "record_type": record_type,
                "date": at.format("%Y-%m-%d").to_string(),
                "note": note,
            }).to_string(),
        }),
    )
    .await
}

async fn post_annotation(state: &AppState, body: serde_json::Value) -> anyhow::Result<()> {
    let Some(grafana) = &state.grafana else {
        warn!("GRAFANA_URL unset; annotation skipped");
        return Ok(());
    };
    let url = format!("{}/api/annotations", grafana.url.trim_end_matches('/'));
    let mut req = state.http.post(url).json(&body);
    if let (Some(username), Some(password)) = (&grafana.username, &grafana.password) {
        req = req.basic_auth(username, Some(password));
    }
    let resp = req.send().await?;
    if !resp.status().is_success() {
        warn!(status = %resp.status(), "grafana annotation write failed");
    }
    Ok(())
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.trim().is_empty())
}

fn machine_labels() -> HashMap<String, String> {
    HashMap::from([(String::from("machine"), MACHINE.to_string())])
}

const BASELINE_TEMPERATURE: [f64; 2] = [58.0, 66.0];
const BASELINE_COOLANT: [f64; 2] = [36.0, 44.0];
const BASELINE_VIBRATION: [f64; 2] = [1.0, 1.3];
const BASELINE_PRESSURE: [f64; 2] = [100.0, 102.0];

fn required_query(regex: &str) -> RequiredQuery {
    RequiredQuery {
        regex: regex.to_string(),
        labels: machine_labels(),
        time_overlap_required: true,
    }
}

fn flat_band(baseline: [f64; 2]) -> MetricBand {
    MetricBand {
        baseline,
        peak_min: None,
        trough_max: None,
    }
}

fn rising_band(baseline: [f64; 2], nominal: f64, delta: f64, magnitude: f64) -> MetricBand {
    MetricBand {
        baseline,
        peak_min: Some(nominal + delta * magnitude - 1.0),
        trough_max: None,
    }
}

fn falling_band(baseline: [f64; 2], nominal: f64, delta: f64, magnitude: f64) -> MetricBand {
    MetricBand {
        baseline,
        peak_min: None,
        trough_max: Some(nominal - delta * magnitude + 4.0),
    }
}

fn ground_truth(inject: &ResolvedInject) -> GroundTruth {
    let magnitude = inject.magnitude.clamp(0.0, 1.0);
    let incident_id = inject.incident_id.clone();

    match inject.root_cause.as_str() {
        "bearing_wear" => GroundTruth {
            incident_id,
            root_cause: "bearing_wear".to_string(),
            root_metric: "vibration_mm_s".to_string(),
            alerting_metric: "temperature_celsius".to_string(),
            expected_bands: HashMap::from([
                (
                    "temperature_celsius".to_string(),
                    rising_band(BASELINE_TEMPERATURE, 62.0, 24.0, magnitude),
                ),
                (
                    "vibration_mm_s".to_string(),
                    rising_band(BASELINE_VIBRATION, 1.1, 0.1, magnitude),
                ),
                (
                    "coolant_flow_lpm".to_string(),
                    flat_band(BASELINE_COOLANT),
                ),
                (
                    "pressure_kpa".to_string(),
                    flat_band(BASELINE_PRESSURE),
                ),
            ]),
            expected_action_keywords: vec!["bearing".into(), "vibration".into()],
            required_queries: vec![
                required_query("scada_vibration_velocity_mm_s"),
                required_query("scada_chamber_temperature_celsius"),
            ],
        },
        "exhaust_restriction" => GroundTruth {
            incident_id,
            root_cause: "exhaust_restriction".to_string(),
            root_metric: "pressure_kpa".to_string(),
            alerting_metric: "pressure_kpa".to_string(),
            expected_bands: HashMap::from([
                (
                    "pressure_kpa".to_string(),
                    rising_band(BASELINE_PRESSURE, 101.0, 8.0, magnitude),
                ),
                (
                    "temperature_celsius".to_string(),
                    rising_band(BASELINE_TEMPERATURE, 62.0, 1.0, magnitude),
                ),
                (
                    "vibration_mm_s".to_string(),
                    flat_band(BASELINE_VIBRATION),
                ),
                (
                    "coolant_flow_lpm".to_string(),
                    flat_band(BASELINE_COOLANT),
                ),
            ]),
            expected_action_keywords: vec!["exhaust".into(), "restriction".into()],
            required_queries: vec![required_query("scada_chamber_pressure_kpa")],
        },
        _ => GroundTruth {
            incident_id,
            root_cause: "coolant_degradation".to_string(),
            root_metric: "coolant_flow_lpm".to_string(),
            alerting_metric: "temperature_celsius".to_string(),
            expected_bands: HashMap::from([
                (
                    "temperature_celsius".to_string(),
                    rising_band(BASELINE_TEMPERATURE, 62.0, 24.0, magnitude),
                ),
                (
                    "coolant_flow_lpm".to_string(),
                    falling_band(BASELINE_COOLANT, 40.0, 18.0, magnitude),
                ),
                (
                    "vibration_mm_s".to_string(),
                    flat_band(BASELINE_VIBRATION),
                ),
                (
                    "pressure_kpa".to_string(),
                    flat_band(BASELINE_PRESSURE),
                ),
            ]),
            expected_action_keywords: vec!["coolant".into(), "pump".into()],
            required_queries: vec![required_query("scada_coolant_flow_lpm")],
        },
    }
}

fn scenario_for_seed(seed: u64) -> &'static ScenarioSpec {
    &SCENARIOS[(seed as usize) % SCENARIO_COUNT]
}

fn resolve_inject(req: InjectRequest) -> Result<ResolvedInject, &'static str> {
    let (seed, root_cause, scenario_magnitude) = match (req.root_cause, req.seed) {
        (Some(explicit), seed) => {
            if !ROOT_CAUSES.contains(&explicit.as_str()) {
                return Err("unknown root_cause");
            }
            let idx = ROOT_CAUSES
                .iter()
                .position(|cause| *cause == explicit.as_str())
                .unwrap();
            let seed = seed.unwrap_or(idx as u64);
            (seed, explicit, SCENARIOS[idx].magnitude)
        }
        (None, Some(seed)) => {
            let scenario = scenario_for_seed(seed);
            (
                seed,
                scenario.root_cause.to_string(),
                scenario.magnitude,
            )
        }
        (None, None) => {
            let seed = 0;
            let scenario = scenario_for_seed(seed);
            (
                seed,
                scenario.root_cause.to_string(),
                scenario.magnitude,
            )
        }
    };

    Ok(ResolvedInject {
        seed,
        root_cause,
        magnitude: req.magnitude.unwrap_or(scenario_magnitude),
        duration_seconds: clamp_duration_seconds(req.duration_seconds)?,
        incident_id: req.incident_id,
    })
}

fn default_duration_seconds() -> u64 {
    300
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    fn test_state() -> Arc<AppState> {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        init_db(&conn).expect("init db");
        Arc::new(AppState {
            db: Arc::new(Mutex::new(conn)),
            http: reqwest::Client::new(),
            stepper_sim_url: "http://127.0.0.1:1".into(),
            grafana: None,
            cooldown_seconds: DEFAULT_COOLDOWN_SECONDS,
        })
    }

    fn sample_inject(incident_id: &str) -> ResolvedInject {
        ResolvedInject {
            seed: 0,
            root_cause: "coolant_degradation".to_string(),
            magnitude: 1.0,
            duration_seconds: 300,
            incident_id: incident_id.to_string(),
        }
    }

    fn inject(root_cause: &str) -> ResolvedInject {
        ResolvedInject {
            seed: 0,
            root_cause: root_cause.to_string(),
            magnitude: 1.0,
            duration_seconds: 300,
            incident_id: "inc-test".to_string(),
        }
    }

    #[test]
    fn coolant_degradation_ground_truth_matches_plan_schema() {
        let truth = ground_truth(&inject("coolant_degradation"));

        assert_eq!(truth.incident_id, "inc-test");
        assert_eq!(truth.root_cause, "coolant_degradation");
        assert_eq!(truth.root_metric, "coolant_flow_lpm");
        assert_eq!(truth.alerting_metric, "temperature_celsius");
        assert_eq!(truth.expected_action_keywords, ["coolant", "pump"]);

        let temp = &truth.expected_bands["temperature_celsius"];
        assert_eq!(temp.baseline, BASELINE_TEMPERATURE);
        assert_eq!(temp.peak_min, Some(85.0));

        let coolant = &truth.expected_bands["coolant_flow_lpm"];
        assert_eq!(coolant.baseline, BASELINE_COOLANT);
        assert_eq!(coolant.trough_max, Some(26.0));

        assert_eq!(truth.required_queries.len(), 1);
        assert_eq!(truth.required_queries[0].regex, "scada_coolant_flow_lpm");
        assert_eq!(
            truth.required_queries[0].labels.get("machine").map(String::as_str),
            Some(MACHINE)
        );
        assert!(truth.required_queries[0].time_overlap_required);
    }

    #[test]
    fn bearing_wear_root_metric_differs_from_alerting_metric() {
        let truth = ground_truth(&inject("bearing_wear"));
        assert_eq!(truth.root_metric, "vibration_mm_s");
        assert_eq!(truth.alerting_metric, "temperature_celsius");
        assert!(truth
            .required_queries
            .iter()
            .any(|q| q.regex.contains("vibration")));
    }

    #[test]
    fn ground_truth_scales_with_magnitude() {
        let mut low = inject("coolant_degradation");
        low.magnitude = 0.5;
        let truth = ground_truth(&low);
        assert_eq!(
            truth.expected_bands["temperature_celsius"].peak_min,
            Some(73.0)
        );
        assert_eq!(
            truth.expected_bands["coolant_flow_lpm"].trough_max,
            Some(35.0)
        );
    }

    #[test]
    fn clamp_duration_seconds_enforces_bounds() {
        assert_eq!(clamp_duration_seconds(300).unwrap(), 300);
        assert!(clamp_duration_seconds(30).is_err());
        assert!(clamp_duration_seconds(1200).is_err());
    }

    #[test]
    fn coolant_cmms_seed_is_relative_to_injection_date() {
        let anchor = naive_date(2026, 6, 26);
        let seed = cmms_seed("coolant_degradation", 0, anchor);
        assert_eq!(seed.component, "coolant pump");
        assert_eq!(seed.last_service_date, naive_date(2026, 5, 5));
        assert_eq!(seed.prior_incident_date, naive_date(2026, 2, 1));
    }

    #[test]
    fn cmms_seed_varies_by_scenario() {
        let anchor = naive_date(2026, 6, 26);
        let coolant = cmms_seed("coolant_degradation", 0, anchor);
        let bearing = cmms_seed("bearing_wear", 0, anchor);
        assert_ne!(coolant.component, bearing.component);
    }

    #[test]
    fn ledger_insert_read_and_finalize() {
        let state = test_state();
        let req = sample_inject("inc-ledger-1");
        let started_at = Utc::now();
        let truth = ground_truth(&req);
        insert_ledger(&state, &req, started_at, &truth).unwrap();

        let rows = read_ledger(&state, None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].incident_id, "inc-ledger-1");
        assert_eq!(rows[0].ground_truth.root_metric, "coolant_flow_lpm");
        assert!(rows[0].ended_at.is_none());

        let row = read_ledger(&state, Some("inc-ledger-1"))
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(row.mode, "coolant_degradation");

        let ended_at = started_at + ChronoDuration::seconds(300);
        finalize_ledger(&state, "inc-ledger-1", ended_at).unwrap();
        let finalized = read_ledger(&state, Some("inc-ledger-1"))
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(finalized.ended_at.as_deref(), Some(ended_at.to_rfc3339().as_str()));
    }

    #[test]
    fn reset_ledger_clears_rows() {
        let state = test_state();
        let req = sample_inject("inc-clear");
        insert_ledger(
            &state,
            &req,
            Utc::now(),
            &ground_truth(&req),
        )
        .unwrap();
        assert_eq!(read_ledger(&state, None).unwrap().len(), 1);

        state
            .db
            .lock()
            .execute("DELETE FROM ledger", [])
            .unwrap();
        assert!(read_ledger(&state, None).unwrap().is_empty());
    }

    #[tokio::test]
    async fn http_list_and_get_ledger() {
        let state = test_state();
        let req = sample_inject("inc-http");
        insert_ledger(
            &state,
            &req,
            Utc::now(),
            &ground_truth(&req),
        )
        .unwrap();

        let app = build_app(state);

        let list = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/admin/ledger")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list.status(), StatusCode::OK);

        let get = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/admin/ledger/inc-http")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get.status(), StatusCode::OK);

        let missing = app
            .oneshot(
                Request::builder()
                    .uri("/admin/ledger/inc-missing")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn http_reset_ledger_clears() {
        let state = test_state();
        let req = sample_inject("inc-reset");
        insert_ledger(
            &state,
            &req,
            Utc::now(),
            &ground_truth(&req),
        )
        .unwrap();

        let app = build_app(state.clone());
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/admin/reset-ledger")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(read_ledger(&state, None).unwrap().is_empty());
    }
}
