import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import ts from "typescript";
import {
  addDependency, addFinding, findCardBySource, getCard, getProject, insertCard, insertProject, listCardHistory, listFindings,
  listProjectCards, openDatabase, putSecret, reserveRun, setCardExternalLink, setCardPullRequest, setCardStage, setPublication, transitionRun, type Db,
} from "../src/db/index.ts";
import {
  GitHubRateLimitError, GitHubRequestError, GitHubTaskSource, StaleTaskSyncError, syncProjectTasks, type TaskCursor, type TaskSource,
} from "../src/task-source/index.ts";

import { applyFact, applyTaskFact } from "../src/loop/facts.ts";
import { callPort } from "../src/loop/call.ts";
import { systemClock } from "../src/loop/index.ts";
import { defaultPolicy } from "../src/engine/index.ts";
import { CONNECTIONS } from "../src/server/settings-data.ts";
import { storedTaskSource } from "../src/server/task-source.ts";
import type { CaptureTaskPull, TaskPullHead } from "../src/task-source/source.ts";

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
    state: "open", body: "Original description", created_at: new Date(start + number * 1_000).toISOString(),
    updated_at: new Date(start).toISOString(),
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

test("GitHub wire-format pull request heads are read only where they are recorded", () => {
  const src = new URL("../src/", import.meta.url);
  const keys = new Set(["head", "headRef", "headRefOid"]);
  const bypasses: string[] = [];
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((path) => /\.[cm]?[jt]sx?$/.test(path))) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, src), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (file === "task-source/github.ts" && ts.isFunctionDeclaration(node) && node.name?.text === "recordPullHead") return;
      const name = ts.isPropertyAccessExpression(node) ? node.name
        : ts.isElementAccessExpression(node) ? node.argumentExpression
        : ts.isBindingElement(node) ? node.propertyName ?? node.name
        : undefined;
      if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && keys.has(name.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        bypasses.push(`${file}:${line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(bypasses, []);
});

test("per-PR capture checks project revisions without loading the cached payloads", async (t) => {
  const { db, project } = setup(t);
  let capturing = false;
  const revisionRows: string[][] = [];
  const observedDb = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== "prepare") return Reflect.get(target, key, receiver);
      return (sql: string) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, {
          get(target, key, receiver) {
            if (key !== "get" || !/\bFROM project\b/i.test(sql)) {
              const value: unknown = Reflect.get(target, key, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return (...args: Parameters<typeof statement.get>) => {
              const row = statement.get(...args);
              if (capturing && row) revisionRows.push(Object.keys(row));
              return row;
            };
          },
        });
      };
    },
  });
  await syncProjectTasks(observedDb, project, {
    async readChanges(_repo, _cursor, _targets, _signal, _remainingMs, _poll, capturePull) {
      capturing = true;
      try {
        const record = capturePull!(1);
        record({ number: 1, state: "open", headSha });
      } finally {
        capturing = false;
      }
      return { cursor: { since: null, validators: {} }, issues: [], unavailable: [], pullRequests: [] };
    },
  }, { at: start, applyFact: () => undefined });
  assert.equal(revisionRows.length, 2);
  for (const columns of revisionRows) assert.ok(!columns.includes("task_cursor"), "per-PR revision check selected the cursor");
});

test("GitHub PR reads publish every valid head before the next request", async (t) => {
  for (const { name, stored, dedicatedLane } of [
    { name: "direct, combined poll", stored: false, dedicatedLane: false },
    { name: "direct, pull poll", stored: false, dedicatedLane: true },
    { name: "stored credential, pull poll", stored: true, dedicatedLane: true },
  ]) {
    await t.test(name, async (t) => {
      const { db } = setup(t);
      const changedHead = "b".repeat(40);
      const replacementPath = `/commits/${headSha}/pulls`;
      const targets = {
        ...noTargets, pullRequests: [1, 2, 3, 4], reportedPullRequests: [{ number: 1, commit: headSha }],
        headCommits: [headSha],
      };
      const trace: (string | TaskPullHead)[] = [];
      const expected: (string | TaskPullHead)[] = [];
      const reads: (number | string)[] = [];
      const open = (number: number, sha: string) => ({ number, state: "open" as const, headSha: sha });
      let round = 0;
      const fetcher: typeof fetch = async (input, request) => {
        const url = new URL(String(input));
        if (url.pathname === issuesPath) return Response.json([]);
        const sha = round === 0 ? headSha : changedHead;
        if (url.pathname.endsWith(`/compare/${headSha}...${changedHead}`)) {
          trace.push("compare");
          expected.push("compare");
          return Response.json({ status: "ahead", merge_base_commit: { sha: headSha } });
        }
        if (url.pathname.endsWith(replacementPath)) {
          const page = url.searchParams.get("page") ?? "1";
          reads.push(`page ${page}`);
          trace.push(`page ${page}`);
          expected.push("capture page", `page ${page}`);
          switch (page) {
            case "1":
              expected.push(open(7, sha), { number: 8, state: null, headSha: sha });
              return Response.json([{ number: 7, state: "open", head: { sha } }, { number: 8, state: "closed", head: { sha } }], {
                headers: { link: '<?page=2>; rel="next"' },
              });
            case "2":
              expected.push({ number: 9, state: "merged", headSha: sha });
              return Response.json([{ number: 9, state: "closed", merged: true, head: { sha } }], {
                headers: { link: `</repositories/55${replacementPath}?page=3>; rel="next"` },
              });
            case "3":
              expected.push(open(10, sha));
              return Response.json([{ number: 10, state: "open", head: { sha } }]);
          }
        }
        const number = Number(url.pathname.split("/").at(-1));
        assert.ok(targets.pullRequests.includes(number) && url.pathname.endsWith(`/pulls/${number}`));
        reads.push(number);
        trace.push(`fetch ${number}`);
        expected.push(`capture ${number}`, `fetch ${number}`);
        if (number === 3 && round === 2) {
          assert.equal(new Headers(request?.headers).get("if-none-match"), `"${changedHead}"`);
          expected.push(open(number, changedHead));
          return new Response(null, { status: 304 });
        }
        const state = number === 4 ? null : "open";
        expected.push({ number, state, headSha: sha });
        return Response.json({ number, state, head: { sha } }, { headers: { etag: `"${sha}"` } });
      };
      const key = CONNECTIONS[0].secretName;
      if (stored) putSecret(db, { name: key, key_version: 1, ciphertext: Buffer.alloc(32), nonce: Buffer.alloc(12) }, start, null);
      const source = stored
        ? storedTaskSource(db, { useStored: (_name, use) => use(Buffer.from(bearer)) }, fetcher)
        : new GitHubTaskSource(bearer, { fetch: fetcher });
      const capture: CaptureTaskPull = (number) => {
        trace.push(`capture ${number ?? "page"}`);
        return (pull) => { trace.push(pull); };
      };
      let cursor: TaskCursor | null = null;
      const poll = dedicatedLane ? { lane: "pulls" as const, intervalMs: 1_000 } : undefined;
      for (round = 0; round < 3; round++) {
        trace.length = expected.length = reads.length = 0;
        const batch: Awaited<ReturnType<TaskSource["readChanges"]>> = await source.readChanges(repo, cursor, targets, undefined, undefined, poll, capture);
        assert.deepEqual(reads, [1, 2, 3, 4, "page 1", "page 2", "page 3"]);
        assert.deepEqual(trace, expected, "each response publishes its heads before the next request");
        cursor = batch.cursor;
      }
    });
  }
});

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
  await assert.rejects(source.postComment(repo, 1, "status", "outbox-1"), retryAt(start + 5_000));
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
  await assert.rejects(offOrigin.source.readChanges(repo, null, noTargets), /invalid pagination link/);
  assert.equal(offOrigin.requests.length, 1);
});

test("an issue lane checkpoints the next page without advancing its watermark past unread issues", async (t) => {
  const { db, project } = setup(t);
  const pages: number[] = [];
  const { source } = fakeGitHub((url) => {
    if (url.pathname !== issuesPath) return Response.json(issue(Number(url.pathname.split("/").at(-1))));
    const page = Number(url.searchParams.get("page") ?? 1);
    pages.push(page);
    const headers: Record<string, string> = page < 8 ? { link: `<?page=${page + 1}>; rel="next"` } : {};
    return Response.json([issue(page)], { headers });
  });
  const sync = () => syncProjectTasks(db, project, {
    readChanges: (repo, cursor, targets) => source.readChanges(repo, cursor, targets, undefined, () => 1_000,
      { lane: "issues", intervalMs: 300_000 }),
  }, { at: start });
  await sync();
  assert.deepEqual(pages, [1, 2, 3, 4, 5]);
  assert.equal(listProjectCards(db, project).length, 5);
  assert.equal(JSON.parse(getProject(db, project)!.task_cursor!).since, null);
  await sync();
  assert.equal(listProjectCards(db, project).length, 7);
  assert.equal(JSON.parse(getProject(db, project)!.task_cursor!).since, null);
  await sync();
  assert.equal(pages.at(-1), 8);
  assert.equal(listProjectCards(db, project).length, 8);
  const cursor = JSON.parse(getProject(db, project)!.task_cursor!);
  assert.equal(cursor.since, start);
  assert.equal(cursor.issuePage, undefined);
});

test("a creation-time tie spanning three poll budgets resumes its saved page and reaches later issues", async () => {
  const tieTime = new Date(start).toISOString();
  const later = new Date(start + 60_000).toISOString();
  let requests = 0;
  const rows = Array.from({ length: 1_600 }, (_, index) => issue(index + 1, { created_at: index < 1_500 ? tieTime : later }));
  const { source } = fakeGitHub((url) => {
    if (url.pathname === `${issuesPath}/1601`) return Response.json({}, { status: 503 });
    requests++;
    const page = Number(url.searchParams.get("page") ?? 1);
    return Response.json(rows.slice((page - 1) * 100, page * 100),
      { headers: page < 16 ? { link: `<?page=${page + 1}>; rel="next"` } : undefined });
  });
  let cursor: TaskCursor | null = null;
  const seen = new Set<number>();
  let completed = false;
  for (let poll = 0; poll < 8; poll++) {
    const previous = cursor?.issuePage;
    requests = 0;
    const next = await source.readChanges(repo, cursor, { ...noTargets, issues: [1601] }, undefined, undefined,
      { lane: "issues", intervalMs: 30_000 });
    cursor = next.cursor;
    assert.ok(requests <= 5, "the request budget includes replayed pages");
    assert.equal(cursor.nextIssue, 1601, "a failed tracked issue cannot discard progress through the tie");
    for (const { number } of next.issues) seen.add(number);
    if (!cursor.issuePage) {
      completed = true;
      break;
    }
    assert.equal(cursor.since, null);
    assert.notEqual(cursor.issuePage.forward ?? cursor.issuePage.anchor, previous?.forward ?? previous?.anchor);
  }
  assert.ok(completed, "the overlap and new pages finish within the poll bound");
  assert.equal(seen.size, 1_600);
  assert.ok(seen.has(1_600));
});

for (const change of ["editing", "deleting"] as const) test(`${change} a scanned issue does not skip unread issue 501`, async () => {
  const rows = Array.from({ length: 700 }, (_, index) => issue(index + 1, {
    created_at: new Date(start + index * 1_000).toISOString(),
    updated_at: new Date(start + index * 1_000).toISOString(),
  }));
  const { source } = fakeGitHub((url) => {
    const sortField = url.searchParams.get("sort") === "created" ? "created_at" : "updated_at";
    const since = url.searchParams.get("since");
    const ordered = rows.filter((row) => since === null || String(row.updated_at) >= since)
      .sort((a, b) => String(a[sortField]).localeCompare(String(b[sortField])));
    const page = Number(url.searchParams.get("page") ?? 1);
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    const headers = page * 100 < ordered.length ? { link: `<${next.href}>; rel="next"` } : undefined;
    return Response.json(ordered.slice((page - 1) * 100, page * 100), { headers });
  });
  const poll = { lane: "issues", intervalMs: 30_000 } as const;
  const initial = await source.readChanges(repo, null, noTargets, undefined, undefined, poll);
  assert.equal(initial.cursor.since, null);
  assert.equal(initial.issues.at(-1)?.number, 500);
  if (change === "editing") rows[0]!.updated_at = at(59);
  else rows.shift();
  const remainder = await source.readChanges(repo, initial.cursor, noTargets, undefined, undefined, poll);
  assert.equal(remainder.issues[0]?.number, 501);
  assert.equal(new Set([...initial.issues, ...remainder.issues].map(({ number }) => number)).size, 700);
  assert.equal(remainder.cursor.issuePage, undefined);
  const rescanned = await source.readChanges(repo, remainder.cursor, noTargets, undefined, undefined, poll);
  if (change === "editing") assert.equal(rescanned.issues.find(({ number }) => number === 1)?.updatedAt, Date.parse(at(59)));
  else assert.equal(rescanned.issues[0]?.number, 2);
});

test("a deleted issue and reversed creation-time ties preserve unseen members of the checkpoint", async () => {
  const sharedTime = new Date(start + 499_000).toISOString();
  const rows = Array.from({ length: 700 }, (_, index) => issue(index + 1, {
    created_at: index === 500 ? sharedTime : new Date(start + index * 1_000).toISOString(),
  }));
  const { source } = fakeGitHub((url) => {
    const ordered = [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || Number(b.number) - Number(a.number));
    const page = Number(url.searchParams.get("page") ?? 1);
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    const headers = page * 100 < ordered.length ? { link: `<${next.href}>; rel="next"` } : undefined;
    return Response.json(ordered.slice((page - 1) * 100, page * 100), { headers });
  });
  const lane = { lane: "issues", intervalMs: 30_000 } as const;
  const first = await source.readChanges(repo, null, noTargets, undefined, undefined, lane);
  assert.equal(first.issues.at(-1)?.number, 501);
  assert.equal(first.cursor.since, null);
  assert.deepEqual(first.cursor.issuePage?.boundary.numbers, [501]);
  rows.shift();
  const rest = await source.readChanges(repo, first.cursor, noTargets, undefined, undefined, lane);
  assert.equal(rest.issues[0]?.number, 500);
  assert.equal(rest.issues.some(({ number }) => number === 501), false);
  assert.equal(new Set([...first.issues, ...rest.issues].map(({ number }) => number)).size, 700);
  assert.equal(rest.cursor.issuePage, undefined);
});

test("posts comments, changes one label at a time, and writes issue state", async () => {
  const { source, requests } = fakeGitHub((_url, request) =>
    request.method === "GET" ? Response.json([]) : new Response(null, { status: 204 }));
  await source.postComment(repo, 1, "Review has started.", "review-start");
  await source.setLabel(repo, 1, "status: review", true);
  await source.setLabel(repo, 1, "status: review", false);
  await source.setState(repo, 1, "closed");
  assert.equal(requests[0]?.request.method, "GET");
  const posted = JSON.parse(String(requests[1]?.request.body)) as { body: string };
  assert.match(posted.body, /^Review has started\.\n\n<!-- [a-z-]+:[a-f0-9]{64} -->$/);
  assert.deepEqual(requests.slice(2).map(({ url, request }) => [url.pathname, request.method, request.body]), [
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
    "unavailable", "unavailable",
  ]);
  assert.deepEqual(missing.map(({ fact }) => fact.kind === "TaskChanged" && fact.closed), [true, true]);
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

test("invalid authorization is refused before Headers and transport and response errors redact credentials", async () => {
  const dummy = "synthetic-bearer-value";
  const invalid = `${dummy}\nsecond-line`;
  const redacted = (error: unknown): boolean => {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes(dummy));
    assert.ok(!error.stack?.includes(dummy));
    assert.ok(!error.stack?.includes("second-line"));
    assert.equal(error.cause, undefined);
    return true;
  };
  for (const value of [invalid, `${dummy}\n`, "a b", "a\u007f", "aé", "x".repeat(1025), ""]) {
    assert.throws(() => new GitHubTaskSource(value), (error) =>
      redacted(error) && (error as Error).message === "Invalid GitHub credential");
  }
  for (const fetchResponse of [
    () => { throw new Error(`Transport failed with Bearer ${dummy}`); },
    () => new Response(`Invalid JSON with Bearer ${dummy}`),
    () => new Response(`Forbidden Bearer ${dummy}`, { status: 403 }),
    () => new Response(`Bad gateway Bearer ${dummy}`, { status: 502 }),
    () => new Response(new ReadableStream({ pull: () => { throw Error(dummy); } }), { status: 429 }),
  ]) {
    const source = new GitHubTaskSource(dummy, { fetch: async () => fetchResponse() });
    await assert.rejects(source.readChanges(repo, null, noTargets), redacted);
  }
});

test("ambiguous issue access is retried, recovers, and escalates once without closing the task", async (t) => {
  const { db, project } = setup(t);
  let listed = true;
  let issueStatus = 404;
  let directChecks = 0;
  const { source } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json(listed ? [issue(1, { title: "Current title", updated_at: at(1) })] : []);
    assert.equal(url.pathname, `${issuesPath}/1`);
    directChecks += 1;
    return issueStatus === 200 ? Response.json(issue(1)) : Response.json({}, { status: issueStatus });
  });
  const sync = (minutes: number) => syncProjectTasks(db, project, source, {
    at: start + minutes * 60_000,
    applyFact: (fact) => {
      if (fact.kind === "TaskChanged" && fact.closed) {
        setCardStage(db, fact.cardId, { stage: "dropped", at: start, actor: "engine", waiting_on: "nothing" });
      }
    },
  });

  await sync(0);
  const card = findCardBySource(db, project, "1")!;
  listed = false;
  assert.deepEqual(await sync(1), []);
  assert.equal(getCard(db, card.id)?.stage, "up_next");
  assert.deepEqual(await sync(1), [], "the same observation time does not inflate the count");
  issueStatus = 200;
  assert.deepEqual(await sync(2), []);
  assert.equal(directChecks, 3, "the issue was checked again after an ambiguous 404");
  const stored = () => JSON.parse(getCard(db, card.id)?.task_issue ?? "null");
  assert.equal(stored()?.missing, undefined, "even an older snapshot clears the earlier uncertainty");
  assert.equal(getCard(db, card.id)?.title, "Current title");

  issueStatus = 404;
  assert.deepEqual(await sync(3), []);
  assert.deepEqual(await sync(3), []);
  issueStatus = 403;
  assert.deepEqual(await sync(8), [], "the elapsed threshold alone is insufficient");
  issueStatus = 404;
  const [escalation] = await sync(9);
  assert.deepEqual(escalation.fact, {
    kind: "TaskIssueAccessChanged", cardId: card.id, status: "needs_owner", reason: "not_found",
    observations: 3, firstSeenAt: start + 3 * 60_000,
  });
  assert.deepEqual(await sync(10), [], "an unresolved episode raises one owner fact");
  assert.equal(getCard(db, card.id)?.stage, "up_next");

  issueStatus = 200;
  assert.deepEqual((await sync(11)).map(({ fact }) => fact), [
    { kind: "TaskIssueAccessChanged", cardId: card.id, status: "restored" },
  ]);
  assert.equal(stored()?.missing, undefined);
  assert.equal(getCard(db, card.id)?.title, "Current title");
  issueStatus = 410;
  assert.equal((await sync(12))[0]?.fact.kind, "TaskChanged");
  assert.equal(getCard(db, card.id)?.stage, "dropped", "definite removal is a closed task");
});

test("finds a hidden comment marker on a later page after an uncertain write", async () => {
  const stored: { id: number; body: string }[] = [];
  const { source, requests } = fakeGitHub((url, request) => {
    assert.equal(url.pathname, `${issuesPath}/1/comments`);
    if (request.method === "POST") {
      const { body } = JSON.parse(String(request.body)) as { body: string };
      stored.push({ id: 400, body });
      throw new Error("Lost response after the comment was accepted");
    }
    if (url.searchParams.get("page") === "2") return Response.json(stored);
    return Response.json([{ id: 399, body: "Prior comment" }], {
      headers: { link: "<?page=2>; rel=\"next\"" },
    });
  });

  assert.equal(await source.findComment(repo, 1, "comment-action"), null);
  await assert.rejects(source.postComment(repo, 1, "Ready for review", "comment-action"));
  const tag = stored[0].body.split("\n\n")[1];
  stored[0].body = `A later edit ${tag} and some appended text.`;
  stored.unshift({ id: 398, body: `A lookalike ${tag.replace(" -->", "0 -->")}` });
  assert.equal(await source.findComment(repo, 1, "comment-action"), 400);
  await source.postComment(repo, 1, "Ready for review", "comment-action");
  assert.equal(stored.length, 2, "only the delivered comment and the lookalike remain");
  assert.equal(requests.filter(({ request }) => request.method === "POST").length, 1);
});

test("comment writes share a pending marker and abort if reconciliation cannot read a page", async () => {
  let finishPost!: () => void;
  const postAccepted = new Promise<void>((resolve) => { finishPost = resolve; });
  const { source, requests } = fakeGitHub(async (_url, request) => {
    if (request.method === "GET") return Response.json([]);
    await postAccepted;
    return new Response(null, { status: 201 });
  });
  const first = source.postComment(repo, 1, "Ready", "ready-action");
  const duplicate = source.postComment(repo.toUpperCase(), 1, "Ready", "ready-action");
  finishPost();
  await Promise.all([first, duplicate]);
  assert.deepEqual(requests.map(({ request }) => request.method), ["GET", "POST"]);

  const unreadable = fakeGitHub(() => Response.json([{ id: 10, body: null }]));
  await assert.rejects(unreadable.source.postComment(repo, 1, "Ready", "ready-action"), /Invalid GitHub comments/);
  assert.deepEqual(unreadable.requests.map(({ request }) => request.method), ["GET"]);
});

test("finds the replacement pull request of a card that has a head but no pull request, by its head commit, on any page", async (t) => {
  const { db, project } = setup(t);
  const lookups: string[] = [];
  const { source } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json([]);
    if (url.pathname === `${issuesPath}/1`) return Response.json(issue(1));
    assert.equal(url.pathname, `/repos/${repo}/commits/${headSha}/pulls`);
    lookups.push(url.pathname);
    // The replacement is on the second page (M6 of the second re-check): every page is read.
    if (url.searchParams.get("page") === "2") return Response.json([{ number: 9, state: "open", head: { sha: headSha } }]);
    return Response.json([{ number: 6, state: "closed", merged_at: null, head: { sha: headSha } }], {
      headers: { link: `</repos/${repo}/commits/${headSha}/pulls?per_page=100&page=2>; rel="next"` },
    });
  });
  const card = insertCard(db, { project_id: project, source_key: "1", title: "Manual", url: "issue" }, start, "test");
  setCardStage(db, card, { stage: "working", waiting_on: "agent", at: start, actor: "test" });
  setCardStage(db, card, { stage: "review", waiting_on: "slot", at: start, actor: "test" });
  setCardStage(db, card, { stage: "merge", waiting_on: "owner", at: start, actor: "test" });
  // After "continue with a new pull request" the engine keeps the head and clears the number.
  setCardPullRequest(db, card, { pr_number: null, head_sha: headSha });
  const sync = () => syncProjectTasks(db, project, source, { at: start });
  const facts = (await sync()).map(({ fact }) => fact);
  assert.deepEqual(facts.filter((f) => f.kind === "PullRequestObserved"), [
    { kind: "PullRequestObserved", cardId: card, number: 9, state: "open", headSha },
  ]);
  assert.equal(lookups.length, 2, "both pages are read");
  assert.deepEqual(await sync(), [], "the same observation is reported once");
  // Once the engine stored the number, the pull request is followed through its own endpoint, not the commit.
  setCardPullRequest(db, card, { pr_number: 9, head_sha: headSha });
  const before = lookups.length;
  await syncProjectTasks(db, project, fakeGitHub((url) => {
    if (url.pathname === `/repos/${repo}/pulls/9`) return Response.json({ number: 9, state: "open", merged: false, head: { sha: headSha } });
    if (url.pathname === `${issuesPath}/1`) return Response.json(issue(1));
    assert.equal(url.pathname, issuesPath);
    return Response.json([]);
  }).source, { at: start });
  assert.equal(lookups.length, before);

  // A list that never ends is refused at a bound, not followed forever.
  const endless = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json([]);
    if (url.pathname === `${issuesPath}/1`) return Response.json(issue(1));
    const page = Number(url.searchParams.get("page") ?? "1");
    return Response.json([], { headers: { link: `</repos/${repo}/commits/${headSha}/pulls?page=${page + 1}>; rel="next"` } });
  });
  setCardPullRequest(db, card, { pr_number: null, head_sha: headSha });
  await assert.rejects(syncProjectTasks(db, project, endless.source, { at: start }), /page limit/);
});

test("connection checks accept user and GitHub App installation credentials", async () => {
  const user = fakeGitHub((url, options) => {
    assert.equal(options.method, "GET");
    assert.equal(url.pathname, "/user");
    return Response.json({ login: "fixture" });
  });
  assert.equal(await user.source.checkAccess(), "passed");
  assert.equal(user.requests.length, 1);

  for (const status of [401, 403]) {
    const installation = fakeGitHub((url, options) => {
      assert.equal(options.method, "GET");
      if (url.pathname === "/user") return Response.json({ message: "Unavailable to an installation" }, { status });
      assert.equal(url.pathname, "/installation/repositories");
      assert.equal(url.searchParams.get("per_page"), "1");
      return Response.json({ total_count: 0, repositories: [] });
    });
    assert.equal(await installation.source.checkAccess(), "passed");
    assert.deepEqual(installation.requests.map((request) => request.url.pathname), ["/user", "/installation/repositories"]);
  }
});

test("E25: GitHub checks ancestry against the observed immutable PR head and reports a missing PR", async () => {
  const reported = "a".repeat(40);
  const observed = "b".repeat(40);
  const seen: string[] = [];
  const { source } = fakeGitHub((url) => {
    seen.push(url.pathname);
    if (url.pathname === issuesPath) return Response.json([]);
    if (url.pathname.endsWith("/pulls/8") || url.pathname.endsWith("/pulls/9")) {
      return Response.json({ number: Number(url.pathname.at(-1)), state: "open", head: { sha: observed } });
    }
    if (url.pathname.endsWith("/pulls/10")) return Response.json({}, { status: 404 });
    if (url.pathname.endsWith("/pulls/11")) return Response.json({}, { status: 410 });
    assert.ok(url.pathname.endsWith(`/compare/${reported}...${observed}`), url.pathname);
    const different = seen.filter((path) => path.includes("/compare/")).length > 1;
    return Response.json({ status: different ? "diverged" : "ahead", merge_base_commit: { sha: different ? observed : reported } });
  });
  const batch = await source.readChanges(repo, null, {
    ...noTargets,
    reportedPullRequests: [8, 9, 10, 11].map((number) => ({ number, commit: reported })),
  });
  assert.deepEqual(batch.reportedPullRequests?.map(({ number, containsCommit, pull }) => [number, containsCommit, pull?.headSha]), [
    [8, true, observed], [9, false, observed], [10, false, undefined], [11, false, undefined],
  ]);
  assert.equal(seen.filter((path) => path.includes("/compare/")).length, 2);
});

test("E30: one failing ancestry comparison backs off and other cards still sync", async (t) => {
  const { db, project } = setup(t);
  const policy = defaultPolicy("test");
  const reported = "1".repeat(40);
  const failedHead = "2".repeat(40);
  const goodHead = "3".repeat(40);
  function insert(number: number) {
    return insertCard(db, { project_id: project, source_key: `${number}`, title: "Before sync", url: `https://github.com/${repo}/issues/${number}` }, start, "test");
  }
  function pending(issueNumber: number, prNumber: number) {
    const card = insert(issueNumber);
    setCardStage(db, card, { stage: "working", waiting_on: "merge", at: start, actor: "test" });
    const run = reserveRun(db, { card_id: card, kind: "work", deadline_at: start }, start);
    transitionRun(db, run.id, "starting", start, "test");
    transitionRun(db, run.id, "succeeded", start, "test", {
      head_sha: reported, error_class: "work_unverified", result: { pr_number: prNumber, head_sha: reported, summary: "Work reported" },
    });
    setPublication(db, card, run.id, start + 600_000);
    return { card, run };
  }
  const failed = pending(1, 11);
  const healthy = pending(2, 12);
  const tracked = insert(3);
  setCardPullRequest(db, tracked, { pr_number: 13, head_sha: reported });
  let time = start + 1_000;
  let trackedHead = "4".repeat(40);
  let failures = 0;
  let healthyComparisons = 0;
  const { source } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json([1, 2, 3].map((number) => issue(number, {
      title: `Updated ${number} at ${time}`, updated_at: new Date(time).toISOString(),
    })));
    if (url.pathname.endsWith("/pulls/11")) return Response.json({ number: 11, state: "open", head: { sha: failedHead } });
    if (url.pathname.endsWith("/pulls/12")) return Response.json({ number: 12, state: "open", head: { sha: goodHead } });
    if (url.pathname.endsWith("/pulls/13")) return Response.json({ number: 13, state: "open", head: { sha: trackedHead } });
    if (url.pathname.endsWith(`/compare/${reported}...${failedHead}`)) {
      failures++;
      return Response.json({}, { status: 500 });
    }
    assert.ok(url.pathname.endsWith(`/compare/${reported}...${goodHead}`), url.pathname);
    healthyComparisons++;
    return Response.json({ status: "ahead", merge_base_commit: { sha: reported } });
  }, () => time);
  const sync = () => syncProjectTasks(db, project, source, { at: time, applyFact: (fact) => applyTaskFact(db, fact, time, policy) });

  await sync();
  assert.equal(failures, 1);
  assert.equal(healthyComparisons, 1);
  assert.equal(getCard(db, failed.card)?.pr_number, null);
  assert.equal(getCard(db, failed.card)?.task_pull_request, JSON.stringify([11, "open", failedHead]));
  assert.equal(getCard(db, healthy.card)?.pr_number, 12);
  assert.equal(getCard(db, tracked)?.head_sha, trackedHead);
  assert.equal(getCard(db, tracked)?.title, `Updated 3 at ${time}`);

  time += 300_000;
  trackedHead = "5".repeat(40);
  await sync();
  assert.equal(failures, 1, "a polling cycle during backoff skips only the failing comparison");
  assert.equal(getCard(db, tracked)?.head_sha, trackedHead);
  assert.equal(getCard(db, tracked)?.title, `Updated 3 at ${time}`);

  time += 300_000;
  await sync();
  assert.equal(failures, 2, "the comparison is retried after backoff");
  assert.equal(getCard(db, tracked)?.title, `Updated 3 at ${time}`);
  assert.equal(applyFact(db, {
    type: "PublicationDeadlinePassed", card_id: failed.card, run_id: failed.run.id, deadline_at: start + 600_000,
  }, time, policy, "timer").reason, "applied");
  assert.deepEqual(db.prepare("SELECT kind FROM needs_owner WHERE resolved_at IS NULL").all().map((row) => row.kind), ["pr_not_observed"]);
});

