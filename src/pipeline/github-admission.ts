import type { Db } from "../db/connection.ts";
import { readQueuePublicId, reserveQueuePublicId } from "../db/queue-public-correlation.ts";
import {
  sameTarget, validGitHubSha, validTarget, type MergeCandidate, type MergeResult, type MergeTarget,
  type PullHeadObservation, type PullRequestState,
} from "../engine/gate.ts";
import type { GitHubAdmission, ObservePullHead } from "../loop/ports.ts";
import { recordPullHead } from "../task-source/github.ts";
import {
  GITHUB_API, GitHubDispatchCancelled, GitHubHttp, GitHubRateLimitError, type GitHubHttpOptions,
  type GitHubHttpFixtureOptions, type GitHubRequestOptions, type WithBearer,
} from "../task-source/github-http.ts";

interface RepositoryOptions {
  /** Pin the application project slug to an owner-approved GitHub repository ID. */
  repositoryIds: ReadonlyMap<string, number>;
  strictPullIdentity?: boolean;
}

type Options = RepositoryOptions & GitHubHttpOptions;
type FixtureOptions = RepositoryOptions & GitHubHttpFixtureOptions;

type Json = Record<string, unknown>;
interface PullRead {
  state: PullRequestState;
  nodeId?: string;
  landing?: { secondParentSha?: string; treeSha?: string };
}
const UNKNOWN = { state: "unknown" } as const;
const UNAVAILABLE = { state: "unavailable" } as const;
const ABSENT = { state: "absent" } as const;

export function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}
export function sha(value: unknown): string | undefined {
  return typeof value === "string" && validGitHubSha(value) ? value : undefined;
}

export class GitHubRepository {
  readonly #http: GitHubHttp;
  readonly #ids: ReadonlyMap<string, number>;
  readonly #strictPullIdentity: boolean;

  constructor(http: GitHubHttp, options: RepositoryOptions) {
    this.#http = http;
    this.#ids = new Map(options.repositoryIds);
    this.#strictPullIdentity = options.strictPullIdentity === true;
  }

  id(repo: string): number {
    const id = this.#ids.get(repo);
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0) throw new Error("GitHub repository ID is unconfigured");
    return id;
  }

  path(repo: string, pr: number): string {
    if (!Number.isSafeInteger(pr) || pr <= 0) throw new Error("Invalid pull request number");
    return `/repositories/${this.id(repo)}/pulls/${pr}`;
  }

  async request(path: string, options: GitHubRequestOptions): Promise<{ status: number; data: Json }> {
    const response = await this.#http.request(new URL(path, GITHUB_API), options);
    const data: unknown = await response.json().catch(() => undefined);
    return { status: response.status, data: object(data) };
  }

  async commit(repo: string, commitSha: string, signal: AbortSignal): Promise<Json | undefined> {
    const result = await this.request(`/repositories/${this.id(repo)}/git/commits/${commitSha}`, { signal })
      .catch(() => undefined);
    if (result?.status === 200 && result.data.sha === commitSha) return result.data;
  }

  async #pull(repo: string, pr: number, signal: AbortSignal, observeHead?: ObservePullHead): Promise<PullRead> {
    const { status, data } = await this.request(this.path(repo, pr), { signal });
    if (status !== 200) return { state: UNAVAILABLE };
    const base = object(data.base);
    const bound = object(base.repo).id === this.id(repo);
    if (this.#strictPullIdentity && !bound) return { state: UNAVAILABLE };
    let observed: PullHeadObservation | undefined;
    const pull = recordPullHead({ raw: data, number: pr }, ({ headSha, state }) => {
      if (validGitHubSha(headSha)) {
        observed = { pr_number: pr, head_sha: headSha,
          state: state === "open" || state === "closed" ? state : undefined };
      }
    });
    if (!observed) return { state: UNAVAILABLE };
    const unavailable = { state: { ...UNAVAILABLE, observed_head: observed } };
    // A head witness survives an incomplete or conflicting repository identity.
    if (!bound) {
      const head = { pr_number: pr, head_sha: observed.head_sha };
      observeHead?.(head);
      return { state: { ...UNAVAILABLE, observed_head: head } };
    }
    observeHead?.(observed);
    const headSha = observed.head_sha;
    const nodeId = typeof data.node_id === "string" && data.node_id ? data.node_id : undefined;
    const target: MergeTarget = {
      pr_number: pr, head_sha: headSha, target_branch: typeof base.ref === "string" ? base.ref : "",
      base_sha: sha(base.sha) ?? "",
    };
    if (data.merged === true) {
      const landed = sha(data.merge_commit_sha);
      if (data.state !== "closed" || landed === undefined) return unavailable;
      // A merged PR's base ref may have advanced. Read the landed commit's first parent.
      const commit = await this.commit(repo, landed, signal);
      if (!commit || !Array.isArray(commit.parents)) return unavailable;
      const parents = commit.parents;
      const baseSha = sha(object(parents[0]).sha);
      if (baseSha === undefined) return unavailable;
      const candidate = { ...target, base_sha: baseSha, candidate_sha: landed };
      if (!validTarget(candidate)) return unavailable;
      return { state: { state: "merged", candidate, ...(pull?.mergedAt !== undefined && { merged_at: pull.mergedAt }) }, nodeId, landing: {
        secondParentSha: parents.length === 2 ? sha(object(parents[1]).sha) : undefined,
        treeSha: sha(object(commit.tree).sha),
      } };
    }
    if (data.state === "closed" && data.merged === false) {
      return { state: { state: "closed", pr_number: pr, head_sha: headSha }, nodeId };
    }
    if (data.state !== "open" || data.merged !== false) return unavailable;
    return { state: { state: "open", target, candidate_sha: data.mergeable === true ? sha(data.merge_commit_sha) ?? null : null }, nodeId };
  }

  async read(repo: string, pr: number, signal: AbortSignal, observeHead?: ObservePullHead): Promise<PullRead> {
    let observed: PullHeadObservation | undefined;
    return this.#pull(repo, pr, signal, (head) => {
      observed = head;
      observeHead?.(head);
    }).catch(() => ({ state: observed === undefined ? UNAVAILABLE : { ...UNAVAILABLE, observed_head: observed } }));
  }

  async inspect(repo: string, pr: number, signal: AbortSignal, observeHead?: ObservePullHead): Promise<PullRequestState> {
    return (await this.read(repo, pr, signal, observeHead)).state;
  }
}

