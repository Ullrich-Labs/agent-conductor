import { one, run, transaction, type Db } from "./connection.ts";
import { recordAudit } from "./settings.ts";

export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = typeof ROLES[number];

export interface Account {
  id: number;
  name: string;
  role: Role;
  role_version: number;
  password_hash: string;
}

export interface SessionRow {
  user_id: number;
  role: Role;
  role_version: number;
  expires_at: number;
}

export function findAccount(db: Db, name: string): Account | undefined {
  return one<Account>(db, `SELECT id, name, role, role_version, password_hash FROM user
    WHERE name = :name AND password_hash IS NOT NULL`, { name });
}

/** A null actor is reserved for offline first-admin bootstrap. */
export function createAccount(
  db: Db, account: { name: string; role: Role; hash: string }, at: number, by: number | null,
): number | undefined {
  return transaction(db, () => {
    if (by === null && one(db, "SELECT id FROM user WHERE password_hash IS NOT NULL LIMIT 1")) return;
    const row = one<{ id: number }>(db, `INSERT INTO user (name, role, password_hash, created_at)
      VALUES (:name, :role, :hash, :at) ON CONFLICT(name) DO NOTHING RETURNING id`, { ...account, at });
    if (!row) return;
    recordAudit(db, { at, user_id: by, action: "user.create", target: `user:${row.id}`, detail: { role: account.role } });
    return row.id;
  });
}

export function changeRole(db: Db, id: number, role: Role, at: number, by: number): "changed" | "missing" | "conflict" {
  return transaction(db, () => {
    const user = one<{ role: Role }>(db, "SELECT role FROM user WHERE id = :id AND password_hash IS NOT NULL", { id });
    if (!user) return "missing";
    if (user.role === role) return "conflict";
    if (user.role === "admin" && !one(db, `SELECT id FROM user
      WHERE id <> :id AND role = 'admin' AND password_hash IS NOT NULL LIMIT 1`, { id })) return "conflict";
    run(db, "UPDATE user SET role = :role WHERE id = :id", { id, role });
    recordAudit(db, { at, user_id: by, action: "user.role", target: `user:${id}`, detail: { from: user.role, to: role } });
    return "changed";
  });
}

export function findSession(db: Db, hash: Uint8Array, at: number): SessionRow | undefined {
  return one<SessionRow>(db, `SELECT session.user_id, user.role, user.role_version, session.expires_at
    FROM session JOIN user ON user.id = session.user_id
    WHERE session.token_hash = :hash AND session.expires_at > :at AND user.password_hash IS NOT NULL`, { hash, at });
}

export function removeSession(db: Db, hash: Uint8Array, by: number, at: number): void {
  transaction(db, () => {
    if (run(db, "DELETE FROM session WHERE token_hash = :hash AND user_id = :by", { hash, by })) {
      recordAudit(db, { at, user_id: by, action: "session.end", target: `user:${by}` });
    }
  });
}

export function createSession(db: Db, hash: Uint8Array, by: number, at: number, expires: number): void {
  transaction(db, () => {
    run(db, "DELETE FROM session WHERE expires_at <= :at", { at });
    run(db, `INSERT INTO session (token_hash, user_id, created_at, expires_at)
      VALUES (:hash, :by, :at, :expires)`, { hash, by, at, expires });
    recordAudit(db, { at, user_id: by, action: "session.start", target: `user:${by}` });
  });
}
