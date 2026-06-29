use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use parking_lot::RwLock;
use prometheus::{Encoder, GaugeVec, Registry, TextEncoder};
use rand::{Rng, SeedableRng, rngs::StdRng};
use serde::{Deserialize, Serialize};
use tracing::info;

const SERVICE: &str = "stepper-sim";
const MACHINE: &str = "cvd-chamber-01";
const LINE: &str = "fab-a";

const ROOT_CAUSES: [&str; 3] = ["coolant_degradation", "bearing_wear", "exhaust_restriction"];
const TELEMETRY_TICK_MS: u64 = 1_000;
const MES_LOG_INTERVAL_TICKS: u64 = 10;
const MES_RECIPE: &str = "CVD-OXIDE-7";
const MES_STEPS: [&str; 4] = ["load", "deposition", "anneal", "unload"];
const DEFAULT_FAULT_RAMP_SECS: f64 = 60.0;
const DEFAULT_FAULT_PLATEAU_SECS: f64 = 300.0;
const DEFAULT_FAULT_RECOVERY_SECS: f64 = 120.0;

#[derive(Clone, Copy, Debug)]
struct SensorSetpoints {
    temperature_c: f64,
    vibration_mm_s: f64,
    pressure_kpa: f64,
    coolant_flow_lpm: f64,
    wafer_throughput_per_hour: f64,
}

impl Default for SensorSetpoints {
    fn default() -> Self {
        Self {
            temperature_c: 62.0,
            vibration_mm_s: 1.1,
            pressure_kpa: 101.0,
            coolant_flow_lpm: 40.0,
            wafer_throughput_per_hour: 48.0,
        }
    }
}

impl SensorSetpoints {
    fn noise_stddev() -> Self {
        Self {
            temperature_c: 0.8,
            vibration_mm_s: 0.05,
            pressure_kpa: 0.4,
            coolant_flow_lpm: 0.6,
            wafer_throughput_per_hour: 1.5,
        }
    }

    fn apply_fault(root_cause: RootCause, severity: f64) -> Self {
        let baseline = Self::default();
        let s = severity.clamp(0.0, 1.0);

        match root_cause {
            RootCause::CoolantDegradation => Self {
                temperature_c: baseline.temperature_c + 24.0 * s,
                vibration_mm_s: baseline.vibration_mm_s + 0.1 * s,
                pressure_kpa: baseline.pressure_kpa + 1.0 * s,
                coolant_flow_lpm: baseline.coolant_flow_lpm - 18.0 * s,
                wafer_throughput_per_hour: baseline.wafer_throughput_per_hour - 6.0 * s,
            },
            RootCause::BearingWear => Self {
                temperature_c: baseline.temperature_c + 24.0 * s,
                vibration_mm_s: baseline.vibration_mm_s + 0.1 * s,
                pressure_kpa: baseline.pressure_kpa + 1.0 * s,
                coolant_flow_lpm: baseline.coolant_flow_lpm,
                wafer_throughput_per_hour: baseline.wafer_throughput_per_hour - 4.0 * s,
            },
            RootCause::ExhaustRestriction => Self {
                temperature_c: baseline.temperature_c + 1.0 * s,
                vibration_mm_s: baseline.vibration_mm_s + 0.05 * s,
                pressure_kpa: baseline.pressure_kpa + 8.0 * s,
                coolant_flow_lpm: baseline.coolant_flow_lpm,
                wafer_throughput_per_hour: baseline.wafer_throughput_per_hour - 3.0 * s,
            },
        }
    }
}

fn smoothstep(x: f64) -> f64 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

fn env_f64(name: &str, default: f64) -> f64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v: &f64| v.is_finite() && *v > 0.0)
        .unwrap_or(default)
}

fn fault_ramp_secs() -> f64 {
    env_f64("FAULT_RAMP_SECS", DEFAULT_FAULT_RAMP_SECS)
}

fn fault_plateau_secs() -> f64 {
    env_f64("FAULT_PLATEAU_SECS", DEFAULT_FAULT_PLATEAU_SECS)
}

fn fault_recovery_secs() -> f64 {
    env_f64("FAULT_RECOVERY_SECS", DEFAULT_FAULT_RECOVERY_SECS)
}

