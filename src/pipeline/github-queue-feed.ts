import { validTarget, type MergeCandidate, type MergeTarget } from "../engine/gate.ts";
import type { ObservePullHead } from "../loop/ports.ts";
import { recordPullHead } from "../task-source/github.ts";
import { GITHUB_API, type GitHubHttp } from "../task-source/github-http.ts";
import { GitHubRepository, object, sha } from "./github-admission.ts";

const POLL = `query QueueCandidate($repository: ID!, $branch: String!, $number: Int!) {
  node(id: $repository) {
    ... on Repository {
      id databaseId
      pullRequest(number: $number) { id number headRefOid baseRefOid baseRefName state mergeStateStatus }
      mergeQueue(branch: $branch) {
        configuration { mergingStrategy mergeMethod maximumEntriesToMerge minimumEntriesToMerge }
        entries(first: 2) {
          totalCount
          pageInfo { hasNextPage }
          nodes {
            id state position
            baseCommit { oid }
            headCommit { oid }
            pullRequest { id number headRefOid baseRefOid baseRefName state }
          }
        }
      }
    }
  }
}`;

export interface QueueFeedOptions {
  repositoryId: number;
  branch: string;
}

export interface QueueSnapshot {
  pullId: string;
  canEnqueue: boolean;
  empty: boolean;
  group?: { entryId: string; candidate: MergeCandidate };
}

type PinnedPull = { nodeId: string; observeHead?: ObservePullHead };

function recordPinnedPull(pull: Record<string, unknown>, number: number, pinned: PinnedPull) {
  if (typeof pull.id !== "string" || !pull.id || pull.id !== pinned.nodeId) return null;
  return recordPullHead({ graph: pull, number }, ({ number: pr, headSha, state }) => {
    if (sha(headSha)) pinned.observeHead?.({ pr_number: pr, head_sha: headSha, state: state === "open" || state === "closed" ? state : undefined });
  });
}

function matchesPull(pull: Record<string, unknown>, target: MergeTarget, current: ReturnType<typeof recordPullHead>) {
  return current?.state === "open" && current.headSha === target.head_sha &&
    pull.baseRefName === target.target_branch && pull.baseRefOid === target.base_sha;
}

const ACTIVE_STATES = new Set(["AWAITING_CHECKS", "MERGEABLE", "LOCKED"]);

/** Read GitHub's active queue by its immutable repository node, then verify the queue commit. */
export function createPollingQueueChecks(http: GitHubHttp, { repositoryId, branch }: QueueFeedOptions) {
  const repository = new GitHubRepository(http, { repositoryIds: new Map([[branch, repositoryId]]) });
  const path = `/repositories/${repositoryId}`;

  async function poll(target: MergeTarget, signal: AbortSignal, pinnedPull: PinnedPull): Promise<QueueSnapshot | undefined> {
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0 ||
        !validTarget(target) || target.target_branch !== branch) return;
    const { status, data } = await repository.request(path, { signal });
    const nodeId = data.node_id;
    if (status !== 200 || data.id !== repositoryId || typeof nodeId !== "string" || !nodeId) return;
    const response = await http.request(new URL("/graphql", GITHUB_API), {
      method: "POST", signal,
      body: { query: POLL, variables: { repository: nodeId, branch, number: target.pr_number } },
    });
    if (response.status !== 200) return;
    const reply = object(await response.json());
    const node = object(object(reply.data).node);
    if (node.id !== nodeId || node.databaseId !== repositoryId) return;

    const pull = object(node.pullRequest);
    const queue = object(node.mergeQueue);
    const entries = object(queue.entries);
    const nodes = Array.isArray(entries.nodes) ? entries.nodes : undefined;
    const pullHead = recordPinnedPull(pull, target.pr_number, pinnedPull);
    // The PR can still be identified inside an entry when another GraphQL field fails.
    const queued = nodes?.slice(0, 2).map((value) => {
      const entry = object(value);
      const pull = object(entry.pullRequest);
      return { entry, pull, observedPull: recordPinnedPull(pull, target.pr_number, pinnedPull) };
    });
    if (reply.errors !== undefined || !matchesPull(pull, target, pullHead)) return;

    const configuration = object(queue.configuration);
    if (configuration.mergingStrategy !== "ALLGREEN" || configuration.mergeMethod !== "MERGE" ||
        configuration.maximumEntriesToMerge !== 1 || configuration.minimumEntriesToMerge !== 1) return;
    if (!nodes || object(entries.pageInfo).hasNextPage !== false || entries.totalCount !== nodes.length || nodes.length > 1) return;
    const snapshot: QueueSnapshot = { pullId: pinnedPull.nodeId, canEnqueue: pull.mergeStateStatus === "CLEAN", empty: nodes.length === 0 };
    const first = queued?.[0];
    if (!first) return snapshot;
    const { entry, pull: queuedPull, observedPull } = first;
    if (typeof entry.id !== "string" || !entry.id) return;
    const candidateSha = sha(object(entry.headCommit).oid);
    if (entry.position !== 1 || typeof entry.state !== "string" ||
        !ACTIVE_STATES.has(entry.state) || !matchesPull(queuedPull, target, observedPull) ||
        object(entry.baseCommit).oid !== target.base_sha || candidateSha === undefined) return snapshot;

    const commit = await repository.commit(branch, candidateSha, signal);
    const parents = commit?.parents;
    if (Array.isArray(parents) && parents.length === 2 &&
        object(parents[0]).sha === target.base_sha && object(parents[1]).sha === target.head_sha) {
      snapshot.group = { entryId: entry.id, candidate: { ...target, candidate_sha: candidateSha } };
    }
    return snapshot;
  }

  return {
    poll: (target: MergeTarget, signal: AbortSignal, pinnedPull: PinnedPull) => poll(target, signal, pinnedPull).catch(() => undefined),
  };
}
