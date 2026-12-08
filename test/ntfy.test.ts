import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../src/db/index.ts";
import type { Alert } from "../src/loop/ports.ts";
import { configuredNtfy } from "../src/server/ntfy.ts";
import { ORIGIN } from "./support/server-http.ts";

const topic = new URL("/private-topic", ORIGIN);
topic.protocol = "https:";
const alert: Alert = { need_id: 1, card_id: 1, batch_id: null, kind: "run_overdue",
  title: "Needs you", card_name: "Card #1", path: "/#needs-you" };
const storedKey = {
  async useStored<T>(_name: string, use: (value: Uint8Array) => Promise<T>) {
    return use(Buffer.from("fixture"));
  },
};

test("ntfy treats invalid destinations as unset", () => {
  const userInfo = new URL(topic);
  userInfo.username = "fixture";
  for (const value of ["", "  ", new URL(topic.pathname, ORIGIN).href,
    userInfo.href, topic.href + "?mode=1", topic.href + "#test", topic.href + "?"]) {
    assert.equal(configuredNtfy(value, ORIGIN, fetch), undefined);
  }
});

function settingsProbe(reply: (tag: string, signal: AbortSignal) => Response | Promise<Response>,
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>, publish = () => new Response()) {
  let publishedTag: string | undefined;
  let publishSignal: AbortSignal | undefined;
  const channel = configuredNtfy(topic.href, ORIGIN, async (input, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    if (options?.method === "POST") {
      assert.equal(publishedTag, undefined);
      publishedTag = new Headers(options.headers).get("Tags")!;
      assert.match(publishedTag, /^[0-9a-f]{64}$/);
      publishSignal = signal;
      return publish();
    }
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("poll"), "1");
    assert.equal(url.searchParams.get("tags"), publishedTag);
    assert.equal(signal, publishSignal);
    return reply(publishedTag!, signal);
  }, undefined, undefined, sleep)!;
  return () => channel.probe(Buffer.from("fixture"));
}

const receipt = (tag: string) => Response.json({ event: "message", id: "receipt", tags: [tag] });

test("ntfy Settings test passes when a receipt appears after an empty poll", async () => {
  let at = 0;
  const polls: number[] = [];
  const probe = settingsProbe((tag) => {
    polls.push(at);
    return at >= 2_000 ? receipt(tag) : new Response("");
  }, async (ms) => { at += ms; });
  assert.equal(await probe(), "passed");
  assert.deepEqual(polls, [0, 1_000, 2_000]);
});

test("ntfy Settings test returns the first matching receipt immediately", async () => {
  let waits = 0;
  const probe = settingsProbe(receipt, async () => { waits++; });
  assert.equal(await probe(), "passed");
  assert.equal(waits, 0);
});

test("ntfy Settings test reports a configuration error after bounded empty polls", async () => {
  let at = 0;
  const polls: number[] = [];
  const probe = settingsProbe(() => {
    polls.push(at);
    return new Response("");
  }, async (ms) => { at += ms; });
  assert.equal(await probe(), "configuration_error");
  assert.deepEqual(polls, [0, 1_000, 2_000, 4_000, 8_000]);
});

test("ntfy Settings test returns poll errors without retrying", async () => {
  let waits = 0;
  const sleep = async () => { waits++; };
  for (const [status, outcome] of [[401, "credentials_error"], [403, "credentials_error"],
    [429, "failed"], [500, "failed"], [503, "unreachable"]] as const) {
    let polls = 0;
    const probe = settingsProbe(() => {
      polls++;
      return new Response(null, { status });
    }, sleep);
    assert.equal(await probe(), outcome);
    assert.equal(polls, 1);
  }
  const probe = settingsProbe(() => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); },
    sleep);
  assert.equal(await probe(), "unreachable");
  assert.equal(waits, 0);
});

test("ntfy Settings test does not retry an incomplete poll", async () => {
  const probe = settingsProbe(() => new Response("", { headers: { "X-Messages-Truncated": "1" } }),
    async () => { assert.fail("Unexpected wait"); });
  assert.equal(await probe(), "configuration_error");
});

test("ntfy Settings test does not retry a poll with a wrong-tag message", async () => {
  let polls = 0;
  let waits = 0;
  const probe = settingsProbe(() => {
    polls++;
    return receipt("wrong");
  }, async () => { waits++; });
  assert.equal(await probe(), "configuration_error");
  assert.equal(polls, 1);
  assert.equal(waits, 0);
});

test("ntfy Settings test stops waiting when the shared 10-second budget expires", async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 10_000);
    return deadline.signal;
  });
  const polls: number[] = [];
  let at = 0;
  const probe = settingsProbe((_tag, signal) => {
    assert.equal(signal, deadline.signal);
    polls.push(at);
    return new Response("");
  }, async (ms, signal) => {
    assert.equal(signal, deadline.signal);
    at += ms;
    if (at >= 10_000) {
      at = 10_000;
      deadline.abort(new DOMException("Timed out", "TimeoutError"));
      throw new DOMException("Aborted", "AbortError");
    }
  }, () => {
    at += 8_500;
    return new Response();
  });
  assert.equal(await probe(), "configuration_error");
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(at, 10_000);
  assert.deepEqual(polls, [8_500, 9_500]);
});

