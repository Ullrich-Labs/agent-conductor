import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { previewCleanup } from "../scripts/ops/cleanup-preview.mjs";
import { cleanupFixture, physicalCheckout } from "./fixtures/ssh-inventory/cleanup.mjs";

const canRecordApprovals = process.platform === "linux" &&
  existsSync("/proc/self/fdinfo") && existsSync("/proc/self/mountinfo");

function decisions(fixture) {
  const { inventory, evidence, now } = fixture;
  return previewCleanup(inventory, evidence, now);
}

function reasons(report) {
  return Object.fromEntries(report.withheld.map((item) => [item.path ?? item.name ?? item.kind, item.reason]));
}

test("proposes independently provable worktrees and branches with owner approval and evidence", () => {
  const fixture = cleanupFixture();
  const report = decisions(fixture);
  assert.deepEqual(report.repository, { host: fixture.evidence.host, port: 22, path: fixture.evidence.repository });
  assert.deepEqual(report.proposals.map((item) => [item.kind, item.path ?? item.name]), [
    ["worktree", "/data/checkouts/finished"],
    ["worktree", "/data/checkouts/detached"],
    ["branch", "feature/finished"],
  ]);
  for (const item of report.proposals) {
    assert.equal(item.approvalRequired, true);
    assert.equal(item.approvalRequiredFrom, "owner");
    assert.equal(item.evidence.activity, "inactive");
    assert.equal(item.evidence.ancestorOfDefault, true);
    assert.equal(item.evidence.protectionChecked, true);
    assert.deepEqual(item.evidence.defaultBranch, fixture.evidence.protection.defaultBranch);
  }
  assert.equal(report.proposals[0].evidence.clean, true);
  assert.equal(report.proposals[2].evidence.checkedOut, false);
  assert.deepEqual(reasons(report), {
    "/data/sample": "primary_worktree",
    "/data/checkouts/release": "protected_branch",
    main: "protected_branch",
    release: "protected_branch",
    "feature/attached": "checked_out",
    "feature/unmerged": "unmerged",
  });
});

test("protects active, dirty, locked, missing and configured worktrees", () => {
  const cases = [
    ["active", ({ evidence }) => { evidence.worktrees[1].activity = "active"; }],
    ["dirty", ({ evidence }) => { evidence.worktrees[1].dirty = true; }],
    ["locked", ({ repo }) => { repo.worktrees.data[1].locked = true; }],
    ["worktree_state_unclear", ({ repo }) => { repo.worktrees.data[1].prunable = true; }],
    ["cleanliness_unknown", ({ evidence }) => { delete evidence.worktrees[1].dirty; }],
    ["active", ({ evidence }) => { evidence.branches[2].activity = "active"; }],
    ["configured_worktree", ({ sample, repo }) => {
      const worktree = repo.worktrees.data[1];
      sample.repositories.push({ path: worktree.path, worktrees: { status: "ok", data: [worktree] } });
    }],
    ["contains_known_checkout", ({ sample, repo }) => {
      const path = repo.worktrees.data[1].path + "/nested";
      sample.repositories.push({ path, worktrees: { status: "ok", data: [{ path }] } });
      sample.checkoutPaths.data.push(physicalCheckout(path));
    }],
  ];
  for (const [reason, change] of cases) {
    const fixture = cleanupFixture();
    change(fixture);
    const report = decisions(fixture);
    assert.equal(reasons(report)["/data/checkouts/finished"], reason);
    assert.ok(!report.proposals.some(({ path }) => path === "/data/checkouts/finished"));
    assert.ok(report.proposals.some(({ path }) => path === "/data/checkouts/detached"));
  }
});

