import assert from "node:assert/strict";
import { test } from "node:test";

test("both workflow files load and register their workflows", async (t) => {
  const registered = [];
  let weekly;
  const names = ["T3", "Effect", "Schema", "Option", "Schedule"];
  t.after(() => { for (const name of names) delete globalThis[name]; });
  // Only the T3 Code server provides these globals. The files use them while loading to declare payloads and bodies.
  const anything = new Proxy(function () {}, { get: () => anything, apply: () => anything });
  for (const name of names) globalThis[name] = anything;
  globalThis.Schema = { ...Object.fromEntries(["Struct", "Literals", "Array", "NullOr", "optional"].map((name) => [name, (fields) => ({ fields })])) };
  globalThis.Effect = { fn: (body) => body, gen: (body) => body, tryPromise: (operation) => operation };
  globalThis.T3 = {
    every: (interval) => `every ${interval}`,
    daily: (time) => `daily ${time}`,
    workflow: (name, { version, triggers = [] }, body) => {
      registered.push([name, triggers]);
      assert.ok(Number.isInteger(version));
      if (name === "weekly") weekly = body;
    },
    skip: function* (message) { return yield message; },
    step: function* (name, options, effect) { return yield { name, effect }; },
  };
  await import("../workflows/batch.ts");
  await import("../workflows/usage.ts");
  assert.deepEqual(registered, [["ticket", []], ["batch", ["every 5 minutes"]], ["usage", ["daily 06:00"]], ["weekly", ["daily 07:00"]]]);

  const tuesday = weekly({ scheduledAt: "2026-02-10T07:00:00Z" });
  assert.match(tuesday.next().value, /scheduled on Mondays/);
  assert.equal(tuesday.next().done, true);
  for (const input of [{}, { week: "2026-02-02" }, { scheduledAt: "2026-02-09T07:00:00Z" }]) {
    const run = weekly(input);
    assert.equal(run.next().value.name, "facts");
    assert.equal(run.next('{"weekStart":"2026-02-02"}').value.name, "report");
    assert.equal(run.next("{}").value.name, "save");
    assert.equal(run.next().value.name, "page");
    assert.equal(run.next().done, true);
  }
});
