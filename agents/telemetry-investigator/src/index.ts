/// <reference path="./baml-runtime.d.ts" />
import type { TelemetryInvestigatorReport, TelemetryFinding, RunContext, SessionResult } from "./baml-runtime";

// Telemetry (SCADA) investigator.
//
// TypeScript owns the evidence checklist. The LLM performs runner-provided
// Grafana MCP calls directly so tool-use stays visible in @N archives for
// synthesis/citation.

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

const DEFAULT_MACHINE = "cvd-chamber-01";
// Asset-history window for CMMS annotations. This is intentionally separate from
// the incident window: service records are historical evidence, not live telemetry.
const ASSET_HISTORY_LOOKBACK_DAYS = 90;

// Archive read limits per tool. This is single source of truth — BAML prompt
// defers to limit stated in each delegated goal.
const METRIC_PAGE_READ_LIMIT = 120;
const LOG_PAGE_READ_LIMIT = 120;

function incidentMachine(incident: Incident): string {
  const labels = incident.labels ?? {};
  return stringField(labels.machine) ?? DEFAULT_MACHINE;
}

// Build delegated investigation goal: precise checklist planner must satisfy.
// TypeScript computes exact selectors/windows; LLM performs tool Sends and reads
// archives so synthesis can cite them.
type GatherWorkItem = {
  id: string;
  toolName: "mcp/grafana/query_prometheus" | "mcp/grafana/query_loki_logs" | "mcp/grafana/get_annotations";
  signature: string;
  pageReadLimit: number;
  // Compact exact-input block for ONE Send. buildGatherGoal lists every item's
  // inputSpec in a single self-driven goal; the old per-item "single work item"
  // framing is gone now that the runtime self-paces via the archive ledger.
  inputSpec: string;
};

