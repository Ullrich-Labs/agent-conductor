// The Now screen and the card drawer, rendered as HTML strings from the snapshot alone.
// Section 5 of docs/design/now-screen-data.md: group by lane, order by sortKey, count lists, format
// times, pick colours from tone/state/kind/role, hide what is null. No rule logic here.

import { cardLinkHref } from "../card-link.ts";
import type {
  Batch, Card, CardAction, Id, LaneMeta, Need, NeedKind, NeedOption, NowSnapshot, RunState, RunView, Server,
  SlotRole, Stage, WaitingOn,
} from "../now/contract.ts";
import type { Connection, View } from "./client.ts";
import { renderBrand, renderNav } from "./chrome.ts";
import { clock, escapeHtml as h, plural, renderTriageAdvice, safeHref, span } from "./format.ts";

export interface Pending { state: "pending" | "failed"; text: string | null }

export interface ViewModel {
  view: View;
  state: NowSnapshot | null;
  connection: Connection;
  /** Server time now, corrected by the clock offset. */
  now: number;
  /** Server time minus the local clock; turns the local times of `connection` into server times. */
  clockOffset: number;
  openCardId: Id | null;
  /** Posts in flight or failed, by action key (see actionKey). */
  pending: ReadonlyMap<string, Pending>;
  /** The option waiting for its note, and where its form shows: the board or the drawer. */
  noteFor: { actionId: string; place: Place; pullRequest?: Need["pullRequest"] } | null;
  /** Unsent notes by noteDraftKey, so a redraw never erases one. */
  drafts: ReadonlyMap<string, string>;
  /** Whether the activity log is open. */
  activityOpen: boolean;
  brand: string;
}

export type Place = "board" | "drawer";

export const noteDraftKey = (place: Place, actionId: string) => `${place}:${actionId}`;

export { safeHref };

export const actionKey = {
  decide: (needId: Id, optionId: string) => `need:${needId}:${optionId}`,
  command: (batchId: Id, command: string) => `batch:${batchId}:${command}`,
  releaseHold: (cardId: Id) => `card:${cardId}:release_hold`,
  remove: (batchId: Id, cardId: Id) => `batch:${batchId}:remove:${cardId}`,
};

const KIND_LABEL: Record<NeedKind, string> = {
  gate_failed: "Full gate failed", merge_wait: "GitHub merge waiting",
  merge_conflict: "Unexpected GitHub merge", train_stalled: "Merge train stalled",
  ready_to_merge: "Ready to merge", run_overdue: "Past its deadline", start_unclear: "Start unclear",
  cancel_unclear: "Cancel unclear", host_unhealthy: "Runtime host needs attention", run_failed: "Run failed", attempts_used: "Attempts used up",
  fix_not_published: "Fix not published", pr_not_observed: "Pull request not verified", review_head_churn: "Pull request head keeps changing",
  fix_rounds_used: "Fix rounds used up", pr_closed: "Pull request closed", blocked: "Blocked",
  cannot_place: "Cannot place", batch_stuck: "Batch stuck", wait_overdue: "Waiting for progress",
  awaiting_pr: "Waiting for a pull request", task_closed: "Issue closed",
  task_issue_access: "Issue access", delivery_unclear: "Delivery unconfirmed", label_delivery_unclear: "Label delivery unconfirmed", processing_failed: "Engine could not process work",
  report_application_failed: "Report could not be applied",
};

const STAGE_LABEL: Record<Stage, string> = {
  up_next: "Up next", working: "Working", review: "Review", fix: "Fix", gate: "Gate", merge: "Merge",
  done: "Merged", dropped: "Dropped",
};

const ON_LABEL: Record<WaitingOn, string> = {
  agent: "agent", slot: "a slot", dependency: "another card", owner: "you", gate: "the gate", merge: "the merge",
  nothing: "nothing",
};

const RUN_DOT: Record<RunState, string> = {
  reserved: "run", starting: "run", running: "run", unknown: "warn", succeeded: "ok", failed: "bad", cancelled: "",
};

const OPEN_RUN = new Set<RunState>(["reserved", "starting", "running", "unknown"]);

function attr(value: string | number): string {
  return h(String(value));
}

/** The whole page for #app. */
export function renderPage(m: ViewModel): string {
  if (m.view === "sign_in") return renderSignIn();
  if (m.view === "loading" || m.state === null) {
    return `${renderTop(m)}<p class="loading" role="status">Loading the Now screen…</p>`;
  }
  return renderTop(m) + renderNow(m, m.state) + renderDrawer(m, m.state);
}

