import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mountBrowser } from "./support/mount-browser.mjs";
import { dispatch, ORIGIN, session } from "./support/server-http.ts";

function build(t) {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "app-screens-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const out = join(directory, "dist");
  execFileSync(process.execPath, [join(repo, "node_modules/typescript/bin/tsc"), "--outDir", out], { cwd: repo });
  writeFileSync(join(directory, "package.json"), '{"type":"module"}');
  cpSync(join(repo, "src/web/static"), join(directory, "src/web/static"), { recursive: true });
  cpSync(join(repo, "config"), join(directory, "config"), { recursive: true });
  return {
    directory, out, root: pathToFileURL(directory + "/"),
    load: (path) => import(pathToFileURL(join(out, path)).href),
  };
}

function browserOptions(request) {
  return {
    search: "?scenario=edges",
    meta: { 'meta[name="app-sample-scenarios"]': "edges,empty" },
    fetch: async (path) => {
      const response = await request(path);
      return new Response(response.chunks.join(""), { status: response.statusCode });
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
  const {
    addSlot, insertCard, insertHost, insertProject, openDatabase, updateCardDetails,
  } = await compiled.load("db/index.js");
  const now = Date.UTC(2026, 1, 2, 12);

  function application(ctx, screen) {
    const db = openDatabase(join(compiled.directory, screen + ".db"));
    const admin = session(db, "fixture-admin", "admin", now);
    const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => now, asset: loadAssets(compiled.root) }, {}, () => {
      throw new Error("Outbound network is disabled for this test.");
    });
    ctx.after(() => { app.close(); db.close(); });
    return { app, db, admin, request: (path) => dispatch(app.handler, path, admin) };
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

  await t.test("Settings starts empty and renders live project and server rows", async (ctx) => {
    const { app, db, admin, request } = application(ctx, "settings");
    const page = mountBrowser(ctx, { ...browserOptions(request), hash: "#projects" });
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
    app.write(() => {
      insertProject(db, { name: "Screen project", repo: "example/screen-project" }, now, admin.id);
      const host = insertHost(db, { name: "screen-worker" }, now, admin.id);
      addSlot(db, host, "worker", now, admin.id);
    });
    stream.receive();
    assert.match(page.root.html, /screen-worker/);
    assert.match(page.root.html, /Worker slots: 0 busy of 1/);
    page.section("projects");
    assert.match(page.root.html, /example\/screen-project/);
  });

  await t.test("production ignores legacy selectors and refuses sample routes even with stale build files", async (ctx) => {
    const folders = ["now", "settings"];
    for (const screen of folders) {
      const stale = join(compiled.out, screen, "sample");
      assert.equal(existsSync(stale), false, "the production build excludes sample modules");
      mkdirSync(stale);
      writeFileSync(join(stale, "serve.js"), "export const fixture = 'stale sample asset';\n");
    }
    const { request } = application(ctx, "boundary");
    for (const path of ["/", "/settings"]) {
      const page = await request(path);
      assert.equal(page.statusCode, 200);
      assert.deepEqual((await request(path + "?scenario=edges")).chunks, page.chunks);
      assert.doesNotMatch(page.chunks.join(""), /app-sample-scenarios|Sample data/);
    }
    for (const path of ["/api/now", "/api/settings"]) {
      const response = await request(path);
      assert.equal(response.statusCode, 200);
      assert.deepEqual((await request(path + "?scenario=edges")).json(), response.json());
    }
    for (const path of ["/sample/agent/1", "/app/now/sample/serve.js", "/app/settings/sample/serve.js", "/docs/design/ui-draft.html"]) {
      assert.equal((await request(path)).statusCode, 404, `production served fixture path ${path}`);
    }
  });
});
