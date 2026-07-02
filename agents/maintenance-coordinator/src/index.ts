/// <reference path="./baml-runtime.d.ts" />
//
// Multi-alert handling — Phase B (current): a CVD chamber exposes several
// alerting sensors (temperature, vibration, pressure). One physical fault can
// trip more than one rule, so Grafana may deliver multiple alerts in a single
// webhook ({ alerts: [...] }), and the support/grafana-alerts producer emits
// one alert per dispatch (messages[0] is the alert object).
//
// We GROUP the extracted alerts by `machine` (+ overlapping window) into one
// incident carrying a `fired_alerts` list, then run the pipeline ONCE per
// incident: one telemetry-investigator A2A call → one report → one Slack post.
// This is the "operator gets one report, not N" story from the plan (§4.2):
// the investigator pulls the full correlation panel for the machine regardless
// of which symptoms paged, so a single grouped report covers all fired alerts.
//
import type {
    DispatchRunContext,
    HostDispatchAck,
    HostDispatchRequest,
    JsonObject,
    MaintenanceRecord,
    MaintenanceReport,
    MesLogSample,
    PredictiveAssessment,
    SessionResult,
    TelemetryFinding,
} from "./baml-runtime";

const INVESTIGATOR = { agent_package: "telemetry-investigator", agent_instance_id: "default" };
const SLACK = { agent_package: "slack-notify", agent_instance_id: "default" };
// MES logs and SCADA series live on the stepper-sim machine; used as fallback
// when an alert omits an explicit service label.
const MES_SERVICE = "stepper-sim";
const DEFAULT_MACHINE = "cvd-chamber-01";
// Agentium dashboard/provenance/transcript endpoints live on the runner's
// HTTP API. The runner is ClusterIP-only in the demo, so the URL is not
// stable for Slack readers; operators reach it via `kubectl port-forward

// Wall-clock bounds per tool-call session inside runSingleSendSession.
// Two-tier deadline: A2A children (system/internal_a2a) wrap a full sub-agent
// run (outer ReAct loop + nested LLM/MCP calls + synthesis), so they need a
// much larger window than a single in-process MCP/host tool round-trip.
// Stall timer is unified — if no chunk arrives for SESSION_STALL_MS, the
// callee is treated as wedged regardless of remaining deadline.
const A2A_DEADLINE_MS = 10 * 60 * 1000;          // system/internal_a2a child agent
const TOOL_DEADLINE_MS = 2 * 60 * 1000;          // single MCP / host tool call
const SESSION_STALL_MS = 90 * 1000;              // no progress for this long → abort

// De-duplicate repeated Grafana webhook dispatches for the SAME incident. Grafana
// re-notifies while firing (repeat_interval) AND re-fires when a noisy metric flaps
// across the threshold (verified in logs: same `fingerprint` a062…, differing
// `startsAt` 14:29:20 vs 14:31:30, all status=firing). Each hit is a fresh dispatch
// with a new context_id, so without this every repeat/flap/resolve spawns another
// investigation + Slack post for one physical incident. The alert `fingerprint` is
// stable across all of them, so we claim it on first handling and skip further
// dispatches within the window. `startsAt` is NOT usable (it changes per flap).
//
// Claimed at CLAIM time (before the long investigation) so a repeat arriving mid-
// investigation is dropped, not serialized behind it.
//
// SLIDING window, measured from the LAST dispatch for the fingerprint (not the first):
// every repeat/flap refreshes it, so it stays closed for the whole incident yet frees
// ~WINDOW after the incident actually ENDS (dispatches stop when it resolves). That is
// far friendlier for rapid re-testing than a fixed-from-first-fire window — you wait
// ~WINDOW after recovery, not WINDOW from the initial page. WINDOW just needs to exceed
// the largest gap between same-incident dispatches (observed: 1m repeats, 2m flap gap).
//
// Module-level state persists because the agent module is loaded once (__chat_register)
// and handles many dispatches. If the host ever recycles it, we degrade gracefully to
// today's behaviour (a duplicate slips through) — never worse.
const INCIDENT_DEDUP_WINDOW_MS = 5 * 60 * 1000;
const recentIncidents = new Map<string, number>();

