// An in-memory stand-in for the database and the loop of task 5, for the engine tests. Not a test file itself.
//
// The world holds rows like the tables do, builds the views the engine reads, applies the engine's changes, and
// runs the loop's pass after each fact: due -> apply, want for every card -> assign -> apply each result. A mirror
// can replay every setup step and every list of changes into a real database (acceptance check 5); ids are
// allocated in the same order on both sides and compared.

import {
  apply,
  assign,
  due,
  want,
  type ApplyResult,
  type AssignResult,
  type BatchInfo,
  type BatchLoad,
  type BatchState,
  type CardInfo,
  type Change,
  type Fact,
  type FindingInfo,
  type Id,
  type MemberInfo,
  type NeedInfo,
  type Policy,
  type RunInfo,
  type SlotInfo,
  type SlotRole,
  type View,
  type Want,
} from "../../src/engine/index.ts";

export interface HostRec { id: Id; name: string; enabled: boolean }
export interface SlotRec { id: Id; host_id: Id; role: SlotRole }
export interface BatchRec { id: Id; project_id: Id; state: BatchState; parallel_limit: number }
export interface DepRec { card_id: Id; depends_on: Id; waived?: boolean }
export interface OutboxRec { kind: string; run_id: Id | null; card_id: Id | null }

/** Receives every write of the world, in order. */
export interface Mirror {
  addProject(id: Id): void;
  addHost(host: HostRec): void;
  addSlot(slot: SlotRec): void;
  addCard(card: CardInfo): void;
  addBatch(batch: BatchRec): void;
  addMember(member: MemberInfo): void;
  addDependency(dep: DepRec): void;
  setHostEnabled(id: Id, enabled: boolean): void;
  /** `ids[i]` is the id the world gave the row created by `changes[i]`, if any. */
  write(changes: readonly Change[], ids: readonly (Id | undefined)[], now: number): void;
}

export interface Delivery {
  fact: Fact;
  view: View;
  result: ApplyResult;
  now: number;
}

export interface Pass {
  wants: Want[];
  slots: SlotInfo[];
  batches: BatchLoad[];
  result: AssignResult;
  /** Card holds and batch states before the results were applied. */
  before: World;
}

export interface Hooks {
  /** Called before a fact is applied, with the world as it is. */
  beforeDeliver?(world: World, fact: Fact, view: View): void;
  /** Called after the changes were applied. */
  afterDeliver?(world: World, delivery: Delivery): void;
  afterPass?(world: World, pass: Pass): void;
}

const OPEN = new Set(["reserved", "starting", "running", "unknown"]);
export const isOpenState = (state: string): boolean => OPEN.has(state);

export class World {
  now = 1_000_000;
  policy: Policy;
  projects: Id[] = [];
  cards = new Map<Id, CardInfo>();
  runs = new Map<Id, RunInfo>();
  findings = new Map<Id, FindingInfo>();
  needs = new Map<Id, NeedInfo>();
  deps: DepRec[] = [];
  batches = new Map<Id, BatchRec>();
  members = new Map<Id, MemberInfo>();
  hosts = new Map<Id, HostRec>();
  slots = new Map<Id, SlotRec>();
  /** slot id -> run id */
  leases = new Map<Id, Id>();
  outbox = new Map<string, OutboxRec>();
  next = { project: 1, card: 1, run: 1, finding: 1, need: 1, member: 1, batch: 1, host: 1, slot: 1 };
  mirror: Mirror | null = null;
  hooks: Hooks = {};
  /** Count of applied lists of changes, by fact type, and of facts that changed nothing, by reason. */
  stats = new Map<string, number>();

  constructor(policy: Policy) {
    this.policy = policy;
  }

  clone(): World {
    const w = new World(this.policy);
    w.now = this.now;
    w.projects = [...this.projects];
    for (const [k, v] of this.cards) w.cards.set(k, { ...v });
    for (const [k, v] of this.runs) w.runs.set(k, { ...v });
    for (const [k, v] of this.findings) w.findings.set(k, { ...v });
    for (const [k, v] of this.needs) w.needs.set(k, { ...v });
    w.deps = this.deps.map((d) => ({ ...d }));
    for (const [k, v] of this.batches) w.batches.set(k, { ...v });
    for (const [k, v] of this.members) w.members.set(k, { ...v });
    for (const [k, v] of this.hosts) w.hosts.set(k, { ...v });
    for (const [k, v] of this.slots) w.slots.set(k, v);
    w.leases = new Map(this.leases);
    w.outbox = new Map(this.outbox);
    w.next = { ...this.next };
    return w;
  }