test("requires worktree paths from every configured repository on the same host", () => {
  const fixture = cleanupFixture();
  const path = "/data/other";
  const proposed = "/data/checkouts/finished";
  const other = { path, worktrees: { status: "timeout" } };
  fixture.sample.repositories.push(other);
  let report = decisions(fixture);
  assert.equal(reasons(report)[proposed], "nested_checkout_inventory_incomplete");
  assert.equal(reasons(report)["/data/checkouts/detached"], "nested_checkout_inventory_incomplete");
  assert.deepEqual(report.proposals.map(({ name }) => name), ["feature/finished"]);

  other.worktrees = { status: "ok", data: [{ path }, { path: "relative" }] };
  report = decisions(fixture);
  assert.equal(reasons(report)[proposed], "nested_checkout_inventory_incomplete");

  other.worktrees.data = [{ path: proposed + "/nested" }];
  report = decisions(fixture);
  assert.equal(reasons(report)[proposed], "contains_known_checkout");
  assert.equal(reasons(report)["/data/checkouts/detached"], "nested_checkout_inventory_incomplete");

  other.worktrees.data.push({ path });
  fixture.sample.checkoutPaths.data.push(physicalCheckout(path), physicalCheckout(proposed + "/nested"));
  report = decisions(fixture);
  assert.equal(reasons(report)[proposed], "contains_known_checkout");
  assert.ok(report.proposals.some(({ path }) => path === "/data/checkouts/detached"));
});

test("withholds cross-repository worktree registrations without consistent independent evidence", () => {
  const cases = [
    ["locked", { locked: true }, false, "worktree_registration_conflict"],
    ["different head", { head: "d".repeat(40) }, false, "worktree_registration_conflict"],
    ["different branch", { branch: "refs/heads/other" }, false, "worktree_registration_conflict"],
    ["prunable", { prunable: true }, false, "worktree_registration_conflict"],
    ["different status", { status: "unknown" }, false, "worktree_registration_conflict"],
    ["real path alias", { locked: true }, true, "worktree_registration_conflict"],
    ["matching Git records", {}, false, "worktree_registration_evidence_incomplete"],
  ];
  for (const [label, changes, alias, reason] of cases) {
    const fixture = cleanupFixture();
    const { repo, sample } = fixture;
    const proposed = repo.worktrees.data[1];
    const otherPath = "/data/other";
    const registrationPath = alias ? "/data/alias" : proposed.path;
    sample.repositories.push({
      path: otherPath,
      worktrees: { status: "ok", data: [{ path: otherPath }, { ...proposed, path: registrationPath, ...changes }] },
    });
    sample.checkoutPaths.data.push(physicalCheckout(otherPath));
    if (alias) {
      const original = sample.checkoutPaths.data.find(({ path }) => path === proposed.path);
      sample.checkoutPaths.data.push({ ...original, path: registrationPath });
    }

    const report = decisions(fixture);
    assert.equal(reasons(report)[proposed.path], reason, label);
    assert.ok(!report.proposals.some(({ path }) => path === proposed.path), label);
    assert.ok(report.proposals.some(({ path }) => path === repo.worktrees.data[2].path), label);
  }
});

test("withholds case aliases, resolved symlinks, bind aliases, and unknown physical containment", () => {
  const proposed = "/data/checkouts/finished";
  const cases = [
    ["case-folded descendant", proposed.toUpperCase() + "/child", {}, "contains_known_checkout"],
    ["resolved symlink", "/data/alias", { realPath: proposed + "/child" }, "contains_known_checkout"],
    ["bind alias", "/data/alias", { mountId: "2", mountRoot: proposed + "/child", mountPoint: "/data/alias" },
      "contains_known_checkout"],
    ["missing real path", "/data/other", { realPath: null }, "worktree_containment_unclear"],
    ["unknown mount boundary", "/data/other", { mountRoot: null }, "worktree_containment_unclear"],
    ["unverified filesystem", "/data/other", { filesystem: "overlay" }, "worktree_containment_unclear"],
  ];
  for (const [label, path, physical, reason] of cases) {
    const fixture = cleanupFixture();
    fixture.sample.repositories.push({ path, worktrees: { status: "ok", data: [{ path }] } });
    fixture.sample.checkoutPaths.data.push(physicalCheckout(path, physical));
    const report = decisions(fixture);
    assert.equal(reasons(report)[proposed], reason, label);
    assert.ok(report.proposals.some(({ name }) => name === "feature/finished"), label);
  }

  const fixture = cleanupFixture();
  fixture.sample.checkoutPaths.data.find(({ path }) => path === proposed).hasSubmounts = true;
  assert.equal(reasons(decisions(fixture))[proposed], "worktree_containment_unclear");
});

