import { one, run, type Db } from "./connection.ts";

/** Acquire in the same write transaction as startup recovery. */
export function acquireLoopOwner(db: Db, ownerId: string, now: number, expiresAt: number): boolean {
  return run(db, `UPDATE engine_loop_owner SET owner_id = :ownerId, expires_at = :expiresAt
    WHERE id = 1 AND (owner_id IS NULL OR expires_at <= :now)`, { ownerId, now, expiresAt }) === 1;
}

export function ownsLoop(db: Db, ownerId: string, now: number): boolean {
  return one(db, `SELECT 1 FROM engine_loop_owner
    WHERE id = 1 AND owner_id = :ownerId AND expires_at > :now`, { ownerId, now }) !== undefined;
}

/** The recorded owner may renew after a pause unless another owner has taken the lease. */
export function renewLoopOwner(db: Db, ownerId: string, expiresAt: number): boolean {
  return run(db, `UPDATE engine_loop_owner SET expires_at = :expiresAt
    WHERE id = 1 AND owner_id = :ownerId`, { ownerId, expiresAt }) === 1;
}

export function releaseLoopOwner(db: Db, ownerId: string): void {
  run(db, "UPDATE engine_loop_owner SET owner_id = NULL, expires_at = 0 WHERE id = 1 AND owner_id = :ownerId", { ownerId });
}
