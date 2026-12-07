import type { createKeyStore } from "../auth/index.ts";
import { getSecretRevision, type Db } from "../db/index.ts";
import { GitHubCredentialUnavailable, GitHubReviewerError, GitHubTaskSource, type PullRequestReviewer, type TaskSource } from "../task-source/index.ts";
import type { WithBearer } from "../task-source/github-http.ts";
import { CONNECTIONS, GITHUB_REVIEWER_CONNECTION } from "./settings-data.ts";

export function storedGitHubBearer(keys: Pick<ReturnType<typeof createKeyStore>, "useStored">): WithBearer {
  return async (request) => {
    const result = await keys.useStored(CONNECTIONS[0].secretName, (value) => request(new TextDecoder().decode(value)));
    if (result === undefined) throw new GitHubCredentialUnavailable();
    return result;
  };
}

export function storedTaskSource(db: Db, keys: Pick<ReturnType<typeof createKeyStore>, "useStored">, fetcher?: typeof fetch): TaskSource {
  const name = CONNECTIONS[0].secretName;
  const source = new GitHubTaskSource(storedGitHubBearer(keys), { fetch: fetcher });

  return {
    separatePolls: true,
    isConfigured: () => getSecretRevision(db, name) !== undefined,
    async readChanges(repo, cursor, ...options) {
      if (getSecretRevision(db, name) !== undefined) return source.readChanges(repo, cursor, ...options);
      return { cursor: cursor ?? { since: null, validators: {} }, issues: [], unavailable: [], pullRequests: [] };
    },
    findComment: (...args) => source.findComment(...args),
    postComment: (...args) => source.postComment(...args),
    postReviewSummary: (...args) => source.postReviewSummary(...args),
    setLabel: (...args) => source.setLabel(...args),
    setState: (...args) => source.setState(...args),
  };
}

export function storedReviewer(keys: Pick<ReturnType<typeof createKeyStore>, "useStored">, fetcher?: typeof fetch): PullRequestReviewer {
  async function use<T>(operation: (reviewer: GitHubTaskSource) => Promise<T>): Promise<T> {
    const result = await keys.useStored(GITHUB_REVIEWER_CONNECTION.secretName, (value) => {
      let reviewer: GitHubTaskSource;
      try {
        reviewer = new GitHubTaskSource(new TextDecoder().decode(value), { fetch: fetcher });
      } catch {
        throw new GitHubReviewerError();
      }
      // Identity, head verification and submission must use the same credential snapshot.
      return operation(reviewer);
    });
    if (result === undefined) throw new GitHubCredentialUnavailable();
    return result;
  }
  return {
    postApproval: (...args) => use((reviewer) => reviewer.postApproval(...args)),
    findApproval: (...args) => use((reviewer) => reviewer.findApproval(...args)),
  };
}