test("requires physical evidence for newly observed worktree paths", () => {
  const fixture = cleanupFixture();
  const freshPath = "/data/unverified-checkout";
  fixture.evidence.worktrees.push({ ...fixture.evidence.worktrees[2], path: freshPath });
  assert.equal(reasons(decisions(fixture))["/data/checkouts/finished"], "worktree_containment_unclear");
  fixture.sample.checkoutPaths.data.push(physicalCheckout(freshPath));
  assert.ok(decisions(fixture).proposals.some(({ path }) => path === "/data/checkouts/finished"));
});

test("binds worktree proposals to sampled sibling state and physical evidence", () => {
  const fixture = cleanupFixture();
  const proposed = "/data/checkouts/finished";
  const proposal = () => decisions(fixture).proposals.find(({ path }) => path === proposed);
  const original = proposal();
  fixture.repo.worktrees.data[2].locked = true;
  const changedGit = proposal();
  assert.equal(changedGit.id, original.id);
  assert.notEqual(changedGit.digest, original.digest);
  fixture.sample.checkoutPaths.data.find(({ path }) => path === proposed).inode = "999";
  const changedPhysical = proposal();
  assert.equal(changedPhysical.id, original.id);
  assert.notEqual(changedPhysical.digest, changedGit.digest);
});

test("requires current checkout evidence to agree with an attached worktree", () => {
  for (const [checkedOut, reason] of [[false, "branch_checkout_changed"], [undefined, "branch_checkout_unknown"]]) {
    const fixture = cleanupFixture();
    fixture.evidence.branches.find(({ name }) => name === "feature/attached").checkedOut = checkedOut;
    const report = decisions(fixture);
    assert.equal(reasons(report)["/data/checkouts/finished"], reason);
    assert.ok(!report.proposals.some(({ path }) => path === "/data/checkouts/finished"));
    assert.ok(report.proposals.some(({ path }) => path === "/data/checkouts/detached"));
    assert.ok(report.proposals.some(({ name }) => name === "feature/finished"));
  }
});

test("withholds a branch when fresh worktree status says it became checked out", () => {
  const fixture = cleanupFixture();
  fixture.evidence.worktrees[2].branch = "refs/heads/feature/finished";
  const report = decisions(fixture);
  assert.equal(reasons(report)["/data/checkouts/detached"], "worktree_evidence_missing_or_changed");
  assert.equal(reasons(report)["feature/finished"], "checked_out");
  assert.ok(!report.proposals.some(({ name }) => name === "feature/finished"));
});

test("requires current evidence that a branch stayed free of checkouts", () => {
  for (const [checkedOut, reason] of [[true, "checked_out"], [undefined, "branch_checkout_unknown"]]) {
    const fixture = cleanupFixture();
    fixture.evidence.branches.find(({ name }) => name === "feature/finished").checkedOut = checkedOut;
    const report = decisions(fixture);
    assert.equal(reasons(report)["feature/finished"], reason);
    assert.ok(!report.proposals.some(({ name }) => name === "feature/finished"));
    assert.ok(report.proposals.some(({ path }) => path === "/data/checkouts/finished"));
  }
});