test("E30: a hanging compare fits inside the poll budget and commits healthy observations and backoff", async (t) => {
  const { db, project } = setup(t);
  const policy = defaultPolicy("test");
  const reported = "1".repeat(40);
  const badHead = "2".repeat(40);
  const healthyHead = "3".repeat(40);
  const card = (number: number) => insertCard(db, {
    project_id: project, source_key: `${number}`, title: "Old title", url: `https://github.com/${repo}/issues/${number}`,
  }, start, "test");
  const waiting = card(1);
  const healthy = card(2);
  setCardStage(db, waiting, { stage: "working", waiting_on: "merge", at: start, actor: "test" });
  const run = reserveRun(db, { card_id: waiting, kind: "work", deadline_at: start }, start);
  transitionRun(db, run.id, "starting", start, "test");
  transitionRun(db, run.id, "succeeded", start, "test", {
    head_sha: reported, error_class: "work_unverified", result: { pr_number: 11, head_sha: reported, summary: "Work reported" },
  });
  setPublication(db, waiting, run.id, start + 600_000);
  setCardPullRequest(db, healthy, { pr_number: 12, head_sha: reported });

  let time = start + 1_000;
  let comparisons = 0;
  let requestSignal: AbortSignal | null | undefined;
  const route: Route = (url, options) => {
    if (url.pathname === issuesPath) return Response.json([1, 2].map((number) => issue(number, {
      title: `Changed at ${time}`, updated_at: new Date(time).toISOString(),
    })));
    if (url.pathname.endsWith("/pulls/11")) return Response.json({ number: 11, state: "open", head: { sha: badHead } });
    if (url.pathname.endsWith("/pulls/12")) return Response.json({ number: 12, state: "open", head: { sha: healthyHead } });
    assert.ok(url.pathname.endsWith(`/compare/${reported}...${badHead}`), url.pathname);
    comparisons++;
    requestSignal = options.signal;
    // The port must recover even if a fetch implementation never settles after abort.
    return new Promise<Response>(() => {});
  };
  const pollTimeout = 750;
  db.exec(`CREATE TRIGGER test_extra_cursor_revision AFTER UPDATE OF task_cursor ON project
    BEGIN UPDATE project SET task_sync_revision = task_sync_revision + 2 WHERE id = NEW.id; END`);
  const sync = (source: GitHubTaskSource, rollback = false) => syncProjectTasks(db, project, {
    readChanges(repo, cursor, targets) {
      const deadline = systemClock.now() + pollTimeout;
      return callPort(systemClock, pollTimeout, new AbortController().signal, (signal) =>
        source.readChanges(repo, cursor, targets, signal, () => deadline - systemClock.now()));
    },
  }, { at: time, applyFact: (fact) => {
    if (rollback) throw new Error("test observation rollback");
    return applyTaskFact(db, fact, time, policy);
  } });

  await assert.rejects(sync(fakeGitHub(route, () => time).source, true), /test observation rollback/);
  assert.equal(comparisons, 1);
  assert.ok(requestSignal?.aborted, "the compare's own timer aborts the request");
  assert.equal(getCard(db, healthy)?.head_sha, reported);
  assert.equal(getCard(db, healthy)?.title, "Old title");
  assert.equal(getCard(db, waiting)?.pr_number, null);

  time += 300_000;
  // A fresh source has no process-local state, so only the committed cursor can suppress the compare.
  await sync(fakeGitHub(route, () => time).source);
  assert.equal(comparisons, 1);
  assert.equal(getCard(db, healthy)?.head_sha, healthyHead);
  assert.equal(getCard(db, healthy)?.title, `Changed at ${time}`);
});

