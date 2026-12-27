import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renderPage } from "./render.mjs";
import { readStore, storeConfig } from "./store.mjs";

function writePage(path, html) {
  const directory = mkdtempSync(join(dirname(path), ".agent-usage-"));
  try {
    const temporary = join(directory, "report.html");
    writeFileSync(temporary, html, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main() {
  let config;
  try {
    config = storeConfig();
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const { store, report, serverNames } = config;

  let snapshot;
  try {
    snapshot = readStore(store);
  } catch {
    console.error("Cannot read the local usage database. Check that outputPath points to the collector’s SQLite file and that you can read it.");
    return 2;
  }
  try {
    writePage(report, renderPage({ ...snapshot, serverNames, now: Date.now() }));
  } catch {
    console.error("Cannot write the HTML report beside the usage database. Check the directory and report permissions.");
    return 2;
  }
  console.log(`Wrote ${report}`);
  return 0;
}

process.exitCode = main();
