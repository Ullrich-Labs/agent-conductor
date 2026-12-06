// The screen's stream logic: docs/design/now-screen-data.md section 3.3.
// A small state machine. The transport (fetch and EventSource in the browser, a script in tests)
// reports back by calling the methods below. One stream at a time; anything from an older stream
// is ignored. A reconnect always asks from the last applied seq, with the boot and access of the
// snapshot the state came from.

import { applyOps, UnknownOpError } from "../now/apply.ts";
import type { Ms, NowSnapshot, Op } from "../now/contract.ts";

export const SILENCE_MS = 45_000;
/** How long a reconnect may take before the header says "offline". The only state the screen derives. */
export const OFFLINE_AFTER_MS = 10_000;

export interface StreamParams { boot: string; after: number; access: string }

export interface Transport {
  requestSnapshot(): void;
  openStream(streamNo: number, params: StreamParams): void;
  closeStream(streamNo: number): void;
}

export type View = "loading" | "board" | "sign_in";

export type Connection =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "reconnecting"; since: Ms }
  | { kind: "offline"; since: Ms };

/** What the stream logic needs from a snapshot. The Settings snapshot has the same fields. */
export interface LiveSnapshot { boot: string; seq: number; serverTime: Ms; viewer: { access: string } }

export type LiveMessage<O> =
  | { type: "change"; boot: string; seq: number; at: Ms; ops: O[]; commandId?: string }
  | { type: "beat"; boot: string; seq: number; serverTime: Ms }
  | { type: "reload"; boot: string };

/**
 * The stream logic for any snapshot-and-stream screen. `apply` applies ops and throws UnknownOpError
 * for an op it does not know.
 */
export class LiveClient<S extends LiveSnapshot, O> {
  state: S | null = null;
  view: View = "loading";
  connection: Connection = { kind: "connecting" };
  /** serverTime minus the local clock, from the snapshot and each beat (section 5). */
  clockOffset = 0;
  /**
   * Called after every change of state, view or connection; `ops` when a change message was applied, with the
   * message's `commandId` if it has one.
   */
  onUpdate: (ops: readonly O[] | null, commandId?: string | null) => void = () => {};
  /** Clear local input before rendering a different session or role revision. */
  onAccessChange: () => void = () => {};

  private streamNo = 0;
  private current: number | null = null;
  private lastHeard: Ms = 0;
  private snapshotPending = false;
  private snapshotRetryAt: Ms = 0;
  private readonly transport: Transport;
  private readonly now: () => Ms;
  private readonly apply: (state: S, ops: readonly O[]) => S;

  constructor(transport: Transport, now: () => Ms, apply: (state: S, ops: readonly O[]) => S) {
    this.transport = transport;
    this.now = now;
    this.apply = apply;
  }

  start(): void {
    this.loadSnapshot();
  }

  /** The snapshot request answered. Replaces the whole state and opens a new stream. */
  snapshotArrived(snapshot: S): void {
    if (!this.snapshotPending) return;
    this.snapshotPending = false;
    if (this.state && this.state.viewer.access !== snapshot.viewer.access) this.onAccessChange();
    this.state = snapshot;
    this.view = "board";
    this.clockOffset = snapshot.serverTime - this.now();
    this.openStream();
    this.onUpdate(null);
  }

  /** The snapshot request was refused (401): show the sign-in page. */
  snapshotRefused(): void {
    if (!this.snapshotPending) return;
    this.snapshotPending = false;
    this.signIn();
  }

  /** The snapshot request failed on the network. `tick` retries it. */
  snapshotFailed(): void {
    if (!this.snapshotPending) return;
    this.snapshotPending = false;
    this.snapshotRetryAt = this.now() + 3_000;
    this.markDisconnected();
    this.onUpdate(null);
  }

  streamOpened(streamNo: number): void {
    if (streamNo !== this.current) return;
    this.heard();
    this.onUpdate(null);
  }

  streamMessage(streamNo: number, message: LiveMessage<O>): void {
    if (streamNo !== this.current || this.state === null) return;
    this.heard();
    const state = this.state;
    switch (message.type) {
      case "change": {
        if (message.boot !== state.boot) return this.reload();
        if (message.seq <= state.seq) return this.onUpdate(null);
        if (message.seq > state.seq + 1) return this.reload();
        try {
          this.state = { ...this.apply(state, message.ops), seq: message.seq };
        } catch (error) {
          if (error instanceof UnknownOpError) return this.reload();
          throw error;
        }
        return this.onUpdate(message.ops, typeof message.commandId === "string" ? message.commandId : null);
      }
      case "beat":
        this.clockOffset = message.serverTime - this.now();
        if (message.boot !== state.boot || message.seq > state.seq) return this.reload();
        return this.onUpdate(null);
      case "reload":
        return this.reload();
      default:
        return this.reload();
    }
  }

  /** The transport ended. "server": the server closed it (role change, sign-out, restart) -> reload. */
  streamClosed(streamNo: number, cause: "network" | "server"): void {
    if (streamNo !== this.current) return;
    if (cause === "server") return this.reload();
    this.closeCurrent();
    this.markDisconnected();
    this.openStream();
    this.onUpdate(null);
  }

  /** The stream request was refused (401): show the sign-in page. */
  streamRefused(streamNo: number): void {
    if (streamNo !== this.current) return;
    this.signIn();
  }

  /** Call about once a second: silence detection, offline detection and snapshot retries. */
  tick(): void {
    const now = this.now();
    if (this.view === "sign_in") return;
    if (this.current !== null && now - this.lastHeard >= SILENCE_MS) {
      this.closeCurrent();
      this.markDisconnected();
      this.openStream();
    }
    const c = this.connection;
    if (c.kind === "reconnecting" && now - c.since >= OFFLINE_AFTER_MS) {
      this.connection = { kind: "offline", since: c.since };
      this.onUpdate(null);
    }
    if (this.current === null && !this.snapshotPending && this.connection.kind !== "connecting"
      && now >= this.snapshotRetryAt) {
      this.loadSnapshot();
    }
  }

  /** The current server time, corrected by the clock offset. */
  serverNow(): Ms {
    return this.now() + this.clockOffset;
  }

  private reload(): void {
    this.closeCurrent();
    this.loadSnapshot();
    this.onUpdate(null);
  }

  private loadSnapshot(): void {
    if (this.snapshotPending) return;
    this.snapshotPending = true;
    this.transport.requestSnapshot();
  }

  private openStream(): void {
    if (this.state === null) return;
    this.streamNo += 1;
    this.current = this.streamNo;
    this.lastHeard = this.now();
    this.transport.openStream(this.current, {
      boot: this.state.boot, after: this.state.seq, access: this.state.viewer.access,
    });
  }

  private closeCurrent(): void {
    if (this.current === null) return;
    const no = this.current;
    this.current = null;
    this.transport.closeStream(no);
  }

  private heard(): void {
    this.lastHeard = this.now();
    this.connection = { kind: "live" };
  }

  private markDisconnected(): void {
    if (this.connection.kind === "reconnecting" || this.connection.kind === "offline") return;
    this.connection = { kind: "reconnecting", since: this.now() };
  }

  private signIn(): void {
    this.closeCurrent();
    if (this.state) this.onAccessChange();
    this.state = null;
    this.view = "sign_in";
    this.onUpdate(null);
  }
}

/** The Now screen's stream logic (Now contract section 3.3). */
export class NowClient extends LiveClient<NowSnapshot, Op> {
  constructor(transport: Transport, now: () => Ms) {
    super(transport, now, applyOps);
  }
}