fn fault_severity(elapsed: Duration) -> f64 {
    let t = elapsed.as_secs_f64();
    let ramp_end = fault_ramp_secs();
    let plateau_end = ramp_end + fault_plateau_secs();
    let recovery_end = plateau_end + fault_recovery_secs();

    if t <= 0.0 {
        return 0.0;
    }
    if t < ramp_end {
        return smoothstep(t / ramp_end);
    }
    if t < plateau_end {
        return 1.0;
    }
    if t < recovery_end {
        let recovery_t = (t - plateau_end) / fault_recovery_secs();
        return 1.0 - smoothstep(recovery_t);
    }
    0.0
}

fn effective_magnitude(profile: &FaultProfile) -> f64 {
    if profile.magnitude > 0.0 {
        profile.magnitude
    } else {
        1.0
    }
}

fn setpoints_for_active_fault(active: &ActiveFault) -> SensorSetpoints {
    let root_cause = active
        .profile
        .root_cause
        .expect("active fault must include root_cause");
    let severity = fault_severity(active.elapsed()) * effective_magnitude(&active.profile);
    SensorSetpoints::apply_fault(root_cause, severity)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RootCause {
    CoolantDegradation,
    BearingWear,
    ExhaustRestriction,
}

impl RootCause {
    fn as_str(self) -> &'static str {
        match self {
            Self::CoolantDegradation => "coolant_degradation",
            Self::BearingWear => "bearing_wear",
            Self::ExhaustRestriction => "exhaust_restriction",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "coolant_degradation" => Some(Self::CoolantDegradation),
            "bearing_wear" => Some(Self::BearingWear),
            "exhaust_restriction" => Some(Self::ExhaustRestriction),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct FaultProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root_cause: Option<RootCause>,
    #[serde(default)]
    magnitude: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    incident_id: Option<String>,
}

#[derive(Clone, Debug)]
struct ActiveFault {
    profile: FaultProfile,
    started_at: Instant,
}

impl Default for FaultProfile {
    fn default() -> Self {
        Self::healthy()
    }
}

impl FaultProfile {
    fn healthy() -> Self {
        Self {
            root_cause: None,
            magnitude: 0.0,
            incident_id: None,
        }
    }

    fn is_active(&self) -> bool {
        self.root_cause.is_some()
    }
}

#[derive(Debug, Deserialize)]
struct SetFaultRequest {
    root_cause: String,
    magnitude: f64,
    incident_id: String,
}

impl ActiveFault {
    fn new(profile: FaultProfile) -> Self {
        Self {
            profile,
            started_at: Instant::now(),
        }
    }

    fn elapsed(&self) -> Duration {
        self.started_at.elapsed()
    }
}

struct AppState {
    fault: RwLock<Option<ActiveFault>>,
    metrics: Metrics,
}

impl AppState {
    fn apply_fault_profile(&self, profile: FaultProfile) {
        let active = if profile.is_active() {
            Some(ActiveFault::new(profile.clone()))
        } else {
            None
        };
        *self.fault.write() = active;
        self.metrics.set_fault_active(MACHINE, &profile);
    }

    fn reset_fault_profile(&self) {
        self.apply_fault_profile(FaultProfile::healthy());
    }
}

struct Metrics {
    registry: Registry,
    chamber_temperature_celsius: GaugeVec,
    vibration_velocity_mm_s: GaugeVec,
    chamber_pressure_kpa: GaugeVec,
    coolant_flow_lpm: GaugeVec,
    wafer_throughput_per_hour: GaugeVec,
    fault_active: GaugeVec,
}

impl Metrics {
    fn new() -> Self {
        let registry = Registry::new();
        let chamber_temperature_celsius = GaugeVec::new(
            prometheus::Opts::new(
                "scada_chamber_temperature_celsius",
                "Chamber temperature in degrees Celsius",
            ),
            &["machine", "line"],
        )
        .unwrap();
        let vibration_velocity_mm_s = GaugeVec::new(
            prometheus::Opts::new(
                "scada_vibration_velocity_mm_s",
                "Vibration velocity in millimeters per second",
            ),
            &["machine", "line"],
        )
        .unwrap();
        let chamber_pressure_kpa = GaugeVec::new(
            prometheus::Opts::new(
                "scada_chamber_pressure_kpa",
                "Chamber pressure in kilopascals",
            ),
            &["machine", "line"],
        )
        .unwrap();
        let coolant_flow_lpm = GaugeVec::new(
            prometheus::Opts::new(
                "scada_coolant_flow_lpm",
                "Coolant flow rate in liters per minute",
            ),
            &["machine", "line"],
        )
        .unwrap();
        let wafer_throughput_per_hour = GaugeVec::new(
            prometheus::Opts::new(
                "scada_wafer_throughput_per_hour",
                "Wafer throughput in wafers per hour",
            ),
            &["machine", "line"],
        )
        .unwrap();
        let fault_active = GaugeVec::new(
            prometheus::Opts::new(
                "scada_fault_active",
                "Active fault injection flag (1 = active)",
            ),
            &["machine", "root_cause"],
        )
        .unwrap();

        registry
            .register(Box::new(chamber_temperature_celsius.clone()))
            .unwrap();
        registry
            .register(Box::new(vibration_velocity_mm_s.clone()))
            .unwrap();
        registry
            .register(Box::new(chamber_pressure_kpa.clone()))
            .unwrap();
        registry
            .register(Box::new(coolant_flow_lpm.clone()))
            .unwrap();
        registry
            .register(Box::new(wafer_throughput_per_hour.clone()))
            .unwrap();
        registry.register(Box::new(fault_active.clone())).unwrap();

        Self {
            registry,
            chamber_temperature_celsius,
            vibration_velocity_mm_s,
            chamber_pressure_kpa,
            coolant_flow_lpm,
            wafer_throughput_per_hour,
            fault_active,
        }
    }

    fn init_fault_gauges(&self, machine: &str) {
        self.set_fault_active(machine, &FaultProfile::healthy());
    }

    fn set_fault_active(&self, machine: &str, profile: &FaultProfile) {
        for root_cause in ROOT_CAUSES {
            let active = profile
                .root_cause
                .is_some_and(|cause| cause.as_str() == root_cause);
            self.fault_active
                .with_label_values(&[machine, root_cause])
                .set(if active { 1.0 } else { 0.0 });
        }
    }

    fn publish_sensors(&self, machine: &str, line: &str, sample: &SensorSample) {
        self.chamber_temperature_celsius
            .with_label_values(&[machine, line])
            .set(sample.temperature_c);
        self.vibration_velocity_mm_s
            .with_label_values(&[machine, line])
            .set(sample.vibration_mm_s);
        self.chamber_pressure_kpa
            .with_label_values(&[machine, line])
            .set(sample.pressure_kpa);
        self.coolant_flow_lpm
            .with_label_values(&[machine, line])
            .set(sample.coolant_flow_lpm);
        self.wafer_throughput_per_hour
            .with_label_values(&[machine, line])
            .set(sample.wafer_throughput_per_hour);
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing();

    let metrics = Metrics::new();
    metrics.init_fault_gauges(MACHINE);

    let state = Arc::new(AppState {
        fault: RwLock::new(None),
        metrics,
    });

    {
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            telemetry_loop(state).await;
        });
    }

    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics_handler))
        .route("/admin/fault", post(set_fault))
        .route("/admin/reset-active", post(reset_active))
        .with_state(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!(service = SERVICE, %addr, "listening");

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

fn telemetry_tick_ms() -> u64 {
    std::env::var("TELEMETRY_TICK_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(TELEMETRY_TICK_MS)
}

fn gaussian(rng: &mut impl Rng, mean: f64, stddev: f64) -> f64 {
    let u1: f64 = rng.r#gen::<f64>().max(f64::MIN_POSITIVE);
    let u2: f64 = rng.r#gen();
    let z = (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos();
    mean + stddev * z
}

#[derive(Clone, Copy, Debug)]
struct SensorSample {
    temperature_c: f64,
    vibration_mm_s: f64,
    pressure_kpa: f64,
    coolant_flow_lpm: f64,
    wafer_throughput_per_hour: f64,
}

impl SensorSample {
    fn from_setpoints(setpoints: &SensorSetpoints, rng: &mut impl Rng) -> Self {
        let noise = SensorSetpoints::noise_stddev();
        Self {
            temperature_c: gaussian(rng, setpoints.temperature_c, noise.temperature_c),
            vibration_mm_s: gaussian(rng, setpoints.vibration_mm_s, noise.vibration_mm_s),
            pressure_kpa: gaussian(rng, setpoints.pressure_kpa, noise.pressure_kpa),
            coolant_flow_lpm: gaussian(rng, setpoints.coolant_flow_lpm, noise.coolant_flow_lpm),
            wafer_throughput_per_hour: gaussian(
                rng,
                setpoints.wafer_throughput_per_hour,
                noise.wafer_throughput_per_hour,
            ),
        }
    }
}

fn mes_log_interval_ticks() -> u64 {
    std::env::var("MES_LOG_INTERVAL_TICKS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(MES_LOG_INTERVAL_TICKS)
        .max(1)
}

fn wafer_lot_id(tick: u64) -> String {
    format!("LOT-{}", 4471 + tick / 600)
}

fn mes_process_step(tick: u64) -> &'static str {
    let mes_emit = tick / mes_log_interval_ticks();
    MES_STEPS[(mes_emit as usize / 6) % MES_STEPS.len()]
}

fn mes_chamber_state(active_fault: &Option<ActiveFault>) -> (&'static str, Option<&str>) {
    let Some(active) = active_fault else {
        return ("healthy", None);
    };

    let incident_id = active.profile.incident_id.as_deref();
    let elapsed = active.elapsed();
    let recovery_start = fault_ramp_secs() + fault_plateau_secs();
    let recovery_end = recovery_start + fault_recovery_secs();
    let t = elapsed.as_secs_f64();
    if t >= recovery_start && t < recovery_end {
        ("recovering", incident_id)
    } else {
        ("degraded", incident_id)
    }
}

#[derive(Serialize)]
struct MesLogRecord<'a> {
    log_kind: &'static str,
    service: &'static str,
    machine: &'static str,
    wafer_lot: String,
    recipe: &'static str,
    step: &'static str,
    chamber_temp_c: f64,
    coolant_flow_lpm: i64,
    state: &'static str,
    incident_id: &'a str,
}

fn emit_mes_log(record: MesLogRecord<'_>) {
    let line = serde_json::to_string(&record).unwrap_or_default();
    println!("{line}");
}

async fn telemetry_loop(state: Arc<AppState>) {
    let mut interval = tokio::time::interval(Duration::from_millis(telemetry_tick_ms()));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut rng = StdRng::from_entropy();
    let mes_interval = mes_log_interval_ticks();
    let mut tick: u64 = 0;

    loop {
        interval.tick().await;
        tick += 1;

        let active_fault = state.fault.read().clone();
        let setpoints = match &active_fault {
            None => SensorSetpoints::default(),
            Some(active) => setpoints_for_active_fault(active),
        };
        let sample = SensorSample::from_setpoints(&setpoints, &mut rng);
        state.metrics.publish_sensors(MACHINE, LINE, &sample);

        if tick % mes_interval == 0 {
            let (chamber_state, incident_id) = mes_chamber_state(&active_fault);
            emit_mes_log(MesLogRecord {
                log_kind: "mes",
                service: SERVICE,
                machine: MACHINE,
                wafer_lot: wafer_lot_id(tick),
                recipe: MES_RECIPE,
                step: mes_process_step(tick),
                chamber_temp_c: (sample.temperature_c * 10.0).round() / 10.0,
                coolant_flow_lpm: sample.coolant_flow_lpm.round() as i64,
                state: chamber_state,
                incident_id: incident_id.unwrap_or(""),
            });
        }
    }
}

async fn healthz() -> &'static str {
    "ok"
}

async fn readyz() -> &'static str {
    "ready"
}

