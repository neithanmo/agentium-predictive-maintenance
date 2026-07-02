/// <reference path="./baml-runtime.d.ts" />
/// <reference path="./tool-session.d.ts" />
import type { TelemetryInvestigatorReport, TelemetryFinding, RunContext, SessionResult } from "./baml-runtime";

// Telemetry (SCADA) investigator.
//
// TypeScript owns ALL evidence gathering, deterministically. It drives the Grafana
// MCP tool sessions itself (openToolSession → send → finish) instead of letting the
// LLM issue Sends in a ReAct loop. Keeping the model OUT of the gather path is the
// whole point: the old loop re-sent the full transcript (fat Prometheus blobs) every
// round, so per-round latency ballooned 10s → 4min and blew the coordinator's 600s
// A2A deadline. Now:
//   - metrics come from ONE run_panel_query covering all four SCADA panels across the
//     baseline→incident span; TS splits samples by window and computes the table;
//   - MES logs + CMMS/incident annotations come from one Send each;
//   - synthesis is a SINGLE bounded LLM call over pre-formatted evidence — no loop,
//     no accumulation, constant input size.
// The SCADA table (previous/current/delta/trend/role) is FACT computed in TS; the
// model only writes interpretive prose (likely_cause, actions, predictive_signal).

// The stepper-sim emits MES logs; Alloy promotes `service` + `log_kind` labels.
const MES_SERVICE = "stepper-sim";

const DEFAULT_MACHINE = "cvd-chamber-01";
// Asset-history window for CMMS annotations. Separate from the incident window:
// service records are historical evidence, not live telemetry.
const ASSET_HISTORY_LOOKBACK_DAYS = 90;

// The SCADA dashboard whose panels carry the four sensors. run_panel_query executes
// each panel's own PromQL, so ONE call returns every sensor for a window.
const SCADA_DASHBOARD_UID = "agentium-demo-scada";
const SCADA_PANEL_IDS = [1, 2, 3, 4];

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

type MsWindow = { startMs: number; endMs: number };

