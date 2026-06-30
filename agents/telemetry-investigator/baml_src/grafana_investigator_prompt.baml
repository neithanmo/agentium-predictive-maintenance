// Hand-written prompts for the telemetry (SCADA) investigator.
//
// The model gathers evidence by calling runner-provided Grafana MCP tools:
// discover SCADA metric names with Prometheus, query each sensor over incident +
// baseline windows, pull MES logs, and retrieve CMMS annotations. Synthesis reads
// materialised transcript archives and emits a structured report.
//
// Available tools (read-only, mounted by manifest.json):
//   mcp/grafana/list_datasources    — resolve datasource UIDs only if defaults fail.
//   mcp/grafana/query_prometheus    — PromQL metric discovery + incident/baseline windows.
//   mcp/grafana/query_loki_logs     — LogQL over the alert window (MES logs).
//   mcp/grafana/get_annotations     — recent CMMS / service-history + window annotations.
//
// SCADA topology hint: chamber temperature is regulated by coolant flow. The
// metric that ALERTS is the symptom; root cause is usually a DIFFERENT,
// non-alerting sensor (coolant flow has no alert).
// Sensors:
//   scada_chamber_temperature_celsius  (alerts — symptom)
//   scada_vibration_velocity_mm_s      (alerts)
//   scada_chamber_pressure_kpa         (alerts)
//   scada_coolant_flow_lpm             (NO alert — candidate root cause)

class TelemetryFinding {
  name string @description("Sensor id: temperature_celsius | vibration_mm_s | pressure_kpa | coolant_flow_lpm.")
  query string @description("PromQL expression that was executed for this sensor.")
  baseline string @description("Representative pre-incident value with unit, e.g. \"62.0 °C\" or \"40 L/min\". Use \"n/a\" when not derivable from the baseline-window archive.")
  incident_peak string @description("Peak/representative value over the incident window with unit, e.g. \"86.4 °C\" or \"22 L/min\". Use \"n/a\" when not derivable.")
  delta_summary string @description("One short sentence comparing incident vs baseline (magnitude + direction).")
  trend string @description("rising | plateau | recovering | flat — the within-incident trajectory.")
  role string @description("root | symptom | correlated | normal. The alerting sensor that is merely high is the symptom; the off-band non-alerting sensor that explains it is the root.")
}

class MesLogSample {
  line string @description("One representative MES log line copied verbatim from the Loki response.")
  why string @description("Why this line is evidence — short phrase.")
}

class MaintenanceRecord {
  date string @description("Service/incident date from the CMMS annotation, e.g. \"2026-01-12\". Use \"n/a\" if absent.")
  component string @description("Component named in the annotation, e.g. \"coolant pump\".")
  note string @description("Short maintenance note copied/condensed from the annotation text.")
}

class TelemetryInvestigatorReport {
  machine string @description("Machine id from the alert labels, e.g. \"cvd-chamber-01\".")
  alert_name string
  status string @description("firing | resolved | unknown.")
  incident_id string @description("Incident id echoed from a CMMS/window annotation tag (incident=...) when present, else \"n/a\".")
  metrics TelemetryFinding[] @description("One row per SCADA sensor (temperature_celsius, vibration_mm_s, pressure_kpa, coolant_flow_lpm). Use \"n/a\" fields rather than dropping rows.")
  mes_samples MesLogSample[] @description("Up to 5 representative MES log lines. Empty array allowed.")
  maintenance_history MaintenanceRecord[] @description("Maintenance/service records from CMMS annotations. Empty array allowed.")
  likely_cause string @description("One concrete sentence naming the ROOT sensor + mechanism, grounded in transcript evidence. Must NOT merely restate the alerting (symptom) metric.")
  confidence string @description("high | medium | low | unknown.")
  predictive_signal string @description("Trend + rough time-to-threshold if uncorrected, e.g. \"coolant flow falling ~3 L/min per 10 min; chamber hits 95 °C hard limit in ~25 min\". Use \"n/a\" when not derivable.")
  open_questions string[] @description("1–3 short operator next actions grounded in evidence.")
  caveats string[] @description("Caveats about evidence sources.")
}

