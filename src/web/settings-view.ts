// The Settings screens, rendered as HTML strings from the settings snapshot alone.
// docs/design/settings-screen-data.md section 6: show what the server sends; format times; pick
// colours from state; hide what is null. No rule logic here: what a role may do comes in `commands`.

import type {
  AuditEntry, CommandName, CommandView, ConnectionView, KeyView, SettingsProject, SettingsServer, SettingsSnapshot, SlotRole,
  TestView,
} from "../settings/contract.ts";
import { SLOT_ROLES } from "../settings/contract.ts";
import { renderBrand, renderNav } from "./chrome.ts";
import type { Connection, View } from "./client.ts";
import { clock, dateTime, escapeHtml as h, plural, safeHref, span } from "./format.ts";

export type Section = "connections" | "projects" | "servers" | "audit";
export const SECTIONS: readonly { id: Section; title: string }[] = [
  { id: "connections", title: "Connections" },
  { id: "projects", title: "Projects" },
  { id: "servers", title: "Servers" },
  { id: "audit", title: "Audit log" },
];

/** The one open form (section 6, "One form at a time"). */
export type Form =
  | { kind: "key"; connectionId: string; key: string }
  | { kind: "project.add" }
  | { kind: "project.edit"; id: number }
  | { kind: "server.add" }
  | { kind: "server.edit"; id: number };

export function formKey(form: Form): string {
  switch (form.kind) {
    case "key": return `key:${form.connectionId}:${form.key}`;
    case "project.edit": case "server.edit": return `${form.kind}:${form.id}`;
    default: return form.kind;
  }
}

export const pendingKey = {
  test: (target: string, id: string | number) => `test:${target}:${id}`,
  enable: (id: number) => `enable:${id}`,
  alerts: "owner-alerts-enable",
  form: formKey,
};

export interface Pending { state: "pending" | "failed"; text: string | null; field?: string | null }

export interface SettingsModel {
  view: View;
  state: SettingsSnapshot | null;
  connection: Connection;
  now: number;
  clockOffset: number;
  section: Section;
  form: Form | null;
  pending: ReadonlyMap<string, Pending>;
  brand: string;
}

const attr = (value: string | number) => h(String(value));

export function renderSettingsPage(m: SettingsModel): string {
  if (m.view === "sign_in") {
    return `<main class="signin panel" aria-labelledby="signin-title">
  <h1 id="signin-title">Signed out</h1>
  <p>Sign in to see Settings.</p>
  <a class="btn pri" href="/sign-in?next=/settings">Sign in</a>
</main>`;
  }
  const top = renderTop(m);
  if (m.view === "loading" || m.state === null) return `${top}<p class="loading" role="status">Loading Settings…</p>`;
  const s = m.state;
  const nav = SECTIONS.map((x) => `<a href="#${x.id}"${x.id === m.section ? ` aria-current="page"` : ""}>${h(x.title)}</a>`).join("");
  const body = m.section === "connections" ? renderConnections(m, s)
    : m.section === "projects" ? renderProjects(m, s)
      : m.section === "servers" ? renderServers(m, s) : renderAudit(s);
  // A role restriction applies to every change; say it once, not on every row.
  const roleNote = s.create.project.enabled ? null : s.create.project.disabledText;
  return `${top}<main id="settings" class="screen set">
  <nav class="snav" aria-label="Settings sections">${nav}</nav>
  <div class="sbody">
    ${roleNote ? `<p class="note-bar" role="note">${h(roleNote)}</p>` : ""}
    ${body}
  </div>
</main>`;
}

function renderTop(m: SettingsModel): string {
  const c = m.connection;
  const tz = m.state?.timezone ?? "UTC";
  const [dot, text] = c.kind === "live" ? ["ok", "Live"]
    : c.kind === "connecting" ? ["", "Connecting…"]
      : c.kind === "reconnecting" ? ["warn", "Reconnecting…"]
        : ["bad", `Offline since ${clock(c.since + m.clockOffset, tz)}`];
  return `<header class="top">
  ${renderBrand(m.brand)}
  ${renderNav("settings", null)}
  <div class="batch"></div>
  <div class="live"><span class="dot ${dot}" aria-hidden="true"></span>${h(text)}</div>
</header>`;
}