  // Setup ------------------------------------------------------------------------------------------------------

  addProject(): Id {
    const id = this.next.project++;
    this.projects.push(id);
    this.mirror?.addProject(id);
    return id;
  }

  addHost(name: string, roles: SlotRole[]): Id {
    const host: HostRec = { id: this.next.host++, name, enabled: true };
    this.hosts.set(host.id, host);
    this.mirror?.addHost(host);
    for (const role of roles) {
      const slot: SlotRec = { id: this.next.slot++, host_id: host.id, role };
      this.slots.set(slot.id, slot);
      this.mirror?.addSlot(slot);
    }
    return host.id;
  }

  addCard(projectId: Id, orderKey = 0): Id {
    const card: CardInfo = {
      id: this.next.card++,
      project_id: projectId,
      stage: "up_next",
      hold: "none",
      hold_reason: null,
      pr_number: null,
      head_sha: null,
      task_pull_request: null,
      publication_run_id: null,
      publication_deadline_at: null,
      owner_held: 0,
      order_key: orderKey,
      waiting_on: "slot",
    };
    this.cards.set(card.id, card);
    this.mirror?.addCard(card);
    return card.id;
  }

  addBatch(projectId: Id, parallelLimit: number): Id {
    const batch: BatchRec = { id: this.next.batch++, project_id: projectId, state: "draft", parallel_limit: parallelLimit };
    this.batches.set(batch.id, batch);
    this.mirror?.addBatch(batch);
    return batch.id;
  }

  /** Setup only: a card joins a draft batch. Later joins go through BatchCommand add. */
  addMember(batchId: Id, cardId: Id): Id {
    const position = [...this.members.values()].filter((m) => m.batch_id === batchId && m.state !== "removed").length;
    const member: MemberInfo = { id: this.next.member++, batch_id: batchId, card_id: cardId, position, state: "queued" };
    this.members.set(member.id, member);
    this.mirror?.addMember(member);
    return member.id;
  }

  /** Setup only. Later dependencies arrive with TaskChanged. */
  addDependency(cardId: Id, dependsOn: Id): void {
    const dep = { card_id: cardId, depends_on: dependsOn };
    this.deps.push(dep);
    this.mirror?.addDependency(dep);
  }

  /** A settings change (not an engine write); then HostChanged goes to the cards it may concern. */
  setHostEnabled(hostId: Id, enabled: boolean): void {
    const host = this.hosts.get(hostId)!;
    if (host.enabled === enabled) return;
    host.enabled = enabled;
    this.mirror?.setHostEnabled(hostId, enabled);
    const concerned = [...this.needs.values()]
      .filter((n) => n.resolved_at === null && n.kind === "cannot_place" && n.card_id !== null)
      .map((n) => n.card_id!);
    for (const cardId of [...new Set(concerned)].sort((a, b) => a - b)) {
      this.deliverTo({ type: "HostChanged", host_id: hostId, enabled }, this.cardView(cardId));
    }
  }

  // Views ---------------------------------------------------------------------------------------------------------

  openMembership(cardId: Id): MemberInfo | null {
    for (const m of this.members.values()) {
      if (m.card_id === cardId && (m.state === "queued" || m.state === "active")) return { ...m };
    }
    return null;
  }

  openRunsOfBatch(batchId: Id): RunInfo[] {
    const cards = new Set(
      [...this.members.values()]
        .filter((m) => m.batch_id === batchId && (m.state === "queued" || m.state === "active"))
        .map((m) => m.card_id),
    );
    return [...this.runs.values()].filter((r) => cards.has(r.card_id) && isOpenState(r.state));
  }

  batchInfo(batchId: Id): BatchInfo | null {
    const b = this.batches.get(batchId);
    if (b === undefined) return null;
    return {
      ...b,
      members: [...this.members.values()].filter((m) => m.batch_id === batchId && m.state !== "removed").map((m) => ({ ...m })),
      open_runs: this.openRunsOfBatch(batchId).map((r) => {
        const { launch_key } = r;
        return {
          id: r.id,
          card_id: r.card_id,
          kind: r.kind,
          state: r.state,
          launch_key,
          deadline_at: r.deadline_at,
          cancel_requested_at: r.cancel_requested_at,
        };
      }),
      needs: [...this.needs.values()].filter((n) => n.batch_id === batchId).map((n) => ({ ...n })),
    };
  }

