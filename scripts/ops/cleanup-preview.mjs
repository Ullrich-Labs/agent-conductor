import { createHash } from "node:crypto";
import {
  appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const maxAgeMs = 5 * 60_000;
const branchPrefix = "refs/heads/";
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha256 = /^[a-f0-9]{64}$/;
const physicalFilesystems = new Set(["ext2", "ext3", "ext4", "xfs", "tmpfs"]);
const unverifiedApprovalMount = "Could not verify the approval log directory mount. Use a directory on a Linux mount with filesystem root /.";

function commit(value) {
  return typeof value === "string" && objectId.test(value) && !/^0+$/.test(value);
}

function name(value) {
  return typeof value === "string" && value !== "" && !/[\s\p{Cc}]/u.test(value);
}

function validBranchName(value) {
  if (typeof value !== "string" || value.endsWith(".") || value.includes("..") || value.includes("@{")) {
    return false;
  }
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 32 || code === 127 || "~^:?*[".includes(character) || character === "\\") return false;
  }
  return value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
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

function indexRefs(records) {
  if (!Array.isArray(records)) return null;
  const byName = new Map();
  const ambiguous = new Set();
  for (const record of records) {
    const name = record?.name;
    if (typeof name !== "string" || name === "") return null;
    if (byName.has(name) || !validBranchName(name) || !commit(record.head)) ambiguous.add(name);
    byName.set(name, record);
  }
  return { byName, ambiguous };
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
  if (typeof branch !== "string" || !branch.startsWith(branchPrefix) || branch.length === branchPrefix.length) return false;
  const name = branchName(worktree);
  if (branches.ambiguous.has(name)) return true;
  if (!validBranchName(name)) return false;
  const tip = branches.byName.get(name)?.head;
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

function atOrBelow(path, parent) {
  return path === parent || path.startsWith(parent === "/" ? "/" : parent + "/");
}

function atOrBelowIgnoringCase(path, parent) {
  return atOrBelow(path.toLowerCase(), parent.toLowerCase());
}

function physicalPath(location) {
  const { realPath, device, inode, mountId, mountPoint, mountRoot, filesystem, hasSubmounts } = location;
  if (![realPath, mountPoint, mountRoot].every((path) => absolutePath(path) && !/\P{ASCII}/u.test(path)) ||
      !atOrBelow(realPath, mountPoint) || !physicalFilesystems.has(filesystem) ||
      typeof device !== "string" || !/^\d+:\d+$/.test(device) ||
      ![inode, mountId].every((id) => typeof id === "string" && /^[1-9]\d*$/.test(id)) ||
      typeof hasSubmounts !== "boolean") return null;
  // A bind mount exposes a subtree of the same filesystem at a different namespace path.
  return posix.join(mountRoot, posix.relative(mountPoint, realPath));
}

function containmentBlock(path, { knownPaths, nestedInventoryComplete, checkoutPaths }) {
  const otherPaths = knownPaths.filter((other) => other !== path);
  if (otherPaths.some((other) => atOrBelowIgnoringCase(other, path))) return "contains_known_checkout";
  if (!nestedInventoryComplete) return "nested_checkout_inventory_incomplete";

  const location = checkoutPaths?.get(path);
  const projected = location && physicalPath(location);
  if (!projected) return "worktree_containment_unclear";
  let uncertain = location.hasSubmounts || location.realPath !== path || location.mountRoot !== "/" ||
    location.realPath === location.mountPoint;
  for (const other of otherPaths) {
    const alias = checkoutPaths.get(other);
    const projectedAlias = alias && physicalPath(alias);
    if (!projectedAlias) {
      uncertain = true;
      continue;
    }
    if (atOrBelowIgnoringCase(alias.realPath, location.realPath) ||
        (alias.device === location.device &&
          (alias.inode === location.inode || atOrBelowIgnoringCase(projectedAlias, projected)))) {
      return "contains_known_checkout";
    }
    if (alias.mountId === location.mountId &&
        ["device", "filesystem", "mountPoint", "mountRoot"].some((key) => alias[key] !== location[key])) {
      uncertain = true;
    }
  }
  return uncertain ? "worktree_containment_unclear" : null;
}

function registrationBlock(worktree, { repository, registrations, checkoutPaths }) {
  const realPath = checkoutPaths?.get(worktree.path)?.realPath ?? worktree.path;
  const others = registrations.get(realPath)?.filter((entry) => entry.repository !== repository) ?? [];
  if (others.some(({ worktree: other }) =>
    ["head", "branch", "locked", "prunable", "status", "bare", "detached"].some((key) => other[key] !== worktree[key]))) {
    return "worktree_registration_conflict";
  }
  // The fresh cleanliness and ancestry evidence covers only the selected repository.
  return others.length ? "worktree_registration_evidence_incomplete" : null;
}

function worktreeBlock(worktree, context) {
  const {
    ambiguousRefs, branchActivity, configuredPaths, primary, protectedNames, worktreeActivity,
  } = context;
  const branch = branchName(worktree);
  if (worktree.bare || worktree.path === primary) return "primary_worktree";
  if (configuredPaths.has(worktree.path)) return "configured_worktree";
  if (worktree.locked) return "locked";
  if (worktree.path === "/" || worktree.prunable || !commit(worktree.head)) return "worktree_state_unclear";
  if (protectedNames.has(branch)) return "protected_branch";
  if (ambiguousRefs.has(branch)) return "branch_ref_ambiguous";
  const containment = registrationBlock(worktree, context) ?? containmentBlock(worktree.path, context);
  if (containment) return containment;

  const observation = worktreeActivity.get(worktree.path);
  if (observation?.branch !== worktree.branch) return "worktree_evidence_missing_or_changed";
  const activity = activityBlock(observation, worktree.head);
  if (activity) return activity;
  if (observation.dirty === true) return "dirty";
  if (observation.dirty !== false) return "cleanliness_unknown";
  if (branch === null) return null;
  const branchObservation = branchActivity.get(branch);
  const branchState = activityBlock(branchObservation, worktree.head);
  if (branchState) return branchState;
  if (branchObservation.checkedOut === false) return "branch_checkout_changed";
  return branchObservation.checkedOut === true ? null : "branch_checkout_unknown";
}

function branchBlock(branch, context) {
  const { ambiguousRefs, branchActivity, checkedOut, protectedNames } = context;
  if (protectedNames.has(branch.name)) return "protected_branch";
  if (ambiguousRefs.has(branch.name)) return "branch_ref_ambiguous";
  if (checkedOut.has(branchPrefix + branch.name)) return "checked_out";
  const observation = branchActivity.get(branch.name);
  const activity = activityBlock(observation, branch.head);
  if (activity) return activity;
  if (observation.checkedOut === true) return "checked_out";
  return observation.checkedOut === false ? null : "branch_checkout_unknown";
}

function hash(value) {
  const canonical = JSON.stringify(value, (_key, part) =>
    part && typeof part === "object" && !Array.isArray(part)
      ? Object.fromEntries(Object.keys(part).sort().map((key) => [key, part[key]]))
      : part);
  return createHash("sha256").update(canonical).digest("hex");
}

function repositoryId({ host, port, path }) {
  return hash(["cleanup-repository-v1", host.toLowerCase(), port, path]);
}

function assess(report, target, reason, ancestry, protection, facts) {
  const ancestor = ancestry.get(target.head);
  const { defaultBranch } = protection;
  const blocked = reason ?? ancestryBlock(ancestor, defaultBranch.head);
  if (blocked) {
    report.withheld.push({ ...target, reason: blocked });
    return;
  }
  const { repository, inventoryStartedAt, inventoryFinishedAt, evidenceObservedAt } = report;
  const id = hash(["cleanup-target-v1", repositoryId(repository), target.kind, target.path ?? target.name]);
  report.proposals.push({
    ...target,
    id,
    digest: hash([
      "cleanup-evidence-v2", id, repository, target, inventoryStartedAt, inventoryFinishedAt, evidenceObservedAt,
      protection, ancestor, facts,
    ]),
    approvalRequired: true,
    approvalRequiredFrom: "owner",
    evidence: {
      activity: "inactive",
      defaultBranch: { name: defaultBranch.name, head: defaultBranch.head },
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
  if (!timestamp(now) || !timestamp(startedAt) || !timestamp(finishedAt) || startedAt > finishedAt || finishedAt > now ||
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
  const branches = indexRefs(repo.branches.data);
  const primary = repo.worktrees.data?.[0]?.path;
  if (!worktrees?.has(repository) || !branches ||
      [...worktrees.values()].some((entry) => !validWorktree(entry, branches))) {
    return refuse("git_inventory_ambiguous");
  }

  const { defaultBranch, protectedBranches } = protection ?? {};
  if (protection?.complete !== true || !Array.isArray(protectedBranches) ||
      !protectedBranches.every((branch) => validBranchName(branch) && branches.byName.has(branch)) ||
      !validBranchName(defaultBranch?.name) || !commit(defaultBranch.head) || branches.ambiguous.has(defaultBranch.name) ||
      branches.byName.get(defaultBranch.name)?.head !== defaultBranch.head) {
    return refuse("protection_or_default_tip_unverified");
  }
  const worktreeActivity = uniqueIndex(evidence.worktrees, (entry) => entry?.path, absolutePath);
  const branchActivity = indexRefs(evidence.branches);
  const ancestry = uniqueIndex(evidence.ancestry, (entry) => entry?.head, commit);
  if (!worktreeActivity || !branchActivity || !ancestry) return refuse("activity_or_ancestry_incomplete_or_ambiguous");

  const checkoutPaths = sample.checkoutPaths?.status === "ok"
    ? uniqueIndex(sample.checkoutPaths.data, (entry) => entry?.path, absolutePath)
    : null;
  const knownPaths = new Set([...repositories.keys(), ...worktreeActivity.keys()]);
  const registrations = new Map();
  let nestedInventoryComplete = true;
  for (const other of repositories.values()) {
    const data = other.worktrees?.status === "ok" && other.worktrees.data;
    const paths = uniqueIndex(data, (entry) => entry?.path, absolutePath);
    if (!paths?.has(other.path)) nestedInventoryComplete = false;
    if (!Array.isArray(data)) continue;
    for (const entry of data) {
      if (!absolutePath(entry?.path)) continue;
      knownPaths.add(entry.path);
      const realPath = checkoutPaths?.get(entry.path)?.realPath ?? entry.path;
      if (!registrations.has(realPath)) registrations.set(realPath, []);
      registrations.get(realPath).push({ repository: other.path, worktree: entry });
    }
  }
  const context = {
    ambiguousRefs: new Set([...branches.ambiguous, ...branchActivity.ambiguous]),
    branchActivity: branchActivity.byName, worktreeActivity, knownPaths: [...knownPaths], checkoutPaths,
    nestedInventoryComplete, primary, repository, registrations,
    configuredPaths: new Set(repositories.keys()),
    protectedNames: new Set([defaultBranch.name, ...protectedBranches]),
    checkedOut: new Set([...worktrees.values(), ...worktreeActivity.values()].map(({ branch }) => branch)),
  };
  const gitEvidence = hash([sample.status, repo.worktrees, repo.branches, evidence.worktrees, evidence.branches]);
  const containmentEvidence = hash([
    gitEvidence, [...repositories.values()].map(({ path, worktrees }) => [path, worktrees]), sample.checkoutPaths,
  ]);
  for (const worktree of worktrees.values()) {
    const target = { kind: "worktree", path: worktree.path, head: worktree.head, branch: worktree.branch };
    assess(report, target, worktreeBlock(worktree, context), ancestry, protection, containmentEvidence);
  }
  for (const branch of branches.byName.values()) {
    const target = { kind: "branch", name: branch.name, head: branches.ambiguous.has(branch.name) ? null : branch.head };
    assess(report, target, branchBlock(branch, context), ancestry, protection, gitEvidence);
  }
  return report;
}

function validApprover(who, when) {
  const time = Date.parse(when);
  return typeof who === "string" && who.trim().length > 0 && who.length <= 200 &&
    Number.isFinite(time) && new Date(time).toISOString() === when;
}

function sameDirectory(observed, verified) {
  return observed.isDirectory() && observed.dev === verified.dev && observed.ino === verified.ino;
}

function verifyApprovalDirectory(parent, verified, owner) {
  const chain = [];
  for (let dir = parent; ; dir = dirname(dir)) {
    chain.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  for (const dir of chain) {
    const stat = lstatSync(dir, { bigint: true });
    // A sticky ancestor prevents other users from replacing its trusted child.
    const stickyAncestor = dir !== parent && (stat.mode & 0o1000n) !== 0n;
    if (!stat.isDirectory() || (stat.uid !== 0n && stat.uid !== owner) ||
        ((stat.mode & 0o022n) !== 0n && !stickyAncestor)) {
      throw new Error("Unsafe approval log directory ancestry");
    }
    if (dir === parent && (stat.uid !== owner || !sameDirectory(stat, verified))) {
      throw new Error("Approval log directory changed");
    }
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) {
      throw new Error("Approval log must be outside Git checkouts");
    }
  }
}

function directoryPath(parent, fd, verified) {
  if (process.platform !== "linux") return parent;
  // Node has no openat API. Procfs resolves children relative to the open Linux descriptor.
  const path = `/proc/self/fd/${fd}`;
  const observed = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!observed) return parent;
  if (!sameDirectory(observed, verified)) throw new Error("Approval log directory descriptor mismatch");
  return path;
}

function verifyApprovalMount(parent, fd) {
  // The descriptor identifies the actual mount even when mounts share a path or device.
  if (process.platform === "linux") {
    let mountId;
    let mountinfo;
    try {
      mountId = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").match(/^mnt_id:[ \t]+(\d+)$/m)?.[1];
      mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      throw new Error(unverifiedApprovalMount);
    }
    if (mountId) {
      const matches = mountinfo.split("\n").filter((line) => line.startsWith(mountId + " "));
      if (matches.length === 1) {
        const [, root, point] = matches[0].match(/^\d+ \d+ \d+:\d+ (\S+) (\/\S*) \S+(?: \S+)* - \S+ \S+ \S+$/) ?? [];
        if (root === "/") {
          const mountPoint = point.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
          if (mountPoint === "/" || parent === mountPoint || parent.startsWith(mountPoint + "/")) return;
        }
      }
    }
  }
  throw new Error(unverifiedApprovalMount);
}

function readApprovalLog(fd) {
  const content = readFileSync(fd, "utf8");
  if (content === "") return [];
  if (!content.endsWith("\n")) throw new Error("Incomplete approval log");
  return content.slice(0, -1).split("\n").map((line) => {
    const record = JSON.parse(line);
    if (![record?.id, record?.digest, record?.repositoryId].every((value) =>
      typeof value === "string" && sha256.test(value)) || !validApprover(record.who, record.when)) {
      throw new Error("Invalid approval record");
    }
    return record;
  });
}

function approvals(file, record) {
  if (!absolutePath(file) || file === "/") throw new Error("Invalid approval log path");
  const uid = process.geteuid?.();
  if (uid === undefined || !constants.O_DIRECTORY || !constants.O_NOFOLLOW) {
    throw new Error("Safe approval log open unavailable");
  }
  const owner = BigInt(uid);
  const directory = openSync(dirname(file), constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let fd;
  try {
    const verified = fstatSync(directory, { bigint: true });
    if (!verified.isDirectory() || verified.uid !== owner || (verified.mode & 0o022n) !== 0n) {
      throw new Error("Unsafe approval log directory");
    }
    const parent = realpathSync(dirname(file));
    verifyApprovalDirectory(parent, verified, owner);
    if (record) verifyApprovalMount(parent, directory);
    const path = join(directoryPath(parent, directory, verified), basename(file));
    const flags = record ? constants.O_RDWR | constants.O_APPEND | constants.O_CREAT : constants.O_RDONLY;
    try {
      fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    } catch (error) {
      if (record || error.code !== "ENOENT") throw error;
    }
    verifyApprovalDirectory(parent, verified, owner);
    if (fd === undefined) return [];

    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o022) !== 0) {
      throw new Error("Invalid approval log file");
    }
    const records = readApprovalLog(fd);
    if (record) {
      verifyApprovalMount(parent, directory);
      appendFileSync(fd, JSON.stringify(record) + "\n");
      records.push(record);
    }
    return records;
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } finally {
      closeSync(directory);
    }
  }
}

function applyApprovals(report, records) {
  const scope = report.repository && repositoryId(report.repository);
  const latest = new Map(records.filter((record) => record.repositoryId === scope).map((record) => [record.id, record]));
  const current = new Map(report.proposals.map((proposal) => [proposal.id, proposal.digest]));
  for (const proposal of report.proposals) {
    const record = latest.get(proposal.id);
    proposal.approvalStatus = record ? record.digest === proposal.digest ? "approved" : "stale" : "pending";
  }
  report.staleApprovals = [...latest.values()]
    .filter(({ id, digest }) => current.get(id) !== digest)
    .map(({ id, digest }) => ({ id, digest }));
}

function main(args, log) {
  const approve = args.length === 7 && args[0] === "approve";
  const [id, digest, , , who, when] = args.slice(1);
  if ((!approve && args.length !== 2) ||
      (approve && (!log || !sha256.test(id) || !sha256.test(digest) || !validApprover(who, when)))) {
    console.error("Usage: node scripts/ops/cleanup-preview.mjs <inventory.json> <evidence.json>");
    console.error("       node scripts/ops/cleanup-preview.mjs approve <id> <digest> <inventory.json> <evidence.json> <who> <when>");
    console.error("Approval requires CLEANUP_APPROVAL_LOG and a UTC timestamp in ISO format with milliseconds.");
    return 2;
  }

  let inputs;
  try {
    const [inventory, evidence] = approve ? args.slice(3) : args;
    inputs = [inventory, evidence].map((file) => JSON.parse(readFileSync(file, "utf8")));
  } catch {
    console.error("Could not read the inventory and evidence JSON files.");
    return 2;
  }
  const now = Date.now();
  const report = previewCleanup(...inputs, now);
  let record;
  if (approve) {
    const proposal = report.proposals.find((item) => item.id === id);
    if (proposal?.digest === digest) {
      const approvedAt = Date.parse(when);
      if (approvedAt < report.evidenceObservedAt || approvedAt > now) {
        console.error("Approval time must be between the evidence observation and the current time.");
        return 2;
      }
      record = { id, digest, who, when, repositoryId: repositoryId(report.repository) };
    }
    report.approvalResult = { id, status: record ? "recorded" : "stale" };
  }
  try {
    applyApprovals(report, log ? approvals(log, record) : []);
  } catch (error) {
    console.error(error.message === unverifiedApprovalMount ? unverifiedApprovalMount :
      "Could not read or append the approval log. Use a private regular file outside Git checkouts.");
    return 2;
  }
  console.log(JSON.stringify(report, null, 2));
  return (approve && !record) || report.withheld.some(({ kind }) => kind === "repository") ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.env.CLEANUP_APPROVAL_LOG);
}
