import type { Server } from "node:http";

export const SHUTDOWN_TIMEOUT_MS = 5_000;

export async function stopServing(server: Server, stopApp: () => Promise<void> | void, timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let appStopped = false;
  const deadline = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      server.closeAllConnections();
      if (appStopped) resolve();
      else reject(new Error("The app exceeded its shutdown deadline."));
    }, timeoutMs);
  });
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();

  let appError: unknown;
  const stopped = Promise.resolve().then(stopApp).then(
    () => { appStopped = true; },
    (error: unknown) => { appError = error; appStopped = true; },
  );
  try {
    await Promise.race([deadline, Promise.all([closed, stopped])]);
    if (appError !== undefined) throw appError;
  } finally {
    clearTimeout(timer);
  }
}