  cardView(cardId: Id, batchId?: Id): View {
    const card = this.cards.get(cardId);
    if (card === undefined) return this.emptyView(batchId);
    const runs = [...this.runs.values()].filter((r) => r.card_id === cardId).map((r) => ({ ...r }));
    const runIds = new Set(runs.map((r) => r.id));
    const membership = this.openMembership(cardId);
    const batch = batchId ?? membership?.batch_id;
    return {
      card: { ...card },
      runs,
      findings: [...this.findings.values()].filter((f) => runIds.has(f.run_id)).map((f) => ({ ...f })),
      needs: [...this.needs.values()].filter((n) => n.card_id === cardId).map((n) => ({ ...n })),
      dependencies: this.deps
        .filter((d) => d.card_id === cardId)
        .map((d) => ({
          card_id: d.depends_on,
          stage: this.cards.get(d.depends_on)!.stage,
          waived: d.waived === true,
        })),
      membership,
      batch: batch === undefined ? null : this.batchInfo(batch),
    };
  }

  emptyView(batchId?: Id): View {
    return {
      card: null,
      runs: [],
      findings: [],
      needs: [],
      dependencies: [],
      membership: null,
      batch: batchId === undefined ? null : this.batchInfo(batchId),
    };
  }

  /** The view the loop would load for a fact, with the card that already has the fact's pull request number. */
  viewFor(fact: Fact): View {
    const view = this.loadView(fact);
    const prNumber =
      fact.type === "PullRequestObserved"
        ? fact.number
        : fact.type === "RunReported"
          ? (fact.result as { pr_number?: unknown } | null)?.pr_number
          : undefined;
    if (view.card !== null && typeof prNumber === "number") {
      const card = view.card;
      const owner = [...this.cards.values()].find((c) => c.project_id === card.project_id && c.pr_number === prNumber && c.id !== card.id);
      view.pr_owner_card_id = owner?.id ?? null;
    }
    return view;
  }

  private loadView(fact: Fact): View {
    switch (fact.type) {
      case "BatchStuck":
        return this.emptyView(fact.batch_id);
      case "BatchCommand":
        return fact.card_id === undefined ? this.emptyView(fact.batch_id) : this.cardView(fact.card_id, fact.batch_id);
      case "OwnerDecision": {
        const need = this.needs.get(fact.need_id);
        if (need?.card_id != null) return this.cardView(need.card_id);
        if (need?.batch_id != null) return this.emptyView(need.batch_id);
        return this.emptyView();
      }
      case "RunReported":
      case "PublicationDeadlinePassed":
      case "ReleaseHold":
      case "DefectFollowup":
      case "PullRequestObserved":
      case "TaskChanged":
      case "TaskIssueAccessChanged":
      case "ProcessingFailed":
        return "card_id" in fact ? this.cardView(fact.card_id) : this.emptyView(fact.batch_id);
      case "OutboxLookupExhausted":
      case "CorePipeline":
      case "Granted":
      case "CannotPlace":
      case "PlacementRestored":
      case "RefreshWait":
        return this.cardView(fact.card_id);
      case "HostChanged":
        return this.emptyView();
      default: {
        const run = this.runs.get(fact.run_id);
        return run === undefined ? this.emptyView() : this.cardView(run.card_id);
      }
    }
  }

  wants(): Want[] {
    return [...this.cards.values()]
      .filter((c) => c.stage !== "done" && c.stage !== "dropped")
      .map((c) => want(this.cardView(c.id), this.policy));
  }

  slotInfo(): SlotInfo[] {
    const runOf = new Map(this.leases);
    return [...this.slots.values()].map((s) => {
      const host = this.hosts.get(s.host_id)!;
      return { id: s.id, host_id: s.host_id, host_name: host.name, host_enabled: host.enabled, role: s.role, run_id: runOf.get(s.id) ?? null };
    });
  }

