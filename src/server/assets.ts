import { readFileSync } from "node:fs";
import { escapeHtml } from "../web/format.ts";

const browserModules = [
  "card-link", "now/apply", "now/contract", "settings/apply", "settings/contract",
  "web/chrome", "web/client", "web/format", "web/insights-main", "web/main", "web/posts",
  "web/settings-main", "web/settings-view", "web/sign-in", "web/transport", "web/view",
];

export function loadAssets(root: URL) {
  const read = (path: string) => readFileSync(new URL(path, root));
  const files = new Map<string, { type: string; body: Buffer | string }>();
  for (const path of browserModules) {
    files.set(`/app/${path}.js`, { type: "text/javascript; charset=utf-8", body: read(`dist/${path}.js`) });
  }
  files.set("/static/styles.css", { type: "text/css; charset=utf-8", body: read("src/web/static/styles.css") });
  const template = read("src/web/static/index.html").toString("utf8");
  const brand = JSON.parse(read("config/brand.json").toString("utf8")) as { name: string };
  const name = escapeHtml(brand.name);
  const signIn = read("src/web/static/sign-in.html").toString("utf8").replace("%APP_TITLE%", () => `${name} · Sign in`);
  files.set("/sign-in", { type: "text/html; charset=utf-8", body: signIn });
  for (const [path, screen, module, description] of [
    ["/", "Now", "main", "The Now screen"],
    ["/insights", "Insights", "insights-main", "Insights"],
    ["/settings", "Settings", "settings-main", "Settings"],
  ]) {
    const body = template.replace("%APP_NAME%", () => name).replace("%APP_TITLE%", () => `${name} · ${screen}`)
      .replace("%APP_SCRIPT%", `/app/web/${module}.js`).replace("%APP_SCREEN%", description);
    files.set(path, { type: "text/html; charset=utf-8", body });
  }
  return (path: string) => files.get(path);
}