test("withholds candidates with changed, missing or negative evidence", () => {
  const fixture = cleanupFixture();
  fixture.evidence.worktrees[1].branch = "refs/heads/another";
  fixture.evidence.worktrees[2].head = "d".repeat(40);
  fixture.evidence.branches[3].activity = "active";
  let report = decisions(fixture);
  assert.deepEqual(report.proposals, []);
  assert.equal(reasons(report)["/data/checkouts/finished"], "worktree_evidence_missing_or_changed");
  assert.equal(reasons(report)["/data/checkouts/detached"], "activity_evidence_missing_or_changed");
  assert.equal(reasons(report)["feature/finished"], "active");

  const changedBase = cleanupFixture();
  changedBase.evidence.ancestry[0].baseHead = "d".repeat(40);
  report = decisions(changedBase);
  assert.deepEqual(report.proposals, []);
  assert.equal(reasons(report)["feature/finished"], "ancestry_evidence_missing_or_changed");
  assert.equal(reasons(report)["feature/unmerged"], "unmerged");

  const unmerged = cleanupFixture();
  unmerged.evidence.ancestry[0].isAncestor = false;
  assert.equal(reasons(decisions(unmerged))["/data/checkouts/finished"], "unmerged");
  unmerged.evidence.ancestry = [];
  assert.equal(reasons(decisions(unmerged))["/data/checkouts/finished"], "ancestry_evidence_missing_or_changed");
});

test("contains ambiguity to the affected ref and its attached worktree", () => {
  const fixture = cleanupFixture();
  const { repo, evidence } = fixture;
  repo.branches.data.push({ ...repo.branches.data[2], head: "d".repeat(40) });
  evidence.branches.push({ ...evidence.branches[3] });
  repo.branches.data.find(({ name }) => name === "feature/unmerged").head = "invalid";
  const report = decisions(fixture);
  assert.equal(reasons(report)["/data/checkouts/finished"], "branch_ref_ambiguous");
  assert.equal(reasons(report)["feature/attached"], "branch_ref_ambiguous");
  assert.equal(reasons(report)["feature/finished"], "branch_ref_ambiguous");
  assert.equal(reasons(report)["feature/unmerged"], "branch_ref_ambiguous");
  assert.deepEqual(report.proposals.map(({ path }) => path), ["/data/checkouts/detached"]);

  repo.branches.data.push({ ...repo.branches.data[0] });
  assert.deepEqual(decisions(fixture).withheld, [{ kind: "repository", reason: "protection_or_default_tip_unverified" }]);
});

test("declines stale, partial and ambiguous repository inputs", () => {
  const cases = [
    ["inventory_time_missing_or_stale", (fixture) => { fixture.now += 300_000; }],
    ["inventory_time_missing_or_stale", (fixture) => { fixture.now = NaN; }],
    ["inventory_time_missing_or_stale", ({ inventory }) => { delete inventory.startedAt; }],
    ["inventory_time_missing_or_stale", ({ inventory, now }) => { inventory.finishedAt = now + 1; }],
    ["evidence_time_missing_or_mismatched", ({ evidence }) => { evidence.inventoryStartedAt--; }],
    ["evidence_time_missing_or_mismatched", ({ evidence, inventory }) => { evidence.observedAt = inventory.finishedAt - 1; }],
    ["host_missing_or_ambiguous", ({ inventory, sample }) => { inventory.hosts.push(sample); }],
    ["git_inventory_incomplete", ({ repo }) => { repo.worktrees.status = "timeout"; }],
    ["git_inventory_incomplete", ({ repo }) => { repo.branches.status = "output_limit"; }],
    ["git_inventory_ambiguous", ({ repo }) => { repo.worktrees.data[1].head = "d".repeat(40); }],
    ["protection_or_default_tip_unverified", ({ evidence }) => { evidence.protection.complete = false; }],
    ["protection_or_default_tip_unverified", ({ evidence }) => { evidence.protection.defaultBranch.head = "d".repeat(40); }],
    ["protection_or_default_tip_unverified", ({ evidence }) => { evidence.protection.protectedBranches = ["release/*"]; }],
    ["activity_or_ancestry_incomplete_or_ambiguous", ({ evidence }) => { evidence.ancestry.push(evidence.ancestry[0]); }],
  ];
  for (const [reason, change] of cases) {
    const fixture = cleanupFixture();
    change(fixture);
    const report = decisions(fixture);
    assert.deepEqual(report.proposals, []);
    assert.deepEqual(report.withheld, [{ kind: "repository", reason }]);
  }
});