function parseRequest(text: string): InvestigationRequest {
  try {
    const raw = JSON.parse(text) as unknown;
    return raw && typeof raw === "object" ? (raw as InvestigationRequest) : {};
  } catch {
    return { task: text };
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function incidentMachine(incident: Incident): string {
  const labels = incident.labels ?? {};
  return stringField(labels.machine) ?? DEFAULT_MACHINE;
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

function incidentStartsAtMs(incident: Incident): number | null {
  if (zeroTimestamp(incident.startsAt)) return null;
  const parsed = Date.parse(incident.startsAt!);
  return Number.isFinite(parsed) ? parsed : null;
}

function incidentWindow(incident: Incident): { startRfc3339: string; endRfc3339: string } {
  const startsAtMs = incidentStartsAtMs(incident);
  if (startsAtMs === null) throw new Error("incident.startsAt missing or invalid");
  const startMs = startsAtMs - 30_000;
  const effectiveEndMs = zeroTimestamp(incident.endsAt)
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

// --- Deterministic tool-session driver -----------------------------------------
//
// One Send per tool call, driven by TS. The runtime owns the Open/Finish lifecycle
// around the handle; we open, fire exactly ONE Send, drain the stream, and finish.
// No LLM planner, no @N ledger, no per-round transcript growth.
const TOOL_DEADLINE_MS = 90_000;
const SESSION_STALL_MS = 30_000;

async function runSingleSend(toolName: string, sendInput: Record<string, unknown>): Promise<unknown> {
  let session: ToolSessionHandle | null = await openToolSession(toolName, {});
  try {
    await session.send(sendInput);
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    for (;;) {
      const now = Date.now();
      if (now - startedAt > TOOL_DEADLINE_MS) throw new Error(`${toolName} exceeded ${TOOL_DEADLINE_MS}ms deadline`);
      if (now - lastProgressAt > SESSION_STALL_MS) throw new Error(`${toolName} stalled (${SESSION_STALL_MS}ms with no progress)`);
      const next = await session.continue();
      if (next && typeof next === "object") {
        const obj = next as Record<string, unknown>;
        const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
        if (status === "streaming") {
          lastProgressAt = Date.now();
          continue;
        }
        if (status === "error") throw new Error(JSON.stringify(obj.error ?? obj));
        await session.finish();
        session = null;
        return "output" in obj ? obj.output : next;
      }
      await session.finish();
      session = null;
      return next;
    }
  } catch (error) {
    if (session) {
      try { await session.abort(error instanceof Error ? error.message : String(error)); } catch { /* best-effort */ }
    }
    throw error;
  }
}

// MCP tool results wrap their payload as { content: [{ text: "<json>" }] }. Pull the
// first text part; fall back to a raw string / stringified object.
function mcpTextOutput(output: unknown): string | undefined {
  if (typeof output === "string") return output.length > 0 ? output : undefined;
  if (!output || typeof output !== "object") return undefined;
  const content = (output as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
      .find((value): value is string => typeof value === "string" && value.length > 0);
    if (text) return text;
  }
  return undefined;
}

function bodyText(output: unknown): string | undefined {
  return mcpTextOutput(output) ?? (output && typeof output === "object" ? JSON.stringify(output) : undefined);
}

function mcpOutputError(output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  if ((output as { is_error?: unknown }).is_error !== true) return undefined;
  return mcpTextOutput(output) ?? "tool returned is_error=true";
}

// --- SCADA table (TS-owned) ----------------------------------------------------
//
// The metrics[] table is FACT, not interpretation: every value comes from the
// run_panel_query samples TS gathered. We build it in TS because synthesis is
// non-deterministic about the table — grok has emitted metrics:[] while correctly
// citing the same numbers in prose. TS-owned means the table always mirrors the
// samples, is never dropped, and never carries a wrong trend direction.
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

// Prometheus timestamps come back in seconds (10-digit); tolerate ms too.
function toMs(ts: number): number {
  return ts < 1e12 ? ts * 1000 : ts;
}

// Parse a run_panel_query result body into per-sensor [tsMs, value] samples.
// Shape: { results: { "<panelId>": { results: [ { metric: {__name__, machine}, values: [[ts,"val"],…] } ] } } }.
// Sensor identity comes from metric.__name__ (authoritative), NOT the panel id.
function parsePanelSamples(body: string, machine: string): Map<string, Array<[number, number]>> {
  const bySensor = new Map<string, Array<[number, number]>>();
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return bySensor; }
  const panels = parsed && typeof parsed === "object" && (parsed as { results?: unknown }).results
    && typeof (parsed as { results?: unknown }).results === "object"
    ? (parsed as { results: Record<string, unknown> }).results
    : {};
  for (const panel of Object.values(panels)) {
    const series = panel && typeof panel === "object" ? (panel as { results?: unknown }).results : undefined;
    if (!Array.isArray(series)) continue;
    for (const s of series) {
      if (!s || typeof s !== "object") continue;
      const metric = (s as { metric?: { __name__?: unknown; machine?: unknown } }).metric ?? {};
      const name = typeof metric.__name__ === "string" ? metric.__name__ : undefined;
      const spec = SCADA_SENSORS.find((x) => x.metric === name);
      if (!spec) continue;
      if (typeof metric.machine === "string" && metric.machine !== machine) continue;
      const values = (s as { values?: unknown }).values;
      if (!Array.isArray(values)) continue;
      const arr = bySensor.get(spec.name) ?? [];
      for (const pair of values) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const ts = Number(pair[0]);
        const val = Number(pair[1]);
        if (Number.isFinite(ts) && Number.isFinite(val)) arr.push([toMs(ts), val]);
      }
      bySensor.set(spec.name, arr);
    }
  }
  return bySensor;
}

type SensorStat = {
  spec: ScadaSensorSpec;
  previous?: number;      // baseline-window average
  current?: number;       // incident-window extreme furthest from baseline (peak or trough)
  rel?: number;           // relative deviation vs baseline
  incidentSpanMs?: number; // how long the incident-window evidence spans
};

// Split each sensor's samples into baseline vs incident windows and reduce to the
// representative previous/current values. Samples in the gap between the two windows
// (one span, one call) are simply ignored.
function computeSensorStats(bySensor: Map<string, Array<[number, number]>>, inc: MsWindow, base: MsWindow): SensorStat[] {
  return SCADA_SENSORS.map((spec): SensorStat | undefined => {
    const samples = bySensor.get(spec.name) ?? [];
    const baseVals = samples.filter(([t]) => t >= base.startMs && t <= base.endMs).map(([, v]) => v);
    const incPairs = samples.filter(([t]) => t >= inc.startMs && t <= inc.endMs);
    const incVals = incPairs.map(([, v]) => v);
    if (baseVals.length === 0 && incVals.length === 0) return undefined;
    const previous = baseVals.length ? average(baseVals) : undefined;
    let current: number | undefined;
    if (incVals.length) {
      const lo = Math.min(...incVals);
      const hi = Math.max(...incVals);
      current = previous === undefined
        ? hi
        : Math.abs(hi - previous) >= Math.abs(lo - previous) ? hi : lo;
    }
    const rel = previous !== undefined && current !== undefined && previous !== 0
      ? (current - previous) / Math.abs(previous)
      : undefined;
    const incTs = incPairs.map(([t]) => t);
    const incidentSpanMs = incTs.length >= 2 ? Math.max(...incTs) - Math.min(...incTs) : undefined;
    return { spec, previous, current, rel, incidentSpanMs };
  }).filter((r): r is SensorStat => r !== undefined);
}

// Build the SCADA table deterministically. Root = the most off-band NON-alerting
// sensor once it clears ROOT_REL; otherwise the alerting sensor is its own root.
// baseline = previous (baseline avg); incident_peak = current (incident extreme);
// delta_summary = pre-formatted magnitude + %, with the time span the change was
// observed over. trend/role are host-owned tags.
function buildMetricsTable(stats: SensorStat[], incident: Incident): TelemetryFinding[] {
  if (stats.length === 0) return [];
  const machine = incidentMachine(incident);
  const alerting = alertingSensorName(incident);

  const rootCandidate = stats
    .filter((r) => r.spec.name !== alerting && r.rel !== undefined)
    .sort((a, b) => Math.abs(b.rel as number) - Math.abs(a.rel as number))[0];
  const rootName = rootCandidate && Math.abs(rootCandidate.rel as number) >= ROOT_REL
    ? rootCandidate.spec.name
    : alerting;

  const fmt = (v: number | undefined, unit: string) => (v === undefined ? "n/a" : `${v.toFixed(2)} ${unit}`);

  return stats.map(({ spec, previous, current, rel, incidentSpanMs }) => {
    const trend = rel === undefined ? "unknown" : rel > TREND_REL ? "rising" : rel < -TREND_REL ? "falling" : "flat";
    let role: string;
    if (spec.name === rootName) role = "root";
    else if (spec.name === alerting) role = "symptom";
    else if (rel !== undefined && Math.abs(rel) >= CORR_REL) role = "correlated";
    else role = "normal";

    let delta_summary: string;
    if (previous !== undefined && current !== undefined) {
      const d = current - previous;
      const pct = rel === undefined ? "" : ` (${rel >= 0 ? "+" : ""}${(rel * 100).toFixed(1)}%)`;
      const over = incidentSpanMs !== undefined ? ` · ~${(incidentSpanMs / 60000).toFixed(1)}m` : "";
      delta_summary = `${d >= 0 ? "+" : ""}${d.toFixed(2)} ${spec.unit}${pct}${over}`;
    } else {
      delta_summary = "insufficient window coverage";
    }

    return {
      name: spec.name,
      query: `${spec.metric}{machine="${machine}"}`,
      baseline: fmt(previous, spec.unit),      // previous
      incident_peak: fmt(current, spec.unit),  // current
      delta_summary,
      trend,
      role,
    };
  });
}

// --- Evidence for synthesis ----------------------------------------------------
//
// Per-archive body cap; keeps the (single) synthesis prompt bounded. Trims on a
// record/array/line boundary so the kept prefix stays parseable.
const MAX_ARCHIVE_BODY_CHARS = 32_000;

function clampArchiveBody(body: string): string {
  if (body.length <= MAX_ARCHIVE_BODY_CHARS) return body;
  const head = body.slice(0, MAX_ARCHIVE_BODY_CHARS);
  const boundary = Math.max(head.lastIndexOf("},"), head.lastIndexOf("}]"), head.lastIndexOf("\n"));
  const kept = boundary > 0 ? head.slice(0, boundary + 1) : head;
  return `${kept} …(${body.length - kept.length} more chars truncated)`;
}

// --- MES log parsing -----------------------------------------------------------
//
// Loki returns { data: [ { timestamp, line: "<json>", labels } ] } where each `line`
// is itself a JSON MES record. We parse it in TS and hand synthesis a COMPACT,
// human-readable line per record (step · temp · coolant · state · lot/recipe) so the
// report bullet reads clean — never a sliced raw-JSON blob. Synthesis still selects
// which lines are evidence and writes the `why`.
function formatMesFields(o: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof o.step === "string") parts.push(`step=${o.step}`);
  if (typeof o.chamber_temp_c === "number") parts.push(`temp=${o.chamber_temp_c}°C`);
  if (typeof o.coolant_flow_lpm === "number") parts.push(`coolant=${o.coolant_flow_lpm} L/min`);
  if (typeof o.state === "string") parts.push(`state=${o.state}`);
  const ctx: string[] = [];
  if (typeof o.wafer_lot === "string") ctx.push(String(o.wafer_lot));
  if (typeof o.recipe === "string") ctx.push(String(o.recipe));
  const suffix = ctx.length > 0 ? ` (${ctx.join(", ")})` : "";
  return parts.length > 0 ? `${parts.join(" · ")}${suffix}` : "";
}

// Parse a Loki response body into compact MES lines, in the order returned.
function parseMesLines(lokiBody: string): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(lokiBody); } catch { return []; }
  const data = parsed && typeof parsed === "object" ? (parsed as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return [];
  const lines: string[] = [];
  for (const entry of data) {
    const raw = entry && typeof entry === "object" ? (entry as { line?: unknown }).line : undefined;
    if (typeof raw !== "string") continue;
    let fields: Record<string, unknown> | undefined;
    try { fields = JSON.parse(raw.trim()) as Record<string, unknown>; } catch { fields = undefined; }
    if (fields && typeof fields.log_kind === "string" && fields.log_kind !== "mes") continue;
    const line = fields ? formatMesFields(fields) : "";
    if (line) lines.push(line);
  }
  return lines;
}

