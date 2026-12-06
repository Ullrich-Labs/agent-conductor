import type { TaskCursor, TaskIssue, TaskPullRequest, TaskSource, TaskSourceBatch, TaskState, TaskTargets } from "./source.ts";

const API = "https://api.github.com";
const PAGE_SIZE = 100;
const CURSOR_OVERLAP_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export class GitHubRequestError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`GitHub request failed (HTTP ${status})`);
    this.name = "GitHubRequestError";
    this.status = status;
  }
}

export class GitHubRateLimitError extends GitHubRequestError {
  readonly retryAt: number;

  constructor(status: number, retryAt: number) {
    super(status);
    this.name = "GitHubRateLimitError";
    this.message = `GitHub rate limit (HTTP ${status})`;
    this.retryAt = retryAt;
  }
}

export class GitHubTaskSource implements TaskSource {
  readonly #authorization: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #rateLimit: GitHubRateLimitError | null = null;

  constructor(bearer: string, options: { fetch?: typeof fetch; now?: () => number } = {}) {
    if (!bearer.trim()) throw new TypeError("GitHub authorization is required");
    this.#authorization = `Bearer ${bearer}`;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  async readChanges(repo: string, cursor: TaskCursor | null, targets: TaskTargets): Promise<TaskSourceBatch> {
    const root = repositoryPath(repo);
    const listUrl = new URL(`${root}/issues`, API);
    listUrl.search = new URLSearchParams({
      state: "all", per_page: String(PAGE_SIZE), sort: "updated", direction: "asc",
    }).toString();
    const startedAt = this.#now();
    const previousSince = cursor?.since ?? null;
    if (previousSince !== null) {
      const since = Math.max(0, Math.floor((previousSince - CURSOR_OVERLAP_MS) / 1000) * 1000);
      listUrl.searchParams.set("since", new Date(since).toISOString().replace(".000Z", "Z"));
    }

    const validators: Record<string, string> = {};
    const issues = new Map<number, TaskIssue>();
    const visited = new Set<string>();
    let latest = previousSince;
    let malformed = false;
    for (let page: URL | null = listUrl; page !== null;) {
      if (visited.has(page.href)) throw new Error("GitHub returned a pagination loop");
      visited.add(page.href);
      const etag = page === listUrl ? cursor?.validators[page.href] : undefined;
      const response = await this.#request(page, { etag });
      if (response.status === 304 && etag !== undefined) {
        validators[page.href] = etag;
        break;
      }
      requireSuccess(response);
      const rows: unknown = await response.json();
      if (!Array.isArray(rows)) throw new Error("GitHub issues response must be an array");
      const next = nextPage(response, listUrl);
      for (const raw of rows) {
        if (isRecord(raw) && Object.hasOwn(raw, "pull_request")) continue;
        const issue = parseIssue(raw, repo);
        if (issue === null) {
          malformed = true;
          continue;
        }
        const earlier = issues.get(issue.number);
        if (earlier === undefined || issue.updatedAt >= earlier.updatedAt) issues.set(issue.number, issue);
        const observedAt = Math.min(issue.updatedAt, startedAt);
        latest = Math.max(latest ?? observedAt, observedAt);
      }
      // A 304 can omit Link. Only cache a list confirmed to fit comfortably on one page.
      if (page === listUrl && next === null && rows.length < PAGE_SIZE && !malformed) {
        saveValidator(validators, page, response);
      }
      page = next;
    }

    const unavailable: number[] = [];
    for (const number of new Set(targets.issues)) {
      if (issues.has(number)) continue;
      const url = new URL(issuePath(repo, number), API);
      const etag = cursor?.validators[url.href];
      const response = await this.#request(url, { etag });
      if (response.status === 304 && etag !== undefined) {
        validators[url.href] = etag;
        continue;
      }
      if ([301, 404, 410].includes(response.status)) {
        await response.body?.cancel();
        unavailable.push(number);
        continue;
      }
      requireSuccess(response);
      const issue = parseIssue(await response.json(), repo);
      if (issue?.number === number) {
        issues.set(number, issue);
        saveValidator(validators, url, response);
      }
    }

    const pullRequests: TaskPullRequest[] = [];
    for (const number of new Set(targets.pullRequests)) {
      const url = new URL(`${root}/pulls/${positiveNumber(number)}`, API);
      const etag = cursor?.validators[url.href];
      const response = await this.#request(url, { etag });
      if (response.status === 304 && etag !== undefined) {
        validators[url.href] = etag;
        continue;
      }
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        continue;
      }
      requireSuccess(response);
      const pull = parsePullRequest(await response.json(), number);
      if (pull !== null) {
        pullRequests.push(pull);
        saveValidator(validators, url, response);
      }
    }

