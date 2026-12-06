import { createHash, randomBytes } from "node:crypto";
import { type Db, transaction } from "../db/connection.ts";
import * as data from "../db/auth.ts";
import { hashPassword, validName, validPassword, verifyPassword } from "./password.ts";

export { ROLES, type Role } from "../db/auth.ts";
export const SESSION_MS = 12 * 60 * 60 * 1000;
const WINDOW_MS = 5 * 60 * 1000;
const ACCOUNT_ATTEMPTS = 5;
const TOTAL_ATTEMPTS = 30;
const MAX_HASHES = 2;

export interface Identity {
  userId: number;
  role: data.Role;
  access: string;
}
interface Session extends Identity {
  expiresAt: number;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function permits(role: data.Role, minimum: data.Role): boolean {
  const required = data.ROLES.indexOf(minimum);
  return required >= 0 && data.ROLES.indexOf(role) >= required;
}

/** Call locally with an explicitly supplied password before serving HTTP. */
export async function bootstrapAdmin(db: Db, name: string, password: string, at = Date.now()): Promise<number> {
  if (!validName(name) || !validPassword(password)) throw new Error("Invalid bootstrap credentials.");
  const id = data.createAccount(db, { name, role: "admin", hash: await hashPassword(password) }, at, null);
  if (id === undefined) throw new Error("Bootstrap unavailable.");
  return id;
}

export function createSessions(db: Db, now: () => number) {
  const attempts = new Map<string, number>();
  const listeners = new Set<{ userId: number; check: () => void }>();
  let windowStarted = now();
  let totalAttempts = 0;
  let activeHashes = 0;

  function authenticate(token: string | undefined): Session | undefined {
    if (token === undefined || !/^[\w-]{43}$/.test(token)) return;
    const row = data.findSession(db, digest(token), now());
    if (!row) return;
    return {
      userId: row.user_id,
      role: row.role,
      access: digest(`stream:${token}:${row.role_version}`).toString("base64url"),
      expiresAt: row.expires_at,
    };
  }

  function notify(userId: number): void {
    for (const listener of listeners) if (listener.userId === userId) listener.check();
  }

  async function signIn(name: string, password: string, previousToken: string | undefined) {
    const at = now();
    if (at - windowStarted >= WINDOW_MS) {
      attempts.clear();
      totalAttempts = 0;
      windowStarted = at;
    }
    const count = attempts.get(name) ?? 0;
    if (count >= ACCOUNT_ATTEMPTS || totalAttempts >= TOTAL_ATTEMPTS) {
      return { status: 429, retry: Math.ceil((windowStarted + WINDOW_MS - at) / 1000) } as const;
    }
    if (activeHashes >= MAX_HASHES) return { status: 429, retry: 1 } as const;
    attempts.set(name, count + 1);
    totalAttempts++;
    activeHashes++;
    let account: data.Account | undefined;
    try {
      account = data.findAccount(db, name);
      if (!await verifyPassword(password, account?.password_hash) || !account) return { status: 401 } as const;
    } finally {
      activeHashes--;
    }
    const previous = authenticate(previousToken);
    const sessionToken = randomBytes(32).toString("base64url");
    const created = now();
    transaction(db, () => {
      if (previous && previousToken) data.removeSession(db, digest(previousToken), previous.userId, created);
      data.createSession(db, digest(sessionToken), account.id, created, created + SESSION_MS);
    });
    if (previous) notify(previous.userId);
    return { status: 204, sessionToken } as const;
  }

  function signOut(token: string, userId: number): void {
    data.removeSession(db, digest(token), userId, now());
    notify(userId);
  }

  async function addUser(name: string, password: string, role: data.Role, admin: () => Identity) {
    if (activeHashes >= MAX_HASHES) return { status: 429 } as const;
    activeHashes++;
    let hash: string;
    try {
      hash = await hashPassword(password);
    } finally {
      activeHashes--;
    }
    // The request may have lost its privileges while scrypt ran.
    const actor = admin();
    const id = data.createAccount(db, { name, role, hash }, now(), actor.userId);
    return id === undefined ? { status: 409 } as const : { status: 201, id } as const;
  }

  function setRole(id: number, role: data.Role, actor: Identity) {
    const result = data.changeRole(db, id, role, now(), actor.userId);
    if (result === "changed") notify(id);
    return result;
  }

  function watch(token: string, session: Session, close: () => void): () => void {
    const check = () => {
      if (authenticate(token)?.access !== session.access) close();
    };
    const listener = { userId: session.userId, check };
    listeners.add(listener);
    const timer = setTimeout(close, Math.max(0, session.expiresAt - now())).unref();
    return () => {
      clearTimeout(timer);
      listeners.delete(listener);
    };
  }

  return { authenticate, signIn, signOut, addUser, setRole, watch };
}
