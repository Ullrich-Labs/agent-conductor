# Cleanup proposal preview

The preview reads a [saved SSH inventory](ssh-inventory.md) or a synthetic snapshot of the same
shape, plus an evidence file for one repository. It writes a JSON report to stdout. Keep the inputs
and report outside the checkout because they can contain private hostnames, paths and branch names.
Both modes operate locally on saved inputs. Approval only appends a record to a private file.
Cleanup execution is a separate future step.

```sh
node scripts/ops/cleanup-preview.mjs /path/to/inventory.json /path/to/evidence.json
```

Exit code 0 means the preview evaluated the repository. The report may have zero proposals. Exit
code 1 means it withheld the whole repository, with a reason in `withheld`. Exit code 2 means the
arguments, inputs, or approval log need correction.

## Evidence file

Supply trusted observations collected after the inventory. All times are UTC milliseconds. The oldest
part of the snapshot must be at most five minutes old when previewed.

| Field | Required evidence |
|---|---|
| `host`, `port`, `repository` | Host and port from the inventory, and the exact absolute checkout path. |
| `inventoryStartedAt`, `observedAt` | Copy the inventory's `startedAt`. Set `observedAt` to the earliest observation used for the evidence. It must be at or after the inventory's `finishedAt` and at or before preview time. |
| `protection` | `complete: true` attests that all applicable protection rules were checked. `protectedBranches` lists the exact sampled local branch names those rules protect. Resolve patterns before supplying the list. `defaultBranch: { name, head }` gives the current authoritative default branch and its exact tip. The sampled local default branch must match it. |
| `worktrees` | One row per evaluated worktree, plus every other checkout discovered while gathering fresh evidence on the host. Supply `path`, `head`, and the full `branch` ref or `null` for detached HEAD. `activity` is `active`, `inactive`, or `unknown`. `dirty: false` requires a complete inspection of local changes and files, including untracked or ignored content and submodule work. Treat any local content whose safety is uncertain as unknown. |
| `branches` | One row per evaluated branch, with its short `name`, `head`, and `activity`. Set `checkedOut` from a fresh, complete Git worktree list for that repository. A branch proposal requires `false`. An attached worktree proposal requires `true` and matching inactive evidence for the branch and worktree. |
| `ancestry` | One row per evaluated commit, with `head`, `baseHead`, and `isAncestor`. A positive result proves that exact head is reachable from the exact default-branch tip supplied above. An equivalent patch or a merged pull request alone leaves ancestry unproven. |

Use `inactive` only when the responsible sources establish there is no ongoing or paused work for
that item, including open runs or leases, manual work, and unfinished Git operations. Silence from
a worker or an empty subset of the available activity records leaves activity unknown.

A [synthetic fixture](../../test/fixtures/ssh-inventory/cleanup.mjs) shows both input shapes. The
report gives one blocking reason per withheld item. It excludes primary and configured checkouts,
known nested checkouts, locked or missing worktrees, checked-out branches, and default or protected
branches. Before proposing a worktree, the preview checks all worktree paths from the host inventory
and the fresh evidence, including worktrees from other configured repositories. It compares paths
without regard to case, resolves symlink aliases through the recorded real paths, and compares
locations within the underlying filesystem to detect bind aliases. Missing lists or physical
evidence, unsupported filesystems or non-ASCII physical paths, and ambiguous mount boundaries
withhold affected worktree proposals. A new path in the evidence may require a fresh inventory.
Conflicting registrations at the same path or resolved path withhold the affected worktree. Matching
registrations also require independent cleanliness and merge evidence for every registering
repository. The current evidence file covers one repository, so shared registrations are withheld.
Independently verified branch proposals can still qualify. An ambiguous named ref blocks that ref
and its attached worktrees. The repository is withheld if the default branch cannot be verified.

## Record owner approval

Every proposal includes an `id` for the target and a SHA-256 `digest` of the qualifying evidence.
The ID identifies the host, port, repository, and worktree path or branch name. The digest covers
that identity, the branch and commit, the inventory and observation times, and the evidence used
to qualify the item. Worktree digests include the host's sampled worktree lists, physical path and
mount evidence, and all fresh sibling and nested worktree observations. A sibling change can
invalidate an approval even if the target still qualifies. Use the ID and digest the owner reviewed.

Set `CLEANUP_APPROVAL_LOG` to an absolute path in a private directory outside Git checkouts.
The parent directory must exist, belong to the effective user, and have no group or other write
access. Every resolved ancestor must belong to root or the effective user and have no group or
other write access. A sticky ancestor such as `/tmp` may be writable because the next entry must
also belong to a trusted owner. A `.git` marker in the resolved directory or any ancestor blocks
access.

Recording an approval requires Linux mount information in procfs. The command checks the open
directory's mount in `/proc/self/mountinfo` before creating the log and again before appending.
It refuses writes if the mount cannot be verified or its filesystem root differs from `/`.
This blocks bind mounts of checkout subdirectories, where the checkout's `.git` marker may
be hidden from the ledger path.

The log must be a regular file owned by the effective user, with one link and no group or other
write access. A new log is created with mode `0600`. The command refuses symlinks in place of the
parent directory or log file. On Linux with procfs, the log opens relative to the verified directory
descriptor. Elsewhere, the command uses the verified canonical path when safe directory and file
opens are supported. Both routes recheck the directory identity before reading or appending. Use
the same log for preview and approval to see approval statuses.

```sh
export CLEANUP_APPROVAL_LOG=/path/to/private/cleanup-approvals.jsonl
node scripts/ops/cleanup-preview.mjs /path/to/inventory.json /path/to/evidence.json
node scripts/ops/cleanup-preview.mjs approve "$ID" "$DIGEST" \
  /path/to/inventory.json /path/to/evidence.json "$OWNER" "$APPROVED_AT"
```

Supply the owner's identity in `OWNER` and the approval time in `APPROVED_AT` using UTC ISO 8601
with milliseconds. The approval time must be at or after the evidence observation and at or before
the current time. The tool records these operator-supplied values. It does not authenticate the
owner.

The command reruns the preview and appends one JSON line with the ID, digest, owner, approval time,
and repository ID only if the proposal still qualifies with the exact digest. A stale or missing
proposal exits with code 1 and reports `approvalResult.status: "stale"` without appending.
The preview reports each proposal as `pending`, `approved`, or `stale` based on the latest entry
for its ID. `staleApprovals` also lists the latest entries for items that no longer qualify.
Refreshing the observation time changes the digest and requires a new approval. The log keeps
prior entries for audit.

## Before a future execution

Any future executor must obtain fresh evidence and revalidate canonical repository and worktree
identities, the current head and default tip, ancestry, activity, complete checkout state, file
and submodule state, locks, and protection rules. Coordinate with workers and other writers so a
state change between revalidation and action cannot bypass those protections. Changed or uncertain
facts require a fresh preview and approval. Container proposals are also future work.

`npm run check` verifies the preview with synthetic inventory and evidence.