    return { cursor: { since: malformed ? previousSince : latest, validators }, issues: [...issues.values()], unavailable, pullRequests };
  }

  async postComment(repo: string, issue: number, body: string): Promise<void> {
    await this.#write(`${issuePath(repo, issue)}/comments`, "POST", { body });
  }

  async setLabel(repo: string, issue: number, label: string, present: boolean): Promise<void> {
    if (!label.trim() || label === "." || label === "..") throw new TypeError("Invalid GitHub label");
    const path = `${issuePath(repo, issue)}/labels`;
    if (present) await this.#write(path, "POST", { labels: [label] });
    else await this.#write(`${path}/${encodeURIComponent(label)}`, "DELETE");
  }

  async setState(repo: string, issue: number, state: TaskState): Promise<void> {
    await this.#write(issuePath(repo, issue), "PATCH", { state });
  }

  async #write(path: string, method: string, body?: unknown): Promise<void> {
    const response = await this.#request(new URL(path, API), { method, body });
    requireSuccess(response);
    await response.body?.cancel();
  }

  async #request(url: URL, options: { etag?: string; method?: string; body?: unknown }): Promise<Response> {
    if (this.#rateLimit !== null && this.#rateLimit.retryAt > this.#now()) throw this.#rateLimit;
    const headers = new Headers({
      accept: "application/vnd.github+json",
      authorization: this.#authorization,
      "x-github-api-version": "2022-11-28",
    });
    if (options.etag !== undefined) headers.set("if-none-match", options.etag);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    const response = await this.#fetch(url, {
      method: options.method ?? "GET",
      headers,
      body: JSON.stringify(options.body),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 403 || response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
      const message = await response.text();
      if (response.status === 429 || retryAfter !== null || exhausted || /rate limit/i.test(message)) {
        const now = this.#now();
        const reset = epochSeconds(response.headers.get("x-ratelimit-reset"));
        const retryDate = retryAfter === null ? NaN : Date.parse(retryAfter);
        const retry = epochSeconds(retryAfter);
        const deadline = retry !== null ? now + retry : retryDate;
        const indicated = [deadline, exhausted ? reset : null].filter(
          (value): value is number => value !== null && Number.isFinite(value),
        );
        const retryAt = indicated.length === 0 ? now + 60_000 : Math.max(now, ...indicated);
        this.#rateLimit = new GitHubRateLimitError(response.status, retryAt);
        throw this.#rateLimit;
      }
      throw new GitHubRequestError(response.status);
    }
    return response;
  }
}

function epochSeconds(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const ms = Number(value) * 1_000;
  return Number.isSafeInteger(ms) ? ms : null;
}

function requireSuccess(response: Response): void {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new GitHubRequestError(response.status);
  }
}

function repositoryPath(repo: string): string {
  if (!/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new TypeError("GitHub repository must be owner/name");
  }
  return `/repos/${repo}`;
}

function positiveNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError("Invalid GitHub issue or pull request number");
  return number;
}

function issuePath(repo: string, number: number): string {
  return `${repositoryPath(repo)}/issues/${positiveNumber(number)}`;
}

function saveValidator(validators: Record<string, string>, url: URL, response: Response): void {
  const etag = response.headers.get("etag");
  if (etag !== null) validators[url.href] = etag;
}

function nextPage(response: Response, listUrl: URL): URL | null {
  const links = response.headers.get("link");
  const target = links?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
  if (target === undefined) return null;
  const next = URL.parse(target, listUrl);
  if (next === null || next.origin !== listUrl.origin || next.username || next.password || next.hash ||
    (next.pathname.toLowerCase() !== listUrl.pathname.toLowerCase() && !/^\/repositories\/\d+\/issues$/.test(next.pathname))) {
    throw new Error("GitHub returned an invalid issues pagination link");
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseIssue(value: unknown, repo: string): TaskIssue | null {
  if (!isRecord(value) || Object.hasOwn(value, "pull_request")) return null;
  const { id, number, title, state, body, labels, updated_at: updated } = value;
  const updatedAt = typeof updated === "string" ? Date.parse(updated) : NaN;
  if (!isId(id) || !isId(number) || typeof title !== "string" || !title.trim() || !Number.isFinite(updatedAt) ||
    (state !== "open" && state !== "closed")) return null;
  return {
    id, number, title, state, updatedAt, url: `https://github.com/${repo}/issues/${number}`,
    body: typeof body === "string" || body === null ? body : undefined,
    labels: parseLabels(labels),
  };
}

function parseLabels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const labels: string[] = [];
  for (const label of value as unknown[]) {
    if (typeof label === "string") labels.push(label);
    else if (isRecord(label) && typeof label.name === "string") labels.push(label.name);
    else return undefined;
  }
  return labels;
}

function parsePullRequest(value: unknown, number: number): TaskPullRequest | null {
  if (!isRecord(value) || value.number !== number || !isRecord(value.head) ||
    typeof value.head.sha !== "string" || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(value.head.sha) ||
    (value.state !== "open" && value.state !== "closed")) return null;
  // GET /pulls/:number reports merged explicitly. An incomplete closed response is ambiguous.
  if (value.state === "closed" ? typeof value.merged !== "boolean" : value.merged === true) return null;
  return { number, state: value.merged === true ? "merged" : value.state, headSha: value.head.sha };
}
