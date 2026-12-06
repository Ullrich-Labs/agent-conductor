// Rendering of the Settings screens from sample snapshots: docs/design/settings-screen-data.md section 6.
import assert from "node:assert/strict";
import test from "node:test";
import { SETTINGS_SCENARIOS } from "../src/settings/sample/scenarios.ts";
import { assemble } from "../src/settings/sample/world.ts";
import { formKey, pendingKey, renderSettingsPage, SECTIONS } from "../src/web/settings-view.ts";

const snapshots = Object.fromEntries(Object.entries(SETTINGS_SCENARIOS).map(([name, make]) => [name, assemble(make())]));

function model(state, extra = {}) {
  return {
    view: "board", state, connection: { kind: "live" }, now: state?.serverTime ?? 0, clockOffset: 0, section: "connections",
    form: null, pending: new Map(), brand: "Brand", sample: { scenario: "edges", scenarios: Object.keys(SETTINGS_SCENARIOS) }, ...extra,
  };
}

const page = (state, extra) => renderSettingsPage(model(state, extra));
const count = (html, pattern) => (html.match(pattern) ?? []).length;

test("every section of every scenario renders what the snapshot holds", () => {
  for (const [name, s] of Object.entries(snapshots)) {
    const connections = page(s, { section: "connections" });
    for (const c of s.connections) assert.ok(connections.includes(`data-connection="${c.id}"`), `${name}: ${c.id}`);
    for (const item of s.checklist) assert.ok(connections.includes(item.text), `${name}: checklist ${item.id}`);
    const projects = page(s, { section: "projects" });
    assert.equal(count(projects, /data-project="/g), s.projects.length, `${name}: one row per project`);
    const servers = page(s, { section: "servers" });
    assert.equal(count(servers, /data-server="/g), s.servers.length, `${name}: one row per server`);
    const audit = page(s, { section: "audit" });
    assert.equal(count(audit, /<tr>/g) - (s.audit.length ? 1 : 0), s.audit.length, `${name}: one row per audit entry`);
    for (const section of SECTIONS) {
      const html = page(s, { section: section.id });
      assert.ok(html.includes(`href="#${section.id}" aria-current="page"`), `${name}: ${section.id} is current`);
      assert.ok(html.includes("Sample data"));
    }
  }
});

test("empty states", () => {
  const s = snapshots.empty;
  assert.ok(page(s, { section: "projects" }).includes("No projects yet"));
  assert.ok(page(s, { section: "servers" }).includes("No servers yet"));
  assert.ok(page(s, { section: "audit" }).includes("No changes yet"));
  assert.ok(page(s).includes("Not set up"));
  assert.ok(page(null, { view: "loading" }).includes("Loading Settings"));
  assert.ok(page(null, { view: "sign_in" }).includes("Signed out"));
});

test("test results, failures and the running state show as text", () => {
  const s = snapshots.edges;
  const servers = page(s, { section: "servers" });
  assert.ok(servers.includes("<b>Failed</b>") && servers.includes("No answer from vm-1 within 10 s."));
  assert.ok(servers.includes("Testing · started"));
  assert.ok(servers.includes("A test is running."), "the state-based reason shows");
  assert.match(servers, /aria-label="Test mac-1" aria-disabled="true"/);
  assert.ok(page(s).includes("<b>Passed</b>"));
  assert.ok(page(s).includes("Failing") && page(s).includes("Not tested"));
});

test("viewer and operator: commands are not allowed, with the reason once at the top", () => {
  const viewer = snapshots.viewer;
  for (const section of ["connections", "projects", "servers"]) {
    const html = page(viewer, { section });
    const buttons = html.match(/<button type="button" class="btn sm[^>]*>/g) ?? [];
    assert.ok(buttons.length > 0);
    for (const b of buttons) assert.ok(b.includes(`aria-disabled="true"`), `${section}: ${b}`);
    assert.equal(count(html, /Viewers can look but not change settings\./g) - count(html, /title="Viewers can look/g), 1, "said once");
  }
  const operator = page(snapshots.operator, { section: "servers" });
  assert.match(operator, /aria-label="Test vm-1">/, "an operator may test");
  assert.match(operator, /aria-label="Edit slots on vm-1" aria-disabled="true"/);
  assert.ok(operator.includes("Only an admin can change this."));
});

test("a key is never on the page: the field is a password input that starts empty", () => {
  const s = snapshots.normal;
  const form = { kind: "key", connectionId: "github", key: "token" };
  const html = page(s, { form });
  assert.match(html, /<input type="password"[^>]*name="value"(?![^>]*value=)[^>]*autocomplete="new-password"/);
  assert.ok(html.includes("cannot be shown again"));
  assert.equal(count(html, /<form /g), 1, "one form at a time");
});

test("forms: limits from the snapshot, errors tied to their field, pending submit", () => {
  const s = snapshots.edges;
  const form = { kind: "server.edit", id: 1 };
  const failed = new Map([[formKey(form), { state: "failed", text: "3 worker slots are busy.", field: "slots.worker" }]]);
  const html = page(s, { section: "servers", form, pending: failed });
  assert.match(html, /name="slots\.worker" aria-invalid="true" aria-describedby="[^"]*server\.edit:1-error"[^>]*min="3" max="8"/);
  assert.ok(html.includes(`role="alert" id="server.edit:1-error">3 worker slots are busy.`));
  const pending = new Map([[formKey(form), { state: "pending", text: null }]]);
  assert.match(page(s, { section: "servers", form, pending }), /type="submit" aria-disabled="true" aria-busy="true">Save …/);
  const add = page(s, { section: "projects", form: { kind: "project.add" } });
  for (const name of ["repo", "defaultBranch", "parallelLimit", "maxFixRounds", "workModel", "reviewModel"]) assert.ok(add.includes(`name="${name}"`), name);
  assert.ok(!add.includes(`name="enabled"`), "a new project starts enabled");
  const testFailed = new Map([[pendingKey.test("server", 5), { state: "failed", text: "Not accepted (409)." }]]);
  assert.ok(page(s, { section: "servers", pending: testFailed }).includes("Not accepted (409)."));
});

test("links follow only http(s); names are escaped; long lines clip with a tooltip", () => {
  const s = structuredClone(snapshots.edges);
  s.projects[0].url = "javascript:alert(1)";
  s.projects[1].repo = `<img src=x onerror=alert(1)>`;
  const html = page(s, { section: "projects" });
  assert.ok(!html.includes("javascript:"));
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes(`class="d clip" title="`), "clipped lines carry the full text");
  assert.match(page(snapshots.edges, { section: "projects" }), /href="https:\/\/github\.com\/example\/shop-web" target="_blank" rel="noopener"/);
});

test("aria labels name the object with spaces", () => {
  const html = page(snapshots.normal, { section: "servers" }) + page(snapshots.normal);
  assert.ok(html.includes(`aria-label="Edit slots on linux-1"`));
  assert.ok(html.includes(`aria-label="Replace token for GitHub"`));
  assert.ok(html.includes(`aria-label="Test Agent runtime: T3 Code"`));
});
