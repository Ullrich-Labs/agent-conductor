import assert from "node:assert/strict";
import { test } from "node:test";

test("both workflow files load and register their workflows", async (t) => {
  const registered = [];
  const names = ["T3", "Effect", "Schema", "Option", "Schedule"];
  t.after(() => { for (const name of names) delete globalThis[name]; });
  // Only the T3 Code server provides these globals. The files use them while loading to declare payloads and bodies.
  const anything = new Proxy(function () {}, { get: () => anything, apply: () => anything });
  for (const name of names) globalThis[name] = anything;
  globalThis.Schema = { ...Object.fromEntries(["Struct", "Literals", "Array", "NullOr"].map((name) => [name, (fields) => ({ fields })])) };
  globalThis.T3 = {
    every: (interval) => `every ${interval}`,
    daily: (time) => `daily ${time}`,
    workflow: (name, { version, triggers = [] }) => { registered.push([name, triggers]); assert.ok(Number.isInteger(version)); },
  };
  await import("../workflows/batch.ts");
  await import("../workflows/usage.ts");
  assert.deepEqual(registered, [["ticket", []], ["batch", ["every 5 minutes"]], ["usage", ["daily 06:00"]]]);
});
