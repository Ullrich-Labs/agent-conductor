import { createHmac, createSecretKey, timingSafeEqual } from "node:crypto";

/** Signs a capability for one purpose and one identity. Use a dedicated 256-bit deployment key. */
export function createScopedTokenSigner(key: Uint8Array, purpose: string) {
  if (key.byteLength !== 32) throw new Error("A scoped token key must be 32 bytes.");
  const signingKey = createSecretKey(key);

  function sign(identity: readonly (string | number)[]): string {
    return createHmac("sha256", signingKey).update(JSON.stringify([purpose, ...identity])).digest("base64url");
  }

  function verifies(identity: readonly (string | number)[], signature: string): boolean {
    if (!/^[\w-]{43}$/.test(signature)) return false;
    return timingSafeEqual(Buffer.from(sign(identity)), Buffer.from(signature));
  }

  return { sign, verifies };
}