function precondition(state: PullRequestState, candidate: MergeTarget): MergeResult | undefined {
  if (state.state === "merged") return { ...state, external: true };
  if (state.state === "closed") {
    // Preserve the observed head even when the closed PR no longer has a readable base.
    return { state: "changed", observed_target: { ...candidate, head_sha: state.head_sha, base_sha: "" } };
  }
  if (state.state === "unavailable") return withObservedHead(ABSENT, state);
  if (!sameTarget(candidate, state.target)) return { state: "changed", observed_target: state.target };
}

function observedHead(state: PullRequestState): PullHeadObservation | undefined {
  switch (state.state) {
    case "open": return { pr_number: state.target.pr_number, head_sha: state.target.head_sha, state: "open" };
    case "closed": return state;
    case "merged": return { pr_number: state.candidate.pr_number, head_sha: state.candidate.head_sha };
    case "unavailable": return state.observed_head;
  }
}

function withObservedHead(result: MergeResult, state: PullRequestState, earlier?: PullRequestState): MergeResult {
  const head = observedHead(state);
  if (head) return { ...result, observed_head: head };
  const previous = earlier === undefined ? undefined : observedHead(earlier);
  // A failed reread preserves the head as a witness without confirming its current state.
  return previous ? { ...result, observed_head: { pr_number: previous.pr_number, head_sha: previous.head_sha } } : result;
}

function writeFailure(error: unknown): MergeResult {
  return error instanceof GitHubRateLimitError || error instanceof GitHubDispatchCancelled ? ABSENT : UNKNOWN;
}

async function reconcileRest(github: GitHubRepository, repo: string, tested: MergeCandidate,
  key: string, signal: AbortSignal, observeHead?: ObservePullHead): Promise<MergeResult> {
  const { state, landing } = await github.read(repo, tested.pr_number, signal, observeHead);
  // An open or closed PR alone says nothing about a previous in-flight request.
  if (state.state !== "merged") return withObservedHead(UNKNOWN, state);
  const external = { ...state, external: true } as const;
  if (!sameTarget(state.candidate, tested) || landing?.secondParentSha !== tested.head_sha ||
      landing.treeSha === undefined) return external;

  const commit = await github.commit(repo, tested.candidate_sha, signal);
  if (sha(object(commit?.tree).sha) !== landing.treeSha) return external;
  // The contents match the tested tree. GitHub does not identify who issued the merge here.
  return { ...state, rest_intent_key: key };
}