test("ntfy distinguishes refusals, rate limits and unconfirmed sends", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  let at = 20_000;
  let fetchCalls = 0;
  let reply: () => Response = () => new Response();
  const channel = configuredNtfy(topic.href, ORIGIN, async (_url, options) => {
    fetchCalls++;
    assert.equal(options?.redirect, "error");
    return reply();
  }, () => at)!;
  const notifier = channel.notifier(db, storedKey);
  const send = () => notifier.send(alert, "initial");
  for (const status of [500, 502, 503, 504]) {
    reply = () => new Response(null, { status });
    assert.deepEqual(await send(), { state: "unclear" });
  }
  for (const status of [401, 403]) {
    reply = () => new Response(null, { status });
    assert.deepEqual(await send(), { state: "refused", error_class: "permanent" });
  }
  for (const code of ["ENOTFOUND", "ECONNREFUSED", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
    reply = () => { throw new TypeError("fetch failed", { cause: { code } }); };
    assert.deepEqual(await send(), { state: "refused", error_class: "transient", beforeSend: true });
  }
  reply = () => { throw new TypeError("fetch failed", { cause: {
    code: "ECONNRESET", message: "Client network socket disconnected before secure TLS connection was established",
  } }); };
  assert.deepEqual(await send(), { state: "refused", error_class: "transient", beforeSend: true });
  for (const code of ["ECONNRESET", "UND_ERR_HEADERS_TIMEOUT"]) {
    reply = () => { throw new TypeError("fetch failed", { cause: { code } }); };
    assert.deepEqual(await send(), { state: "unclear" });
  }
  reply = () => Response.json({ event: "message", id: "receipt", tags: ["wrong"] });
  assert.deepEqual(await send(), { state: "unclear" });
  reply = () => new Response(null, { status: 429, headers: { "Retry-After": "30" } });
  assert.deepEqual(await send(), { state: "rate_limited", retryAt: 50_000 });
  at = 10_000;
  assert.deepEqual(await send(), { state: "rate_limited", retryAt: 40_000 });
  reply = () => new Response(null, { status: 429, headers: { "Retry-After": new Date(90_000).toUTCString() } });
  at = 80_000;
  assert.deepEqual(await send(), { state: "rate_limited", retryAt: 90_000 });
  at = 100_000;
  assert.deepEqual(await send(), { state: "rate_limited", retryAt: 100_000 });
  for (const header of ["Fri, 31 Dec 9999 23:59:59 GMT", "1000000000"]) {
    reply = () => new Response(null, { status: 429, headers: { "Retry-After": header } });
    assert.deepEqual(await send(), { state: "rate_limited", retryAt: at + 3_600_000 });
  }
  reply = () => new Response(null, { status: 429, headers: { "Retry-After": "Fri, 31 Dec 9999" } });
  assert.deepEqual(await send(), { state: "rate_limited", retryAt: at + 60_000 });
  const before = fetchCalls;
  assert.deepEqual(await channel.notifier(db, undefined).send(alert, "initial"),
    { state: "refused", error_class: "permanent" });
  assert.equal(fetchCalls, before);
});

test("ntfy lookup filters by tag and bounds the receipt body", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  let reply: (tag: string) => Response = () => new Response("");
  const channel = configuredNtfy(topic.href, ORIGIN, async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("poll"), "1");
    const tag = url.searchParams.get("tags")!;
    assert.match(tag, /^[0-9a-f]{64}$/);
    assert.equal(options?.redirect, "error");
    return reply(tag);
  })!;
  const notifier = channel.notifier(db, storedKey);
  assert.deepEqual(await notifier.lookup("initial"), { state: "unclear" });
  reply = (tag) => new Response(JSON.stringify({ event: "message", id: "receipt", tags: [tag] }));
  assert.equal((await notifier.lookup("initial")).state, "found");
  let cancelled = false;
  reply = () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(128 * 1024)); },
    cancel() { cancelled = true; },
  }));
  assert.deepEqual(await notifier.lookup("initial"), { state: "unavailable" });
  assert.equal(cancelled, true);
});

test("ntfy requires a complete replay from the authoritative destination before trusting absence", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  let at = 59_999;
  let replay = () => {
    at = 60_000;
    return new Response("");
  };
  const channel = configuredNtfy(topic.href, ORIGIN, async () => replay(), () => at, true)!;
  const notifier = channel.notifier(db, storedKey);
  const attempt = { at: 0, destination: channel.destination };
  const lookup = () => notifier.lookup("initial", undefined, attempt);
  assert.deepEqual(await lookup(), { state: "deferred", reason: "alert_cache_settling", until: 60_000 });
  replay = () => new Response("");
  assert.deepEqual(await lookup(), { state: "not_found" });
  assert.deepEqual(await notifier.lookup("initial", undefined, { ...attempt, destination: "another topic" }), { state: "unclear" });
  for (const incomplete of [
    () => new Response("", { headers: { "X-Messages-Truncated": "1" } }),
    () => new Response("{broken"),
    () => new Response(null, { status: 204 }),
    () => new Response(null, { status: 503 }),
    () => new Response("x".repeat(33 * 1024)),
  ]) {
    replay = incomplete;
    assert.deepEqual(await lookup(), { state: "unavailable" });
  }
  replay = () => new Response(JSON.stringify({ event: "message", id: "unrelated", tags: ["wrong"] }));
  assert.deepEqual(await lookup(), { state: "unclear" });
  replay = () => new Response("");
  at = -1;
  assert.deepEqual(await lookup(), { state: "deferred", reason: "alert_cache_settling", until: 60_000 });
  at = 6 * 60 * 60_000;
  assert.deepEqual(await lookup(), { state: "unclear" });
});
