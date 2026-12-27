import type {
  BatchInsight, InsightsSnapshot, RoutingCardPreview, WeeklyBatch, WeeklyReportPeriod, WeeklyReportSnapshot,
} from "../insights/contract.ts";
import { renderBrand, renderNav } from "./chrome.ts";
import { escapeHtml as h, plural, renderTriageAdvice, span } from "./format.ts";

const root = document.getElementById("app")!;
const brand = document.querySelector('meta[name="app-name"]')?.getAttribute("content") ?? "";
const header = `<header class="top">${renderBrand(brand)}${renderNav("insights", null)}</header>`;
const weeklyUrl = "/insights?view=weekly";

const cardLabels = {
  agent: "With an agent", slot: "Waiting for a slot", dependency: "Waiting for a dependency",
  owner: "Waiting for the owner", gate: "Waiting for the gate", merge: "Waiting to merge", nothing: "No wait reason recorded",
};
const runLabels = { work: "Implementation", review: "Review", fix: "Fix", gate: "Gate", merge: "Merge", triage: "Triage" };

const routingDecisions = {
  keep_default: "Keep default", suggest: "Alternative suggested", wait: "Wait", checkpoint: "Checkpoint",
  confirm_risk: "Confirm risk", refresh_review: "Refresh review",
};

const routingReasons: Record<string, string> = {
  configured_default: "The configured route is eligible in this snapshot.",
  lower_median_with_equal_observed_quality: "The alternative had a lower median elapsed time with equal observed quality.",
  no_measured_improvement: "No eligible alternative improved the median by at least 10% and one minute.",
  risk_unknown: "The card’s risk is unknown.",
  outside_low_risk: "Route comparisons are limited to low-risk cards.",
  history_unreadable: "Recorded history could not be read.",
  comparison_facts_unknown: "The recorded data lacks the facts needed to compare routes.",
  no_eligible_alternative: "No alternative route is eligible.",
  insufficient_evidence: "A comparison needs at least three comparable cards on each route and complete outcome evidence.",
  evidence_incomplete: "Some matching cards have incomplete or conflicting evidence.",
  no_configured_route: "No configured server fits this role.",
  subscription_exhausted: "The recorded subscription allowance is exhausted.",
  verify_risk: "Verify the card’s risk before choosing a route.",
  review_head_changed: "The pull request head changed after the assigned review.",
  review_churn_limit: "The review refresh limit has been reached.",
  review_churn_unknown: "The review refresh limit could not be checked.",
  review_attempts_exhausted: "The review named the wrong head and its attempt limit has been reached.",
  review_wrong_head_retry: "The review named the wrong head. The configured route is eligible for a retry.",
  confirmed_infrastructure_retry: "The recorded start refusal permits a retry.",
  infrastructure_retry_unconfirmed: "Wait for confirmation that the infrastructure failure can be retried.",
  unresolved_run: "Wait for the runtime to confirm the existing run’s state.",
  owner_decision: "An owner decision is pending.",
  held: "The card is on hold.",
  dependency_open: "A prerequisite card is still open.",
  batch_paused: "The batch is paused.",
  batch_limit: "The batch has reached its parallel limit.",
  device_limit: "The server has reached its device limit.",
  project_disabled: "The project is disabled.",
  no_free_slot: "The configured server has no free slot for this role.",
  server_disabled: "The configured server is disabled.",
  server_offline: "The configured server is offline or its runtime identity requires attention.",
  server_health_unknown: "The configured server’s health is unknown.",
  worker_server: "A review requires a server independent of the worker.",
  reused_worker_context: "A review requires a fresh context.",
  fix_affinity: "The fix waits for its agent’s server.",
  fix_context: "The fix uses its existing agent’s settings.",
  missing_capability: "The configured server lacks a required capability.",
  pr_unobserved: "Wait for a confirmed pull request head.",
  work_publication: "Wait for verification of the reported work commit.",
  fix_publication: "Wait for verification of the reported fix commit.",
  agent_working: "An agent is already working on this card.",
  run_starting: "An agent is starting.",
  run_unclear: "Wait for the runtime to confirm the existing start.",
  cancel_pending: "Wait for the runtime to confirm cancellation.",
};

function renderRoute(route: RoutingCardPreview["defaultRoute"], label: string, selected: string | null): string {
  if (route === null) return "";
  const requested = [route.runtime, route.model, route.effort].map((value) => value === "default" ? "Runtime default" : value);
  const count = route.comparableCards === null ? "Comparable cards unknown" : plural(route.comparableCards, "comparable card");
  return `<small>${label}${route.id === selected ? " · Preview choice only" : ""} · ${h(route.server)}
    ${route.source === "thread_launch" ? " · Recorded thread launch settings" : ""}
    · ${h(requested.join(" / "))} · ${count}${route.medianElapsedMs === null ? "" : ` · Median ${duration(route.medianElapsedMs)}`}</small>`;
}