test("standalone entry point reads private snapshots and leaves its inputs untouched", (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "cleanup-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  const serialized = [inventory, evidence].map((data) => JSON.stringify(data));
  files.forEach((file, index) => writeFileSync(file, serialized[index]));

  const result = spawnSync(process.execPath, [entry, ...files], { encoding: "utf8", env: { PATH: "" } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).proposals.length, 3);
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), serialized);

  writeFileSync(files[1], '{"private_input":');
  const failure = spawnSync(process.execPath, [entry, ...files], { encoding: "utf8" });
  assert.equal(failure.status, 2);
  assert.equal(failure.stdout, "");
  assert.doesNotMatch(failure.stderr, /private_input/);
});

test("records explicit owner approvals and reports changed evidence as stale", { skip: !canRecordApprovals }, (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "cleanup-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence, now } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  const savedInventory = JSON.stringify(inventory);
  writeFileSync(files[0], savedInventory);
  writeFileSync(files[1], JSON.stringify(evidence));
  const log = join(dir, "approvals.jsonl");
  const env = { PATH: "", CLEANUP_APPROVAL_LOG: log };
  const who = "Fixture Owner";
  const when = new Date(now).toISOString();
  const invoke = (args = files, environment = env) =>
    spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env: environment });
  const preview = () => {
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const [first, second] = preview().proposals;
  assert.match(first.id, /^[a-f0-9]{64}$/);
  assert.match(first.digest, /^[a-f0-9]{64}$/);
  assert.notEqual(first.id, second.id);
  assert.equal(first.approvalStatus, "pending");
  assert.equal(existsSync(log), false);

  const approve = (id, digest, environment = env, approver = who, approvedAt = when) =>
    invoke(["approve", id, digest, ...files, approver, approvedAt], environment);
  assert.equal(approve(first.id, first.digest, { PATH: "" }).status, 2);
  assert.equal(approve(first.id, first.digest, env, "").status, 2);
  assert.equal(approve(first.id, first.digest, env, who, "yesterday").status, 2);
  assert.equal(approve(first.id, second.digest).status, 1);
  assert.equal(existsSync(log), false);

  let result = approve(first.id, first.digest);
  assert.equal(result.status, 0, result.stderr);
  const firstLine = readFileSync(log, "utf8");
  assert.ok(firstLine.endsWith("\n"));
  const { id, digest, who: recordedWho, when: recordedWhen } = JSON.parse(firstLine);
  assert.deepEqual({ id, digest, who: recordedWho, when: recordedWhen }, { id: first.id, digest: first.digest, who, when });
  assert.equal(preview().proposals[0].approvalStatus, "approved");

  const sibling = evidence.worktrees[2];
  sibling.dirty = true;
  writeFileSync(files[1], JSON.stringify(evidence));
  const changedSibling = preview().proposals.find(({ id }) => id === first.id);
  assert.equal(changedSibling.approvalStatus, "stale");
  assert.notEqual(changedSibling.digest, first.digest);
  sibling.dirty = false;
  writeFileSync(files[1], JSON.stringify(evidence));
  assert.equal(preview().proposals.find(({ id }) => id === first.id).approvalStatus, "approved");

  const child = { ...sibling, path: first.path + "/child", activity: "active", dirty: true };
  evidence.worktrees.push(child);
  writeFileSync(files[1], JSON.stringify(evidence));
  const nested = preview();
  assert.ok(!nested.proposals.some(({ id }) => id === first.id));
  assert.equal(reasons(nested)[first.path], "contains_known_checkout");
  assert.deepEqual(nested.staleApprovals, [{ id: first.id, digest: first.digest }]);
  result = approve(first.id, first.digest);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).approvalResult.status, "stale");
  assert.equal(readFileSync(log, "utf8"), firstLine);
  evidence.worktrees.pop();

  evidence.observedAt++;
  const changedEvidence = JSON.stringify(evidence);
  writeFileSync(files[1], changedEvidence);
  const changed = preview();
  const proposal = changed.proposals[0];
  assert.equal(proposal.id, first.id);
  assert.notEqual(proposal.digest, first.digest);
  assert.equal(proposal.approvalStatus, "stale");
  assert.deepEqual(changed.staleApprovals, [{ id: first.id, digest: first.digest }]);
  result = approve(first.id, first.digest);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).approvalResult.status, "stale");
  assert.equal(readFileSync(log, "utf8"), firstLine);

  result = approve(proposal.id, proposal.digest);
  assert.equal(result.status, 0, result.stderr);
  const appended = readFileSync(log, "utf8");
  assert.ok(appended.startsWith(firstLine));
  assert.equal(appended.trimEnd().split("\n").length, 2);
  assert.equal(preview().proposals[0].approvalStatus, "approved");
  assert.deepEqual([readFileSync(files[0], "utf8"), readFileSync(files[1], "utf8")], [savedInventory, changedEvidence]);

  evidence.worktrees[1].dirty = true;
  writeFileSync(files[1], JSON.stringify(evidence));
  const withheld = preview();
  assert.ok(!withheld.proposals.some(({ id }) => id === first.id));
  assert.deepEqual(withheld.staleApprovals, [{ id: proposal.id, digest: proposal.digest }]);

  const otherInventory = structuredClone(inventory);
  otherInventory.hosts[0].host = "other.example.invalid";
  evidence.host = otherInventory.hosts[0].host;
  writeFileSync(files[0], JSON.stringify(otherInventory));
  writeFileSync(files[1], JSON.stringify(evidence));
  assert.deepEqual(preview().staleApprovals, []);
});