function renderSignIn(): string {
  return `<main class="signin panel" aria-labelledby="signin-title">
  <h1 id="signin-title">Signed out</h1>
  <p>Sign in to see the Now screen.</p>
  <a class="btn pri" href="/sign-in">Sign in</a>
</main>`;
}

function renderTop(m: ViewModel): string {
  const s = m.state;
  const needs = s?.needs.length ?? 0;
  return `<header class="top">
  ${renderBrand(m.brand)}
  ${renderNav("now", needs)}
  ${s ? renderBatchSummary(s) : `<div class="batch"></div>`}
  ${renderLive(m)}
</header>`;
}

function renderBatchSummary(s: NowSnapshot): string {
  const unfinished = s.batches.filter((b) => b.state === "draft" || b.state === "running" || b.state === "paused");
  const first = unfinished[0];
  if (!first) return `<div class="batch"><span>No batch running</span></div>`;
  const k = first.counts;
  const share = k.cards === 0 ? 0 : Math.round((k.merged / k.cards) * 100);
  const more = unfinished.length - 1;
  return `<div class="batch">
    <span><b>${h(first.name)}</b> · ${h(first.state)} · ${k.merged} of ${k.cards} merged</span>
    <span class="meter" role="img" aria-label="${k.merged} of ${k.cards} merged"><i style="width:${share}%"></i></span>
    ${more > 0 ? `<a class="more-batches" href="#batches">+ ${more} more</a>` : ""}
  </div>`;
}

function renderLive(m: ViewModel): string {
  const s = m.state;
  const c = m.connection;
  const tz = s?.timezone ?? "UTC";
  const [dot, text] = c.kind === "live" ? ["ok", "Live"]
    : c.kind === "connecting" ? ["", "Connecting…"]
      : c.kind === "reconnecting" ? ["warn", "Reconnecting…"]
        : ["bad", `Offline since ${clock(c.since + m.clockOffset, tz)}`];
  const parts = [text];
  if (s) {
    const st = s.status;
    if (st.serversEnabled > 0) {
      parts.push(st.serversReachable === st.serversEnabled
        ? (st.serversEnabled === 1 ? "the server is reachable" : st.serversEnabled === 2 ? "both servers reachable"
          : `all ${st.serversEnabled} servers reachable`)
        : `${st.serversReachable} of ${plural(st.serversEnabled, "server")} reachable`);
    }
    for (const r of st.runtimes) if (r.state !== "connected") parts.push(`${r.name} ${r.state}`);
  }
  return `<div class="live"><span class="dot ${dot}" aria-hidden="true"></span>${h(parts.join(" · "))}</div>`;
}

