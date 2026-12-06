import { createHash } from "node:crypto";
import { checkHttpStatus, checkTransportError, type CheckOutcome } from "../connection-check.ts";
import type {
  ObservedReportedPullRequest, TaskCursor, TaskIssue, TaskIssueUnavailable, TaskPullRequest, TaskPullRequestForCommit, TaskSource, TaskSourceBatch, TaskState,
  TaskTargets,
} from "./source.ts";

const API = "https://api.github.com";
const PAGE_SIZE = 100;
/** Pull requests that contain one commit: a handful in practice; more pages than this is an error, not a guess. */
const MAX_COMMIT_PULL_PAGES = 10;
const CURSOR_OVERLAP_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const COMPARE_RETRY_MS = 10 * 60_000;
const COMPARE_TIMEOUT_MS = 2_000;
const POLL_FINISH_MARGIN_MS = 100;
const MAX_CREDENTIAL_LENGTH = 1024;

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

class GitHubTransportError extends Error {
  readonly outcome: CheckOutcome;

  constructor(error: unknown) {
    super("GitHub transport failed");
    this.outcome = checkTransportError(error);
  }
}

type WithBearer = (request: (bearer: string) => Promise<Response>) => Promise<Response>;

function authorization(bearer: string): string {
  if (typeof bearer !== "string" || bearer.length === 0 || bearer.length > MAX_CREDENTIAL_LENGTH ||
    /[^A-Za-z0-9._~+/=-]/.test(bearer)) throw new TypeError("Invalid GitHub credential");
  return `Bearer ${bearer}`;
}

export class GitHubTaskSource implements TaskSource {
  readonly #withBearer: WithBearer;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #commentWrites = new Map<string, Promise<void>>();
  #rateLimit: GitHubRateLimitError | null = null;
  readonly #compareRetryAt = new Map<string, number>();

