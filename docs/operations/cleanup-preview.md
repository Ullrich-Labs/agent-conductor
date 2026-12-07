# Cleanup proposal preview

The preview reads a [saved SSH inventory](ssh-inventory.md) or a synthetic snapshot of the same
shape, plus an evidence file for one repository. It writes a JSON report to stdout. Keep the inputs
and report outside the checkout because they can contain private hostnames, paths and branch names.

```sh
node scripts/ops/cleanup-preview.mjs /path/to/inventory.json /path/to/evidence.json
```

Exit code 0 means the preview evaluated the repository. The report may have zero proposals. Exit
code 1 means it withheld the whole repository, with a reason in `withheld`. Exit code 2 means the
command arguments or input files could not be read.

## Evidence file

Supply trusted observations collected after the inventory. All times are UTC milliseconds. The oldest
part of the snapshot must be at most five minutes old when previewed.

| Field | Required evidence |
|---|---|
| `host`, `port`, `repository` | Host and port from the inventory, and the exact absolute checkout path. |
| `inventoryStartedAt`, `observedAt` | Copy the inventory's `startedAt`. Set `observedAt` to the earliest observation used for the evidence. It must be at or after the inventory's `finishedAt` and at or before preview time. |
| `protection` | `complete: true` attests that all applicable protection rules were checked. `protectedBranches` lists the exact sampled local branch names those rules protect. Resolve patterns before supplying the list. `defaultBranch: { name, head }` gives the current authoritative default branch and its exact tip. The sampled local default branch must match it. |
| `worktrees` | One row per evaluated worktree, with `path`, `head`, and the full `branch` ref or `null` for detached HEAD. `activity` is `active`, `inactive`, or `unknown`. `dirty: false` requires a complete inspection of local changes and files, including untracked or ignored content and submodule work. Treat any local content whose safety is uncertain as unknown. |
| `branches` | One row per evaluated branch, with its short `name`, `head`, and `activity`. An attached worktree also needs matching inactive evidence for its branch. |
| `ancestry` | One row per evaluated commit, with `head`, `baseHead`, and `isAncestor`. A positive result proves that exact head is reachable from the exact default-branch tip supplied above. An equivalent patch or a merged pull request alone leaves ancestry unproven. |

Use `inactive` only when the responsible sources establish there is no ongoing or paused work for
that item, including open runs or leases, manual work, and unfinished Git operations. Silence from
a worker or an empty subset of the available activity records leaves activity unknown.

A [synthetic fixture](../../test/fixtures/ssh-inventory/cleanup.mjs) shows both input shapes. Each
proposal identifies the exact item and commit, explains the evidence, and sets
`approvalRequired: true`. The report separately gives one blocking reason for each withheld item.
Primary and configured checkouts, known nested checkouts, locked or missing worktrees, checked-out
branches, and default or protected branches stay out of the proposals. A branch stays withheld
while checked out even if the same preview proposes its worktree. Failed Git probes, contradictory
identities, and stale or missing evidence also prevent a proposal. Missing disk or Docker data can
coexist with a complete Git inventory for the selected repository.

## Before a future execution

The report establishes which items qualify under the supplied observations. It depends on the
accuracy of those observations. An execution mechanism must bind explicit owner approval to an
exact host, repository, path or ref, and commit. It must then obtain fresh evidence and revalidate
the canonical repository and worktree identities, current head and default tip, ancestry, activity,
complete checkout state, file and submodule state, locks, and protection rules. Coordinate with
workers and other writers so a state change between revalidation and action cannot bypass the
protections. Changes to the facts that qualified an item, or uncertainty about those facts, require
a fresh preview and approval. Approval handling, execution, and container proposals are future work.

Verify the preview with `node --test test/cleanup-preview.test.mjs test/ssh-inventory.test.mjs`.