/** Head-guarded REST reference adapter for offline trials. Live core admission requires an atomic base and target guard. */
export function createRestAdmission(bearer: WithBearer, options: Options): GitHubAdmission {
  return restAdmission(new GitHubRepository(new GitHubHttp(bearer, options), options));
}

export function createRestAdmissionForFixture(bearer: WithBearer, options: FixtureOptions): GitHubAdmission {
  return restAdmission(new GitHubRepository(GitHubHttp.forFixture(bearer, options), options));
}

function restAdmission(github: GitHubRepository): GitHubAdmission {
  return {
    inspect: github.inspect.bind(github),
    async merge(repo, candidate, key, signal, stillEligible, observeHead) {
      const before = await github.inspect(repo, candidate.pr_number, signal, observeHead);
      const blocked = precondition(before, candidate);
      if (blocked) return blocked;
      if (before.state !== "open" || before.candidate_sha === null) return withObservedHead(ABSENT, before);
      if (before.candidate_sha !== candidate.candidate_sha) return { state: "changed", observed_target: before.target };
      try {
        const { status, data } = await github.request(`${github.path(repo, candidate.pr_number)}/merge`, {
          method: "PUT", singleSend: true, signal, key, stillEligible,
          body: { sha: candidate.head_sha, merge_method: "merge" },
        });
        const refused = status === 200 && data.merged === false;
        if (status >= 200 && status < 300 && !refused) {
          const accepted = status === 200 && data.merged === true ? sha(data.sha) : undefined;
          // Let the core persist the reply before any slow or interruptible reads.
          return accepted === undefined ? withObservedHead({ state: "invalid_success_evidence" }, before)
            : { state: "pending", rest_accepted_sha: accepted };
        }
        if (status === 409 || status === 405 || status === 422 || refused) {
          const after = await github.inspect(repo, candidate.pr_number, signal, observeHead);
          const rejection = precondition(after, candidate);
          if (rejection?.state === "merged") return rejection;
          // A rejected head guard voids approval even when the reread sees the original head on a new base.
          if (status === 409 || status === 422) return withObservedHead({ state: "changed" }, after, before);
          return rejection?.state === "changed" ? rejection : withObservedHead(ABSENT, after, before);
        }
        return withObservedHead(UNKNOWN, before);
      } catch (error) {
        return withObservedHead(writeFailure(error), before);
      }
    },
    async lookup(repo, candidate, key, signal, observeHead) {
      return reconcileRest(github, repo, candidate, key, signal, observeHead);
    },
  };
}

/** Trusted merge_group evidence and the configured required check for the queue trial. */
export interface MergeQueueChecks {
  checkName: string;
  observe(repositoryId: number, target: MergeTarget, signal: AbortSignal): Promise<MergeCandidate | null>;
  /** GitHub evidence must rule out both a landing and any pending admission for this intent. */
  proveAbsent?(repositoryId: number, candidate: MergeCandidate, publicId: string, signal: AbortSignal): Promise<boolean>;
}

export const ENQUEUE = `mutation QueuePull($pull: ID!, $head: GitObjectID!, $key: String!) {
  enqueuePullRequest(input: { pullRequestId: $pull, expectedHeadOid: $head, clientMutationId: $key }) {
    clientMutationId
    mergeQueueEntry { id }
  }
}`;

interface QueueAdmission extends GitHubAdmission {
  enqueue(repo: string, target: MergeTarget, key: string, signal: AbortSignal, stillEligible: () => boolean,
    observeHead?: ObservePullHead): Promise<MergeResult>;
}

/**
 * Requires an owner-approved repository setup. Startup never enables the queue.
 * Enqueue prepares a protected merge group. The normal merge port only releases an already gated group.
 */
export function createQueueAdmission(bearer: WithBearer, options: Options, checks: MergeQueueChecks, db: Db): QueueAdmission {
  return queueAdmission(new GitHubRepository(new GitHubHttp(bearer, options), options), checks, db);
}

export function createQueueAdmissionForFixture(bearer: WithBearer, options: FixtureOptions, checks: MergeQueueChecks, db: Db): QueueAdmission {
  return queueAdmission(new GitHubRepository(GitHubHttp.forFixture(bearer, options), options), checks, db);
}