test("writes approvals only to a private ledger outside Git checkouts", (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "cleanup-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence, now } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  [inventory, evidence].forEach((value, index) => writeFileSync(files[index], JSON.stringify(value)));
  const [proposal] = previewCleanup(inventory, evidence, now).proposals;
  const checkout = join(dir, "checkout");
  mkdirSync(join(checkout, ".git"), { recursive: true, mode: 0o700 });
  const linked = join(dir, "linked");
  const linkedSubdir = join(linked, "private");
  mkdirSync(linkedSubdir, { recursive: true, mode: 0o700 });
  writeFileSync(join(linked, ".git"), "gitdir: /fixture/worktree-admin\n");
  const forbidden = join(checkout, "approvals.jsonl");
  const forbiddenNested = join(linkedSubdir, "approvals.jsonl");
  const alias = join(dir, "checkout-link");
  const link = join(dir, "log-link");
  symlinkSync(checkout, alias);
  symlinkSync(forbidden, link);
  for (const log of [forbidden, forbiddenNested, join(alias, "approvals.jsonl"), link, files[0]]) {
    const command = ["approve", proposal.id, proposal.digest, ...files, "Fixture Owner", new Date(now).toISOString()];
    const result = spawnSync(process.execPath, [entry, ...command], {
      encoding: "utf8", env: { PATH: "", CLEANUP_APPROVAL_LOG: log },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /approval log/);
    assert.ok(!result.stderr.includes(dir));
  }
  assert.equal(existsSync(forbidden), false);
  assert.equal(existsSync(forbiddenNested), false);
  assert.equal(readFileSync(files[0], "utf8"), JSON.stringify(inventory));
});

test("requires the approval ledger directory mount to expose a filesystem root", {
  skip: process.platform !== "linux",
}, (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "cleanup-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence, now } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  [inventory, evidence].forEach((value, index) => writeFileSync(files[index], JSON.stringify(value)));
  const [proposal] = previewCleanup(inventory, evidence, now).proposals;
  const approve = ["approve", proposal.id, proposal.digest, ...files, "Fixture Owner", new Date(now).toISOString()];
  const mountPoint = join(dir, "private mount");
  const parent = join(mountPoint, "ledger");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const log = join(parent, "approvals.jsonl");
  const mountRow = (id, root) =>
    id + " 41 0:1 " + root + " " + mountPoint.replaceAll(" ", "\\040") + " rw - tmpfs tmpfs rw\n";

  const root = mountRow(42, "/");
  const bind = mountRow(42, "/checkout/nested") + mountRow(43, "/");
  for (const [description, tables, outcome] of [
    ["bound checkout subdirectory", [bind], "absent"],
    ["mount missing from table", [mountRow(43, "/")], "absent"],
    ["mount table unavailable", [null], "absent"],
    ["mount changes before append", [root, bind], "empty"],
    ["filesystem root", [root], "recorded"],
  ]) {
    // Simulate a mount namespace locally without mounting filesystems or changing privileges.
    const hook = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { openSync, readFileSync } = fs;
      let directory;
      const tables = ${JSON.stringify(tables)};
      fs.openSync = (path, ...args) => {
        const fd = openSync(path, ...args);
        if (path === ${JSON.stringify(parent)}) directory = fd;
        return fd;
      };
      fs.readFileSync = (path, ...args) => {
        if (path === "/proc/self/fdinfo/" + directory) return "mnt_id:\\t42\\n";
        if (path === "/proc/self/mountinfo") {
          const table = tables.length > 1 ? tables.shift() : tables[0];
          if (table === null) throw new Error("Mount information unavailable");
          return table;
        }
        return readFileSync(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(hook), entry, ...approve,
    ], { encoding: "utf8", env: { PATH: "", CLEANUP_APPROVAL_LOG: log } });
    if (outcome === "recorded") {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(readFileSync(log, "utf8")).id, proposal.id);
    } else {
      assert.equal(result.status, 2, description);
      assert.match(result.stderr, /approval log directory mount/);
      if (outcome === "empty") {
        assert.equal(readFileSync(log, "utf8"), "", description);
        rmSync(log);
      } else {
        assert.equal(existsSync(log), false, description);
      }
    }
  }
});