function buildGatherWorkItems(incident: Incident, coordinatorGoal?: string): GatherWorkItem[] {
  const machine = incidentMachine(incident);
  const inc = incidentWindow(incident);
  const base = baselineWindow(incident);
  const machineTag = `machine=${machine}`;
  const ann = annotationWindows(incident);
  const mesLogql = `{service="${MES_SERVICE}", log_kind="mes"} | json`;

  const prometheusGoal = (id: string, expr: string, startTime: string, endTime: string, windowName: string): GatherWorkItem => ({
    id,
    toolName: "mcp/grafana/query_prometheus",
    signature: `prometheus|${expr}|${startTime}|${endTime}|15`,
    pageReadLimit: METRIC_PAGE_READ_LIMIT,
    inputSpec: [
      `${id} — ${windowName} via mcp/grafana/query_prometheus:`,
      `- datasourceUid: prometheus`,
      `- expr: ${expr}`,
      `- queryType: range`,
      `- startTime: ${startTime}`,
      `- endTime: ${endTime}`,
      `- stepSeconds: 15`,
    ].join("\n"),
  });

  const sensorQueries: Array<[id: string, expr: string]> = [
    ["temperature_celsius", `scada_chamber_temperature_celsius{machine="${machine}"}`],
    ["vibration_mm_s", `scada_vibration_velocity_mm_s{machine="${machine}"}`],
    ["pressure_kpa", `scada_chamber_pressure_kpa{machine="${machine}"}`],
    ["coolant_flow_lpm", `scada_coolant_flow_lpm{machine="${machine}"}`],
  ];

  const items: GatherWorkItem[] = [];
  items.push(prometheusGoal(
    "scada:metric-discovery",
    `count by (__name__) ({machine="${machine}", __name__=~"scada_.*"})`,
    inc.startRfc3339,
    inc.endRfc3339,
    "incident-window metric discovery",
  ));
  for (const [id, expr] of sensorQueries) {
    items.push(prometheusGoal(`scada:${id}:incident`, expr, inc.startRfc3339, inc.endRfc3339, "incident-window"));
    items.push(prometheusGoal(`scada:${id}:baseline`, expr, base.startRfc3339, base.endRfc3339, "baseline-window"));
  }

  items.push({
    id: "mes:loki:incident",
    toolName: "mcp/grafana/query_loki_logs",
    signature: `loki|${mesLogql}|${inc.startRfc3339}|${inc.endRfc3339}|10|backward`,
    pageReadLimit: LOG_PAGE_READ_LIMIT,
    inputSpec: [
      `mes:loki:incident — incident-window MES logs via mcp/grafana/query_loki_logs:`,
      `- datasourceUid: loki`,
      `- logql: ${mesLogql}`,
      `- queryType: range`,
      `- startRfc3339: ${inc.startRfc3339}`,
      `- endRfc3339: ${inc.endRfc3339}`,
      `- limit: 10`,
      `- direction: backward`,
    ].join("\n"),
  });

  items.push({
    id: "annotations:cmms",
    toolName: "mcp/grafana/get_annotations",
    signature: `annotations|kind=cmms,${machineTag}|${ann.cmmsFromMs}|${ann.cmmsToMs}|20`,
    pageReadLimit: LOG_PAGE_READ_LIMIT,
    inputSpec: [
      `annotations:cmms — maintenance/CMMS asset history via mcp/grafana/get_annotations:`,
      `- tags: kind=cmms, ${machineTag}`,
      `- from: ${ann.cmmsFromMs}`,
      `- to: ${ann.cmmsToMs}`,
      `- limit: 20`,
      `- matchAny: false`,
    ].join("\n"),
  });

  items.push({
    id: "annotations:incident-window",
    toolName: "mcp/grafana/get_annotations",
    signature: `annotations|agentium-demo,${machineTag}|${ann.incidentFromMs}|${ann.incidentToMs}|20`,
    pageReadLimit: LOG_PAGE_READ_LIMIT,
    inputSpec: [
      `annotations:incident-window — incident/window annotations (incident=<id> tag if present) via mcp/grafana/get_annotations:`,
      `- tags: agentium-demo, ${machineTag}`,
      `- from: ${ann.incidentFromMs}`,
      `- to: ${ann.incidentToMs}`,
      `- limit: 20`,
      `- matchAny: false`,
    ].join("\n"),
  });

  return items;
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

function analyzeTelemetryEvidenceCompatInput(args: {
  incident_json: string;
  deterministic_evidence_json: string;
}): Promise<TelemetryInvestigatorReport> {
  return (AnalyzeTelemetryEvidence as unknown as (input: typeof args) => Promise<TelemetryInvestigatorReport>)(args);
}

// Guardrails over LLM synthesis: bound evidence line lengths,
// ensure the machine id is always grounded in the incident envelope rather than
// hallucinated, and surface any gather shortfall as a leading caveat so a partial
// report is never mistaken for a complete one.
type RuntimeHop = {
  status?: unknown;
  tool_name?: unknown;
  output?: unknown;
  archive_ref?: unknown;
  result?: unknown;
  step?: unknown;
  op?: unknown;
  input?: unknown;
};

function asHop(step: unknown): RuntimeHop | undefined {
  return step && typeof step === "object" ? (step as RuntimeHop) : undefined;
}

function outputString(step: unknown): string | undefined {
  const output = asHop(step)?.output;
  return typeof output === "string" ? output : undefined;
}

function outputHeader(step: unknown): string | undefined {
  return outputString(step)?.split("\n", 1)[0];
}

function archiveRefFromStep(step: unknown): string | undefined {
  const ref = asHop(step)?.archive_ref;
  return typeof ref === "string" && ref.length > 0 ? ref : undefined;
}

function stepOp(step: unknown): string | undefined {
  const hop = asHop(step);
  if (!hop) return undefined;
  const maybeStep = hop.step;
  const opSource = maybeStep && typeof maybeStep === "object" ? (maybeStep as RuntimeHop) : hop;
  const op = opSource.op;
  if (typeof op === "string") return op;

  if (hop.status === "open" && typeof hop.tool_name === "string") return "Open";
  if (hop.status === "finished") return "Finish";
  if (hop.status === "aborted") return "Abort";
  if (hop.status === "done" && typeof hop.output === "string") {
    return hop.output.includes("cat -n @") ? "PageRead" : "Send";
  }
  return typeof hop.status === "string" ? hop.status : undefined;
}

function sendToolName(step: unknown): string | undefined {
  const hop = asHop(step);
  if (!hop) return undefined;
  const maybeStep = hop.step;
  const opSource = maybeStep && typeof maybeStep === "object" ? (maybeStep as RuntimeHop) : hop;
  const toolName = opSource.tool_name;
  return typeof toolName === "string" ? toolName : undefined;
}

function resultText(step: unknown): string | undefined {
  const content = (asHop(step)?.result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
    .find((text): text is string => typeof text === "string" && text.length > 0);
}

function envelopeStepSummary(steps: unknown[]): string {
  const ops = steps.map(stepOp).filter((op): op is string => typeof op === "string");
  return ops.length > 0 ? ops.join("→") : "n/a";
}

// --- Deterministic SCADA table -------------------------------------------------
//
// The metrics[] table is FACT, not interpretation: every value comes straight from
// the Prometheus archives TS already gathered. We build it in TS instead of asking
// the model to transcribe it, because synthesis is non-deterministic about the table
// — grok has emitted metrics:[] while correctly citing the same numbers in prose (an
// empty "No SCADA sensor evidence" report over archives it had read). TS-owned means
// the table always mirrors the archives, is never dropped, and never carries a wrong
// trend direction. The model keeps the interpretive prose (likely_cause, actions).

type ScadaSensorSpec = { name: string; metric: string; unit: string };
const SCADA_SENSORS: ScadaSensorSpec[] = [
  { name: "temperature_celsius", metric: "scada_chamber_temperature_celsius", unit: "°C" },
  { name: "vibration_mm_s", metric: "scada_vibration_velocity_mm_s", unit: "mm/s" },
  { name: "pressure_kpa", metric: "scada_chamber_pressure_kpa", unit: "kPa" },
  { name: "coolant_flow_lpm", metric: "scada_coolant_flow_lpm", unit: "L/min" },
];

// Deviation bands, relative to baseline. Root = the non-alerting sensor most off-band
// once it clears ROOT_REL; CORR_REL sorts the rest into correlated vs normal; TREND_REL
// is the flat deadband so sub-noise wiggle does not read as a move.
const ROOT_REL = 0.08;
const CORR_REL = 0.05;
const TREND_REL = 0.03;

// The sensor the alert fired on = the symptom candidate, from the alert name.
function alertingSensorName(incident: Incident): string {
  const alert = (incident.alertName ?? "").toLowerCase();
  if (alert.includes("vibration")) return "vibration_mm_s";
  if (alert.includes("pressure")) return "pressure_kpa";
  return "temperature_celsius"; // thermal demo default (HighChamberTemperature)
}

function average(xs: number[]): number {
  return xs.reduce((sum, x) => sum + x, 0) / xs.length;
}

// Numeric samples + window for ONE Prometheus archive. Metric-discovery (multi-series)
// and non-Prometheus bodies (Loki/annotations) yield no single metric → skipped.
function parseSensorArchive(body: string, inc: MsWindow, base: MsWindow): { metric?: string; window?: string; values: number[] } {
  try {
    const parsed = JSON.parse(body) as { data?: Array<{ metric?: { __name__?: unknown }; values?: unknown }> };
    const series = Array.isArray(parsed?.data) ? parsed.data : [];
    const names = new Set<string>();
    const values: number[] = [];
    let firstTsMs: number | undefined;
    for (const s of series) {
      const nm = s?.metric?.__name__;
      if (typeof nm === "string") names.add(nm);
      const vals = s?.values;
      if (!Array.isArray(vals)) continue;
      for (const pair of vals) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        if (firstTsMs === undefined) {
          const t = Number(pair[0]);
          if (Number.isFinite(t)) firstTsMs = t * 1000;
        }
        const v = Number(pair[1]);
        if (Number.isFinite(v)) values.push(v);
      }
    }
    const metric = names.size === 1 ? [...names][0] : undefined;
    let window: string | undefined;
    if (firstTsMs !== undefined) {
      if (firstTsMs >= inc.startMs && firstTsMs <= inc.endMs) window = "incident";
      else if (firstTsMs >= base.startMs && firstTsMs <= base.endMs) window = "baseline";
      else window = "other";
    }
    return { metric, window, values };
  } catch {
    return { values: [] };
  }
}

// Build the SCADA table deterministically from the gathered Prometheus archives.
// baseline = mean of baseline-window samples; incident_peak = the incident-window
// extreme FURTHEST from baseline (peak for a rise, trough for a drop); trend + role
// derive from the relative deviation. Only sensors with archive data get a row — an
// empty result honestly means no SCADA archives were gathered, never a model whim.
function buildDeterministicMetrics(
  archivesByRef: Map<string, GatheredArchive>,
  inc: MsWindow,
  base: MsWindow,
  incident: Incident,
): TelemetryFinding[] {
  type Agg = { baseline: number[]; incident: number[] };
  const bySensor = new Map<string, Agg>();
  for (const archive of archivesByRef.values()) {
    const { metric, window, values } = parseSensorArchive(archive.body, inc, base);
    if (!metric || values.length === 0) continue;
    const spec = SCADA_SENSORS.find((s) => s.metric === metric);
    if (!spec || (window !== "incident" && window !== "baseline")) continue;
    const agg = bySensor.get(spec.name) ?? { baseline: [], incident: [] };
    if (window === "incident") agg.incident.push(...values);
    else agg.baseline.push(...values);
    bySensor.set(spec.name, agg);
  }

  const machine = incidentMachine(incident);
  const alerting = alertingSensorName(incident);

  // Representative values + relative deviation per sensor that has data.
  const computed = SCADA_SENSORS.map((spec) => {
    const agg = bySensor.get(spec.name);
    if (!agg) return undefined;
    const baselineVal = agg.baseline.length ? average(agg.baseline) : undefined;
    let incidentVal: number | undefined;
    if (agg.incident.length) {
      const lo = Math.min(...agg.incident);
      const hi = Math.max(...agg.incident);
      incidentVal = baselineVal === undefined
        ? hi
        : Math.abs(hi - baselineVal) >= Math.abs(lo - baselineVal) ? hi : lo;
    }
    const rel = baselineVal !== undefined && incidentVal !== undefined && baselineVal !== 0
      ? (incidentVal - baselineVal) / Math.abs(baselineVal)
      : undefined;
    return { spec, baselineVal, incidentVal, rel };
  }).filter((r): r is { spec: ScadaSensorSpec; baselineVal: number | undefined; incidentVal: number | undefined; rel: number | undefined } => r !== undefined);

  if (computed.length === 0) return [];

  // Root = the most off-band NON-alerting sensor once it clears ROOT_REL; otherwise
  // the alerting sensor is its own root (e.g. a pressure fault alerting on pressure).
  const rootCandidate = computed
    .filter((r) => r.spec.name !== alerting && r.rel !== undefined)
    .sort((a, b) => Math.abs(b.rel as number) - Math.abs(a.rel as number))[0];
  const rootName = rootCandidate && Math.abs(rootCandidate.rel as number) >= ROOT_REL
    ? rootCandidate.spec.name
    : alerting;

  const fmt = (v: number | undefined, unit: string) => (v === undefined ? "n/a" : `${v.toFixed(2)} ${unit}`);

  return computed.map(({ spec, baselineVal, incidentVal, rel }) => {
    const trend = rel === undefined ? "unknown" : rel > TREND_REL ? "rising" : rel < -TREND_REL ? "falling" : "flat";
    let role: string;
    if (spec.name === rootName) role = "root";
    else if (spec.name === alerting) role = "symptom";
    else if (rel !== undefined && Math.abs(rel) >= CORR_REL) role = "correlated";
    else role = "normal";
    const pct = rel === undefined ? "" : ` (${rel >= 0 ? "+" : ""}${(rel * 100).toFixed(1)}%)`;
    const delta_summary = baselineVal !== undefined && incidentVal !== undefined
      ? `Incident ${fmt(incidentVal, spec.unit)} vs baseline ${fmt(baselineVal, spec.unit)} — ${trend}${pct}`
      : "Insufficient window coverage to compare.";
    return {
      name: spec.name,
      query: `${spec.metric}{machine="${machine}"}`,
      baseline: fmt(baselineVal, spec.unit),
      incident_peak: fmt(incidentVal, spec.unit),
      delta_summary,
      trend,
      role,
    };
  });
}

function normalizeReport(
  report: TelemetryInvestigatorReport,
  incident: Incident,
  deterministicMetrics: TelemetryFinding[],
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
    // SCADA table is TS-owned, not the model's — derived from the raw Prometheus
    // archives so it can never be dropped or given a wrong trend direction.
    metrics: deterministicMetrics,
    open_questions: report.open_questions ?? [],
    caveats: gatherNote ? [`Evidence may be incomplete: ${gatherNote}`, ...caveats] : caveats,
  };

  return next;
}

