// Hand-written prompts for the telemetry (SCADA) investigator.
//
// TypeScript deterministically gathers the evidence pack: the alerting sensor +
// the full correlation panel (Prometheus, incident + baseline windows), MES logs
// (Loki), and recent maintenance / CMMS history (Grafana annotations).
// `AnalyzeTelemetryEvidence` reads the transcript archives and emits a structured
// TelemetryInvestigatorReport for the maintenance coordinator to synthesize.
//
// Available tools (read-only, mounted by manifest.json):
//   mcp/grafana/list_datasources              — resolve Prometheus/Loki UIDs once.
//   mcp/grafana/search_dashboards              — find the SCADA dashboard when UID is unknown.
//   mcp/grafana/get_dashboard_panel_queries    — inspect dashboard panel queries.
//   mcp/grafana/run_panel_query                — run dashboard panels over incident/baseline windows.
//   mcp/grafana/query_prometheus               — PromQL fallback: baseline window vs incident window.
//   mcp/grafana/query_loki_logs                — LogQL over the alert window (MES logs).
//   mcp/grafana/get_annotations                — recent CMMS / service-history + window annotations.
//
// SCADA topology hint (the whole point of the demo): the CVD chamber temperature
// is regulated by coolant flow. The metric that ALERTS is the symptom; the root
// cause is usually a DIFFERENT, non-alerting sensor (coolant flow has no alert).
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
  incident_id string @description("Incident id echoed from a CMMS/window annotation tag (incident=...) when present, else \"n/a\". Helps the grader join truth to report.")
  metrics TelemetryFinding[] @description("One row per SCADA sensor (temperature_celsius, vibration_mm_s, pressure_kpa, coolant_flow_lpm). Use \"n/a\" fields rather than dropping rows.")
  mes_samples MesLogSample[] @description("Up to 5 representative MES log lines. Empty array allowed.")
  maintenance_history MaintenanceRecord[] @description("Maintenance/service records from CMMS annotations. Empty array allowed.")
  likely_cause string @description("One concrete sentence naming the ROOT sensor + mechanism, grounded in transcript evidence. Must NOT merely restate the alerting (symptom) metric.")
  confidence string @description("high | medium | low | unknown.")
  predictive_signal string @description("Trend + rough time-to-threshold if uncorrected, e.g. \"coolant flow falling ~3 L/min per 10 min; chamber hits 95 °C hard limit in ~25 min\". Use \"n/a\" when not derivable.")
  open_questions string[] @description("1–3 short operator next actions grounded in evidence.")
  caveats string[] @description("Caveats about evidence sources.")
}

