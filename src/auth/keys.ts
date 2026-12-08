import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { CHECK_OUTCOMES, type CheckOutcome } from "../connection-check.ts";
import { getSecretRevision, getUser, listSecrets, putSecret, readSecretForUse, recordAudit, type SecretRow } from "../db/settings.ts";
import { run, transaction, type Db } from "../db/connection.ts";
import type { RequestContext } from "./http.ts";

const TAG_BYTES = 16;
const NONCE_BYTES = 12;

export interface MasterKeys {
  current: number;
  versions: ReadonlyMap<number, Uint8Array>;
}

export type KeyTest = (key: Uint8Array) => boolean | Promise<boolean>;
export type KeyProbe = (key: Uint8Array) => CheckOutcome | Promise<CheckOutcome>;
type KeyTestResult = "passed" | "failed" | "unset" | "unknown" | "busy";

/** The stored credential could not be decrypted and its consumer was never called. */
export class StoredKeyUnreadable extends Error {}

/** Load the versioned master key ring from the startup environment. */
export function loadMasterKeys(env: NodeJS.ProcessEnv = process.env): MasterKeys {
  const current = Number(env.APP_SECRET_KEY_VERSION);
  const invalid = () => new Error("Invalid master key configuration.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.APP_SECRET_KEYS ?? "");
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
  const versions = new Map<number, Buffer>();
  for (const [version, value] of Object.entries(parsed)) {
    const id = Number(version);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== version || typeof value !== "string") throw invalid();
    const material = Buffer.from(value, "base64");
    if (material.length !== 32 || material.toString("base64") !== value) throw invalid();
    versions.set(id, material);
  }
  if (!versions.has(current)) throw invalid();
  return { current, versions };
}

function associatedData(name: string, version: number): Buffer {
  return Buffer.from(JSON.stringify(["secret", name, version]));
}

/** The registry is supplied by the process. Client requests can only select registered key names. */
export function createKeyStore(db: Db, master: MasterKeys, tests: ReadonlyMap<string, KeyTest | KeyProbe | undefined>, now = Date.now) {
  const versions = new Map<number, Buffer>();
  for (const [version, key] of master.versions) {
    if (!Number.isSafeInteger(version) || version < 1 || key.length !== 32) throw new Error("Invalid master key ring.");
    versions.set(version, Buffer.from(key));
  }
  const current = master.current;
  const testing = new Set<string>();
  const configured = versions.get(current);
  if (!configured) throw new Error("Missing current master key.");
  const activeKey = configured;

  function encrypt(name: string, plaintext: Uint8Array) {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", activeKey, nonce);
    cipher.setAAD(associatedData(name, current));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    const key_version = current;
    return { name, ciphertext, nonce, key_version };
  }

  function decrypt(row: SecretRow): Buffer {
    const material = versions.get(row.key_version);
    if (!material || row.nonce.length !== NONCE_BYTES || row.ciphertext.length <= TAG_BYTES) throw new Error("Key unavailable.");
    const ciphertext = Buffer.from(row.ciphertext);
    const decipher = createDecipheriv("aes-256-gcm", material, row.nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(row.name, row.key_version));
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    const plaintext = decipher.update(ciphertext.subarray(0, -TAG_BYTES));
    try {
      decipher.final();
      return Buffer.from(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  /** Consume the credential bytes synchronously when starting a request. */
  async function useStored<T>(name: string, use: (value: Uint8Array) => Promise<T>): Promise<T | undefined> {
    if (!tests.has(name)) return;
    const row = readSecretForUse(db, name);
    if (row === undefined) return;
    let plaintext: Buffer;
    try {
      plaintext = decrypt(row);
    } catch {
      throw new StoredKeyUnreadable("Key unavailable.");
    }
    try {
      return use(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  /** Internal consumer for a previously authorized, durable Settings test request. */
  async function testStored(name: string, test: KeyTest | KeyProbe | undefined, revision?: number):
  Promise<KeyTestResult | CheckOutcome | "superseded"> {
    if (!tests.has(name) || !test) return "unknown";
    const row = readSecretForUse(db, name);
    if (!row) return "unset";
    if (revision !== undefined && getSecretRevision(db, name) !== revision) return "superseded";
    if (testing.has(name)) return "busy";
    testing.add(name);
    let plaintext: Buffer | undefined;
    try {
      plaintext = decrypt(row);
      const result = await test(plaintext);
      if (result === true) return "passed";
      return CHECK_OUTCOMES.find((outcome) => outcome === result) ?? "failed";
    } catch {
      // Provider errors and results may contain credentials. Only the status is exposed.
      return "failed";
    } finally {
      plaintext?.fill(0);
      testing.delete(name);
    }
  }

  return {
    useStored,
    /** Only metadata goes to the Settings snapshot or stream. */
    list(context: RequestContext) {
      context.require("viewer");
      const rows = new Map(listSecrets(db).map((row) => [row.name, row]));
      return [...tests.keys()].map((name) => {
        const row = rows.get(name);
        return {
          name, set: row !== undefined, updatedAt: row?.updated_at ?? null,
          updatedBy: row?.updated_by == null ? null : getUser(db, row.updated_by)?.name ?? null,
        };
      });
    },

    replace(context: RequestContext, name: string, value: unknown): "stored" | "unknown" | "invalid" {
      const actor = context.require("admin");
      if (!tests.has(name)) return "unknown";
      if (typeof value !== "string" || !value.length || [...value].length > 4000 || /[\r\n\u2028\u2029]/u.test(value)) return "invalid";
      const plaintext = Buffer.from(value);
      try {
        putSecret(db, encrypt(name, plaintext), now(), actor.userId);
      } finally {
        plaintext.fill(0);
      }
      return "stored";
    },

    testStored,

    async test(context: RequestContext, name: string): Promise<KeyTestResult> {
      context.require("operator");
      const result = await testStored(name, tests.get(name));
      if (result === "passed" || result === "unset" || result === "unknown" || result === "busy") return result;
      return "failed";
    },

    /** Offline maintenance. Preserve who last replaced the key and when, and audit each re-encryption. */
    rotate(): number {
      return transaction(db, () => {
        let count = 0;
        for (const info of listSecrets(db)) {
          if (info.key_version === current) continue;
          const plaintext = decrypt(readSecretForUse(db, info.name)!);
          try {
            const { ciphertext, nonce, key_version } = encrypt(info.name, plaintext);
            run(db, "UPDATE secret SET ciphertext = :ciphertext, nonce = :nonce, key_version = :key_version WHERE id = :id",
              { ciphertext, nonce, key_version, id: info.id });
            recordAudit(db, { at: now(), user_id: null, action: "secret.rotate", target: `secret:${info.name}`, detail: { key_version } });
            count++;
          } finally {
            plaintext.fill(0);
          }
        }
        return count;
      });
    },
  };
}
