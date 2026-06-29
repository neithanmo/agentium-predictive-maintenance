/// <reference path="./baml-runtime.d.ts" />
import type { TelemetryInvestigatorReport, RunContext, SessionResult } from "./baml-runtime";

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
  goal: string;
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

  const prometheusGoal = (id: string, expr: string, startTime: string, endTime: string, windowName: string): GatherWorkItem => ({
    id,
    toolName: "mcp/grafana/query_prometheus",
    signature: `prometheus|${expr}|${startTime}|${endTime}|15`,
    pageReadLimit: METRIC_PAGE_READ_LIMIT,
    goal: [
      ...common,
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE Prometheus Send for this item, then stop. The result is auto-captured as an @N archive that synthesis will read — do NOT read it back and do NOT re-issue the query. Do not choose Loki or annotations.",
      `Send mcp/grafana/query_prometheus with this exact input (one Send only, no re-issue):`,
      `- datasourceUid: prometheus`,
      `- expr: ${expr}`,
      `- queryType: range`,
      `- startTime: ${startTime}`,
      `- endTime: ${endTime}`,
      `- stepSeconds: 15`,
      `Purpose: ${windowName} Prometheus evidence for ${id}.`,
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
    goal: [
      ...common,
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE Loki Send for this item, then stop. The result is auto-captured as an @N archive that synthesis will read — do NOT read it back and do NOT re-issue the query. Do not choose Prometheus or annotations.",
      `Send mcp/grafana/query_loki_logs with this exact input (one Send only, no re-issue):`,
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
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE annotations Send for this item, then stop. The result is auto-captured as an @N archive that synthesis will read — do NOT read it back and do NOT re-issue the query. Do not choose Prometheus or Loki.",
      `Send mcp/grafana/get_annotations with this exact input (one Send only, no re-issue):`,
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
      "SINGLE WORK ITEM MODE: execute EXACTLY ONE annotations Send for this item, then stop. The result is auto-captured as an @N archive that synthesis will read — do NOT read it back and do NOT re-issue the query. Do not choose Prometheus or Loki.",
      `Send mcp/grafana/get_annotations with this exact input (one Send only, no re-issue):`,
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

function envelopeToolName(steps: unknown[]): string | undefined {
  const explicit = steps.map(sendToolName).find((tool): tool is string => typeof tool === "string");
  if (explicit) return explicit;
  const header = firstSendHeader(steps);
  return header?.match(/(?:^@\d+\s*·\s*)?([^:]+):Send\(/)?.[1];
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
  if (openedTool !== item.toolName) return false;
  // Credit on a materialised archive from the expected tool; a PageRead is not
  // required (the Send result is captured inline and synthesis reads @N archives).
  if (!archiveRef) return false;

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
    ctx.emit.message(`Driving evidence worklist: ${workItems.length} tool call(s)`);

    // Drive generated step-executor once per work item. TypeScript owns coverage;
    // LLM owns tool Send/read choice so every archive remains visible for citations.
    // Cap at 2 hops/item (one Send + at most one read). A Send auto-materialises its
    // result inline as an @N archive that synthesis can read, so extra hops only let
    // the model re-issue the same query (observed 7+ redundant Sends/item — e.g. the
    // temperature query 36x), which blew the coordinator deadline. Until the runtime
    // surfaces the full archive ledger and dedups identical Sends, we bound it here.
    const PER_ITEM_MAX_STEPS = 2;
    // No blanket retry: runtime envelope parsing is now aligned with real hop
    // results, so false coverage misses must not double gather runtime into the
    // coordinator's 600s A2A deadline.
    const MAX_ATTEMPTS_PER_ITEM = 1;
    const completed = new Map<string, string>();
    const seenSignatures = new Set<string>();
    // Archive refs are unique materializations. Header-based dedup is best-effort only.
    const materializedArchives = new Set<string>();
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
        // No PageRead requirement to credit coverage: the Send already captured the
        // result inline in @${archiveRef}, and AnalyzeTelemetryEvidence reads @N
        // archives straight from the transcript. Requiring an explicit read here was
        // busywork the model often skipped (burning hops re-Sending instead). hasRead
        // is kept above only for the audit emit.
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
      // Under deadline pressure, do NOT discard already-materialised archives.
      // AnalyzeTelemetryEvidence reads @N archives from the transcript, so synthesise
      // over whatever we gathered (one bounded LLM call that fits the remaining margin)
      // and flag the shortfall. Only fall back to an empty report if synthesis fails.
      const deadlineNote = [
        gatherNote || undefined,
        `Synthesised under deadline pressure: ${completed.size}/${workItems.length} archives gathered with ${coordinatorRemainingMs()}ms coordinator budget remaining.`,
      ].filter((line): line is string => typeof line === "string" && line.length > 0).join(" | ");
      ctx.emit.message(`Deadline pressure; synthesising from ${completed.size}/${workItems.length} gathered archive(s)`);
      try {
        const partial = normalizeReport(
          await analyzeTelemetryEvidenceCompatInput({ incident_json: brief, deterministic_evidence_json: "{}" }),
          incident,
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
          caveats: [`Gathered ${completed.size}/${workItems.length} archives but synthesis failed with ${coordinatorRemainingMs()}ms budget remaining: ${reason}`],
        };
        return { message: JSON.stringify(deadlineReport) };
      }
    }

    ctx.emit.message(`Gathered ${completed.size} evidence item(s): ${Array.from(completed.entries()).map(([id, ref]) => `${id}=${ref}`).join(", ")}`);
    if (gatherNote) ctx.emit.message(`Evidence coverage incomplete; synthesising partial report: ${gatherNote}`);
    ctx.emit.message("Synthesising evidence from materialised tool archives");
    let report: TelemetryInvestigatorReport;
    try {
      report = normalizeReport(await analyzeTelemetryEvidenceCompatInput({ incident_json: brief, deterministic_evidence_json: "{}" }), incident, gatherNote || undefined);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `synthesis failed: ${reason}` };
    }
    return { message: JSON.stringify(report) };
  },
});

export {};