async fn metrics_handler(State(state): State<Arc<AppState>>) -> Response {
    let mfs = state.metrics.registry.gather();
    let mut buf = Vec::new();
    TextEncoder::new().encode(&mfs, &mut buf).ok();
    (
        StatusCode::OK,
        [("content-type", "text/plain; version=0.0.4")],
        buf,
    )
        .into_response()
}

async fn set_fault(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SetFaultRequest>,
) -> Response {
    let Some(root_cause) = RootCause::parse(&body.root_cause) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "unknown root_cause",
                "allowed": ROOT_CAUSES,
            })),
        )
            .into_response();
    };

    let profile = FaultProfile {
        root_cause: Some(root_cause),
        magnitude: body.magnitude,
        incident_id: Some(body.incident_id.clone()),
    };

    info!(
        service = SERVICE,
        root_cause = root_cause.as_str(),
        magnitude = body.magnitude,
        incident_id = %body.incident_id,
        "fault profile set",
    );
    state.apply_fault_profile(profile);
    StatusCode::NO_CONTENT.into_response()
}

async fn reset_active(State(state): State<Arc<AppState>>) -> Response {
    info!(service = SERVICE, "fault profile reset");
    state.reset_fault_profile();
    StatusCode::NO_CONTENT.into_response()
}