  constructor(bearer: string | WithBearer, options: { fetch?: typeof fetch; now?: () => number } = {}) {
    if (typeof bearer === "function") this.#withBearer = bearer;
    else {
      authorization(bearer);
      this.#withBearer = (request) => request(bearer);
    }
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  /** Verify user or installation authentication, or issue read access on one repository. */
  async checkAccess(repo?: string): Promise<CheckOutcome> {
    try {
      if (repo !== undefined) return checkHttpStatus(await this.#probe(`${repositoryPath(repo)}/issues?per_page=1`));
      const userStatus = await this.#probe("/user");
      // Installation credentials do not identify an authenticated user. Check the installation's own endpoint.
      if (userStatus === 401 || userStatus === 403) {
        return checkHttpStatus(await this.#probe("/installation/repositories?per_page=1"));
      }
      return checkHttpStatus(userStatus);
    } catch (error) {
      return error instanceof GitHubTransportError ? error.outcome : "failed";
    }
  }

  async #probe(path: string): Promise<number> {
    const response = await this.#request(new URL(path, API), { timeoutMs: 10_000 });
    await discardBody(response);
    return response.status;
  }

  async readChanges(repo: string, cursor: TaskCursor | null, targets: TaskTargets, signal?: AbortSignal,
    remainingMs?: () => number): Promise<TaskSourceBatch> {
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
      const response = await this.#request(page, { etag, signal });
      if (response.status === 304 && etag !== undefined) {
        validators[page.href] = etag;
        break;
      }
      requireSuccess(response);
      const rows = await readJson(response);
      if (!Array.isArray(rows)) throw new Error("GitHub issues response must be an array");
      const next = nextPage(response, listUrl, /^\/repositories\/\d+\/issues$/);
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

    const unavailable: TaskIssueUnavailable[] = [];
    for (const number of new Set(targets.issues)) {
      if (issues.has(number)) continue;
      const url = new URL(issuePath(repo, number), API);
      const etag = cursor?.validators[url.href];
      const response = await this.#request(url, { etag, signal });
      if (response.status === 304 && etag !== undefined) {
        validators[url.href] = etag;
        continue;
      }
      const reason = ISSUE_ACCESS_STATUS.get(response.status);
      if (reason !== undefined) {
        await discardBody(response);
        unavailable.push({ number, reason });
        continue;
      }
      requireSuccess(response);
      const issue = parseIssue(await readJson(response), repo);
      if (issue?.number === number) {
        issues.set(number, issue);
        saveValidator(validators, url, response);
      }
    }

    const pullRequests: TaskPullRequest[] = [];
    const missingPullRequests: number[] = [];
    const missedLastPoll = new Set(cursor?.missingPullRequests);
    const missedThisPoll: number[] = [];
    for (const number of new Set(targets.pullRequests)) {
      const url = new URL(`${root}/pulls/${positiveNumber(number)}`, API);
      const etag = cursor?.validators[url.href];
      const response = await this.#request(url, { etag, signal });
      if (response.status === 304 && etag !== undefined) {
        validators[url.href] = etag;
        continue;
      }
      if (response.status === 404 || response.status === 410) {
        await discardBody(response);
        missedThisPoll.push(number);
        if (missedLastPoll.has(number)) missingPullRequests.push(number);
        continue;
      }
      requireSuccess(response);
      const pull = parsePullRequest(await readJson(response), number);
      if (pull !== null) {
        pullRequests.push(pull);
        saveValidator(validators, url, response);
      }
    }

    // Pending work reports are checked independently of the normal PR cursor. Compare immutable commits
    // against the exact head read from the PR, so a push during the comparison cannot change the result.
    const reportedPullRequests: ObservedReportedPullRequest[] = [];
    const reportedByNumber = new Map<number, TaskPullRequest | null>();
    for (const { number, commit } of targets.reportedPullRequests ?? []) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) continue;
      let pull = reportedByNumber.get(number);
      if (pull === undefined) {
        const response = await this.#request(new URL(`${root}/pulls/${positiveNumber(number)}`, API), { signal });
        if (response.status === 404 || response.status === 410) {
          await discardBody(response);
          pull = null;
        } else {
          requireSuccess(response);
          pull = parsePullRequest(await readJson(response), number);
        }
        reportedByNumber.set(number, pull);
      }
      reportedPullRequests.push({ number, commit, pull, containsCommit: pull?.headSha === commit });
    }

    // A card that continues with a new pull request has a head but no number: find the open pull request that
    // contains that commit (engine.md section 5, "Continue with a new pull request").
    const replacements: TaskPullRequestForCommit[] = [];
    for (const commit of new Set(targets.headCommits ?? [])) {
      if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(commit)) continue;
      const first = new URL(`${root}/commits/${commit}/pulls`, API);
      first.searchParams.set("per_page", String(PAGE_SIZE));
      const numericRepoPath = new RegExp(`^/repositories/\\d+/commits/${commit}/pulls$`, "i");
      const open: TaskPullRequest[] = [];
      const visited = new Set<string>();
      // Every page, up to a bound: the replacement can be on any of them.
      for (let page: URL | null = first; page !== null;) {
        if (visited.has(page.href)) throw new Error("GitHub returned a pagination loop");
        if (visited.size >= MAX_COMMIT_PULL_PAGES) throw new Error("GitHub commit pull requests exceed the page limit");
        visited.add(page.href);
        const response = await this.#request(page, { signal });
        if (page === first && (response.status === 404 || response.status === 422)) {
          await discardBody(response);
          break;
        }
        requireSuccess(response);
        const rows = await readJson(response);
        if (!Array.isArray(rows)) throw new Error("GitHub commit pull requests response must be an array");
        for (const raw of rows) {
          const pull = isRecord(raw) && typeof raw.number === "number" && raw.state === "open" ? parsePullRequest(raw, raw.number) : null;
          if (pull !== null) open.push(pull);
        }
        page = nextPage(response, first, numericRepoPath);
      }
      // The newest open pull request wins when there are several.
      const newest = open.sort((a, b) => b.number - a.number)[0];
      if (newest !== undefined) replacements.push({ commit, ...newest });
    }