test("E30: backoff is armed before a compare can lose its poll", async () => {
  const reported = "1".repeat(40);
  const head = "2".repeat(40);
  const close = new AbortController();
  let comparisons = 0;
  const { source } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json([]);
    if (url.pathname.endsWith("/pulls/11")) return Response.json({ number: 11, state: "open", head: { sha: head } });
    assert.ok(url.pathname.endsWith(`/compare/${reported}...${head}`), url.pathname);
    comparisons++;
    close.abort();
    return new Promise<Response>(() => {});
  });
  const targets = { ...noTargets, reportedPullRequests: [{ number: 11, commit: reported }] };
  await assert.rejects(source.readChanges(repo, null, targets, close.signal), { name: "AbortError" });
  const next = await source.readChanges(repo, null, targets);
  assert.equal(comparisons, 1);
  assert.equal(next.reportedPullRequests?.[0]?.containsCommit, false);
});

test("only a new published PR head containing a reported fix closes its findings", async (t) => {
  const { db, project } = setup(t);
  const policy = defaultPolicy("test");
  const base = "1".repeat(40);
  const fix = "2".repeat(40);
  const head = "3".repeat(40);
  const card = insertCard(db, { project_id: project, source_key: "1", title: "Report a fix", url: `https://github.com/${repo}/issues/1` }, start, "test");
  setCardStage(db, card, { stage: "fix", waiting_on: "merge", at: start, actor: "test" });
  setCardPullRequest(db, card, { pr_number: 7, head_sha: base });
  const review = reserveRun(db, { card_id: card, kind: "review", deadline_at: start }, start);
  transitionRun(db, review.id, "starting", start, "test");
  transitionRun(db, review.id, "succeeded", start, "test");
  const finding = addFinding(db, { run_id: review.id, severity: "major", title: "Fix the input" }, start);
  const run = reserveRun(db, { card_id: card, kind: "fix", base_sha: base, deadline_at: start }, start);
  transitionRun(db, run.id, "starting", start, "test");
  transitionRun(db, run.id, "running", start, "test");
  const { launch_key } = run;
  assert.equal(applyFact(db, { type: "RunReported", card_id: card, launch_key,
    result: { head_sha: fix, addressed: [finding] } }, start, policy, "agent").reason, "applied");
  let contains = false;
  let descendsFromBase = false;
  let malformed = true;
  const { source } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json([issue(1)]);
    if (url.pathname.endsWith("/pulls/7")) {
      return Response.json({ number: 7, state: "open", head: malformed ? {} : { sha: head } });
    }
    if (url.pathname.endsWith(`/compare/${base}...${fix}`)) {
      return Response.json({ status: descendsFromBase ? "ahead" : "behind", merge_base_commit: { sha: descendsFromBase ? base : fix } });
    }
    assert.ok(url.pathname.endsWith(`/compare/${fix}...${head}`));
    return Response.json({ status: contains ? "ahead" : "diverged", merge_base_commit: { sha: fix } });
  });
  const sync = () => syncProjectTasks(db, project, source, { at: start, applyFact: (fact) => applyTaskFact(db, fact, start, policy) });
  await sync();
  await sync();
  assert.equal(getCard(db, card)?.task_pull_request, null, "malformed responses are not explicit misses");
  malformed = false;
  await sync();
  assert.equal(listFindings(db, review.id)[0]?.fixed_by_run_id, null);
  assert.equal(getCard(db, card)?.stage, "fix");
  contains = true;
  await sync();
  assert.equal(listFindings(db, review.id)[0]?.fixed_by_run_id, null, "an older commit was already on the PR");
  assert.equal(getCard(db, card)?.stage, "fix");
  descendsFromBase = true;
  await sync();
  assert.equal(listFindings(db, review.id)[0]?.fixed_by_run_id, run.id);
  assert.equal(getCard(db, card)?.stage, "review");
  assert.equal(getCard(db, card)?.head_sha, head);
});

