import { isOpenRunState, json, type Db, type Params } from "../../src/db/index.ts";
import { NEED_OPTIONS } from "../../src/engine/index.ts";
import type { World } from "../fixtures/now/world.ts";
import { waitingOnFor } from "../../src/now/projection.ts";
import type { SettingsWorld } from "../fixtures/settings/world.ts";
import { SLOT_ROLES, type TestTarget, type TestView } from "../../src/settings/contract.ts";
import { CONNECTIONS, projectRulesKey } from "../../src/server/settings-data.ts";

function row(db: Db, table: string, fields: Params): void {
  const keys = Object.keys(fields);
  db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((k) => ":" + k).join(",")})`).run(fields);
}

export function databaseNowWorld(w: World): World {
  const pullRequests = new Set<string>();
  for (const card of w.cards) {
    for (const run of card.runs) if (run.state === "starting") run.startedAt ??= card.since;
    // Sample PRs can repeat between old and active cards. SQLite requires a unique PR per project.
    if (!card.pr) continue;
    while (pullRequests.has(`${card.projectId}:${card.pr.number}`)) card.pr.number += 1_000;
    pullRequests.add(`${card.projectId}:${card.pr.number}`);
  }
  for (const need of w.needs) {
    if (need.cardId === null || (need.kind !== "ready_to_merge" && need.kind !== "pr_closed")) continue;
    const card = w.cards.find((c) => c.id === need.cardId)!;
    need.pullRequest = { number: card.pr?.number ?? null, headSha: card.pr?.headSha.padStart(40, "0") ?? null };
  }
  return w;
}

export function seedNow(db: Db, w: World): void {
  const created_at = w.dayStart - 86_400_000;
  for (const p of w.projects) row(db, "project", { id: p.id, name: p.name, repo: p.repo, created_at });
  for (const h of w.servers) {
    row(db, "host", { id: h.id, name: h.name, enabled: Number(h.enabled), state: h.state === "ok" ? "online" : "offline", created_at });
    for (const slot of h.slots) row(db, "host_slot", { id: slot.id, host_id: h.id, role: slot.role, slot_no: slot.slotNo, created_at });
  }
  for (const c of w.cards) {
    const starts = [...c.past, [c.stage, waitingOnFor(c.reason), c.since] as const];
    const stageSince = starts.slice().reverse().findIndex(([stage]) => stage !== c.stage);
    const entered = starts[stageSince === -1 ? 0 : starts.length - stageSince][2];
    const sourceKey = String(c.number);
    const orderKey = Number(c.orderKey);
    row(db, "card", {
      id: c.id, project_id: c.projectId, source_key: sourceKey, title: c.title,
      url: `${w.projects.find((p) => p.id === c.projectId)!.url}/issues/${c.number}`, external_url: c.externalUrl,
      size: c.size?.toLowerCase() ?? null, risk: c.risk, order_key: orderKey, stage: c.stage, stage_since: entered,
      hold: c.hold, hold_reason: c.holdReason, pr_number: c.pr?.number ?? null, head_sha: c.pr?.headSha.padStart(40, "0") ?? null,
      task_pull_request: c.pr === null ? null : json([c.pr.number, "open", c.pr.headSha.padStart(40, "0")]),
      closed_at: c.closedAt, created_at,
    });
    for (const [index, [stage, waiting_on, entered_at]] of starts.entries()) {
      row(db, "stage_interval", { card_id: c.id, stage, waiting_on, entered_at, left_at: starts[index + 1]?.[2] ?? null, created_at });
    }
    const attempts = new Map<string, number>();
    for (const r of c.runs) {
      const attempt = Math.max(r.attempt, (attempts.get(r.kind) ?? 0) + 1);
      attempts.set(r.kind, attempt);
      row(db, "run", {
        id: r.id, card_id: c.id, kind: r.kind, attempt, host_id: r.server,
        runtime: "T3 Code", model: r.model, effort: r.effort, launch_key: `fixture-${r.id}`,
        external_ref: r.kind === "work" && r.startedAt !== null ? `ref-${r.id}` : null,
        state: r.state, started_at: r.startedAt,
        ended_at: r.endedAt, deadline_at: r.deadlineAt, nudges: r.nudges, cancel_requested_at: r.cancelRequestedAt,
        error_class: r.errorClass, tokens_in: r.tokensIn, tokens_out: r.tokensOut, cost: r.cost,
        result: r.verdict ? json({ verdict: r.verdict, reviewed_sha: r.reviewedSha?.padStart(40, "0") }) : null, created_at,
      });
      if (r.slot !== null && isOpenRunState(r.state)) {
        row(db, "slot_lease", { host_slot_id: r.slot, run_id: r.id, acquired_at: r.startedAt ?? c.since });
      }
    }
  }
  for (const c of w.cards) {
    for (const d of c.deps) row(db, "card_dependency", { card_id: c.id, depends_on_card_id: d, created_at });
    for (const r of c.runs) {
      for (const f of r.findings) row(db, "review_finding", {
        id: f.id, run_id: r.id, severity: f.severity, title: f.title, location: f.location, fixed_by_run_id: f.fixedByRunId, created_at,
      });
    }
  }
  for (const b of w.batches) {
    row(db, "batch", { id: b.id, project_id: b.projectId, name: b.name, parallel_limit: b.parallelLimit, created_at });
    for (const c of w.cards) {
      if (c.batch?.id !== b.id) continue;
      row(db, "batch_card", { batch_id: b.id, project_id: b.projectId, card_id: c.id,
        position: c.batch.position, state: c.batch.state, created_at });
    }
    db.prepare("UPDATE batch SET state = ?, started_at = ?, finished_at = ? WHERE id = ?").run(b.state, b.startedAt, b.finishedAt, b.id);
  }
  for (const a of w.activity) {
    row(db, "event", { id: a.id, at: a.at, card_id: a.cardId, kind: a.cardId === null ? "batch.start" : "card.stage", actor: "fixture" });
  }
  for (const n of w.needs) {
    row(db, "event", { kind: "need.opened", card_id: n.cardId, at: n.openedAt, actor: "fixture" });
    const event = db.prepare("SELECT last_insert_rowid() AS id").get()!.id as number;
    const options = NEED_OPTIONS[n.kind];
    row(db, "needs_owner", { id: n.id, kind: n.kind, card_id: n.cardId, batch_id: n.batchId, cause_event_id: event,
      opened_at: n.openedAt, created_at: n.openedAt, reason: n.summary, options: json(options), recommended_action: options[0] ?? null });
  }
  for (const c of w.cards) {
    for (let i = 0; i < c.grantedFix; i++) {
      row(db, "event", { kind: "need.opened", card_id: c.id, at: c.since, actor: "fixture" });
      const event = db.prepare("SELECT last_insert_rowid() AS id").get()!.id as number;
      row(db, "needs_owner", { kind: "fix_rounds_used", card_id: c.id, cause_event_id: event,
        opened_at: c.since, resolved_at: c.since, created_at: c.since, reason: "Fix rounds used.", resolution: "one_more" });
    }
  }
}

export function seedSettings(db: Db, w: SettingsWorld): void {
  const created_at = w.now - 86_400_000;
  const people = new Map<string, number>();
  function user(name: string) {
    const known = people.get(name);
    if (known !== undefined) return known;
    const id = people.size + 1;
    row(db, "user", { id, name, created_at });
    people.set(name, id);
    return id;
  }
  function testResult(target: TestTarget, id: number | string, result: TestView | null, keyAt: number | null = null) {
    if (!result) return;
    row(db, "outbox", {
      kind: "settings_test", dedupe_key: `fixture-${target}-${id}`,
      payload: json({ target, id, keyRevision: keyAt === null ? null : 1 }),
      state: result.state === "passed" ? "sent" : result.state === "failed" ? "failed" : "pending",
      created_at: result.startedAt, sent_at: result.finishedAt,
    });
  }
  for (const c of w.connections) {
    const key = c.keys[0];
    if (key.set) row(db, "secret", {
      name: CONNECTIONS.find((entry) => entry.id === c.id)!.secretName, ciphertext: Buffer.alloc(32), nonce: Buffer.alloc(12),
      key_version: 1, created_at, updated_at: key.updatedAt, updated_by: key.updatedBy === null ? null : user(key.updatedBy),
    });
    testResult("connection", c.id, c.test, c.test?.finishedAt != null && c.test.finishedAt < (key.updatedAt ?? 0) ? null : key.updatedAt);
  }
  let nextCard = 1;
  for (const p of w.projects) {
    row(db, "project", { id: p.id, name: p.repo.split("/")[1], repo: p.repo, enabled: Number(p.enabled),
      default_branch: p.defaultBranch, created_at });
    const rulesKey = projectRulesKey(p.id);
    row(db, "setting", { key: rulesKey, value: json(p.rules), created_at, updated_at: created_at });
    for (let i = 0; i < p.openCards; i++) {
      row(db, "card", {
        id: nextCard++, project_id: p.id, title: "Queued work", url: `https://github.com/${p.repo}/issues/${i + 1}`,
        source_key: String(i + 1), stage_since: created_at, created_at,
      });
    }
    if (p.batchText) row(db, "batch", { project_id: p.id, name: p.batchText.split(" running")[0],
      state: "running", started_at: created_at, created_at });
    testResult("project", p.id, p.test);
  }
  for (const h of w.servers) {
    row(db, "host", { id: h.id, name: h.name, state: h.reachable ? "online" : "offline", enabled: Number(h.enabled), created_at });
    for (const role of SLOT_ROLES) {
      for (let i = 0; i < h.slots[role].total; i++) {
        row(db, "host_slot", { host_id: h.id, role, slot_no: i + 1, created_at });
        const slot = db.prepare("SELECT last_insert_rowid() AS id").get()!.id as number;
        if (i >= h.slots[role].busy) continue;
        const card = nextCard++;
        row(db, "card", { id: card, project_id: w.projects[0].id, source_key: String(card + 1000), title: "Work in progress",
          url: w.projects[0].repo, stage: "working", stage_since: created_at, created_at });
        row(db, "run", { card_id: card, kind: role === "reviewer" ? "review" : role === "worker" ? "work" : "gate",
          attempt: 1, host_id: h.id, launch_key: `fixture-${card}`, state: "reserved", deadline_at: w.now + 60_000, created_at });
        const run = db.prepare("SELECT last_insert_rowid() AS id").get()!.id as number;
        row(db, "slot_lease", { host_slot_id: slot, run_id: run, acquired_at: created_at });
      }
    }
    testResult("server", h.id, h.test);
  }
  for (const a of w.audit) row(db, "audit", { id: a.id, at: a.at, user_id: user(a.user), action: ({
    "Replaced key": "secret.set", "Changed slots": "host.slots", "Added server": "host.create", "Added project": "project.create",
    "Changed project": "project.edit", "Disabled server": "host.enabled",
  } as Record<string, string>)[a.action] ?? "setting.set", target: "settings" });
}