  batchLoads(): BatchLoad[] {
    return [...this.batches.values()].map((b) => {
      const members = [...this.members.values()].filter((m) => m.batch_id === b.id && (m.state === "queued" || m.state === "active"));
      const cards = new Set(members.map((m) => m.card_id));
      const openNeeds = [...this.needs.values()].filter(
        (n) => n.resolved_at === null && (n.batch_id === b.id || (n.card_id !== null && cards.has(n.card_id))),
      ).length;
      return {
        id: b.id,
        state: b.state,
        parallel_limit: b.parallel_limit,
        open_runs: this.openRunsOfBatch(b.id).length,
        unfinished: members.length,
        open_needs: openNeeds,
      };
    });
  }

  // The loop ------------------------------------------------------------------------------------------------------

  /** Applies one fact (with the view the loop would load), then the follow-ups for dependents of dropped cards. */
  deliver(fact: Fact): ApplyResult {
    return this.deliverTo(fact, this.viewFor(fact));
  }

  deliverTo(fact: Fact, view: View): ApplyResult {
    this.hooks.beforeDeliver?.(this, fact, view);
    const result = apply(view, fact, this.now, this.policy);
    const stat = result.changes.length > 0 ? `applied:${fact.type}` : `none:${fact.type}:${result.reason}`;
    this.stats.set(stat, (this.stats.get(stat) ?? 0) + 1);
    this.applyChanges(result.changes);
    this.hooks.afterDeliver?.(this, { fact, view, result, now: this.now });
    // A dropped card: its dependents get a TaskChanged so they can ask the owner (engine-notes.md).
    for (const c of result.changes) {
      if (c.type === "card_stage" && c.to === "dropped") {
        for (const d of this.deps.filter((x) => x.depends_on === c.card_id).sort((a, b) => a.card_id - b.card_id)) {
          this.deliver({ type: "TaskChanged", card_id: d.card_id, closed: false });
        }
      }
    }
    return result;
  }

  /** due, then want and assign once, each result applied like any other fact. */
  pass(): Pass {
    for (const f of due([...this.runs.values()], this.now)) this.deliver(f);
    const wants = this.wants();
    const slots = this.slotInfo();
    const batches = this.batchLoads();
    const result = assign(wants, slots, batches, this.policy);
    const before = this.hooks.afterPass === undefined || result.grants.length === 0 ? this : this.clone();
    for (const g of result.grants) this.deliver(g);
    for (const c of result.impossible) this.deliver(c);
    for (const s of result.stuck) this.deliver(s);
    const pass = { wants, slots, batches, result, before };
    this.hooks.afterPass?.(this, pass);
    return pass;
  }

