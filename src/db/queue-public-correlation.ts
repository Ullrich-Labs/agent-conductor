import { createHash, randomUUID } from "node:crypto";
import { one, type Db } from "./connection.ts";

type QueueOperation = "enqueue" | "check";
type Correlation = { public_id: string };

function identity(repositoryId: number, operation: QueueOperation, key: string) {
  const intent = createHash("sha256").update(key).digest("hex");
  return { repositoryId, operation, intent };
}

/** Read-only recovery. A missing ID cannot establish absence on GitHub. */
export function readQueuePublicId(db: Db, repositoryId: number, operation: QueueOperation, key: string): string | undefined {
  return one<Correlation>(db, `SELECT public_id FROM queue_public_correlation
    WHERE repository_id = :repositoryId AND operation = :operation AND intent_digest = :intent`,
  identity(repositoryId, operation, key))?.public_id;
}

/** Persist the opaque ID before sending. Conflicting writers reuse the stored ID. */
export function reserveQueuePublicId(db: Db, repositoryId: number, operation: QueueOperation, key: string): string {
  if (db.isTransaction) throw new Error("Queue correlation must be committed before dispatch");
  const existing = readQueuePublicId(db, repositoryId, operation, key);
  if (existing !== undefined) return existing;
  const created = one<Correlation>(db, `INSERT INTO queue_public_correlation
    (repository_id, operation, intent_digest, public_id) VALUES (:repositoryId, :operation, :intent, :id)
    ON CONFLICT (repository_id, operation, intent_digest) DO NOTHING RETURNING public_id`,
  { ...identity(repositoryId, operation, key), id: randomUUID() });
  const id = created?.public_id ?? readQueuePublicId(db, repositoryId, operation, key);
  if (id === undefined) throw new Error("Queue correlation could not be stored");
  return id;
}
