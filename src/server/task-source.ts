import type { createKeyStore } from "../auth/index.ts";
import { getSecretRevision, type Db } from "../db/index.ts";
import { GitHubTaskSource, type TaskSource } from "../task-source/index.ts";
import { CONNECTIONS } from "./settings-data.ts";

export function storedTaskSource(db: Db, keys: Pick<ReturnType<typeof createKeyStore>, "useStored">, fetcher?: typeof fetch): TaskSource {
  const name = CONNECTIONS[0].secretName;
  const source = new GitHubTaskSource(async (request) => {
    const result = await keys.useStored(name, (value) => request(new TextDecoder().decode(value)));
    if (result === undefined) throw new Error("The GitHub connection is unavailable.");
    return result;
  }, { fetch: fetcher });

  return {
    separatePolls: true,
    async readChanges(repo, cursor, targets, signal, remainingMs, poll) {
      if (getSecretRevision(db, name) !== undefined) return source.readChanges(repo, cursor, targets, signal, remainingMs, poll);
      return { cursor: cursor ?? { since: null, validators: {} }, issues: [], unavailable: [], pullRequests: [] };
    },
    findComment: (...args) => source.findComment(...args),
    postComment: (...args) => source.postComment(...args),
    setLabel: (...args) => source.setLabel(...args),
    setState: (...args) => source.setState(...args),
  };
}