function queueAdmission(github: GitHubRepository, checks: MergeQueueChecks, db: Db): QueueAdmission {
  const checkName = checks.checkName;
  function publicIdFor(repositoryId: number, operation: "enqueue" | "check", key: string): string | undefined {
    try {
      return reserveQueuePublicId(db, repositoryId, operation, key);
    } catch {
      // No request has started. The caller can retry after a fresh eligibility check.
      return undefined;
    }
  }

  async function group(repo: string, target: MergeTarget, signal: AbortSignal): Promise<string | null> {
    if (!validTarget(target)) return null;
    try {
      const candidate = await checks.observe(github.id(repo), target, signal);
      return candidate && sameTarget(candidate, target) ? sha(candidate.candidate_sha) ?? null : null;
    } catch {
      return null;
    }
  }
  return {
    async inspect(repo, pr, signal, observeHead) {
      const state = await github.inspect(repo, pr, signal, observeHead);
      return state.state === "open" ? { ...state, candidate_sha: await group(repo, state.target, signal) } : state;
    },
    async enqueue(repo, target, key, signal, stillEligible, observeHead) {
      if (!validTarget(target)) return ABSENT;
      const { state, nodeId } = await github.read(repo, target.pr_number, signal, observeHead);
      const blocked = precondition(state, target);
      if (blocked) return blocked;
      if (nodeId === undefined || !checkName?.trim()) return withObservedHead(ABSENT, state);
      try {
        if (await group(repo, target, signal)) return { state: "pending" };
        const publicId = publicIdFor(github.id(repo), "enqueue", key);
        if (publicId === undefined) return withObservedHead(ABSENT, state);
        const { status, data } = await github.request("/graphql", {
          method: "POST", singleSend: true, signal, key: publicId, stillEligible,
          body: { query: ENQUEUE, variables: { pull: nodeId, head: target.head_sha, key: publicId } },
        });
        const queued = object(object(data.data).enqueuePullRequest);
        if (status === 200 && queued.clientMutationId === publicId && typeof object(queued.mergeQueueEntry).id === "string") {
          return { state: "pending" };
        }
        const after = await github.inspect(repo, target.pr_number, signal, observeHead);
        const latest = precondition(after, target);
        return latest?.state === "changed" || latest?.state === "merged" ? latest : withObservedHead(UNKNOWN, after, state);
      } catch (error) {
        return withObservedHead(writeFailure(error), state);
      }
    },
    async merge(repo, candidate, key, signal, stillEligible, observeHead) {
      const state = await github.inspect(repo, candidate.pr_number, signal, observeHead);
      const blocked = precondition(state, candidate);
      if (blocked) return blocked;
      const current = await group(repo, candidate, signal);
      if (current === null) return withObservedHead(ABSENT, state);
      if (current !== candidate.candidate_sha) return { state: "changed", observed_target: candidate };
      if (!checkName?.trim()) return withObservedHead(ABSENT, state);
      try {
        const repositoryId = github.id(repo);
        const publicId = publicIdFor(repositoryId, "check", key);
        if (publicId === undefined) return withObservedHead(ABSENT, state);
        const { status, data } = await github.request(`/repositories/${repositoryId}/check-runs`, {
          method: "POST", singleSend: true, signal, key: publicId, stillEligible,
          body: { name: checkName, head_sha: candidate.candidate_sha, external_id: publicId, status: "completed", conclusion: "success" },
        });
        if (status === 201 && data.name === checkName && data.head_sha === candidate.candidate_sha &&
            data.status === "completed" && data.conclusion === "success") return { state: "pending" };
        return withObservedHead(UNKNOWN, state);
      } catch (error) {
        return withObservedHead(writeFailure(error), state);
      }
    },
    async lookup(repo, candidate, key, signal, observeHead) {
      const state = await github.inspect(repo, candidate.pr_number, signal, observeHead);
      if (state.state === "merged") return state;
      try {
        const repositoryId = github.id(repo);
        const publicId = checks.proveAbsent && readQueuePublicId(db, repositoryId, "check", key);
        if (publicId !== undefined && await checks.proveAbsent?.(repositoryId, candidate, publicId, signal)) {
          return withObservedHead(ABSENT, state);
        }
      } catch {
        // The group read can still supply evidence of a pending admission.
      }
      if (state.state === "open" && sameTarget(state.target, candidate) &&
          await group(repo, state.target, signal) === candidate.candidate_sha) return withObservedHead({ state: "pending" }, state);
      return withObservedHead(UNKNOWN, state);
    },
  };
}
