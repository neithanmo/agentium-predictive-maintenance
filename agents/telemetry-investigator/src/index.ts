/// <reference path="./baml-runtime.d.ts" />
import type { TelemetryInvestigatorReport, RunContext, SessionResult } from "./baml-runtime";

// Telemetry (SCADA) investigator.
//
// TypeScript owns deterministic evidence coverage. Strict-schema host tools such
// as Grafana `run_panel_query` are invoked imperatively with `openToolSession` so
// brittle OpaqueJson payloads are never serialized by the LLM. Less brittle MES
// and annotation gathers still use the generated step-executor so their `@N`
// archives are materialised into the transcript for citation.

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

// PageRead limits per tool. Dashboard panel batches return all SCADA sensors for
// one window in a single archive; Loki/annotations need enough depth to surface
// relevant lines. This is the single source of truth — the BAML prompt defers to
// the limit stated in each delegated goal.
const PANEL_PAGE_READ_LIMIT = 120;
const LOG_PAGE_READ_LIMIT = 120;

function incidentMachine(incident: Incident): string {
  const labels = incident.labels ?? {};
  return stringField(labels.machine) ?? DEFAULT_MACHINE;
}

// Build the delegated investigation goal: a precise, deterministic checklist the
// planner (`DecideInvestigationAction`) must satisfy. TypeScript computes the exact
// sensor selectors and time windows here (removing window-math ambiguity from the
// LLM); the planner decides the tool ops and — crucially — must PageRead each Send
// so the archives materialise for synthesis to read and cite.
type GatherWorkItem = {
  id: string;
  toolName: "mcp/grafana/run_panel_query" | "mcp/grafana/query_prometheus" | "mcp/grafana/query_loki_logs" | "mcp/grafana/get_annotations";
  signature: string;
  pageReadLimit: number;
  goal: string;
};

type PanelSensorSummary = {
  sensor: string;
  panelId: number;
  panelTitle: string;
  query: string;
  unit: string;
  n: number;
  min: number;
  max: number;
  first: number;
  last: number;
  avg: number;
  startTs: number;
  endTs: number;
};

type PanelWindowSummary = {
  dashboardUid: string;
  timeRange?: unknown;
  sensors: Record<string, PanelSensorSummary>;
  missingSensors: string[];
};

type DeterministicEvidenceRecord = {
  id: string;
  toolName: string;
  ok: boolean;
  input: Record<string, unknown>;
  summary?: PanelWindowSummary;
  error?: string;
};

