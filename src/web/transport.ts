// Browser transport for a LiveClient: the snapshot over fetch, the changes over EventSource.
// Shared by the Now and the Settings screens (contract section 3.3 of each).

import type { LiveClient, LiveMessage, LiveSnapshot, StreamParams, Transport } from "./client.ts";

export interface Endpoints {
  snapshot: string;
  stream: string;
  /** Builds a same-origin URL with query parameters (and the sample scenario, in sample mode). */
  url: (path: string, params?: Record<string, string>) => string;
}

export function browserTransport<S extends LiveSnapshot, O>(client: () => LiveClient<S, O>, endpoints: Endpoints): Transport {
  const streams = new Map<number, { source: EventSource | null; timer: ReturnType<typeof setTimeout> | null }>();
  let failures = 0;
  return {
    requestSnapshot() {
      fetch(endpoints.url(endpoints.snapshot), { credentials: "same-origin", headers: { accept: "application/json" } })
        .then(async (response) => {
          if (response.status === 401) return client().snapshotRefused();
          if (!response.ok) return client().snapshotFailed();
          client().snapshotArrived(await response.json() as S);
        })
        .catch(() => client().snapshotFailed());
    },
    openStream(no: number, params: StreamParams) {
      const entry: { source: EventSource | null; timer: ReturnType<typeof setTimeout> | null } = { source: null, timer: null };
      streams.set(no, entry);
      const connect = () => {
        entry.timer = null;
        const source = new EventSource(endpoints.url(endpoints.stream, {
          boot: params.boot, after: String(params.after), access: params.access,
        }));
        entry.source = source;
        source.onopen = () => { failures = 0; client().streamOpened(no); };
        source.onmessage = (event) => {
          let message: LiveMessage<O>;
          try { message = JSON.parse(event.data as string) as LiveMessage<O>; } catch { return; }
          client().streamMessage(no, message);
        };
        source.onerror = () => {
          // CLOSED: the request failed (refused or an error status). The reload that follows asks for the
          // snapshot; a 401 there shows the sign-in page. CONNECTING: the connection dropped; reconnect
          // ourselves from the last applied seq instead of letting EventSource reuse the old cursor.
          const refused = source.readyState === EventSource.CLOSED;
          source.close();
          streams.delete(no);
          if (refused) {
            client().streamClosed(no, "server");
          } else {
            failures += 1;
            client().streamClosed(no, "network");
          }
        };
      };
      // Back off on repeated network failures; the first connection is immediate.
      const delay = failures === 0 ? 0 : Math.min(15_000, 500 * 2 ** failures);
      if (delay === 0) connect(); else entry.timer = setTimeout(connect, delay);
    },
    closeStream(no: number) {
      const entry = streams.get(no);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      entry.source?.close();
      streams.delete(no);
    },
  };
}

/** Sample mode: the page's scenario list and the scenario asked for in the address. */
export function sampleMode(): { scenario: string; scenarios: string[] } | null {
  const list = document.querySelector(`meta[name="app-sample-scenarios"]`)?.getAttribute("content");
  if (!list) return null;
  const scenarios = list.split(",");
  const asked = new URLSearchParams(location.search).get("scenario");
  return { scenario: asked && scenarios.includes(asked) ? asked : scenarios[0], scenarios };
}

export function urlBuilder(sample: { scenario: string } | null) {
  return (path: string, params: Record<string, string> = {}): string => {
    const url = new URL(path, location.origin);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (sample) url.searchParams.set("scenario", sample.scenario);
    return url.pathname + url.search;
  };
}