function dedupKey(incident: Incident): string {
    return incident.fingerprint && incident.fingerprint.length > 0
        ? incident.fingerprint
        : `${incident.machine}:${incident.alertName}`;
}

// True if this fingerprint was seen within the sliding window (→ skip). Always records
// `now` (sliding refresh) and prunes stale entries, so the window trails the last
// dispatch and reopens once the incident stops re-firing.
function claimIncidentOrSkip(incident: Incident, now: number): boolean {
    const key = dedupKey(incident);
    const last = recentIncidents.get(key);
    const isDuplicate = last !== undefined && now - last < INCIDENT_DEDUP_WINDOW_MS;
    recentIncidents.set(key, now);
    for (const [k, ts] of recentIncidents) {
        if (k !== key && now - ts >= INCIDENT_DEDUP_WINDOW_MS) recentIncidents.delete(k);
    }
    return isDuplicate;
}

type GrafanaAlert = {
    status: string;
    labels?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
    startsAt?: string;
    endsAt?: string;
    fingerprint?: string;
    dashboardURL?: string;
    panelURL?: string;
    generatorURL?: string;
    valueString?: string;
};

// A single alert within a grouped incident. The investigator keys off the
// primary alert's `metric`/`alertname`, but the report lists every symptom that
// paged so the operator sees the full picture from one notification.
type FiredAlert = {
    alertName: string;
    metric: string;
    status: string;
    severity: string;
    summary: string;
    valueString: string;
    fingerprint: string;
};

type Incident = {
    contextId: string;
    messageId: string;
    machine: string;
    status: string;
    alertName: string;
    service: string;
    severity: string;
    summary: string;
    description: string;
    startsAt: string;
    endsAt: string;
    fingerprint: string;
    dashboardURL: string;
    panelURL: string;
    generatorURL: string;
    valueString: string;
    labels: Record<string, unknown>;
    annotations: Record<string, unknown>;
    firedAlerts: FiredAlert[];
};

function s(value: unknown, fallback = ""): string {
    return typeof value === "string" && value.length > 0 ? value : fallback;
}

function isGrafanaAlertShape(value: unknown): value is GrafanaAlert {
    if (!value || typeof value !== "object") return false;
    const obj = value as Record<string, unknown>;
    return (
        typeof obj.status === "string"
        || typeof obj.startsAt === "string"
        || typeof obj.fingerprint === "string"
        || (obj.labels !== undefined && typeof obj.labels === "object" && obj.labels !== null)
        || (obj.annotations !== undefined && typeof obj.annotations === "object" && obj.annotations !== null)
    );
}

function extractAlerts(request: HostDispatchRequest): GrafanaAlert[] {
    const message = request.messages[0];
    if (!message || typeof message !== "object") {
        return [{} as GrafanaAlert];
    }

    // Full Grafana webhook envelope: { status, alerts: [...], groupLabels, ... }
    const envelope = message as JsonObject;
    if (Array.isArray(envelope.alerts)) {
        const out = envelope.alerts.filter((a) => !!a && typeof a === "object") as GrafanaAlert[];
        if (out.length > 0) return out;
    }

    // support/grafana-alerts producer: messages[0] IS the alert (one dispatch per alert).
    if (isGrafanaAlertShape(envelope)) {
        return [envelope];
    }

    return [{} as GrafanaAlert];
}

function zeroEndsAt(endsAt?: string): boolean {
    return !endsAt || endsAt === "0001-01-01T00:00:00Z";
}

function machineOf(alert: GrafanaAlert): string {
    const labels = (alert.labels ?? {}) as Record<string, unknown>;
    return s(labels.machine, DEFAULT_MACHINE);
}

// Effective [start, end] window for an alert. A still-firing alert (zero/absent
// endsAt) is treated as a 5-minute window from start so overlap grouping works
// before the resolve notification arrives.
function alertWindowMs(alert: GrafanaAlert): { start: number; end: number } {
    const start = Date.parse(alert.startsAt ?? "") || Date.now();
    const end = zeroEndsAt(alert.endsAt)
        ? start + 5 * 60_000
        : (Date.parse(alert.endsAt!) || start + 5 * 60_000);
    return { start, end };
}

