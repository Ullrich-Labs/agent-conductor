import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const EMPTY_HASH = `scrypt-v1:${randomBytes(SALT_BYTES).toString("hex")}:${randomBytes(HASH_BYTES).toString("hex")}`;

export function validName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

/** Existing verifiers can predate the code-point minimum. */
export function validPasswordInput(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024;
}

export function validPassword(value: unknown): value is string {
  return validPasswordInput(value) && Array.from(value).length >= 12;
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, HASH_BYTES, COST, (error, hash) => error ? reject(error) : resolve(hash));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt);
  return `scrypt-v1:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const parts = /^scrypt-v1:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(stored ?? EMPTY_HASH);
  if (!parts) return false;
  const hash = await derive(password, Buffer.from(parts[1], "hex"));
  return timingSafeEqual(hash, Buffer.from(parts[2], "hex")) && stored !== undefined;
}
