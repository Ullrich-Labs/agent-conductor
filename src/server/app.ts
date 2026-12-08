import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createAuthenticatedHandler, createKeyStore, readJson, sendJson, type HttpOptions, type KeyProbe, type MasterKeys } from "../auth/index.ts";
import { RequestError, sendAsset } from "../auth/http.ts";
import { all, getSecretRevision, getSettingValue, type Db, type Synchronous } from "../db/index.ts";
import { EngineLoop, LoopLeaseBusy, systemClock, type Clock, type CorePipelinePorts, type LoopOptions } from "../loop/index.ts";
import { monitorSettingsWaits } from "../loop/wait-deadlines.ts";
import { alertsEnabledSince } from "../loop/owner-alerts.ts";
import type { Choices } from "../settings/contract.ts";
import { readPolicy } from "./board-rows.ts";
import { CommandRefusal } from "./command-error.ts";
import { BEAT_MS } from "./feed.ts";
import { readInsights, readWeeklyReport } from "./insights-data.ts";
import type { RoutingProfileForHost } from "./routing-preview.ts";
import { createLiveData } from "./live-data.ts";
import { batchCommand, cardCommand, decide } from "./now-commands.ts";
import type { AgentLink } from "./now-view.ts";
import { finishSettingsTest, settingsCommand, settingsCommandId } from "./settings-commands.ts";
import type { SettingsChecks } from "./settings-checks.ts";
import { CONNECTIONS, DEFAULT_CHOICES, GITHUB_REVIEWER_CONNECTION, projectPolicy, TEST_TIMEOUT_MS, type TestOutcome } from "./settings-data.ts";
import type { WithBearer } from "../task-source/github-http.ts";
import { storedGitHubBearer, storedReviewer, storedTaskSource } from "./task-source.ts";
import { createSettingsWorker } from "./settings-worker.ts";
import type { NtfyChannel } from "./ntfy.ts";

const SETTINGS_COMMAND = "/api/settings/command";
const NOW_COMMAND = /^\/api\/(needs|batches|cards)\/([1-9][0-9]*)\/(decide|command)$/;
const STARTUP_WAIT_MS = 35_000;

export interface AppOptions extends HttpOptions {
  timezone?: string;
  masterKeys?: MasterKeys;
  choices?: Choices;
  agentLink?: AgentLink;
  settingsChecks?: SettingsChecks;
  engine?: Omit<LoopOptions, "db" | "clock"> & { clock?: Clock; startupWaitMs?: number };
  taskSourceFetch?: typeof fetch;
  githubReviewPublication?: boolean;
  githubCorePipeline?: (bearer: WithBearer, db: Db) => CorePipelinePorts;
  routingProfile?: RoutingProfileForHost;
  ntfy?: NtfyChannel;
}