// Safety net: if synthesis echoed a raw MES JSON line anyway, compact it here so the
// report bullet is never a sliced JSON blob. Non-MES lines pass through untouched
// (and are NOT length-truncated — the pre-parsed compact form is already short).
function cleanMesLine(line: string): string {
  const t = line.trim();
  if (t.startsWith("{") && t.includes("log_kind")) {
    try {
      const compact = formatMesFields(JSON.parse(t) as Record<string, unknown>);
      if (compact) return compact;
    } catch { /* not parseable (e.g. mid-JSON slice) — fall through to the raw line */ }
  }
  return line;
}

// Serialise gathered evidence into the deterministic_evidence_json the synthesis
// prompt reads. SCADA is handed over PRE-SUMMARISED (per-sensor previous/current/
// delta/trend/role) so the model grounds likely_cause on real numbers without any
// raw metric JSON; MES + annotation bodies are passed raw (clamped) for the model
// to pull representative lines / records from.
function buildEvidenceJson(args: {
  inc: MsWindow;
  base: MsWindow;
  metrics: TelemetryFinding[];
  mesLines?: string[];
  lokiBody?: string;
  cmmsBody?: string;
  incidentAnnBody?: string;
}): string {
  const archives: Array<Record<string, unknown>> = [];
  archives.push({
    ref: "@scada",
    tool: "run_panel_query",
    sensor: "all",
    window: "incident+baseline",
    query: `dashboard ${SCADA_DASHBOARD_UID} panels ${SCADA_PANEL_IDS.join(",")}`,
    body: JSON.stringify({
      note: "Host-built per-sensor SCADA summary (previous=baseline, current=incident, delta, trend, role). The host renders this table verbatim — do NOT rebuild metrics[]. Use it to reason about the ROOT sensor vs the alerting symptom.",
      sensors: args.metrics,
    }),
  });
  // MES: prefer the TS-parsed compact lines (clean, ready to quote); fall back to the
  // raw Loki body only if parsing found nothing (format drift / empty).
  const mesBody = args.mesLines && args.mesLines.length > 0
    ? JSON.stringify({ note: "Pre-parsed MES log lines — copy one verbatim into mes_samples.line; do NOT emit raw JSON.", mes_lines: args.mesLines })
    : (args.lokiBody ? clampArchiveBody(args.lokiBody) : undefined);
  if (mesBody) archives.push({ ref: "@mes", tool: "query_loki_logs", sensor: "n/a", window: "incident", query: "MES logs", body: mesBody });
  if (args.cmmsBody) archives.push({ ref: "@cmms", tool: "get_annotations", sensor: "n/a", window: "history", query: "kind=cmms", body: clampArchiveBody(args.cmmsBody) });
  if (args.incidentAnnBody) archives.push({ ref: "@ann", tool: "get_annotations", sensor: "n/a", window: "incident", query: "agentium-demo", body: clampArchiveBody(args.incidentAnnBody) });
  return JSON.stringify({
    incident_window: { startMs: args.inc.startMs, endMs: args.inc.endMs },
    baseline_window: { startMs: args.base.startMs, endMs: args.base.endMs },
    archives,
  });
}