function renderRouting({ routing }: InsightsSnapshot, choice: string | null): string {
  if (routing.batches.length === 0 && choice === null) return "";
  return `<section id="routing" class="insight-section" aria-labelledby="routing-title">
    <h2 id="routing-title">Routing preview</h2>
    <p class="dim">Choices here leave runs unchanged. The engine decides the route at launch.</p>
    ${choice === null ? "" : routing.choiceAccepted
      ? '<p role="status">The alternative passed the latest preview eligibility check. <a href="/insights#routing">Use defaults</a></p>'
      : '<p role="status">The earlier alternative is no longer offered or eligible.</p>'}
    ${routing.batches.map((batch) => `<section class="panel" id="routing-batch-${batch.id}">
      <div class="ph"><h3>${h(batch.name)}</h3></div>
      ${batch.cards.length === 0 ? '<p class="empty pad">No agent role is awaiting a route in this batch.</p>' : `<ul class="list">${batch.cards.map((card) => `<li class="bt">
        <div class="r1"><b>${h(card.title)}</b><span>${runLabels[card.role]} · ${routingDecisions[card.decision]}</span></div>
        <p>${h(routingReasons[card.reason] ?? "Wait for the configured route to become eligible.")}</p>
        <div class="dim routing-facts">${renderRoute(card.defaultRoute, "Configured default", card.selectedRoute)}
          ${renderRoute(card.alternative, "Alternative", card.selectedRoute)}
          ${card.evidence === "unknown" ? '<small>Comparison unknown · usage unknown</small>' : '<small>Usage unknown</small>'}
          ${card.screenedCards ? `<small>${plural(card.screenedCards, "recorded card")} screened</small>` : ""}
        </div>
        ${card.offer && card.selectedRoute !== card.alternative?.id ? `<form action="/insights#routing" method="get">
          <button class="btn sm" name="routingChoice" value="${h(card.offer)}">Select alternative in preview</button>
        </form>` : ""}
      </li>`).join("")}</ul>`}
    </section>`).join("")}
  </section>`;
}

function rows<K extends string>(totals: Record<K, number>, labels: Record<K, string>): string {
  return (Object.keys(labels) as K[]).map((key) =>
    `<div><dt>${labels[key]}</dt><dd>${duration(totals[key])}</dd></div>`).join("");
}

function duration(ms: number): string {
  return ms > 0 && ms < 1000 ? "&lt;1 s" : span(ms);
}

function formatChange(change: number, display: (value: number) => string): string {
  return change === 0 ? "No change" : `${change > 0 ? "+" : "−"}${display(Math.abs(change))}`;
}

function renderActivity({ activity: a }: InsightsSnapshot): string {
  const findings = Object.values(a.reviewFindings).reduce((total, count) => total + count, 0);
  return `<section class="insight-section" aria-labelledby="activity-title">
    <h2 id="activity-title">Measured activity <span>Last 30 days · All projects</span></h2>
    <dl class="insight-stats">
      <div class="panel"><dt>Fix attempts started</dt><dd>${a.fixAttemptsStarted}</dd></div>
      <div class="panel"><dt>Review findings</dt><dd>${findings}
        <small class="dim small">${a.reviewFindings.blocker} blocker · ${a.reviewFindings.major} major ·
          ${a.reviewFindings.minor} minor · ${a.reviewFindings.nit} nit</small></dd></div>
      <div class="panel"><dt>Owner decisions</dt><dd>${a.ownerDecisions}</dd></div>
    </dl>
    <div class="insight-times">
      <section class="panel">
        <div class="ph"><h3>Card time by wait reason</h3><span>${plural(a.timedCards, "card")} with measured time</span></div>
        <dl class="insight-rows">${rows(a.cardTimeMs, cardLabels)}</dl>
      </section>
      <section class="panel">
        <div class="ph"><h3>Run time since dispatch</h3><span>${plural(a.timedRuns, "run")} with measured time</span></div>
        <dl class="insight-rows">${rows(a.runTimeMs, runLabels)}</dl>
      </section>
    </div>
  </section>`;
}

