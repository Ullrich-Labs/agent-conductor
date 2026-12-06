// Posts in flight on the Settings screens (docs/design/settings-screen-data.md section 6). Each post
// is keyed by the button or form that sent it and carries a command id; it settles only when a change
// with that same command id arrives. Unrelated live changes to the same object never settle it, and a
// refused post keeps its error until the next post or until its form closes.

import type { Pending } from "./settings-view.ts";

export type PostAnswer =
  | { ok: true }
  | { ok: false; text: string; field?: string | null };

export class PostTracker {
  readonly pending = new Map<string, Pending>();
  /** key -> the command id its post waits for. */
  private readonly waiting = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly prefix: string;
  private readonly onTimeout: () => void;
  private readonly timeoutMs: number;

  /** `prefix` makes the ids unique to this page; `onTimeout` runs when an accepted post's change never came. */
  constructor(prefix: string, onTimeout: () => void = () => {}, timeoutMs = 30_000) {
    this.prefix = prefix;
    this.onTimeout = onTimeout;
    this.timeoutMs = timeoutMs;
  }

  isPending(key: string): boolean {
    return this.pending.get(key)?.state === "pending";
  }

  /** A post starts: returns the command id to send with it. */
  begin(key: string): string {
    this.clear(key);
    // A fresh random id per submission: ids seen on the stream tell nothing about later ones.
    const random = crypto.getRandomValues(new Uint32Array(4));
    const commandId = `${this.prefix}-${[...random].map((n) => n.toString(16)).join("")}`;
    this.pending.set(key, { state: "pending", text: null });
    this.waiting.set(key, commandId);
    // The deadline starts with the post, so a stalled post cannot leave the control pending for ever.
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      if (this.waiting.get(key) !== commandId || !this.isPending(key)) return;
      this.waiting.delete(key);
      this.pending.set(key, { state: "failed", text: "No answer or change has arrived yet." });
      this.onTimeout();
    }, this.timeoutMs));
    return commandId;
  }

  /** The post's HTTP answer. Ignored when a newer post replaced it, or its change already arrived. */
  answered(key: string, commandId: string, answer: PostAnswer): void {
    if (this.waiting.get(key) !== commandId || !this.isPending(key)) return;
    if (answer.ok) return;
    this.waiting.delete(key);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.pending.set(key, { state: "failed", text: answer.text, field: answer.field ?? null });
  }

  /** A failure found before posting (an empty key field). */
  failNow(key: string, text: string, field: string | null = null): void {
    this.clear(key);
    this.pending.set(key, { state: "failed", text, field });
  }

  /** A change message arrived: returns the keys whose own command it carried out (settled and cleared). */
  arrived(commandId: string | null | undefined): string[] {
    if (!commandId) return [];
    const settled: string[] = [];
    for (const [key, id] of [...this.waiting]) {
      if (id !== commandId || !this.isPending(key)) continue;
      this.clear(key);
      settled.push(key);
    }
    return settled;
  }

  /** A new snapshot replaced the state: nothing in flight can be matched any more. */
  dropPending(): void {
    for (const key of [...this.pending.keys()]) if (this.isPending(key)) this.clear(key);
  }

  reset(): void {
    for (const key of this.pending.keys()) this.clear(key);
  }

  clear(key: string): void {
    this.pending.delete(key);
    this.waiting.delete(key);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }
}
