import { createHash, randomBytes } from "node:crypto";
import { type Db, transaction } from "../db/connection.ts";
import * as data from "../db/auth.ts";
import { hashPassword, validName, validPassword, verifyPassword } from "./password.ts";

export { ROLES, type Role } from "../db/auth.ts";
export const SESSION_MS = 12 * 60 * 60 * 1000;
const WINDOW_MS = 5 * 60 * 1000;
const CLIENT_LOGIN_FAILURES = 5;
const UNKNOWN_LOGIN_FAILURES = 30;
const MAX_HASHES = 2;

interface FailureBudget {
  failures: number;
  pending: number;
}

function signInWindow(started: number) {
  return {
    started,
    pairs: new Map<string, FailureBudget>(),
    unknown: { failures: 0, pending: 0 },
  };
}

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
  const listeners = new Set<{ userId: number; check: () => void }>();
  let window = signInWindow(now());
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

  async function usingHashSlot<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (activeHashes >= MAX_HASHES) return;
    activeHashes++;
    try {
      return await work();
    } finally {
      activeHashes--;
    }
  }

  async function signIn(name: string, password: string, address: string, previousToken: string | undefined) {
    const at = now();
    if (at - window.started >= WINDOW_MS) window = signInWindow(at);
    const currentWindow = window;
    const account = data.findAccount(db, name);
    const pair = `${address}|${name}`;
    const budget = currentWindow.pairs.get(pair) ?? { failures: 0, pending: 0 };
    const unknown = account ? undefined : currentWindow.unknown;
    if (budget.failures + budget.pending >= CLIENT_LOGIN_FAILURES ||
      (unknown && unknown.failures + unknown.pending >= UNKNOWN_LOGIN_FAILURES)) {
      return { status: 429, retry: Math.ceil((currentWindow.started + WINDOW_MS - at) / 1000) } as const;
    }
    const valid = await usingHashSlot(async () => {
      currentWindow.pairs.set(pair, budget);
      budget.pending++;
      if (unknown) unknown.pending++;
      try {
        const verified = await verifyPassword(password, account?.enabled === 1 ? account.password_hash : undefined);
        if (!verified) {
          budget.failures++;
          if (unknown) unknown.failures++;
        }
        return verified;
      } finally {
        budget.pending--;
        if (unknown) unknown.pending--;
        if (!budget.failures && !budget.pending) currentWindow.pairs.delete(pair);
      }
    });
    if (valid === undefined) return { status: 429, retry: 1 } as const;
    if (!valid || !account) return { status: 401 } as const;
    const previous = authenticate(previousToken);
    const sessionToken = randomBytes(32).toString("base64url");
    const created = now();
    const signedIn = transaction(db, () => {
      const current = data.getAccount(db, account.id);
      if (current?.enabled !== 1 || current.password_hash !== account.password_hash) return false;
      if (previous && previousToken) data.removeSession(db, digest(previousToken), previous.userId, created);
      data.createSession(db, digest(sessionToken), account.id, created, created + SESSION_MS);
      return true;
    });
    if (!signedIn) return { status: 401 } as const;
    if (previous) notify(previous.userId);
    return { status: 204, sessionToken } as const;
  }

  function signOut(token: string, userId: number): void {
    data.removeSession(db, digest(token), userId, now());
    notify(userId);
  }

  async function addUser(name: string, password: string, role: data.Role, admin: () => Identity) {
    const hash = await usingHashSlot(() => hashPassword(password));
    if (hash === undefined) return { status: 429 } as const;
    // The request may have lost its privileges while scrypt ran.
    const actor = admin();
    const id = data.createAccount(db, { name, role, hash }, now(), actor.userId);
    return id === undefined ? { status: 409 } as const : { status: 201, id } as const;
  }

  function notifyChange(id: number, result: data.AccountChange) {
    if (result === "changed") notify(id);
    return result;
  }

  function setRole(id: number, role: data.Role, actor: Identity) {
    return notifyChange(id, data.changeRole(db, id, role, now(), actor.userId));
  }

  function setEnabled(id: number, enabled: boolean, actor: Identity) {
    return notifyChange(id, data.setAccountEnabled(db, id, enabled, now(), actor.userId));
  }

  function signOutEverywhere(id: number, actor: Identity) {
    return notifyChange(id, data.revokeUserSessions(db, id, now(), actor.userId));
  }

  async function changePassword(token: string, oldPassword: string, password: string, viewer: () => Identity) {
    const { userId } = viewer();
    const account = data.getAccount(db, userId);
    if (!account) return "missing";
    const hash = await usingHashSlot(async () => {
      if (!await verifyPassword(oldPassword, account.password_hash)) return null;
      return hashPassword(password);
    });
    if (hash === undefined) return "busy";
    if (hash === null) return "wrong-password";
    viewer();
    return notifyChange(userId, data.updatePassword(db, userId, hash, now(), userId, {
      previousHash: account.password_hash, keep: digest(token),
    }));
  }

  async function resetPassword(id: number, password: string, admin: () => Identity) {
    const hash = await usingHashSlot(() => hashPassword(password));
    if (hash === undefined) return "busy";
    const actor = admin();
    return notifyChange(id, data.updatePassword(db, id, hash, now(), actor.userId));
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

  return { authenticate, signIn, signOut, addUser, setRole, setEnabled, signOutEverywhere, changePassword, resetPassword, watch };
}