function buildGatherWorkItems(incident: Incident, coordinatorGoal?: string): GatherWorkItem[] {
  const machine = incidentMachine(incident);
  const inc = incidentWindow(incident);
  const base = baselineWindow(incident);
  const machineTag = `machine=${machine}`;
  const ann = annotationWindows(incident);
  const mesLogql = `{service="${MES_SERVICE}", log_kind="mes"} | json`;
  const common = [
    `Incident: ${incident.alertName ?? "GrafanaAlert"} on ${machine}.`,
    `INCIDENT window: ${inc.startRfc3339} … ${inc.endRfc3339}`,
    `BASELINE window: ${base.startRfc3339} … ${base.endRfc3339}`,
    coordinatorGoal && coordinatorGoal.trim().length > 0 ? `Coordinator context: ${coordinatorGoal.trim()}` : undefined,
  ].filter((line): line is string => typeof line === "string");

  const panelGoal = (id: string, startTime: string, endTime: string, windowName: string): GatherWorkItem => {
    const opaquePayload = {
      dashboardUid: "agentium-demo-scada",
      panelIds: [1, 2, 3, 4],
      datasourceUid: "prometheus",
      datasourceType: "prometheus",
      start: startTime,
      end: endTime,
    };
    return {
      id,
      toolName: "mcp/grafana/run_panel_query",
      signature: `run_panel_query|agentium-demo-scada|1,2,3,4|${startTime}|${endTime}`,
      pageReadLimit: PANEL_PAGE_READ_LIMIT,
      goal: [
        ...common,
        "SINGLE WORK ITEM MODE: execute EXACTLY ONE tool session for this one item, then Finish. Do not choose Prometheus directly. Do not choose Loki or annotations.",
        `Open mcp/grafana/run_panel_query, Send this exact OpaqueJson input, PageRead last_archive_ref with offset=0 limit=${PANEL_PAGE_READ_LIMIT}, then Finish:`,
        `- opaque_json: ${JSON.stringify(opaquePayload)}`,
        "This single dashboard-panel query covers all four SCADA sensor panels:",
        "- panel 1: chamber temperature",
        "- panel 2: coolant flow",
        "- panel 3: vibration",
        "- panel 4: chamber pressure",
        `Purpose: ${windowName} SCADA panel evidence for ${id}.`,
      ].join("\n"),
    };
  };

  const items: GatherWorkItem[] = [];
  items.push(panelGoal("scada:panel:incident", inc.startRfc3339, inc.endRfc3339, "incident-window"));
  items.push(panelGoal("scada:panel:baseline", base.startRfc3339, base.endRfc3339, "baseline-window"));

  items.push({
    id: "mes:loki:incident",
    toolName: "mcp/grafana/query_loki_logs",
    signature: `loki|${mesLogql}|${inc.startRfc3339}|${inc.endRfc3339}|10|backward`,
    pageReadLimit: LOG_PAGE_READ_LIMIT,
    goal: [
      ...common,
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE tool session for this one item, then Finish. Do not choose Prometheus. Do not choose annotations.",
      `Open mcp/grafana/query_loki_logs, Send this exact input, PageRead last_archive_ref with offset=0 limit=${LOG_PAGE_READ_LIMIT}, then Finish:`,
      `- datasourceUid: loki`,
      `- logql: ${mesLogql}`,
      `- queryType: range`,
      `- startRfc3339: ${inc.startRfc3339}`,
      `- endRfc3339: ${inc.endRfc3339}`,
      `- limit: 10`,
      `- direction: backward`,
      "Purpose: incident-window MES log evidence.",
    ].join("\n"),
  });

  items.push({
    id: "annotations:cmms",
    toolName: "mcp/grafana/get_annotations",
    signature: `annotations|kind=cmms,${machineTag}|${ann.cmmsFromMs}|${ann.cmmsToMs}|20`,
    pageReadLimit: LOG_PAGE_READ_LIMIT,
    goal: [
      ...common,
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE tool session for this one item, then Finish. Do not choose Prometheus. Do not choose Loki.",
      `Open mcp/grafana/get_annotations, Send this exact input, PageRead last_archive_ref with offset=0 limit=${LOG_PAGE_READ_LIMIT}, then Finish:`,
      `- tags: kind=cmms, ${machineTag}`,
      `- from: ${ann.cmmsFromMs}`,
      `- to: ${ann.cmmsToMs}`,
      `- limit: 20`,
      `- matchAny: false`,
      "Purpose: maintenance/CMMS asset history.",
    ].join("\n"),
  });

  items.push({
    id: "annotations:incident-window",
    toolName: "mcp/grafana/get_annotations",
    signature: `annotations|agentium-demo,${machineTag}|${ann.incidentFromMs}|${ann.incidentToMs}|20`,
    pageReadLimit: LOG_PAGE_READ_LIMIT,
    goal: [
      ...common,
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE tool session for this one item, then Finish. Do not choose Prometheus. Do not choose Loki.",
      `Open mcp/grafana/get_annotations, Send this exact input, PageRead last_archive_ref with offset=0 limit=${LOG_PAGE_READ_LIMIT}, then Finish:`,
      `- tags: agentium-demo, ${machineTag}`,
      `- from: ${ann.incidentFromMs}`,
      `- to: ${ann.incidentToMs}`,
      `- limit: 20`,
      `- matchAny: false`,
      "Purpose: incident/window annotation evidence, including incident=<id> tag if present.",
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

const TOOL_DEADLINE_MS = 90_000;
const SESSION_STALL_MS = 30_000;

async function runSingleSendSession(
  toolName: string,
  openInput: Record<string, unknown>,
  sendInput: Record<string, unknown>,
): Promise<unknown> {
  let session = await openToolSession(toolName, openInput);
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
        session = null as unknown as typeof session;
        return "output" in obj ? obj.output : next;
      }
      await session.finish();
      session = null as unknown as typeof session;
      return next;
    }
  } catch (error) {
    if (session) {
      try { await session.abort(error instanceof Error ? error.message : String(error)); } catch {}
    }
    throw error;
  }
}

function panelPayloadForItem(item: GatherWorkItem): Record<string, unknown> | undefined {
  if (item.toolName !== "mcp/grafana/run_panel_query") return undefined;
  const [, dashboardUid, panelIdsCsv, start, end] = item.signature.split("|");
  if (!dashboardUid || !panelIdsCsv || !start || !end) return undefined;
  return {
    dashboardUid,
    panelIds: panelIdsCsv.split(",").map((id) => Number(id)).filter((id) => Number.isFinite(id)),
    queryIndex: 0,
    start,
    end,
    datasourceUid: "prometheus",
    datasourceType: "prometheus",
    variables: {},
  };
}

function mcpTextOutput(output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  const content = (output as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
    .find((value): value is string => typeof value === "string" && value.length > 0);
}

function mcpOutputError(output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  const obj = output as { is_error?: unknown };
  if (obj.is_error !== true) return undefined;
  return mcpTextOutput(output) ?? "tool returned is_error=true";
}

const PANEL_SENSOR_INFO: Record<string, { sensor: string; unit: string }> = {
  "1": { sensor: "temperature_celsius", unit: "°C" },
  "2": { sensor: "coolant_flow_lpm", unit: "L/min" },
  "3": { sensor: "vibration_mm_s", unit: "mm/s" },
  "4": { sensor: "pressure_kpa", unit: "kPa" },
};

function roundMetric(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function summarizePanelOutput(output: unknown): PanelWindowSummary {
  const text = mcpTextOutput(output);
  if (!text) throw new Error("run_panel_query returned no text content");
  const parsed = JSON.parse(text) as { dashboardUid?: unknown; results?: unknown; timeRange?: unknown };
  const panels = parsed.results && typeof parsed.results === "object" ? parsed.results as Record<string, unknown> : {};
  const sensors: Record<string, PanelSensorSummary> = {};
  const missingSensors: string[] = [];

  for (const [panelKey, info] of Object.entries(PANEL_SENSOR_INFO)) {
    const panel = panels[panelKey] && typeof panels[panelKey] === "object" ? panels[panelKey] as Record<string, unknown> : undefined;
    const series = Array.isArray(panel?.results) ? panel.results : [];
    const values = series.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [] as Array<[number, number]>;
      const rawValues = (entry as { values?: unknown }).values;
      if (!Array.isArray(rawValues)) return [] as Array<[number, number]>;
      return rawValues.flatMap((raw) => {
        if (!Array.isArray(raw) || raw.length < 2) return [] as Array<[number, number]>;
        const ts = Number(raw[0]);
        const value = Number(raw[1]);
        return Number.isFinite(ts) && Number.isFinite(value) ? [[ts, value] as [number, number]] : [];
      });
    });

    if (values.length === 0) {
      missingSensors.push(info.sensor);
      continue;
    }

    const nums = values.map(([, value]) => value);
    const timestamps = values.map(([ts]) => ts);
    const avg = nums.reduce((sum, value) => sum + value, 0) / nums.length;
    sensors[info.sensor] = {
      sensor: info.sensor,
      panelId: Number(panelKey),
      panelTitle: typeof panel?.panelTitle === "string" ? panel.panelTitle : info.sensor,
      query: typeof panel?.query === "string" ? panel.query : "n/a",
      unit: info.unit,
      n: nums.length,
      min: roundMetric(Math.min(...nums)),
      max: roundMetric(Math.max(...nums)),
      first: roundMetric(nums[0]),
      last: roundMetric(nums[nums.length - 1]),
      avg: roundMetric(avg),
      startTs: Math.min(...timestamps),
      endTs: Math.max(...timestamps),
    };
  }

  return {
    dashboardUid: typeof parsed.dashboardUid === "string" ? parsed.dashboardUid : "n/a",
    timeRange: parsed.timeRange,
    sensors,
    missingSensors,
  };
}

async function gatherPanelQueryDeterministically(item: GatherWorkItem): Promise<DeterministicEvidenceRecord> {
  const payload = panelPayloadForItem(item);
  if (!payload) throw new Error(`${item.id}: invalid panel work item signature`);
  // Direct host-tool sessions send raw MCP params. The generated BAML OpaqueJson
  // wrapper is only for LLM step-executor transport; passing {opaque_json: ...}
  // here makes Grafana MCP see no top-level panelIds.
  const output = await runSingleSendSession(item.toolName, {}, payload);
  const error = mcpOutputError(output);
  if (error) throw new Error(error);
  const summary = summarizePanelOutput(output);
  if (summary.missingSensors.length > 0) throw new Error(`run_panel_query missing sensor values: ${summary.missingSensors.join(", ")}`);
  return { id: item.id, toolName: item.toolName, ok: true, input: payload, summary };
}

function deterministicEvidenceJson(records: DeterministicEvidenceRecord[]): string {
  return JSON.stringify({
    scada_panel_evidence: records.map((record) => ({
      id: record.id,
      ok: record.ok,
      citation: `deterministic:${record.id}`,
      input: record.input,
      summary: record.summary,
      error: record.error,
    })),
  });
}

function analyzeTelemetryEvidenceWithDeterministicInput(args: {
  incident_json: string;
  deterministic_evidence_json: string;
}): Promise<TelemetryInvestigatorReport> {
  return (AnalyzeTelemetryEvidence as unknown as (input: typeof args) => Promise<TelemetryInvestigatorReport>)(args);
}

// Deterministic guardrails over the LLM synthesis: bound evidence line lengths,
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

function envelopeToolName(steps: unknown[]): string | undefined {
  return steps.map(sendToolName).find((tool): tool is string => typeof tool === "string");
}

function resultText(step: unknown): string | undefined {
  const content = (asHop(step)?.result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
    .find((text): text is string => typeof text === "string" && text.length > 0);
}

function firstSendHeader(steps: unknown[]): string | undefined {
  return steps.map(outputHeader).find((header): header is string => typeof header === "string" && header.includes(":Send("));
}

function headerArg(header: string | undefined, key: string): string | undefined {
  if (!header) return undefined;
  const match = header.match(new RegExp(`${key}=\\"([^\\"]+)\\"`));
  return match?.[1];
}

function expectedPrometheusSignals(item: GatherWorkItem): { metric: string; machine: string; endTime: string } | undefined {
  if (item.toolName !== "mcp/grafana/query_prometheus") return undefined;
  const [, expr, , endTime] = item.signature.split("|");
  const metric = expr?.match(/^([^{}]+)/)?.[1];
  const machine = expr?.match(/machine="([^"]+)"/)?.[1];
  return metric && machine && endTime ? { metric, machine, endTime } : undefined;
}

function prometheusSoftCheck(steps: unknown[], item: GatherWorkItem): boolean | undefined {
  const expected = expectedPrometheusSignals(item);
  if (!expected) return undefined;
  const header = firstSendHeader(steps);
  const body = steps.map(resultText).find((text): text is string => typeof text === "string");
  if (!header || !body) return undefined;
  return headerArg(header, "endTime") === expected.endTime
    && body.includes(`"__name__":"${expected.metric}"`)
    && body.includes(`"machine":"${expected.machine}"`);
}

function normalizedSendHeader(steps: unknown[]): string | undefined {
  const header = firstSendHeader(steps);
  return header?.replace(/^@\d+\s*·\s*/, "");
}

// Best-effort identity only. Runtime headers truncate query args and omit some
// inputs, so never use this for strict coverage matching.
function reconstructSignature(steps: unknown[]): string | undefined {
  return normalizedSendHeader(steps);
}

function envelopeStepSummary(steps: unknown[]): string {
  const ops = steps.map(stepOp).filter((op): op is string => typeof op === "string");
  return ops.length > 0 ? ops.join("→") : "n/a";
}

function envelopeArchiveRef(envelope: { steps?: unknown[] }): string | undefined {
  const steps = Array.isArray(envelope.steps) ? envelope.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const ref = archiveRefFromStep(steps[i]);
    if (ref) return ref;
  }
  return undefined;
}

