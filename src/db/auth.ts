import { all, one, run, transaction, type Db } from "./connection.ts";
import { recordAudit } from "./settings.ts";

export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = typeof ROLES[number];

interface AccountInfo {
  id: number;
  name: string;
  role: Role;
  enabled: number;
}

interface Account extends AccountInfo {
  password_hash: string;
}

export type AccountChange = "changed" | "missing" | "conflict";

export interface SessionRow {
  user_id: number;
  role: Role;
  role_version: number;
  expires_at: number;
}

export function findAccount(db: Db, name: string): Account | undefined {
  return one<Account>(db, `SELECT id, name, role, enabled, password_hash FROM user
    WHERE name = :name AND password_hash IS NOT NULL`, { name });
}

export function getAccount(db: Db, id: number): Account | undefined {
  return one<Account>(db, `SELECT id, name, role, enabled, password_hash FROM user
    WHERE id = :id AND password_hash IS NOT NULL`, { id });
}

export function listAccounts(db: Db) {
  return all<AccountInfo>(db, `SELECT id, name, role, enabled FROM user
    WHERE password_hash IS NOT NULL ORDER BY name`).map((user) => ({ ...user, enabled: Boolean(user.enabled) }));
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

function isLastEnabledAdmin(db: Db, user: AccountInfo): boolean {
  return user.role === "admin" && user.enabled === 1 && !one(db, `SELECT id FROM user
    WHERE id <> :id AND role = 'admin' AND password_hash IS NOT NULL AND enabled = 1 LIMIT 1`, { id: user.id });
}

export function changeRole(db: Db, id: number, role: Role, at: number, by: number): AccountChange {
  return transaction(db, () => {
    const user = getAccount(db, id);
    if (!user) return "missing";
    if (user.role === role || isLastEnabledAdmin(db, user)) return "conflict";
    run(db, "UPDATE user SET role = :role WHERE id = :id", { id, role });
    recordAudit(db, { at, user_id: by, action: "user.role", target: `user:${id}`, detail: { from: user.role, to: role } });
    return "changed";
  });
}

function removeUserSessions(db: Db, id: number, keep?: Uint8Array): void {
  run(db, "DELETE FROM session WHERE user_id = :id AND (:keep IS NULL OR token_hash <> :keep)", { id, keep: keep ?? null });
}

export function setAccountEnabled(db: Db, id: number, enabled: boolean, at: number, by: number): AccountChange {
  return transaction(db, () => {
    const user = getAccount(db, id);
    if (!user) return "missing";
    if (Boolean(user.enabled) === enabled || (!enabled && isLastEnabledAdmin(db, user))) return "conflict";
    run(db, "UPDATE user SET enabled = :enabled WHERE id = :id", { id, enabled: Number(enabled) });
    if (!enabled) removeUserSessions(db, id);
    recordAudit(db, { at, user_id: by, action: "user.enabled", target: `user:${id}`, detail: { enabled } });
    return "changed";
  });
}

export function updatePassword(
  db: Db, id: number, hash: string, at: number, by: number, self?: { previousHash: string; keep: Uint8Array },
): AccountChange {
  return transaction(db, () => {
    const user = getAccount(db, id);
    if (!user) return "missing";
    if (self && (user.enabled !== 1 || user.password_hash !== self.previousHash)) return "conflict";
    run(db, "UPDATE user SET password_hash = :hash WHERE id = :id", { id, hash });
    removeUserSessions(db, id, self?.keep);
    recordAudit(db, { at, user_id: by, action: self ? "user.password.change" : "user.password.reset", target: `user:${id}` });
    return "changed";
  });
}

export function revokeUserSessions(db: Db, id: number, at: number, by: number): AccountChange {
  return transaction(db, () => {
    if (!getAccount(db, id)) return "missing";
    removeUserSessions(db, id);
    recordAudit(db, { at, user_id: by, action: "session.end_all", target: `user:${id}` });
    return "changed";
  });
}

export function findSession(db: Db, hash: Uint8Array, at: number): SessionRow | undefined {
  return one<SessionRow>(db, `SELECT session.user_id, user.role, user.role_version, session.expires_at
    FROM session JOIN user ON user.id = session.user_id
    WHERE session.token_hash = :hash AND session.expires_at > :at
      AND user.password_hash IS NOT NULL AND user.enabled = 1`, { hash, at });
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