  applyChanges(changes: readonly Change[]): void {
    const ids: (Id | undefined)[] = [];
    const at = this.now;
    for (const c of changes) {
      let id: Id | undefined;
      switch (c.type) {
        case "run_reserve": {
          const { launch_key } = c;
          id = this.next.run++;
          this.runs.set(id, {
            id,
            card_id: c.card_id,
            kind: c.kind,
            attempt: c.attempt,
            parent_run_id: c.parent_run_id,
            host_id: c.host_id,
            slot_id: c.slot_id,
            launch_key,
            external_ref: null,
            state: "reserved",
            base_sha: c.base_sha,
            review_pr_number: c.review_pr_number,
            head_sha: null,
            deadline_at: c.deadline_at,
            cancel_requested_at: null,
            nudges: 0,
            last_observation_id: null,
            result: null,
            error_class: null,
          });
          if (this.leases.has(c.slot_id)) throw new Error(`slot ${c.slot_id} is busy`);
          this.leases.set(c.slot_id, id);
          break;
        }
        case "run_state": {
          const run = this.runs.get(c.run_id)!;
          if (run.state !== c.from) throw new Error(`run ${c.run_id} is ${run.state}, not ${c.from}`);
          Object.assign(run, c.patch);
          seen(run, c.patch.last_observation_id);
          run.state = c.to;
          if (!isOpenState(c.to)) {
            run.deadline_at = null;
            if (run.slot_id !== null) this.leases.delete(run.slot_id);
            run.slot_id = null;
          }
          break;
        }
        case "run_set": {
          const run = this.runs.get(c.run_id)!;
          Object.assign(run, c.patch);
          seen(run, c.patch.last_observation_id);
          break;
        }
        case "run_nudge": {
          const run = this.runs.get(c.run_id)!;
          run.nudges += 1;
          run.last_observation_id = c.observation_id;
          run.observation_ids = [...(run.observation_ids ?? []), c.observation_id];
          break;
        }
        case "card_stage": {
          const card = this.cards.get(c.card_id)!;
          if (card.stage !== c.from) throw new Error(`card ${c.card_id} is ${card.stage}, not ${c.from}`);
          card.stage = c.to;
          card.waiting_on = c.waiting_on;
          break;
        }
        case "card_waiting": {
          const card = this.cards.get(c.card_id)!;
          card.waiting_on = c.waiting_on;
          break;
        }
        case "card_hold": {
          const card = this.cards.get(c.card_id)!;
          card.hold = c.hold;
          card.hold_reason = c.reason;
          card.owner_held = c.owner_held ?? card.owner_held;
          break;
        }
        case "card_pr": {
          const card = this.cards.get(c.card_id)!;
          card.pr_number = c.pr_number;
          card.head_sha = c.head_sha;
          break;
        }
        case "card_pr_observed":
          this.cards.get(c.card_id)!.task_pull_request = c.observation;
          break;
        case "card_publication": {
          const card = this.cards.get(c.card_id)!;
          card.publication_run_id = c.run_id;
          card.publication_deadline_at = c.deadline_at;
          break;
        }
        case "dependency_add":
          this.deps.push({ card_id: c.card_id, depends_on: c.depends_on_card_id });
          break;
        case "dependency_waive": {
          const dep = this.deps.find((d) => d.card_id === c.card_id && d.depends_on === c.depends_on_card_id)!;
          if (dep.waived === true) throw new Error(`dependency ${c.card_id} -> ${c.depends_on_card_id} is already waived`);
          dep.waived = true;
          break;
        }
        case "finding_add":
          id = this.next.finding++;
          this.findings.set(id, { id, run_id: c.run_id, severity: c.severity, title: c.title, location: c.location, fixed_by_run_id: null });
          break;
        case "finding_fixed":
          this.findings.get(c.finding_id)!.fixed_by_run_id = c.fix_run_id;
          break;
        case "need_open":
          id = this.next.need++;
          this.needs.set(id, {
            id,
            card_id: c.card_id,
            batch_id: c.batch_id,
            kind: c.kind,
            options: c.options,
            resolved_at: null,
            resolution: null,
            run_id: c.run_id ?? null,
            dependency_ids: c.dependency_ids ?? null,
          });
          break;
        case "need_acknowledge":
          this.needs.get(c.need_id)!.acknowledged_at = c.at;
          break;
        case "need_resolve": {
          const need = this.needs.get(c.need_id)!;
          if (need.resolved_at !== null) throw new Error(`entry ${c.need_id} is already resolved`);
          need.resolved_at = c.at;
          need.resolution = c.resolution;
          break;
        }
        case "outbox":
          if (!this.outbox.has(c.dedupe_key)) {
            const runId = c.run_id ?? [...this.runs.values()].find((r) => r.launch_key === c.launch_key)?.id ?? null;
            this.outbox.set(c.dedupe_key, { kind: c.kind, run_id: runId, card_id: c.card_id });
          }
          break;
        case "batch_state": {
          const batch = this.batches.get(c.batch_id)!;
          if (batch.state !== c.from) throw new Error(`batch ${c.batch_id} is ${batch.state}, not ${c.from}`);
          batch.state = c.to;
          break;
        }
        case "member_add":
          id = this.next.member++;
          this.members.set(id, { id, batch_id: c.batch_id, card_id: c.card_id, position: c.position, state: "queued" });
          break;
        case "member_state": {
          const member = this.members.get(c.member_id)!;
          if (member.state !== c.from) throw new Error(`membership ${c.member_id} is ${member.state}, not ${c.from}`);
          member.state = c.to;
          break;
        }
      }
      ids.push(id);
    }
    if (changes.length > 0) this.mirror?.write(changes, ids, at);
  }
}

/** The loop keeps every consumed observation id of a run (table run_observation), not only the last. */
function seen(run: RunInfo, observationId: string | null | undefined): void {
  if (typeof observationId === "string") run.observation_ids = [...(run.observation_ids ?? []), observationId];
}

/** Deterministic random numbers (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A commit id from a number. */
export const sha = (n: number): string => n.toString(16).padStart(40, "0");
