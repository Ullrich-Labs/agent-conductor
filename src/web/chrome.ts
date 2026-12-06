// Brand and screen navigation shared by the Now and Settings screens.

import { escapeHtml as h } from "./format.ts";

type ScreenName = "now" | "settings";

export function renderBrand(brand: string): string {
  return `<div class="brand"><i aria-hidden="true"></i><span>${h(brand)}</span></div>`;
}

/** `needs`: the open entry count for the Now link, when the screen knows it. */
export function renderNav(current: ScreenName, needs: number | null): string {
  const here = (screen: ScreenName) => (screen === current ? ` aria-current="page"` : "");
  const count = needs !== null && needs > 0
    ? ` <span class="count">${needs}<span class="vh"> ${needs === 1 ? "entry needs" : "entries need"} you</span></span>` : "";
  return `<nav class="nav" aria-label="Screens">
    <a href="${current === "now" ? "#now" : "/"}"${here("now")}>Now${count}</a>
    <span class="off" aria-disabled="true" title="Not in this slice">Insights</span>
    <a href="${current === "settings" ? "#connections" : "/settings"}"${here("settings")}>Settings</a>
  </nav>`;
}