// --- Self-driven gather support -------------------------------------------------
//
// Coverage is judged from STRUCTURAL step facts only — never by matching the
// runtime's Send-header string back to a work item. Runtime headers truncate long
// args (`expr="scada_chamber_pressur…"`, `tags=[2 items]`), so the discriminating
// token (full metric name / tag) is absent and per-item string matching silently
// under-counts — which previously spawned a pointless follow-up that blew the
// coordinator deadline. The two facts that survive truncation:
//   1. the tool name — it sits at the HEAD of the header
//      (`mcp/grafana/<tool>:Send(`), before the truncation point;
//   2. the op + archive_ref — runtime step structure, not a parsed string.
// We also trust the model's own completion signal: it returns null (→ a terminal
// Finish step) only once its delegated checklist is satisfied.

// Last meaningful op in a session (skips trailing nulls/unknowns).
function lastStepOp(steps: unknown[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const op = stepOp(steps[i]);
    if (op) return op;
  }
  return undefined;
}

// Did the model self-terminate (returned null/string → Finish), as opposed to the
// executor being cut off at max_steps mid-gather? A clean finish is the model
// asserting that its delegated evidence checklist is complete.
function sessionFinishedClean(steps: unknown[]): boolean {
  const op = lastStepOp(steps);
  return op === "Finish" || op === "ReadOnlyFinish";
}

