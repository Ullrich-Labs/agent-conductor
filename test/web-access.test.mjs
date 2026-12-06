import assert from "node:assert/strict";
import test from "node:test";
import { assemble as assembleNow } from "./fixtures/now/world.ts";
import { normalWorld as nowWorld, SCENARIOS } from "./fixtures/now/scenarios.ts";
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

test("Now clears the Look again button after acceptance while the cancellation entry stays open", async (t) => {
  const snapshot = assembleNow(SCENARIOS.edges());
  const need = snapshot.needs.find((entry) => entry.kind === "cancel_unclear");
  const path = `/api/needs/${need.id}/decide`;
  const page = mountBrowser(t, { fetch: async (url, options) => {
    if (url !== path) return Response.json(snapshot);
    assert.deepEqual(JSON.parse(options.body), { optionId: "look_again" });
    return new Response(null, { status: 202 });
  } });
  await import("../src/web/main.ts?cancel-look-again");
  await page.settled();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  page.click({ act: "decide", need: String(need.id), option: "look_again" });
  await page.settled();
  assert.ok(page.requests.includes(path));
  const button = page.root.html.match(new RegExp(`data-need="${need.id}" data-option="look_again"[^>]*`))?.[0];
  assert.ok(button);
  assert.doesNotMatch(button, /disabled|aria-busy/);
});

test("Now submits the PR selection carried by the clicked decision", async (t) => {
  const snapshot = assembleNow(SCENARIOS.edges());
  const ready = snapshot.needs.find((entry) => entry.kind === "ready_to_merge");
  const pullRequest = { number: 11, headSha: "a".repeat(40) };
  Object.assign(ready, { kind: "fix_not_published", pullRequest, options: [{
    id: "review_current_head", label: "Review the current head", recommended: true, kind: "decide",
    href: null, needsNote: false, enabled: true,
  }] });
  const path = `/api/needs/${ready.id}/decide`;
  let sent;
  const page = mountBrowser(t, { fetch: async (url, options) => {
    if (url !== path) return Response.json(snapshot);
    sent = JSON.parse(options.body);
    return Response.json({ error: "The pull request changed since you looked. Refresh the card before deciding." }, { status: 409 });
  } });
  await import("../src/web/main.ts?publication-decision");
  await page.settled();
  assert.match(page.root.html, /data-option="review_current_head" data-pull-request="/);
  page.click({ act: "decide", need: String(ready.id), option: "review_current_head", pullRequest: JSON.stringify(pullRequest) });
  await page.settled();
  assert.deepEqual(sent, { optionId: "review_current_head", pullRequest });
  assert.match(page.root.html, /changed since you looked/);
});
