// Rendering of the Now screen and the card drawer from sample snapshots.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SCENARIOS } from "../src/now/sample/scenarios.ts";
import { assemble } from "../src/now/sample/world.ts";
import { actionKey, liveText, noteDraftKey, renderPage, safeHref } from "../src/web/view.ts";

const snapshots = Object.fromEntries(Object.entries(SCENARIOS).map(([name, make]) => [name, assemble(make())]));

function model(state, extra = {}) {
  return {
    view: "board", state, connection: { kind: "live" }, now: state?.serverTime ?? 0, clockOffset: 0, openCardId: null,
    pending: new Map(), noteFor: null, drafts: new Map(), activityOpen: false, brand: "Brand", sample: { scenario: "edges", scenarios: Object.keys(SCENARIOS) }, ...extra,
  };
}

const count = (html, pattern) => (html.match(pattern) ?? []).length;

test("every scenario renders every card, entry and lane", () => {
  for (const [name, s] of Object.entries(snapshots)) {
    const html = renderPage(model(s));
    for (const lane of s.lanes) assert.ok(html.includes(`data-lane="${lane.lane}"`), `${name}: lane ${lane.lane}`);
    assert.equal(count(html, /class="card /g), s.cards.length, `${name}: one button per card`);
    for (const c of s.cards) assert.ok(html.includes(`data-card="${c.id}"`), `${name}: card ${c.key}`);
    assert.equal(count(html, /class="need[ "]/g), s.needs.length, `${name}: one row per entry`);
    for (const srv of s.servers) assert.ok(html.includes(`>${srv.name}<`), `${name}: server ${srv.name}`);
    assert.ok(html.includes("Sample data"), `${name}: sample mode is labelled`);
  }
});

test("edge states show on the board", () => {
  const s = snapshots.edges;
  const html = renderPage(model(s));
  assert.ok(html.includes("+ 5 more"), "the first unfinished batch and + n more");
  assert.ok(html.includes(`${s.lanes[0].backlog} in backlog`));
  assert.equal(count(html, /class="card bad"/g), s.cards.filter((c) => c.tone === "bad").length);
  assert.equal(count(html, /class="card warn"/g), s.cards.filter((c) => c.tone === "warn").length);
  assert.ok(html.includes(`<span class="badge">held</span>`), "a held card");
  assert.ok(html.includes(`class="stuck"`), "batch_stuck lists its cards");
  assert.ok(html.includes("No action in this slice"), "batch_stuck has no options");
  assert.ok(html.includes(`data-option="send_back" data-note="1"`), "an option that needs a note");
  assert.ok(/<a class="btn sm pri" href="https:\/\/github\.com\/example\/shop-web\/pull\/\d+"/.test(html), "a link option");
  assert.ok(html.includes("T3 Code degraded"), "runtime health in the header");
  assert.ok(html.includes("4 of 5 servers reachable"));
  assert.ok(html.includes("Disabled · ") && html.includes("Unreachable · "));
  assert.ok(html.includes(`title="Add cards to the batch first."`), "an empty draft cannot start");
  const run = s.cards.find((c) => c.run?.state === "running" && c.run.startedAt !== null);
  assert.ok(html.includes(`data-since="${run.run.startedAt}"`), "elapsed time of an open run");
  assert.ok(!html.includes("likely done") && !html.includes("typical"), "slice 3 values stay hidden");

  const normal = renderPage(model(snapshots.normal));
  assert.ok(!normal.includes("more</a>"), "normal shows no + more");
});

test("the drawer renders for every card of every scenario", () => {
  for (const [name, s] of Object.entries(snapshots)) {
    for (const c of s.cards) {
      const html = renderPage(model(s, { openCardId: c.id }));
      assert.ok(html.includes(`role="dialog" aria-modal="true"`), `${name} ${c.key}`);
      assert.ok(html.includes(`id="drawer-title">${c.key}`), `${name} ${c.key}: title`);
      const drawer = html.slice(html.indexOf("data-drawer"));
      assert.equal(count(drawer, /class="row"/g), c.detail.intervals.length, `${name} ${c.key}: one row per interval`);
      assert.equal(count(drawer, /class="run"/g), c.detail.runs.length, `${name} ${c.key}: one row per run`);
      for (const n of s.needs.filter((x) => x.cardId === c.id)) assert.ok(drawer.includes(`data-need="${n.id}"`), `${name} ${c.key}: its entry`);
      for (const d of c.detail.dependencies) assert.ok(drawer.includes(`${d.key} ${d.title}`), `${name} ${c.key}: dependency`);
      for (const a of c.detail.actions) assert.ok(drawer.includes(a.label), `${name} ${c.key}: action ${a.kind}`);
    }
  }
});

test("drawer details: findings, deadlines, attempts and a card with no runs", () => {
  const s = snapshots.edges;
  const fixCard = s.cards.find((c) => c.detail.runs.some((r) => r.findings.some((f) => f.fixedByRunId !== null)));
  const html = renderPage(model(s, { openCardId: fixCard.id }));
  assert.ok(html.includes(`<li class="fixed">`) && html.includes("fixed by run"));
  const open = s.cards.find((c) => c.run?.state === "running" && c.run.deadlineAt !== null);
  assert.ok(renderPage(model(s, { openCardId: open.id })).includes("You get an alert at"));
  const second = s.cards.find((c) => c.run?.attempt === 2);
  assert.ok(renderPage(model(s, { openCardId: second.id })).includes("work attempt 2"));
  const queued = s.cards.find((c) => c.detail.actions.some((a) => a.kind === "remove_from_batch"));
  assert.ok(renderPage(model(s, { openCardId: queued.id })).includes(`data-act="remove"`));
  const quiet = snapshots.quiet;
  const noRuns = quiet.cards.find((c) => c.run === null);
  assert.ok(renderPage(model(quiet, { openCardId: noRuns.id })).includes("No runs yet."));
});

test("the role viewer sees every option, command and card action disabled", () => {
  const s = snapshots.viewer;
  const html = renderPage(model(s, { openCardId: s.cards.find((c) => c.pr).id }));
  assert.equal(count(html, /data-act="(decide|command|remove)"(?![^>]*disabled)[^>]*>/g), 0);
  assert.ok(count(html, /data-act="decide"[^>]*disabled/g) > 0);
  const drawer = html.slice(html.indexOf("data-drawer"));
  assert.equal(count(drawer, /<a class="btn/g), 0, "no enabled action links in the drawer");
});

test("empty and quiet states", () => {
  const empty = renderPage(model(snapshots.empty));
  assert.ok(empty.includes("No servers yet") && empty.includes("No batches yet") && empty.includes("No activity yet"));
  assert.ok(empty.includes("No batch running"));
  assert.equal(count(empty, /No cards/g), 5);
  assert.ok(!empty.includes('class="needs"'));
  const quiet = renderPage(model(snapshots.quiet));
  assert.ok(quiet.includes("No cards") && !quiet.includes('class="needs"'));
});

test("connection, sign-in and pending states", () => {
  const s = snapshots.normal;
  assert.ok(renderPage(model(s, { connection: { kind: "reconnecting", since: 0 } })).includes("Reconnecting…"));
  const offline = renderPage(model(s, { connection: { kind: "offline", since: s.serverTime - 120_000 }, clockOffset: 0 }));
  assert.ok(offline.includes("Offline since 14:08"));
  assert.ok(renderPage(model(null, { view: "sign_in" })).includes("Signed out"));
  assert.ok(renderPage(model(null, { view: "loading" })).includes("Loading"));
  const need = s.needs[0];
  const actionId = actionKey.decide(need.id, need.options[1].id);
  const pending = renderPage(model(s, { pending: new Map([[actionId, { state: "pending", text: null }]]) }));
  assert.ok(pending.includes(`data-option="${need.options[1].id}" data-note="1" disabled aria-busy="true"`));
  const failed = renderPage(model(s, { pending: new Map([[actionId, { state: "failed", text: "Not accepted (409)" }]]) }));
  assert.ok(failed.includes(`role="alert">Not accepted (409)`));
  const note = renderPage(model(s, { noteFor: { actionId, place: "board" } }));
  assert.ok(note.includes(`<form class="note-form"`) && note.includes("<textarea"));
});

test("text from the server is escaped", () => {
  const s = structuredClone(snapshots.normal);
  s.cards[0].title = `<img src=x onerror=alert(1)>`;
  const html = renderPage(model(s, { openCardId: s.cards[0].id }));
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("keyboard and narrow-screen basics", () => {
  const s = snapshots.edges;
  const html = renderPage(model(s, { openCardId: s.cards[0].id }));
  assert.equal(count(html, /<button class="card /g), s.cards.length, "cards are native buttons");
  assert.ok(html.includes(`aria-labelledby="drawer-title"`) && html.includes(`aria-label="Close the card"`));
  const page = readFileSync(new URL("../src/web/static/index.html", import.meta.url), "utf8");
  assert.match(page, /id="announce" class="vh" role="status" aria-live="polite"/, "one persistent live region outside the redrawn page");
  assert.ok(!html.includes("aria-live"), "the redrawn page has no live region of its own");
  assert.equal(liveText(model(s)), "Live · 4 of 5 servers reachable · T3 Code degraded");
  const css = readFileSync(new URL("../src/web/static/styles.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 700px\)[\s\S]*\.board \{ grid-template-columns: minmax\(0, 1fr\)/, "lanes stack on a phone");
  assert.match(css, /\.drawer \{[^}]*width: min\(640px, 100%\)/, "the drawer fits a narrow screen");
  assert.match(css, /:focus-visible/);
  const main = readFileSync(new URL("../src/web/main.ts", import.meta.url), "utf8");
  for (const key of ["Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) assert.ok(main.includes(`"${key}"`), key);
});

test("only http(s) links and same-origin paths are followed", () => {
  for (const ok of ["https://github.com/example/x/pull/1", "http://github.com/example", "/sample/agent/3", "/settings"]) {
    assert.equal(safeHref(ok), ok);
  }
  for (const bad of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x", "//evil.test/x", "/\\evil.test", "vbscript:x", "relative/path"]) {
    assert.equal(safeHref(bad), null, bad);
  }
  const s = structuredClone(snapshots.edges);
  const evil = "javascript:alert(document.domain)";
  const card = s.cards.find((c) => c.needIds.length && s.needs.some((n) => n.id === c.needIds[0] && n.kind === "ready_to_merge"));
  const need = s.needs.find((n) => n.id === card.needIds[0]);
  need.options[0].href = evil;
  for (const a of card.detail.actions) a.href = a.href === null ? null : evil;
  card.externalUrl = evil;
  for (const r of card.detail.runs) r.agentUrl = evil;
  const withDep = s.cards.find((c) => c.detail.dependencies.length);
  withDep.detail.dependencies[0].url = evil;
  const html = renderPage(model(s, { openCardId: card.id })) + renderPage(model(s, { openCardId: withDep.id }));
  assert.ok(!/href="javascript:/i.test(html), "no javascript: link is rendered");
  assert.ok(html.includes(`<span class="btn sm pri" aria-disabled="true">Merge on GitHub</span>`), "a bad link renders disabled");
});

test("a note form shows once, where it was asked for, with its draft", () => {
  const s = snapshots.edges;
  const need = s.needs.find((n) => n.kind === "ready_to_merge");
  const actionId = actionKey.decide(need.id, "send_back");
  const drafts = new Map([[noteDraftKey("drawer", actionId), "Please add a test"]]);
  const html = renderPage(model(s, { openCardId: need.cardId, noteFor: { actionId, place: "drawer" }, drafts }));
  assert.equal(count(html, /<form class="note-form"/g), 1, "one note form");
  const drawer = html.slice(html.indexOf("data-drawer"));
  assert.ok(drawer.includes(`<form class="note-form" data-act="note" data-place="drawer"`), "the form is in the drawer");
  assert.ok(drawer.includes(">Please add a test</textarea>"), "the draft survives a redraw");
  const board = renderPage(model(s, { noteFor: { actionId, place: "board" } }));
  assert.equal(count(board, /<form class="note-form"/g), 1);
  assert.ok(board.includes("></textarea>"), "a draft of another place does not leak");
});

test("cards are named by their content; small wording", () => {
  const s = snapshots.edges;
  const html = renderPage(model(s));
  assert.ok(!/<button class="card[^>]*aria-label/.test(html), "the card's text is its accessible name");
  assert.equal(count(html, /<span class="vh">Needs you: <\/span>/g), s.cards.filter((c) => c.tone === "bad").length);
  assert.ok(!/<(b|span)(?![^>]*role=)[^>]*aria-label/.test(html), "no aria-label on plain text elements");
  assert.equal(liveText(model(snapshots.quiet)), "Live · both servers reachable");
  assert.ok(renderPage(model(s, { activityOpen: true })).includes(`<details data-act="activity" open>`));
  const css = readFileSync(new URL("../src/web/static/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.card \.m, \.card \.s \{ display: block;[^}]*text-overflow: ellipsis/, "status lines truncate with an ellipsis");
  assert.match(css, /@media \(prefers-color-scheme: light\)/, "a light theme follows the system");
});

test("the drawer displays the local card link as escaped text or a web link", () => {
  const s = structuredClone(snapshots.edges);
  const card = s.cards[0];
  const view = model(s, { openCardId: card.id });
  card.externalUrl = "REF-14 <draft>";
  assert.match(renderPage(view), /<dt>Linked item<\/dt><dd>REF-14 &lt;draft&gt;<\/dd>/);
  card.externalUrl = "https://github.com/example/reference/issues/14";
  assert.match(renderPage(view), /href="https:\/\/github\.com\/example\/reference\/issues\/14"[^>]*>Linked item<\/a>/);
});
