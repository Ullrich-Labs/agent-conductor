// Browser entry for the Settings screens. Wires the shared stream logic to the settings endpoints,
// renders with settings-view.ts, and handles the section links, the one open form, posts and the
// keyboard. State changes only through the snapshot and the stream: a post only marks its button or
// form as pending (docs/design/settings-screen-data.md sections 1 and 6).

import { applySettingsOps } from "../settings/apply.ts";
import type { CommandError, SettingsCommand, SettingsOp, SettingsSnapshot, SlotRole } from "../settings/contract.ts";
import { SLOT_ROLES } from "../settings/contract.ts";
import { LiveClient } from "./client.ts";
import { span } from "./format.ts";
import {
  formKey, pendingKey, renderSettingsPage, SECTIONS, settingsLiveText, type Form, type Pending, type Section, type SettingsModel,
} from "./settings-view.ts";
import { browserTransport, sampleMode, urlBuilder } from "./transport.ts";

const root = document.getElementById("app")!;
const brand = document.querySelector(`meta[name="app-name"]`)?.getAttribute("content") ?? "";
const sample = sampleMode();
const apiUrl = urlBuilder(sample);

const client: LiveClient<SettingsSnapshot, SettingsOp> = new LiveClient<SettingsSnapshot, SettingsOp>(
  browserTransport(() => client, { snapshot: "/api/settings", stream: "/api/settings/stream", url: apiUrl }),
  () => Date.now(), applySettingsOps);

// ---- Screen-local state ---------------------------------------------------------------------------

let section: Section = sectionFromHash();
let form: Form | null = null;
/** The button that opened the form, to return focus to when it closes. */
let opener: string | null = null;
const pending = new Map<string, Pending>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** What a pending post waits for: the op that settles it. */
const settles = new Map<string, (op: SettingsOp, before: SettingsSnapshot | null) => boolean>();
let lastState: SettingsSnapshot | null = null;
const announcer = document.getElementById("announce");
let announced = "";

function sectionFromHash(): Section {
  const id = location.hash.slice(1);
  return SECTIONS.some((s) => s.id === id) ? id as Section : "connections";
}

function clearPending(key: string): void {
  pending.delete(key);
  settles.delete(key);
  clearTimeout(pendingTimers.get(key));
  pendingTimers.delete(key);
}

/** A post's result arrives on the stream; settle what it waited for and close its form. */
function settlePending(ops: readonly SettingsOp[], before: SettingsSnapshot | null): void {
  for (const [key, settled] of [...settles]) {
    if (pending.get(key)?.state !== "pending" || !ops.some((op) => settled(op, before))) continue;
    clearPending(key);
    if (form && formKey(form) === key) closeForm();
  }
}

client.onUpdate = (ops) => {
  if (ops) settlePending(ops, lastState);
  else if (client.state !== lastState) {
    // A new snapshot replaced the state: nothing in flight can be matched any more.
    for (const key of [...pending.keys()]) if (pending.get(key)!.state === "pending") clearPending(key);
  }
  lastState = client.state;
  render();
};

async function post(key: string, command: SettingsCommand, settled: (op: SettingsOp, before: SettingsSnapshot | null) => boolean): Promise<void> {
  pending.set(key, { state: "pending", text: null });
  settles.set(key, settled);
  render();
  try {
    const response = await fetch(apiUrl("/api/settings/command"), {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(command),
    });
    if (response.status === 401) {
      pending.set(key, { state: "failed", text: "You are signed out. Reload the page to sign in." });
    } else if (!response.ok) {
      const answer = await response.json().catch(() => null) as CommandError | null;
      pending.set(key, { state: "failed", text: answer?.error ?? `Not accepted (${response.status}).`, field: answer?.field ?? null });
    } else if (pending.get(key)?.state === "pending") {
      pendingTimers.set(key, setTimeout(() => {
        if (pending.get(key)?.state === "pending") {
          pending.set(key, { state: "failed", text: "Accepted, but no change has arrived yet." });
          render();
        }
      }, 30_000));
    }
  } catch {
    pending.set(key, { state: "failed", text: "The request did not reach the server." });
  }
  if (pending.get(key)?.state === "failed") settles.delete(key);
  render();
}

// ---- Rendering with form values, focus and scroll kept -----------------------------------------------

type Field = HTMLInputElement | HTMLSelectElement;