function analyzeTelemetryEvidenceCompatInput(args: {
  incident_json: string;
  deterministic_evidence_json: string;
}): Promise<TelemetryInvestigatorReport> {
  return (AnalyzeTelemetryEvidence as unknown as (input: typeof args) => Promise<TelemetryInvestigatorReport>)(args);
}

// Guardrails over LLM synthesis: bound evidence line lengths, ground the machine id
// in the incident envelope, install the TS-owned SCADA table, and surface any gather
// shortfall as a leading caveat so a partial report is never mistaken for complete.
function normalizeReport(
  report: TelemetryInvestigatorReport,
  incident: Incident,
  deterministicMetrics: TelemetryFinding[],
  gatherNote?: string,
): TelemetryInvestigatorReport {
  const caveats = report.caveats ?? [];
  return {
    ...report,
    machine: report.machine && report.machine !== "n/a" ? report.machine : incidentMachine(incident),
    mes_samples: (report.mes_samples ?? []).map((sample) => ({
      ...sample,
      line: cleanMesLine(sample.line),
    })),
    maintenance_history: (report.maintenance_history ?? []).map((record) => ({
      ...record,
      note: truncateBeforeCitation(record.note),
    })),
    // SCADA table is TS-owned — derived from the run_panel_query samples so it can
    // never be dropped or given a wrong trend direction.
    metrics: deterministicMetrics,
    open_questions: report.open_questions ?? [],
    caveats: gatherNote ? [`Evidence may be incomplete: ${gatherNote}`, ...caveats] : caveats,
  };
}

