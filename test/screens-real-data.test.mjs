import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SCENARIOS } from "./fixtures/now/scenarios.ts";
import { mountBrowser, withoutHtmlComments } from "./support/mount-browser.mjs";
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
  const moduleTag = /<script type="module" src="([^"]+)"/.exec(withoutHtmlComments(html));
  assert.ok(moduleTag, "the sign-in page declares a module script");
  const script = await request(moduleTag[1]);
  assert.equal(script.statusCode, 200, moduleTag[1]);
  const source = encodeURIComponent(script.chunks.join(""));
  // Import the served module separately for each document so it binds to the current DOM.
  await import(`data:text/javascript,${source}#${encodeURIComponent(ctx.name)}`);
  const form = page.document.getElementById("sign-in-form");
  const login = page.document.getElementById("login-name");
  const passwordInput = page.document.getElementById("login-password");
  const error = page.document.getElementById("sign-in-error");
  const button = page.document.getElementById("sign-in-submit");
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
  const {
    addSlot, getHost, getNeedsOwner, insertCard, insertHost, insertProject, openDatabase, updateCardDetails,
  } = await compiled.load("db/index.js");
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
    const alreadySignedIn = await request(path, { cookie });
    assert.equal(alreadySignedIn.statusCode, 302);
    assert.equal(alreadySignedIn.headers.get("location"), "/");
  });

  await t.test("sign-in fails when the served submit button ID changes", async (ctx) => {
    const { app } = openApp(ctx, "login-mismatch");
    const request = (path) => dispatch(app.handler, path);
    const html = await request("/sign-in");
    assert.equal(html.statusCode, 200);
    const markup = html.chunks.join("");
    const mutated = markup.replace('id="sign-in-submit"', 'id="renamed-submit"');
    assert.notEqual(mutated, markup);
    await assert.rejects(signInBrowser(ctx, mutated, request, browserOptions(request)), {
      name: "TypeError",
      message: /Cannot set properties of null \(setting 'disabled'\)/,
    });
  });

  await t.test("sign-in fails when the served submit button is commented out", async (ctx) => {
    const { app } = openApp(ctx, "login-commented-button");
    const request = (path) => dispatch(app.handler, path);
    const html = await request("/sign-in");
    assert.equal(html.statusCode, 200);
    const markup = html.chunks.join("");
    const mutated = markup.replace(/<button\b[^>]*\bid="sign-in-submit"[^>]*>.*?<\/button>/s, "<!--\n$&\n-->");
    assert.notEqual(mutated, markup);
    await assert.rejects(signInBrowser(ctx, mutated, request, browserOptions(request)), {
      name: "TypeError",
      message: /Cannot set properties of null \(setting 'disabled'\)/,
    });
  });

  await t.test("sign-in fails when the served module script is commented out", async (ctx) => {
    const { app } = openApp(ctx, "login-commented-script");
    const request = (path) => dispatch(app.handler, path);
    const html = await request("/sign-in");
    assert.equal(html.statusCode, 200);
    const markup = html.chunks.join("");
    const mutated = markup.replace(/<script type="module"[^>]*><\/script>/, "<!--\n$&\n-->");
    assert.notEqual(mutated, markup);
    await assert.rejects(signInBrowser(ctx, mutated, request, browserOptions(request)), {
      name: "AssertionError",
      message: "the sign-in page declares a module script",
    });
  });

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
