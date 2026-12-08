import { one, type Db } from "../db/connection.ts";
import {
  activePreparation, claimEnqueue, eligibleQueueHead, recordEntry, settlePreparation, type Preparation,
} from "../db/production-queue.ts";
import { eligibleMerge } from "../db/migrations/0019-gate-and-merge.ts";
import { readQueuePublicId, reserveQueuePublicId } from "../db/queue-public-correlation.ts";
import {
  sameCandidate, sameTarget, validGitHubSha, type GateAttempt, type MergeCandidate, type MergeTarget,
} from "../engine/gate.ts";
import type { GitHubAdmission, ObservePullHead } from "../loop/ports.ts";
import { GitHubHttp, type GitHubHttpFixtureOptions, type WithBearer } from "../task-source/github-http.ts";
import { ENQUEUE, GitHubRepository, object } from "./github-admission.ts";
import { createPollingQueueChecks, type QueueSnapshot } from "./github-queue-feed.ts";
import { queuePublisher, type QueuePublisherOptions } from "./github-queue-publisher.ts";

export type ProductionQueueOptions = QueuePublisherOptions;

const unknown = { state: "unknown" } as const;
const absent = { state: "absent" } as const;
const unavailable = { state: "unavailable" } as const;

/** Opt in by wiring this port and a sandboxed runner through createApp's githubCorePipeline callback. */
export function createProductionQueueAdmission(bearer: WithBearer, options: ProductionQueueOptions, db: Db): GitHubAdmission {
  return productionQueue(bearer, options, db, (credential) => new GitHubHttp(credential, {}));
}

export function createProductionQueueAdmissionForFixture(bearer: WithBearer, options: ProductionQueueOptions, db: Db,
  transport: GitHubHttpFixtureOptions): GitHubAdmission {
  return productionQueue(bearer, options, db, (credential) => GitHubHttp.forFixture(credential, transport));
}