test("refuses approval when directory identity changes after opening the ledger", { skip: !canRecordApprovals }, (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "cleanup-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence, now } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  [inventory, evidence].forEach((value, index) => writeFileSync(files[index], JSON.stringify(value)));
  const [proposal] = previewCleanup(inventory, evidence, now).proposals;
  const approve = ["approve", proposal.id, proposal.digest, ...files, "Fixture Owner", new Date(now).toISOString()];
  const parent = join(dir, "private");
  mkdirSync(parent, { mode: 0o700 });
  const log = join(parent, "approvals.jsonl");
  const hasProcfs = process.platform === "linux" && existsSync("/proc/self/fd");

  // Inject an identity change in the filesystem observations for this fixture only.
  for (const { forceFallback, changed } of [
    { forceFallback: false, changed: false },
    { forceFallback: false, changed: true },
    { forceFallback: true, changed: true },
    { forceFallback: true, changed: false },
  ]) {
    writeFileSync(log, "", { mode: 0o600 });
    const hook = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { basename } from "node:path";
      const { lstatSync, openSync, statSync } = fs;
      let ledgerOpened = false;
      fs.openSync = (path, ...args) => {
        if (typeof path === "string" && basename(path) === "approvals.jsonl") {
          if (path.startsWith("/proc/self/fd/") !== ${hasProcfs && !forceFallback}) {
            throw new Error("Unexpected approval log open route");
          }
          ledgerOpened = true;
        }
        return openSync(path, ...args);
      };
      fs.lstatSync = (path, ...args) => {
        const stat = lstatSync(path, ...args);
        if (${changed} && ledgerOpened && path === ${JSON.stringify(parent)}) {
          stat.ino += typeof stat.ino === "bigint" ? 1n : 1;
        }
        return stat;
      };
      if (${forceFallback}) {
        fs.statSync = (path, ...args) => {
          if (typeof path === "string" && path.startsWith("/proc/self/fd/")) {
            return undefined;
          }
          return statSync(path, ...args);
        };
      }
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(hook), entry, ...approve,
    ], {
      encoding: "utf8", env: { PATH: "", CLEANUP_APPROVAL_LOG: log },
    });
    assert.equal(result.status, changed ? 2 : 0, result.stderr);
    if (changed) assert.equal(readFileSync(log, "utf8"), "");
    else assert.equal(JSON.parse(readFileSync(log, "utf8")).id, proposal.id);
  }
});

