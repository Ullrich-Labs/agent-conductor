import type { createKeyStore } from "../auth/index.ts";
import { getSecretRevision, type Db } from "../db/index.ts";
import { GitHubTaskSource, type TaskSource } from "../task-source/index.ts";
import { CONNECTIONS } from "./settings-data.ts";

export function storedTaskSource(db: Db, keys: ReturnType<typeof createKeyStore>, fetcher?: typeof fetch): TaskSource {
  const name = CONNECTIONS[0].secretName;
  let current: { revision: number; source: GitHubTaskSource } | undefined;
  function withSource<T>(use: (source: GitHubTaskSource) => Promise<T>): Promise<T | undefined> {
    const revision = getSecretRevision(db, name);
    if (revision === undefined) {
      current = undefined;
      return Promise.resolve(undefined);
    }
    if (current?.revision === revision) return use(current.source);
    return keys.useStored(name, (value) => {
      const source = new GitHubTaskSource(new TextDecoder().decode(value), { fetch: fetcher });
      current = { revision, source };
      return use(source);
    });
  }

  async function required<T>(use: (source: GitHubTaskSource) => Promise<T>): Promise<T> {
    const result = await withSource(async (source) => ({ value: await use(source) }));
    if (result === undefined) throw new Error("The GitHub connection is unavailable.");
    return result.value;
  }

  return {
    async readChanges(repo, cursor, targets, signal) {
      const batch = await withSource((source) => source.readChanges(repo, cursor, targets, signal));
      return batch ?? { cursor: cursor ?? { since: null, validators: {} }, issues: [], unavailable: [], pullRequests: [] };
    },
    findComment: (...args) => required((source) => source.findComment(...args)),
    postComment: (...args) => required((source) => source.postComment(...args)),
    setLabel: (...args) => required((source) => source.setLabel(...args)),
    setState: (...args) => required((source) => source.setState(...args)),
  };
}