test("a 503 on the first merged ancestry check keeps the fix pending until GitHub verifies it", async (t) => {
  const { db, project } = setup(t);
  const policy = defaultPolicy("test");
  policy.deadlines.unknown = 60_000;
  const base = "1".repeat(40);
  const fix = "2".repeat(40);
  const head = "3".repeat(40);
  const card = insertCard(db, { project_id: project, source_key: "1", title: "Merge a fix", url: `https://github.com/${repo}/issues/1` }, start, "test");
  setCardStage(db, card, { stage: "fix", waiting_on: "merge", at: start, actor: "test" });
  setCardPullRequest(db, card, { pr_number: 7, head_sha: base });
  const review = reserveRun(db, { card_id: card, kind: "review", deadline_at: start }, start);
  transitionRun(db, review.id, "starting", start, "test");
  transitionRun(db, review.id, "succeeded", start, "test");
  const finding = addFinding(db, { run_id: review.id, severity: "major", title: "Validate the input" }, start);
  const run = reserveRun(db, { card_id: card, kind: "fix", base_sha: base, deadline_at: start }, start);
  transitionRun(db, run.id, "starting", start, "test");
  transitionRun(db, run.id, "running", start, "test");
  const { launch_key } = run;
  assert.equal(applyFact(db, { type: "RunReported", card_id: card, launch_key,
    result: { head_sha: fix, addressed: [finding] } }, start, policy, "agent").reason, "applied");
  let time = start;
  let baseChecks = 0;
  const { source } = fakeGitHub((url) => {
    if (url.pathname === issuesPath) return Response.json([issue(1)]);
    if (url.pathname.endsWith("/pulls/7")) return Response.json({ number: 7, state: "closed", merged: true, head: { sha: head } });
    if (url.pathname.endsWith(`/compare/${base}...${fix}`)) {
      return ++baseChecks === 1 ? new Response(null, { status: 503 })
        : Response.json({ status: "ahead", merge_base_commit: { sha: base } });
    }
    assert.ok(url.pathname.endsWith(`/compare/${fix}...${head}`));
    return Response.json({ status: "ahead", merge_base_commit: { sha: fix } });
  }, () => time);
  const sync = () => syncProjectTasks(db, project, source, { at: time, applyFact: (fact) => applyTaskFact(db, fact, time, policy) });
  await sync();
  assert.equal(getCard(db, card)?.stage, "fix");
  assert.equal(listFindings(db, review.id)[0]?.fixed_by_run_id, null);
  time += 60_000;
  assert.equal(applyFact(db, { type: "PublicationDeadlinePassed", card_id: card, run_id: run.id, deadline_at: time },
    time, policy, "engine").reason, "applied");
  await sync();
  assert.equal(baseChecks, 1);
  assert.ok(db.prepare("SELECT 1 FROM needs_owner WHERE kind = 'fix_not_published' AND resolved_at IS NULL").get());
  time += 10 * 60_000;
  await sync();
  assert.equal(baseChecks, 2);
  assert.equal(getCard(db, card)?.stage, "done");
  assert.equal(getCard(db, card)?.publication_run_id, null);
  assert.equal(listFindings(db, review.id)[0]?.fixed_by_run_id, run.id);
  assert.equal(db.prepare("SELECT 1 FROM needs_owner WHERE kind = 'fix_not_published' AND resolved_at IS NULL").get(), undefined);
});