/** The connection line as plain text, for the live region outside the redrawn page. */
export function settingsLiveText(m: SettingsModel): string {
  const c = m.connection;
  return c.kind === "live" ? "Live" : c.kind === "connecting" ? "Connecting…" : c.kind === "reconnecting" ? "Reconnecting…"
    : `Offline since ${clock(c.since + m.clockOffset, m.state?.timezone ?? "UTC")}`;
}

// ---- Pieces ------------------------------------------------------------------------------------------

function cmd(commands: readonly CommandView[], name: CommandName): CommandView | undefined {
  return commands.find((c) => c.command === name);
}

/**
 * A command button. Not allowed: aria-disabled (still focusable, so the reason is read out), with the
 * reason as its description. `data` carries what the click handler needs.
 */
function button(m: SettingsModel, c: CommandView | undefined, label: string, data: Record<string, string | number>,
  pendingAt: string | null, aria: string | null = null, primary = false): string {
  if (!c) return "";
  const pending = pendingAt !== null && m.pending.get(pendingAt)?.state === "pending";
  const blocked = !c.enabled || pending;
  const dataAttrs = Object.entries(data).map(([k, v]) => ` data-${k}="${attr(v)}"`).join("");
  const title = !c.enabled && c.disabledText ? ` title="${attr(c.disabledText)}"` : "";
  return `<button type="button" class="btn sm${primary ? " pri" : ""}"${dataAttrs}${title}${aria ? ` aria-label="${attr(aria)}"` : ""}${blocked ? ` aria-disabled="true"` : ""}${pending ? ` aria-busy="true"` : ""}>${h(label)}${pending ? " …" : ""}</button>`;
}

function failedText(m: SettingsModel, key: string): string {
  const p = m.pending.get(key);
  return p?.state === "failed" ? `<p class="err" role="alert">${h(p.text ?? "The request failed.")}</p>` : "";
}

/** State-based reasons (not the role note, which shows once) under a row's buttons. */
function reasons(s: SettingsSnapshot, commands: readonly CommandView[]): string {
  const roleNote = s.create.project.enabled ? null : s.create.project.disabledText;
  const texts = [...new Set(commands.filter((c) => !c.enabled && c.disabledText && c.disabledText !== roleNote).map((c) => c.disabledText!))];
  return texts.length ? `<p class="dim small">${texts.map(h).join(" ")}</p>` : "";
}

function testLine(m: SettingsModel, tz: string, test: TestView | null): string {
  if (!test) return "";
  if (test.state === "running") {
    return `<p class="test running" role="status"><span class="dot run" aria-hidden="true"></span>Testing · started <span data-since="${test.startedAt}">${span(m.now - test.startedAt)}</span> ago</p>`;
  }
  const passed = test.state === "passed";
  return `<p class="test ${passed ? "ok" : "bad"}"><b>${passed ? "Passed" : "Failed"}</b> · ${clock(test.finishedAt ?? test.startedAt, tz)} · <span class="clip" title="${attr(test.text)}">${h(test.text)}</span></p>`;
}

/** One line that ends with an ellipsis when it does not fit; the full text is the tooltip. */
const clipped = (text: string, cls = "d") => `<div class="${cls} clip" title="${attr(text)}">${h(text)}</div>`;

const CONNECTION_STATE: Record<ConnectionView["state"], [string, string]> = {
  connected: ["ok", "Connected"], untested: ["warn", "Not tested"], failing: ["bad", "Failing"], not_set_up: ["off", "Not set up"],
};
const SERVER_STATE: Record<SettingsServer["state"], [string, string]> = {
  ok: ["ok", "Reachable"], unreachable: ["bad", "Not reachable"], disabled: ["off", "Disabled"],
};

const badge = ([tone, text]: [string, string]) => `<span class="st ${tone}"><span class="dot ${tone}" aria-hidden="true"></span>${h(text)}</span>`;

// ---- Forms -------------------------------------------------------------------------------------------

