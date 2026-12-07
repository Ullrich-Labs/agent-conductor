export function cleanupFixture(now = 1_800_000_000_000) {
  const route = { host: "cleanup.example.invalid", port: 22 };
  const repository = "/data/sample";
  const base = "a".repeat(40);
  const merged = "b".repeat(40);
  const unique = "c".repeat(40);
  const linked = (path, branch, head = merged) => ({
    path,
    branch: branch === null ? null : `refs/heads/${branch}`,
    head,
    detached: branch === null,
    bare: false,
    locked: false,
    prunable: false,
  });
  const worktrees = [
    linked(repository, "main", base),
    linked("/data/checkouts/finished", "feature/attached"),
    linked("/data/checkouts/detached", null),
    linked("/data/checkouts/release", "release"),
  ];
  const branches = [
    { name: "main", head: base },
    { name: "release", head: merged },
    { name: "feature/attached", head: merged },
    { name: "feature/finished", head: merged },
    { name: "feature/unmerged", head: unique },
  ];
  const repo = {
    path: repository,
    worktrees: { status: "ok", data: worktrees },
    branches: { status: "ok", data: branches },
  };
  const sample = {
    ...route, status: "partial", containers: { status: "missing_tool" }, repositories: [repo],
  };
  const inventory = { startedAt: now - 3000, finishedAt: now - 2000, hosts: [sample] };
  const evidence = {
    ...route,
    repository,
    inventoryStartedAt: inventory.startedAt,
    observedAt: now - 1000,
    protection: { complete: true, defaultBranch: { ...branches[0] }, protectedBranches: ["release"] },
    worktrees: worktrees.map(({ path, branch, head }) => ({ path, branch, head, activity: "inactive", dirty: false })),
    branches: branches.map((branch) => ({ ...branch, activity: "inactive" })),
    ancestry: [
      { head: merged, baseHead: base, isAncestor: true },
      { head: unique, baseHead: base, isAncestor: false },
    ],
  };
  return { inventory, evidence, now, sample, repo };
}