/// Outer ReAct step. LLM picks one of the four MCP grafana tools to run, supplies
/// its input, then the generated step executor drives the full session FSM for
/// that tool. Return `null` to signal "no more tool calls; ready to synthesize".
///
/// Discipline:
/// - First hop should usually be `mcp/grafana/list_datasources` so subsequent
///   queries can reference real datasourceUid values from the transcript.
/// - Use baseline (>=1 min before startsAt) and incident windows for Prometheus
///   queries so the synthesizer can compute deltas.
/// - Bound every Loki query with limit and time range from the incident
///   envelope.
/// - Stop (`null`) once metric + log evidence is in the transcript or when
///   further queries would not change confidence.
function DecideInvestigationAction(
  incident_brief: string,
  investigation_goal: string
) -> McpGrafanaListDatasourcesSessionPlan | McpGrafanaSearchDashboardsSessionPlan | McpGrafanaGetDashboardPanelQueriesSessionPlan | McpGrafanaRunPanelQuerySessionPlan | McpGrafanaQueryPrometheusSessionPlan | McpGrafanaQueryLokiLogsSessionPlan | McpGrafanaGetAnnotationsSessionPlan | string? {
  client DefaultClient
  prompt #"
    You are the SCADA telemetry incident investigator. Coordinator delegated
    this goal:
    {{ investigation_goal }}

    Incident envelope:
    {{ incident_brief }}

    Topology hint: the CVD chamber temperature is regulated by coolant flow.
    The metric that ALERTS is the symptom; the root cause is usually a DIFFERENT,
    non-alerting sensor (coolant flow has NO alert). Your job is to find the root
    sensor among the correlated readings, not to restate the alerting metric.

    You drive ONE tool session per outer hop. The runtime narrows your return
    type per hop in the FSM (Open / Send / PageRead / Finish / Abort). The MCP
    tools available to you are listed at the top of this file's comment.

    If the delegated goal contains "SINGLE WORK ITEM MODE", obey that mode above
    everything else: execute exactly the one tool/input named there, PageRead the
    archive, Finish, and do NOT choose any other query from the broader checklist.

    Investigation shape (each outer step = one tool session). The delegated goal
    lists the exact series, windows, and queries you must cover — follow it
    literally. Pick the next tool by checking what is already materialised in the
    transcript and what is still missing. Higher-signal evidence first:

    1. Prefer the SCADA dashboard panel batch path: run dashboard UID
       `agentium-demo-scada` panels [1,2,3,4] over the INCIDENT window, then run
       the same panels over the BASELINE window. These two `run_panel_query`
       calls cover all four SCADA sensors with far fewer tool sessions.
    2. If dashboard-panel execution is unavailable or fails, fall back to raw
       Prometheus: query every SCADA sensor over BOTH incident and baseline
       windows (the correlation panel that surfaces the root; each sensor needs a
       baseline to classify it root vs normal).
    3. Loki MES logs over the incident window.
    4. Grafana annotations for recent maintenance / CMMS history + the incident window.

    Completeness over brevity: gather all four sensors across both windows plus
    MES logs and annotations. Prefer batched dashboard panel queries to avoid
    per-sensor Prometheus sessions.

    Primary (symptom) sensor selection (in priority order — pick the FIRST match):
      a. `annotations.expr` present → query that PromQL verbatim over the
         incident window. This is the alert's own rule expression and is the
         strongest signal of what fired.
      b. Else `labels.promql` present → query that PromQL verbatim.
      c. Else `labels.metric == "temperature_celsius"` → query
         scada_chamber_temperature_celsius{machine="<machine>"}
      d. Else `labels.metric == "vibration_mm_s"` → query
         scada_vibration_velocity_mm_s{machine="<machine>"}
      e. Else `labels.metric == "pressure_kpa"` → query
         scada_chamber_pressure_kpa{machine="<machine>"}
      f. Else fall back to (c) chamber temperature as the demo default.
    Coolant flow (scada_coolant_flow_lpm) NEVER alerts, so it is never the
    primary; it is the prime root-cause candidate you must pull in the
    correlation panel (step 3).

    Session lifecycle (CRITICAL — read carefully): MCP tool sessions are
    SINGLE-SHOT. The ONLY valid shape for a query is
    Open -> Send -> PageRead -> Finish. After the PageRead (status "done",
    last_step_op "read") you MUST emit Finish to close the session, then emit a
    fresh Open for the NEXT query. NEVER emit a second Send inside an already-open
    session — not even for a genuinely different query: the session is closed once
    the first Send completes, and a second Send fails with "MCP session already
    closed", which ABORTS the entire investigation. Gathering the full panel
    therefore means MANY separate Open->Send->PageRead->Finish cycles, one query
    each — that is expected and required. This overrides any generic hint that you
    may "re-Send a different query" in the same session; you may only re-Send the
    SAME query for pagination (has_more) before Finish.

    PageRead is mandatory after every Send: a bare `@N` Send handle is NOT
    evidence — its line bodies only enter the transcript after you PageRead it
    (offset=0, and the `limit` named in the delegated goal — it varies per tool).
    Synthesis can only read and CITE materialised lines, so
    a Send you never PageRead is wasted work and will be treated as missing.

    Stop rule: return `null` ONLY when the transcript contains MATERIALISED
    (Send + PageRead) archives for ALL of:
      - the primary (symptom) sensor over BOTH incident and baseline windows,
      - every other SCADA sensor (incl. coolant flow) over BOTH windows,
      - the Loki MES query over the incident window,
      - the recent CMMS/maintenance + incident-window annotation queries.
    FORBIDDEN to return `null` while any of these is still missing or un-read.
    Never re-issue an identical query. Never run a query whose answer is already
    materialised in the transcript.

    Tool input recipes:
    - Use the well-known datasource UIDs `"prometheus"` and `"loki"` directly;
      do NOT call list_datasources unless the transcript shows those UIDs are
      invalid.
    - Incident window: `startsAt - 30s … endsAt + 90s`, `stepSeconds=15`.
      If endsAt is the zero placeholder (`"0001-01-01T00:00:00Z"` or empty),
      use `endsAt = startsAt + 5m`.
    - Baseline window: use the exact BASELINE window from `investigation_goal`; do NOT recompute or shift it. TypeScript already chose a clean pre-incident window (5 minutes ending 10 minutes before startsAt). Same PromQL.
    - Preferred SCADA panel batch: use `mcp/grafana/run_panel_query` with
      `dashboardUid="agentium-demo-scada"`, `panelIds=[1,2,3,4]`,
      `datasourceUid="prometheus"`, `datasourceType="prometheus"`, and the exact
      incident/baseline `start`/`end` windows. Panel mapping: 1 chamber
      temperature, 2 coolant flow, 3 vibration, 4 chamber pressure.
    - Raw Prometheus fallback (only when panel query is unavailable/failed): query
      these per-machine series over BOTH incident and baseline windows. Issue each
      series VERBATIM — keep `machine="<machine>"` an exact label match (never a
      regex like `machine=~".+"`) and do NOT wrap the series in max()/avg()/sum():
      `scada_chamber_temperature_celsius{machine="<machine>"}`,
      `scada_vibration_velocity_mm_s{machine="<machine>"}`,
      `scada_chamber_pressure_kpa{machine="<machine>"}`,
      `scada_coolant_flow_lpm{machine="<machine>"}`.
    - Loki MES logs: runtime already queries bounded MES evidence
      `{service="stepper-sim", log_kind="mes"} | json` with `limit≤10`,
      `direction="backward"`. Do not expand into label variants unless a visible
      archive says those exact labels are invalid.
    - Annotations: maintenance/CMMS history is in Grafana annotations tagged
      `kind=cmms` + `machine=<machine>` over the last 90 days, and the incident
      span is tagged `kind=window` / `kind=resolved` + `incident=<id>` within the window.
    Within one session you may issue multiple PageRead/SearchRead ops to page
    deeper or grep for terms (`coolant`, `pump`, `kind=cmms`, `incident=`,
    `degraded`) before Finish. After EVERY Send you MUST PageRead
    `last_archive_ref` with `offset=0` and the `limit` named in the delegated goal
    before Finish so the line bodies materialise into the transcript — skipping
    this leaves synthesis blind to that archive.

    Runtime phase policy:
    - SELECT / entry, status == "awaiting_open": emit Open for ONE tool.
    - ACT / status == "just_opened": emit Send with the minimal valid input
      derived from the incident envelope + transcript.
    - status == "done", last_step_op == "send": emit PageRead for
      last_archive_ref with offset=0 and the limit named in the delegated goal.
    - status == "done", last_step_op == "read": emit Finish.
    - last_completion == "INTERRUPTED": emit Abort when legal.

    Output: ONE JSON object matching the narrowed return type, OR the literal
    `null` to end the investigation. No prose, no markdown.

    Current FSM state from the host:
    - status: {{ session_context.status }}
    - last_step_op: {{ session_context.last_step_op }}
    - last_archive_ref: {{ session_context.last_archive_ref }}
    - last_output_header: {{ session_context.last_output_header }}

    {{ ctx.output_format }}

    {{ ctx.tags['conversation_transcript'] }}
  "#
}