function formShell(m: SettingsModel, form: Form, title: string, fields: string, submit: string, hint = ""): string {
  const formId = formKey(form);
  const p = m.pending.get(formId);
  const pending = p?.state === "pending";
  return `<form class="sform" data-form="${attr(formId)}" aria-label="${attr(title)}" novalidate>
  <h3 class="sh">${h(title)}</h3>
  ${hint ? `<p class="dim small">${h(hint)}</p>` : ""}
  ${p?.state === "failed" ? `<p class="err" role="alert" id="${attr(formId)}-error">${h(p.text ?? "Not saved.")}</p>` : ""}
  <div class="fields">${fields}</div>
  <div class="acts"><button class="btn sm pri" type="submit"${pending ? ` aria-disabled="true" aria-busy="true"` : ""}>${h(submit)}${pending ? " …" : ""}</button><button class="btn sm" type="button" data-act="cancel">Cancel</button></div>
</form>`;
}

interface FieldSpec {
  name: string;
  label: string;
  type: "text" | "number" | "password" | "select" | "checkbox";
  value: string | number | boolean;
  min?: number; max?: number; options?: readonly string[]; hint?: string; pattern?: string; autocomplete?: string;
}

function field(m: SettingsModel, form: Form, f: FieldSpec): string {
  const formId = formKey(form);
  const p = m.pending.get(formId);
  const invalid = p?.state === "failed" && p.field === f.name;
  const id = `${formId}-${f.name}`.replace(/[^\w-]/g, "-");
  const describedBy = [f.hint ? `${id}-hint` : null, invalid ? `${formId}-error` : null].filter(Boolean).join(" ");
  const common = `id="${attr(id)}" name="${attr(f.name)}"${invalid ? ` aria-invalid="true"` : ""}${describedBy ? ` aria-describedby="${attr(describedBy)}"` : ""}`;
  const hint = f.hint ? `<span class="dim small" id="${attr(id)}-hint">${h(f.hint)}</span>` : "";
  if (f.type === "checkbox") {
    return `<label class="check-field" for="${attr(id)}"><input type="checkbox" ${common}${f.value ? " checked" : ""}> ${h(f.label)}</label>`;
  }
  if (f.type === "select") {
    return `<label class="field" for="${attr(id)}"><span>${h(f.label)}</span><select ${common}>${(f.options ?? []).map((o) =>
      `<option value="${attr(o)}"${o === f.value ? " selected" : ""}>${h(o)}</option>`).join("")}</select>${hint}</label>`;
  }
  // A key field never gets a value from the page (section 6); it starts empty every time it opens.
  const value = f.type === "password" ? "" : ` value="${attr(String(f.value))}"`;
  const limits = `${f.min !== undefined ? ` min="${f.min}"` : ""}${f.max !== undefined ? ` max="${f.max}"` : ""}${f.pattern ? ` pattern="${attr(f.pattern)}"` : ""}`;
  return `<label class="field" for="${attr(id)}"><span>${h(f.label)}</span><input type="${f.type}" ${common}${value}${limits}${f.type === "number" ? ` inputmode="numeric" step="1"` : ""} autocomplete="${attr(f.autocomplete ?? "off")}" spellcheck="false" required>${hint}</label>`;
}

function keyForm(m: SettingsModel, c: ConnectionView, k: KeyView): string {
  const form: Form = { kind: "key", connectionId: c.id, key: k.name };
  return formShell(m, form, `${k.set ? "Replace" : "Add"} ${k.label.toLowerCase()} for ${c.name}`,
    field(m, form, { name: "value", label: `New ${k.label.toLowerCase()}`, type: "password", value: "", autocomplete: "off" }),
    "Save key", "The key is stored encrypted and cannot be shown again, not even to you.");
}

function projectForm(m: SettingsModel, s: SettingsSnapshot, p: SettingsProject | null): string {
  const form: Form = p ? { kind: "project.edit", id: p.id } : { kind: "project.add" };
  const r = p?.rules ?? { parallelLimit: 4, maxFixRounds: 3, workModel: s.choices.models[0] ?? "", reviewModel: s.choices.models[1] ?? s.choices.models[0] ?? "" };
  const fields = [
    p ? "" : field(m, form, { name: "repo", label: "Repository", type: "text", value: "", hint: "owner/name on GitHub" }),
    field(m, form, { name: "defaultBranch", label: "Default branch", type: "text", value: p?.defaultBranch ?? "main" }),
    field(m, form, { name: "parallelLimit", label: "Agents in parallel", type: "number", value: r.parallelLimit, min: 1, max: s.choices.maxParallelLimit, hint: "default for new batches" }),
    field(m, form, { name: "maxFixRounds", label: "Fix rounds", type: "number", value: r.maxFixRounds, min: 0, max: s.choices.maxFixRounds, hint: "before it asks you" }),
    field(m, form, { name: "workModel", label: "Model for work", type: "select", value: r.workModel, options: s.choices.models }),
    field(m, form, { name: "reviewModel", label: "Model for review", type: "select", value: r.reviewModel, options: s.choices.models }),
    p ? field(m, form, { name: "enabled", label: "Take new cards from this project", type: "checkbox", value: p.enabled }) : "",
  ].join("");
  return formShell(m, form, p ? `Edit ${p.name}` : "Add a project", fields, p ? "Save" : "Add project");
}

