import assert from "node:assert/strict";
import test from "node:test";
import { createPollingQueueChecks } from "../src/pipeline/github-queue-feed.ts";
import { GitHubDispatchCancelled, GitHubHttp, SINGLE_SEND, type WithBearer } from "../src/task-source/github-http.ts";
import { openDatabase } from "../src/db/connection.ts";
import { claimEnqueue, settlePreparation } from "../src/db/production-queue.ts";
import { reserveQueuePublicId } from "../src/db/queue-public-correlation.ts";
import { queuePublisher } from "../src/pipeline/github-queue-publisher.ts";
import { GitHubRepository } from "../src/pipeline/github-admission.ts";

const repositoryId = 1357;
const repoPath = `/repositories/${repositoryId}`;
const target = { pr_number: 7, head_sha: "a".repeat(40), base_sha: "b".repeat(40), target_branch: "main" };
const candidate = { ...target, candidate_sha: "c".repeat(40) };
const branch = target.target_branch;
const signal = new AbortController().signal;
const pull = {
  id: "PR_example", number: target.pr_number, headRefOid: target.head_sha, baseRefOid: target.base_sha,
  baseRefName: branch, state: "OPEN", mergeStateStatus: "CLEAN",
};

function fixture() {
  const repository = {
    id: repositoryId,
    node_id: "R_example",
  };
  const entry = {
    id: "MQE_example", position: 1, state: "AWAITING_CHECKS", pullRequest: { ...pull },
    baseCommit: { oid: target.base_sha }, headCommit: { oid: candidate.candidate_sha },
  };
  const nodes = [entry];
  const entries = { nodes, totalCount: 1, pageInfo: { hasNextPage: false } };
  const configuration = { mergingStrategy: "ALLGREEN", mergeMethod: "MERGE", maximumEntriesToMerge: 1, minimumEntriesToMerge: 1 };
  const node = {
    id: repository.node_id, databaseId: repositoryId, pullRequest: { ...pull },
    mergeQueue: { configuration, entries },
  };
  const commit = { sha: candidate.candidate_sha, parents: [{ sha: target.base_sha }, { sha: target.head_sha }] };
  const graph: { data: { node: typeof node }; errors?: unknown } = { data: { node } };
  const paths: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { origin, pathname } = new URL(String(url));
    assert.equal(origin, "https://api.github.com");
    paths.push(pathname);
    switch (pathname) {
      case repoPath: return Response.json(repository);
      case "/graphql": {
        const { variables, query } = JSON.parse(String(init?.body));
        assert.deepEqual(variables, { repository: repository.node_id, branch, number: target.pr_number });
        const selection = query.replace(/\s+/g, " ");
        for (const required of [
          "... on Repository { id databaseId",
          "pullRequest(number: $number) { id number headRefOid baseRefOid baseRefName state mergeStateStatus }",
          "configuration { mergingStrategy mergeMethod maximumEntriesToMerge minimumEntriesToMerge }",
          "entries(first: 2) { totalCount pageInfo { hasNextPage } nodes { id state position",
          "baseCommit { oid } headCommit { oid }",
          "pullRequest { id number headRefOid baseRefOid baseRefName state }",
        ]) assert.ok(selection.includes(required), required);
        return Response.json(graph);
      }
      case `${repoPath}/git/commits/${candidate.candidate_sha}`: return Response.json(commit);
      default: throw new Error("Unexpected fixture request");
    }
  };
  const checks = createPollingQueueChecks(new GitHubHttp("fixture", { fetch }), {
    repositoryId, branch,
  });
  const poll = (tuple = target, nodeId = pull.id) => checks.poll(tuple, signal, { nodeId });
  return { poll, repository, entry, node, graph, entries, configuration, commit, paths };
}

test("queue feed reports only a candidate bound to the pinned repository, current pull and exact parents", async () => {
  const f = fixture();
  assert.deepEqual((await f.poll())?.group?.candidate, candidate);
  assert.equal(await f.poll({ ...target, target_branch: "other" }), undefined);
  assert.equal(f.paths.length, 3);
  assert.equal(await f.poll(target, "PR_other"), undefined);
});

const rejectedFeed: Record<string, (f: ReturnType<typeof fixture>) => void> = {
  "REST repository mismatch": (f) => { f.repository.id++; },
  "GraphQL repository ID mismatch": (f) => { f.node.databaseId++; },
  "GraphQL repository node mismatch": (f) => { f.node.id = "R_other"; },
  "GraphQL partial data": (f) => { f.graph.errors = [{ message: "partial response" }]; },
  "changed pull tuple": (f) => { f.node.pullRequest.headRefOid = "d".repeat(40); },
  "different queued pull": (f) => { f.entry.pullRequest.id = "PR_other"; },
  "wrong queued base": (f) => { f.entry.baseCommit.oid = target.head_sha; },
  "incomplete queue": (f) => { f.entries.pageInfo.hasNextPage = true; },
  "inconsistent queue total": (f) => { f.entries.totalCount++; },
  "more than one entry": (f) => { f.entries.totalCount++; f.entries.nodes.push({ ...f.entry }); },
  "queue allows groups of multiple PRs": (f) => { f.configuration.maximumEntriesToMerge++; },
  "queue uses a different merge method": (f) => { f.configuration.mergeMethod = "SQUASH"; },
  "queue can merge with failed checks": (f) => { f.configuration.mergingStrategy = "HEADGREEN"; },
  "entry is unmergeable": (f) => { f.entry.state = "UNMERGEABLE"; },
  "entry is not at the front": (f) => { f.entry.position = 2; },
  "commit does not have exactly the expected parents": (f) => { f.commit.parents.reverse(); },
  "queue commit with an unreviewed second parent": (f) => { f.commit.parents[1]!.sha = "d".repeat(40); },
  "commit identity mismatch": (f) => { f.commit.sha = target.head_sha; },
};
for (const [name, alter] of Object.entries(rejectedFeed)) {
  test(`queue feed refuses ${name}`, async () => {
    const f = fixture();
    alter(f);
    assert.equal((await f.poll())?.group, undefined);
  });
}

