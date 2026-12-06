import assert from "node:assert/strict";
import test from "node:test";
import { assemble as assembleNow } from "./fixtures/now/world.ts";
import { normalWorld as nowWorld } from "./fixtures/now/scenarios.ts";
import { assemble as assembleSettings } from "./fixtures/settings/world.ts";
import { normalWorld as settingsWorld } from "./fixtures/settings/scenarios.ts";
import { formKey } from "../src/web/settings-view.ts";

import { mountBrowser } from "./support/mount-browser.mjs";

function browser(t, first) {
  let snapshot = first;
  const page = mountBrowser(t, { fetch: async () => Response.json(snapshot) });
  return {
    ...page,
    async reload(access) {
      snapshot = { ...snapshot, viewer: { ...snapshot.viewer, access } };
      page.streams.at(-1).onmessage({ data: JSON.stringify({ type: "reload", boot: snapshot.boot }) });
      await page.settled();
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