/** The connection line as plain text, for the one persistent live region outside the redrawn page. */
export function liveText(m: ViewModel): string {
  return renderLive(m).replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function renderNow(m: ViewModel, s: NowSnapshot): string {
  const needs = s.needs.length === 0 ? "" : `<section id="needs-you" class="needs" aria-label="Needs you">${s.needs.map((n) => renderNeed(m, s, n, "board")).join("")}</section>`;
  return `<main id="now" class="screen">
  ${needs}
  <div class="grid">
    <section class="board" aria-label="Board">${s.lanes.map((lane) => renderLane(m, s, lane)).join("")}</section>
    <div class="rail">${renderBatches(m, s)}${renderServers(s)}</div>
  </div>
  ${renderActivity(m, s)}
</main>`;
}

export function renderNeed(m: ViewModel, s: NowSnapshot, n: Need, place: Place): string {
  const compact = place === "drawer";
  const soft = n.kind === "ready_to_merge" ? " soft" : "";
  const stuck = n.stuck && n.stuck.length > 0
    ? `<ul class="stuck">${n.stuck.map((x) => `<li><b>${h(x.key)}</b> ${h(x.waiting.text)}</li>`).join("")}</ul>` : "";
  const note = m.noteFor !== null && m.noteFor.place === place
    && n.options.some((o) => actionKey.decide(n.id, o.id) === m.noteFor!.actionId)
    ? renderNoteForm(m, n, place) : "";
  const opts = n.options.length === 0 ? `<span class="dim">No action in this slice</span>`
    : n.options.map((o) => renderOption(m, n, o)).join("");
  const failed = n.options.map((o) => m.pending.get(actionKey.decide(n.id, o.id)))
    .find((p) => p?.state === "failed");
  return `<div class="need${soft}${compact ? " compact" : ""}" data-need="${n.id}">
  <div class="what">
    <div class="kind">Needs you · ${h(KIND_LABEL[n.kind])} · <span data-since="${n.openedAt}">${span(m.now - n.openedAt)}</span></div>
    ${n.cardId !== null && !compact ? `<button class="link" data-card="${n.cardId}"><b>${h(n.title)}</b></button>` : `<b>${h(n.title)}</b>`}
    ${h(n.summary)}${n.pullRequest?.number == null ? "" : n.pullRequest.headSha === null
      ? ` The head of PR #${n.pullRequest.number} is unavailable.`
      : ` PR #${n.pullRequest.number} was observed at ${h(n.pullRequest.headSha)}.`}${stuck}
    ${n.triage ? `<div><strong>Gate triage</strong>${renderTriageAdvice(n.triage)}</div>` : ""}
    ${failed ? `<p class="err" role="alert">${h(failed.text ?? "The request failed.")}</p>` : ""}
  </div>
  <div class="acts">${opts}</div>
  ${note}
</div>`;
}

function renderOption(m: ViewModel, n: Need, o: NeedOption): string {
  const cls = `btn sm${o.recommended ? " pri" : ""}`;
  if (o.kind === "link") {
    const href = safeHref(o.href);
    if (!o.enabled || href === null) return `<span class="${cls}" aria-disabled="true">${h(o.label)}</span>`;
    return `<a class="${cls}" href="${attr(href)}" target="_blank" rel="noopener">${h(o.label)}</a>`;
  }
  const actionId = actionKey.decide(n.id, o.id);
  const pending = m.pending.get(actionId)?.state === "pending";
  const selection = n.pullRequest === undefined ? "" : ` data-pull-request="${attr(JSON.stringify(n.pullRequest))}"`;
  return `<button class="${cls}" data-act="decide" data-need="${n.id}" data-option="${attr(o.id)}"${o.needsNote ? ` data-note="1"` : ""}${selection}${!o.enabled || pending ? " disabled" : ""}${pending ? ` aria-busy="true"` : ""}>${h(o.label)}${pending ? " …" : ""}</button>`;
}

function renderNoteForm(m: ViewModel, n: Need, place: Place): string {
  const actionId = m.noteFor!.actionId;
  const option = n.options.find((o) => actionKey.decide(n.id, o.id) === actionId)!;
  const draft = m.drafts.get(noteDraftKey(place, actionId)) ?? "";
  return `<form class="note-form" data-act="note" data-place="${place}" data-need="${n.id}" data-option="${attr(option.id)}">
  <label>Note for “${h(option.label)}”<textarea name="note" rows="2" required data-draft="${attr(noteDraftKey(place, actionId))}">${h(draft)}</textarea></label>
  <div class="acts"><button class="btn sm pri" type="submit">Send</button><button class="btn sm" type="button" data-act="note-cancel">Cancel</button></div>
</form>`;
}

function renderLane(m: ViewModel, s: NowSnapshot, lane: LaneMeta): string {
  const cards = s.cards.filter((c) => c.lane === lane.lane);
  const needsSetup = lane.lane === "up_next" && s.cards.length === 0 && s.projects.length === 0;
  const setup = s.viewer.role === "admin" ? '<a href="/settings#projects">Add a project in Settings</a> to get started.'
    : "An administrator can add a project in Settings.";
  const empty = needsSetup ? `No cards yet. ${setup}` : "No cards";
  const body = cards.length === 0 ? `<p class="empty">${empty}</p>`
    : `<ul class="lane-body">${cards.map((c) => `<li>${renderCard(m, s, c)}</li>`).join("")}</ul>`;
  const foot: string[] = [];
  if (lane.backlog !== null && lane.backlog > 0) foot.push(`${lane.backlog} in backlog`);
  return `<section class="lane" data-lane="${lane.lane}" aria-labelledby="lane-${lane.lane}">
  <div class="lh"><h2 id="lane-${lane.lane}">${h(lane.title)}</h2><b>${lane.count}<span class="vh"> ${lane.count === 1 ? "card" : "cards"}</span></b></div>
  <div class="lsub">${h(lane.subtitle)}</div>
  ${body}
  ${foot.length ? `<div class="more">${foot.map(h).join(" · ")}</div>` : ""}
</section>`;
}

function runMeta(run: RunView | null): string {
  if (!run) return "";
  const where = [run.server?.name, `${run.model} ${run.effort}`].filter(Boolean).join(" · ");
  return `<span class="dot ${RUN_DOT[run.state]}" aria-hidden="true"></span>${h(where)}`;
}

export function renderCard(m: ViewModel, s: NowSnapshot, c: Card): string {
  const meta: string[] = [];
  if (c.lane === "up_next" || c.run === null) {
    const facts = [c.size, c.risk ? `${c.risk} risk` : null].filter((x): x is string => x !== null);
    if (facts.length) meta.push(h(facts.join(" · ")));
  } else if (c.lane !== "done_today") {
    meta.push(runMeta(c.run));
  }
  if (c.hold === "blocked") meta.push(`<span class="badge">held</span>`);
  const status: string[] = [];
  if (c.lane === "done_today" && c.doneAt !== null) {
    status.push(`<span class="dot ${c.outcome === "merged" ? "ok" : ""}" aria-hidden="true"></span>${clock(c.doneAt, s.timezone)}`);
    if (c.startToEndMs !== null) status.push(span(c.startToEndMs));
  }
  status.push(h(c.line));
  if (c.run && OPEN_RUN.has(c.run.state) && c.run.startedAt !== null) {
    status.push(`<span data-since="${c.run.startedAt}">${span(m.now - c.run.startedAt)}</span>`);
  }
  return `<button class="card ${c.tone}" data-card="${c.id}" aria-haspopup="dialog">${c.tone === "bad" ? `<span class="vh">Needs you: </span>` : ""}
  <span class="t"><span class="tk">${h(c.key)}</span><span class="ti">${h(c.title)}</span></span>
  ${meta.length ? `<span class="m">${meta.join(" · ")}</span>` : ""}
  <span class="s">${status.join(" · ")}</span>
</button>`;
}

function renderCommandButton(m: ViewModel, b: Batch, command: Batch["commands"][number]): string {
  const actionId = actionKey.command(b.id, command.command);
  const pending = m.pending.get(actionId);
  const label = command.command[0].toUpperCase() + command.command.slice(1);
  const title = command.disabledText ? ` title="${attr(command.disabledText)}"` : "";
  return `<button class="btn sm" data-act="command" data-batch="${b.id}" data-command="${command.command}"${title}${!command.enabled || pending?.state === "pending" ? " disabled" : ""}>${label}${pending?.state === "pending" ? " …" : ""}</button>${pending?.state === "failed" ? `<span class="err" role="alert">${h(pending.text ?? "Failed")}</span>` : ""}${!command.enabled && command.disabledText ? `<span class="dim small">${h(command.disabledText)}</span>` : ""}`;
}

function renderBatches(m: ViewModel, s: NowSnapshot): string {
  const items = s.batches.map((b) => {
    const project = s.projects.find((p) => p.id === b.projectId);
    const showRouting = b.state === "draft" || b.state === "running" || b.state === "paused";
    const k = b.counts;
    const counts = [`${k.merged} of ${k.cards} merged`];
    if (k.dropped) counts.push(`${k.dropped} dropped`);
    if (k.removed) counts.push(`${k.removed} removed`);
    counts.push(`${b.openRuns} of ${b.parallelLimit} agents`);
    return `<li class="bt" data-batch="${b.id}">
    <div class="r1"><b>${h(b.name)}</b><span class="state ${b.state}">${h(b.state)}</span>${project ? `<span class="dim">${h(project.name)}</span>` : ""}${b.needIds.length ? `<span class="badge bad">needs you</span>` : ""}</div>
    <div class="dim">${h(counts.join(" · "))}${b.finishedAt !== null ? ` · finished ${clock(b.finishedAt, s.timezone)}` : ""}</div>
    ${b.commands.length || showRouting ? `<div class="acts">
      ${b.commands.map((c) => renderCommandButton(m, b, c)).join("")}
      ${showRouting
        ? `<a class="btn sm" href="/insights#routing-batch-${b.id}">Routing preview</a>` : ""}</div>` : ""}
  </li>`;
  });
  return `<section class="panel" id="batches" aria-labelledby="batches-title">
  <div class="ph"><h2 id="batches-title">Batches</h2><span>${plural(s.batches.length, "batch", "batches")}</span></div>
  ${items.length ? `<ul class="list">${items.join("")}</ul>` : `<p class="empty pad">No batches yet</p>`}
</section>`;
}

const ROLE_LETTER: Record<SlotRole, string> = { worker: "W", reviewer: "R", gate: "G" };
const SERVER_DOT: Record<Server["state"], string> = { ok: "ok", unreachable: "bad", disabled: "" };

function renderServers(s: NowSnapshot): string {
  const setup = s.viewer.role === "admin" ? '<a href="/settings#servers">Add servers in Settings</a>.'
    : "An administrator can add servers in Settings.";
  const w = s.status.slots.worker;
  const items = s.servers.map((srv) => {
    const pips = srv.roles.map((role) => {
      const slots = srv.slots.filter((slot) => slot.role === role);
      return `<span class="pipset" title="${role} slots: ${slots.length - srv.free[role]} busy of ${slots.length}">${ROLE_LETTER[role]}<span class="pip">${slots.map((slot) => `<i class="${slot.run ? "on" : ""}"></i>`).join("")}</span></span>`;
    }).join("");
    return `<li class="srv${srv.enabled ? "" : " off"}">
    <div class="r1"><span class="dot ${SERVER_DOT[srv.state]}" aria-hidden="true"></span><span class="name">${h(srv.name)}</span><span class="roles">${h(srv.roles.join(" · "))}</span><span class="slots">${pips}</span></div>
    <div class="doing">${h(srv.line)}</div>
  </li>`;
  });
  return `<section class="panel" aria-labelledby="servers-title">
  <div class="ph"><h2 id="servers-title">Servers</h2><span>${w.total > 0 ? `${w.busy} of ${plural(w.total, "worker slot")} busy` : ""}</span></div>
  ${items.length ? `<ul class="list">${items.join("")}</ul>` : `<p class="empty pad">No servers yet. ${setup}</p>`}
</section>`;
}

function renderActivity(m: ViewModel, s: NowSnapshot): string {
  if (s.activity.length === 0) return `<section class="ticker panel" aria-label="Activity"><span class="dim">No activity yet</span></section>`;
  const item = (a: NowSnapshot["activity"][number]) => {
    const text = a.cardId !== null && s.cards.some((c) => c.id === a.cardId)
      ? `<button class="link plain" data-card="${a.cardId}">${h(a.text)}</button>` : h(a.text);
    return `<b>${clock(a.at, s.timezone)}</b> ${text}`;
  };
  return `<section class="ticker panel" aria-label="Activity">
  ${s.activity.slice(0, 3).map((a) => `<span>${item(a)}</span>`).join("")}
  <details data-act="activity"${m.activityOpen ? " open" : ""}><summary>Activity log</summary><ol class="log">${s.activity.map((a) => `<li>${item(a)}</li>`).join("")}</ol></details>
</section>`;
}

// ---------------------------------------------------------------------------------------------------
// The card drawer.

function renderAction(m: ViewModel, c: Card, a: CardAction): string {
  const title = a.disabledText ? ` title="${attr(a.disabledText)}"` : "";
  if (a.kind === "remove_from_batch" || a.kind === "release_hold") {
    const release = a.kind === "release_hold";
    const actionId = release ? actionKey.releaseHold(c.id) : c.batch ? actionKey.remove(c.batch.id, c.id) : "";
    const pending = m.pending.get(actionId);
    return `<button class="btn sm" data-act="${release ? "release-hold" : "remove"}" data-card="${c.id}"${release ? "" : ` data-batch="${c.batch?.id ?? ""}"`}${title}${!a.enabled || pending?.state === "pending" ? " disabled" : ""}>${h(a.label)}${pending?.state === "pending" ? " …" : ""}</button>${pending?.state === "failed" ? `<span class="err" role="alert">${h(pending.text ?? "Failed")}</span>` : ""}`;
  }
  const href = safeHref(a.href);
  if (!a.enabled || href === null) return `<span class="btn sm" aria-disabled="true"${title}>${h(a.label)}</span>`;
  return `<a class="btn sm" href="${attr(href)}" target="_blank" rel="noopener">${h(a.label)}</a>`;
}

function findingsText(c: Card): string | null {
  const order = ["blocker", "major", "minor", "nit"] as const;
  const parts = order.filter((sev) => c.openFindings[sev]).map((sev) => `${c.openFindings[sev]} ${sev}`);
  return parts.length ? parts.join(", ") : null;
}

export function renderDrawer(m: ViewModel, s: NowSnapshot): string {
  if (m.openCardId === null) return "";
  const c = s.cards.find((x) => x.id === m.openCardId);
  if (!c) return "";
  const tz = s.timezone;
  const project = s.projects.find((p) => p.id === c.projectId);
  const batch = c.batch ? s.batches.find((b) => b.id === c.batch!.id) : undefined;
  const run = c.run;
  const sub = [project?.name, c.pr ? `PR #${c.pr.number}` : null, batch?.name ?? null,
    c.detail.firstStartedAt !== null ? `started ${clock(c.detail.firstStartedAt, tz)}` : null,
    run?.server ? `on ${run.server.name} with ${run.model} ${run.effort}` : null].filter((x): x is string => !!x);
  const openRun = run && OPEN_RUN.has(run.state) ? run : null;
  const happeningExtra: string[] = [];
  if (openRun?.startedAt != null) happeningExtra.push(`Running for <span data-since="${openRun.startedAt}">${span(m.now - openRun.startedAt)}</span>.`);
  const deadlineAt = (openRun?.kind === "triage" ? null : openRun?.deadlineAt) ?? c.waiting.deadlineAt;
  if (deadlineAt != null) happeningExtra.push(`You get an alert at ${clock(deadlineAt, tz)} if it is still open.`);
  if (openRun?.cancelRequestedAt != null) happeningExtra.push(`Cancel asked for at ${clock(openRun.cancelRequestedAt, tz)}.`);
  if (openRun && openRun.nudges > 0) happeningExtra.push(`Reminded ${openRun.nudges === 1 ? "once" : `${openRun.nudges} times`}.`);

  const facts: [string, string][] = [
    ["Stage", STAGE_LABEL[c.stage] + (c.outcome ? ` · ${c.outcome}` : "")],
    ["Waiting on", `${c.waiting.reason === "fix_publication" || c.waiting.reason === "work_publication" || c.waiting.reason === "pr_unobserved" ? "the pull request" : ON_LABEL[c.waiting.on]} since ${clock(c.waiting.since, tz)}`],
  ];
  if (c.hold !== "none") facts.push(["Hold", c.hold === "owner" ? "waits for your decision" : `held${c.holdReason ? `: ${c.holdReason}` : ""}`]);
  if (c.rounds.review + c.rounds.fix > 0) facts.push(["Rounds", `Review ${c.rounds.review} · Fix ${c.rounds.fix} of ${c.rounds.maxFix}`]);
  const findings = findingsText(c);
  if (findings) facts.push(["Open findings", findings]);
  const sizeRisk = [c.size ? `size ${c.size}` : null, c.risk ? `${c.risk} risk` : null].filter((x): x is string => !!x);
  if (sizeRisk.length) facts.push(["Card", sizeRisk.join(" · ")]);
  const externalHref = cardLinkHref(c.externalUrl);
  if (c.externalUrl && externalHref === null) facts.push(["Linked item", c.externalUrl]);
  if (c.pr) facts.push(["Head", c.pr.headSha]);
  if (c.doneAt !== null) facts.push(["Closed", clock(c.doneAt, tz) + (c.startToEndMs !== null ? ` · ${span(c.startToEndMs)} start to end` : "")]);

  const intervals = c.detail.intervals.map((i) => ({ ...i, ms: (i.leftAt ?? m.now) - i.enteredAt }));
  const longest = Math.max(1, ...intervals.map((i) => i.ms));
  const rows = intervals.map((i) => `<div class="row"><span>${h(STAGE_LABEL[i.stage])}<span class="dim"> · ${h(ON_LABEL[i.waitingOn])}</span></span>
    <span class="trk"><i class="${i.waitingOn === "agent" ? "" : "wait"}" style="width:${Math.max(2, Math.round((i.ms / longest) * 100))}%"></i></span>
    <span class="v">${clock(i.enteredAt, tz)} · ${span(i.ms)}${i.leftAt === null ? " so far" : ""}</span></div>`).join("");

  const runs = c.detail.runs.map((r) => {
    const parts = [`${r.kind} ${r.attempt > 1 ? `attempt ${r.attempt}` : ""}`.trim(), r.state, r.server?.name, `${r.model} ${r.effort}`];
    if (r.startedAt !== null) parts.push(`${clock(r.startedAt, tz)}${r.endedAt !== null ? `–${clock(r.endedAt, tz)} (${span(r.endedAt - r.startedAt)})` : ""}`);
    if (r.verdict) parts.push(r.verdict === "approve" ? "approved" : "asked for changes");
    if (r.reviewedSha) parts.push(`reviewed ${r.reviewedSha}`);
    if (r.triage) parts.push(`head ${r.triage.headSha.slice(0, 12)}`);
    if (r.errorClass) parts.push(`error: ${r.errorClass}`);
    if (r.tokensIn !== null && r.tokensOut !== null) parts.push(`${Math.round(r.tokensIn / 1000)}k in / ${Math.round(r.tokensOut / 1000)}k out`);
    if (r.cost !== null) parts.push(`$${r.cost.toFixed(2)}`);
    const found = r.findings.length === 0 ? "" : `<ul class="findings">${r.findings.map((f) =>
      `<li class="${f.fixedByRunId !== null ? "fixed" : ""}"><span class="sev ${f.severity}">${f.severity}</span> ${h(f.title)}${f.location ? ` <span class="mono dim">${h(f.location)}</span>` : ""}${f.fixedByRunId !== null ? ` <span class="dim">fixed by run ${f.fixedByRunId}</span>` : ""}</li>`).join("")}</ul>`;
    const publications = r.reviewPublications?.map(({ kind, text }) =>
      `<li><strong>${kind === "summary" ? "GitHub summary" : "GitHub approval"}</strong> · ${h(text)}</li>`).join("");
    return `<li class="run"><span class="dot ${RUN_DOT[r.state]}" aria-hidden="true"></span><span>${h(parts.filter(Boolean).join(" · "))}</span>${safeHref(r.agentUrl) ? ` <a class="link" href="${attr(safeHref(r.agentUrl)!)}" target="_blank" rel="noopener">agent thread</a>` : ""}${r.triage ? renderTriageAdvice(r.triage) : ""}${found}${publications ? `<ul class="findings">${publications}</ul>` : ""}</li>`;
  }).join("");

  const deps = c.detail.dependencies.map((d) =>
    `<li>${safeHref(d.url) ? `<a class="link" href="${attr(safeHref(d.url)!)}" target="_blank" rel="noopener">${h(d.key)} ${h(d.title)}</a>` : `${h(d.key)} ${h(d.title)}`} <span class="dim">${h(STAGE_LABEL[d.stage])}${d.done ? " · done" : " · not done"}</span></li>`).join("");
  const needs = s.needs.filter((n) => c.needIds.includes(n.id));

  return `<div class="scrim" data-act="close"></div>
<aside class="drawer panel" role="dialog" aria-modal="true" aria-labelledby="drawer-title" data-drawer="${c.id}" tabindex="-1">
  <div class="dh">
    <div>
      <h2 id="drawer-title">${h(c.key)} ${h(c.title)}</h2>
      <p class="dim">${h(sub.join(" · "))}</p>
    </div>
    <button class="btn sm close" data-act="close" aria-label="Close the card">Close</button>
  </div>
  <div class="acts">${c.detail.actions.map((a) => renderAction(m, c, a)).join("")}${externalHref ? `<a class="btn sm" href="${attr(externalHref)}" target="_blank" rel="noopener">Linked item</a>` : ""}</div>
  ${needs.map((n) => renderNeed(m, s, n, "drawer")).join("")}
  <div class="dgrid">
    <section class="say"><h3>What is happening</h3><p>${h(c.detail.happening)}</p>${happeningExtra.length ? `<p class="dim">${happeningExtra.join(" ")}</p>` : ""}</section>
    <section class="say"><h3>What happens next</h3><p>${h(c.detail.nextText)}</p>${c.detail.next.length ? `<p class="steps">${c.detail.next.map((n) => `<span class="step ${n.kind}">${h(n.label)}</span>`).join("")}</p>` : ""}</section>
  </div>
  <dl class="facts">${facts.map(([k, v]) => `<div><dt>${h(k)}</dt><dd>${h(v)}</dd></div>`).join("")}</dl>
  <section><h3 class="sh">Time so far</h3><div class="rows">${rows}</div>
    <div class="legend"><span><i></i>agent working</span><span><i class="wait"></i>waiting</span></div></section>
  <section><h3 class="sh">Runs</h3>${runs ? `<ul class="runs">${runs}</ul>` : `<p class="dim">No runs yet.</p>`}</section>
  ${deps ? `<section><h3 class="sh">Builds on</h3><ul class="deps">${deps}</ul></section>` : ""}
</aside>`;
}