function serverForm(m: SettingsModel, s: SettingsSnapshot, srv: SettingsServer | null): string {
  const form: Form = srv ? { kind: "server.edit", id: srv.id } : { kind: "server.add" };
  const fields = [
    srv ? "" : field(m, form, { name: "name", label: "Name", type: "text", value: "", hint: "lower-case letters, digits and dashes" }),
    ...SLOT_ROLES.map((role) => {
      const busy = srv?.slots[role].busy ?? 0;
      return field(m, form, {
        name: `slots.${role}`, label: `${ROLE_TITLE[role]} slots`, type: "number", value: srv?.slots[role].total ?? (role === "gate" ? 0 : 1),
        min: busy, max: s.choices.maxSlotsPerRole, hint: busy > 0 ? `${busy} busy; at least ${busy}` : `0 to ${s.choices.maxSlotsPerRole}`,
      });
    }),
  ].join("");
  return formShell(m, form, srv ? `Slots on ${srv.name}` : "Add a server", fields, srv ? "Save" : "Add server",
    srv ? "Lowering retires free slots. Busy slots stay until their runs finish." : "");
}

const isOpen = (m: SettingsModel, form: Form) => m.form !== null && formKey(m.form) === formKey(form);

// ---- Connections -------------------------------------------------------------------------------------

function renderConnections(m: SettingsModel, s: SettingsSnapshot): string {
  const done = s.checklist.filter((c) => c.done).length;
  const checklist = `<section class="panel" aria-labelledby="check-title">
  <div class="ph"><h2 id="check-title">Setup checklist</h2><span>${done} of ${s.checklist.length} done</span></div>
  <ul class="check">${s.checklist.map((c) => `<li><span class="tick${c.done ? " done" : ""}" aria-hidden="true">${c.done ? "✓" : ""}</span><span class="vh">${c.done ? "Done: " : "Open: "}</span>${h(c.text)}</li>`).join("")}</ul>
</section>`;
  const rows = s.connections.map((c) => renderConnection(m, s, c)).join("");
  return `${checklist}
<section class="panel" aria-labelledby="section-title">
  <div class="ph"><h2 id="section-title" tabindex="-1">Connections</h2><span>Keys are stored encrypted and never shown again</span></div>
  <ul class="rows-list">${rows}</ul>
</section>`;
}

function renderConnection(m: SettingsModel, s: SettingsSnapshot, c: ConnectionView): string {
  const tz = s.timezone;
  const keys = c.keys.map((k) => `${h(k.label)}: ${k.set
    ? `set${k.updatedAt !== null ? ` · replaced ${dateTime(k.updatedAt, tz)}` : ""}${k.updatedBy ? ` by ${h(k.updatedBy)}` : ""}`
    : "not set"}`).join(" · ");
  const replace = cmd(c.commands, "key.replace");
  const keyButtons = c.keys.map((k) => {
    const form: Form = { kind: "key", connectionId: c.id, key: k.name };
    const label = `${k.set ? "Replace" : "Add"} ${k.label.toLowerCase()}`;
    return button(m, replace, label, { act: "open", form: formKey(form) }, null, `${label} for ${c.name}`);
  }).join("");
  const testKey = pendingKey.test("connection", c.id);
  const alerts = c.ownerAlerts;
  const toggleAlerts = alerts && button(m, cmd(c.commands, "alerts.set_enabled"),
    alerts.enabled ? "Turn off delivery" : "Turn on delivery",
    { act: "alerts-enable", enabled: String(!alerts.enabled) }, pendingKey.alerts);
  const forms = c.keys.filter((k) => isOpen(m, { kind: "key", connectionId: c.id, key: k.name })).map((k) => keyForm(m, c, k)).join("");
  return `<li class="conn" data-connection="${attr(c.id)}">
  <div class="main">
    <div class="n"><span class="clip">${h(c.name)}</span> ${badge(CONNECTION_STATE[c.state])}</div>
    ${clipped(alerts?.text ?? c.line)}
    ${alerts?.lastSentAt != null ? `<div class="d">Last delivery ${dateTime(alerts.lastSentAt, tz)}</div>` : ""}
    <div class="d">${keys}</div>
    ${testLine(m, tz, c.test)}
  </div>
  <div class="acts">${button(m, cmd(c.commands, "test"), "Test", { act: "test", target: "connection", id: c.id }, testKey, `Test ${c.name}`)}${keyButtons}${toggleAlerts || ""}</div>
  ${failedText(m, testKey)}${alerts ? failedText(m, pendingKey.alerts) : ""}${reasons(s, c.commands)}
  ${forms}
</li>`;
}

