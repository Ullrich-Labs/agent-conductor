import { once } from "node:events";
import { Socket } from "node:net";
import { processGroup } from "./platform.ts";

export const CODEX_LAUNCH_GRANT = "G";

/** The detached verifier and Bubblewrap share a group with no controlling terminal. */
export async function watchCodexLauncher(fd: number): Promise<() => void> {
  if (!Number.isSafeInteger(fd) || fd < 5 || process.pid <= 1 || processGroup(process.pid) !== process.pid) {
    throw new Error("Invalid Codex launcher lifetime channel or process group.");
  }
  const channel = new Socket({ fd, readable: true, writable: false });
  function stop() {
    process.kill(-process.pid, "SIGKILL");
  }
  channel.once("end", stop);
  channel.once("error", stop);
  channel.once("close", stop);
  // The launcher grants startup only after the group has a durable record.
  const [grant] = await once(channel, "data");
  if (!Buffer.isBuffer(grant) || !grant.equals(Buffer.from(CODEX_LAUNCH_GRANT))) {
    channel.destroy();
    throw new Error("Codex worker startup was refused.");
  }
  return () => {
    channel.removeListener("end", stop);
    channel.removeListener("error", stop);
    channel.removeListener("close", stop);
    channel.destroy();
  };
}
