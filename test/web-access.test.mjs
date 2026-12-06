import assert from "node:assert/strict";
import test from "node:test";
import { assemble as assembleNow } from "../src/now/sample/world.ts";
import { normalWorld as nowWorld } from "../src/now/sample/scenarios.ts";
import { assemble as assembleSettings } from "../src/settings/sample/world.ts";
import { normalWorld as settingsWorld } from "../src/settings/sample/scenarios.ts";
import { formKey } from "../src/web/settings-view.ts";

class Element {
  constructor(tagName, dataset = {}) {
    this.tagName = tagName;
    this.dataset = dataset;
  }

  closest(selector) { return selector === "[data-drawer]" ? null : this; }
  getAttribute() { return null; }
  focus() {}
}

class Input extends Element {
  constructor(name, type) {
    super("INPUT");
    this.name = name;
    this.type = type;
    this.value = "";
    this.checked = false;
  }
}

class Textarea extends Element {
  constructor(draft, value) {
    super("TEXTAREA", { draft });
    this.value = value;
  }
}

class Form extends Element {
  constructor(id, html) {
    super("FORM", { form: id });
    this.inputs = [...html.matchAll(/<input [^>]+>/g)].map(([tag]) =>
      new Input(/name="([^"]+)"/.exec(tag)?.[1], /type="([^"]+)"/.exec(tag)?.[1] ?? "text"));
    this.selects = [...html.matchAll(/<select [^>]*name="([^"]+)"/g)].map(([, name]) =>
      Object.assign(new Element("SELECT"), { name, value: "", selectedIndex: 0 }));
  }
  querySelectorAll() { return [...this.inputs, ...this.selects]; }
}

function browser(t, first) {
  let snapshot = first;
  const streams = [];
  const events = new Map();
  const root = {
    html: "", form: null, textarea: null,
    addEventListener(name, fn) { events.set(name, fn); },
    set innerHTML(html) {
      this.html = html;
      const form = /<form[^>]+data-form="([^"]+)"[^>]*>(.*?)<\/form>/s.exec(html);
      this.form = form ? new Form(form[1], form[2]) : null;
      const textarea = /<textarea[^>]*data-draft="([^"]+)"[^>]*>(.*?)<\/textarea>/s.exec(html);
      this.textarea = textarea ? new Textarea(textarea[1], textarea[2]) : null;
    },
    querySelector(selector) {
      if (selector === "form[data-form]") return this.form;
      if (selector === "main") return this;
      if (selector.endsWith(" textarea")) return this.textarea;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "form[data-form] input") return this.form?.inputs ?? [];
      if (selector === "form[data-form] select") return this.form?.selects ?? [];
      if (selector === "textarea[data-draft]") return this.textarea ? [this.textarea] : [];
      return [];
    },
  };
  const globals = {
    HTMLElement: Element, HTMLInputElement: Input, HTMLTextAreaElement: Textarea,
    setInterval() {},
    fetch: async () => Response.json(snapshot),
    EventSource: class {
      constructor() { streams.push(this); }
      close() {}
    },
    location: { origin: ["http:", "", "127.0.0.1"].join("/"), hash: "", search: "" },
    document: {
      getElementById: (id) => id === "app" ? root : null,
      querySelector: () => null,
      activeElement: null,
      addEventListener() {},
      body: { classList: { toggle() {} } },
    },
    window: { scrollX: 0, scrollY: 0, scrollTo() {}, addEventListener: (name, fn) => events.set(name, fn) },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return {
    root, settled,
    section(name) {
      globals.location.hash = "#" + name;
      events.get("hashchange")();
    },
    click: (dataset) => events.get("click")({ target: new Element("BUTTON", dataset) }),
    input: (value) => {
      root.textarea.value = value;
      events.get("input")({ target: root.textarea });
    },
    async reload(access) {
      snapshot = { ...snapshot, viewer: { ...snapshot.viewer, access } };
      streams.at(-1).onmessage({ data: JSON.stringify({ type: "reload", boot: snapshot.boot }) });
      await settled();
    },
  };
}

test("Settings clears password and other form fields when snapshot access changes", async (t) => {
  const s = assembleSettings(settingsWorld());
  const page = browser(t, s);
  await import("../src/web/settings-main.ts");
  await page.settled();
  page.click({ act: "open", form: formKey({ kind: "key", connectionId: "github", key: "token" }) });
  page.root.form.inputs.find((field) => field.type === "password").value = "unsent key fixture";
  await page.reload(s.viewer.access);
  assert.equal(page.root.form.inputs.find((field) => field.type === "password").value, "unsent key fixture");
  const keyReload = page.reload("different-access");
  const input = page.root.form.inputs.find((field) => field.type === "password");
  await keyReload;
  assert.equal(input.value, "");
  assert.equal(page.root.form, null);

  page.section("projects");
  page.click({ act: "open", form: "project.add" });
  const form = page.root.form;
  for (const field of form.inputs) { field.value = "unsent input"; field.checked = true; }
  for (const field of form.selects) field.selectedIndex = 1;
  assert.ok(form.inputs.length && form.selects.length);
  const formReload = page.reload("third-access");
  const oldForm = page.root.form;
  await formReload;
  assert.equal(page.root.form, null);
  assert.ok(oldForm.inputs.every((field) => field.value === "" && !field.checked));
  assert.ok(oldForm.selects.every((field) => field.selectedIndex === -1));
});

test("Now clears the decision form and its draft when snapshot access changes", async (t) => {
  const s = assembleNow(nowWorld());
  const page = browser(t, s);
  await import("../src/web/main.ts");
  await page.settled();
  const decision = s.needs.find((n) => n.options.some((o) => o.needsNote));
  const action = { act: "decide", need: String(decision.id), option: "send_back", note: "true" };
  page.click(action);
  assert.ok(page.root.textarea);
  page.input("unsent decision fixture");
  await page.reload(s.viewer.access);
  assert.equal(page.root.textarea.value, "unsent decision fixture");
  const reload = page.reload("different-access");
  const field = page.root.textarea;
  await reload;
  assert.equal(field.value, "");
  assert.equal(page.root.textarea, null);
  page.click(action);
  assert.equal(page.root.textarea.value, "");
});
