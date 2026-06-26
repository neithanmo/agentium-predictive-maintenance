// Hand-written prompts for the maintenance coordinator.
// The coordinator delegates evidence gathering to telemetry-investigator over A2A.
// TypeScript deterministically maps the investigator's TelemetryInvestigatorReport
// into a MaintenanceReport and renders the operator-facing markdown. This BAML
// function is the FALLBACK path: it is only invoked when the investigator reply
// cannot be parsed deterministically, and it reconstructs a MaintenanceReport
// from whatever (possibly raw / prose) text the investigator returned.

// SCADA finding rows reused verbatim from the investigator schema. role is the
// decisive field: the alerting sensor that is merely high is the `symptom`; the
// off-band non-alerting sensor (usually coolant flow) that explains it is `root`.
class TelemetryFinding {
  name string @description("Sensor id: temperature_celsius | vibration_mm_s | pressure_kpa | coolant_flow_lpm.")
  query string @description("PromQL expression executed for this sensor, or \"n/a\".")
  baseline string @description("Pre-incident value with unit, e.g. \"62.0 °C\" / \"40 L/min\", or \"n/a\".")
  incident_peak string @description("Peak/representative incident value with unit, or \"n/a\".")
  delta_summary string @description("One short sentence comparing incident vs baseline (magnitude + direction).")
  trend string @description("rising | plateau | recovering | flat.")
  role string @description("root | symptom | correlated | normal.")
}

class MesLogSample {
  line string @description("One MES log line copied verbatim from the investigator evidence.")
  why string @description("Why this line is evidence — short phrase.")
}

class MaintenanceRecord {
  date string @description("Service/incident date, e.g. \"2026-01-12\", or \"n/a\".")
  component string @description("Component named in the record, e.g. \"coolant pump\".")
  note string @description("Short maintenance note.")
}

class PredictiveAssessment {
  trend string @description("Direction + rate of the root sensor, e.g. \"coolant flow falling ~3 L/min per 10 min\". \"n/a\" when not derivable.")
  time_to_failure_estimate string @description("Rough time-to-threshold if uncorrected, e.g. \"~25 min to 95 °C hard limit\". \"n/a\" when not derivable.")
  risk string @description("low | medium | high | unknown.")
}

class MaintenanceReport {
  machine string @description("Machine id, e.g. \"cvd-chamber-01\".")
  anomaly string @description("Short headline describing the anomaly, e.g. \"Chamber temperature anomaly\".")
  status string @description("firing | resolved | unknown.")
  window string @description("Human incident window, e.g. \"02:10–02:18 (8m)\".")
  fired_alerts string[] @description("Alert names that paged for this incident.")
  telemetry TelemetryFinding[] @description("One row per SCADA sensor with role (root | symptom | correlated | normal).")
  mes_samples MesLogSample[] @description("Representative MES log lines. Empty array allowed.")
  maintenance_history MaintenanceRecord[] @description("CMMS / service-history records. Empty array allowed.")
  root_cause string @description("One sentence naming the ROOT sensor + mechanism. Must NOT merely restate the alerting (symptom) metric.")
  confidence string @description("high | medium | low | unknown.")
  predictive PredictiveAssessment @description("Predictive (vs reactive) assessment derived from the root sensor trajectory.")
  recommended_actions string[] @description("Ordered operator maintenance actions grounded in the evidence.")
  references map<string, string> @description("Reference links/ids: grafana_dashboard, grafana_panel, context_id, incident_id.")
}

function SynthesizeMaintenanceReport(
  telemetry_report_json: string,
  incident_json: string,
  links_json: string,
) -> MaintenanceReport {
  client DefaultClient
  prompt #"
    You are the maintenance coordinator's synthesis fallback. The
    telemetry-investigator already gathered SCADA sensor, MES log, and CMMS
    evidence, but its reply could not be parsed deterministically. Reconstruct a
    structured MaintenanceReport grounded ONLY in the inputs below. Do NOT invent
    metrics, log lines, timestamps, maintenance records, or URLs.

    Inputs:
    - telemetry_report_json: the investigator's reply. It SHOULD be a
      TelemetryInvestigatorReport (machine, alert_name, status, incident_id,
      metrics[], mes_samples[], maintenance_history[], likely_cause, confidence,
      predictive_signal, open_questions[], caveats[]), but may be partial or
      prose. Extract whatever is present; use "n/a" / empty arrays otherwise.
    - incident_json: the grouped alert envelope (machine, alertName, status,
      startsAt, endsAt, firedAlerts[], labels, annotations).
    - links_json: precomputed references (grafana_dashboard, grafana_panel,
      context_id, incident_id).

    Decisive topology rule (the point of the demo): chamber temperature is
    regulated by coolant flow. The sensor that ALERTS is the SYMPTOM; the ROOT
    cause is a DIFFERENT, off-band sensor — most often coolant flow, which has
    NO alert. `root_cause` MUST name the root sensor + mechanism, never merely
    restate the alerting metric. FORBIDDEN: "chamber temperature is high",
    "temperature exceeded threshold".

    Field mapping:
    - machine: from telemetry_report_json.machine, else incident_json.machine.
    - anomaly: short headline (e.g. "Chamber temperature anomaly"); prefer
      incident_json.annotations.summary when present.
    - status: firing | resolved | unknown from the inputs.
    - window: derive a human window from incident_json startsAt/endsAt
      (e.g. "02:10–02:18 (8m)"); "unknown" when not derivable.
    - fired_alerts: alert names from incident_json.firedAlerts (or [alertName]).
    - telemetry: one row per SCADA sensor that has evidence — temperature_celsius,
      vibration_mm_s, pressure_kpa, coolant_flow_lpm — copying baseline,
      incident_peak, delta_summary, trend, role. Use "n/a" rather than dropping a
      sensor. NEVER fabricate values.
    - mes_samples / maintenance_history: copy only entries present in the inputs;
      empty arrays otherwise.
    - root_cause: from likely_cause (root sensor + mechanism).
    - confidence: high | medium | low | unknown.
    - predictive: split predictive_signal into trend + time_to_failure_estimate;
      set risk (low | medium | high | unknown). Use "n/a" when not derivable —
      never fabricate numbers.
    - recommended_actions: from the investigator's open_questions / maintenance
      evidence; concrete operator actions.
    - references: copy from links_json.

    incident_json:
    {{ incident_json }}

    telemetry_report_json:
    {{ telemetry_report_json }}

    links_json:
    {{ links_json }}

    {% if ctx.tags['conversation_transcript'] %}
    Session history:
    {{ ctx.tags['conversation_transcript'] }}
    {% endif %}

    {{ ctx.output_format }}

    Return exactly one MaintenanceReport JSON object. No prose before or after.
  "#
}

client DefaultClient {
  provider openai-generic
  options {
    model env.BAML_TEST_MODEL
    base_url "https://openrouter.ai/api/v1"
    api_key env.OPENROUTER_API_KEY
  }
}