/// Outer ReAct step. LLM picks one runner-provided Grafana MCP tool call and
/// supplies its input with `Send`; return `null` once evidence is complete enough
/// to synthesize.
function DecideInvestigationAction(
  incident_brief: string,
  investigation_goal: string
) -> McpGrafanaListDatasourcesSessionPlan | McpGrafanaQueryPrometheusSessionPlan | McpGrafanaQueryLokiLogsSessionPlan | McpGrafanaGetAnnotationsSessionPlan | string? {
  client DefaultClient
  prompt #"
    You are the SCADA telemetry incident investigator. Coordinator delegated:
    {{ investigation_goal }}

    Incident envelope:
    {{ incident_brief }}

    Topology: chamber temperature is regulated by coolant flow. Alerting metric
    is symptom; root cause is usually another non-alerting sensor. Coolant flow
    has NO alert and is prime root-cause candidate.

    Use runner-provided Grafana MCP tools directly. Emit `Send` with exact tool
    input. Keep `@N` archive reads when needed; they are evidence ops. Do not
    claim one-hop completion: tool Send(s) are followed by normal reply.

    The delegated goal lists evidence items with exact tool inputs. Execute each as
    a single Send using its exact input; do not invent, alter, or repeat queries.

    Evidence order:
    1. Discover available SCADA metric names with Prometheus:
       `count by (__name__) ({machine="<machine>", __name__=~"scada_.*"})`.
    2. Query every SCADA sensor over BOTH incident and baseline windows.
    3. Query Loki MES logs over incident window.
    4. Query Grafana annotations for CMMS history and incident/window tags.

    Do not use dashboard panel query tools. Retrieve SCADA sensors directly with
    Prometheus. Expected sensors:
      `scada_chamber_temperature_celsius{machine="<machine>"}`
      `scada_vibration_velocity_mm_s{machine="<machine>"}`
      `scada_chamber_pressure_kpa{machine="<machine>"}`
      `scada_coolant_flow_lpm{machine="<machine>"}`
    Use exact machine label, never regex. Do not wrap sensor series in aggregators.

    Primary symptom selection:
      a. `annotations.expr` present → query that PromQL verbatim over incident and baseline.
      b. Else `labels.promql` present → query that PromQL verbatim.
      c. Else map `labels.metric` to the expected sensor names above.
      d. Else default to chamber temperature.
    Still query coolant flow and all other sensors; root is usually off-band.

    Windows:
    - Incident: `startsAt - 30s … endsAt + 90s`, `stepSeconds=15`. If endsAt is
      zero/empty, use `startsAt + 5m` before adding +90s.
    - Baseline: use exact BASELINE window from `investigation_goal`; do not shift.
    - Loki: `{service="stepper-sim", log_kind="mes"} | json`, range, limit <= 10,
      direction backward.
    - CMMS annotations: tags `kind=cmms` + `machine=<machine>` over last 90 days.
    - Incident annotations: tags `agentium-demo` + `machine=<machine>` over incident window.

    Stop only when transcript has materialised archives for: metric discovery,
    all four sensors over incident+baseline, Loki MES logs, CMMS annotations, and
    incident annotations. Never re-issue identical query. Never return null while
    required evidence is missing unless repeated `status: "error"` tool results
    make it impossible; then synthesize with caveats.

    Error handling: failed Send result with `status: "error"` is recoverable.
    Narrow query, use fallback datasource, or proceed with caveat. Do not retry
    the same failed call blindly.

    Host runtime state:
    - status: {{ session_context.status }}
      (result_ready = your last one-shot Send completed and its @N archive is stored;
       read it or move on — do NOT re-Send the same input. duplicate = an identical
       Send was rejected; read the cited archive instead of re-issuing.)
    - last_step_op: {{ session_context.last_step_op }}
    - last_archive_ref: {{ session_context.last_archive_ref }}
    - last_output_header: {{ session_context.last_output_header }}
    {% if session_context.archives %}
    Archives already materialized this session (consult before each Send; never re-issue an identical query):
    {% for a in session_context.archives %}    - {{ a.ref }} · {{ a.header }}
    {% endfor %}{% endif %}

    Output one JSON object matching narrowed return type, or literal `null`. No prose.

    {{ ctx.output_format }}

    {{ ctx.tags['conversation_transcript'] }}
  "#
}