function focusSignature(el: Element | null): string | null {
  if (!(el instanceof HTMLElement) || !root.contains(el)) return null;
  const d = el.dataset;
  const formEl = el.closest<HTMLFormElement>("form[data-form]");
  return JSON.stringify([el.tagName, formEl?.dataset.form ?? null, (el as Field).name ?? null, d.act ?? null, d.form ?? null,
    d.target ?? null, d.id ?? null, el.getAttribute("href"), el.getAttribute("type")]);
}

function render(): void {
  // Keep the open form's typed values (the key field too: as a property, never in the markup).
  const oldForm = root.querySelector<HTMLFormElement>("form[data-form]");
  const values = new Map<string, string | boolean>();
  if (oldForm) {
    for (const el of oldForm.querySelectorAll<Field>("input, select")) {
      values.set(el.name, el instanceof HTMLInputElement && el.type === "checkbox" ? el.checked : el.value);
    }
  }
  const active = document.activeElement;
  const signature = focusSignature(active);
  const selection = active instanceof HTMLInputElement && ["text", "password"].includes(active.type)
    ? [active.selectionStart, active.selectionEnd] as const : null;
  const scroll = { x: window.scrollX, y: window.scrollY, audit: root.querySelector(".audit-wrap")?.scrollLeft ?? 0 };

  const model: SettingsModel = {
    view: client.view, state: client.state, connection: client.connection, now: client.serverNow(), clockOffset: client.clockOffset,
    section, form, pending, brand, sample,
  };
  root.innerHTML = renderSettingsPage(model);

  const newForm = root.querySelector<HTMLFormElement>("form[data-form]");
  if (oldForm && newForm && oldForm.dataset.form === newForm.dataset.form) {
    for (const el of newForm.querySelectorAll<Field>("input, select")) {
      if (!values.has(el.name)) continue;
      const v = values.get(el.name)!;
      if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = v as boolean; else el.value = v as string;
    }
  }
  const auditWrap = root.querySelector(".audit-wrap");
  if (auditWrap) auditWrap.scrollLeft = scroll.audit;
  window.scrollTo(scroll.x, scroll.y);
  const text = settingsLiveText(model);
  if (announcer && text !== announced) { announced = text; announcer.textContent = text; }
  if (signature) {
    for (const el of root.querySelectorAll<HTMLElement>("button, a, input, select, [tabindex]")) {
      if (focusSignature(el) !== signature) continue;
      el.focus({ preventScroll: true });
      if (selection && el instanceof HTMLInputElement) el.setSelectionRange(selection[0], selection[1]);
      break;
    }
  }
}

function refreshElapsed(): void {
  const now = client.serverNow();
  for (const el of root.querySelectorAll<HTMLElement>("[data-since]")) el.textContent = span(now - Number(el.dataset.since));
}

// ---- Forms ---------------------------------------------------------------------------------------------

function parseForm(key: string): Form | null {
  const [kind, a, b] = key.split(":");
  if (kind === "key" && a && b) return { kind: "key", connectionId: a, key: b };
  if (kind === "project.add" || kind === "server.add") return { kind };
  if ((kind === "project.edit" || kind === "server.edit") && Number.isInteger(Number(a))) return { kind, id: Number(a) };
  return null;
}

function openForm(next: Form, from: string): void {
  if (form) clearPending(formKey(form));
  form = next;
  opener = from;
  clearPending(formKey(next));
  render();
  root.querySelector<HTMLElement>("form[data-form] input:not([type=hidden]), form[data-form] select")?.focus();
}

function closeForm(): void {
  if (!form) return;
  clearPending(formKey(form));
  form = null;
  render();
  if (opener) root.querySelector<HTMLElement>(`[data-act="open"][data-form="${CSS.escape(opener)}"]`)?.focus();
}

const num = (data: FormData, name: string) => {
  const raw = String(data.get(name) ?? "").trim();
  return raw === "" ? NaN : Number(raw);
};

