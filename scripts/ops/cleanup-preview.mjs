import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const maxAgeMs = 5 * 60_000;
const branchPrefix = "refs/heads/";
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function commit(value) {
  return typeof value === "string" && objectId.test(value) && !/^0+$/.test(value);
}

function name(value) {
  return typeof value === "string" && value !== "" && !/[\s\p{Cc}]/u.test(value);
}

function absolutePath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0") &&
    posix.normalize(value) === value && (value === "/" || !value.endsWith("/"));
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function uniqueIndex(records, keyFor, validKey) {
  if (!Array.isArray(records)) return null;
  const index = new Map();
  for (const record of records) {
    const identity = keyFor(record);
    if (!validKey(identity) || index.has(identity)) return null;
    index.set(identity, record);
  }
  return index;
}

function branchName(worktree) {
  return worktree.branch?.slice(branchPrefix.length) ?? null;
}

function validWorktree(worktree, branches) {
  const { bare, detached, locked, prunable, head, branch } = worktree;
  if (![bare, detached, locked, prunable].every((flag) => typeof flag === "boolean")) return false;
  if (bare) return head === null && branch === null && !detached;
  if (typeof head !== "string" || !objectId.test(head)) return false;
  if (detached) return branch === null && commit(head);
  if (typeof branch !== "string" || !branch.startsWith(branchPrefix) || !name(branchName(worktree))) return false;
  const tip = branches.get(branchName(worktree))?.head;
  return commit(head) ? head === tip : tip === undefined;
}

function activityBlock(observation, head) {
  if (observation?.head !== head) return "activity_evidence_missing_or_changed";
  if (observation.activity === "active") return "active";
  return observation.activity === "inactive" ? null : "activity_unknown";
}

function ancestryBlock(observation, baseHead) {
  if (observation?.baseHead !== baseHead || typeof observation.isAncestor !== "boolean") {
    return "ancestry_evidence_missing_or_changed";
  }
  return observation.isAncestor ? null : "unmerged";
}

function worktreeBlock(worktree, context) {
  const { branchActivity, configuredPaths, knownPaths, primary, protectedNames, worktreeActivity } = context;
  const branch = branchName(worktree);
  if (worktree.bare || worktree.path === primary) return "primary_worktree";
  if (configuredPaths.has(worktree.path)) return "configured_worktree";
  if (worktree.locked) return "locked";
  if (worktree.path === "/" || worktree.prunable || !commit(worktree.head)) return "worktree_state_unclear";
  if (protectedNames.has(branch)) return "protected_branch";
  if (knownPaths.some((path) => path.startsWith(worktree.path + "/"))) return "contains_known_checkout";

  const observation = worktreeActivity.get(worktree.path);
  if (observation?.branch !== worktree.branch) return "worktree_evidence_missing_or_changed";
  const activity = activityBlock(observation, worktree.head);
  if (activity) return activity;
  if (observation.dirty === true) return "dirty";
  if (observation.dirty !== false) return "cleanliness_unknown";
  return branch === null ? null : activityBlock(branchActivity.get(branch), worktree.head);
}

function branchBlock(branch, context) {
  const { branchActivity, checkedOut, protectedNames } = context;
  if (protectedNames.has(branch.name)) return "protected_branch";
  if (checkedOut.has(branch.name)) return "checked_out";
  return activityBlock(branchActivity.get(branch.name), branch.head);
}

function assess(report, target, reason, ancestry, defaultBranch) {
  const blocked = reason ?? ancestryBlock(ancestry.get(target.head), defaultBranch.head);
  if (blocked) {
    report.withheld.push({ ...target, reason: blocked });
    return;
  }
  report.proposals.push({
    ...target,
    approvalRequired: true,
    evidence: {
      activity: "inactive",
      defaultBranch,
      ancestorOfDefault: true,
      protectionChecked: true,
      ...(target.kind === "worktree" ? { clean: true, locked: false, linked: true } : { checkedOut: false }),
    },
  });
}