function renderBatch(
  batch: BatchInsight | WeeklyBatch, minimumSamples: number, time: (at: number) => string,
): string {
  const { forecast, score, sampleSize } = batch;
  const historical = batch.source === "historical";
  const error = score === null ? "Unknown"
    : score.errorMs === 0 ? "On forecast"
      : `${duration(score.absoluteErrorMs)} ${score.errorMs < 0 ? "early" : "late"}`;
  const actual = batch.actualFinishAt !== null ? time(batch.actualFinishAt)
    : "state" in batch && (batch.state === "running" || batch.state === "paused") ? "Unknown · awaiting finish" : "Unknown";
  const state = "state" in batch ? batch.state : batch.outcome;
  return `<tr>
    <th scope="row">${h(batch.name)}<small>${h(batch.project)}${state ? ` · ${state}` : ""}</small></th>
    <td>${batch.startedAt === null ? "Unknown" : time(batch.startedAt)}</td>
    <td>${forecast ? time(forecast.typicalFinishAt) : "Not enough data"}
      ${forecast ? `<small>${historical ? "Historical estimate" : "Recorded at start"}</small>` : ""}</td>
    <td>${forecast ? time(forecast.historicalP80FinishAt) : "Unknown"}</td>
    <td>${actual}</td>
    <td>${error}${historical && forecast ? "<small>Historical estimate</small>" : ""}</td>
    <td>${plural(sampleSize, "completed batch", "completed batches")}${sampleSize < minimumSamples ? ` <small>${minimumSamples} needed</small>` : ""}</td>
  </tr>`;
}

function forecastComparisonTable(comparisons: InsightsSnapshot["forecastComparisons"]): string {
  return `<h3 id="forecast-comparison-title">Forecast error by project</h3>
  <div class="panel insight-table forecast-comparison" role="region" aria-labelledby="forecast-comparison-title" tabindex="0">
    <table>
      <thead><tr><th scope="col">Project</th><th scope="col">Latest absolute error</th><th scope="col">Previous absolute error</th>
        <th scope="col">Change</th><th scope="col">Scored forecasts</th></tr></thead>
      <tbody>${comparisons.map(({ project, latestAbsMs, previousAbsMs, changeMs, scoredSamples }) => `<tr>
        <th scope="row">${h(project)}</th><td>${latestAbsMs === null ? "—" : duration(latestAbsMs)}</td>
        <td>${previousAbsMs === null ? "—" : duration(previousAbsMs)}</td>
        <td>${changeMs === null ? "Insufficient data" : formatChange(changeMs, duration)}</td><td>${scoredSamples}</td>
      </tr>`).join("")}</tbody>
    </table>
  </div>`;
}

function batchTable(batches: readonly (BatchInsight | WeeklyBatch)[], minimumSamples: number, time: (at: number) => string): string {
  return `<div class="panel insight-table" role="region" aria-labelledby="forecasts-title" tabindex="0">
    <table>
      <thead><tr><th scope="col">Batch</th><th scope="col">Started</th><th scope="col">Median forecast</th>
        <th scope="col">Historical 80th percentile</th><th scope="col">Actual finish</th>
        <th scope="col">Error</th><th scope="col">Sample</th></tr></thead>
      <tbody>${batches.map((batch) => renderBatch(batch, minimumSamples, time)).join("")}</tbody>
    </table>
  </div>`;
}

function timeInZone(timezone: string) {
  const format = new Intl.DateTimeFormat("en-GB", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23", timeZone: timezone,
  });
  return (at: number) => `<time datetime="${new Date(at).toISOString()}">${h(format.format(at))}</time>`;
}

function renderInsights(snapshot: InsightsSnapshot, choice: string | null): string {
  const time = timeInZone(snapshot.timezone);
  return `${header}<main class="screen insights">
    <div class="insight-title"><h1>Insights</h1><span class="dim">As of ${time(snapshot.until)} · ${h(snapshot.timezone)}</span>
      <a class="btn sm" href="${weeklyUrl}">Weekly report</a>
      <a class="btn sm" href="/insights">Refresh</a></div>
    <section class="insight-section" aria-labelledby="owner-alerts-title">
      <h2 id="owner-alerts-title">Owner alerts</h2>
      <p>${h(snapshot.ownerAlerts.text)} <a href="/settings">Open Settings</a></p>
      ${snapshot.ownerAlerts.lastSentAt === null ? "" : `<p class="dim">Last delivery ${time(snapshot.ownerAlerts.lastSentAt)}</p>`}
    </section>
    ${renderRouting(snapshot, choice)}
    ${renderActivity(snapshot)}
    ${snapshot.triage?.length ? `<section class="insight-section" aria-labelledby="triage-title">
      <h2 id="triage-title">Recent gate triage <span>Last 30 days</span></h2>
      <p class="dim">${snapshot.triageCounts.unknown} of ${snapshot.triageCounts.completed} completed triages classified as unknown</p>
      <ul class="runs">${snapshot.triage.map((item) => `<li class="panel">
        <b>${h(item.cardTitle)}</b> <span class="dim">${h(item.project)} · ${h(item.headSha.slice(0, 12))} · ${time(item.finishedAt)}</span>
        ${renderTriageAdvice(item)}</li>`).join("")}</ul>
    </section>` : ""}
    <section class="insight-section" aria-labelledby="forecasts-title">
      <h2 id="forecasts-title">Recent batch forecasts</h2>
      ${snapshot.batches.length === 0
        ? `<p class="panel insight-empty">Not enough data · 0 completed batches</p>`
        : `<p class="dim">Forecasts use earlier completed batches from the same project. Error is measured against the median forecast recorded at start.</p>
          ${forecastComparisonTable(snapshot.forecastComparisons)}
          ${batchTable(snapshot.batches, snapshot.minimumSamples, time)}`}
    </section>
  </main>`;
}