test("E29: a single PR miss preserves the active approval path and only consecutive misses invalidate", async (t) => {
  const { db, project } = setup(t);
  const policy = defaultPolicy("test");
  const sha = "a".repeat(40);
  const card = insertCard(db, { project_id: project, source_key: "1", title: "Review", url: `https://github.com/${repo}/issues/1` }, start, "test");
  setCardStage(db, card, { stage: "review", waiting_on: "agent", at: start, actor: "test" });
  setCardPullRequest(db, card, { pr_number: 7, head_sha: sha });
  const run = reserveRun(db, { card_id: card, kind: "review", base_sha: sha, deadline_at: start + 100 }, start);
  transitionRun(db, run.id, "starting", start, "test");
  transitionRun(db, run.id, "running", start, "test");

  let status = 200;
  let time = start;
  const route: Route = (url) => {
    if (url.pathname === issuesPath) return Response.json([issue(1)]);
    assert.ok(url.pathname.endsWith("/pulls/7"), url.pathname);
    return status === 404 ? new Response(null, { status }) : Response.json({ number: 7, state: "open", head: { sha } });
  };
  let source = fakeGitHub(route, () => time).source;
  const sync = () => syncProjectTasks(db, project, source, {
    at: ++time, applyFact: (fact) => applyTaskFact(db, fact, time, policy),
  });
  await sync();
  status = 404;
  assert.ok(!(await sync()).some(({ fact }) => fact.kind === "PullRequestObserved"));
  assert.equal(getCard(db, card)?.task_pull_request, JSON.stringify([7, "open", sha]));
  time += 15 * 60_000 + 1;
  source = fakeGitHub(route, () => time).source;
  assert.ok(!(await sync()).some(({ fact }) => fact.kind === "PullRequestObserved"), "a miss expires across a restart");
  assert.equal(getCard(db, card)?.task_pull_request, JSON.stringify([7, "open", sha]));
  const { launch_key } = run;
  assert.equal(applyFact(db, {
    type: "RunReported", card_id: card, launch_key, result: { verdict: "approve", reviewed_sha: sha, findings: [] },
  }, ++time, policy, "agent").reason, "applied");
  assert.equal(getCard(db, card)?.stage, "merge");

  status = 200;
  await sync();
  assert.equal(getCard(db, card)?.task_pull_request, JSON.stringify([7, "open", sha]));
  assert.equal(db.prepare("SELECT kind FROM needs_owner WHERE resolved_at IS NULL AND card_id = ?").get(card)?.kind, "ready_to_merge");

  status = 404;
  assert.ok(!(await sync()).some(({ fact }) => fact.kind === "PullRequestObserved"), "200 reset the prior miss");
  const second = await sync();
  assert.ok(second.some(({ fact }) => fact.kind === "PullRequestObserved" && fact.state === "missing"));
  assert.equal(getCard(db, card)?.task_pull_request, JSON.stringify([7, "missing", null]));
});

test("PR miss expiry is derived from the configured poll interval", async () => {
  const intervalMs = 20 * 60_000;
  const poll = { lane: "pulls", intervalMs } as const;
  let now = start;
  const { source } = fakeGitHub(() => new Response(null, { status: 404 }), () => now);
  const targets = { issues: [], pullRequests: [7] };
  const first = await source.readChanges(repo, null, targets, undefined, undefined, poll);
  now += 2.5 * intervalMs;
  const withinWindow = await source.readChanges(repo, first.cursor, targets, undefined, undefined, poll);
  assert.deepEqual(withinWindow.missingPullRequests, [7]);
  now += 3 * intervalMs + 1;
  const stale = await source.readChanges(repo, withinWindow.cursor, targets, undefined, undefined, poll);
  assert.deepEqual(stale.missingPullRequests, []);
});