function envelopeHasPageRead(steps: unknown[], archiveRef?: string): boolean {
  return steps.some((step) => {
    const output = outputString(step);
    if (!output) return false;
    return archiveRef ? output.includes(`cat -n ${archiveRef}`) || output.includes("cat -n @") : output.includes("cat -n @");
  });
}

function envelopeLooksLikeExpectedWork(steps: unknown[], item: GatherWorkItem): boolean {
  const openedTool = envelopeToolName(steps);
  const archiveRef = envelopeArchiveRef({ steps });
  const hasRead = envelopeHasPageRead(steps, archiveRef);
  if (openedTool !== item.toolName) return false;
  if (!archiveRef || !hasRead) return false;

  const softPromCheck = prometheusSoftCheck(steps, item);
  if (softPromCheck === false) console.warn(`gather ${item.id}: Prometheus soft-check mismatch header=${firstSendHeader(steps) ?? "n/a"}`);
  return true;
}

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
    const workItems = buildGatherWorkItems(incident, req.goal);
    const startedAtMs = Date.now();
    const SAFE_GATHER_BUDGET_MS = 460_000;
    const MIN_SYNTHESIS_MARGIN_MS = 120_000;
    // Mirrors maintenance-coordinator A2A_DEADLINE_MS (600s); startedAtMs is slightly later than coordinator session open, so keep a wide synthesis margin.
    const COORDINATOR_A2A_DEADLINE_MS = 600_000;
    const budgetRemainingMs = (): number => SAFE_GATHER_BUDGET_MS - (Date.now() - startedAtMs);
    const coordinatorRemainingMs = (): number => COORDINATOR_A2A_DEADLINE_MS - (Date.now() - startedAtMs);

    ctx.emit.message(`Investigating ${incident.alertName ?? "alert"} on ${incidentMachine(incident)}`);
    ctx.emit.message(`Driving deterministic evidence worklist: ${workItems.length} single-session tool call(s)`);

    // Drive the generated step-executor once per deterministic work item. The LLM
    // no longer chooses "what next"; TypeScript owns coverage and asks the
    // executor to materialise exactly one archive (Open -> Send -> PageRead ->
    // Finish). This keeps @N transcript archives while preventing the planner
    // from re-querying the same evidence until the coordinator times out.
    const PER_ITEM_MAX_STEPS = 8;
    // No blanket retry: runtime envelope parsing is now aligned with real hop
    // results, so false coverage misses must not double gather runtime into the
    // coordinator's 600s A2A deadline.
    const MAX_ATTEMPTS_PER_ITEM = 1;
    const completed = new Map<string, string>();
    const seenSignatures = new Set<string>();
    // Archive refs are unique materializations. Header-based dedup is unsafe for
    // opaque dashboard-panel payloads because the compact header may truncate the
    // start/end window before it differs.
    const materializedArchives = new Set<string>();
    const deterministicEvidence: DeterministicEvidenceRecord[] = [];
    const shortfalls: string[] = [];
    let stopGather = false;

    for (const item of workItems) {
      if (budgetRemainingMs() <= 0) {
        shortfalls.push(`${item.id}: stopped before executor call; gather budget exhausted after ${Date.now() - startedAtMs}ms`);
        stopGather = true;
        break;
      }
      if (seenSignatures.has(item.signature)) {
        shortfalls.push(`${item.id}: duplicate planned signature ${item.signature}`);
        continue;
      }
      seenSignatures.add(item.signature);

      if (item.toolName === "mcp/grafana/run_panel_query") {
        try {
          const record = await gatherPanelQueryDeterministically(item);
          deterministicEvidence.push(record);
          const ref = `deterministic:${item.id}`;
          completed.set(item.id, ref);
          ctx.emit.message(`gather ${item.id}: deterministic ${item.toolName} ok ref=${ref} coverage=${completed.size}/${workItems.length}`);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          deterministicEvidence.push({
            id: item.id,
            toolName: item.toolName,
            ok: false,
            input: panelPayloadForItem(item) ?? {},
            error: reason,
          });
          shortfalls.push(`${item.id}: deterministic ${item.toolName} failed: ${truncateLine(reason)}`);
          ctx.emit.message(`gather ${item.id}: deterministic ${item.toolName} failed: ${truncateLine(reason)}`);
        }
        continue;
      }

      let succeeded = false;
      let fatal = false;
      let lastShortfall: string | undefined;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_ITEM && !succeeded; attempt += 1) {
        if (budgetRemainingMs() <= 0) {
          lastShortfall = `${item.id}: stopped before executor call; gather budget exhausted after ${Date.now() - startedAtMs}ms`;
          stopGather = true;
          break;
        }
        const goal = item.goal;

        let envelope;
        try {
          envelope = await runGeneratedStepExecutor(
            "DecideInvestigationAction",
            { incident_brief: brief, investigation_goal: goal },
            { max_steps: PER_ITEM_MAX_STEPS },
          );
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          lastShortfall = `${item.id}: executor stopped: ${reason}`;
          if (reason.includes("No invocation context") || reason.includes("no active session for routing")) {
            stopGather = true;
          }
          fatal = true;
          break;
        }

        if (envelope.outcome === "fatal") {
          lastShortfall = `${item.id}: fatal: ${envelope.message}`;
          fatal = true;
          break;
        }
        if (envelope.outcome === "agent_correctable") {
          lastShortfall = `${item.id}: correctable: ${truncateLine(envelope.recovery.mistake)}`;
          ctx.emit.message(`gather ${item.id} attempt=${attempt}/${MAX_ATTEMPTS_PER_ITEM}: outcome=agent_correctable coverage=${completed.size}/${workItems.length}`);
          continue;
        }

        const steps = envelope.steps as unknown[];
        const archiveRef = envelopeArchiveRef(envelope);
        const stepSummary = envelopeStepSummary(steps);
        const actualTool = envelopeToolName(steps) ?? "n/a";
        const hasRead = envelopeHasPageRead(steps, archiveRef);
        const expected = envelopeLooksLikeExpectedWork(steps, item);
        const actualSig = reconstructSignature(steps) ?? "n/a";
        const duplicate = archiveRef !== undefined && materializedArchives.has(archiveRef);
        const headers = steps.map(outputHeader).filter((header): header is string => typeof header === "string");
        console.log(`gather ${item.id} audit headers=${JSON.stringify(headers)} expected_sig=${item.signature} actual_sig=${actualSig}`);
        ctx.emit.message(
          `gather ${item.id} attempt=${attempt}/${MAX_ATTEMPTS_PER_ITEM}: tool=${actualTool} steps=${steps.length} ops=${stepSummary} archive=${archiveRef ?? "n/a"} read=${hasRead ? "y" : "n"} expected=${expected ? "y" : "n"} dup=${duplicate ? "y" : "n"} coverage=${completed.size}/${workItems.length}`,
        );

        if (!archiveRef) {
          lastShortfall = `${item.id}: no archive ref materialised`;
          continue;
        }
        if (!hasRead) {
          lastShortfall = `${item.id}: archive ${archiveRef} was not PageRead/SearchRead`;
          continue;
        }
        if (!expected) {
          lastShortfall = `${item.id}: executor ran unexpected tool/input; archive=${archiveRef}; tool=${actualTool}; ops=${stepSummary}`;
          continue;
        }
        if (duplicate) {
          lastShortfall = `${item.id}: duplicate materialised signature ${actualSig}`;
          continue;
        }

        completed.set(item.id, archiveRef);
        materializedArchives.add(archiveRef);
        succeeded = true;
      }

      if (!succeeded && lastShortfall) {
        shortfalls.push(lastShortfall);
      }
      if (fatal || stopGather) {
        break;
      }
    }

    const missing = workItems.filter((item) => !completed.has(item.id)).map((item) => item.id);
    const gatherNote = [
      missing.length > 0 ? `missing: ${missing.join(", ")}` : undefined,
      shortfalls.length > 0 ? `shortfalls: ${shortfalls.join("; ")}` : undefined,
    ].filter((line): line is string => typeof line === "string").join(" | ");

    if (coordinatorRemainingMs() < MIN_SYNTHESIS_MARGIN_MS) {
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
        open_questions: ["Synthesis skipped to return before coordinator deadline."],
        caveats: [`Gathered ${completed.size}/${workItems.length} archives but skipped synthesis with ${coordinatorRemainingMs()}ms coordinator budget remaining.`],
      };
      return { message: JSON.stringify(deadlineReport) };
    }

    ctx.emit.message(`Gathered ${completed.size} evidence item(s): ${Array.from(completed.entries()).map(([id, ref]) => `${id}=${ref}`).join(", ")}`);
    if (gatherNote) ctx.emit.message(`Evidence coverage incomplete; synthesising partial report: ${gatherNote}`);
    ctx.emit.message("Synthesising evidence from deterministic SCADA evidence plus materialised tool archives");
    let report: TelemetryInvestigatorReport;
    try {
      report = normalizeReport(await analyzeTelemetryEvidenceWithDeterministicInput({ incident_json: brief, deterministic_evidence_json: deterministicEvidenceJson(deterministicEvidence) }), incident, gatherNote || undefined);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `synthesis failed: ${reason}` };
    }
    return { message: JSON.stringify(report) };
  },
});

export {};