const dates = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
function weekLabel(week: WeeklyReportPeriod): string {
  return h(dates.formatRange(new Date(week.startDate), new Date(week.endDate)));
}

function weekPicker(date: string): string {
  return `<form class="weekly-picker" action="/insights" method="get">
    <input type="hidden" name="view" value="weekly">
    <label for="weekly-date">Week containing</label>
    <input id="weekly-date" name="week" type="date" value="${h(date)}" required>
    <button class="btn sm" type="submit">Show week</button>
  </form>`;
}

function weekLink(date: string | null, label: string): string {
  return date === null ? "" : `<a class="btn sm" href="${weeklyUrl}&amp;week=${encodeURIComponent(date)}">${label}</a>`;
}

function comparisonRow(
  label: string, current: number | null, previous: number | null, display: (value: number) => string,
): string {
  const delta = current === null || previous === null ? null : current - previous;
  const change = delta === null ? "Not enough data" : formatChange(delta, display);
  return `<tr><th scope="row">${label}</th><td>${current === null ? "Unknown" : display(current)}</td>
    <td>${previous === null ? "Unknown" : display(previous)}</td><td>${change}</td></tr>`;
}

function renderWeeklyReport({ week, previousWeek, navigation, timezone, batches, minimumSamples }: WeeklyReportSnapshot): string {
  const time = timeInZone(timezone);
  const measure = (label: string, read: (period: WeeklyReportPeriod) => number | null, display: (value: number) => string = String) => {
    const value = (period: WeeklyReportPeriod) => period.observedUntil > period.from && period.hasActivity ? read(period) : null;
    return comparisonRow(label, value(week), value(previousWeek), display);
  };
  const totalFindings = (period: WeeklyReportPeriod) => Object.values(period.activity.reviewFindings).reduce((sum, n) => sum + n, 0);
  const waits = (Object.keys(cardLabels) as (keyof typeof cardLabels)[]).map((key) => measure(cardLabels[key],
    (period) => period.activity.timedCards > 0 ? period.activity.cardTimeMs[key] : null, duration)).join("");
  const started = week.observedUntil > week.from;
  const status = started ? "No activity was recorded for the selected week." : "Not started";
  const priorCutoff = `Prior week measured through ${time(previousWeek.observedUntil)}.`;
  let periodNote = "";
  if (started && week.observedUntil < week.until) {
    periodNote = `Both weeks use the shorter available span so they cover the same elapsed time from Monday. Selected week measured through ${time(week.observedUntil)}. ${priorCutoff}`;
  } else if (previousWeek.observedUntil > previousWeek.from && previousWeek.observedUntil < previousWeek.until) {
    periodNote = priorCutoff;
  }
  return `${header}<main class="screen insights weekly-report">
    <div class="insight-title"><h1>Weekly report</h1>
      <div class="weekly-controls"><a class="btn sm" href="/insights">Back to Insights</a>
        <button class="btn sm" type="button" id="print-weekly-report">Print report</button></div>
    </div>
    <div class="weekly-toolbar">
      <div class="weekly-controls">${weekPicker(week.startDate)}
        <nav class="weekly-controls" aria-label="Report weeks">
          ${weekLink(navigation.previousDate, "Previous week")}
          ${weekLink(navigation.nextDate, "Next week")}
        </nav>
      </div>
      <p class="dim">${weekLabel(week)} · ${h(timezone)} · All projects</p>
    </div>
    ${periodNote ? `<p class="dim">${periodNote}</p>` : ""}
    ${week.hasActivity ? "" : `<p class="panel insight-empty">${status}</p>`}
    <section class="insight-section" aria-labelledby="weekly-metrics-title">
      <h2 id="weekly-metrics-title">Activity and change</h2>
      <p class="dim">Counts reflect recorded events. Owner decisions are responses to Needs you entries.</p>
      <div class="panel insight-table weekly-metrics" role="region" aria-labelledby="weekly-metrics-title" tabindex="0">
        <table>
          <thead><tr><th scope="col">Measure</th><th scope="col">Selected week<small>${weekLabel(week)}</small></th>
            <th scope="col">Prior week<small>${weekLabel(previousWeek)}</small></th><th scope="col">Change</th></tr></thead>
          <tbody>
            ${measure("Batches open or finished", (period) => period.batchesInPeriod)}
            ${measure("Batches started", (period) => period.batchesStarted)}
            ${measure("Batches completed", (period) => period.batchesCompleted)}
            ${measure("Fix attempts started", (period) => period.activity.fixAttemptsStarted)}
            ${measure("Review findings", totalFindings)}
            ${measure("Blocker findings", (period) => period.activity.reviewFindings.blocker)}
            ${measure("Major findings", (period) => period.activity.reviewFindings.major)}
            ${measure("Minor findings", (period) => period.activity.reviewFindings.minor)}
            ${measure("Nit findings", (period) => period.activity.reviewFindings.nit)}
            ${measure("Owner decisions", (period) => period.activity.ownerDecisions)}
            ${measure("Mean absolute forecast error", (period) => period.meanAbsoluteErrorMs, duration)}
            ${measure("Scored forecasts", (period) => period.scoredForecasts)}
          </tbody>
          <tbody>
            <tr class="weekly-group"><th scope="rowgroup" colspan="4">Card time by wait reason</th></tr>
            ${measure("Cards with measured time", (period) => period.activity.timedCards)}
            ${waits}
          </tbody>
        </table>
      </div>
    </section>
    ${started ? `<section class="insight-section" aria-labelledby="forecasts-title">
      <h2 id="forecasts-title">Batch forecasts and actuals</h2>
      ${batches.length === 0 ? `<p class="panel insight-empty">No recorded batches in this period.</p>`
        : `<p class="dim">Includes batches open or finished during the period. Error uses the median forecast recorded at start for batches completed in the period.</p>
          ${batchTable(batches, minimumSamples, time)}`}
    </section>` : ""}
  </main>`;
}

