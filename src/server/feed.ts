import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { RequestContext, Role } from "../auth/index.ts";

const REPLAY_LIMIT = 500;
const BEAT_MS = 15_000;

interface Change<O> {
  type: "change";
  boot: string;
  seq: number;
  at: number;
  ops: O[];
  commandId?: string;
}

type Beat = { type: "beat"; boot: string; seq: number; serverTime: number };
type Reload = { type: "reload"; boot: string };
type Cursor = { boot: string | null; after: string | null };
type Listener<O> = { send: (message: Change<O> | Beat) => void; end: () => void };

export function createFeed<Stored, Wire>(personalize: (ops: readonly Stored[], role: Role) => Wire[]) {
  const boot = randomUUID();
  let seq = 0;
  const ring: Change<Stored>[] = [];
  const listeners = new Set<Listener<Stored>>();

  function prepare(ops: Stored[], at: number, commandId?: string): Change<Stored> | undefined {
    if (ops.length === 0) return;
    return { type: "change", boot, seq: seq + 1, at, ops, ...(commandId === undefined ? {} : { commandId }) };
  }

  function commit(change: Change<Stored> | undefined): (() => void) | undefined {
    if (!change) return;
    seq = change.seq;
    ring.push(change);
    if (ring.length > REPLAY_LIMIT) ring.shift();
    return () => { for (const listener of listeners) listener.send(change); };
  }

  function stream(context: RequestContext, res: ServerResponse, cursor: Cursor): void {
    const writer = context.openStream(boot);
    if (!writer) return;
    const write = writer;
    const from = cursor.after !== null && /^(0|[1-9][0-9]*)$/.test(cursor.after) ? Number(cursor.after) : NaN;
    if (cursor.boot !== boot || !Number.isSafeInteger(from) || from > seq || from + 1 < (ring[0]?.seq ?? 1)) {
      const message: Reload = { type: "reload", boot };
      write(message);
      res.end();
      return;
    }

    let sent = from;
    let closed = false;
    const queue: Change<Stored>[] = [];
    const listener: Listener<Stored> = { send, end };
    function cleanup() {
      closed = true;
      listeners.delete(listener);
      res.off("drain", flush);
      queue.length = 0;
    }
    function end() {
      cleanup();
      res.end();
    }
    function flush() {
      try {
        while (!closed && !res.writableNeedDrain && queue.length > 0) {
          const message = queue.shift()!;
          if (message.seq <= sent) continue;
          if (!write({ ...message, ops: personalize(message.ops, context.viewer.role) })) return end();
          sent = message.seq;
        }
      } catch {
        cleanup();
        res.destroy();
      }
    }
    function send(message: Change<Stored> | Beat) {
      if (closed) return;
      if (message.type === "beat") {
        if (!res.writableNeedDrain && !queue.length) {
          try {
            if (!write(message)) end();
          } catch {
            cleanup();
            res.destroy();
          }
        }
        return;
      }
      if (queue.length >= REPLAY_LIMIT) {
        cleanup();
        res.destroy();
        return;
      }
      queue.push(message);
      flush();
    }

    // Subscription and replay capture happen in the same turn as commits. A socket that
    // applies backpressure leaves the remaining replay ahead of live writes in its queue.
    listeners.add(listener);
    queue.push(...ring.filter((message) => message.seq > from));
    res.once("close", cleanup);
    res.on("drain", flush);
    flush();
  }

  return {
    position: () => ({ boot, seq }), prepare, commit, stream,
    beat(serverTime: number) {
      const message: Beat = { type: "beat", boot, seq, serverTime };
      for (const listener of listeners) listener.send(message);
    },
    close() {
      for (const listener of listeners) listener.end();
    },
  };
}

export { BEAT_MS };
