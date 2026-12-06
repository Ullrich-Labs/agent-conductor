// Header pieces shared by the Now and the Settings screens: the brand, the sample tag with its
// scenario picker, and the screen navigation.

import { escapeHtml as h } from "./format.ts";

export type Sample = { scenario: string; scenarios: readonly string[] } | null;
export type ScreenName = "now" | "settings";

/** A link to another screen; in sample mode it keeps the scenario. */
export function screenHref(screen: ScreenName, sample: Sample, fragment = ""): string {
  const path = screen === "now" ? "/" : "/settings";
  return `${path}${sample ? `?scenario=${encodeURIComponent(sample.scenario)}` : ""}${fragment}`;
}

export function renderBrand(brand: string): string {
  return `<div class="brand"><i aria-hidden="true"></i><span>${h(brand)}</span></div>`;
}

export function renderSampleTag(sample: Sample): string {
  if (!sample) return "";
  return `<label class="tag sample" title="This page shows invented sample data">Sample data
    <select data-act="scenario" aria-label="Sample scenario">${sample.scenarios.map((name) =>
    `<option value="${h(name)}"${name === sample.scenario ? " selected" : ""}>${h(name)}</option>`).join("")}</select></label>`;
}

/** `needs`: the open entry count for the Now link, when the screen knows it. */
export function renderNav(current: ScreenName, sample: Sample, needs: number | null): string {
  const here = (screen: ScreenName) => (screen === current ? ` aria-current="page"` : "");
  const count = needs !== null && needs > 0
    ? ` <span class="count">${needs}<span class="vh"> ${needs === 1 ? "entry needs" : "entries need"} you</span></span>` : "";
  return `<nav class="nav" aria-label="Screens">
    <a href="${h(current === "now" ? "#now" : screenHref("now", sample))}"${here("now")}>Now${count}</a>
    <span class="off" aria-disabled="true" title="Not in this slice">Insights</span>
    <a href="${h(current === "settings" ? "#connections" : screenHref("settings", sample))}"${here("settings")}>Settings</a>
  </nav>`;
}