export function createApp(db: Db, options: AppOptions) {
  const now = options.now ?? Date.now;
  const timezone = options.timezone ?? getSettingValue<string>(db, "display_timezone") ?? "UTC";
  const choices = options.choices ?? DEFAULT_CHOICES;
  const pairingIssuer = randomUUID();
  const { githubReviewPublication } = options;
  const keyStore = options.masterKeys && createKeyStore(db, options.masterKeys, new Map<string, KeyProbe | undefined>([
    [CONNECTIONS[0].secretName, options.settingsChecks?.github],
    [CONNECTIONS[1].secretName, options.settingsChecks?.runtime],
    [GITHUB_REVIEWER_CONNECTION.secretName, options.settingsChecks?.githubReviewer],
    ...(options.ntfy ? [[options.ntfy.secretName, options.ntfy.probe] as const] : []),
  ]), now);
  const engineOptions = options.engine;
  const notifier = engineOptions && (engineOptions.notifier ?? options.ntfy?.notifier(db, keyStore));
  const alertAvailability = {
    enabled: () => alertsEnabledSince(notifier) !== null,
    canTest: Boolean(options.ntfy && options.settingsChecks),
    canEnable: Boolean(engineOptions && options.ntfy && !engineOptions.notifier && keyStore),
    channel: options.ntfy,
  };
  const storedGitHubReviewer = githubReviewPublication && keyStore ? storedReviewer(keyStore, options.taskSourceFetch) : undefined;
  const startup = new AbortController();
  let starting: Promise<void> | undefined;
  const settingsPolicy = (projectId?: number) => projectPolicy(db, readPolicy(db), projectId);
  const corePipeline = engineOptions &&
    (engineOptions.corePipeline ?? (keyStore && options.githubCorePipeline?.(storedGitHubBearer(keyStore), db)));
  const loop = engineOptions && new EngineLoop({
    ...engineOptions, db, notifier, clock: engineOptions.clock ?? { ...systemClock, now },
    policy: engineOptions.policy ?? ((_id, projectId) => settingsPolicy(projectId)),
    corePipeline,
    taskSource: engineOptions.taskSource ?? (keyStore && storedTaskSource(db, keyStore, options.taskSourceFetch)),
    reviewPublication: engineOptions.reviewPublication ?? (githubReviewPublication ? {
      get reviewer() {
        if (getSecretRevision(db, GITHUB_REVIEWER_CONNECTION.secretName) !== undefined) return storedGitHubReviewer;
      },
    } : undefined),
  });
  const policyFor = loop?.policyFor ?? settingsPolicy;
  const live = createLiveData(db, {
    now, timezone, choices, agentLink: options.agentLink, githubReviewPublication, policyFor, alertAvailability,
    isCliServer: options.settingsChecks?.cliServer?.configured,
    queueRepository: corePipeline?.github.queueRepository,
  });
  function write<T>(fn: () => Synchronous<T>, correlation?: string | (() => string | undefined)): Synchronous<T> {
    const result = live.write<T>(fn, correlation);
    loop?.wake();
    return result;
  }
  const worker = options.settingsChecks && createSettingsWorker(db, {
    checks: { ...options.settingsChecks, ntfy: options.ntfy }, keys: keyStore, pairingIssuer, write, finish: completeTest,
  });

  const bearerPost = options.bearerPost;
  const handler = createAuthenticatedHandler(db, {
    ...options,
    bearerPost: bearerPost && {
      ...bearerPost,
      async handle(req, res, runId) {
        await bearerPost.handle(req, res, runId);
        if (res.statusCode === 204) loop?.wake();
      },
    },
    appWriteRole: (path) => path === SETTINGS_COMMAND ? "viewer" : "operator",
  }, async (req, res, context) => {
    const path = context.url.pathname;
    const get = context.method === "GET";
    if (path === "/api/now" || path === "/api/settings") {
      if (!get) return end(res, 405);
      return sendJson(res, 200, path === "/api/now" ? live.nowSnapshot(context.viewer) : live.settingsSnapshot(context.viewer));
    }
    if (path === "/api/insights") {
      if (!get) return end(res, 405);
      const query = context.url.searchParams;
      if (query.get("view") === "weekly") {
        const report = readWeeklyReport(db, now(), timezone, query.get("week"));
        return report === null ? sendJson(res, 400, { error: "Choose a valid date for the week." }) : sendJson(res, 200, report);
      }
      return sendJson(res, 200, readInsights(db, now(), timezone, policyFor, query.get("routingChoice"),
        alertAvailability.enabled(), options.routingProfile));
    }

    if (path === "/api/now/stream" || path === "/api/settings/stream") {
      if (!get) return end(res, 405);
      const feed = path === "/api/now/stream" ? live.board : live.settings;
      const query = context.url.searchParams;
      return feed.stream(context, res, { boot: query.get("boot"), after: query.get("after") });
    }

    const match = NOW_COMMAND.exec(path);
    const nowCommand = match?.[1] === "needs" && match[3] === "decide" ? decide
      : match?.[1] === "batches" && match[3] === "command" ? batchCommand
        : match?.[1] === "cards" && match[3] === "command" ? cardCommand : null;
    if (path === SETTINGS_COMMAND || (match && nowCommand)) {
      if (context.method !== "POST") return end(res, 405);
      return commandReply(req, res, (body) => {
        if (match && nowCommand) {
          const id = Number(match[2]);
          if (!Number.isSafeInteger(id)) throw new CommandRefusal(400, "Invalid id.");
          write(() => nowCommand(db, id, body, context.require("operator").userId, now(), policyFor));
        } else {
          const id = settingsCommandId(body);
          const refusal = write(() => settingsCommand(db, context, body, live.settingsState(), choices, keyStore, now(), id,
            loop && ((host_id, enabled) => { loop.accept({ type: "HostChanged", host_id, enabled }, "settings"); }),
            options.settingsChecks?.pairing && { scope: options.settingsChecks.pairing.scope, issuer: pairingIssuer }, alertAvailability), id);
          if (refusal) throw refusal;
          if (body.command === "test" || body.command === "server.pair") void worker?.wake();
        }
      });
    }

    if (get || context.method === "HEAD") {
      if (path === "/favicon.ico") return end(res, 204);
      const asset = options.asset?.(path);
      if (asset) return sendAsset(res, context.method, asset);
    }
    end(res, 404);
  });

  function completeTest(id: number, outcome: TestOutcome, verifiedIdentity?: string): void {
    let commandId: string | undefined;
    write(() => {
      const at = now();
      commandId = finishSettingsTest(db, id, outcome, at, verifiedIdentity);
      if (!loop) monitorSettingsWaits(db, at);
    }, () => commandId);
  }

  function tick(): void {
    const cutoff = now() - TEST_TIMEOUT_MS;
    const overdue = all<{ id: number }>(db, `SELECT id FROM outbox WHERE kind = 'settings_test'
      AND state IN ('pending', 'sending', 'unknown') AND created_at <= :cutoff ORDER BY id`, { cutoff });
    for (const row of overdue) completeTest(row.id, "test_timeout");
    if (!loop) write(() => monitorSettingsWaits(db, now()));
    live.tick();
    void worker?.wake();
  }

  const timer = setInterval(tick, BEAT_MS).unref();
  void worker?.wake();
  async function startLoop(): Promise<void> {
    if (!loop) return;
    const deadline = performance.now() + (engineOptions?.startupWaitMs ?? STARTUP_WAIT_MS);
    for (;;) {
      startup.signal.throwIfAborted();
      try {
        loop.start();
        return;
      } catch (error) {
        const remaining = deadline - performance.now();
        if (!(error instanceof LoopLeaseBusy) || remaining <= 0) throw error;
        await delay(Math.min(250, remaining), undefined, { signal: startup.signal });
      }
    }
  }

  return {
    handler,
    start: () => starting ??= startLoop(),
    write,
    setRuntimeHealth: live.setRuntimeHealth,
    setReportRelayWarnings: live.setReportRelayWarnings,
    completeTest,
    tick,
    close() {
      startup.abort();
      clearInterval(timer);
      worker?.close();
      live.close();
      return loop?.stop();
    },
  };
}

function end(res: ServerResponse, status: number): void {
  res.writeHead(status).end();
}

async function commandReply(req: IncomingMessage, res: ServerResponse, apply: (body: Record<string, unknown>) => void) {
  try {
    apply(await readJson(req, 64 * 1024));
    end(res, 202);
  } catch (error) {
    if (error instanceof CommandRefusal) return sendJson(res, error.status, error.body);
    if (error instanceof RequestError && (error.status === 400 || error.status === 415)) {
      return sendJson(res, 400, { error: "Send a JSON object.", field: null });
    }
    throw error;
  }
}