test("refuses an approval log under a writable parent or ancestor", (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "cleanup-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence, now } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  [inventory, evidence].forEach((value, index) => writeFileSync(files[index], JSON.stringify(value)));
  const [proposal] = previewCleanup(inventory, evidence, now).proposals;
  const approve = ["approve", proposal.id, proposal.digest, ...files, "Fixture Owner", new Date(now).toISOString()];
  const writable = join(dir, "writable");
  const privateDir = join(writable, "private");
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  chmodSync(writable, 0o777);

  for (const directory of [writable, privateDir]) {
    const log = join(directory, "approvals.jsonl");
    const result = spawnSync(process.execPath, [entry, ...approve], {
      encoding: "utf8", env: { PATH: "", CLEANUP_APPROVAL_LOG: log },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(existsSync(log), false);
  }
});

test("refuses to read or append existing approval logs that have unsafe ownership, permissions or links", {
  skip: !canRecordApprovals,
}, (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "cleanup-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence, now } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  [inventory, evidence].forEach((value, index) => writeFileSync(files[index], JSON.stringify(value)));
  const [proposal] = previewCleanup(inventory, evidence, now).proposals;
  const approve = ["approve", proposal.id, proposal.digest, ...files, "Fixture Owner", new Date(now).toISOString()];
  const invoke = (log, args, nodeOptions = []) => spawnSync(process.execPath, [...nodeOptions, entry, ...args], {
    encoding: "utf8", env: { PATH: "", CLEANUP_APPROVAL_LOG: log },
  });
  const secure = join(dir, "private.jsonl");
  assert.equal(invoke(secure, approve).status, 0);
  const contents = readFileSync(secure, "utf8");
  const writable = join(dir, "group-writable.jsonl");
  writeFileSync(writable, contents);
  chmodSync(writable, 0o664);
  const link = join(dir, "log-link");
  symlinkSync(secure, link);
  const foreign = join(dir, "foreign.jsonl");
  writeFileSync(foreign, contents, { mode: 0o600 });
  const userId = process.geteuid();
  if (userId === 0) chownSync(foreign, 1, process.getegid());
  const simulateForeignOwner = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    const { openSync, fstatSync } = fs;
    let foreignFd;
    fs.openSync = (path, ...args) => {
      const fd = openSync(path, ...args);
      if (typeof path === "string" && basename(path) === "foreign.jsonl") foreignFd = fd;
      return fd;
    };
    fs.fstatSync = (fd, ...args) => {
      const stat = fstatSync(fd, ...args);
      if (fd === foreignFd) stat.uid = 0;
      return stat;
    };
    syncBuiltinESMExports();
  `;
  const foreignOptions = userId === 0 ? [] : ["--import", "data:text/javascript," + encodeURIComponent(simulateForeignOwner)];

  for (const [log, nodeOptions] of [[writable, []], [link, []], [foreign, foreignOptions]]) {
    for (const args of [files, approve]) {
      const result = invoke(log, args, nodeOptions);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /approval log/);
    }
    assert.equal(readFileSync(log, "utf8"), contents);
  }
});