function productionQueue(bearer: WithBearer, input: ProductionQueueOptions, db: Db,
  makeHttp: (credential: WithBearer) => GitHubHttp): GitHubAdmission {
  const scope = { ...input, actionCheckNames: [...input.actionCheckNames] };
  const { repo, repositoryId, appId, installationId, branch, checkName, actionCheckNames } = scope;
  const names = [checkName, ...actionCheckNames];
  if (![repositoryId, appId, installationId].every((id) => Number.isSafeInteger(id) && id > 0) ||
      !repo.trim() || !branch.trim() || actionCheckNames.length === 0 ||
      new Set(names).size !== names.length || names.some((name) => !/^[\x20-\x7e]{1,100}$/.test(name) || name.trim() !== name)) {
    throw new TypeError("Invalid production queue pins or required check names");
  }

  const http = makeHttp(bearer);
  const github = new GitHubRepository(http, { repositoryIds: new Map([[repo, repositoryId]]), strictPullIdentity: true });
  const checks = createPollingQueueChecks(http, scope);
  const publisher = queuePublisher(db, http, makeHttp, scope);

  function bound(entry: Preparation): boolean {
    return entry.repository_id === repositoryId && entry.repo === repo &&
      entry.app_id === appId && entry.installation_id === installationId &&
      entry.target_branch === branch && entry.check_name === checkName;
  }

  function headPass(head: GateAttempt): boolean {
    const recorded = one<GateAttempt>(db, `SELECT h.* FROM (${eligibleQueueHead}) h
      JOIN card c ON c.id = h.card_id JOIN project p ON p.id = c.project_id
      WHERE h.id = :id AND h.card_id = :card AND p.repo = :repo`, { id: head.id, card: head.card_id, repo });
    return recorded !== undefined && sameCandidate(recorded, head);
  }

  function groupPass(candidate: MergeCandidate, key: string): boolean {
    const recorded = one<MergeCandidate>(db, `SELECT g.* FROM (${eligibleMerge}) e
      JOIN gate_attempt g ON g.id = e.gate_attempt_id JOIN merge_intent i ON i.gate_attempt_id = g.id AND i.batch_id = e.batch_id
      JOIN project p ON p.id = e.project_id JOIN outbox o ON o.id = i.outbox_id
      WHERE o.dedupe_key = :key AND o.state = 'sending' AND p.repo = :repo AND i.resolved_at IS NULL AND g.queue_head = 0`,
    { key, repo });
    return recorded !== undefined && sameCandidate(recorded, candidate);
  }

  function matchingGroup(active: Preparation, snapshot: QueueSnapshot, target: MergeTarget) {
    const group = snapshot.group;
    if (!bound(active) || !group || active.pull_id !== snapshot.pullId ||
        active.pr_number !== target.pr_number || active.head_sha !== target.head_sha) return;
    // An already identified entry can rebuild on a new base. A lost reply can only be
    // recovered from the original tuple and a freshly validated active queue entry.
    if (active.entry_id === null ? active.base_sha !== target.base_sha : active.entry_id !== group.entryId) return;
    return group;
  }

  async function currentGroup(target: MergeTarget, signal: AbortSignal, nodeId: string | undefined, observeHead?: ObservePullHead) {
    const active = activePreparation(db, scope);
    if (!active || active.entry_id === null || nodeId !== active.pull_id) return;
    const snapshot = await checks.poll(target, signal, { nodeId, observeHead });
    if (snapshot) return matchingGroup(active, snapshot, target);
  }

  async function recoverOld(active: Preparation, snapshot: QueueSnapshot, head: GateAttempt, headKey: string,
    signal: AbortSignal, observeHead?: ObservePullHead): Promise<boolean> {
    if (!bound(active) || !snapshot.empty) return false;
    const { nodeId, state } = await github.read(repo, active.pr_number, signal,
      active.pr_number === head.pr_number ? observeHead : undefined);
    if (nodeId !== active.pull_id || state.state === "unavailable") return false;
    if (state.state === "open") {
      // Enrollment with an unconfirmed reply remains ambiguous. For an acknowledged entry
      // a fresh gate can prepare again after the complete queue read confirms its removal.
      if (active.entry_id === null) return false;
      // A push between the two reads can invalidate the original gate before a fresh attempt exists.
      const newerHead = state.target.head_sha !== active.head_sha;
      const freshAttempt = readQueuePublicId(db, repositoryId, "enqueue", headKey) !== active.public_id;
      if (!newerHead && !freshAttempt) return false;
    }
    signal.throwIfAborted();
    settlePreparation(db, active.public_id);
    return true;
  }

  async function readCurrent(target: MergeTarget, signal: AbortSignal, observeHead?: ObservePullHead) {
    const { state, nodeId } = await github.read(repo, target.pr_number, signal, observeHead);
    if (state.state !== "open" || !sameTarget(state.target, target) || nodeId === undefined) return;
    return checks.poll(state.target, signal, { nodeId, observeHead });
  }

  return {
    queueRepository: repo,
    async inspect(project, pr, signal, observeHead) {
      if (project !== repo) return unavailable;
      const { state, nodeId } = await github.read(repo, pr, signal, observeHead);
      if (state.state !== "open") return state;
      const group = await currentGroup(state.target, signal, nodeId, observeHead);
      return { ...state, candidate_sha: group?.candidate.candidate_sha ?? null };
    },

    async prepareQueue(project, head, signal, stillEligible, observeHead) {
      if (project !== repo || head.target_branch !== branch || !headPass(head)) return null;
      const snapshot = await readCurrent(head, signal, observeHead);
      if (!snapshot) return null;
      const headKey = `queue-head:${head.id}:${appId}:${installationId}:${checkName}`;
      const active = activePreparation(db, scope);
      if (active) {
        const group = matchingGroup(active, snapshot, head);
        if (group) {
          signal.throwIfAborted();
          return recordEntry(db, active.public_id, group.entryId) ? group.candidate : null;
        }
        // Empty or stale queue reads cannot prove a request was never accepted.
        if (!await recoverOld(active, snapshot, head, headKey, signal, observeHead)) return null;
      }
      if (!snapshot.empty || !await publisher.protectedBranch(signal)) return null;

      const eligible = () => !signal.aborted && stillEligible() && headPass(head) && !activePreparation(db, scope);
      const checked = await publisher.confirmed(head.head_sha, headKey, signal);
      if (checked === undefined || (checked && !snapshot.canEnqueue)) return null;
      if (!checked) {
        const scopedApp = await publisher.scopedApp(signal, eligible);
        // The repository and pull are reread after credential preparation.
        const beforeCheck = scopedApp && await readCurrent(head, signal, observeHead);
        if (!scopedApp || !beforeCheck?.empty || beforeCheck.pullId !== snapshot.pullId ||
            !await publisher.publish(scopedApp, head.head_sha, headKey, signal, eligible)) return null;
      }

      const beforeEnqueue = await readCurrent(head, signal, observeHead);
      if (!beforeEnqueue?.empty || !beforeEnqueue.canEnqueue || beforeEnqueue.pullId !== snapshot.pullId ||
          !await publisher.protectedBranch(signal)) return null;
      const publicId = reserveQueuePublicId(db, repositoryId, "enqueue", headKey);
      const { status, data } = await github.request("/graphql", {
        method: "POST", singleSend: true, key: publicId, signal,
        stillEligible: () => eligible() && claimEnqueue(db, scope, publicId, head, snapshot.pullId),
        body: { query: ENQUEUE, variables: { pull: snapshot.pullId, head: head.head_sha, key: publicId } },
      });
      const reply = object(object(data.data).enqueuePullRequest);
      const entryId = object(reply.mergeQueueEntry).id;
      if (status === 200 && data.errors === undefined && reply.clientMutationId === publicId && typeof entryId === "string" && entryId) {
        signal.throwIfAborted();
        recordEntry(db, publicId, entryId);
      }
      return null;
    },

    async merge(project, candidate, key, signal, stillEligible, observeHead) {
      if (project !== repo || candidate.target_branch !== branch || !validGitHubSha(candidate.candidate_sha) ||
          !groupPass(candidate, key) || !await publisher.protectedBranch(signal).catch(() => false)) return absent;
      const eligible = () => !signal.aborted && stillEligible() && groupPass(candidate, key);
      const scopedApp = await publisher.scopedApp(signal, eligible).catch(() => undefined);
      if (!scopedApp) return absent;
      const current = await readCurrent(candidate, signal, observeHead);
      if (!current) return absent;
      const active = activePreparation(db, scope);
      const group = active?.entry_id && matchingGroup(active, current, candidate);
      if (!group) return absent;
      if (!sameCandidate(group.candidate, candidate)) return { state: "changed", observed_target: group.candidate };
      const activeId = active.public_id;
      const wrote = await publisher.publish(scopedApp, candidate.candidate_sha, key, signal,
        () => eligible() && activePreparation(db, scope)?.public_id === activeId);
      return wrote ? { state: "pending" } : unknown;
    },

    async lookup(project, candidate, key, signal, observeHead) {
      if (project !== repo || candidate.target_branch !== branch) return unknown;
      const { state, landing, nodeId } = await github.read(repo, candidate.pr_number, signal, observeHead);
      const dispatched = publisher.dispatchId(key) !== undefined;
      if (state.state === "merged") {
        if (!dispatched || !sameCandidate(state.candidate, candidate) || landing?.secondParentSha !== candidate.head_sha) {
          return { ...state, external: true };
        }
        const active = activePreparation(db, scope);
        if (!active || !bound(active) || active.entry_id === null || active.pull_id !== nodeId ||
            active.pr_number !== candidate.pr_number || active.head_sha !== candidate.head_sha) return { ...state, external: true };
        const verified = await publisher.confirmed(candidate.candidate_sha, key, signal).catch(() => undefined);
        return verified === true ? state : { ...state, external: true };
      }
      if (state.state === "closed") {
        return { state: "changed", observed_head: state,
          observed_target: { ...candidate, head_sha: state.head_sha, base_sha: "" } };
      }
      // The single-send transport cannot publish without committing a dispatch marker.
      if (!dispatched) return absent;
      if (state.state !== "open" || nodeId === undefined) return unknown;
      const active = activePreparation(db, scope);
      if (!active || !bound(active) || active.entry_id === null || active.pull_id !== nodeId) return unknown;
      const snapshot = await checks.poll(state.target, signal, { nodeId, observeHead });
      if (!snapshot) return unknown;
      if (snapshot.group && sameCandidate(snapshot.group.candidate, candidate)) return { state: "pending" };
      if (snapshot.empty || snapshot.group) {
        return { state: "changed", observed_target: state.target };
      }
      return unknown;
    },
  } satisfies GitHubAdmission;
}
