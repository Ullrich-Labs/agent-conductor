// Browser transport for a LiveClient: the snapshot over fetch, the changes over EventSource.
// Shared by the Now and the Settings screens (contract section 3.3 of each).

import type { LiveClient, LiveMessage, LiveSnapshot, StreamParams, Transport } from "./client.ts";

export interface Endpoints {
  snapshot: string;
  stream: string;
}

export function browserTransport<S extends LiveSnapshot, O>(client: () => LiveClient<S, O>, endpoints: Endpoints): Transport {
  const streams = new Map<number, { source: EventSource | null; timer: ReturnType<typeof setTimeout> | null }>();
  let failures = 0;
  return {
    requestSnapshot() {
      fetch(endpoints.snapshot, { credentials: "same-origin", headers: { accept: "application/json" } })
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
        const cursor = new URLSearchParams({ boot: params.boot, after: String(params.after), access: params.access });
        const source = new EventSource(`${endpoints.stream}?${cursor}`);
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