// ---- Projects ----------------------------------------------------------------------------------------

function renderProjects(m: SettingsModel, s: SettingsSnapshot): string {
  const add = button(m, s.create.project, "Add project", { act: "open", form: "project.add" }, null, null, true);
  const rows = s.projects.map((p) => renderProject(m, s, p)).join("");
  const setup = s.create.project.enabled ? "Add a GitHub repository to track its issues."
    : "An administrator can add a GitHub repository to track its issues.";
  return `<section class="panel" aria-labelledby="section-title">
  <div class="ph"><h2 id="section-title" tabindex="-1">Projects</h2><div class="acts">${add}</div></div>
  ${isOpen(m, { kind: "project.add" }) ? `<div class="pad">${projectForm(m, s, null)}</div>` : ""}
  ${rows ? `<ul class="rows-list">${rows}</ul>` : `<p class="empty pad">No projects yet. ${setup}</p>`}
</section>`;
}

function renderProject(m: SettingsModel, s: SettingsSnapshot, p: SettingsProject): string {
  const href = safeHref(p.url);
  const name = href ? `<a href="${attr(href)}" target="_blank" rel="noopener" class="clip" title="${attr(p.repo)}">${h(p.repo)}</a>`
    : `<span class="clip" title="${attr(p.repo)}">${h(p.repo)}</span>`;
  const r = p.rules;
  const rules = `${r.parallelLimit} in parallel · ${plural(r.maxFixRounds, "fix round")} · work ${r.workModel} · review ${r.reviewModel}`;
  const testKey = pendingKey.test("project", p.id);
  const form: Form = { kind: "project.edit", id: p.id };
  return `<li class="conn${p.enabled ? "" : " off"}" data-project="${p.id}">
  <div class="main">
    <div class="n">${name} ${p.enabled ? "" : badge(["off", "Disabled"])}</div>
    ${clipped(`Branch ${p.defaultBranch} · ${rules}`)}
    ${clipped(p.line)}
    ${testLine(m, s.timezone, p.test)}
  </div>
  <div class="acts">${button(m, cmd(p.commands, "test"), "Test", { act: "test", target: "project", id: p.id }, testKey, `Test issue read access for ${p.name}`)}${button(m, cmd(p.commands, "project.edit"), "Edit", { act: "open", form: formKey(form) }, null, `Edit ${p.name}`)}</div>
  ${failedText(m, testKey)}${reasons(s, p.commands)}
  ${isOpen(m, form) ? projectForm(m, s, p) : ""}
</li>`;
}

// ---- Servers -----------------------------------------------------------------------------------------

const ROLE_TITLE: Record<SlotRole, string> = { worker: "Worker", reviewer: "Reviewer", gate: "Gate" };

