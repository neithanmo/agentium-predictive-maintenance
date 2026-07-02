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
  baseline string @description("Representative pre-incident value, copied from the BASELINE-window archive for this sensor, with unit (e.g. \"<value> °C\", \"<value> L/min\"). Use \"n/a\" when not derivable from the baseline-window archive. Do NOT invent a number.")
  incident_peak string @description("Peak/representative value over the INCIDENT-window archive for this sensor, with unit (e.g. \"<value> °C\", \"<value> L/min\"). Use \"n/a\" when not derivable. Do NOT invent a number.")
  delta_summary string @description("One short sentence comparing incident vs baseline (magnitude + direction).")
  trend string @description("rising | falling | flat. Host-owned — do not populate.")
  role string @description("root | symptom | correlated | normal. The alerting sensor that is merely high is the symptom; the off-band non-alerting sensor that explains it is the root.")
}

class MesLogSample {
  line string @description("One representative MES log line copied verbatim from the Loki response.")
  why string @description("Why this line is evidence — short phrase.")
}

class MaintenanceRecord {
  date string @description("Service/incident date from the CMMS annotation, formatted YYYY-MM-DD. Copy from the annotation; use \"n/a\" if absent.")
  component string @description("Component named in the annotation. Copy the component string from the annotation text — do not guess.")
  note string @description("Short maintenance note copied/condensed from the annotation text.")
}

class TelemetryInvestigatorReport {
  machine string @description("Machine id from the alert labels, e.g. \"cvd-chamber-01\".")
  alert_name string
  status string @description("firing | resolved | unknown.")
  incident_id string @description("Incident id echoed from a CMMS/window annotation tag (incident=...) when present, else \"n/a\".")
  metrics TelemetryFinding[] @description("SCADA sensor table. LEAVE EMPTY ([]) — the host builds this deterministically from the raw Prometheus archives and discards whatever you put here.")
  mes_samples MesLogSample[] @description("Up to 5 representative MES log lines. Empty array allowed.")
  maintenance_history MaintenanceRecord[] @description("Maintenance/service records from CMMS annotations. Empty array allowed.")
  likely_cause string @description("One concrete sentence naming the ROOT sensor + mechanism, grounded in transcript evidence. Must NOT merely restate the alerting (symptom) metric.")
  confidence string @description("high | medium | low | unknown.")
  predictive_signal string @description("Trend + rough time-to-threshold if uncorrected, in the shape \"<sensor> <falling|rising> ~<rate>/<interval>; <metric> hits <limit> in ~<time>\". Derive EVERY number from the archives — never copy these bracket placeholders or any example figure. Use \"n/a\" when not derivable.")
  open_questions string[] @description("1–3 imperative operator next actions grounded in evidence. Start each with a verb (e.g. \"Inspect coolant pump for blockage.\", \"Replace coolant filter.\"). These are ACTIONS, never questions — do not phrase as \"What is…?\" or \"Has there been…?\".")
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

/// Terminal synthesis. Reads materialised tool archives passed explicitly in
/// `deterministic_evidence_json` (TS extracts them from the gather steps). No tool
/// calls here.
///
/// This is a PLAIN (non-step-executor) BAML call. The runner resolves a plain
/// call's model from the client declared in the function body below, so we pin it
/// to DefaultClient (x-ai/grok-4.3) — never the host default (which is gpt-4o-mini).
function AnalyzeTelemetryEvidence(
  incident_json: string,
  deterministic_evidence_json: string,
) -> TelemetryInvestigatorReport {
  client DefaultClient
  prompt #"
    You are the SCADA telemetry investigator synthesis step. Evidence gathering is
    complete. The materialised tool archives are provided in `deterministic_evidence_json`
    as `{ "incident_window": {...}, "baseline_window": {...}, "archives": [ { "ref": "@N",
    "tool": "...", "sensor": "scada_...", "window": "incident|baseline|other", "query": "...",
    "body": "<raw tool JSON>" } ] }`. Each archive is pre-labelled with its `sensor` and
    `window` — TRUST those labels; do not re-derive which archive is which.
    Read every value from the archive bodies. Do NOT propose further tool calls.

    Topology: chamber temperature is regulated by coolant flow. Alerting sensor is
    symptom; root cause is a different off-band sensor, usually coolant flow. Coolant
    flow is the ROOT when its incident value is BELOW its baseline (flow dropped →
    insufficient cooling → temperature rose). A higher incident value is NOT a fault.

    Every value you emit MUST be copied from an archive body in `deterministic_evidence_json`.
    Cite the archive it came from by its `ref` (e.g. `@22`). If no archive supports a
    value, emit "n/a". Never invent a number or copy the schema's example placeholders.

    Required behaviour:
    1. `metrics`: return an empty array []. The SCADA sensor table (baseline,
       incident_peak, trend, role per sensor) is built deterministically by the host
       and rendered verbatim — anything you put here is discarded. SCADA evidence
       arrives PRE-SUMMARISED in the `run_panel_query` archive (ref `@scada`), whose
       body lists each sensor's `baseline` (previous), `incident_peak` (current),
       `delta_summary`, `trend`, and `role`. You MUST read `@scada` to ground
       `likely_cause` and `predictive_signal` below — treat the `role` tags as
       authoritative (root vs symptom) and reason from the per-sensor numbers there.
    2. `mes_samples`: [] unless the `mcp/grafana/query_loki_logs` archive (ref `@mes`)
       is present. Its body holds `mes_lines`: pre-parsed, compact MES lines. Copy 2–5
       of those lines VERBATIM into `mes_samples.line` (never re-serialise raw JSON) and
       cite the evidence in `why`.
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

    Materialised tool archives (read all values from here):
    {{ deterministic_evidence_json }}

    {% if ctx.tags['conversation_transcript'] %}
    Additional session history (raw tool archives visible as @N):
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