async function load(): Promise<void> {
  const query = new URLSearchParams(location.search);
  const weekly = query.get("view") === "weekly";
  const date = query.get("week");
  const choice = query.get("routingChoice");
  const title = weekly ? "Weekly report" : "Insights";
  const url = weekly ? weeklyUrl + (date === null ? "" : `&week=${encodeURIComponent(date)}`)
    : "/insights" + (choice === null ? "" : `?routingChoice=${encodeURIComponent(choice)}`);
  if (weekly) document.title = brand ? `${brand} · ${title}` : title;
  root.innerHTML = `${header}<main><p class="loading" role="status">Loading ${title}…</p></main>`;
  try {
    const response = await fetch(`/api${url}`, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (response.status === 401) {
      root.innerHTML = `<main class="signin panel" aria-labelledby="signin-title">
        <h1 id="signin-title">Signed out</h1><p>Sign in to see Insights.</p>
        <a class="btn pri" href="/sign-in?next=/insights">Sign in</a></main>`;
      return;
    }
    if (weekly && response.status === 400) {
      root.innerHTML = `${header}<main class="screen insights"><div class="insight-title"><h1>Weekly report</h1>
        <a class="btn sm" href="/insights">Back to Insights</a></div>${weekPicker("")}
        <p role="alert">Choose a valid date for the week.</p></main>`;
      return;
    }
    if (!response.ok) throw new Error("Insights request failed.");
    root.innerHTML = weekly ? renderWeeklyReport(await response.json() as WeeklyReportSnapshot)
      : renderInsights(await response.json() as InsightsSnapshot, choice);
    if (!weekly && /^#routing(?:-batch-[1-9][0-9]*)?$/.test(location.hash)) {
      document.getElementById(location.hash.slice(1))?.scrollIntoView();
    }
  } catch {
    root.innerHTML = `${header}<main class="screen">
      <p role="alert">${title} could not be loaded. <a href="${h(url)}">Try again</a></p></main>`;
  }
}

root.addEventListener("click", (event) => {
  if ((event.target as HTMLElement | null)?.id === "print-weekly-report") window.print();
});

void load();