type AlertGroup = { machine: string; start: number; end: number; alerts: GrafanaAlert[] };

// Group alerts that share a machine and have overlapping incident windows.
// One physical fault → multiple paging sensors → one incident.
function groupAlerts(alerts: GrafanaAlert[]): AlertGroup[] {
    const groups: AlertGroup[] = [];
    for (const alert of alerts) {
        const machine = machineOf(alert);
        const w = alertWindowMs(alert);
        const existing = groups.find(
            (g) => g.machine === machine && w.start <= g.end && g.start <= w.end,
        );
        if (existing) {
            existing.alerts.push(alert);
            existing.start = Math.min(existing.start, w.start);
            existing.end = Math.max(existing.end, w.end);
        } else {
            groups.push({ machine, start: w.start, end: w.end, alerts: [alert] });
        }
    }
    return groups;
}

function incidentFromGroup(request: HostDispatchRequest, group: AlertGroup): Incident {
    const envelope = request.messages[0] as JsonObject | undefined;
    const envelopeStatus = s(envelope?.status, "firing");
    const statusOf = (a: GrafanaAlert) => s(a.status, envelopeStatus).toLowerCase();

    // Prefer a firing alert as the primary (drives investigator primary-metric
    // selection); fall back to the first alert when the whole group resolved.
    const firing = group.alerts.filter((a) => statusOf(a) === "firing");
    const primary = firing[0] ?? group.alerts[0] ?? ({} as GrafanaAlert);
    const groupStatus = firing.length > 0 ? "firing" : "resolved";

    const labels = primary.labels ?? {};
    const annotations = primary.annotations ?? {};

    const firedAlerts: FiredAlert[] = group.alerts.map((a) => {
        const l = (a.labels ?? {}) as Record<string, unknown>;
        const an = (a.annotations ?? {}) as Record<string, unknown>;
        return {
            alertName: s(l.alertname, "GrafanaAlert"),
            metric: s(l.metric),
            status: s(a.status, envelopeStatus),
            severity: s(l.severity, "warning"),
            summary: s(an.summary),
            valueString: s(a.valueString),
            fingerprint: s(a.fingerprint),
        };
    });

    return {
        contextId: s(request.context_id, "unknown-context"),
        messageId: s(request.message_id, "unknown-message"),
        machine: group.machine,
        status: groupStatus,
        alertName: s(labels.alertname, "GrafanaAlert"),
        service: s(labels.service, MES_SERVICE),
        severity: s(labels.severity, "warning"),
        summary: s(annotations.summary, `${group.machine} alert ${groupStatus}`),
        description: s(annotations.description),
        startsAt: new Date(group.start).toISOString(),
        endsAt: group.end ? new Date(group.end).toISOString() : "",
        fingerprint: s(primary.fingerprint),
        dashboardURL: s(primary.dashboardURL),
        panelURL: s(primary.panelURL),
        generatorURL: s(primary.generatorURL),
        valueString: s(primary.valueString),
        labels,
        annotations,
        firedAlerts,
    };
}