// Tool name from a Send step. Prefer the typed step field; fall back to the header
// PREFIX, which is never truncated (truncation hits args deep in the parens).
function sendStepToolName(step: unknown): string | undefined {
  return sendToolName(step)
    ?? outputHeader(step)?.match(/(?:^@\d+\s*·\s*)?(mcp\/grafana\/[a-z_]+):Send\(/)?.[1];
}

// Count materialised Send archives, total and per tool. A Send credits coverage
// when it produced an archive_ref; no header-arg matching, no PageRead required.
function tallyMaterializedSends(steps: unknown[]): { total: number; perTool: Record<string, number> } {
  const perTool: Record<string, number> = {};
  let total = 0;
  for (const step of steps) {
    if (stepOp(step) !== "Send" || !archiveRefFromStep(step)) continue;
    total += 1;
    const tool = sendStepToolName(step);
    if (tool) perTool[tool] = (perTool[tool] ?? 0) + 1;
  }
  return { total, perTool };
}

type GatheredArchive = { ref: string; tool: string; query: string; body: string };

// Pull the materialised tool-result bodies out of the gather steps. These ARE the
// archives synthesis must read: the runner captures each Send's FULL result inline
// in the step record (envelope.steps[].result.content[].text), so we hand them to
// synthesis explicitly via deterministic_evidence_json. We do NOT rely on a runtime
// `conversation_transcript` tag — it is empty for the standalone AnalyzeTelemetryEvidence
// call, which is why synthesis was previously data-blind and copied schema examples.
function collectArchives(steps: unknown[]): GatheredArchive[] {
  const out: GatheredArchive[] = [];
  for (const step of steps) {
    if (stepOp(step) !== "Send") continue;
    const ref = archiveRefFromStep(step);
    const body = resultText(step);
    if (!ref || !body) continue;
    out.push({
      ref,
      tool: (sendStepToolName(step) ?? "unknown").replace("mcp/grafana/", ""),
      query: (outputHeader(step) ?? "").replace(/^@\d+\s*·\s*/, ""),
      body,
    });
  }
  return out;
}

// Per-archive body cap — keeps the synthesis prompt bounded. Sized to hold the
// largest real archive whole: prometheus sensor windows are ~1-3KB, but the MES
// (Loki) and metric-discovery archives run ~9-10KB. The previous 8KB cap sliced
// those mid-JSON, producing a mangled blob that weak models dropped (→ "No MES
// evidence"). 32KB keeps every real archive intact; the cap now only guards a
// pathological blob, and even then it trims on a record boundary (see clampArchiveBody).
const MAX_ARCHIVE_BODY_CHARS = 32_000;

// Clamp an over-cap archive body WITHOUT cutting mid-token: trim back to the last
// record/array/line boundary before the cap so the kept prefix stays parseable.
function clampArchiveBody(body: string): string {
  if (body.length <= MAX_ARCHIVE_BODY_CHARS) return body;
  const head = body.slice(0, MAX_ARCHIVE_BODY_CHARS);
  const boundary = Math.max(head.lastIndexOf("},"), head.lastIndexOf("}]"), head.lastIndexOf("\n"));
  const kept = boundary > 0 ? head.slice(0, boundary + 1) : head;
  return `${kept} …(${body.length - kept.length} more chars truncated)`;
}

type MsWindow = { startMs: number; endMs: number };

// Deterministically derive {sensor, window} from a Prometheus result body so synthesis
// never has to guess which archive is which. The body carries the FULL metric name
// (`__name__`, untruncated) and the sample timestamps, so we classify the archive's
// window by its first sample. Non-Prometheus bodies (Loki/annotations) yield {}.
function archiveLabels(body: string, inc: MsWindow, base: MsWindow): { sensor?: string; window?: string } {
  try {
    const parsed = JSON.parse(body) as { data?: Array<{ metric?: { __name__?: unknown }; values?: unknown }> };
    const series = Array.isArray(parsed?.data) ? parsed.data : undefined;
    if (!series || series.length === 0) return {};
    const names = new Set<string>();
    let firstTsMs: number | undefined;
    for (const s of series) {
      const nm = s?.metric?.__name__;
      if (typeof nm === "string") names.add(nm);
      const vals = s?.values;
      if (firstTsMs === undefined && Array.isArray(vals) && Array.isArray(vals[0])) {
        const t = Number((vals[0] as unknown[])[0]);
        if (Number.isFinite(t)) firstTsMs = t * 1000;
      }
    }
    const sensor = names.size === 1 ? [...names][0] : names.size > 1 ? `${names.size} series (metric discovery)` : undefined;
    let window: string | undefined;
    if (firstTsMs !== undefined) {
      if (firstTsMs >= inc.startMs && firstTsMs <= inc.endMs) window = "incident";
      else if (firstTsMs >= base.startMs && firstTsMs <= base.endMs) window = "baseline";
      else window = "other";
    }
    return { sensor, window };
  } catch {
    return {};
  }
}

// Serialise gathered archives into the deterministic_evidence_json the synthesis
// function reads. One entry per materialised Send, keyed by its @N ref, tagged with
// the sensor + window so the model cannot confuse incident vs baseline.
function buildEvidenceJson(archivesByRef: Map<string, GatheredArchive>, inc: MsWindow, base: MsWindow): string {
  return JSON.stringify({
    incident_window: { startMs: inc.startMs, endMs: inc.endMs },
    baseline_window: { startMs: base.startMs, endMs: base.endMs },
    archives: Array.from(archivesByRef.values()).map((a) => {
      const { sensor, window } = archiveLabels(a.body, inc, base);
      return {
        ref: a.ref,
        tool: a.tool,
        sensor: sensor ?? "n/a",
        window: window ?? "n/a",
        query: a.query,
        body: clampArchiveBody(a.body),
      };
    }),
  });
}

// Expected Send count per tool — deterministic, derived from the TS-owned worklist
// (incident envelope → buildGatherWorkItems). Never model output, never truncated.
function expectedToolTally(workItems: GatherWorkItem[]): Record<string, number> {
  return workItems.reduce<Record<string, number>>((acc, it) => {
    acc[it.toolName] = (acc[it.toolName] ?? 0) + 1;
    return acc;
  }, {});
}

// One self-driven investigation goal covering ALL items. On a follow-up pass the
// SAME full checklist is re-listed (we no longer attribute archives to items, so we
// cannot prune the list), but the directive reframes it as a CONTINUATION: the model
// consults session_context.archives (the runtime persists the prior pass's ledger
// across sessions) and gathers only the gaps. It paces itself off the runtime
// archive ledger / result_ready / duplicate signals instead of TS chopping per item.
function buildGatherGoal(
  incident: Incident,
  coordinatorGoal: string | undefined,
  items: GatherWorkItem[],
  followup: boolean,
): string {
  const inc = incidentWindow(incident);
  const base = baselineWindow(incident);
  const header = [
    `Incident: ${incident.alertName ?? "GrafanaAlert"} on ${incidentMachine(incident)}.`,
    `INCIDENT window: ${inc.startRfc3339} … ${inc.endRfc3339}`,
    `BASELINE window: ${base.startRfc3339} … ${base.endRfc3339}`,
    coordinatorGoal && coordinatorGoal.trim().length > 0 ? `Coordinator context: ${coordinatorGoal.trim()}` : undefined,
  ].filter((line): line is string => typeof line === "string");
  const directive = followup
    ? "CONTINUATION PASS: a previous pass was interrupted before you finished — do NOT start over. The archives you already materialised are listed under session_context.archives below; for any evidence item you already hold, read its cited @N instead of re-querying (re-issuing is rejected as a duplicate). Issue Sends ONLY for items that have no archive yet, then return null."
    : "Gather ALL evidence items listed below within THIS session.";
  const rules = [
    "Execute EXACTLY ONE Send per item, then move to the next item.",
    `Each Send is auto-captured as an @N archive; when session_context.status is "result_ready" your last Send is stored — do NOT read it back unless you need specific values for later reasoning.`,
    `NEVER re-issue an identical Send. Consult session_context.archives for what you already hold; if the runtime returns status "duplicate" it already has that archive — read the cited @N instead of re-querying.`,
    "Return null only once every item below has a materialised archive (or a repeated tool error makes one impossible — then stop with what you have).",
  ];
  const checklist = items.map((it, i) => `${i + 1}. ${it.inputSpec}`).join("\n\n");
  return [...header, "", directive, ...rules, "", "EVIDENCE ITEMS:", checklist].join("\n");
}

__chat_register({
  run: async (ctx: RunContext): Promise<SessionResult> => {
    const req = parseRequest(ctx.text ?? "");
    const incident = req.incident ?? {};
    if (incidentStartsAtMs(incident) === null) {
      return { error: "invalid incident envelope: startsAt must be a non-zero RFC3339 timestamp" };
    }
    const brief = incidentBrief(incident);
    const workItems = buildGatherWorkItems(incident, req.goal);
    // Window bounds (ms) for labelling each archive incident/baseline in the evidence JSON.
    const incRfc = incidentWindow(incident);
    const baseRfc = baselineWindow(incident);
    const incMs: MsWindow = { startMs: Date.parse(incRfc.startRfc3339), endMs: Date.parse(incRfc.endRfc3339) };
    const baseMs: MsWindow = { startMs: Date.parse(baseRfc.startRfc3339), endMs: Date.parse(baseRfc.endRfc3339) };
    const startedAtMs = Date.now();
    const SAFE_GATHER_BUDGET_MS = 460_000;
    const MIN_SYNTHESIS_MARGIN_MS = 120_000;
    // Mirrors maintenance-coordinator A2A_DEADLINE_MS (600s); startedAtMs is slightly later than coordinator session open, so keep a wide synthesis margin.
    const COORDINATOR_A2A_DEADLINE_MS = 600_000;
    const budgetRemainingMs = (): number => SAFE_GATHER_BUDGET_MS - (Date.now() - startedAtMs);
    const coordinatorRemainingMs = (): number => COORDINATOR_A2A_DEADLINE_MS - (Date.now() - startedAtMs);

    ctx.emit.message(`Investigating ${incident.alertName ?? "alert"} on ${incidentMachine(incident)}`);
    ctx.emit.message(`Driving evidence worklist: ${workItems.length} item(s) in one self-driven session`);

    // Self-driven gather. The runtime surfaces an archive ledger, reports
    // status=result_ready after each one-shot Send, and suppresses duplicate Sends,
    // so the model gathers every item in ONE session. We trust the model's clean
    // finish (it returns null only when done); a follow-up fires only if the executor
    // was cut off mid-gather. TS then extracts the materialised archive bodies from
    // the gather steps and hands them to synthesis explicitly (deterministic_evidence_json)
    // — synthesis never relied on a runtime transcript tag, which is empty for it.
    const expectedTotal = workItems.length;
    const expectedPerTool = expectedToolTally(workItems);
    const shortfalls: string[] = [];
    // Materialised Send archives aggregated across primary + optional follow-up.
    // Structural tally only (op + archive_ref + untruncated tool prefix); see notes
    // on tallyMaterializedSends for why no per-item header matching is used.
    const sendTally = { total: 0, perTool: {} as Record<string, number> };
    const mergeTally = (t: { total: number; perTool: Record<string, number> }): void => {
      sendTally.total += t.total;
      for (const [tool, n] of Object.entries(t.perTool)) sendTally.perTool[tool] = (sendTally.perTool[tool] ?? 0) + n;
    };
    // Archive bodies fed to synthesis, deduped by @N ref across primary + follow-up.
    const archivesByRef = new Map<string, GatheredArchive>();
    // ~3 hops/item (Send + occasional read/retry); the runtime dedups re-issues.
    const SESSION_MAX_STEPS = Math.min(40, Math.max(8, expectedTotal * 3));

    type GatherOutcome = { stop: boolean; finishedClean: boolean; retryable?: boolean };

    // A "session/connection closed" fatal is transient infra (e.g. the runner's
    // MCP tool session dropped mid-gather), NOT a logic error — a FRESH session
    // re-opens the connection, so it is worth one retry rather than surrendering.
    const isTransientSessionError = (msg: unknown): boolean =>
      /session (already )?closed|connection (closed|reset|refused)|transport|broken pipe|EOF/i.test(String(msg ?? ""));

    const runGatherSession = async (items: GatherWorkItem[], maxSteps: number, label: string): Promise<GatherOutcome> => {
      if (items.length === 0) return { stop: false, finishedClean: true };
      if (budgetRemainingMs() <= 0) {
        shortfalls.push(`${label}: gather budget exhausted after ${Date.now() - startedAtMs}ms`);
        return { stop: true, finishedClean: false };
      }
      // "followup" continues from existing archives; "primary"/"retry" gather fresh.
      const goal = buildGatherGoal(incident, req.goal, items, label === "followup");
      let envelope;
      try {
        envelope = await runGeneratedStepExecutor(
          "DecideInvestigationAction",
          { incident_brief: brief, investigation_goal: goal },
          { max_steps: maxSteps },
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        shortfalls.push(`${label}: executor stopped: ${reason}`);
        const fatal = reason.includes("No invocation context") || reason.includes("no active session for routing");
        return { stop: fatal, finishedClean: false, retryable: isTransientSessionError(reason) };
      }
      if (envelope.outcome === "fatal") {
        shortfalls.push(`${label}: fatal: ${envelope.message}`);
        return { stop: true, finishedClean: false, retryable: isTransientSessionError(envelope.message) };
      }
      if (envelope.outcome === "agent_correctable") {
        shortfalls.push(`${label}: correctable: ${truncateLine(envelope.recovery.mistake)}`);
        return { stop: false, finishedClean: false };
      }
      const steps = envelope.steps as unknown[];
      const tally = tallyMaterializedSends(steps);
      mergeTally(tally);
      for (const a of collectArchives(steps)) if (!archivesByRef.has(a.ref)) archivesByRef.set(a.ref, a);
      const finishedClean = sessionFinishedClean(steps);
      ctx.emit.message(`gather ${label}: steps=${steps.length} ops=${envelopeStepSummary(steps)} sends=${tally.total}/${items.length} finished=${finishedClean ? "clean" : "cutoff"}`);
      return { stop: false, finishedClean };
    };

    let primary = await runGatherSession(workItems, SESSION_MAX_STEPS, "primary");

    // Transient infra stop (e.g. runner MCP tool session dropped mid-gather, returned
    // as a "session closed" fatal) → retry ONCE in a fresh session, which re-opens the
    // MCP connection. Without this, one dropped session yields an empty 0-archive report.
    if (primary.stop && primary.retryable && archivesByRef.size === 0
        && budgetRemainingMs() > 0 && coordinatorRemainingMs() >= MIN_SYNTHESIS_MARGIN_MS) {
      ctx.emit.message("Gather hit a transient session error; retrying in a fresh session");
      primary = await runGatherSession(workItems, SESSION_MAX_STEPS, "retry");
    }

    // Fire ONE bounded follow-up ONLY when the primary did not self-terminate —
    // i.e. the executor was cut off at max_steps (or hit a correctable mistake)
    // while still mid-gather, so the model never got to decide it was done.
    //
    // A clean finish is the model asserting it has the evidence it needs; trust it
    // and synthesise, WHATEVER the Send count. We deliberately do NOT force a
    // minimum count: that would second-guess a legitimate "2 Sends was enough"
    // decision, and re-deriving "missing" items from truncated headers is the false
    // positive that previously spawned a duplicate-Send follow-up which blew the
    // coordinator deadline (the runtime dedups, so on a clean finish a follow-up can
    // only re-confirm what we already hold). The Send tally below is informational
    // only — it annotates the report, it never gates gathering.
    if (!primary.stop && !primary.finishedClean
        && budgetRemainingMs() > 0 && coordinatorRemainingMs() >= MIN_SYNTHESIS_MARGIN_MS) {
      await runGatherSession(workItems, Math.min(24, Math.max(6, expectedTotal * 2)), "followup");
    }

    const toolGaps = Object.entries(expectedPerTool)
      .map(([tool, want]) => [tool.replace("mcp/grafana/", ""), sendTally.perTool[tool] ?? 0, want] as const)
      .filter(([, got, want]) => got < want)
      .map(([tool, got, want]) => `${tool} ${got}/${want}`);
    const gatherNote = [
      sendTally.total < expectedTotal ? `materialised ${sendTally.total}/${expectedTotal} Send archive(s)` : undefined,
      toolGaps.length > 0 ? `under-covered: ${toolGaps.join(", ")}` : undefined,
      shortfalls.length > 0 ? `shortfalls: ${shortfalls.join("; ")}` : undefined,
    ].filter((line): line is string => typeof line === "string").join(" | ");

    if (coordinatorRemainingMs() < MIN_SYNTHESIS_MARGIN_MS) {
      // Under deadline pressure, do NOT discard already-materialised archives.
      // AnalyzeTelemetryEvidence reads @N archives from the transcript, so synthesise
      // over whatever we gathered (one bounded LLM call that fits the remaining margin)
      // and flag the shortfall. Only fall back to an empty report if synthesis fails.
      const deadlineNote = [
        gatherNote || undefined,
        `Synthesised under deadline pressure: ${sendTally.total}/${expectedTotal} archives gathered with ${coordinatorRemainingMs()}ms coordinator budget remaining.`,
      ].filter((line): line is string => typeof line === "string" && line.length > 0).join(" | ");
      ctx.emit.message(`Deadline pressure; synthesising from ${sendTally.total}/${expectedTotal} gathered archive(s)`);
      try {
        const partial = normalizeReport(
          await analyzeTelemetryEvidenceCompatInput({ incident_json: brief, deterministic_evidence_json: buildEvidenceJson(archivesByRef, incMs, baseMs) }),
          incident,
          buildDeterministicMetrics(archivesByRef, incMs, baseMs, incident),
          deadlineNote,
        );
        return { message: JSON.stringify(partial) };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const deadlineReport: TelemetryInvestigatorReport = {
          machine: incidentMachine(incident),
          alert_name: incident.alertName ?? "GrafanaAlert",
          status: incident.status ?? "unknown",
          incident_id: incident.fingerprint ?? incident.contextId ?? "n/a",
          metrics: [],
          mes_samples: [],
          maintenance_history: [],
          likely_cause: "n/a",
          confidence: "low",
          predictive_signal: "n/a",
          open_questions: ["Synthesis failed under deadline pressure."],
          caveats: [`Gathered ${sendTally.total}/${expectedTotal} archives but synthesis failed with ${coordinatorRemainingMs()}ms budget remaining: ${reason}`],
        };
        return { message: JSON.stringify(deadlineReport) };
      }
    }

    ctx.emit.message(`Gathered ${sendTally.total}/${expectedTotal} Send archive(s): ${Object.entries(sendTally.perTool).map(([tool, n]) => `${tool.replace("mcp/grafana/", "")}=${n}`).join(", ") || "none"}`);
    if (gatherNote) ctx.emit.message(`Evidence coverage incomplete; synthesising partial report: ${gatherNote}`);
    ctx.emit.message(`Synthesising evidence from ${archivesByRef.size} materialised tool archive(s)`);
    let report: TelemetryInvestigatorReport;
    try {
      report = normalizeReport(
        await analyzeTelemetryEvidenceCompatInput({ incident_json: brief, deterministic_evidence_json: buildEvidenceJson(archivesByRef, incMs, baseMs) }),
        incident,
        buildDeterministicMetrics(archivesByRef, incMs, baseMs, incident),
        gatherNote || undefined,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `synthesis failed: ${reason}` };
    }
    return { message: JSON.stringify(report) };
  },
});

export {};
