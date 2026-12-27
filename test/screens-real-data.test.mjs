import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SCENARIOS } from "./fixtures/now/scenarios.ts";
import { activeTags, mountBrowser } from "./support/mount-browser.mjs";
import { dispatch, ORIGIN, session } from "./support/server-http.ts";
import { databaseNowWorld, seedNow } from "./support/server-worlds.ts";

const SCREENS = ["now", "settings"];

function writeStaleSamples(out) {
  for (const screen of SCREENS) {
    const stale = join(out, screen, "sample");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "serve.js"), "export const fixture = 'stale sample asset';\n");
  }
}

function build(t) {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "app-screens-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const out = join(directory, "dist");
  for (const path of ["src", "config", "package.json", "tsconfig.json"]) {
    cpSync(join(repo, path), join(directory, path), { recursive: true });
  }
  symlinkSync(join(repo, "node_modules"), join(directory, "node_modules"), "junction");
  writeStaleSamples(out);
  execFileSync("npm", ["run", "build"], { cwd: directory });
  return {
    directory, out, root: pathToFileURL(directory + "/"),
    load: (path, instance = "") => import(pathToFileURL(join(out, path)).href + instance),
  };
}

async function signInBrowser(ctx, html, request, options) {
  const page = mountBrowser(ctx, { ...options, html });
  const moduleTag = [...activeTags(html)].find(([tag, attrs]) =>
    tag === "script" && attrs.get("type") === "module" && attrs.has("src"));
  const modulePath = moduleTag?.[1].get("src");
  assert.ok(modulePath, "the sign-in page declares a module script");
  const button = page.document.getElementById("sign-in-submit");
  assert.ok(button?.tagName === "BUTTON", "the sign-in page has a submit button");
  const script = await request(modulePath);
  assert.equal(script.statusCode, 200, modulePath);
  const source = encodeURIComponent(script.chunks.join(""));
  // Import the served module separately for each document so it binds to the current DOM.
  await import(`data:text/javascript,${source}#${encodeURIComponent(ctx.name)}`);
  const form = page.document.getElementById("sign-in-form");
  const login = page.document.getElementById("login-name");
  const passwordInput = page.document.getElementById("login-password");
  const error = page.document.getElementById("sign-in-error");
  return {
    page,
    async signIn(name, value) {
      assert.equal(button.disabled, false);
      login.value = name;
      passwordInput.value = value;
      const event = new Event("submit", { cancelable: true });
      await form.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(passwordInput.value, "");
      return error.textContent;
    },
  };
}

function browserOptions(request, replies = []) {
  return {
    search: "?scenario=edges",
    meta: { 'meta[name="app-sample-scenarios"]': "edges,empty" },
    fetch: async (path, options) => {
      const response = await request(path, {
        method: options?.method,
        raw: options?.body,
        headers: Object.fromEntries(new Headers(options?.headers)),
      });
      replies.push(response);
      return new Response(response.chunks.join("") || null, { status: response.statusCode });
    },
  };
}

async function subscribe(page, request, index, after) {
  const source = await page.stream(index);
  const url = new URL(source.url, ORIGIN);
  assert.equal(url.searchParams.get("after"), String(after));
  assert.deepEqual([...url.searchParams.keys()].sort(), ["access", "after", "boot"]);
  const response = await request(source.url);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  source.disconnect = () => response.destroy();
  source.onopen();

  let read = 0;
  return {
    drop() { source.onerror(); },
    receive() {
      for (const chunk of response.chunks.slice(read)) source.onmessage({ data: chunk.slice("data: ".length) });
      read = response.chunks.length;
    },
  };
}

