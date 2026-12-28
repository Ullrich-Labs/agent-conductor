import assert from "node:assert/strict";
import { test } from "node:test";

test("both workflow files load and register their workflows", async (t) => {
  const registered = [];
  let weekly;
  let batch;
  let ticket;
  const names = ["T3", "Effect", "Schema", "Option", "Schedule"];
  t.after(() => { for (const name of names) delete globalThis[name]; });
  // Only the T3 Code server provides these globals. The files use them while loading to declare payloads and bodies.
  const anything = new Proxy(function () {}, { get: () => anything, apply: () => anything });
  for (const name of names) globalThis[name] = anything;
  globalThis.Schema = { ...Object.fromEntries(["Struct", "Literals", "Array", "NullOr", "optional"].map((name) => [name, (fields) => ({ fields })])) };
  globalThis.Effect = {
    fn: (body) => body, gen: (body) => body(), tryPromise: (operation) => operation,
    forEach: function* (items, body) { return yield { items, body }; },
  };
  globalThis.Option = { isNone: (answer) => answer === null };
  globalThis.T3 = {
    every: (interval) => `every ${interval}`,
    daily: (time) => `daily ${time}`,
    workflow: (name, { version, triggers = [] }, body) => {
      registered.push([name, triggers]);
      assert.ok(Number.isInteger(version));
      if (name === "weekly") weekly = body;
      if (name === "batch") batch = body;
      if (name === "ticket") ticket = body;
      return body;
    },
    skip: function* (message) { return yield message; },
    step: function* (name, options, effect) { return yield { name, effect }; },
    title: function* (title) { yield title; },
    issues: { list: () => "issues" },
    agent: Object.assign(function* (name, options) { return yield { name, ...options }; },
      { try: function* (name, options) { return yield { name, ...options }; } }),
    ask: function* (name, options) { return yield { name, ...options }; },
    invoke: function* (name, workflow, input) { return yield { name, workflow, input }; },
    within: (_name, _options, effect) => effect,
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

  await t.test("assigns odd-numbered tickets to both setups and keeps the assignment when a batch restarts", () => {
    function dispatch(numbers) {
      const run = batch();
      assert.equal(run.next().value.name, "pick");
      run.next(numbers.map((number) => ({ url: `https://github.com/example/tasks/issues/${number}` })));
      assert.equal(run.next().value.name, "take");
      const planner = run.next().value;
      assert.equal(planner.name, "plan");
      assert.doesNotMatch(planner.brief, /claude-opus|compared/);
      assert.ok(!Object.hasOwn(planner.returns.fields.groups.fields.fields.fields, "setup"));
      const plans = numbers.map((number) => ({
        number, title: "Example ticket", plan: "Make the change", risky: number === 3,
        size: "small", type: "feature", question: null,
      }));
      const answering = run.next({ value: { groups: [plans] } }).value;
      const confirmation = run.next(answering.items.map((item) => answering.body(item).next().value)).value;
      assert.equal(confirmation.name, "start");
      const dispatching = run.next({ value: { choice: "Start" } }).value;
      const group = dispatching.body(dispatching.items[0]);
      const inputs = [];
      for (let result = group.next(); !result.done; result = group.next({ outcome: "completed", value: "merged" })) {
        assert.equal(result.value.workflow, ticket);
        inputs.push(result.value.input);
      }
      assert.deepEqual(confirmation.data.map(({ setup }) => setup),
        inputs.map(({ setup }) => `${setup.model} · ${setup.effort}`));
      return inputs;
    }

    const numbers = Array.from({ length: 40 }, (_, index) => 2 * index + 1);
    const original = dispatch(numbers);
    assert.deepEqual(dispatch(numbers.toReversed()).toReversed(), original);
    for (const effort of ["high", "medium"]) {
      assert.ok(original.filter(({ compared, setup }) => compared && setup.effort === effort).length > 5);
    }
    const risky = original.find(({ risky }) => risky);
    assert.equal(risky.compared, false);
    assert.equal(risky.setup.effort, "high");
    const medium = original.find(({ setup }) => setup.effort === "medium");
    const building = ticket(medium);
    building.next();
    assert.equal(building.next().value.name, "earlier-work");
    const build = building.next("").value;
    assert.equal(build.model.model, medium.setup.model);
    assert.deepEqual(build.model.options, [{ id: "effort", value: "medium" }]);

    const built = (input) => {
      const run = ticket({ ...medium, risky: false, ...input });
      run.next(); run.next(); run.next("");
      return [run, run.next({ value: { folder: "/worktree", summary: "Done" }, thread: "builder" }).value];
    };
    assert.equal(built({ size: "small" })[1].name, "publish-1");
    for (const input of [{ size: "large" }, { size: "small", risky: true }]) {
      const [run, review] = built(input);
      assert.equal(review.name, "review");
      assert.notEqual(review.model.instanceId, build.model.instanceId);
      assert.equal(run.next({ outcome: "completed", value: { findings: [] } }).value.name, "publish-1");
    }
    const [run] = built({ size: "large" });
    const fallback = run.next({ outcome: "failed", reason: "usage limit" }).value;
    assert.equal(fallback.name, "review-by-claude");
    assert.equal(fallback.model.instanceId, "claudeAgent");
    assert.equal(run.next({ value: { findings: ["A real problem"] } }).value.name, "review-fixes");
  });
});