    // Compare last so a failed comparison cannot discard observations already collected for other cards.
    for (const [key, retryAt] of this.#compareRetryAt) {
      if (retryAt <= this.#now()) this.#compareRetryAt.delete(key);
    }
    const compareRetryAt: Record<string, number> = {};
    for (const candidate of reportedPullRequests) {
      if (candidate.pull !== null && !candidate.containsCommit) {
        const head = candidate.pull.headSha;
        const key = `${candidate.number}:${candidate.commit}...${head}`;
        const remaining = (remainingMs?.() ?? Infinity) - POLL_FINISH_MARGIN_MS;
        const result = await this.#verifyAncestry(root, key, candidate.commit, head, cursor?.compareRetryAt?.[key],
          Math.min(COMPARE_TIMEOUT_MS, remaining), signal);
        candidate.containsCommit = result.contains;
        if (result.retryAt !== undefined) compareRetryAt[key] = result.retryAt;
      }
    }

    return {
      cursor: {
        since: malformed ? previousSince : latest, validators,
        ...(missedThisPoll.length > 0 && { missingPullRequests: missedThisPoll }),
        ...(Object.keys(compareRetryAt).length > 0 && { compareRetryAt }),
      },
      issues: [...issues.values()],
      unavailable,
      pullRequests,
      missingPullRequests,
      replacements,
      reportedPullRequests,
    };
  }

  async #verifyAncestry(root: string, key: string, commit: string, head: string, storedRetryAt: number | undefined,
    timeoutMs: number, signal?: AbortSignal): Promise<{ contains: boolean; retryAt?: number }> {
    const fullKey = `${root}:${key}`;
    const previous = Math.max(storedRetryAt ?? -Infinity, this.#compareRetryAt.get(fullKey) ?? -Infinity);
    if (previous > this.#now()) return { contains: false, retryAt: previous };
    if (timeoutMs < 1) return { contains: false };

    // Reserve the retry window before I/O. The returned cursor commits it alongside the other observations.
    let retryAt = this.#now() + COMPARE_RETRY_MS;
    this.#compareRetryAt.set(fullKey, retryAt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const bounded = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let interrupt!: () => void;
    const interrupted = new Promise<null>((resolve) => {
      interrupt = () => resolve(null);
      bounded.addEventListener("abort", interrupt, { once: true });
    });
    try {
      signal?.throwIfAborted();
      const contains = await Promise.race([this.#containsCommit(root, commit, head, bounded), interrupted]);
      signal?.throwIfAborted();
      if (contains === null) return { contains: false, retryAt };
      this.#compareRetryAt.delete(fullKey);
      return { contains };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitHubRateLimitError) {
        retryAt = Math.max(retryAt, error.retryAt);
        this.#compareRetryAt.set(fullKey, retryAt);
      }
      return { contains: false, retryAt };
    } finally {
      clearTimeout(timer);
      bounded.removeEventListener("abort", interrupt);
    }
  }

  async #containsCommit(root: string, commit: string, head: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.#request(new URL(`${root}/compare/${commit}...${head}?per_page=1`, API), { signal });
    requireSuccess(response);
    const comparison = await readJson(response);
    return isRecord(comparison) && comparison.status === "ahead" &&
      isRecord(comparison.merge_base_commit) && comparison.merge_base_commit.sha === commit;
  }

  async findComment(repo: string, issue: number, marker: string, signal?: AbortSignal): Promise<number | null> {
    return this.#findComment(`${issuePath(repo, issue)}/comments`, issue, commentTag(marker), signal);
  }

  async postComment(repo: string, issue: number, body: string, marker: string, signal?: AbortSignal): Promise<void> {
    const path = `${issuePath(repo, issue)}/comments`;
    const tag = commentTag(marker);
    const action = `${path.toLowerCase()} ${tag}`;
    const pending = this.#commentWrites.get(action);
    if (pending !== undefined) return pending;

    const delivery = this.#deliverComment(path, issue, body, tag, signal);
    this.#commentWrites.set(action, delivery);
    try {
      await delivery;
    } finally {
      this.#commentWrites.delete(action);
    }
  }

  async #deliverComment(path: string, issue: number, body: string, tag: string, signal?: AbortSignal): Promise<void> {
    if (await this.#findComment(path, issue, tag, signal) !== null) return;
    await this.#write(path, "POST", { body: `${body}\n\n${tag}` }, signal);
  }

  async #findComment(path: string, issue: number, tag: string, signal?: AbortSignal): Promise<number | null> {
    const first = new URL(path, API);
    first.searchParams.set("per_page", String(PAGE_SIZE));
    const numericRepoPath = new RegExp(`^/repositories/\\d+/issues/${issue}/comments$`);
    const visited = new Set<string>();
    for (let page: URL | null = first; page !== null;) {
      if (visited.has(page.href)) throw new Error("GitHub returned a pagination loop");
      visited.add(page.href);
      const response = await this.#request(page, { signal });
      requireSuccess(response);
      const rows = await readJson(response);
      if (!Array.isArray(rows)) throw new Error("Invalid GitHub comments response");
      for (const row of rows as unknown[]) {
        // An unreadable comment could be the one being reconciled. Abort delivery until lookup is complete.
        if (!isRecord(row) || !isId(row.id) || typeof row.body !== "string") {
          throw new Error("Invalid GitHub comments response");
        }
        if (row.body.includes(tag)) return row.id;
      }
      page = nextPage(response, first, numericRepoPath);
    }
    return null;
  }

  async setLabel(repo: string, issue: number, label: string, present: boolean, signal?: AbortSignal): Promise<void> {
    if (!label.trim() || label === "." || label === "..") throw new TypeError("Invalid GitHub label");
    const path = `${issuePath(repo, issue)}/labels`;
    if (present) await this.#write(path, "POST", { labels: [label] }, signal);
    else await this.#write(`${path}/${encodeURIComponent(label)}`, "DELETE", undefined, signal);
  }

  async setState(repo: string, issue: number, state: TaskState, signal?: AbortSignal): Promise<void> {
    await this.#write(issuePath(repo, issue), "PATCH", { state }, signal);
  }

  async #write(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<void> {
    const response = await this.#request(new URL(path, API), { method, body, signal });
    requireSuccess(response);
    await discardBody(response);
  }

  async #request(url: URL, options: { etag?: string; method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<Response> {
    options.signal?.throwIfAborted();
    if (this.#rateLimit !== null && this.#rateLimit.retryAt > this.#now()) throw this.#rateLimit;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.#withBearer((bearer) => {
        options.signal?.throwIfAborted();
        const headers = new Headers({
          accept: "application/vnd.github+json",
          authorization: authorization(bearer),
          "x-github-api-version": "2022-11-28",
        });
        if (options.etag !== undefined) headers.set("if-none-match", options.etag);
        if (options.body !== undefined) headers.set("content-type", "application/json");
        return this.#fetch(url, {
          method: options.method ?? "GET",
          headers,
          body: JSON.stringify(options.body),
          redirect: "manual",
          signal: options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]),
        });
      });
    } catch (error) {
      // Transport errors can echo headers. Never attach the original cause.
      throw new GitHubTransportError(error);
    }
    if (response.status === 403 || response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
      const message = await readErrorText(response);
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
    }
    return response;
  }
}

