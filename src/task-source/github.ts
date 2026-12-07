import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { checkHttpStatus, checkTransportError, type CheckOutcome } from "../connection-check.ts";
import { DEFAULT_SAFETY_INTERVAL_MS } from "../runtime/runtime.ts";
import type {
  ApprovalPublication, CaptureTaskPull, ObservedReportedPullRequest, PullRequestApproval, PullRequestReviewer,
  TaskCursor, TaskIssue, TaskIssueUnavailable, TaskPoll, TaskPullHead, TaskPullRequest, TaskPullRequestForCommit, TaskSource,
  TaskSourceBatch, TaskState, TaskTargets,
} from "./source.ts";

const API = "https://api.github.com";
const PAGE_SIZE = 100;
/** Pull requests that contain one commit: a handful in practice; more pages than this is an error, not a guess. */
const MAX_COMMIT_PULL_PAGES = 10;
const CURSOR_OVERLAP_MS = 60_000;
const ISSUE_PAGES_PER_POLL = 5;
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

export class GitHubReviewerError extends Error {
  readonly reason = "reviewer_identity_unverified";

  constructor() {
    super("GitHub could not confirm the reviewer identity.");
  }
}

export class GitHubCredentialUnavailable extends Error {
  constructor() { super("The GitHub connection is unavailable."); }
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

export class GitHubTaskSource implements TaskSource, PullRequestReviewer {
  readonly separatePolls = true;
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
  async checkAccess(repo?: string, accountOnly = false): Promise<CheckOutcome> {
    try {
      if (repo !== undefined) return checkHttpStatus(await this.#probe(`${repositoryPath(repo)}/issues?per_page=1`));
      const userStatus = await this.#probe("/user");
      // Installation credentials do not identify an authenticated user. Check the installation's own endpoint.
      if (!accountOnly && (userStatus === 401 || userStatus === 403)) {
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
    remainingMs?: () => number, poll?: TaskPoll, capturePull?: CaptureTaskPull): Promise<TaskSourceBatch> {
    const root = repositoryPath(repo);
    const validators = poll ? { ...cursor?.validators } : {};
    const issueBatch = poll?.lane === "pulls" ? { cursor, issues: [], unavailable: [] }
      : await this.#readIssues(repo, root, cursor, targets.issues, validators, signal, poll !== undefined, remainingMs);
    if (poll?.lane === "issues") return { ...issueBatch, cursor: issueBatch.cursor!, pullRequests: [] };

    // Pending work and fix reports are checked independently of the normal PR cursor. Compare immutable commits
    // against the exact head read from the PR, so a push during the comparison cannot change the result.
    const reportedPullRequests: ObservedReportedPullRequest[] = [];
    const reportedByNumber = new Map<number, TaskPullRequest | null | undefined>();
    for (const { number, commit, base } of targets.reportedPullRequests ?? []) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) continue;
      let pull = reportedByNumber.get(number);
      if (!reportedByNumber.has(number)) {
        const observePull = capturePull?.(number);
        const response = await this.#request(new URL(`${root}/pulls/${positiveNumber(number)}`, API), { signal });
        if (response.status === 404 || response.status === 410) {
          await discardBody(response);
          pull = null;
        } else {
          requireSuccess(response);
          pull = recordPullHead({ raw: await readJson(response), number }, observePull) ?? undefined;
        }
        reportedByNumber.set(number, pull);
      }
      if (pull !== undefined) reportedPullRequests.push({
        number, commit, pull, containsCommit: pull?.headSha === commit, ...(base && { base }),
      });
    }

    const pullRequests: TaskPullRequest[] = [];
    const missingPullRequests: number[] = [];
    const validatedPullRequests: Record<string, TaskPullRequest> = {};
    const now = this.#now();
    const age = now - (cursor?.pullRequestMissesAt ?? -Infinity);
    const missExpiryMs = 3 * (poll?.intervalMs ?? DEFAULT_SAFETY_INTERVAL_MS);
    const missedLastPoll = new Set(age >= 0 && age <= missExpiryMs ? cursor?.missingPullRequests : []);
    const missedThisPoll: number[] = [];
    const observeMissing = (number: number) => {
      missedThisPoll.push(number);
      if (missedLastPoll.has(number)) missingPullRequests.push(number);
    };
    const pulls = new Set(targets.pullRequests);
    const pullsPrefix = new URL(`${root}/pulls/`, API).href;
    const pullUrls = new Set([...pulls].map((number) => `${pullsPrefix}${positiveNumber(number)}`));
    for (const url of Object.keys(validators)) {
      if (url.startsWith(pullsPrefix) && !pullUrls.has(url)) delete validators[url];
    }
    for (const number of pulls) {
      const url = new URL(`${root}/pulls/${positiveNumber(number)}`, API);
      if (reportedByNumber.has(number)) {
        delete validators[url.href];
        const reported = reportedByNumber.get(number);
        if (reported) pullRequests.push(reported);
        else if (reported === null) observeMissing(number);
        continue;
      }
      const cached = cursor?.validatedPullRequests?.[url.href];
      // An older cursor may have an ETag without its payload. Fetch the full PR in that case.
      const etag = cached && cursor?.validators[url.href];
      const observePull = capturePull?.(number);
      const response = await this.#request(url, { etag, signal });
      if (response.status === 304 && etag !== undefined && cached) {
        recordPullHead({ cached }, observePull);
        validators[url.href] = etag;
        validatedPullRequests[url.href] = cached;
        pullRequests.push(cached);
        continue;
      }
      delete validators[url.href];
      if (response.status === 404 || response.status === 410) {
        await discardBody(response);
        observeMissing(number);
        continue;
      }
      requireSuccess(response);
      const pull = recordPullHead({ raw: await readJson(response), number }, observePull);
      if (pull !== null) {
        pullRequests.push(pull);
        saveValidator(validators, url, response);
        if (validators[url.href] !== undefined) validatedPullRequests[url.href] = pull;
      }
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
        const observePull = capturePull?.();
        const response = await this.#request(page, { signal });
        if (page === first && (response.status === 404 || response.status === 422)) {
          await discardBody(response);
          break;
        }
        requireSuccess(response);
        const rows = await readJson(response);
        if (!Array.isArray(rows)) throw new Error("GitHub commit pull requests response must be an array");
        for (const raw of rows) {
          const pull = recordPullHead({ raw }, observePull);
          if (pull?.state === "open") open.push(pull);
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
    const verify = async (number: number, ancestor: string, head: string) => {
      const key = `${number}:${ancestor}...${head}`;
      const remaining = (remainingMs?.() ?? Infinity) - POLL_FINISH_MARGIN_MS;
      const result = await this.#verifyAncestry(root, key, ancestor, head, cursor?.compareRetryAt?.[key],
        Math.min(COMPARE_TIMEOUT_MS, remaining), signal);
      if (result.retryAt !== undefined) compareRetryAt[key] = result.retryAt;
      return result.contains;
    };
    for (const candidate of reportedPullRequests) {
      if (candidate.pull === null || candidate.containsCommit) continue;
      const { number, commit, base, pull } = candidate;
      const contains = await verify(number, commit, pull.headSha);
      candidate.containsCommit = contains === true;
      if (contains === null) candidate.ancestryPending = true;
      if (candidate.containsCommit && base && base !== commit && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) {
        const descends = await verify(number, base, commit);
        candidate.descendsFromBase = descends === true;
        if (descends === null) candidate.ancestryPending = true;
      }
    }

    return {
      cursor: {
        since: issueBatch.cursor?.since ?? null, validators,
        ...(Object.keys(validatedPullRequests).length > 0 && { validatedPullRequests }),
        ...(issueBatch.cursor?.issuePage && { issuePage: issueBatch.cursor.issuePage }),
        ...(issueBatch.cursor?.nextIssue && { nextIssue: issueBatch.cursor.nextIssue }),
        ...(missedThisPoll.length > 0 && { missingPullRequests: missedThisPoll, pullRequestMissesAt: now }),
        ...(Object.keys(compareRetryAt).length > 0 && { compareRetryAt }),
      },
      issues: issueBatch.issues,
      unavailable: issueBatch.unavailable,
      pullRequests,
      missingPullRequests,
      replacements,
      reportedPullRequests,
    };
  }

  async #readIssues(repo: string, root: string, cursor: TaskCursor | null, targets: readonly number[],
    validators: Record<string, string>, signal: AbortSignal | undefined, bounded: boolean, remainingMs?: () => number) {
    const listUrl = new URL(`${root}/issues`, API);
    listUrl.search = new URLSearchParams({
      state: "all", per_page: String(PAGE_SIZE), sort: bounded ? "created" : "updated", direction: "asc",
    }).toString();
    const previousSince = cursor?.since ?? null;
    // A multi-poll scan must keep the same order and membership when an issue is edited.
    if (!bounded && previousSince !== null) {
      const since = Math.max(0, Math.floor((previousSince - CURSOR_OVERLAP_MS) / 1000) * 1000);
      listUrl.searchParams.set("since", new Date(since).toISOString().replace(".000Z", "Z"));
    }

    const checkpoint = cursor?.issuePage?.first === listUrl.href && Array.isArray(cursor.issuePage.boundary?.numbers) && cursor.issuePage.anchor
      ? cursor.issuePage : undefined;
    const issuePathPattern = /^\/repositories\/\d+\/issues$/;
    const startedAt = checkpoint?.startedAt ?? this.#now();
    const remaining = remainingMs?.() ?? REQUEST_TIMEOUT_MS;
    const budget = bounded ? AbortSignal.timeout(Math.max(0, Math.floor(remaining - Math.min(POLL_FINISH_MARGIN_MS, remaining / 4)))) : undefined;
    const requestSignal = signal && budget ? AbortSignal.any([signal, budget]) : signal ?? budget;
    const read = <T>(operation: () => Promise<T>) => withinIssueBudget(operation, budget);
    const ordered = [...new Set(targets)].sort((a, b) => a - b);
    const issuePrefix = new URL(`${root}/issues`, API).href;
    const issueUrls = new Set(ordered.map((number) => new URL(issuePath(repo, number), API).href));
    for (const url of Object.keys(validators)) {
      if (url.startsWith(issuePrefix) && url !== listUrl.href && !issueUrls.has(url)) delete validators[url];
    }
    const issues = new Map<number, TaskIssue>();
    const visited = new Set<string>();
    let latest = checkpoint?.latest ?? previousSince;
    let malformed = checkpoint?.malformed ?? false;
    const resumeBoundary = checkpoint?.boundary;
    const resumedNumbers = new Set(resumeBoundary?.numbers);
    let boundaryTime = resumeBoundary?.createdAt;
    let boundaryNumbers = new Set(resumedNumbers);
    let anchor = checkpoint?.anchor ?? listUrl.href;
    let replaying = checkpoint?.forward !== undefined;
    let resolvingBoundary = checkpoint !== undefined && !replaying;
    let page: URL | null = checkpoint ? paginationUrl(checkpoint.forward ?? anchor, listUrl, issuePathPattern) : listUrl;
    for (let readPages = 0; page !== null && (!bounded || readPages < ISSUE_PAGES_PER_POLL); readPages++) {
      if (visited.has(page.href)) throw new Error("GitHub returned a pagination loop");
      const etag = page === listUrl ? cursor?.validators[page.href] : undefined;
      const url = page;
      const fetched = await read(async () => {
        const response = await this.#request(url, { etag, signal: requestSignal });
        if (response.status === 304 && etag !== undefined) return { response, rows: null };
        requireSuccess(response);
        const rows = await readJson(response);
        if (!Array.isArray(rows)) throw new Error("GitHub issues response must be an array");
        return { response, rows };
      }).catch((error: unknown) => {
        if (!bounded || readPages === 0 || signal?.aborted) throw error;
        return undefined;
      });
      if (!fetched) break;
      const { response, rows } = fetched;
      if (rows === null) {
        validators[page.href] = etag!;
        page = null;
        break;
      }
      visited.add(page.href);
      delete validators[page.href];
      const next = nextPage(response, listUrl, issuePathPattern);
      if (bounded && next) {
        for (const [key, value] of listUrl.searchParams) {
          if (!next.searchParams.has(key)) next.searchParams.set(key, value);
        }
      }
      if (resolvingBoundary && resumeBoundary) {
        const first = rows.map(issueBoundary).find((value) => value !== undefined);
        const pageNumber = Number(page.searchParams.get("page") ?? 1);
        // Equal timestamps have no guaranteed secondary order. Start before the whole timestamp group.
        if ((!first || first.createdAt >= resumeBoundary.createdAt) && pageNumber > 1) {
          page = new URL(page);
          page.searchParams.set("page", String(pageNumber - 1));
          anchor = page.href;
          continue;
        }
        resolvingBoundary = false;
        replaying = true;
        visited.clear();
        visited.add(page.href);
      }
      for (const raw of rows) {
        const position = bounded ? issueBoundary(raw) : undefined;
        if (position && resumeBoundary && (position.createdAt < resumeBoundary.createdAt ||
          (position.createdAt === resumeBoundary.createdAt && resumedNumbers.has(position.number)))) continue;
        const isPull = isRecord(raw) && Object.hasOwn(raw, "pull_request");
        const issue = isPull ? null : parseIssue(raw, repo);
        if (!issue && !isPull) {
          malformed = true;
          continue;
        }
        if (position && (boundaryTime === undefined || position.createdAt > boundaryTime)) {
          boundaryTime = position.createdAt;
          boundaryNumbers = new Set();
        }
        if (position && position.createdAt === boundaryTime) boundaryNumbers.add(position.number);
        if (!issue) continue;
        const earlier = issues.get(issue.number);
        if (earlier === undefined || issue.updatedAt >= earlier.updatedAt) issues.set(issue.number, issue);
        const observedAt = Math.min(issue.updatedAt, startedAt);
        latest = Math.max(latest ?? observedAt, observedAt);
      }
      // A 304 can omit Link. Only cache a list confirmed to fit comfortably on one page.
      if (page === listUrl && next === null && rows.length < PAGE_SIZE && !malformed) {
        saveValidator(validators, page, response);
      }
      anchor = page.href;
      page = next;
    }

    const unavailable: TaskIssueUnavailable[] = [];
    let nextIssue: number | undefined;
    for (const number of ordered) {
      if (number < (cursor?.nextIssue ?? 0)) continue;
      if (issues.has(number)) continue;
      const url = new URL(issuePath(repo, number), API);
      const etag = cursor?.validators[url.href];
      const fetched = await read(async () => {
        const response = await this.#request(url, { etag, signal: requestSignal });
        const reason = ISSUE_ACCESS_STATUS.get(response.status);
        if (reason !== undefined) await discardBody(response);
        else if (response.status !== 304 || etag === undefined) requireSuccess(response);
        const issue = response.ok ? parseIssue(await readJson(response), repo) : null;
        return { response, reason, issue };
      }).catch((error: unknown) => {
        if (!bounded || signal?.aborted) throw error;
        return undefined;
      });
      if (!fetched) {
        nextIssue = number;
        break;
      }
      const { response, reason, issue } = fetched;
      if (response.status === 304 && etag !== undefined) {
        validators[url.href] = etag;
        continue;
      }
      delete validators[url.href];
      if (reason !== undefined) {
        unavailable.push({ number, reason });
        continue;
      }
      if (issue?.number === number) {
        issues.set(number, issue);
        saveValidator(validators, url, response);
      }
    }

    signal?.throwIfAborted();
    const issuePage = page !== null && boundaryTime !== undefined ? {
      first: listUrl.href, anchor, boundary: { createdAt: boundaryTime, numbers: [...boundaryNumbers] }, latest, malformed, startedAt,
      // The overlap may itself span several polls. Keep its next page until the scan moves beyond this tie.
      ...(replaying && boundaryTime === resumeBoundary?.createdAt && { forward: page.href }),
    } : undefined;
    const nextCursor = { ...cursor, since: page !== null || malformed ? previousSince : latest, validators, issuePage, nextIssue };
    return { cursor: nextCursor, issues: [...issues.values()], unavailable };
  }

  async #verifyAncestry(root: string, key: string, commit: string, head: string, storedRetryAt: number | undefined,
    timeoutMs: number, signal?: AbortSignal): Promise<{ contains: boolean | null; retryAt?: number }> {
    const fullKey = `${root}:${key}`;
    const previous = Math.max(storedRetryAt ?? -Infinity, this.#compareRetryAt.get(fullKey) ?? -Infinity);
    if (previous > this.#now()) return { contains: null, retryAt: previous };
    if (timeoutMs < 1) return { contains: null };

    // Arm backoff before I/O. The sync persists it independently of the observed results.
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
      if (contains === null) return { contains: null, retryAt };
      this.#compareRetryAt.delete(fullKey);
      return { contains };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitHubRateLimitError) {
        retryAt = Math.max(retryAt, error.retryAt);
        this.#compareRetryAt.set(fullKey, retryAt);
      }
      return { contains: null, retryAt };
    } finally {
      clearTimeout(timer);
      bounded.removeEventListener("abort", interrupt);
    }
  }

