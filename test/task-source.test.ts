import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  addDependency, findCardBySource, getCard, getProject, insertCard, insertProject, listCardHistory,
  listProjectCards, openDatabase, setCardExternalLink, setCardPullRequest, setCardStage, type Db,
} from "../src/db/index.ts";
import {
  GitHubRateLimitError, GitHubRequestError, GitHubTaskSource, StaleTaskSyncError, syncProjectTasks, type TaskSource,
} from "../src/task-source/index.ts";

const repo = "example/widgets";
const issuesPath = `/repos/${repo}/issues`;
const start = Date.parse("2026-01-01T12:00:00Z");
const noTargets = { issues: [], pullRequests: [] };
const bearer = "fake";
const headSha = "a".repeat(40);

function issue(number: number, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1000 + number, node_id: `synthetic-${number}`, number, title: `Issue ${number}`,
    html_url: `https://github.com/${repo}/issues/${number}`,
    state: "open", body: "Original description", updated_at: new Date(start).toISOString(),
    labels: [{ id: 1, name: "size:m", color: "111111" }, { id: 2, name: "risk:high", color: "222222" }],
    ...changes,
  };
}

function at(minutes: number): string {
  return new Date(start + minutes * 60_000).toISOString();
}

type Route = (url: URL, request: RequestInit) => Response | Promise<Response>;

