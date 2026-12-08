import { claimCheck, didDispatchCheck, type QueueScope } from "../db/production-queue.ts";
import { readQueuePublicId, reserveQueuePublicId } from "../db/queue-public-correlation.ts";
import type { Db } from "../db/connection.ts";
import { GITHUB_API, type GitHubHttp, type WithBearer } from "../task-source/github-http.ts";
import { GitHubRepository, object } from "./github-admission.ts";

export interface QueuePublisherOptions extends QueueScope {
  branch: string;
  actionCheckNames: readonly string[];
  /** Supply a fresh GitHub App JWT from the private connector's credential provider. */
  appJwt(signal: AbortSignal): string | Promise<string>;
}

export function queuePublisher(db: Db, reader: GitHubHttp, makeHttp: (bearer: WithBearer) => GitHubHttp,
  { repositoryId, repo, appId, installationId, branch, checkName, actionCheckNames, appJwt }: QueuePublisherOptions) {
  const path = `/repositories/${repositoryId}`;
  const checkPath = `${path}/check-runs`;
  const request = (part: string, signal: AbortSignal) => reader.request(new URL(part, GITHUB_API), { signal });

  function receipt(value: unknown, oid: string, publicId: string): boolean {
    const check = object(value);
    return object(check.app).id === appId && check.name === checkName && check.head_sha === oid &&
      check.external_id === publicId && check.status === "completed" && check.conclusion === "success";
  }

  async function protectedBranch(signal: AbortSignal): Promise<boolean> {
    const response = await request(`${path}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, signal);
    if (response.status !== 200 || response.headers.has("link")) return false;
    const rules: unknown = await response.json();
    if (!Array.isArray(rules) || !rules.some((rule) => object(rule).type === "merge_queue")) return false;
    const required = rules.flatMap((rule) => {
      if (object(rule).type !== "required_status_checks") return [];
      const contexts = object(object(rule).parameters).required_status_checks;
      return Array.isArray(contexts) ? contexts.map(object) : [];
    });
    const gate = required.filter((check) => check.context === checkName);
    return gate.length > 0 && gate.every((check) => check.integration_id === appId) &&
      actionCheckNames.every((name) => required.some((check) => check.context === name));
  }

  async function scopedApp(signal: AbortSignal, eligible: () => boolean): Promise<GitHubRepository | undefined> {
    const jwt = await appJwt(signal);
    const binding = { repositoryIds: new Map([[repo, repositoryId]]) };
    const app = new GitHubRepository(makeHttp((use) => use(jwt)), binding);
    const identity = await app.request("/app", { signal });
    if (identity.status !== 200 || identity.data.id !== appId) return;
    const installationPath = `/app/installations/${installationId}`;
    const installed = await app.request(installationPath, { signal });
    if (installed.status !== 200 || installed.data.id !== installationId || installed.data.app_id !== appId ||
        installed.data.suspended_at !== null || installed.data.repository_selection !== "selected") return;

    const { status, data } = await app.request(`${installationPath}/access_tokens`, {
      method: "POST", signal, singleSend: true, stillEligible: eligible,
      body: { repository_ids: [repositoryId], permissions: { checks: "write" } },
    });
    const permissions = object(data.permissions);
    const token = data.token;
    if (status !== 201 || typeof token !== "string" || !token || permissions.checks !== "write" ||
        Object.keys(permissions).some((name) => name !== "checks" && !(name === "metadata" && permissions[name] === "read"))) return;
    const publisher = new GitHubRepository(makeHttp((use) => use(token)), binding);
    const scoped = await publisher.request("/installation/repositories?per_page=2", { signal });
    const repositories = scoped.data.repositories;
    if (scoped.status === 200 && scoped.data.total_count === 1 && Array.isArray(repositories) &&
        repositories.length === 1 && object(repositories[0]).id === repositoryId) return publisher;
  }

  function dispatchId(key: string): string | undefined {
    const publicId = readQueuePublicId(db, repositoryId, "check", key);
    if (publicId && didDispatchCheck(db, publicId)) return publicId;
  }

  async function confirmed(oid: string, key: string, signal: AbortSignal): Promise<boolean | undefined> {
    const publicId = dispatchId(key);
    if (!publicId) return false;
    const response = await request(`${path}/commits/${oid}/check-runs?filter=all&per_page=100&check_name=${encodeURIComponent(checkName)}`, signal);
    if (response.status !== 200 || response.headers.has("link")) return;
    const data = object(await response.json());
    if (!Array.isArray(data.check_runs) || data.total_count !== data.check_runs.length) return;
    return data.check_runs.filter((run) => receipt(run, oid, publicId)).length === 1;
  }

  async function publish(publisher: GitHubRepository, oid: string, key: string, signal: AbortSignal,
    eligible: () => boolean): Promise<boolean> {
    const publicId = reserveQueuePublicId(db, repositoryId, "check", key);
    if (didDispatchCheck(db, publicId)) return (await confirmed(oid, key, signal)) === true;
    const { status, data } = await publisher.request(checkPath, {
      method: "POST", signal, key: publicId, singleSend: true,
      stillEligible: () => eligible() && claimCheck(db, publicId),
      body: { name: checkName, head_sha: oid, external_id: publicId, status: "completed", conclusion: "success" },
    });
    return status === 201 && receipt(data, oid, publicId);
  }

  return { protectedBranch, scopedApp, dispatchId, confirmed, publish };
}