function submitForm(el: HTMLFormElement): void {
  if (!form || el.dataset.form !== formKey(form) || pending.get(formKey(form))?.state === "pending") return;
  const s = client.state;
  if (!s) return;
  const formId = formKey(form);
  const data = new FormData(el);
  const rules = () => ({
    parallelLimit: num(data, "parallelLimit"), maxFixRounds: num(data, "maxFixRounds"),
    workModel: String(data.get("workModel") ?? ""), reviewModel: String(data.get("reviewModel") ?? ""),
  });
  const slots = () => Object.fromEntries(SLOT_ROLES.map((role) => [role, num(data, `slots.${role}`)])) as Record<SlotRole, number>;
  const f = form;
  switch (f.kind) {
    case "key": {
      const input = el.querySelector<HTMLInputElement>('input[name="value"]')!;
      const value = input.value;
      // The key leaves the page with this post and is kept nowhere (section 6).
      input.value = "";
      if (value === "") { pending.set(formId, { state: "failed", text: "Enter the new key.", field: "value" }); render(); return; }
      void post(formId, { command: "key.replace", connectionId: f.connectionId, key: f.key, value },
        (op) => op.op === "connection.put" && op.connection.id === f.connectionId);
      return;
    }
    case "project.add":
      void post(formId, { command: "project.add", repo: String(data.get("repo") ?? "").trim(), defaultBranch: String(data.get("defaultBranch") ?? "").trim(), rules: rules() },
        (op, before) => op.op === "project.put" && !(before?.projects.some((p) => p.id === op.project.id) ?? false));
      return;
    case "project.edit": {
      const current = s.projects.find((p) => p.id === f.id);
      const next = { defaultBranch: String(data.get("defaultBranch") ?? "").trim(), enabled: data.get("enabled") !== null, rules: rules() };
      if (current && JSON.stringify({ d: current.defaultBranch, e: current.enabled, r: current.rules }) === JSON.stringify({ d: next.defaultBranch, e: next.enabled, r: next.rules })) {
        closeForm();
        return;
      }
      void post(formId, { command: "project.edit", id: f.id, ...next }, (op) => op.op === "project.put" && op.project.id === f.id);
      return;
    }
    case "server.add":
      void post(formId, { command: "server.add", name: String(data.get("name") ?? "").trim(), slots: slots() },
        (op, before) => op.op === "server.put" && !(before?.servers.some((x) => x.id === op.server.id) ?? false));
      return;
    case "server.edit": {
      const current = s.servers.find((x) => x.id === f.id);
      const next = slots();
      if (current && SLOT_ROLES.every((role) => current.slots[role].total === next[role])) { closeForm(); return; }
      void post(formId, { command: "server.edit", id: f.id, slots: next }, (op) => op.op === "server.put" && op.server.id === f.id);
      return;
    }
  }
}

// ---- Events ----------------------------------------------------------------------------------------------

root.addEventListener("click", (event) => {
  const target = (event.target as Element).closest<HTMLElement>("[data-act]");
  if (!target || target.tagName === "FORM" || target.getAttribute("aria-disabled") === "true") {
    if (target?.getAttribute("aria-disabled") === "true") event.preventDefault();
    return;
  }
  const d = target.dataset;
  switch (d.act) {
    case "open": {
      const next = d.form ? parseForm(d.form) : null;
      if (next) openForm(next, d.form!);
      return;
    }
    case "cancel": closeForm(); return;
    case "test": {
      const kind = d.target as "connection" | "project" | "server";
      const id = kind === "connection" ? d.id! : Number(d.id);
      const testId = pendingKey.test(kind, id);
      void post(testId, { command: "test", target: kind, id }, (op) =>
        (kind === "connection" && op.op === "connection.put" && op.connection.id === id)
        || (kind === "project" && op.op === "project.put" && op.project.id === id)
        || (kind === "server" && op.op === "server.put" && op.server.id === id));
      return;
    }
    case "enable": {
      const id = Number(d.id);
      void post(pendingKey.enable(id), { command: "server.set_enabled", id, enabled: d.enabled === "true" },
        (op) => op.op === "server.put" && op.server.id === id);
      return;
    }
  }
});

root.addEventListener("submit", (event) => {
  event.preventDefault();
  submitForm(event.target as HTMLFormElement);
});

root.addEventListener("change", (event) => {
  const target = event.target as HTMLSelectElement;
  if (target.dataset.act === "scenario") location.search = `?scenario=${encodeURIComponent(target.value)}`;
});

window.addEventListener("hashchange", () => {
  const next = sectionFromHash();
  if (next === section) return;
  section = next;
  if (form) { clearPending(formKey(form)); form = null; }
  render();
  root.querySelector<HTMLElement>("#section-title")?.focus();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && form) {
    event.preventDefault();
    closeForm();
  }
});

setInterval(() => client.tick(), 1_000);
setInterval(refreshElapsed, 5_000);
render();
client.start();