const ISSUE_ACCESS_STATUS = new Map<number, TaskIssueUnavailable["reason"]>([
  [301, "transferred"],
  [403, "forbidden"],
  [404, "not_found"],
  [410, "gone"],
]);

function commentTag(marker: string): string {
  if (!marker.trim()) throw new TypeError("GitHub comment marker is required");
  const digest = createHash("sha256").update(marker).digest("hex");
  return `<!-- task-status:${digest} -->`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    // A JSON parser may include an excerpt of the response in its exception.
    throw new Error("Invalid GitHub JSON response");
  }
}

async function readErrorText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The status is known. A stream cleanup error must not change delivery or leak response data.
  }
}

function epochSeconds(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const ms = Number(value) * 1_000;
  return Number.isSafeInteger(ms) ? ms : null;
}

function requireSuccess(response: Response): void {
  if (!response.ok) {
    void discardBody(response);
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

function nextPage(response: Response, listUrl: URL, repositoryPath: RegExp): URL | null {
  const links = response.headers.get("link");
  const target = links?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
  if (target === undefined) return null;
  const next = URL.parse(target, listUrl);
  if (next === null || next.origin !== listUrl.origin || next.username || next.password || next.hash ||
    (next.pathname.toLowerCase() !== listUrl.pathname.toLowerCase() && !repositoryPath.test(next.pathname))) {
    throw new Error("GitHub returned an invalid pagination link");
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