  async #containsCommit(root: string, commit: string, head: string, signal?: AbortSignal): Promise<boolean | null> {
    const response = await this.#request(new URL(`${root}/compare/${commit}...${head}?per_page=1`, API), { signal });
    requireSuccess(response);
    const comparison = await readJson(response);
    if (!isRecord(comparison) || !isRecord(comparison.merge_base_commit) ||
      typeof comparison.merge_base_commit.sha !== "string") return null;
    if (comparison.status === "ahead") return comparison.merge_base_commit.sha === commit;
    if (["behind", "diverged", "identical"].includes(String(comparison.status))) return false;
    return null;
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

  async postReviewSummary(repo: string, issue: number, body: string, marker: string, beforePost: () => void, signal?: AbortSignal): Promise<void> {
    await this.#deliverComment(`${issuePath(repo, issue)}/comments`, issue, body, commentTag(marker), signal, beforePost);
  }

  async #deliverComment(path: string, issue: number, body: string, tag: string, signal?: AbortSignal, beforePost?: () => void): Promise<void> {
    if (await this.#findComment(path, issue, tag, signal) !== null) return;
    beforePost?.();
    await this.#write(path, "POST", { body: `${body}\n\n${tag}` }, signal);
  }

  async #findComment(path: string, issue: number, tag: string, signal?: AbortSignal): Promise<number | null> {
    return this.#findMarked(path, new RegExp(`^/repositories/\\d+/issues/${issue}/comments$`),
      "comments", tag, () => true, signal);
  }

  async postApproval(approval: PullRequestApproval, canSubmit: () => boolean, signal?: AbortSignal): Promise<ApprovalPublication> {
    const { repo, pull: number, commit, marker } = approval;
    const path = pullPath(repo, number);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new TypeError("Invalid reviewed commit");
    const tag = commentTag(marker);
    const reviewer = await this.#reviewerId(signal);
    const response = await this.#request(new URL(path, API), { signal });
    requireSuccess(response);
    const data = await readJson(response);
    // The outbox records a changed pull request head using its observation sequence.
    const pull = recordPullHead({ raw: data, number }, undefined);
    if (pull === null) throw new Error("Invalid GitHub pull request response");
    if (pull.state !== "open" || pull.headSha !== commit) return { state: "skipped", pull };
    const author = githubUserId(isRecord(data) ? data.user : null);
    if (author === null) throw new GitHubReviewerError();
    if (author === reviewer) return { state: "skipped", reason: "reviewer_is_author" };
    if (!canSubmit()) return { state: "skipped" };

    const submitted = await this.#request(new URL(`${path}/reviews`, API), {
      method: "POST", body: { event: "APPROVE", commit_id: commit, body: tag }, signal,
    });
    requireSuccess(submitted);
    const review = await readJson(submitted);
    if (!isRecord(review) || !isId(review.id) || review.body !== tag ||
      !matchesApproval(review, commit, reviewer) || review.state !== "APPROVED") {
      throw new Error("GitHub did not confirm the submitted approval");
    }
    return { state: "sent" };
  }

  async findApproval(approval: PullRequestApproval, signal?: AbortSignal): Promise<number | null> {
    const { repo, pull, commit, marker } = approval;
    const reviewer = await this.#reviewerId(signal);
    return this.#findMarked(`${pullPath(repo, pull)}/reviews`, new RegExp(`^/repositories/\\d+/pulls/${pull}/reviews$`),
      "reviews", commentTag(marker), (row) => matchesApproval(row, commit, reviewer), signal);
  }

  async #reviewerId(signal?: AbortSignal): Promise<number> {
    const response = await this.#request(new URL("/user", API), { signal });
    requireSuccess(response);
    const id = githubUserId(await readJson(response));
    if (id === null) throw new GitHubReviewerError();
    return id;
  }

  async #findMarked(path: string, numericRepoPath: RegExp, resource: "comments" | "reviews", tag: string,
    matches: (row: Record<string, unknown>) => boolean, signal?: AbortSignal): Promise<number | null> {
    const first = new URL(path, API);
    first.searchParams.set("per_page", String(PAGE_SIZE));
    const visited = new Set<string>();
    for (let page: URL | null = first; page !== null;) {
      if (visited.has(page.href)) throw new Error("GitHub returned a pagination loop");
      visited.add(page.href);
      const response = await this.#request(page, { signal });
      requireSuccess(response);
      const rows = await readJson(response);
      if (!Array.isArray(rows)) throw new Error(`Invalid GitHub ${resource} response`);
      for (const row of rows as unknown[]) {
        if (resource === "reviews" && isRecord(row) && row.body === null) continue;
        // An unreadable row could be the one being reconciled.
        if (!isRecord(row) || !isId(row.id) || typeof row.body !== "string") {
          throw new Error(`Invalid GitHub ${resource} response`);
        }
        if (row.body.includes(tag) && matches(row)) return row.id;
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
      if (error instanceof GitHubCredentialUnavailable) throw error;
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

function pullPath(repo: string, number: number): string {
  return `${repositoryPath(repo)}/pulls/${positiveNumber(number)}`;
}

function githubUserId(value: unknown): number | null {
  return isRecord(value) && isId(value.id) ? value.id : null;
}

function matchesApproval(review: Record<string, unknown>, commit: string, reviewer: number): boolean {
  return (review.state === "APPROVED" || review.state === "DISMISSED") &&
    review.commit_id === commit && githubUserId(review.user) === reviewer;
}

function saveValidator(validators: Record<string, string>, url: URL, response: Response): void {
  const etag = response.headers.get("etag");
  if (etag !== null) validators[url.href] = etag;
}

function nextPage(response: Response, listUrl: URL, repositoryPath: RegExp): URL | null {
  const links = response.headers.get("link");
  const target = links?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
  return target === undefined ? null : paginationUrl(target, listUrl, repositoryPath);
}

function paginationUrl(target: string, listUrl: URL, repositoryPath: RegExp): URL {
  const next = URL.parse(target, listUrl);
  if (next === null || next.origin !== listUrl.origin || next.username || next.password || next.hash ||
    (next.pathname.toLowerCase() !== listUrl.pathname.toLowerCase() && !repositoryPath.test(next.pathname))) {
    throw new Error("GitHub returned an invalid pagination link");
  }
  return next;
}

async function withinIssueBudget<T>(operation: () => Promise<T>, budget?: AbortSignal): Promise<T | undefined> {
  if (!budget) return operation();
  if (budget.aborted) return;
  let expire!: () => void;
  const deadline = new Promise<undefined>((resolve) => { expire = () => resolve(undefined); });
  const listener = addAbortListener(budget, expire);
  try {
    return await Promise.race([deadline, operation()]);
  } catch (error) {
    if (!budget.aborted) throw error;
  } finally {
    listener[Symbol.dispose]();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function issueBoundary(value: unknown): { createdAt: number; number: number } | undefined {
  if (!isRecord(value) || typeof value.created_at !== "string" || !isId(value.number)) return;
  const createdAt = Date.parse(value.created_at);
  if (Number.isFinite(createdAt)) return { createdAt, number: value.number };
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

/** Decode a PR response and publish its head before returning it to any caller. */
function recordPullHead(snapshot: { raw: unknown; number?: number } | { cached: TaskPullRequest },
  record: ((pull: TaskPullHead) => void) | undefined): TaskPullRequest | null {
  let pull: TaskPullHead;
  if ("cached" in snapshot) {
    pull = snapshot.cached;
  } else {
    const { raw, number } = snapshot;
    if (!isRecord(raw) || !isId(raw.number) || (number !== undefined && raw.number !== number) || !isRecord(raw.head)) return null;
    const headSha = raw.head.sha;
    if (typeof headSha !== "string" || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(headSha)) return null;
    // An incomplete or contradictory state can still carry a valid head.
    let state: TaskPullHead["state"] = null;
    if (raw.state === "open" && raw.merged !== true) state = "open";
    if (raw.state === "closed" && typeof raw.merged === "boolean") state = raw.merged ? "merged" : "closed";
    pull = { number: raw.number, state, headSha };
  }
  record?.(pull);
  return pull.state === null ? null : pull;
}