export function previewCleanup(inventory, evidence, now = Date.now()) {
  const report = { proposals: [], withheld: [] };
  function refuse(reason) {
    report.withheld.push({ kind: "repository", reason });
    return report;
  }

  const { startedAt, finishedAt, hosts } = inventory ?? {};
  const { host, port, repository, inventoryStartedAt, observedAt, protection } = evidence ?? {};
  if (!name(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !absolutePath(repository)) {
    return refuse("invalid_repository_identity");
  }
  report.repository = { host, port, path: repository };
  if (!timestamp(startedAt) || !timestamp(finishedAt) || startedAt > finishedAt || finishedAt > now ||
      now - startedAt > maxAgeMs) {
    return refuse("inventory_time_missing_or_stale");
  }
  report.inventoryStartedAt = startedAt;
  report.inventoryFinishedAt = finishedAt;
  if (inventoryStartedAt !== startedAt || !timestamp(observedAt) || observedAt < finishedAt || observedAt > now) {
    return refuse("evidence_time_missing_or_mismatched");
  }
  report.evidenceObservedAt = observedAt;

  const hostMatches = Array.isArray(hosts) ? hosts.filter((entry) =>
    typeof entry?.host === "string" && entry.host.toLowerCase() === host.toLowerCase() && entry.port === port) : [];
  if (hostMatches.length !== 1) return refuse("host_missing_or_ambiguous");
  const sample = hostMatches[0];
  const repositories = uniqueIndex(sample.repositories, (entry) => entry?.path, absolutePath);
  const repo = repositories?.get(repository);
  if (!["ok", "partial"].includes(sample.status) || repo?.worktrees?.status !== "ok" || repo.branches?.status !== "ok") {
    return refuse("git_inventory_incomplete");
  }

  const worktrees = uniqueIndex(repo.worktrees.data, (entry) => entry?.path, absolutePath);
  const branches = uniqueIndex(repo.branches.data, (entry) => entry?.name, name);
  const primary = repo.worktrees.data?.[0]?.path;
  if (!worktrees?.has(repository) || !branches || [...branches.values()].some(({ head }) => !commit(head)) ||
      [...worktrees.values()].some((entry) => !validWorktree(entry, branches))) {
    return refuse("git_inventory_ambiguous");
  }

  const { defaultBranch, protectedBranches } = protection ?? {};
  if (protection?.complete !== true || !Array.isArray(protectedBranches) ||
      !protectedBranches.every((branch) => branches.has(branch)) ||
      !name(defaultBranch?.name) || !commit(defaultBranch.head) || branches.get(defaultBranch.name)?.head !== defaultBranch.head) {
    return refuse("protection_or_default_tip_unverified");
  }
  const worktreeActivity = uniqueIndex(evidence.worktrees, (entry) => entry?.path, absolutePath);
  const branchActivity = uniqueIndex(evidence.branches, (entry) => entry?.name, name);
  const ancestry = uniqueIndex(evidence.ancestry, (entry) => entry?.head, commit);
  if (!worktreeActivity || !branchActivity || !ancestry) return refuse("activity_or_ancestry_incomplete_or_ambiguous");

  const knownPaths = [...repositories.keys(), ...worktrees.keys()];
  for (const other of repositories.values()) {
    if (other.worktrees?.status !== "ok" || !Array.isArray(other.worktrees.data)) continue;
    for (const entry of other.worktrees.data) {
      if (absolutePath(entry?.path)) knownPaths.push(entry.path);
    }
  }
  const context = {
    branchActivity, worktreeActivity, knownPaths, primary,
    configuredPaths: new Set(repositories.keys()),
    protectedNames: new Set([defaultBranch.name, ...protectedBranches]),
    checkedOut: new Set([...worktrees.values()].map(branchName)),
  };
  const base = { name: defaultBranch.name, head: defaultBranch.head };
  for (const worktree of worktrees.values()) {
    const target = { kind: "worktree", path: worktree.path, head: worktree.head, branch: worktree.branch };
    assess(report, target, worktreeBlock(worktree, context), ancestry, base);
  }
  for (const branch of branches.values()) {
    const target = { kind: "branch", name: branch.name, head: branch.head };
    assess(report, target, branchBlock(branch, context), ancestry, base);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) {
    console.error("Usage: node scripts/ops/cleanup-preview.mjs <inventory.json> <evidence.json>");
    process.exitCode = 2;
  } else {
    let inputs;
    try {
      inputs = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, "utf8")));
    } catch {
      console.error("Could not read the inventory and evidence JSON files.");
      process.exitCode = 2;
    }
    if (inputs) {
      const report = previewCleanup(...inputs);
      console.log(JSON.stringify(report, null, 2));
      if (report.withheld.some(({ kind }) => kind === "repository")) process.exitCode = 1;
    }
  }
}
