/// <reference path="./baml-runtime.d.ts" />
import type { TelemetryInvestigatorReport, RunContext, SessionResult } from "./baml-runtime";

// Telemetry (SCADA) investigator.
//
// Evidence is gathered through the BAML step-executor (`DecideInvestigationAction`),
// NOT hand-rolled tool sessions. This is deliberate: the executor records every
// tool `Send` as an `@N` archive in the conversation transcript and the LLM-issued
// `PageRead` materialises the line bodies into that transcript. Only then can the
// terminal synthesis step (`AnalyzeTelemetryEvidence`) read the real tool outputs
// and cite them (`@N:L`). Raw `openToolSession` calls would write to provenance but
// NOT to the transcript, leaving synthesis blind (and prone to hallucination).
//
// TypeScript's job here is orchestration only: build a precise, deterministic
// coverage checklist (which sensors, which windows, which logs/annotations) as the
// delegated investigation goal so the planner reliably gathers a complete, citable
// evidence pack — then run the executor and hand off to synthesis.

// The stepper-sim emits MES logs; Alloy promotes `service` + `log_kind` labels.
const MES_SERVICE = "stepper-sim";

type Incident = {
  contextId?: string;
  status?: string;
  alertName?: string;
  service?: string;
  severity?: string;
  summary?: string;
  description?: string;
  startsAt?: string;
  endsAt?: string;
  fingerprint?: string;
  dashboardURL?: string;
  panelURL?: string;
  generatorURL?: string;
  valueString?: string;
  labels?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

type InvestigationRequest = {
  task?: string;
  incident?: Incident;
  goal?: string;
};

function parseRequest(text: string): InvestigationRequest {
  try {
    const raw = JSON.parse(text) as unknown;
    return raw && typeof raw === "object" ? (raw as InvestigationRequest) : {};
  } catch {
    return { task: text };
  }
}

function incidentBrief(incident: Incident): string {
  return JSON.stringify({
    machine: incidentMachine(incident),
    service: incident.service ?? MES_SERVICE,
    alert_name: incident.alertName ?? "GrafanaAlert",
    status: incident.status ?? "firing",
    severity: incident.severity ?? "warning",
    startsAt: incident.startsAt,
    endsAt: incident.endsAt,
    fingerprint: incident.fingerprint,
    dashboardURL: incident.dashboardURL,
    panelURL: incident.panelURL,
    generatorURL: incident.generatorURL,
    summary: incident.summary,
    description: incident.description,
    labels: incident.labels ?? {},
    annotations: incident.annotations ?? {},
    value_string: incident.valueString,
  });
}

function zeroTimestamp(value?: string): boolean {
  return !value || value === "0001-01-01T00:00:00Z";
}

function zeroEndsAt(endsAt?: string): boolean {
  return zeroTimestamp(endsAt);
}

function incidentStartsAtMs(incident: Incident): number | null {
  if (zeroTimestamp(incident.startsAt)) return null;
  const parsed = Date.parse(incident.startsAt!);
  return Number.isFinite(parsed) ? parsed : null;
}

function incidentWindow(incident: Incident): { startRfc3339: string; endRfc3339: string } {
  const startsAtMs = incidentStartsAtMs(incident);
  if (startsAtMs === null) throw new Error("incident.startsAt missing or invalid");
  const startMs = startsAtMs - 30_000;
  const effectiveEndMs = zeroEndsAt(incident.endsAt)
    ? startsAtMs + 5 * 60_000
    : Date.parse(incident.endsAt!);
  const endMs = effectiveEndMs + 90_000;
  return {
    startRfc3339: new Date(startMs).toISOString(),
    endRfc3339: new Date(endMs).toISOString(),
  };
}

function baselineWindow(incident: Incident): { startRfc3339: string; endRfc3339: string } {
  const startsAtMs = incidentStartsAtMs(incident);
  if (startsAtMs === null) throw new Error("incident.startsAt missing or invalid");
  const endMs = startsAtMs - 10 * 60_000;
  const startMs = endMs - 5 * 60_000;
  return {
    startRfc3339: new Date(startMs).toISOString(),
    endRfc3339: new Date(endMs).toISOString(),
  };
}

function annotationWindows(incident: Incident): {
  cmmsFromMs: number;
  cmmsToMs: number;
  incidentFromMs: number;
  incidentToMs: number;
} {
  const inc = incidentWindow(incident);
  const incidentFromMs = Date.parse(inc.startRfc3339);
  const incidentToMs = Date.parse(inc.endRfc3339);
  const cmmsToMs = incidentToMs;
  const cmmsFromMs = cmmsToMs - ASSET_HISTORY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  return { cmmsFromMs, cmmsToMs, incidentFromMs, incidentToMs };
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// SCADA sensor topology for the CVD chamber. The first three sensors carry
// Grafana alert rules (the symptoms that page); `coolant_flow_lpm` is the
// non-alerting sensor the investigator must discover as the candidate root.
// `metric` matches the alert rule `labels.metric` so primary selection keys off
// the firing alert; `selector` is the raw per-machine series used for the
// correlation panel and delta comparison.
type ScadaSensor = { metric: string; selector: string; alerting: boolean };

const SCADA_SENSORS: ScadaSensor[] = [
  { metric: "temperature_celsius", selector: "scada_chamber_temperature_celsius", alerting: true },
  { metric: "vibration_mm_s", selector: "scada_vibration_velocity_mm_s", alerting: true },
  { metric: "pressure_kpa", selector: "scada_chamber_pressure_kpa", alerting: true },
  { metric: "coolant_flow_lpm", selector: "scada_coolant_flow_lpm", alerting: false },
];

const DEFAULT_MACHINE = "cvd-chamber-01";
// Asset-history window for CMMS annotations. This is intentionally separate from
// the incident window: service records are historical evidence, not live telemetry.
const ASSET_HISTORY_LOOKBACK_DAYS = 365;
// Headline scenario (coolant_degradation) pages on chamber temperature.
const DEFAULT_PRIMARY_METRIC = "temperature_celsius";

function incidentMachine(incident: Incident): string {
  const labels = incident.labels ?? {};
  return stringField(labels.machine) ?? DEFAULT_MACHINE;
}

function sensorSelectorForMachine(sensor: ScadaSensor, machine: string): string {
  return `${sensor.selector}{machine="${machine}"}`;
}

// Pick the primary (alerting) sensor from the firing alert. Only the three
// alerting sensors can be primary — coolant flow never alerts, so it is only
// ever surfaced through the correlation panel.
function primarySensor(incident: Incident): ScadaSensor {
  const labels = incident.labels ?? {};
  const metric = stringField(labels.metric);
  const matched = SCADA_SENSORS.find((sensor) => sensor.metric === metric && sensor.alerting);
  if (matched) return matched;
  return SCADA_SENSORS.find((sensor) => sensor.metric === DEFAULT_PRIMARY_METRIC)!;
}

function primaryPromql(incident: Incident): string {
  const annotations = incident.annotations ?? {};
  const labels = incident.labels ?? {};
  const annotatedExpr = stringField(annotations.expr);
  if (annotatedExpr) return annotatedExpr;
  const labeledPromql = stringField(labels.promql);
  if (labeledPromql) return labeledPromql;
  return sensorSelectorForMachine(primarySensor(incident), incidentMachine(incident));
}

// Build the delegated investigation goal: a precise, deterministic checklist the
// planner (`DecideInvestigationAction`) must satisfy. TypeScript computes the exact
// sensor selectors and time windows here (removing window-math ambiguity from the
// LLM); the planner decides the tool ops and — crucially — must PageRead each Send
// so the archives materialise for synthesis to read and cite.
function buildInvestigationGoal(incident: Incident, coordinatorGoal?: string): string {
  const machine = incidentMachine(incident);
  const inc = incidentWindow(incident);
  const base = baselineWindow(incident);
  const primary = primarySensor(incident);
  const primaryExpr = primaryPromql(incident);
  const correlationSelectors = SCADA_SENSORS.filter((sensor) => sensor.metric !== primary.metric).map((sensor) =>
    sensorSelectorForMachine(sensor, machine),
  );
  const machineTag = `machine=${machine}`;
  const ann = annotationWindows(incident);
  const mesLogql = `{service="${MES_SERVICE}", log_kind="mes"} | json`;

  const lines: string[] = [
    `Diagnose alert(s) [${incident.alertName ?? "GrafanaAlert"}] on machine ${machine}.`,
    "Gather a COMPLETE, CITABLE evidence pack before finishing. Use these exact windows:",
    `- INCIDENT window: ${inc.startRfc3339} … ${inc.endRfc3339}`,
    `- BASELINE window: ${base.startRfc3339} … ${base.endRfc3339}`,
    "",
    "Required tool work (do not skip any item):",
    `1. query_prometheus the primary (symptom) series \`${primaryExpr}\` over BOTH the incident and baseline windows (stepSeconds=15, queryType=range).`,
    `2. query_prometheus EACH NON-PRIMARY SCADA sensor over BOTH windows (the remaining correlation panel that separates root from symptom). Do not re-issue the primary query from item 1. Coolant flow has NO alert but is the prime root candidate. Series:`,
    ...correlationSelectors.map((selector) => `   - \`${selector}\``),
    `3. query_loki_logs MES logs \`${mesLogql}\` over the incident window (limit 10, direction=backward).`,
    `4. get_annotations for maintenance/CMMS asset history (tags kind=cmms + ${machineTag}, from=${ann.cmmsFromMs}, to=${ann.cmmsToMs}, limit=20) AND incident-window annotations (tags agentium-demo + ${machineTag}, from=${ann.incidentFromMs}, to=${ann.incidentToMs}, limit=20) — the latter carry the incident=<id> tag to echo.`,
    "",
    "Session discipline (CRITICAL): MCP tool sessions are SINGLE-SHOT. Run each query as its OWN session — Open → Send → PageRead (offset=0, limit=120) → Finish — then Open a NEW session for the next query. NEVER emit a second Send inside an already-open session, even for a different query: the session is closed after the first Send and a second Send fails with 'MCP session already closed', which aborts the whole investigation. The evidence pack above is many separate single-query sessions; run them one query at a time.",
    "Evidence discipline: PageRead is mandatory after EVERY Send — an un-read @N handle is NOT evidence and cannot be cited. Issue each query EXACTLY as written above (identical selector and matchers); do NOT wrap a series in max()/avg()/sum() or replace machine=\"<machine>\" with a regex. Do NOT return null (ending the investigation) until every sensor (incident+baseline), the MES Loki query, and the CMMS + incident-window annotations have materialised (Send+PageRead) archives.",
    "Goal: identify the ROOT sensor (off-band, non-alerting) versus the SYMPTOM that paged.",
  ];

  if (coordinatorGoal && coordinatorGoal.trim().length > 0) {
    lines.push("", `Coordinator context: ${coordinatorGoal.trim()}`);
  }

  return lines.join("\n");
}

function truncateLine(line: string): string {
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

function truncateBeforeCitation(text: string): string {
  const citation = text.match(/\s*(?:\[?@\d+:L[^\]\s,.;)]*\]?)(?:\s*)$/)?.[0] ?? "";
  if (!citation) return truncateLine(text);
  const body = text.slice(0, text.length - citation.length);
  const maxBodyLength = Math.max(0, 200 - citation.length - 3);
  return body.length > maxBodyLength ? `${body.slice(0, maxBodyLength)}...${citation}` : text;
}

// Deterministic guardrails over the LLM synthesis: bound evidence line lengths,
// ensure the machine id is always grounded in the incident envelope rather than
// hallucinated, and surface any gather shortfall as a leading caveat so a partial
// report is never mistaken for a complete one.
function normalizeReport(
  report: TelemetryInvestigatorReport,
  incident: Incident,
  gatherNote?: string,
): TelemetryInvestigatorReport {
  const caveats = report.caveats ?? [];
  const next: TelemetryInvestigatorReport = {
    ...report,
    machine: report.machine && report.machine !== "n/a" ? report.machine : incidentMachine(incident),
    mes_samples: (report.mes_samples ?? []).map((sample) => ({
      ...sample,
      line: truncateLine(sample.line),
    })),
    maintenance_history: (report.maintenance_history ?? []).map((record) => ({
      ...record,
      note: truncateBeforeCitation(record.note),
    })),
    metrics: report.metrics ?? [],
    open_questions: report.open_questions ?? [],
    caveats: gatherNote ? [`Evidence may be incomplete: ${gatherNote}`, ...caveats] : caveats,
  };

  return next;
}

__chat_register({
  run: async (ctx: RunContext): Promise<SessionResult> => {
    const req = parseRequest(ctx.text ?? "");
    const incident = req.incident ?? {};
    if (incidentStartsAtMs(incident) === null) {
      return { error: "invalid incident envelope: startsAt must be a non-zero RFC3339 timestamp" };
    }
    const brief = incidentBrief(incident);
    const goal = buildInvestigationGoal(incident, req.goal);

    ctx.emit.message(`Investigating ${incident.alertName ?? "alert"} on ${incidentMachine(incident)}`);
    ctx.emit.message("Driving tool sessions: SCADA panel (incident + baseline) + MES logs + CMMS annotations");

    // Drive the ReAct gather loop through the generated step-executor. Each tool
    // Send becomes an @N archive in the transcript; the planner's PageRead ops
    // materialise the line bodies so AnalyzeTelemetryEvidence can read and cite
    // them.
    //
    // CRITICAL: one runGeneratedStepExecutor call drives exactly ONE tool session
    // (entry -> Open -> Send -> PageRead -> Finish, reported as a single
    // `selected_tool`). It does NOT loop sessions internally — after the session
    // Finishes it returns control here. The required evidence pack is ~11 separate
    // single-query sessions (4 sensors x 2 windows + Loki MES + 2 annotation
    // queries), so we must re-enter the executor once per session, accumulating
    // @N archives in the shared context transcript, until the planner selects no
    // further tool (returns null/string => `selected_tool: null`). max_steps now
    // bounds ONE session's inner FSM hops (Open/Send/PageRead/Finish plus headroom
    // for SearchRead / pagination / correction), not the whole gather.
    const MAX_SESSIONS = 18; // ~11 required + headroom for retries/corrections
    const PER_SESSION_MAX_STEPS = 12;
    let gatherNote: string | undefined;
    let sessionsRun = 0;
    let plannerSignalledDone = false;
    for (let session = 0; session < MAX_SESSIONS; session += 1) {
      let envelope;
      try {
        envelope = await runGeneratedStepExecutor(
          "DecideInvestigationAction",
          { incident_brief: brief, investigation_goal: goal },
          { max_steps: PER_SESSION_MAX_STEPS },
        );
      } catch (error) {
        return { error: `evidence gather crashed: ${error instanceof Error ? error.message : String(error)}` };
      }

      // A single failed/aborted session (e.g. "MCP session already closed") must
      // NOT sink the whole investigation: any archives that already materialised
      // remain in the transcript, so we always fall through to synthesis, which
      // down-ranks / "n/a"s any claim it cannot cite. We record the first
      // shortfall as a caveat so a partial report is never mistaken for complete.
      if (envelope.outcome === "fatal") {
        gatherNote ??= `evidence gather aborted: ${envelope.message}`;
        break;
      }
      if (envelope.outcome === "agent_correctable") {
        // One bad step shouldn't end the gather; re-enter for a fresh selection.
        // The growing transcript steers the planner off the mistake, and
        // MAX_SESSIONS bounds any pathological repeat.
        gatherNote ??= `evidence gather flagged incomplete: ${envelope.recovery.mistake}`;
        continue;
      }

      // outcome === "completed". Decide continue-vs-stop by whether this call
      // actually drove a tool session. NOTE: `selected_tool` is null once a
      // session Finishes (the tool is closed), so it canNOT distinguish "ran a
      // session" from "planner is done" — keying off it stops the loop after the
      // very first query. Instead inspect `last`, the planner's final return
      // value for this call: a finished session ends on a step object (e.g.
      // { op: "Finish" }); a planner that is genuinely done returns null/string
      // at entry (no Open), so `last` is null/string.
      const ranSession = typeof envelope.last === "object" && envelope.last !== null;
      if (!ranSession) {
        plannerSignalledDone = true;
        break;
      }
      sessionsRun += 1;
    }

    if (!plannerSignalledDone && !gatherNote) {
      gatherNote = `evidence gather hit the ${MAX_SESSIONS}-session budget before the planner signalled completion`;
    }
    if (gatherNote) {
      ctx.emit.message(`${gatherNote} — synthesising from partial evidence`);
    }
    ctx.emit.message(`Gathered ${sessionsRun} tool session(s)`);

    ctx.emit.message("Synthesising evidence from materialised tool archives");
    let report: TelemetryInvestigatorReport;
    try {
      report = normalizeReport(await AnalyzeTelemetryEvidence({ incident_json: brief }), incident, gatherNote);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: gatherNote ? `synthesis failed after ${gatherNote}: ${reason}` : `synthesis failed: ${reason}` };
    }
    return { message: JSON.stringify(report) };
  },
});

export {};