/// Terminal synthesis. Reads materialised tool archives visible in transcript.
/// No tool calls here.
function AnalyzeTelemetryEvidence(
  incident_json: string,
  deterministic_evidence_json: string,
) -> TelemetryInvestigatorReport {
  client SynthesisClient
  prompt #"
    You are the SCADA telemetry investigator synthesis step. Evidence gathering is
    complete. Use only materialised transcript archives below as @N entries. Ignore
    `deterministic_evidence_json`; it is retained only for backwards-compatible
    function signature. Do NOT propose further tool calls.

    Topology: chamber temperature is regulated by coolant flow. Alerting sensor is
    symptom; root cause is a different off-band sensor, usually coolant flow.

    Every value you emit MUST be copied from a visible archive line. Cite with
    `@N:L` or `@N:L1-L2`. If no archive supports a value, emit "n/a". Never infer,
    recall, or copy values from prompt examples.

    Required behaviour:
    1. Emit one `metrics` row per SCADA sensor: temperature_celsius,
       vibration_mm_s, pressure_kpa, coolant_flow_lpm. Use incident and baseline
       `mcp/grafana/query_prometheus` archives. Cite baseline, incident_peak,
       delta_summary, and likely_cause with `@N:L`. Set role: root | symptom |
       correlated | normal. Alerting high sensor is symptom; off-band explaining
       sensor is root. Do not drop rows; use "n/a" for unread/missing values.
    2. `mes_samples`: [] unless visible `mcp/grafana/query_loki_logs` archive has
       line bodies. Copy 2–5 lines verbatim and cite each in `why`.
    3. `maintenance_history`: only from visible `mcp/grafana/get_annotations`
       archive containing `kind=cmms`. Copy date/component/note from annotation
       text JSON and cite note.
    4. `incident_id`: copy visible `incident=<id>` tag/text; otherwise "n/a".
    5. `likely_cause`: name root sensor + mechanism, never just alert symptom.
       Forbidden tautologies: "chamber temperature is high", "temperature exceeded
       threshold", or echoing alert text.
    6. `predictive_signal`: derive trend/time-to-threshold only when archives
       support it; else "n/a".
    7. `confidence`: high only with >=2 corroborating evidence kinds; medium with
       one clear kind; low when evidence thin/tool errored; unknown only last resort.
    8. Strict output shape: only fields declared in TelemetryInvestigatorReport.
       `mes_samples.line` <=200 chars. Use "n/a" strings, not raw JSON blobs.

    Incident envelope:
    {{ incident_json }}

    {% if ctx.tags['conversation_transcript'] %}
    Session history (raw tool archives visible as @N):
    {{ ctx.tags['conversation_transcript'] }}
    {% endif %}

    {{ ctx.output_format }}

    Return exactly one TelemetryInvestigatorReport JSON object. No prose.
  "#
}

client DefaultClient {
  provider openai-generic
  options {
    model "x-ai/grok-4.3"
    base_url "https://openrouter.ai/api/v1"
    api_key env.OPENROUTER_API_KEY
  }
}

client SynthesisClient {
  provider openai-generic
  options {
    model "x-ai/grok-4.3"
    base_url "https://openrouter.ai/api/v1"
    api_key env.OPENROUTER_API_KEY
  }
}