async function runSingleSendSession(
    toolName: string,
    openInput: Record<string, unknown>,
    sendInput: Record<string, unknown>,
): Promise<unknown> {
    let session = await openToolSession(toolName, openInput);
    const deadlineMs = toolName === "system/internal_a2a" ? A2A_DEADLINE_MS : TOOL_DEADLINE_MS;
    try {
        await session.send(sendInput);
        const startedAt = Date.now();
        let lastProgressAt = startedAt;
        for (; ;) {
            const now = Date.now();
            if (now - startedAt > deadlineMs) {
                throw new Error(`${toolName} exceeded ${deadlineMs}ms deadline`);
            }
            if (now - lastProgressAt > SESSION_STALL_MS) {
                throw new Error(`${toolName} stalled (${SESSION_STALL_MS}ms with no progress)`);
            }
            const next = await session.continue();
            if (next && typeof next === "object") {
                const obj = next as Record<string, unknown>;
                const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
                if (status === "streaming") {
                    // Transport heartbeat — refresh stall clock but do not terminate.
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
            try { await session.abort(error instanceof Error ? error.message : String(error)); } catch { }
        }
        throw error;
    }
}

function isInfrastructureNotice(text: string): boolean {
    const t = text.trim();
    return t.startsWith("Calling model:") || t.startsWith("Invoking tool:");
}

function isA2aStatusBlurb(text: string): boolean {
    const t = text.trim();
    if (t.length === 0 || t === "{}") return true;
    if (t.startsWith("Investigating ") || t === "Synthesising evidence") return true;
    if (t.startsWith("Posting predictive maintenance report")) return true;
    return false;
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
    try {
        const value = JSON.parse(text) as unknown;
        return value !== null && typeof value === "object" && !Array.isArray(value)
            ? value as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function looksLikeTelemetryReport(value: Record<string, unknown>): boolean {
    return (
        (typeof value.machine === "string" || typeof value.alert_name === "string")
        && (typeof value.likely_cause === "string" || Array.isArray(value.metrics))
    );
}

function textPartsFromA2aOutput(raw: unknown): string[] {
    if (typeof raw === "string") {
        return raw.trim().length > 0 ? [raw] : [];
    }
    if (!raw || typeof raw !== "object") return [];
    const chunks = Array.isArray((raw as Record<string, unknown>).chunks)
        ? (raw as Record<string, unknown>).chunks as unknown[]
        : [];
    const texts: string[] = [];
    for (const chunk of chunks) {
        if (!chunk || typeof chunk !== "object") continue;
        const message = (chunk as Record<string, unknown>).message;
        if (!message || typeof message !== "object") continue;
        const parts = Array.isArray((message as Record<string, unknown>).parts)
            ? (message as Record<string, unknown>).parts as unknown[]
            : [];
        for (const part of parts) {
            if (!part || typeof part !== "object") continue;
            const text = (part as Record<string, unknown>).text;
            if (typeof text === "string" && text.trim().length > 0) {
                texts.push(text);
            }
        }
    }
    return texts;
}

/** Pull the delegated agent's substantive reply from an internal_a2a Done payload. */
function extractA2aFinalText(raw: unknown): string {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        return trimmed.length > 0 ? trimmed : raw;
    }

    const texts = textPartsFromA2aOutput(raw);
    const substantive = texts.filter((t) => !isInfrastructureNotice(t) && !isA2aStatusBlurb(t));

    for (let i = substantive.length - 1; i >= 0; i -= 1) {
        const parsed = tryParseJsonObject(substantive[i]);
        if (parsed && looksLikeTelemetryReport(parsed)) {
            return substantive[i];
        }
    }

    for (let i = substantive.length - 1; i >= 0; i -= 1) {
        if (tryParseJsonObject(substantive[i])) {
            return substantive[i];
        }
    }

    for (let i = texts.length - 1; i >= 0; i -= 1) {
        const t = texts[i];
        if (!isInfrastructureNotice(t) && t.trim() !== "{}") {
            return t;
        }
    }

    return JSON.stringify(raw);
}

async function a2a(target: { agent_package: string; agent_instance_id: string }, text: string): Promise<string> {
    const raw = await runSingleSendSession(
        "system/internal_a2a",
        { target },
        { parts: [{ text }] },
    );
    return extractA2aFinalText(raw);
}

function firedAlertNames(incident: Incident): string {
    const names = incident.firedAlerts.map((a) => a.alertName).filter((n) => n.length > 0);
    return names.length > 0 ? names.join(", ") : incident.alertName;
}

function buildInvestigatorPrompt(incident: Incident): string {
    return JSON.stringify({
        goal: `Diagnose Grafana alert(s) [${firedAlertNames(incident)}] on machine ${incident.machine}. Query all SCADA sensors over baseline + incident windows, pull MES logs and maintenance/CMMS history, then return a structured TelemetryInvestigatorReport JSON identifying the root sensor vs the symptom that paged.`,
        incident,
    });
}

function linksFor(incident: Incident, incidentId: string): Record<string, string> {
    const refs: Record<string, string> = {};
    refs.grafana_dashboard = incident.dashboardURL || "Agentium Demo — CVD Chamber SCADA";
    if (incident.panelURL) refs.grafana_panel = incident.panelURL;
    refs.context_id = incident.contextId && incident.contextId !== "unknown-context"
        ? incident.contextId
        : "context unavailable";
    if (incidentId && incidentId.toLowerCase() !== "n/a") refs.incident_id = incidentId;
    return refs;
}

// Local shape of the investigator's TelemetryInvestigatorReport (parsed from the
// A2A reply text). The metric/log/maintenance rows reuse the BAML classes.
type InvestigatorReport = {
    machine: string;
    alert_name: string;
    status: string;
    incident_id: string;
    metrics: TelemetryFinding[];
    mes_samples: MesLogSample[];
    maintenance_history: MaintenanceRecord[];
    likely_cause: string;
    confidence: string;
    predictive_signal: string;
    open_questions: string[];
    caveats: string[];
};

function truncate(value: string, max: number): string {
    return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function isObj(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseFindings(value: unknown): TelemetryFinding[] {
    const arr = Array.isArray(value) ? value : [];
    return arr.filter(isObj).map((m) => ({
        name: truncate(s(m.name, "metric"), 60),
        query: truncate(s(m.query, "n/a"), 200),
        baseline: truncate(s(m.baseline, "n/a"), 40),
        incident_peak: truncate(s(m.incident_peak, "n/a"), 40),
        delta_summary: truncate(s(m.delta_summary, "n/a"), 200),
        trend: truncate(s(m.trend, "n/a"), 20),
        role: truncate(s(m.role, "normal"), 20).toLowerCase(),
    }));
}

function parseMesSamples(value: unknown): MesLogSample[] {
    const arr = Array.isArray(value) ? value : [];
    return arr
        .filter(isObj)
        .map((l) => ({ line: truncate(s(l.line, ""), 200), why: truncate(s(l.why, "log evidence"), 120) }))
        .filter((l) => l.line.length > 0)
        .slice(0, 5);
}

function parseMaintenance(value: unknown): MaintenanceRecord[] {
    const arr = Array.isArray(value) ? value : [];
    return arr
        .filter(isObj)
        .map((r) => ({
            date: truncate(s(r.date, "n/a"), 40),
            component: truncate(s(r.component, "n/a"), 80),
            note: truncate(s(r.note, ""), 200),
        }))
        .slice(0, 10);
}

function parseTelemetryReport(text: string): { ok: true; report: InvestigatorReport } | { ok: false; reason: string } {
    const obj = tryParseJsonObject(text);
    if (!obj) return { ok: false, reason: "investigator reply was not a JSON object" };

    const hasMetrics = Array.isArray(obj.metrics) && obj.metrics.length > 0;
    const hasCause = typeof obj.likely_cause === "string" && obj.likely_cause.trim().length > 0;
    if (!hasMetrics && !hasCause) {
        return { ok: false, reason: "investigator reply missing telemetry findings and likely_cause" };
    }

    const report: InvestigatorReport = {
        machine: s(obj.machine),
        alert_name: s(obj.alert_name, "GrafanaAlert"),
        status: s(obj.status, "unknown"),
        incident_id: s(obj.incident_id, "n/a"),
        metrics: parseFindings(obj.metrics),
        mes_samples: parseMesSamples(obj.mes_samples),
        maintenance_history: parseMaintenance(obj.maintenance_history),
        likely_cause: truncate(s(obj.likely_cause, "Cause not determined."), 400),
        confidence: s(obj.confidence, "unknown").toLowerCase(),
        predictive_signal: truncate(s(obj.predictive_signal, "n/a"), 300),
        open_questions: stringArray(obj.open_questions).map((q) => truncate(q, 200)).slice(0, 6),
        caveats: stringArray(obj.caveats).map((c) => truncate(c, 200)).slice(0, 5),
    };
    return { ok: true, report };
}

function statusEmoji(status: string): string {
    const v = status.toLowerCase();
    if (v === "firing") return "🚨";
    if (v === "resolved") return "✅";
    return "⚠️";
}

function notNa(value: string): boolean {
    const t = value.trim().toLowerCase();
    return t.length > 0 && t !== "n/a";
}

function fmtClock(ms: number): string {
    const d = new Date(ms);
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
}

function formatWindow(startsAt: string, endsAt: string): string {
    const startMs = Date.parse(startsAt);
    if (Number.isNaN(startMs)) return "unknown";
    const endMs = Date.parse(endsAt);
    if (Number.isNaN(endMs)) return `${fmtClock(startMs)}–ongoing`;
    const mins = Math.max(0, Math.round((endMs - startMs) / 60_000));
    return `${fmtClock(startMs)}–${fmtClock(endMs)} (${mins}m)`;
}

// Friendly sensor labels for the telemetry table (raw metric id otherwise).
const SENSOR_LABELS: Record<string, string> = {
    temperature_celsius: "temperature",
    vibration_mm_s: "vibration",
    pressure_kpa: "pressure",
    coolant_flow_lpm: "coolant flow",
};

function sensorLabel(name: string): string {
    return SENSOR_LABELS[name] ?? name;
}

function roleLabel(role: string): string {
    return role === "root" ? "ROOT" : role;
}

// Derive a risk tier deterministically from confidence + whether a root sensor
// and a predictive signal are present. The BAML fallback can produce a finer
// estimate; this keeps the no-LLM path honest rather than fabricating numbers.
function riskFor(report: InvestigatorReport): string {
    const hasRoot = report.metrics.some((m) => m.role === "root");
    const hasSignal = notNa(report.predictive_signal);
    if (!hasRoot && report.confidence === "unknown") return "unknown";
    if (report.confidence === "high") return hasSignal ? "high" : "medium";
    if (report.confidence === "medium") return "medium";
    if (report.confidence === "low") return "low";
    return "unknown";
}

function buildMaintenanceReport(incident: Incident, report: InvestigatorReport): MaintenanceReport {
    const machine = report.machine && report.machine !== "n/a" ? report.machine : incident.machine;
    const status = (report.status && report.status !== "unknown" ? report.status : incident.status) || "firing";
    const firedAlerts = incident.firedAlerts.map((a) => a.alertName).filter((n) => n.length > 0);
    const anomaly = incident.summary && incident.summary.length > 0
        ? incident.summary
        : `${incident.alertName} on ${machine}`;
    const predictive: PredictiveAssessment = {
        trend: notNa(report.predictive_signal) ? report.predictive_signal : "n/a",
        time_to_failure_estimate: "n/a",
        risk: riskFor(report),
    };
    const recommended = report.open_questions.length > 0
        ? report.open_questions
        : ["Review SCADA sensors and confirm the machine returned to baseline."];

    return {
        machine,
        anomaly,
        status,
        window: formatWindow(incident.startsAt, incident.endsAt),
        fired_alerts: firedAlerts.length > 0 ? firedAlerts : [incident.alertName],
        telemetry: report.metrics,
        mes_samples: report.mes_samples,
        maintenance_history: report.maintenance_history,
        root_cause: report.likely_cause,
        confidence: report.confidence,
        predictive,
        recommended_actions: recommended.slice(0, 6),
        references: linksFor(incident, report.incident_id),
    };
}

function normalizeMaintenanceReport(report: MaintenanceReport, incident: Incident): MaintenanceReport {
    const firedAlerts = stringArray(report.fired_alerts);
    return {
        machine: s(report.machine, incident.machine),
        anomaly: s(report.anomaly, `${incident.alertName} on ${incident.machine}`),
        status: s(report.status, incident.status || "firing"),
        window: s(report.window, formatWindow(incident.startsAt, incident.endsAt)),
        fired_alerts: firedAlerts.length > 0 ? firedAlerts : incident.firedAlerts.map((a) => a.alertName),
        telemetry: parseFindings(report.telemetry),
        mes_samples: parseMesSamples(report.mes_samples),
        maintenance_history: parseMaintenance(report.maintenance_history),
        root_cause: truncate(s(report.root_cause, "Cause not determined."), 400),
        confidence: s(report.confidence, "unknown").toLowerCase(),
        predictive: {
            trend: truncate(s(report.predictive?.trend, "n/a"), 300),
            time_to_failure_estimate: truncate(s(report.predictive?.time_to_failure_estimate, "n/a"), 120),
            risk: s(report.predictive?.risk, "unknown").toLowerCase(),
        },
        recommended_actions: stringArray(report.recommended_actions).map((a) => truncate(a, 200)).slice(0, 6),
        references: isObj(report.references)
            ? Object.fromEntries(Object.entries(report.references).map(([k, v]) => [k, typeof v === "string" ? v : String(v)]))
            : linksFor(incident, "n/a"),
    };
}

function renderMaintenanceMarkdown(report: MaintenanceReport): string {
    const lines: string[] = [];
    lines.push(`## ${report.anomaly} — ${report.machine} ${statusEmoji(report.status)}`);
    lines.push("");

    lines.push("### Incident overview");
    lines.push(`- Machine: ${report.machine}  •  Window: ${report.window}`);
    lines.push(`- Alert(s) fired: ${report.fired_alerts.join(", ")}`);
    lines.push("");

    lines.push("### Telemetry evidence");
    if (report.telemetry.length > 0) {
        lines.push("| Sensor | Baseline (prev) | Incident (current) | Δ (over window) | Trend | Role |");
        lines.push("| ------ | --------------- | ------------------ | --------------- | ----- | ---- |");
        for (const m of report.telemetry) {
            lines.push(`| ${sensorLabel(m.name)} | ${m.baseline} | ${m.incident_peak} | ${m.delta_summary} | ${m.trend} | ${roleLabel(m.role)} |`);
        }
    } else {
        lines.push("- No SCADA sensor evidence was collected.");
    }
    lines.push("");

    lines.push("### MES evidence");
    if (report.mes_samples.length > 0) {
        for (const sample of report.mes_samples.slice(0, 3)) {
            lines.push(`- \`${sample.line}\` (${sample.why})`);
        }
    } else {
        lines.push("- No MES log evidence collected.");
    }
    lines.push("");

    lines.push("### Maintenance / service history");
    if (report.maintenance_history.length > 0) {
        for (const rec of report.maintenance_history.slice(0, 4)) {
            lines.push(`- ${rec.date} — ${rec.component}: ${rec.note}`);
        }
    } else {
        lines.push("- No maintenance / CMMS history found.");
    }
    lines.push("");

    lines.push("### Likely root cause");
    lines.push(`${report.root_cause} (confidence: ${report.confidence})`);
    lines.push("");

    lines.push("### Predictive assessment");
    const predictiveParts: string[] = [];
    if (notNa(report.predictive.trend)) predictiveParts.push(report.predictive.trend.replace(/\.$/, "") + ".");
    if (notNa(report.predictive.time_to_failure_estimate)) {
        predictiveParts.push(`Time to threshold: ${report.predictive.time_to_failure_estimate}.`);
    }
    if (predictiveParts.length === 0) predictiveParts.push("No predictive signal derivable.");
    predictiveParts.push(`Risk: ${report.predictive.risk.toUpperCase()}.`);
    lines.push(predictiveParts.join(" "));
    lines.push("");

    lines.push("### Recommended maintenance action");
    if (report.recommended_actions.length > 0) {
        report.recommended_actions.slice(0, 6).forEach((a, i) => lines.push(`${i + 1}. ${a}`));
    } else {
        lines.push("1. Review SCADA sensors and confirm the machine returned to baseline.");
    }
    lines.push("");

    lines.push("### References");
    for (const [key, value] of Object.entries(report.references)) {
        if (value.startsWith("http")) lines.push(`- ${key}: [link](${value})`);
        else if (key === "context_id" || key === "incident_id") lines.push(`- ${key}: \`${value}\``);
        else lines.push(`- ${key}: ${value}`);
    }

    return lines.join("\n");
}

async function buildReport(incident: Incident, investigatorPack: string): Promise<string> {
    const parsed = parseTelemetryReport(investigatorPack);
    if (parsed.ok) {
        return renderMaintenanceMarkdown(buildMaintenanceReport(incident, parsed.report));
    }

    const report = await SynthesizeMaintenanceReport({
        telemetry_report_json: investigatorPack,
        incident_json: JSON.stringify(incident),
        links_json: JSON.stringify(linksFor(incident, "n/a")),
    });
    return renderMaintenanceMarkdown(normalizeMaintenanceReport(report, incident));
}

// Build a minimal TelemetryInvestigatorReport-shaped JSON for the resolved /
// investigation-failed paths so the same parse + render pipeline applies.
function syntheticInvestigatorJson(
    incident: Incident,
    opts: { status: string; likely_cause: string; confidence: string; open_questions: string[]; caveats: string[] },
): string {
    return JSON.stringify({
        machine: incident.machine,
        alert_name: incident.alertName,
        status: opts.status,
        incident_id: "n/a",
        metrics: [],
        mes_samples: [],
        maintenance_history: [],
        likely_cause: opts.likely_cause,
        confidence: opts.confidence,
        predictive_signal: "n/a",
        open_questions: opts.open_questions,
        caveats: opts.caveats,
    });
}

__chat_register({
    run: async (_ctx): Promise<SessionResult> => {
        return { message: "maintenance-coordinator handles grafana.alert.v1 dispatch events. POST Grafana alerts to runner /webhooks/grafana." };
    },

    onDispatch: async (dispatchCtx: DispatchRunContext): Promise<HostDispatchAck> => {
        const request = dispatchCtx.request;
        if (request.message_type !== "grafana.alert.v1") {
            return { accepted: false, detail: `unsupported message_type=${request.message_type}` };
        }

        const alerts = extractAlerts(request);
        // Phase B: collapse same-machine, overlapping-window alerts into one
        // incident so the operator gets a single grouped report per machine.
        const incidents = groupAlerts(alerts).map((g) => incidentFromGroup(request, g));

        const results = await Promise.all(incidents.map(async (incident) => {
            // Drop repeats/flaps/resolves of an incident we already picked up. Claimed
            // synchronously (before any await) so a near-simultaneous re-fire is skipped
            // rather than spawning a second, serialized investigation.
            if (claimIncidentOrSkip(incident, Date.now())) {
                return `incident [${firedAlertNames(incident)}] on ${incident.machine} ${incident.status} context_id=${incident.contextId}; DEDUPED — same fingerprint (${dedupKey(incident)}) handled within ${INCIDENT_DEDUP_WINDOW_MS / 1000}s; no investigation or Slack post`;
            }

            const isResolved = incident.status.toLowerCase() === "resolved";

            let investigatorPack = "";
            if (isResolved) {
                investigatorPack = syntheticInvestigatorJson(incident, {
                    status: "resolved",
                    likely_cause: "Alert resolved; no fresh investigation requested.",
                    confidence: "unknown",
                    open_questions: ["Confirm SCADA sensors have returned to baseline."],
                    caveats: ["No new evidence gathered on resolution — see prior firing investigation in the same context."],
                });
            } else {
                try {
                    investigatorPack = await a2a(INVESTIGATOR, buildInvestigatorPrompt(incident));
                } catch (error) {
                    investigatorPack = syntheticInvestigatorJson(incident, {
                        status: incident.status,
                        likely_cause: "Investigation failed before evidence collection.",
                        confidence: "unknown",
                        open_questions: ["Re-run investigation manually."],
                        caveats: [`Investigator A2A failed: ${error instanceof Error ? error.message : String(error)}`],
                    });
                }
            }

            let reportText: string;
            try {
                reportText = await buildReport(incident, investigatorPack);
            } catch (error) {
                reportText = `Report synthesis failed: ${error instanceof Error ? error.message : String(error)}\n\nInvestigator pack:\n${investigatorPack}`;
            }

            let slackError: string | null = null;
            try {
                await a2a(SLACK, JSON.stringify({
                    context_id: incident.contextId,
                    text: reportText,
                }));
            } catch (error) {
                slackError = error instanceof Error ? error.message : String(error);
            }

            const header = `incident [${firedAlertNames(incident)}] on ${incident.machine} ${incident.status} context_id=${incident.contextId}`;
            const detail = slackError
                ? `${header}; Slack notify failed: ${slackError}\n\n${reportText}`
                : `${header}\n\n${reportText}`;
            return detail;
        }));

        return {
            accepted: true,
            detail: results.join("\n\n---\n\n"),
        };
    },
});

export { };
