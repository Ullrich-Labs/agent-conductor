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
  const effect = (value) => ({ ...value, pipe: () => effect(value), [Symbol.iterator]: function* () { return yield value; } });
  globalThis.Effect = {
    fn: (body) => body, gen: (body) => Object.assign(body(), { pipe: () => {} }), tryPromise: effect, catch: () => {}, as: () => {}, succeed: effect,
    forEach: function* (items, body) { return yield { items, body }; },
  };
  globalThis.Option = { isNone: (answer) => answer === null, isSome: (answer) => answer !== null };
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
    step: Object.assign(function* (name, options, effect) { return yield { name, effect }; },
      { try: function* (name, options, effect) { return yield { name, effect }; } }),
    title: function* (title) { yield title; },
    stop: function* (reason) { return yield { stopped: reason }; },
    sleep: function* (name) { return yield { name }; },
    pullRequests: { wait: function* (name) { return yield { name }; } },
    issues: { list: ({ project }) => effect({ project }) },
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
      run.next({ problems: [], found: { project: "/tasks", check: "make check", beforePush: null, gate: null,
        issues: numbers.map((number) => ({ url: `https://github.com/example/tasks/issues/${number}` })) } });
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

  await t.test("serves the listed projects and reports the ones it cannot read", () => {
    const run = batch();
    const picking = run.next().value.effect;
    picking.next();
    assert.equal(picking.next([{ project: "/no-check" }, { project: "/idle", check: "x" }, { project: "/busy", check: "make check" }]).value.project, "/idle");
    assert.equal(picking.next([]).value.project, "/busy");
    const { found, problems } = picking.next([{ url: "https://github.com/example/busy/issues/1" }]).value;
    assert.deepEqual([found.project, found.check, found.beforePush, found.gate], ["/busy", "make check", null, null]);
    assert.equal(problems.length, 1);
    assert.match(run.next({ found: null, problems: ["/gone: no such folder"] }).value.stopped, /no such folder/);
  });

  await t.test("merges with and without a merge queue, and only with the current main", () => {
    // Runs a small ticket. The answers are what GitHub reports at each step.
    function steps(answers, project = {}) {
      const run = ticket({ number: 1, title: "Example", plan: "", risky: false, size: "small", repository: "example/tasks",
        project: "/tasks", check: "make check", beforePush: null, setup: { model: "m", effort: "e" }, ...project });
      const seen = [];
      for (let result = run.next(); !result.done;) {
        const { name, stopped } = result.value;
        if (stopped) return [...seen, `stopped: ${stopped}`];
        if (name) seen.push(name);
        const [, answer] = answers.find(([prefix]) => name?.startsWith(prefix)) ?? [];
        result = run.next(Array.isArray(answer) ? answer.shift() : answer ?? { value: { folder: "/worktree", summary: "Done" }, thread: "builder" });
      }
      return seen.filter((name) => /^(publish|gate|merge-|repair|stuck)/.test(name));
    }
    const checks = (state) => ["checks-", { value: { state: "open", checks: state } }];
    const merged = ["merged-", { value: { state: "merged" } }];
    const accepted = ["merge-", ""];
    for (const kind of ["queue", "direct"]) {
      assert.deepEqual(steps([checks("passing"), ["queue-", `${kind} id SQUASH`], accepted, merged]), ["publish-1", "merge-1"]);
    }
    assert.deepEqual(steps([checks("passing"), ["queue-", "direct id SQUASH"], ["merge-", ["behind", "behind", ""]], merged]),
      ["publish-1", "merge-1", "publish-2", "merge-2", "publish-3", "merge-3"]);
    assert.deepEqual(steps([checks("passing"), ["queue-", ["conflict", "direct id SQUASH"]], accepted, merged]),
      ["publish-1", "repair-1", "publish-2", "merge-2"]);
    assert.match(steps([checks("none"), ["queue-", "direct id SQUASH"]]).at(-1), /ran no checks/);

    // A project with its own gate: no GitHub checks, and only the checked commit reaches main.
    const own = { gate: "make gate" };
    const passed = { outcome: "done", value: "commit" };
    const failed = { outcome: "failed", reason: "a test failed" };
    assert.deepEqual(steps([["gate-", passed], accepted], own), ["publish-1", "gate-1", "merge-1"]);
    assert.deepEqual(steps([["gate-", passed], ["merge-", ["behind", ""]]], own),
      ["publish-1", "gate-1", "merge-1", "publish-2", "gate-2", "merge-2"]);
    assert.deepEqual(steps([["gate-", [failed, passed]], accepted], own), ["publish-1", "gate-1", "repair-1", "publish-2", "gate-2", "merge-2"]);
    assert.match(steps([["gate-", failed], ["stuck-", null]], own).at(-1), /checks fail/);
    assert.match(steps([["gate-", passed], ["merge-", "protected"], ["stuck-", null]], own).at(-1), /not merged/);
  });
});