__chat_register({
  run: async (ctx: RunContext): Promise<SessionResult> => {
    const req = parseRequest(ctx.text ?? "");
    const incident = req.incident ?? {};
    if (incidentStartsAtMs(incident) === null) {
      return { error: "invalid incident envelope: startsAt must be a non-zero RFC3339 timestamp" };
    }
    const brief = incidentBrief(incident);
    const machine = incidentMachine(incident);
    const incRfc = incidentWindow(incident);
    const baseRfc = baselineWindow(incident);
    const inc: MsWindow = { startMs: Date.parse(incRfc.startRfc3339), endMs: Date.parse(incRfc.endRfc3339) };
    const base: MsWindow = { startMs: Date.parse(baseRfc.startRfc3339), endMs: Date.parse(baseRfc.endRfc3339) };
    const ann = annotationWindows(incident);
    const mesLogql = `{service="${MES_SERVICE}", log_kind="mes"} | json`;

    const startedAtMs = Date.now();
    // Mirrors maintenance-coordinator A2A_DEADLINE_MS (600s). Gather is now a handful
    // of quick sequential Sends, so deadline pressure is unlikely — but keep the guard
    // to degrade gracefully rather than risk a mid-synthesis abort.
    const COORDINATOR_A2A_DEADLINE_MS = 600_000;
    const MIN_SYNTHESIS_MARGIN_MS = 120_000;
    const coordinatorRemainingMs = (): number => COORDINATOR_A2A_DEADLINE_MS - (Date.now() - startedAtMs);

    ctx.emit.message(`Investigating ${incident.alertName ?? "alert"} on ${machine}`);
    ctx.emit.message("Gathering evidence deterministically (TS-driven tool sessions; no LLM in the gather path)");

    const shortfalls: string[] = [];

    // 1) ONE run_panel_query across the full baseline→incident span; TS splits by window.
    const panelStart = new Date(Math.min(base.startMs, inc.startMs)).toISOString();
    const panelEnd = new Date(Math.max(base.endMs, inc.endMs)).toISOString();
    let panelSamples = new Map<string, Array<[number, number]>>();
    try {
      const out = await runSingleSend("mcp/grafana/run_panel_query", {
        dashboardUid: SCADA_DASHBOARD_UID,
        panelIds: SCADA_PANEL_IDS,
        queryIndex: 0,
        start: panelStart,
        end: panelEnd,
        datasourceUid: "prometheus",
        datasourceType: "prometheus",
        variables: {},
      });
      const err = mcpOutputError(out);
      if (err) throw new Error(err);
      const text = bodyText(out);
      if (!text) throw new Error("run_panel_query returned no content");
      panelSamples = parsePanelSamples(text, machine);
      const covered = SCADA_SENSORS.filter((s) => (panelSamples.get(s.name)?.length ?? 0) > 0).map((s) => s.name);
      ctx.emit.message(`run_panel_query ok: ${covered.length}/${SCADA_SENSORS.length} sensors (${covered.join(", ") || "none"})`);
      if (covered.length === 0) shortfalls.push("run_panel_query returned no SCADA samples");
    } catch (error) {
      const reason = truncateLine(error instanceof Error ? error.message : String(error));
      shortfalls.push(`run_panel_query failed: ${reason}`);
      ctx.emit.message(`run_panel_query failed: ${reason}`);
    }

    // 2) MES logs — one Send.
    let lokiBody: string | undefined;
    try {
      const out = await runSingleSend("mcp/grafana/query_loki_logs", {
        datasourceUid: "loki",
        logql: mesLogql,
        queryType: "range",
        startRfc3339: incRfc.startRfc3339,
        endRfc3339: incRfc.endRfc3339,
        limit: 10,
        direction: "backward",
      });
      const err = mcpOutputError(out);
      if (err) throw new Error(err);
      lokiBody = bodyText(out);
      ctx.emit.message(`query_loki_logs ok (${lokiBody ? lokiBody.length : 0} chars)`);
    } catch (error) {
      const reason = truncateLine(error instanceof Error ? error.message : String(error));
      shortfalls.push(`query_loki_logs failed: ${reason}`);
      ctx.emit.message(`query_loki_logs failed: ${reason}`);
    }
    // Parse MES logs into compact lines in TS so synthesis quotes a clean line, not raw JSON.
    const mesLines = lokiBody ? parseMesLines(lokiBody) : [];
    if (lokiBody) ctx.emit.message(`parsed ${mesLines.length} MES line(s)`);

    // 3) CMMS asset history + 4) incident-window annotations — one Send each.
    let cmmsBody: string | undefined;
    try {
      const out = await runSingleSend("mcp/grafana/get_annotations", {
        tags: ["kind=cmms", `machine=${machine}`],
        from: ann.cmmsFromMs,
        to: ann.cmmsToMs,
        limit: 20,
        matchAny: false,
      });
      const err = mcpOutputError(out);
      if (err) throw new Error(err);
      cmmsBody = bodyText(out);
      ctx.emit.message("get_annotations (cmms) ok");
    } catch (error) {
      const reason = truncateLine(error instanceof Error ? error.message : String(error));
      shortfalls.push(`get_annotations (cmms) failed: ${reason}`);
    }

    let incidentAnnBody: string | undefined;
    try {
      const out = await runSingleSend("mcp/grafana/get_annotations", {
        tags: ["agentium-demo", `machine=${machine}`],
        from: ann.incidentFromMs,
        to: ann.incidentToMs,
        limit: 20,
        matchAny: false,
      });
      const err = mcpOutputError(out);
      if (err) throw new Error(err);
      incidentAnnBody = bodyText(out);
      ctx.emit.message("get_annotations (incident) ok");
    } catch (error) {
      const reason = truncateLine(error instanceof Error ? error.message : String(error));
      shortfalls.push(`get_annotations (incident) failed: ${reason}`);
    }

    // Build the TS-owned SCADA table from the panel samples.
    const stats = computeSensorStats(panelSamples, inc, base);
    const metrics = buildMetricsTable(stats, incident);
    const gatherNote = shortfalls.length > 0 ? `shortfalls: ${shortfalls.join("; ")}` : "";

    // Synthesis fallback: return the TS metrics table (never empty when we have data)
    // even if the LLM call fails or the deadline is tight.
    const fallbackReport = (extraCaveat: string): TelemetryInvestigatorReport => ({
      machine,
      alert_name: incident.alertName ?? "GrafanaAlert",
      status: incident.status ?? "unknown",
      incident_id: incident.fingerprint ?? incident.contextId ?? "n/a",
      metrics,
      mes_samples: [],
      maintenance_history: [],
      likely_cause: "n/a",
      confidence: "low",
      predictive_signal: "n/a",
      open_questions: ["Review SCADA sensors and confirm the machine returned to baseline."],
      caveats: [extraCaveat, ...(gatherNote ? [gatherNote] : [])],
    });

    if (coordinatorRemainingMs() < MIN_SYNTHESIS_MARGIN_MS) {
      ctx.emit.message(`Deadline pressure; returning deterministic table without LLM synthesis (${coordinatorRemainingMs()}ms left)`);
      return { message: JSON.stringify(fallbackReport(`Skipped LLM synthesis with ${coordinatorRemainingMs()}ms coordinator budget remaining.`)) };
    }

    ctx.emit.message(`Synthesising over ${metrics.length} SCADA sensor row(s)${gatherNote ? ` (${gatherNote})` : ""}`);
    try {
      const report = normalizeReport(
        await analyzeTelemetryEvidenceCompatInput({
          incident_json: brief,
          deterministic_evidence_json: buildEvidenceJson({ inc, base, metrics, mesLines, lokiBody, cmmsBody, incidentAnnBody }),
        }),
        incident,
        metrics,
        gatherNote || undefined,
      );
      return { message: JSON.stringify(report) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.emit.message(`Synthesis failed; returning deterministic table: ${truncateLine(reason)}`);
      return { message: JSON.stringify(fallbackReport(`Synthesis failed: ${reason}`)) };
    }
  },
});

export {};