test("production screens render SQLite snapshots and live changes from the compiled app", { timeout: 20_000 }, async (t) => {
  const compiled = build(t);
  const { createConfiguredApp } = await compiled.load("index.js");
  const { loadAssets } = await compiled.load("server/assets.js");
  const { recordBatchForecast } = await compiled.load("insights/batch-data.js");
  const {
    addCardToBatch, addFinding, addSlot, getBatch, getHost, getNeedsOwner, insertBatch, insertCard, insertHost, insertProject,
    listCardRuns, openDatabase, openNeedsOwner, recordEvent, recordOwnerAction, reserveRun, setBatchState, setCardPullRequest,
    setCardStage, setHostRuntimeHealth, transitionRun, updateCardDetails,
  } = await compiled.load("db/index.js");
  const { updateCardTaskPullRequest } = await compiled.load("db/task-source.js");
  const { bootstrapAdmin } = await compiled.load("auth/index.js");
  const now = Date.UTC(2026, 1, 2, 12);

  function openApp(ctx, screen, options = {}) {
    const db = openDatabase(join(compiled.directory, screen + ".db"));
    const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => now, asset: loadAssets(compiled.root), ...options }, {}, () => {
      throw new Error("Outbound network is disabled for this test.");
    });
    ctx.after(() => { app.close(); db.close(); });
    return { app, db };
  }

  function application(ctx, screen) {
    const { app, db } = openApp(ctx, screen);
    const admin = session(db, "fixture-admin", "admin", now);
    return { app, db, admin, request: (path, request) => dispatch(app.handler, path, { ...admin, ...request }) };
  }

  await t.test("Now starts empty, renders seeded rows, and opens the updated drawer after replay", async (ctx) => {
    const { app, db, admin, request } = application(ctx, "now");
    const page = mountBrowser(ctx, browserOptions(request));
    const document = await request("/?scenario=edges");
    assert.equal(document.statusCode, 200);
    assert.match(document.chunks.join(""), /<script type="module" src="\/app\/web\/main.js"/);
    await compiled.load("web/main.js");
    await page.settled();
    assert.deepEqual(page.requests, ["/api/now"]);
    assert.match(page.root.html, /No cards yet\. <a href="\/settings#projects">Add a project in Settings/);
    assert.match(page.root.html, /No servers yet\. <a href="\/settings#servers">Add servers in Settings/);
    const first = await subscribe(page, request, 0, 0);

    const id = app.write(() => {
      const project = insertProject(db, { name: "Screen project", repo: "example/screen-project" }, now, admin.id);
      insertHost(db, { name: "screen-worker" }, now, admin.id);
      return insertCard(db, {
        project_id: project, source_key: "24", title: "Verify the real board",
        url: "https://github.com/example/screen-project/issues/24", external_url: "https://github.com/example/guide",
      }, now, "fixture");
    });
    first.receive();
    assert.match(page.root.html, /Verify the real board/);
    assert.match(page.root.html, /screen-worker/);

    first.drop();
    app.write(() => updateCardDetails(db, id, {
      title: "Verify the board after reconnect", url: "https://github.com/example/screen-project/issues/24",
      size: "s", risk: "low",
    }));
    const second = await subscribe(page, request, 1, 1);
    second.receive();
    assert.deepEqual(page.requests, ["/api/now"]);
    assert.match(page.root.html, /Verify the board after reconnect/);
    page.click({ card: String(id) });
    assert.match(page.root.html, /data-drawer/);
    assert.match(page.root.html, /id="drawer-title">#24 Verify the board after reconnect<\/h2>/);
    assert.match(page.root.html, /href="https:\/\/github.com\/example\/guide"/);
    assert.deepEqual(page.requests, ["/api/now"]);
  });

  await t.test("Settings starts empty, renders live rows and posts a server command", async (ctx) => {
    const { app, db, admin, request } = application(ctx, "settings");
    const replies = [];
    const page = mountBrowser(ctx, { ...browserOptions(request, replies), hash: "#projects" });
    const document = await request("/settings?scenario=edges");
    assert.equal(document.statusCode, 200);
    assert.match(document.chunks.join(""), /<script type="module" src="\/app\/web\/settings-main.js"/);
    await compiled.load("web/settings-main.js");
    await page.settled();
    assert.deepEqual(page.requests, ["/api/settings"]);
    assert.match(page.root.html, /No projects yet\. Add a GitHub repository/);
    page.section("servers");
    assert.match(page.root.html, /No servers yet\. Add a worker server and a separate reviewer server/);
    const stream = await subscribe(page, request, 0, 0);
    const host = app.write(() => {
      insertProject(db, { name: "Screen project", repo: "example/screen-project" }, now, admin.id);
      const host = insertHost(db, { name: "screen-worker" }, now, admin.id);
      addSlot(db, host, "worker", now, admin.id);
      return host;
    });
    stream.receive();
    assert.match(page.root.html, /screen-worker/);
    assert.match(page.root.html, /Worker slots: 0 busy of 1/);
    assert.match(page.root.html, /data-act="enable" data-id="\d+" data-enabled="false"/);
    page.click({ act: "enable", id: String(host), enabled: "false" });
    await page.settled();
    assert.equal(replies.at(-1).statusCode, 202, "the Settings browser command reached the server");
    assert.equal(getHost(db, host).enabled, 0);
    stream.receive();
    assert.match(page.root.html, /data-act="enable" data-id="\d+" data-enabled="true"/);
    page.section("projects");
    assert.match(page.root.html, /example\/screen-project/);
  });

  await t.test("Now posts a decision from the board", async (ctx) => {
    const { app, db, admin, request } = application(ctx, "decision");
    app.write(() => seedNow(db, databaseNowWorld(SCENARIOS.edges(now))));
    const replies = [];
    const page = mountBrowser(ctx, browserOptions(request, replies));
    await compiled.load("web/main.js", "?decision");
    await page.settled();
    const stream = await subscribe(page, request, 0, 1);
    assert.match(page.root.html, /data-act="decide" data-need="404" data-option="cancel_retry"/);
    page.click({ act: "decide", need: "404", option: "cancel_retry", place: "board" });
    await page.settled();
    assert.equal(replies.at(-1).statusCode, 202, "the Now browser decision reached the server");
    assert.equal(getNeedsOwner(db, 404).resolved_by, admin.id);
    stream.receive();
    assert.doesNotMatch(page.root.html, /data-act="decide" data-need="404"/);
  });

  await t.test("Insights uses its signed-in page and reports an empty installation honestly", async (ctx) => {
    const { app, db } = openApp(ctx, "insights-empty");
    const viewer = session(db, "fixture-insights-viewer", "viewer", now);
    const request = (path, options) => dispatch(app.handler, path, { ...viewer, ...options });
    const guest = await dispatch(app.handler, "/insights", { headers: { accept: "text/html" } });
    assert.equal(guest.statusCode, 302);
    assert.equal(guest.headers.get("location"), "/sign-in?next=/insights");
    assert.equal((await dispatch(app.handler, "/api/insights")).statusCode, 401);
    assert.equal((await dispatch(app.handler, "/app/web/insights-main.js")).statusCode, 401);
    const document = await request("/insights");
    assert.equal(document.statusCode, 200);
    assert.match(document.chunks.join(""), /<script type="module" src="\/app\/web\/insights-main.js"/);
    assert.equal((await request("/app/web/insights-main.js")).statusCode, 200);
    const page = mountBrowser(ctx, browserOptions(request));
    await compiled.load("web/insights-main.js");
    await page.settled();
    assert.deepEqual(page.requests, ["/api/insights"]);
    assert.match(page.root.html, /href="\/insights" aria-current="page">Insights/);
    assert.match(page.root.html, /href="\/insights\?view=weekly">Weekly report/);
    assert.match(page.root.html, /0 cards with measured time/);
    assert.match(page.root.html, /Not enough data · 0 completed batches/);
  });

  await t.test("gate advice is escaped on the board, in the drawer and in Insights", async (ctx) => {
    const { app, db, request } = application(ctx, "gate-advice");
    const reason = '<img src=x onerror="alert(1)">';
    const next = '<svg onload="alert(2)">';
    const head = "a".repeat(40);
    const cancelledText = "Cancelled advice fixture";
    const id = app.write(() => {
      const at = now - 1000;
      const project = insertProject(db, { name: "Gate project", repo: "example/gate" }, at);
      const card = insertCard(db, { project_id: project, source_key: "1", title: "Gate task",
        url: "https://github.com/example/gate/issues/1" }, at, "fixture");
      setCardPullRequest(db, card, { pr_number: 1, head_sha: head });
      updateCardTaskPullRequest(db, card, JSON.stringify([1, "open", head]));
      setCardStage(db, card, { stage: "review", waiting_on: "agent", at, actor: "fixture" });
      const review = reserveRun(db, { card_id: card, kind: "review", review_pr_number: 1, base_sha: head,
        deadline_at: now + 1 }, at);
      transitionRun(db, review.id, "starting", at, "fixture");
      transitionRun(db, review.id, "succeeded", at, "fixture", {
        head_sha: head, result: { verdict: "approve", reviewed_sha: head, findings: [] },
      });
      db.prepare("INSERT INTO gate_review (card_id, review_run_id, pr_number, head_sha) VALUES (?, ?, 1, ?)")
        .run(card, review.id, head);
      setCardStage(db, card, { stage: "gate", waiting_on: "owner", at, actor: "fixture" });
      for (const state of ["cancelled", "succeeded"]) {
        const gate = db.prepare(`INSERT INTO gate_attempt
          (card_id, review_run_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, started_at, deadline_at)
          VALUES (?, ?, 1, ?, 'main', ?, ?, ?, ?)`)
          .run(card, review.id, head, "b".repeat(40), "c".repeat(40), at, now + 1).lastInsertRowid;
        db.prepare("UPDATE gate_attempt SET state = 'failed', failure = 'failed', finished_at = ? WHERE id = ?").run(at + 1, gate);
        db.prepare("INSERT INTO gate_triage (gate_attempt_id, evidence) VALUES (?, '{}')").run(gate);
        const triage = reserveRun(db, { card_id: card, kind: "triage", base_sha: head, deadline_at: now + 1 }, at + 1);
        db.prepare("UPDATE gate_triage SET run_id = ? WHERE gate_attempt_id = ?").run(triage.id, gate);
        transitionRun(db, triage.id, "starting", at + 1, "fixture");
        transitionRun(db, triage.id, state, at + 2, "fixture", { result: state === "succeeded"
          ? { category: "change_defect", confidence: "high", reason, next_step: next }
          : { category: "unknown", confidence: "high", reason: cancelledText, next_step: cancelledText },
        });
        if (state === "cancelled") db.prepare("UPDATE gate_attempt SET invalidated_at = ? WHERE id = ?").run(at + 2, gate);
      }
      const event = recordEvent(db, { kind: "fixture", actor: "fixture", card_id: card, at });
      openNeedsOwner(db, { card_id: card, kind: "gate_failed", reason: "A gate failed.",
        options: ["retry_gate", "hold", "drop"], cause_event_id: event }, at);
      return card;
    });

    const snapshot = (await request("/api/now")).json();
    const gateNeed = snapshot.needs.find(({ kind }) => kind === "gate_failed");
    const { renderDrawer, renderNeed } = await compiled.load("web/view.js");
    const model = { openCardId: id, now, noteFor: null, pending: new Map(), drafts: new Map() };
    const insight = (await request("/api/insights")).json();
    assert.deepEqual(insight.triageCounts, { completed: 1, unknown: 0 });
    assert.equal(insight.triage.length, 1);
    const page = mountBrowser(ctx, browserOptions(request));
    await compiled.load("web/insights-main.js", "?gate-advice");
    await page.settled();
    const drawer = renderDrawer(model, snapshot);
    assert.match(drawer, /triage attempt 2 · succeeded/);
    assert.match(drawer, /triage · cancelled/);
    for (const html of [renderNeed(model, snapshot, gateNeed, "board"), drawer, page.root.html]) {
      assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
      assert.match(html, /&lt;svg onload=&quot;alert\(2\)&quot;&gt;/);
      assert.ok(!html.includes(reason) && !html.includes(next) && !html.includes(cancelledText));
    }
  });

  await t.test("the batch routing preview shows the eligible default, recorded evidence gaps and fresh capacity", async (ctx) => {
    const { app, db, request } = application(ctx, "routing-preview");
    const at = now - 1000;
    const head = "c".repeat(40);
    const project_id = insertProject(db, { name: "Routing project", repo: "example/routing" }, at);
    const batch = insertBatch(db, { project_id, name: "Routing <batch>", parallel_limit: 2 }, at);
    const implementation = insertHost(db, { name: "Fixture implementation" }, at, null);
    const reviewer = insertHost(db, { name: "Fixture reviewer" }, at, null);
    addSlot(db, implementation, "worker", at, null);
    addSlot(db, implementation, "reviewer", at, null);
    addSlot(db, reviewer, "reviewer", at, null);
    for (const host of [implementation, reviewer]) setHostRuntimeHealth(db, host, "online", at);
    const card = (number, title) => {
      const sourceKey = String(number);
      return insertCard(db, {
        project_id, source_key: sourceKey, title, size: "s", risk: "low", waiting_on: "slot",
        url: `https://github.com/example/routing/issues/${number}`,
      }, at, "test");
    };
    const finishRun = (cardId, kind, host_id, base_sha) => {
      const run = reserveRun(db, { card_id: cardId, kind, host_id, base_sha, deadline_at: now,
        runtime: "t3", model: "test-model", effort: "high" }, at + 1);
      transitionRun(db, run.id, "starting", at + 2, "test");
      transitionRun(db, run.id, "running", at + 3, "test");
      transitionRun(db, run.id, "succeeded", at + 4, "test", {
        head_sha: head, result: kind === "review" ? { verdict: "approve", reviewed_sha: head } : { head_sha: head },
        external_ref: `fixture-context-${cardId}-${kind}`,
      });
      return run.id;
    };
    const work = card(1, "Update <label>");
    addCardToBatch(db, { batch_id: batch, card_id: work, position: 0 }, at);
    const review = card(2, "Review current head");
    addCardToBatch(db, { batch_id: batch, card_id: review, position: 1 }, at);
    setCardPullRequest(db, review, { pr_number: 2, head_sha: head });
    updateCardTaskPullRequest(db, review, JSON.stringify([2, "open", head]));
    setCardStage(db, review, { stage: "review", waiting_on: "slot", at: at + 5, actor: "test" });
    finishRun(review, "work", implementation);

    for (const number of [3, 4, 5]) {
      const earlier = card(number, "Prior work");
      setCardPullRequest(db, earlier, { pr_number: number, head_sha: head });
      finishRun(earlier, "work", implementation);
      finishRun(earlier, "review", reviewer, head);
      setCardStage(db, earlier, { stage: "done", waiting_on: "nothing", at: at + 10, actor: "test" });
    }

    const snapshot = async (query = "") => {
      const reply = await request(`/api/insights${query}`);
      assert.equal(reply.statusCode, 200);
      return reply.json().routing;
    };
    const first = await snapshot();
    const [workCard, reviewCard] = first.batches[0].cards;
    assert.equal(workCard.cardId, work);
    assert.equal(workCard.decision, "keep_default");
    assert.equal(workCard.selectedRoute, String(implementation));
    assert.equal(workCard.defaultRoute.comparableCards, 0);
    assert.equal(workCard.screenedCards, 4);
    assert.equal(workCard.evidence, "unknown");
    assert.equal(workCard.alternative, null);
    assert.equal(workCard.offer, null);
    assert.equal(reviewCard.selectedRoute, String(reviewer), "the worker's reviewer slot is excluded");

    const search = "?routingChoice=expired";
    const page = mountBrowser(ctx, { ...browserOptions(request), search });
    const document = await request(`/insights${search}`);
    assert.equal(document.statusCode, 200);
    await compiled.load("web/insights-main.js", "?routing-preview");
    await page.settled();
    assert.deepEqual(page.requests, [`/api/insights${search}`]);
    assert.match(page.root.html, /The earlier alternative is no longer offered or eligible/);
    assert.match(page.root.html, /Routing &lt;batch&gt;/);
    assert.match(page.root.html, /Update &lt;label&gt;/);
    assert.match(page.root.html, /Preview choice only · Fixture implementation/);
    assert.match(page.root.html, /The engine decides the route at launch/);
    assert.match(page.root.html, /0 comparable cards/);
    assert.match(page.root.html, /Comparison unknown · usage unknown/);
    assert.match(page.root.html, /4 recorded cards screened/);
    assert.doesNotMatch(page.root.html, /Select alternative in preview/);

    app.write(() => setHostRuntimeHealth(db, reviewer, "offline", now));
    const fresh = await snapshot("?routingChoice=expired");
    assert.equal(fresh.choiceAccepted, false);
    assert.equal(fresh.batches[0].cards[1].reason, "server_offline");
    assert.equal(fresh.batches[0].cards[1].selectedRoute, null);
    assert.equal(getBatch(db, batch).state, "draft");
    assert.equal(listCardRuns(db, work).length, 0);
    assert.equal(listCardRuns(db, review)[0].state, "succeeded");

    app.write(() => setHostRuntimeHealth(db, reviewer, "online", now));
    const staleHead = "d".repeat(40);
    const finishStaleReview = () => {
      const run = reserveRun(db, {
        card_id: review, kind: "review", host_id: reviewer, base_sha: staleHead, deadline_at: now + 1000,
      }, now);
      transitionRun(db, run.id, "starting", now, "test");
      transitionRun(db, run.id, "running", now, "test");
      transitionRun(db, run.id, "succeeded", now, "test", { head_sha: staleHead, error_class: "stale_commit" });
    };
    app.write(finishStaleReview);
    assert.equal((await snapshot()).batches[0].cards[1].decision, "refresh_review");
    app.write(() => { finishStaleReview(); finishStaleReview(); });
    assert.equal((await snapshot()).batches[0].cards[1].decision, "wait");

    // A fix continuation takes priority over the earlier work card and describes the stored thread launch.
    app.write(() => setCardStage(db, review, { stage: "fix", waiting_on: "slot", at: now, actor: "test" }));
    const [waitingWork, fix] = (await snapshot()).batches[0].cards;
    assert.equal(waitingWork.decision, "wait");
    assert.equal(waitingWork.reason, "no_free_slot");
    assert.equal(waitingWork.selectedRoute, null);
    assert.equal(fix.selectedRoute, String(implementation));
    assert.equal(fix.defaultRoute.source, "thread_launch");
    assert.equal(fix.defaultRoute.model, "test-model");
    assert.equal(fix.defaultRoute.effort, "high");
  });

  await t.test("the preview spends one slot and one batch place in scheduler order", async (ctx) => {
    const { db, request } = application(ctx, "routing-capacity");
    const project_id = insertProject(db, { name: "Capacity project", repo: "example/capacity" }, now);
    const batch = insertBatch(db, { project_id, name: "One place", parallel_limit: 1 }, now);
    const host = insertHost(db, { name: "Fixture capacity" }, now, null);
    addSlot(db, host, "worker", now, null);
    setHostRuntimeHealth(db, host, "online", now);
    for (const [source_key, position] of [["1", 2], ["2", 1]]) {
      const card_id = insertCard(db, {
        project_id, source_key, title: source_key, risk: "low", url: `https://github.com/example/capacity/issues/${source_key}`,
      }, now, "test");
      addCardToBatch(db, { batch_id: batch, card_id, position }, now);
    }
    const reply = await request("/api/insights");
    assert.equal(reply.statusCode, 200);
    const [first, second] = reply.json().routing.batches[0].cards;
    assert.equal(first.title, "2");
    assert.equal(first.selectedRoute, String(host));
    assert.equal(second.title, "1");
    assert.equal(second.decision, "wait");
    assert.equal(second.reason, "batch_limit");
    assert.equal(second.selectedRoute, null);
    assert.equal(listCardRuns(db, first.cardId).length + listCardRuns(db, second.cardId).length, 0);
  });

  await t.test("Insights keeps the forecast issued at start and scores it after the batch finishes", async (ctx) => {
    const minute = 60_000;
    let at = now;
    const { app, db } = openApp(ctx, "insights-activity", { now: () => at });
    const operator = session(db, "fixture-insights-operator", "operator", now);
    const request = (path, options) => dispatch(app.handler, path, { ...operator, ...options });
    const project = insertProject(db, { name: "Forecast project", repo: "example/forecast" }, now - 90 * minute);
    const other = insertProject(db, { name: "Other project", repo: "example/other" }, now - 90 * minute);
    function pastBatch(project_id, name, minutesAgo, duration, state = "done") {
      const started = now - minutesAgo * minute;
      const batch = insertBatch(db, { project_id, name }, started);
      setBatchState(db, batch, "running", started);
      if (state !== "running") setBatchState(db, batch, state, started + duration * minute);
      return batch;
    }
    const ids = app.write(() => {
      pastBatch(project, "Earliest batch", 80, 4);
      const thin = pastBatch(project, "Thin history", 70, 6);
      pastBatch(project, "Third batch", 60, 8);
      pastBatch(other, "Unrelated batch", 50, 1);
      const retrospective = pastBatch(project, "Historical batch", 45, 9);
      const stopped = pastBatch(project, "Stopped batch", 40, 2, "stopped");
      const open = pastBatch(project, "Still running", 30, 0, "running");
      const batch = insertBatch(db, { project_id: project, name: "New <batch>" }, now - minute);
      const card = insertCard(db, {
        project_id: project, source_key: "42", title: "Measure activity", url: "https://github.com/example/forecast/issues/42",
      }, now - minute, "fixture");
      return { batch, card, thin, retrospective, stopped, open };
    });
    const command = (body) => request(`/api/batches/${ids.batch}/command`, { method: "POST", body });
    assert.equal((await command({ command: "add", cardId: ids.card })).statusCode, 202);
    assert.equal((await command({ command: "start" })).statusCode, 202);

    async function snapshot() {
      const response = await request("/api/insights");
      assert.equal(response.statusCode, 200);
      return response.json();
    }
    const started = (await snapshot()).batches.find((row) => row.id === ids.batch);
    assert.equal(started.source, "recorded");
    assert.equal(started.sampleSize, 4);
    assert.equal(started.forecast.typicalFinishAt, now + 7 * minute);
    assert.equal(started.forecast.historicalP80FinishAt, now + 9 * minute);
    assert.equal(started.actualFinishAt, null);
    assert.equal(started.score, null);

    app.write(() => {
      pastBatch(project, "Late-arriving history", 25, 2);
      const previous = pastBatch(project, "Previous recorded batch", 20, 0, "running");
      recordBatchForecast(db, previous);
      setBatchState(db, previous, "done", now - 10 * minute);
    });
    at = now + minute;
    assert.equal((await command({ command: "pause" })).statusCode, 202);
    at = now + 2 * minute;
    assert.equal((await command({ command: "resume" })).statusCode, 202);
    at = now + 9 * minute;
    assert.equal((await command({ command: "remove", cardId: ids.card })).statusCode, 202);
    at = now + 8 * minute;
    const beforeFinish = (await snapshot()).batches.find((row) => row.id === ids.batch);
    assert.equal(beforeFinish.actualFinishAt, null);
    assert.equal(beforeFinish.score, null);
    at = now + 9 * minute;
    app.write(() => {
      const review = reserveRun(db, { card_id: ids.card, kind: "review", deadline_at: now + 30 * minute }, now + minute);
      transitionRun(db, review.id, "starting", now + 2 * minute, "fixture");
      transitionRun(db, review.id, "failed", now + 5 * minute, "fixture");
      addFinding(db, { run_id: review.id, severity: "major", title: "Fixture finding" }, now + 5 * minute);
      setCardStage(db, ids.card, { stage: "review", waiting_on: "agent", at: now + 2 * minute, actor: "fixture" });
      setCardStage(db, ids.card, { stage: "fix", waiting_on: "slot", at: now + 5 * minute, actor: "fixture" });
    });
    const completed = await snapshot();
    const batch = completed.batches.find((row) => row.id === ids.batch);
    assert.deepEqual(batch.forecast, started.forecast);
    assert.equal(batch.sampleSize, 4);
    assert.equal(batch.actualFinishAt, now + 9 * minute);
    assert.deepEqual(batch.score, { errorMs: 2 * minute, absoluteErrorMs: 2 * minute, finishedWithinHistoricalP80: true });
    const thin = completed.batches.find((row) => row.id === ids.thin);
    assert.equal(thin.source, "historical");
    assert.equal(thin.sampleSize, 1);
    assert.equal(thin.forecast, null);
    assert.equal(thin.score, null);
    const historical = completed.batches.find((row) => row.id === ids.retrospective);
    assert.equal(historical.source, "historical");
    assert.equal(historical.forecast.typicalFinishAt, now - 39 * minute);
    assert.equal(historical.actualFinishAt, now - 36 * minute);
    assert.equal(historical.score, null);
    const stopped = completed.batches.find((row) => row.id === ids.stopped);
    assert.equal(stopped.actualFinishAt, null);
    assert.equal(stopped.score, null);
    const open = completed.batches.find((row) => row.id === ids.open);
    assert.equal(open.sampleSize, 4);
    assert.equal(open.actualFinishAt, null);
    assert.equal(open.score, null);
    assert.equal(completed.activity.timedCards, 1);
    assert.equal(completed.activity.cardTimeMs.agent, 3 * minute);
    assert.equal(completed.activity.timedRuns, 1);
    assert.equal(completed.activity.runTimeMs.review, 3 * minute);
    assert.equal(completed.activity.reviewFindings.major, 1);
    assert.equal(completed.activity.ownerDecisions, 0);

    const page = mountBrowser(ctx, browserOptions(request));
    await compiled.load("web/insights-main.js", "?measured");
    await page.settled();
    const comparison = page.root.html.match(/id="forecast-comparison-title">.*?<\/table>/s)?.[0] ?? "";
    assert.match(comparison, /Forecast error by project/);
    assert.match(comparison, /<th scope="row">Forecast project<\/th><td>2 min<\/td>\s*<td>4 min<\/td>\s*<td>−2 min<\/td><td>2<\/td>/);
    assert.match(comparison, /<th scope="row">Other project<\/th><td>—<\/td>\s*<td>—<\/td>\s*<td>Insufficient data<\/td><td>0<\/td>/);
    assert.match(page.root.html, /id="forecast-comparison-title".*?aria-labelledby="forecasts-title" tabindex="0"/s);
    assert.match(page.root.html, /New &lt;batch&gt;/);
    assert.match(page.root.html, /Recorded at start/);
    assert.match(page.root.html, /2 min late/);
    assert.match(page.root.html, /4 completed batches/);
    assert.match(page.root.html, /1 completed batch <small>3 needed/);
    assert.match(page.root.html, /Unknown · awaiting finish/);
    const historicalRow = page.root.html.match(/<tr>\s*<th scope="row">Historical batch.*?<\/tr>/s)?.[0] ?? "";
    assert.match(historicalRow, /<td>Unknown\s*<small>Historical estimate<\/small><\/td>/);
    const stoppedRow = page.root.html.match(/<tr>\s*<th scope="row">Stopped batch.*?<\/tr>/s)?.[0] ?? "";
    assert.match(stoppedRow, /Forecast project · stopped/);
    assert.match(stoppedRow, /<td>Unknown<\/td>\s*<td>Unknown\s*<small>Historical estimate<\/small><\/td>/);
    assert.match(page.root.html, /<h3>Card time by wait reason<\/h3>/);
    assert.match(page.root.html, /<h3>Run time since dispatch<\/h3>/);
    assert.doesNotMatch(page.root.html, /<table aria-labelledby="forecasts-title">/);
    assert.match(page.root.html, /<dt>Review<\/dt><dd>3 min<\/dd>/);
  });

  await t.test("Insights applies the snapshot cutoff before limiting the recent batches", async (ctx) => {
    const { app, db, request } = application(ctx, "insights-cutoff");
    app.write(() => {
      const project_id = insertProject(db, { name: "Cutoff project", repo: "example/cutoff" }, now);
      for (let offset = 0; offset <= 21; offset++) {
        const at = now + offset;
        const batch = insertBatch(db, { project_id, name: offset === 0 ? "Visible batch" : "Future batch" }, at);
        setBatchState(db, batch, "running", at);
      }
    });
    const response = await request("/api/insights");
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().batches.map((batch) => batch.name), ["Visible batch"]);
  });

  await t.test("the weekly report compares calendar weeks and renders measured activity for a viewer", async (ctx) => {
    const timezone = "America/New_York";
    const previous = Date.UTC(2026, 1, 23, 5);
    const from = Date.UTC(2026, 2, 2, 5);
    const until = Date.UTC(2026, 2, 9, 4);
    const at = Date.UTC(2026, 2, 11, 12);
    const minute = 60_000;
    const { app, db } = openApp(ctx, "weekly-report", { now: () => at, timezone });
    const viewer = session(db, "fixture-weekly-viewer", "viewer", at);
    const operator = session(db, "fixture-weekly-operator", "operator", at);
    const request = (path, options) => dispatch(app.handler, path, { ...viewer, ...options });
    const search = "?view=weekly&week=2026-03-08";
    const pagePath = "/insights" + search;
    const apiPath = "/api" + pagePath;
    const guestPage = await dispatch(app.handler, pagePath, { headers: { accept: "text/html" } });
    assert.equal(guestPage.statusCode, 302);
    assert.equal(guestPage.headers.get("location"), "/sign-in?next=/insights");
    assert.equal((await dispatch(app.handler, apiPath)).statusCode, 401);
    assert.equal((await request(pagePath)).statusCode, 200);

    const ids = app.write(() => {
      const project_id = insertProject(db, { name: "Measured project", repo: "example/measured" }, previous - 400 * minute);
      const thinProject = insertProject(db, { name: "New project", repo: "example/thin" }, previous);
      function batch(name, start, finish, recorded = true, project = project_id) {
        const id = insertBatch(db, { project_id: project, name }, start);
        setBatchState(db, id, "running", start);
        if (recorded) recordBatchForecast(db, id);
        if (finish !== null) setBatchState(db, id, "done", finish);
        return id;
      }
      for (const [start, length] of [[previous - 30 * minute, 4], [previous - 20 * minute, 6], [previous - 10 * minute, 8]]) {
        batch("Forecast training", start, start + length * minute);
      }
      batch("Prior batch", previous + minute, previous + 10 * minute);
      const stillOpen = batch("Open from a prior week", previous + 60 * minute, null, true, thinProject);
      const carryover = batch("Carryover", from - 10 * minute, from);
      const measured = batch("Measured <batch>", from + minute, from + 4 * minute);
      const legacy = batch("Legacy batch", from + 20 * minute, from + 30 * minute, false);
      const later = batch("Finishes next week", from + 30 * minute, until);
      const thin = batch("Thin history", from + 40 * minute, null, true, thinProject);
      for (let offset = 1; offset <= 21; offset++) batch(`Other batch ${offset}`, from + (40 + offset) * minute, null, true, thinProject);
      batch("Starts next week", until, null, true, thinProject);

      const card = insertCard(db, { project_id, source_key: "9", title: "Measured card", url: "https://github.com/example/measured/issues/9" },
        from - 10 * minute, "fixture");
      setCardStage(db, card, { stage: "review", waiting_on: "owner", at: from - 10 * minute, actor: "fixture" });
      setCardStage(db, card, { stage: "fix", waiting_on: "agent", at: from + 20 * minute, actor: "fixture" });
      setCardStage(db, card, { stage: "done", waiting_on: "nothing", at: from + 23 * minute, actor: "fixture" });
      const review = reserveRun(db, { card_id: card, kind: "review", deadline_at: until + minute }, from - 10 * minute);
      transitionRun(db, review.id, "starting", from - 9 * minute, "fixture");
      transitionRun(db, review.id, "failed", from + 2 * minute, "fixture");
      addFinding(db, { run_id: review.id, severity: "minor", title: "Prior finding" }, from - 2 * minute);
      addFinding(db, { run_id: review.id, severity: "major", title: "Boundary finding" }, from);
      addFinding(db, { run_id: review.id, severity: "blocker", title: "Next week finding" }, until);
      const fix = reserveRun(db, { card_id: card, kind: "fix", deadline_at: from + 20 * minute }, from + 2 * minute);
      transitionRun(db, fix.id, "starting", from + 2 * minute, "fixture");
      transitionRun(db, fix.id, "failed", from + 4 * minute, "fixture");

      const cause = recordEvent(db, { kind: "fixture", card_id: card, at: from - minute, actor: "fixture" });
      const need = openNeedsOwner(db, { card_id: card, kind: "wait_overdue", reason: "Fixture decision", cause_event_id: cause }, from - minute);
      recordOwnerAction(db, { user_id: operator.id, card_id: card, kind: "fixture", needs_owner_id: need, at: from });
      recordOwnerAction(db, { user_id: operator.id, card_id: card, kind: "fixture", at: from + minute });
      return { carryover, measured, legacy, later, thin, stillOpen };
    });

    const response = await request(apiPath);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { week, previousWeek, batches } = response.json();
    assert.equal(week.from, from);
    assert.equal(week.until, until);
    assert.equal(week.observedUntil, until);
    assert.equal(previousWeek.from, previous);
    assert.equal(week.batchesInPeriod, 27);
    assert.equal(week.batchesStarted, 25);
    assert.equal(week.batchesCompleted, 3);
    assert.equal(previousWeek.batchesStarted, 3);
    assert.equal(previousWeek.batchesCompleted, 1);
    assert.equal(batches.length, 27);
    assert.equal(batches.some((batch) => batch.name === "Starts next week"), false);
    const findBatch = (id) => batches.find((batch) => batch.id === id);
    assert.equal(findBatch(ids.carryover).actualFinishAt, from);
    assert.equal(findBatch(ids.measured).sampleSize, 5);
    assert.equal(findBatch(ids.measured).score.errorMs, -5 * minute);
    assert.equal(findBatch(ids.legacy).source, "historical");
    assert.equal(findBatch(ids.legacy).score, null);
    assert.equal(findBatch(ids.later).actualFinishAt, null);
    assert.equal(findBatch(ids.later).outcome, null);
    assert.equal(findBatch(ids.thin).forecast, null);
    assert.equal(findBatch(ids.stillOpen).outcome, null);
    assert.equal(week.scoredForecasts, 2);
    assert.equal(week.meanAbsoluteErrorMs, 4 * minute);
    assert.equal(previousWeek.scoredForecasts, 1);
    assert.equal(previousWeek.meanAbsoluteErrorMs, 3 * minute);
    assert.equal(week.activity.cardTimeMs.owner, 20 * minute);
    assert.equal(previousWeek.activity.cardTimeMs.owner, 10 * minute);
    assert.equal(week.activity.runTimeMs.review, 2 * minute);
    assert.equal(previousWeek.activity.runTimeMs.review, 9 * minute);
    assert.equal(week.activity.fixAttemptsStarted, 1);
    assert.equal(previousWeek.activity.fixAttemptsStarted, 0);
    assert.deepEqual(week.activity.reviewFindings, { blocker: 0, major: 1, minor: 0, nit: 0 });
    assert.deepEqual(previousWeek.activity.reviewFindings, { blocker: 0, major: 0, minor: 1, nit: 0 });
    assert.equal(week.activity.ownerDecisions, 1);
    assert.equal(previousWeek.activity.ownerDecisions, 0);

    const page = mountBrowser(ctx, { ...browserOptions(request), search: `${search}&routingChoice=expired` });
    await compiled.load("web/insights-main.js", "?weekly");
    await page.settled();
    assert.deepEqual(page.requests, [apiPath]);
    assert.match(page.root.html, /<h1>Weekly report<\/h1>/);
    assert.match(page.root.html, /name="week" type="date" value="2026-03-02"/);
    const weekLinks = [...page.root.html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(Previous week|Next week)<\/a>/g)];
    assert.deepEqual(weekLinks.map(([, , label]) => label), ["Previous week", "Next week"]);
    for (const [[, href], monday] of [[weekLinks[0], "2026-02-23"], [weekLinks[1], "2026-03-09"]]) {
      const destination = href.replace("&amp;", "&");
      assert.equal(destination, `/insights?view=weekly&week=${monday}`);
      assert.equal((await request(destination)).statusCode, 200);
      const adjacent = await request(`/api${destination}`);
      assert.equal(adjacent.statusCode, 200);
      assert.equal(adjacent.json().week.startDate, monday);
    }
    assert.match(page.root.html, /Print report/);
    assert.match(page.root.html, /America\/New_York/);
    assert.match(page.root.html, /Mean absolute forecast error<\/th><td>4 min<\/td>\s*<td>3 min<\/td><td>\+1 min/);
    assert.match(page.root.html, /Waiting for the owner<\/th><td>20 min<\/td>\s*<td>10 min<\/td><td>\+10 min/);
    assert.match(page.root.html, /Measured &lt;batch&gt;/);
    assert.match(page.root.html, /5 min early/);
    assert.match(page.root.html, /Historical estimate/);
    assert.match(page.root.html, /0 completed batches <small>3 needed/);
  });

  await t.test("the weekly report handles empty and invalid selections", async (ctx) => {
    const { request } = application(ctx, "weekly-empty");
    const search = "?view=weekly&week=2026-01-25";
    const path = "/api/insights";
    assert.equal((await request(path + "?view=weekly&week=2026-02-30")).statusCode, 400);
    const empty = (await request(path + search)).json();
    assert.equal(empty.week.hasActivity, false);
    assert.equal(empty.previousWeek.hasActivity, false);
    assert.equal(empty.week.meanAbsoluteErrorMs, null);
    assert.deepEqual(empty.batches, []);
    const current = (await request(path + "?view=weekly")).json();
    assert.equal(current.week.startDate, "2026-02-02");
    assert.equal(current.week.observedUntil, now);
    assert.equal(current.previousWeek.observedUntil - current.previousWeek.from, now - current.week.from);

    const page = mountBrowser(ctx, { ...browserOptions(request), search });
    await compiled.load("web/insights-main.js", "?weekly-empty");
    await page.settled();
    assert.match(page.root.html, /No activity was recorded for the selected week/);
    assert.match(page.root.html, /Owner decisions<\/th><td>Unknown<\/td>\s*<td>Unknown<\/td><td>Not enough data/);
    assert.match(page.root.html, /Scored forecasts<\/th><td>Unknown<\/td>\s*<td>Unknown<\/td><td>Not enough data/);
    assert.match(page.root.html, /Mean absolute forecast error<\/th><td>Unknown<\/td>\s*<td>Unknown<\/td><td>Not enough data/);
    assert.match(page.root.html, /Waiting for the owner<\/th><td>Unknown<\/td>\s*<td>Unknown<\/td><td>Not enough data/);
    assert.match(page.root.html, /No recorded batches in this period/);
  });

  await t.test("a future weekly report shows Not started and keeps the prior week's measured data", async (ctx) => {
    const { app, db, request } = application(ctx, "weekly-future");
    app.write(() => {
      const project_id = insertProject(db, { name: "Weekly project", repo: "example/weekly" }, now - 20_000);
      const batch = insertBatch(db, { project_id, name: "Already completed" }, now - 20_000);
      setBatchState(db, batch, "running", now - 20_000);
      setBatchState(db, batch, "done", now - 10_000);
    });
    const search = "?view=weekly&week=2026-02-09";
    const serverPage = await request("/insights" + search);
    const response = await request("/api/insights" + search);
    assert.equal(serverPage.statusCode, 200);
    assert.equal(response.statusCode, 200);
    const { week, previousWeek, batches } = response.json();
    assert.equal(week.observedUntil, week.from);
    assert.equal(week.hasActivity, false);
    assert.deepEqual(batches, []);
    assert.equal(previousWeek.observedUntil, now);
    assert.equal(previousWeek.batchesCompleted, 1);

    const page = mountBrowser(ctx, { ...browserOptions(request), search, html: serverPage.chunks.join("") });
    await compiled.load("web/insights-main.js", "?weekly-future");
    await page.settled();
    assert.match(page.root.html, />Not started</);
    assert.doesNotMatch(page.root.html, /No activity was recorded|No recorded batches|No change/);
    assert.match(page.root.html, /Batches completed<\/th><td>Unknown<\/td>\s*<td>1<\/td><td>Not enough data/);
    assert.match(page.root.html, /Scored forecasts<\/th><td>Unknown<\/td>\s*<td>0<\/td><td>Not enough data/);
    assert.match(page.root.html, /Waiting for the owner<\/th><td>Unknown<\/td>\s*<td>Unknown<\/td><td>Not enough data/);
    assert.match(page.root.html, /Prior week measured through <time datetime="2026-02-02T12:00:00.000Z"/);
  });

  await t.test("a week in progress across the spring clock change excludes later prior-week events", async (ctx) => {
    const at = Date.UTC(2026, 2, 8, 16); // Sunday 12:00 EDT
    const previousCutoff = Date.UTC(2026, 2, 1, 16); // Sunday 11:00 EST
    const minute = 60_000;
    const { app, db } = openApp(ctx, "weekly-spring", { now: () => at, timezone: "America/New_York" });
    const viewer = session(db, "fixture-spring-viewer", "viewer", at);
    const request = (path, options) => dispatch(app.handler, path, { ...viewer, ...options });
    app.write(() => {
      const project_id = insertProject(db, { name: "Spring project", repo: "example/spring" }, previousCutoff - 10 * minute);
      const priorCard = insertCard(db, { project_id, source_key: "1", title: "Prior review", url: "https://github.com/example/spring/issues/1" },
        previousCutoff - 10 * minute, "fixture");
      const review = reserveRun(db, { card_id: priorCard, kind: "review", deadline_at: previousCutoff + 20 * minute }, previousCutoff - 10 * minute);
      transitionRun(db, review.id, "starting", previousCutoff - 8 * minute, "fixture");
      addFinding(db, { run_id: review.id, severity: "minor", title: "Before cutoff" }, previousCutoff - 1);
      addFinding(db, { run_id: review.id, severity: "major", title: "At cutoff" }, previousCutoff);
      addFinding(db, { run_id: review.id, severity: "blocker", title: "After cutoff" }, previousCutoff + 1);
      transitionRun(db, review.id, "failed", previousCutoff + 5 * minute, "fixture");
      setCardStage(db, priorCard, { stage: "done", waiting_on: "nothing", at: previousCutoff + 5 * minute, actor: "fixture" });

      const starts = Date.UTC(2026, 2, 8, 6, 45); // 01:45 EST
      const ends = Date.UTC(2026, 2, 8, 7, 15); // 03:15 EDT
      const card = insertCard(db, { project_id, source_key: "2", title: "Crosses the clock change", url: "https://github.com/example/spring/issues/2" },
        starts, "fixture");
      setCardStage(db, card, { stage: "working", waiting_on: "agent", at: starts, actor: "fixture" });
      setCardStage(db, card, { stage: "done", waiting_on: "nothing", at: ends, actor: "fixture" });
    });

    const search = "?view=weekly&week=2026-03-08";
    const response = await request("/api/insights" + search);
    assert.equal(response.statusCode, 200);
    const { week, previousWeek } = response.json();
    assert.equal(week.observedUntil, at);
    assert.equal(week.until, Date.UTC(2026, 2, 9, 4));
    assert.equal(week.activity.cardTimeMs.agent, 30 * minute);
    assert.equal(previousWeek.observedUntil, previousCutoff);
    assert.equal(previousWeek.activity.runTimeMs.review, 8 * minute);
    assert.deepEqual(previousWeek.activity.reviewFindings, { blocker: 0, major: 0, minor: 1, nit: 0 });

    const page = mountBrowser(ctx, { ...browserOptions(request), search });
    await compiled.load("web/insights-main.js", "?weekly-spring");
    await page.settled();
    assert.match(page.root.html, /Both weeks use the shorter available span/);
    assert.match(page.root.html, /Selected week measured through <time datetime="2026-03-08T16:00:00.000Z"/);
    assert.match(page.root.html, /Prior week measured through <time datetime="2026-03-01T16:00:00.000Z"/);
    assert.match(page.root.html, /Review findings<\/th><td>0<\/td>\s*<td>1<\/td><td>−1/);
    assert.match(page.root.html, /With an agent<\/th><td>30 min<\/td>\s*<td>0 s<\/td><td>\+30 min/);
  });

  await t.test("the public sign-in page posts to the auth endpoint and returns to Settings", async (ctx) => {
    const { renderPage } = await compiled.load("web/view.js");
    const { renderSettingsPage } = await compiled.load("web/settings-view.js");
    assert.match(renderPage({ view: "sign_in" }), /href="\/sign-in"/);
    assert.match(renderSettingsPage({ view: "sign_in" }), /href="\/sign-in\?next=\/settings"/);
    const delays = [];
    const origin = ORIGIN.replace("http:", "https:");
    const { app, db } = openApp(ctx, "login", {
      origins: [origin], waitForSignInDelay: async (ms) => { delays.push(ms); },
    });
    const request = (path, options) => dispatch(app.handler, path, {
      ...options, headers: { origin, ...options?.headers },
    });
    const passphrase = randomBytes(24).toString("base64url");
    const login = "first-admin";
    await bootstrapAdmin(db, login, passphrase, now);
    const expired = session(db, "former-viewer", "viewer", now - 11 * 86_400_000);
    const settingsEntry = await request("/settings", { headers: { accept: "text/html" } });
    assert.equal(settingsEntry.statusCode, 302);
    assert.equal(settingsEntry.headers.get("location"), "/sign-in?next=/settings");
    const nowEntry = await request("/", { headers: { accept: "text/html" } });
    assert.equal(nowEntry.statusCode, 302);
    assert.equal(nowEntry.headers.get("location"), "/sign-in");

    const path = String(settingsEntry.headers.get("location"));
    const html = await request(path);
    assert.equal(html.statusCode, 200);
    const markup = html.chunks.join("");
    assert.match(markup, /<form id="sign-in-form" method="post" action="\/api\/auth\/session"/);
    assert.match(markup, /<script type="module" src="\/app\/web\/sign-in.js"/);
    assert.match(markup, /type="password"[^>]+autocomplete="current-password"/);
    assert.equal(markup.includes(passphrase), false);
    assert.equal(markup.includes(login), false);
    assert.equal(html.headers.get("set-cookie"), undefined);
    assert.equal(html.headers.get("cache-control"), "no-store");
    assert.equal(html.headers.get("x-frame-options"), "DENY");
    assert.equal(html.headers.get("x-content-type-options"), "nosniff");
    assert.match(String(html.headers.get("content-security-policy")), /default-src 'self'.*form-action 'self'/);
    assert.equal(html.headers.get("strict-transport-security"), "max-age=31536000");
    assert.deepEqual((await request(path, { cookie: expired.cookie.replace("app-session", "__Host-app-session") })).chunks, html.chunks);
    assert.deepEqual((await request(path, { method: "HEAD" })).chunks, []);
    assert.equal((await request(path, { headers: { host: "unconfigured.invalid" } })).statusCode, 421);
    assert.equal((await request(path, { method: "POST" })).statusCode, 401);
    for (const asset of ["/app/web/sign-in.js", "/static/styles.css"]) {
      assert.equal((await request(asset)).statusCode, 200, asset);
    }
    for (const protectedPath of ["/app/web/main.js", "/app/web/settings-main.js", "/api/now", "/api/settings"]) {
      assert.equal((await request(protectedPath)).statusCode, 401, protectedPath);
    }
    const credentials = { name: login, password: passphrase };
    assert.equal((await request("/api/auth/session", { method: "POST", body: credentials, headers: { origin: "null" } })).statusCode, 403);
    assert.equal((await request("/api/auth/session", {
      method: "POST", body: credentials, headers: { "content-type": "application/x-www-form-urlencoded" },
    })).statusCode, 415);

    const replies = [];
    const browser = await signInBrowser(ctx, markup, request, {
      ...browserOptions(request, replies), search: new URL(path, origin).search,
    });
    const wrongPassword = randomBytes(24).toString("base64url");
    const incorrect = await browser.signIn(login, wrongPassword);
    assert.equal(incorrect, "The login name or password is incorrect.");
    assert.equal(await browser.signIn("nonexistent-viewer", wrongPassword), incorrect);
    assert.deepEqual(replies.map((response) => response.statusCode), [401, 401]);
    assert.deepEqual(replies.map((response) => response.chunks), [[], []]);
    assert.deepEqual(delays, [125, 250]);
    assert.deepEqual(browser.page.navigations, []);

    assert.equal(await browser.signIn(login, passphrase), "");
    assert.deepEqual(browser.page.requests, Array(3).fill("/api/auth/session"));
    assert.deepEqual(browser.page.navigations, ["/settings"]);
    const success = replies.at(-1);
    assert.equal(success.statusCode, 204);
    const header = String(success.headers.get("set-cookie"));
    assert.match(header, /^__Host-app-session=.*; HttpOnly; SameSite=Strict; Secure$/);
    const cookie = header.split(";")[0];
    assert.equal((await request("/settings", { cookie })).statusCode, 200);
    for (const [target, destination] of [
      [path, "/settings"],
      ["/sign-in?next=/insights", "/insights"],
      ["/sign-in?next=/", "/"],
      ["/sign-in", "/"],
      ["/sign-in?next=/unknown", "/"],
      ["/sign-in?next=https://github.com/example/settings", "/"],
      ["/sign-in?next=//other.invalid/settings", "/"],
    ]) {
      const alreadySignedIn = await request(target, { cookie });
      assert.equal(alreadySignedIn.statusCode, 302, target);
      assert.equal(alreadySignedIn.headers.get("location"), destination, target);
    }
  });

  const submitButton = /<button\b[^>]*\bid="sign-in-submit"[^>]*>.*?<\/button>/s;
  const moduleScript = /<script type="module"[^>]*><\/script>/;
  const missingButton = "the sign-in page has a submit button";
  const missingScript = "the sign-in page declares a module script";
  const signInMutations = [
    ["the submit button ID changes", 'id="sign-in-submit"', 'id="renamed-submit"', missingButton],
    ["the submit button is commented out", submitButton, "<!--\n$&\n-->", missingButton],
    ["the submit button is inside nested templates", submitButton, "<template><template>$&</template></template>", missingButton],
    ["the module script is commented out", moduleScript, "<!--\n$&\n-->", missingScript],
    ["the module script is inside a template", moduleScript, "<template>$&</template>", missingScript],
  ];
  for (const [mutation, target, replacement, message] of signInMutations) {
    await t.test("sign-in fails when " + mutation, async (ctx) => {
      const { app } = openApp(ctx, mutation.replaceAll(" ", "-"));
      const request = (path) => dispatch(app.handler, path);
      const html = await request("/sign-in");
      assert.equal(html.statusCode, 200);
      const markup = html.chunks.join("");
      const mutated = markup.replace(target, replacement);
      assert.notEqual(mutated, markup);
      await assert.rejects(signInBrowser(ctx, mutated, request, browserOptions(request)), {
        name: "AssertionError",
        message,
      });
    });
  }

  await t.test("sign-in uses Now for unrecognized return paths", async (ctx) => {
    const { app } = openApp(ctx, "login-fallback");
    const request = (path) => dispatch(app.handler, path);
    const html = await request("/sign-in");
    assert.equal(html.statusCode, 200);
    const browser = await signInBrowser(ctx, html.chunks.join(""), request, {
      search: "?next=//other.invalid/settings",
      fetch: async () => new Response(null, { status: 204 }),
    });
    await browser.signIn("first-admin", "placeholder");
    assert.deepEqual(browser.page.navigations, ["/"]);
  });

  await t.test("viewers on a fresh database are directed to an administrator for setup", async (ctx) => {
    const { db, request } = application(ctx, "viewer");
    const viewer = session(db, "fixture-viewer", "viewer", now);
    const { renderPage } = await compiled.load("web/view.js");
    const { renderSettingsPage } = await compiled.load("web/settings-view.js");
    const model = { view: "board", connection: { kind: "live" }, now, clockOffset: 0, pending: new Map(), brand: "" };
    const nowState = (await request("/api/now", viewer)).json();
    const board = renderPage({
      ...model, state: nowState, openCardId: null, noteFor: null, drafts: new Map(), activityOpen: false,
    });
    assert.match(board, /No cards yet\. An administrator can add a project in Settings/);
    assert.match(board, /No servers yet\. An administrator can add servers in Settings/);
    assert.doesNotMatch(board, /href="\/settings#(?:projects|servers)"/);
    const settings = { ...model, state: (await request("/api/settings", viewer)).json(), form: null };
    assert.match(renderSettingsPage({ ...settings, section: "projects" }), /No projects yet\. An administrator can add a GitHub repository/);
    assert.match(renderSettingsPage({ ...settings, section: "servers" }), /No servers yet\. An administrator can add a worker server/);
  });

  await t.test("the build cleans stale sample entry points", () => {
    for (const screen of SCREENS) {
      assert.equal(existsSync(join(compiled.out, screen, "sample")), false, "the production build excludes sample modules");
    }
  });

  await t.test("production ignores legacy selectors and refuses sample routes even with stale build files", async (ctx) => {
    writeStaleSamples(compiled.out);
    const { request } = application(ctx, "boundary");
    for (const path of ["/", "/settings", "/insights"]) {
      const page = await request(path);
      assert.equal(page.statusCode, 200);
      assert.deepEqual((await request(path + "?scenario=edges")).chunks, page.chunks);
      assert.doesNotMatch(page.chunks.join(""), /app-sample-scenarios|Sample data/);
    }
    for (const path of ["/api/now", "/api/settings", "/api/insights"]) {
      const response = await request(path);
      assert.equal(response.statusCode, 200);
      assert.deepEqual((await request(path + "?scenario=edges")).json(), response.json());
    }
    for (const path of ["/sample/agent/1", "/app/now/sample/serve.js", "/app/settings/sample/serve.js", "/docs/design/ui-draft.html"]) {
      assert.equal((await request(path)).statusCode, 404, `production served fixture path ${path}`);
    }
  });
});