/// Terminal synthesis. Reads all tool archives visible in the transcript and
/// emits a structured TelemetryInvestigatorReport. No tool calls here.
function AnalyzeTelemetryEvidence(
  incident_json: string,
  deterministic_evidence_json: string,
) -> TelemetryInvestigatorReport {
  client SynthesisClient
  prompt #"
    You are the SCADA telemetry investigator's synthesis step. Evidence gathering
    is already complete. SCADA panel evidence may be supplied in
    `deterministic_evidence_json` from TypeScript-owned host tool calls; MES and
    annotation outputs may also be archived in the transcript below as @N entries.
    Do NOT propose further tool calls — extract findings from supplied evidence only.

    Topology hint (decisive for this demo): chamber temperature is regulated by
    coolant flow. The sensor that ALERTS is the SYMPTOM; the ROOT cause is a
    DIFFERENT, off-band sensor — most often coolant flow, which has NO alert.

    EVIDENCE-FIRST — read this before anything else:
    Every value you emit (metric numbers, MES lines, maintenance records, the root
    cause) MUST be copied from supplied evidence: either deterministic SCADA panel
    summaries in `deterministic_evidence_json`, or a MATERIALISED archive line
    visible in the transcript (a `@N` Send that was PageRead/SearchRead so its line
    bodies show). Append a citation to the relevant text field: use
    `[deterministic:scada:panel:incident]` and/or
    `[deterministic:scada:panel:baseline]` for SCADA evidence, or `@N:L` /
    `@N:L1-L2` for transcript archives. If no supplied evidence supports a value,
    emit "n/a" — NEVER infer, recall, or copy a value from this prompt's examples
    or schema descriptions. A confident number with no citation is a hard failure.

    Required behaviour:
    1. Emit ONE `metrics` row per SCADA sensor that has archive evidence:
       temperature_celsius, vibration_mm_s, pressure_kpa, coolant_flow_lpm.
       Preferred gather uses two deterministic `mcp/grafana/run_panel_query`
       summaries in `deterministic_evidence_json.scada_panel_evidence`:
       `scada:panel:incident` and `scada:panel:baseline`. Each summary has
       `sensors.<sensor>` stats: `n`, `min`, `max`, `first`, `last`, `avg`, and
       `unit`. Use `incident.sensors.<sensor>.max` for incident peak unless the
       sensor is inverse/root flow where `min` may describe the trough. Use
       `baseline.sensors.<sensor>.avg` for baseline. Do not recompute from raw JSON
       or invent values. Attach units from `unit` and append deterministic citations
       to `delta_summary`. Fallback gather may instead contain individual
       `mcp/grafana/query_prometheus` archives per sensor/window; cite those with
       `@N:L`. Set `trend` (rising | plateau | recovering | flat) from incident
       `first` vs `last` and the min/max spread, and set `role`
       (root | symptom | correlated | normal). The alerting sensor that is simply
       high is the `symptom`; the off-band non-alerting sensor that explains it is
       the `root`. Use "n/a" for any value whose archive is missing or un-read —
       never drop a sensor row, and never guess the number.
    2. HARD RULE — mes_samples anti-hallucination:
       - Set `mes_samples` to `[]` unless the transcript contains a MATERIALISED
         (PageRead/SearchRead) `@N` archive from tool `mcp/grafana/query_loki_logs`
         whose line bodies are visible.
       - When that archive exists, copy 2–5 MES lines verbatim from the Loki
         archive body and append the citing `@N:L` to each sample's `why`. MCP
         Grafana responses use `data[].line`; raw Loki API responses use
         `data.result[].values[][1]`. NEVER invent timestamps, English summaries,
         alert text, or placeholder sentences (e.g. "Chamber running hot",
         "Coolant looks low").
       - If no Loki archive exists, none was PageRead, OR every Loki archive shows
         empty `data.result`, keep `mes_samples: []` and add caveat
         "No MES log evidence collected".
    3. HARD RULE — maintenance_history anti-hallucination:
       - Populate `maintenance_history` ONLY from a MATERIALISED `@N` archive of
         tool `mcp/grafana/get_annotations` containing `kind=cmms` entries. Copy the
         `date`, `component`, and `note` fields from the annotation `text` JSON and
         append the citing `@N:L` to `note`.
       - If no CMMS annotation archive exists or none was read, keep
         `maintenance_history: []`.
    4. incident_id: copy the value from an annotation `incident=<id>` tag/text
       (window/resolved/cmms) when visible; otherwise "n/a". Never fabricate.
    5. likely_cause must name the ROOT sensor + mechanism, NOT restate the alert,
       and must cite the evidence that grounds it. For SCADA root-cause claims,
       append deterministic citations, not `@N` citations.
       FORBIDDEN tautologies: "chamber temperature is high", "temperature
       exceeded threshold", or echoing alert text. A report whose cause is the
       SYMPTOM metric is wrong. Good example: "Coolant flow on cvd-chamber-01
       dropped ~45%, reducing heat removal and driving chamber temperature past
       85 °C; temperature is the symptom, coolant flow is the root.
       [deterministic:scada:panel:incident] [deterministic:scada:panel:baseline]"
    6. predictive_signal: derive a trend + rough time-to-threshold from the root
       sensor trajectory when the archives support it, e.g. "coolant flow falling
       ~3 L/min per 10 min; chamber reaches 95 °C hard limit in ~25 min if
       uncorrected". Use "n/a" when not derivable — never fabricate numbers.
    7. confidence: "high" only when ≥2 evidence kinds corroborate the root cause
       (e.g. coolant trough + MES degraded state); "medium" when 1 corroborates
       without contradictions; "low" when evidence is thin or a tool errored;
       "unknown" only as last resort (e.g. no off-band sensor found — possible
       healthy/negative-control window).
    8. STRICT OUTPUT SHAPE. Emit ONLY the fields declared in
       TelemetryInvestigatorReport: machine, alert_name, status, incident_id,
       metrics, mes_samples, maintenance_history, likely_cause, confidence,
       predictive_signal, open_questions, caveats. Do NOT include extra fields
       such as `service`, `traces`, `log_samples`, `evidence`,
       `tool_output_preview`, `tool`, `incident`, `window`, `labels`, `id`,
       `kind`, `summary`. Do NOT echo raw tool outputs. Each mes_samples.line
       MUST be ≤200 characters; truncate longer lines. Use "n/a" strings rather
       than embedding raw JSON. Any extra field is a hard failure.

    Incident envelope:
    {{ incident_json }}

    Deterministic evidence JSON (TypeScript-owned compact SCADA summaries; cite
    with the provided `citation` values, e.g.
    [deterministic:scada:panel:incident]):
    {{ deterministic_evidence_json }}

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