test("enqueue claim is committed once per repository and is never reused after settlement", () => {
  const conn = openDatabase(":memory:");
  try {
    const scope = { repo: "example/tasks", repositoryId, appId: 123, installationId: 456, checkName: "Full gate" };
    const first = reserveQueuePublicId(conn, repositoryId, "enqueue", "first");
    const second = reserveQueuePublicId(conn, repositoryId, "enqueue", "second");
    conn.exec("BEGIN");
    assert.equal(claimEnqueue(conn, scope, first, target, pull.id), false);
    conn.exec("ROLLBACK");
    assert.equal(claimEnqueue(conn, scope, first, target, pull.id), true);
    assert.equal(claimEnqueue(conn, { ...scope, repo: "example/renamed" }, second, target, pull.id), false);
    settlePreparation(conn, first);
    assert.equal(claimEnqueue(conn, scope, first, target, pull.id), false);
    assert.equal(claimEnqueue(conn, scope, second, target, pull.id), true);
  } finally {
    conn.close();
  }
});

function publisherFixture(t: import("node:test").TestContext) {
  const conn = openDatabase(":memory:");
  t.after(() => conn.close());
  const appId = 123;
  const checkName = "Full gate";
  const actions = ["check (22)", "check (24)"];
  let attempts = 0;
  let posts = 0;
  let listed: Record<string, unknown>[] = [];
  let receipt: Record<string, unknown> | undefined;
  let page: "check" | "rule" | undefined;
  const urlPage = { link: '<https://api.github.com/next>; rel="next"' };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname.endsWith("/rules/branches/main")) {
      return Response.json([{ type: "merge_queue" }, { type: "required_status_checks",
        parameters: { required_status_checks: [checkName, ...actions].map((context) => ({ context, integration_id: appId })) },
      }], { headers: page === "rule" ? urlPage : {} });
    }
    if (init?.method === "POST") {
      posts++;
      receipt = { ...JSON.parse(String(init.body)), app: { id: appId } };
      return Response.json(receipt, { status: 201 });
    }
    return Response.json({ total_count: listed.length, check_runs: listed }, { headers: page === "check" ? urlPage : {} });
  };
  const transport = {
    fetch,
    singleSend: Object.assign((url: URL, init: RequestInit, eligible: () => boolean) => {
      attempts++;
      if (!eligible()) throw new GitHubDispatchCancelled();
      return fetch(url, init);
    }, { [SINGLE_SEND]: true as const }),
  };
  const http = (bearer: WithBearer) => GitHubHttp.forFixture(bearer, transport);
  const repo = "example/tasks";
  const api = http((use) => use("fixture"));
  const app = new GitHubRepository(api, { repositoryIds: new Map([[repo, repositoryId]]) });
  const publisher = queuePublisher(conn, api, http, { repo, repositoryId, branch, appId, installationId: 456,
    checkName, actionCheckNames: actions, appJwt: () => "fixture" });
  const intent = "queue-check-fixture";
  return {
    get attempts() { return attempts; },
    get posts() { return posts; },
    get receipt() { return receipt!; },
    list(receipts: Record<string, unknown>[]) { listed = receipts; },
    paginate(value: "check" | "rule") { page = value; },
    publish: (eligible = () => true) => publisher.publish(app, candidate.candidate_sha, intent, signal, eligible),
    confirmed: () => publisher.confirmed(candidate.candidate_sha, intent, signal),
    dispatch: () => publisher.dispatchId(intent),
    protectedBranch: () => publisher.protectedBranch(signal),
  };
}

test("queue publisher never attempts replay after a dispatched check with no visible receipt", async (t) => {
  const f = publisherFixture(t);
  assert.equal(await f.publish(), true);
  assert.ok(f.dispatch());
  assert.equal(await f.publish().catch((error: unknown) => error), false);
  assert.equal(f.attempts, 1);
  assert.equal(f.posts, 1);
});

test("queue publisher checks current eligibility before consuming a durable claim", async (t) => {
  const f = publisherFixture(t);
  await assert.rejects(f.publish(() => false), GitHubDispatchCancelled);
  assert.equal(f.dispatch(), undefined);
  assert.equal(f.posts, 0);
  assert.equal(await f.publish(), true);
  assert.equal(f.posts, 1);
});

test("queue publisher refuses a receipt for another SHA and multiple matching receipts", async (t) => {
  const f = publisherFixture(t);
  assert.equal(await f.publish(), true);
  f.list([f.receipt]);
  assert.equal(await f.confirmed(), true);
  f.list([{ ...f.receipt, head_sha: target.head_sha }]);
  assert.equal(await f.confirmed(), false);
  f.list([f.receipt, { ...f.receipt }]);
  assert.equal(await f.confirmed(), false);
});

test("queue publisher refuses paginated rules and check receipts", async (t) => {
  const f = publisherFixture(t);
  assert.equal(await f.protectedBranch(), true);
  f.paginate("rule");
  assert.equal(await f.protectedBranch(), false);
  assert.equal(await f.publish(), true);
  f.list([f.receipt]);
  assert.equal(await f.confirmed(), true);
  f.paginate("check");
  assert.equal(await f.confirmed(), undefined);
});