function renderServers(m: SettingsModel, s: SettingsSnapshot): string {
  const add = button(m, s.create.server, "Add server", { act: "open", form: "server.add" }, null, null, true);
  const rows = s.servers.map((srv) => renderServer(m, s, srv)).join("");
  const setup = s.create.server.enabled ? "Add a worker server and a separate reviewer server."
    : "An administrator can add a worker server and a separate reviewer server.";
  return `<section class="panel" aria-labelledby="section-title">
  <div class="ph"><h2 id="section-title" tabindex="-1">Servers</h2><div class="acts">${add}</div></div>
  ${isOpen(m, { kind: "server.add" }) ? `<div class="pad">${serverForm(m, s, null)}</div>` : ""}
  ${rows ? `<ul class="rows-list">${rows}</ul>` : `<p class="empty pad">No servers yet. ${setup}</p>`}
</section>`;
}

function renderServer(m: SettingsModel, s: SettingsSnapshot, srv: SettingsServer): string {
  const slots = SLOT_ROLES.filter((role) => srv.slots[role].total > 0 || srv.slots[role].busy > 0).map((role) => {
    const x = srv.slots[role];
    return `<span class="slotset" title="${attr(`${ROLE_TITLE[role]} slots: ${x.busy} busy of ${x.total}`)}">${h(ROLE_TITLE[role])} <b>${x.busy}/${x.total}</b><span class="pip" aria-hidden="true">${Array.from({ length: x.total }, (_, i) => `<i class="${i < x.busy ? "on" : ""}"></i>`).join("")}</span></span>`;
  });
  const testKey = pendingKey.test("server", srv.id);
  const enableKey = pendingKey.enable(srv.id);
  const form: Form = { kind: "server.edit", id: srv.id };
  const pair = srv.identityState === "unpaired" || srv.identityState === "mismatch"
    ? button(m, cmd(srv.commands, "server.pair"), srv.identityState === "mismatch" ? "Pair again" : "Pair environment",
      { act: "pair", id: srv.id }, testKey) : "";
  const checked = srv.checkedAt === null ? "not checked yet" : `checked <span data-since="${srv.checkedAt}">${span(m.now - srv.checkedAt)}</span> ago`;
  return `<li class="conn${srv.enabled ? "" : " off"}" data-server="${srv.id}">
  <div class="main">
    <div class="n"><span class="clip">${h(srv.name)}</span> ${badge(SERVER_STATE[srv.state])} <span class="dim small">${checked}</span></div>
    <div class="slots-line">${slots.length ? slots.join("") : `<span class="dim">No slots</span>`}</div>
    ${clipped(srv.line)}
    ${testLine(m, s.timezone, srv.test)}
  </div>
  <div class="acts">${button(m, cmd(srv.commands, "test"), "Test", { act: "test", target: "server", id: srv.id }, testKey, `Test ${srv.name}`)}${pair}${button(m, cmd(srv.commands, "server.edit"), "Edit slots", { act: "open", form: formKey(form) }, null, `Edit slots on ${srv.name}`)}${button(m, cmd(srv.commands, "server.set_enabled"), srv.enabled ? "Disable" : "Enable", { act: "enable", id: srv.id, enabled: srv.enabled ? "false" : "true" }, enableKey, `${srv.enabled ? "Disable" : "Enable"} ${srv.name}`)}</div>
  ${failedText(m, testKey)}${failedText(m, enableKey)}${reasons(s, srv.commands)}
  ${isOpen(m, form) ? serverForm(m, s, srv) : ""}
</li>`;
}

// ---- Audit log ---------------------------------------------------------------------------------------

function renderAudit(s: SettingsSnapshot): string {
  const row = (a: AuditEntry) => `<tr>
    <td class="when">${dateTime(a.at, s.timezone)}</td><td>${h(a.user)}</td><td>${h(a.action)}</td>
    <td class="clip-cell"><span class="clip" title="${attr(a.target)}">${h(a.target)}</span></td>
    <td class="clip-cell">${a.detail ? `<span class="clip" title="${attr(a.detail)}">${h(a.detail)}</span>` : `<span class="dim">—</span>`}</td>
  </tr>`;
  return `<section class="panel" aria-labelledby="section-title">
  <div class="ph"><h2 id="section-title" tabindex="-1">Audit log</h2><span>Every change to settings, keys, projects and servers · newest first · read-only</span></div>
  ${s.audit.length === 0 ? `<p class="empty pad">No changes yet.</p>` : `<div class="audit-wrap"><table class="audit">
    <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Target</th><th scope="col">Detail</th></tr></thead>
    <tbody>${s.audit.map(row).join("")}</tbody>
  </table></div>`}
</section>`;
}
