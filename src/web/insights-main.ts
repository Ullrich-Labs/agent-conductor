import type { BatchInsight, InsightsSnapshot } from "../insights/contract.ts";
import { renderBrand, renderNav } from "./chrome.ts";
import { escapeHtml as h, plural, span } from "./format.ts";

const root = document.getElementById("app")!;
const brand = document.querySelector('meta[name="app-name"]')?.getAttribute("content") ?? "";
const header = `<header class="top">${renderBrand(brand)}${renderNav("insights", null)}</header>`;

const cardLabels = {
  agent: "With an agent", slot: "Waiting for a slot", dependency: "Waiting for a dependency",
  owner: "Waiting for the owner", gate: "Waiting for the gate", merge: "Waiting to merge", nothing: "No wait reason recorded",
};
const runLabels = { work: "Implementation", review: "Review", fix: "Fix", gate: "Gate", merge: "Merge", triage: "Triage" };

function rows<K extends string>(totals: Record<K, number>, labels: Record<K, string>): string {
  return (Object.keys(labels) as K[]).map((key) =>
    `<div><dt>${labels[key]}</dt><dd>${duration(totals[key])}</dd></div>`).join("");
}

function duration(ms: number): string {
  return ms > 0 && ms < 1000 ? "&lt;1 s" : span(ms);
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
  batch: BatchInsight, minimumSamples: number, time: (at: number) => string,
): string {
  const { forecast, score, sampleSize } = batch;
  const historical = batch.source === "historical";
  const error = score === null ? "Unknown"
    : score.errorMs === 0 ? "On forecast"
      : `${duration(score.absoluteErrorMs)} ${score.errorMs < 0 ? "early" : "late"}`;
  const actual = batch.actualFinishAt !== null ? time(batch.actualFinishAt)
    : batch.state === "running" || batch.state === "paused" ? "Unknown · awaiting finish" : "Unknown";
  return `<tr>
    <th scope="row">${h(batch.name)}<small>${h(batch.project)} · ${batch.state}</small></th>
    <td>${batch.startedAt === null ? "Unknown" : time(batch.startedAt)}</td>
    <td>${forecast ? time(forecast.typicalFinishAt) : "Not enough data"}
      ${forecast ? `<small>${historical ? "Historical estimate" : "Recorded at start"}</small>` : ""}</td>
    <td>${forecast ? time(forecast.historicalP80FinishAt) : "Unknown"}</td>
    <td>${actual}</td>
    <td>${error}${historical && forecast ? "<small>Historical estimate</small>" : ""}</td>
    <td>${plural(sampleSize, "completed batch", "completed batches")}${sampleSize < minimumSamples ? ` <small>${minimumSamples} needed</small>` : ""}</td>
  </tr>`;
}

function renderInsights(snapshot: InsightsSnapshot): string {
  const format = new Intl.DateTimeFormat("en-GB", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23", timeZone: snapshot.timezone,
  });
  const time = (at: number) => `<time datetime="${new Date(at).toISOString()}">${h(format.format(at))}</time>`;
  return `${header}<main class="screen insights">
    <div class="insight-title"><h1>Insights</h1><span class="dim">As of ${time(snapshot.until)} · ${h(snapshot.timezone)}</span>
      <a class="btn sm" href="/insights">Refresh</a></div>
    ${renderActivity(snapshot)}
    <section class="insight-section" aria-labelledby="forecasts-title">
      <h2 id="forecasts-title">Recent batch forecasts</h2>
      ${snapshot.batches.length === 0
        ? `<p class="panel insight-empty">Not enough data · 0 completed batches</p>`
        : `<p class="dim">Forecasts use earlier completed batches from the same project. Error is measured against the median forecast recorded at start.</p>
          <div class="panel insight-table" role="region" aria-labelledby="forecasts-title" tabindex="0">
            <table>
              <thead><tr><th scope="col">Batch</th><th scope="col">Started</th><th scope="col">Median forecast</th>
                <th scope="col">Historical 80th percentile</th><th scope="col">Actual finish</th>
                <th scope="col">Error</th><th scope="col">Sample</th></tr></thead>
              <tbody>${snapshot.batches.map((batch) => renderBatch(batch, snapshot.minimumSamples, time)).join("")}</tbody>
            </table>
          </div>`}
    </section>
  </main>`;
}

async function load(): Promise<void> {
  root.innerHTML = `${header}<main><p class="loading" role="status">Loading Insights…</p></main>`;
  try {
    const response = await fetch("/api/insights", { credentials: "same-origin", headers: { accept: "application/json" } });
    if (response.status === 401) {
      root.innerHTML = `<main class="signin panel" aria-labelledby="signin-title">
        <h1 id="signin-title">Signed out</h1><p>Sign in to see Insights.</p>
        <a class="btn pri" href="/sign-in?next=/insights">Sign in</a></main>`;
      return;
    }
    if (!response.ok) throw new Error("Insights request failed.");
    root.innerHTML = renderInsights(await response.json() as InsightsSnapshot);
  } catch {
    root.innerHTML = `${header}<main class="screen">
      <p role="alert">Insights could not be loaded. <a href="/insights">Try again</a></p></main>`;
  }
}

void load();
