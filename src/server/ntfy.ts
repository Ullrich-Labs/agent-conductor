import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { StoredKeyUnreadable, type createKeyStore, type KeyProbe } from "../auth/index.ts";
import { checkHttpStatus, checkTransportError, isReachabilityError } from "../connection-check.ts";
import { getInstallationId, getSetting, type Db } from "../db/index.ts";
import { OWNER_ALERTS_ENABLED } from "../loop/owner-alerts.ts";
import type { AlertDelivery, Delivery, Notifier } from "../loop/ports.ts";

export const NTFY_SECRET_NAME = "owner_alerts.ntfy.token";
const MAX_RECEIPT_BYTES = 32 * 1024;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MIN_PUBLISH_INTERVAL_MS = 5_000;
const CACHE_SETTLE_MS = 60_000;
const CACHE_LOOKUP_WINDOW_MS = 6 * 60 * 60_000;
const PROBE_POLL_DELAYS_MS = [0, 1_000, 1_000, 2_000, 4_000];

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function validNtfyToken(value: string): boolean {
  return value.trim() === value && /^[\x20-\x7e\xa0-\xff]+$/u.test(value);
}

async function readReceipt(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_RECEIPT_BYTES) return;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function retryTime(response: Response, at: number): number {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return at + DEFAULT_RETRY_AFTER_MS;
  if (/^\d+$/.test(header)) {
    return at + Math.min(MAX_RETRY_AFTER_MS, Number(header) * 1_000);
  }
  const httpDate = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
  const date = httpDate.test(header) ? Date.parse(header) : NaN;
  return Number.isFinite(date) ? Math.min(at + MAX_RETRY_AFTER_MS, Math.max(at, date)) : at + DEFAULT_RETRY_AFTER_MS;
}

function receiptEvent(line: string, tag: string): "match" | "message" | "control" | "invalid" {
  try {
    const { event, id, tags } = JSON.parse(line) as { event?: unknown; id?: unknown; tags?: unknown };
    if (event === "open" || event === "keepalive" || event === "poll_request") return "control";
    if (event === "message" && typeof id === "string" && id.length > 0) {
      return Array.isArray(tags) && tags.includes(tag) ? "match" : "message";
    }
  } catch { /* Malformed receipts cannot establish delivery or absence. */ }
  return "invalid";
}

type KeyReader = Pick<ReturnType<typeof createKeyStore>, "useStored">;

