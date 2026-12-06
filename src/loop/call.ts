import type { Clock } from "./ports.ts";

export type PortCall = <T>(call: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export async function callPort<T>(
  clock: Clock, timeoutMs: number, shutdown: AbortSignal, call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  shutdown.throwIfAborted();
  const controller = new AbortController();
  let rejectCall!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { rejectCall = reject; });
  const interrupt = (reason: unknown) => {
    rejectCall(reason);
    controller.abort(reason);
  };
  const stop = () => interrupt(shutdown.reason);
  shutdown.addEventListener("abort", stop, { once: true });
  const cancel = clock.at(clock.now() + timeoutMs, () => interrupt(new Error("Port call timed out")), timeoutMs);
  try {
    // Resolve even when the port ignores abort. The race also observes any late rejection.
    return await Promise.race([interrupted, Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return call(controller.signal);
    })]);
  } finally {
    cancel();
    shutdown.removeEventListener("abort", stop);
  }
}