function fakeGitHub(route: Route, now: () => number = () => start + 60 * 60_000) {
  const requests: { url: URL; request: RequestInit }[] = [];
  const source = new GitHubTaskSource(bearer, {
    now,
    fetch: async (resource, options = {}) => {
      assert.ok(resource instanceof URL);
      assert.equal(resource.hostname, "api.github.com");
      assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${bearer}`);
      assert.equal(options.redirect, "manual");
      requests.push({ url: resource, request: options });
      return route(resource, options);
    },
  });
  return { source, requests };
}

function setup(t: TestContext): { db: Db; project: number } {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const project = insertProject(db, { name: "Widgets", repo }, start);
  return { db, project };
}

test("follows API pagination and skips pull requests and malformed issue rows", async () => {
  const { source, requests } = fakeGitHub((url) => {
    const page = url.searchParams.get("page");
    if (page === "2") {
      return Response.json([issue(3, { labels: [{ name: 7 }], body: 8, updated_at: at(3) })]);
    }
    assert.equal(url.pathname, issuesPath);
    assert.equal(url.searchParams.get("state"), "all");
    assert.equal(url.searchParams.get("per_page"), "100");
    assert.equal(url.searchParams.get("since"), "2026-01-01T11:59:00Z");
    return Response.json([
      issue(1), issue(2, { pull_request: {} }), issue(4, { updated_at: "invalid" }), null,
    ], { headers: { link: `</repositories/55/issues?page=2>; rel="next", </repositories/55/issues?page=3>; rel="last"` } });
  });
  const result = await source.readChanges(repo, { since: start, validators: {} }, noTargets);
  assert.deepEqual(result.issues.map((row) => row.number), [1, 3]);
  assert.equal(result.issues[1]?.labels, undefined);
  assert.equal(result.issues[1]?.body, undefined);
  assert.equal(result.cursor.since, start, "malformed rows keep the watermark in place for retry");
  assert.deepEqual(requests.map(({ url }) => url.pathname), [issuesPath, "/repositories/55/issues"]);
});

test("sends an ETag for the same list URL and accepts 304 without JSON", async () => {
  const { source } = fakeGitHub((_url, request) => {
    const conditional = new Headers(request.headers).get("if-none-match");
    if (conditional === '"list"') return new Response(null, { status: 304 });
    assert.equal(conditional, null);
    return Response.json([], { headers: { etag: '"list"' } });
  });
  const first = await source.readChanges(repo, null, noTargets);
  const second = await source.readChanges(repo, first.cursor, noTargets);
  assert.deepEqual(second, first);
  assert.equal(Object.values(second.cursor.validators)[0], '"list"');
});

test("secondary and primary rate limits defer requests, and plain permission errors stay distinct", async () => {
  let now = start;
  const { source, requests } = fakeGitHub(() => {
    if (requests.length === 1) return Response.json({}, { status: 429, headers: { "retry-after": "5" } });
    if (requests.length === 2) return Response.json({}, { status: 403, headers: {
      "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((start + 10_000) / 1000),
    } });
    if (requests.length === 3) return Response.json({ message: "You hit a secondary rate limit." }, { status: 403 });
    if (requests.length === 4) return Response.json({ message: "Forbidden" }, { status: 403 });
    return Response.json([]);
  }, () => now);

  const retryAt = (deadline: number) => (error: unknown) =>
    error instanceof GitHubRateLimitError && error.retryAt === deadline;
  await assert.rejects(source.readChanges(repo, null, noTargets), retryAt(start + 5_000));
  await assert.rejects(source.postComment(repo, 1, "status"), retryAt(start + 5_000));
  assert.equal(requests.length, 1);
  now += 5_000;
  await assert.rejects(source.readChanges(repo, null, noTargets), retryAt(start + 10_000));
  now += 5_000;
  await assert.rejects(source.readChanges(repo, null, noTargets), retryAt(start + 70_000));
  now += 60_000;
  await assert.rejects(source.readChanges(repo, null, noTargets), (error) =>
    error instanceof GitHubRequestError && error.name === "GitHubRequestError" && error.status === 403);
  await source.readChanges(repo, null, noTargets);
});

test("rejects malformed list envelopes, failed later pages, and pagination off the API origin", async (t) => {
  const { db, project } = setup(t);
  const { source } = fakeGitHub((url) => {
    if (url.searchParams.has("page")) return Response.json({}, { status: 503 });
    return Response.json([issue(1)], { headers: { link: "<?page=2>; rel=\"next\"" } });
  });
  await assert.rejects(syncProjectTasks(db, project, source, { at: start }), /HTTP 503/);
  assert.deepEqual(listProjectCards(db, project), []);
  assert.equal(getProject(db, project)?.task_cursor, null);

  const malformed = fakeGitHub(() => Response.json({ items: [] })).source;
  await assert.rejects(malformed.readChanges(repo, null, noTargets), /must be an array/);
  const offOrigin = fakeGitHub(() => Response.json([], {
    headers: { link: '<https://github.com/example/widgets>; rel="next"' },
  }));
  await assert.rejects(offOrigin.source.readChanges(repo, null, noTargets), /invalid issues pagination link/);
  assert.equal(offOrigin.requests.length, 1);
});

test("posts comments, changes one label at a time, and writes issue state", async () => {
  const { source, requests } = fakeGitHub(() => new Response(null, { status: 204 }));
  await source.postComment(repo, 1, "Review has started.");
  await source.setLabel(repo, 1, "status: review", true);
  await source.setLabel(repo, 1, "status: review", false);
  await source.setState(repo, 1, "closed");
  assert.deepEqual(requests.map(({ url, request }) => [url.pathname, request.method, request.body]), [
    [`${issuesPath}/1/comments`, "POST", JSON.stringify({ body: "Review has started." })],
    [`${issuesPath}/1/labels`, "POST", JSON.stringify({ labels: ["status: review"] })],
    [`${issuesPath}/1/labels/status%3A%20review`, "DELETE", undefined],
    [`${issuesPath}/1`, "PATCH", JSON.stringify({ state: "closed" })],
  ]);
});

test("syncs new, edited, closed and reopened issues with idempotent facts and a local link", async (t) => {
  const { db, project } = setup(t);
  let rows = [issue(1), issue(2)];
  const { source } = fakeGitHub((url) => {
    if (url.pathname === `${issuesPath}/2`) return Response.json(issue(2));
    assert.equal(url.pathname, issuesPath);
    return Response.json(rows);
  });
  const sync = () => syncProjectTasks(db, project, source, { at: start });
  const first = await sync();
  const card = findCardBySource(db, project, "1")!;
  const dependency = findCardBySource(db, project, "2")!;
  assert.equal(first.length, 2);
  assert.equal(card.size, "m");
  assert.equal(card.risk, "high");
  assert.equal(card.stage, "up_next");
  assert.equal(card.external_url, null);
  assert.equal(setCardExternalLink(db, card.id, "  https://github.com/example/reference/issues/22  "), true);
  assert.equal(setCardExternalLink(db, card.id, "https://github.com/example/reference/issues/22"), false);
  addDependency(db, card.id, dependency.id, start);
  const replayHistory = listCardHistory(db, card.id);
  await sync(); // The first incremental poll uses a different URL from initial discovery.
  const revision = getProject(db, project)?.task_sync_revision;
  assert.deepEqual(await sync(), []);
  assert.deepEqual(listCardHistory(db, card.id), replayHistory);
  assert.equal(getProject(db, project)?.task_sync_revision, revision);

  rows = [issue(1, { title: "Edited", labels: ["size:XL", "risk:low"], updated_at: at(2) })];
  assert.deepEqual((await sync()).map(({ fact }) => fact), [{
    kind: "TaskChanged", cardId: card.id, closed: false, sourceState: "open", bodyChanged: false,
    dependencies: [dependency.id],
  }]);
  assert.equal(getCard(db, card.id)?.title, "Edited");
  assert.equal(getCard(db, card.id)?.size, "xl");
  assert.equal(getCard(db, card.id)?.risk, "low");

  rows = [issue(1, { title: "Edited", body: "A changed description", labels: [null], updated_at: at(3) })];
  const [bodyEdit] = await sync();
  assert.equal(bodyEdit.fact.kind === "TaskChanged" && bodyEdit.fact.bodyChanged, true);
  assert.equal(getCard(db, card.id)?.size, "xl", "malformed optional metadata keeps the last known label values");
  assert.doesNotMatch(JSON.stringify(getCard(db, card.id)), /A changed description/);
  assert.doesNotMatch(JSON.stringify(listCardHistory(db, card.id)), /A changed description/);

  rows = [issue(1, { title: "Edited", body: null, labels: [], state: "closed", updated_at: at(4) })];
  const [closure] = await sync();
  assert.equal(closure.fact.kind === "TaskChanged" && closure.fact.closed, true);
  assert.equal(getCard(db, card.id)?.stage, "up_next", "only the engine changes stages");
  assert.equal(getCard(db, card.id)?.size, null);
  assert.deepEqual(await sync(), []);
  setCardStage(db, card.id, { stage: "dropped", waiting_on: "nothing", at: start, actor: "engine" });

  rows = [issue(1, { title: "Reopened", body: null, labels: [], updated_at: at(5) })];
  const [reopening] = await sync();
  assert.equal(reopening.fact.kind === "TaskChanged" && reopening.fact.closed, false);
  assert.equal(getCard(db, card.id)?.stage, "dropped");
  assert.equal(getCard(db, card.id)?.external_url, "https://github.com/example/reference/issues/22");
  assert.deepEqual(await sync(), []);

  rows = [issue(1, { state: "closed", updated_at: at(4) })];
  assert.deepEqual(await sync(), [], "an older snapshot cannot close the reopened task");
  assert.equal(getCard(db, card.id)?.title, "Reopened");
});

test("observes transfers and deletions only after a successful repo read and keeps the local cards", async (t) => {
  const { db, project } = setup(t);
  let initial = true;
  const { source, requests } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json(initial ? [issue(1), issue(2), issue(3)] : []);
    if (url.pathname.endsWith("/1")) return new Response(null, { status: 301, headers: { location: "/repositories/77/issues/9" } });
    if (url.pathname.endsWith("/2")) return new Response(null, { status: 410 });
    if (url.pathname.endsWith("/3")) return new Response(null, { status: 404 });
    assert.fail("unexpected request");
  });

  await syncProjectTasks(db, project, source, { at: start });
  const cards = listProjectCards(db, project);
  setCardExternalLink(db, cards[0].id, "Ticket 14");
  initial = false;
  const missing = await syncProjectTasks(db, project, source, { at: start });
  assert.deepEqual(missing.map(({ fact }) => fact.kind === "TaskChanged" && fact.sourceState), [
    "unavailable", "unavailable", "unavailable",
  ]);
  assert.deepEqual(missing.map(({ fact }) => fact.kind === "TaskChanged" && fact.closed), [true, true, true]);
  assert.equal(getCard(db, cards[0].id)?.external_url, "Ticket 14");
  assert.deepEqual(listProjectCards(db, project).map((card) => card.id), cards.map((card) => card.id));
  assert.deepEqual(await syncProjectTasks(db, project, source, { at: start }), []);
  assert.ok(!requests.some(({ url }) => url.pathname === "/repositories/77/issues/9"));

  const inaccessible = fakeGitHub(() => new Response(null, { status: 404 }));
  await assert.rejects(syncProjectTasks(db, project, inaccessible.source, { at: start }), /HTTP 404/);
  assert.equal(inaccessible.requests.length, 1);
});

test("looks up a tracked issue on a list 304 and follows state of a known PR through its own endpoint", async (t) => {
  const { db, project } = setup(t);
  let prState = "open";
  let merged = false;
  const { source } = fakeGitHub((url, request) => {
    const etag = new Headers(request.headers).get("if-none-match");
    if (url.pathname === issuesPath) {
      return etag === '"empty"' ? new Response(null, { status: 304 }) : Response.json([], { headers: { etag: '"empty"' } });
    }
    if (url.pathname === `${issuesPath}/1`) {
      return etag === '"task"' ? new Response(null, { status: 304 }) : Response.json(issue(1), { headers: { etag: '"task"' } });
    }
    assert.equal(url.pathname, `/repos/${repo}/pulls/7`);
    const next = `"${prState}-${merged}"`;
    if (etag === next) return new Response(null, { status: 304 });
    return Response.json({ number: 7, state: prState, merged, head: { sha: headSha } }, { headers: { etag: next } });
  });
  const source_key = "1";
  const card = insertCard(db, { project_id: project, source_key, title: "Manual", url: "issue" }, start, "test");
  setCardPullRequest(db, card, { pr_number: 7, head_sha: null });
  const sync = () => syncProjectTasks(db, project, source, { at: start });
  assert.deepEqual((await sync()).map(({ fact }) => fact.kind), ["TaskChanged", "PullRequestObserved"]);
  assert.deepEqual(await sync(), []);
  prState = "closed";
  const [closed] = await sync();
  assert.deepEqual(closed.fact, { kind: "PullRequestObserved", cardId: card, number: 7, state: "closed", headSha });
  merged = true;
  const [merge] = await sync();
  assert.deepEqual(merge.fact, { kind: "PullRequestObserved", cardId: card, number: 7, state: "merged", headSha });
  assert.deepEqual(await sync(), []);
  assert.equal(getCard(db, card)?.head_sha, null, "the engine applies PR facts");
});

test("an engine failure rolls back every card, audit row and cursor in the batch", async (t) => {
  const { db, project } = setup(t);
  const { source } = fakeGitHub(() => Response.json([issue(1), issue(2)]));
  let count = 0;
  await assert.rejects(syncProjectTasks(db, project, source, { at: start, applyFact: () => {
    if (++count === 2) throw new Error("engine failed");
  } }), /engine failed/);
  assert.deepEqual(listProjectCards(db, project), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM event").get()?.n, 0);
  assert.equal(getProject(db, project)?.task_cursor, null);
  assert.equal((await syncProjectTasks(db, project, source, { at: start })).length, 2);
});

test("a concurrent older poll cannot overwrite a committed observation", async (t) => {
  const { db, project } = setup(t);
  let finishOlder!: (response: Response) => void;
  const oldResponse = new Promise<Response>((resolve) => { finishOlder = resolve; });
  const older: TaskSource = fakeGitHub(() => oldResponse).source;
  const newer: TaskSource = fakeGitHub(() => Response.json([issue(1, { title: "New version", updated_at: at(1) })])).source;
  const pending = syncProjectTasks(db, project, older, { at: start });
  await syncProjectTasks(db, project, newer, { at: start });
  finishOlder(Response.json([issue(1)]));
  await assert.rejects(pending, StaleTaskSyncError);
  assert.equal(findCardBySource(db, project, "1")?.title, "New version");
});

test("card links validate the protocol and length and can be changed or cleared", (t) => {
  const { db, project } = setup(t);
  const source_key = "1";
  const details = { project_id: project, source_key, title: "Issue", url: "issue" };
  assert.throws(() => insertCard(db, { ...details, external_url: "javascript:alert(1)" }, start, "test"), /HTTP/);
  const card = insertCard(db, { ...details, external_url: " REF-81 " }, start, "test");
  assert.equal(getCard(db, card)?.external_url, "REF-81");
  for (const bad of ["file:/x", "javascript:alert(1)", "https://", ["https:", "", "", "missing-authority"].join("/"), "java\tscript:alert(1)"]) {
    assert.throws(() => setCardExternalLink(db, card, bad), TypeError);
  }
  assert.throws(() => setCardExternalLink(db, card, "x".repeat(2049)), RangeError);
  assert.equal(setCardExternalLink(db, card, "x".repeat(2048)), true);
  assert.equal(setCardExternalLink(db, card, "http://github.com/example"), true);
  assert.equal(setCardExternalLink(db, card, "  "), true);
  assert.equal(getCard(db, card)?.external_url, null);
});