export function configuredNtfy(value: string | undefined, appOrigin: string, fetcher: typeof fetch,
  now = Date.now, authoritativeCache = false,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) => delay(ms, undefined, { signal })) {
  const parsed = value && URL.parse(value);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || /[?#]/.test(parsed.href) ||
      !/\/[A-Za-z0-9_-]{1,64}$/.test(parsed.pathname)) return;

  const topic = parsed;
  const destination = digest(topic.href);
  const secretName = `${NTFY_SECRET_NAME}:${destination}`;
  const auth = (token: Uint8Array) => ({ Authorization: `Bearer ${new TextDecoder().decode(token)}` });
  const publish = (token: Uint8Array, title: string, body: string, tag: string, path: string, signal?: AbortSignal) =>
    fetcher(topic, {
      method: "POST", redirect: "error", signal, body,
      headers: { ...auth(token), Title: title, Tags: tag, Click: new URL(path, appOrigin).href },
    });

  async function find(token: Uint8Array, tag: string, signal?: AbortSignal) {
    const cache = new URL(topic.href);
    cache.pathname += "/json";
    cache.searchParams.set("poll", "1");
    cache.searchParams.set("tags", tag);
    const response = await fetcher(cache, { redirect: "error", cache: "no-store", signal, headers: auth(token) });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      return { status: checkHttpStatus(response.status), found: false, absent: false, complete: false,
        ...(response.status === 429 && { retryAt: retryTime(response, now()) }) };
    }
    const events = (await readReceipt(response))?.split("\n").filter((line) => line.trim() !== "")
      .map((line) => receiptEvent(line, tag));
    const found = events?.includes("match") ?? false;
    const complete = Boolean(events && !events.includes("invalid") && !response.headers.has("x-messages-truncated"));
    const absent = complete && (events?.every((event) => event === "control") ?? false);
    return { status: "passed" as const, found, absent, complete };
  }

  const probe: KeyProbe = async (token) => {
    const signal = AbortSignal.timeout(10_000);
    const tag = digest(`settings-test:${randomUUID()}`);
    try {
      const response = await publish(token, "Owner alert test", "Test notification", tag, "/settings", signal);
      void response.body?.cancel().catch(() => {});
      if (!response.ok) return checkHttpStatus(response.status);
      signal.throwIfAborted();
      for (const ms of PROBE_POLL_DELAYS_MS) {
        if (ms > 0) {
          await sleep(ms, signal).catch((error: unknown) => {
            if (!signal.aborted) throw error;
          });
          if (signal.aborted) break;
        }
        const result = await find(token, tag, signal);
        if (result.status !== "passed" || result.found) return result.status;
        if (!result.absent) break;
      }
      return "configuration_error";
    } catch (error) {
      return checkTransportError(error);
    }
  };

  return {
    destination, secretName, probe,
    notifier(db: Db, keys: KeyReader | undefined): Notifier {
      const scope = getInstallationId(db);
      return {
        destination,
        minPublishIntervalMs: MIN_PUBLISH_INTERVAL_MS,
        enabledSince() {
          const setting = getSetting(db, OWNER_ALERTS_ENABLED);
          return setting && JSON.parse(setting.value) === destination ? setting.updated_at : null;
        },
        async send(alert, key, signal) {
          const tag = digest(`${scope}:${key}`);
          const body = alert.card_name ?? (alert.batch_id === null ? "Open the board" : `Batch #${alert.batch_id}`);
          const refused = (error_class: "transient" | "permanent"): Delivery => ({ state: "refused", error_class });
          const delivered = await keys?.useStored<AlertDelivery>(secretName, async (token) => {
            let response: Response;
            try {
              response = await publish(token, alert.title, body, tag, alert.path, signal);
            } catch (error) {
              return isReachabilityError(error, "before_send")
                ? { state: "refused", error_class: "transient", beforeSend: true } : { state: "unclear" };
            }
            if (response.ok) {
              const receipt = await readReceipt(response).catch(() => undefined);
              return receipt !== undefined && receiptEvent(receipt, tag) === "match"
                ? { state: "sent", value: undefined } : { state: "unclear" };
            }
            void response.body?.cancel().catch(() => {});
            if (response.status === 429) return { state: "rate_limited", retryAt: retryTime(response, now()) };
            if ([400, 401, 403, 404, 413, 422].includes(response.status)) return refused("permanent");
            return { state: "unclear" };
          }).catch((error: unknown): AlertDelivery => {
            if (error instanceof StoredKeyUnreadable) {
              return { state: "refused", error_class: "permanent", detail: "alert_token_unreadable" };
            }
            throw error;
          });
          return delivered ?? refused("permanent");
        },
        async lookup(key, signal, attempt) {
          const lookupStartedAt = now();
          const found = await keys?.useStored(secretName, (token) => find(token, digest(`${scope}:${key}`), signal))
            .catch(() => undefined);
          if (found?.retryAt !== undefined) return { state: "rate_limited", retryAt: found.retryAt };
          if (found?.found) return { state: "found", value: undefined };
          if (!found?.complete) return { state: "unavailable" };
          if (attempt?.destination === destination) {
            const age = lookupStartedAt - attempt.at;
            const currentAge = now() - attempt.at;
            if (age < 0 || currentAge < 0) return { state: "deferred", reason: "alert_cache_settling", until: attempt.at + CACHE_SETTLE_MS };
            if (found.absent && authoritativeCache && currentAge < CACHE_LOOKUP_WINDOW_MS) {
              if (age < CACHE_SETTLE_MS) return { state: "deferred", reason: "alert_cache_settling", until: attempt.at + CACHE_SETTLE_MS };
              return { state: "not_found" };
            }
          }
          // Other cache misses cannot rule out an in-flight or expired message.
          return { state: "unclear" };
        },
      };
    },
  };
}

export type NtfyChannel = NonNullable<ReturnType<typeof configuredNtfy>>;
