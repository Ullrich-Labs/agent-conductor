import { connect } from "node:net";
import type { Readable } from "node:stream";
import { join } from "node:path";
import { digest } from "./journal.ts";
import { CLI_SSH_REPLY_LIMIT, CLI_SSH_REQUEST_LIMIT } from "../openssh-transport.ts";

export async function readMessage(input: Readable, limit = CLI_SSH_REQUEST_LIMIT): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new Error("Runner message too large.");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

export function controlPath(state: string, reference: string, key: string): string {
  return join(state, digest([reference, key]).slice(0, 24) + ".sock");
}

export async function control(path: string, message: object): Promise<boolean> {
  const socket = connect({ path, allowHalfOpen: true });
  const timeout = setTimeout(() => socket.destroy(), 3_000);
  try {
    socket.end(JSON.stringify(message));
    return await readMessage(socket, CLI_SSH_REPLY_LIMIT) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}
