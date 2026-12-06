// Settings, write-only secret storage, audit and user display names.
// Secrets are write-only from the UI: listSecrets never returns ciphertext or nonce.

import { all, insert, json, one, transaction, type Db } from "./connection.ts";

export interface UserRow {
  id: number;
  name: string;
  created_at: number;
}

export interface SettingRow {
  id: number;
  key: string;
  value: string;
  updated_at: number;
  updated_by: number | null;
  created_at: number;
}

/** What the UI may see of a secret. */
export interface SecretInfo {
  id: number;
  name: string;
  key_version: number;
  updated_at: number;
  updated_by: number | null;
  created_at: number;
}

export interface SecretRow extends SecretInfo {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
}

export interface AuditRow {
  id: number;
  at: number;
  user_id: number | null;
  action: string;
  target: string;
  detail: string | null;
}

export const INSTALLATION_ID_SETTING = "installation_id";

// Users -----------------------------------------------------------------------------------------------------

export function insertUser(db: Db, name: string, at: number): number {
  return insert(db, "INSERT INTO user (name, created_at) VALUES (:name, :at)", { name, at });
}

export function getUser(db: Db, id: number): UserRow | undefined {
  return one<UserRow>(db, "SELECT id, name, created_at FROM user WHERE id = :id", { id });
}

// Settings --------------------------------------------------------------------------------------------------

export function getSetting(db: Db, key: string): SettingRow | undefined {
  return one<SettingRow>(db, "SELECT * FROM setting WHERE key = :key", { key });
}

/** The parsed value of a setting, or undefined when it is not set. */
export function getSettingValue<T>(db: Db, key: string): T | undefined {
  const row = getSetting(db, key);
  return row === undefined ? undefined : (JSON.parse(row.value) as T);
}

export function listSettings(db: Db): SettingRow[] {
  return all<SettingRow>(db, "SELECT * FROM setting ORDER BY key");
}

function auditCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const auditedSettingValues = new Map([
  ["policy.max_attempts", auditCount],
  ["policy.max_nudges", auditCount],
]);

function settingAuditDetail(key: string, value: unknown) {
  const detail = { key, changed: true };
  const approved = auditedSettingValues.get(key)?.(value);
  return approved === undefined ? detail : { ...detail, value: approved };
}

/** Creates or replaces a setting and writes an audit row, in one transaction. */
export function setSetting(db: Db, key: string, value: unknown, at: number, by: number | null): void {
  const detail = settingAuditDetail(key, value);
  transaction(db, () => {
    writeSettingValue(db, key, value, at, by);
    recordAudit(db, { at, user_id: by, action: "setting.set", target: `setting:${key}`, detail });
  });
}

/** Within a settings command that already writes its own audit row. */
export function writeSettingValue(db: Db, key: string, value: unknown, at: number, by: number | null): void {
  if (key === INSTALLATION_ID_SETTING) throw new Error("the installation id is fixed");
  insert(
    db,
    `INSERT INTO setting (key, value, updated_at, updated_by, created_at) VALUES (:key, :value, :at, :by, :at)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
                                     updated_by = excluded.updated_by`,
    { key, value: json(value ?? null), at, by },
  );
}

/** The installation's own id, created by the first migration. Part of every launch key. */
export function getInstallationId(db: Db): string {
  const id = getSettingValue<string>(db, INSTALLATION_ID_SETTING);
  if (typeof id !== "string" || id === "") throw new Error("installation id is missing");
  return id;
}

// Secrets ---------------------------------------------------------------------------------------------------

/** Creates or replaces a secret and writes an audit row without the secret itself. */
export function putSecret(
  db: Db,
  secret: { name: string; ciphertext: Uint8Array; nonce: Uint8Array; key_version: number },
  at: number,
  by: number | null,
): void {
  transaction(db, () => {
    insert(
      db,
      `INSERT INTO secret (name, ciphertext, nonce, key_version, updated_at, updated_by, created_at)
       VALUES (:name, :ciphertext, :nonce, :key_version, :at, :by, :at)
       ON CONFLICT (name) DO UPDATE SET ciphertext = excluded.ciphertext, nonce = excluded.nonce,
         key_version = excluded.key_version, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
         replacement_revision = secret.replacement_revision + 1`,
      { ...secret, at, by },
    );
    recordAudit(db, {
      at,
      user_id: by,
      action: "secret.set",
      target: `secret:${secret.name}`,
      detail: { key_version: secret.key_version },
    });
  });
}

/** Secrets for the UI: names and versions only. */
export function listSecrets(db: Db): SecretInfo[] {
  return all<SecretInfo>(
    db,
    "SELECT id, name, key_version, updated_at, updated_by, created_at FROM secret ORDER BY name",
  );
}

/** The current replacement revision, for deciding whether a check verified the current key. */
export function getSecretRevision(db: Db, name: string): number | undefined {
  return one<{ replacement_revision: number }>(db, "SELECT replacement_revision FROM secret WHERE name = :name", { name })
    ?.replacement_revision;
}

/** The encrypted secret, for the code that decrypts and uses it. Never use this for a UI response. */
export function readSecretForUse(db: Db, name: string): SecretRow | undefined {
  return one<SecretRow>(db, "SELECT * FROM secret WHERE name = :name", { name });
}

// Audit -----------------------------------------------------------------------------------------------------

export function recordAudit(
  db: Db,
  entry: { at: number; user_id: number | null; action: string; target: string; detail?: unknown },
): number {
  return insert(
    db,
    "INSERT INTO audit (at, user_id, action, target, detail) VALUES (:at, :user_id, :action, :target, :detail)",
    { at: entry.at, user_id: entry.user_id, action: entry.action, target: entry.target, detail: json(entry.detail) },
  );
}

/** The newest audit rows first, for the activity log. */
export function listAudit(db: Db, limit = 200): AuditRow[] {
  return all<AuditRow>(db, "SELECT * FROM audit ORDER BY id DESC LIMIT :limit", { limit });
}
