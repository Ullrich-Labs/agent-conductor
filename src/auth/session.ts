import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type Db, transaction } from "../db/connection.ts";
import * as data from "../db/auth.ts";
import { hashPassword, validName, validPassword, verifyPassword } from "./password.ts";

export { ROLES, type Role } from "../db/auth.ts";
export const SESSION_MS = 12 * 60 * 60 * 1000;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const FIRST_FAILURE_DELAY_MS = 125;
const MAX_FAILURE_DELAY_MS = 4_000;
const MAX_HASHES = 2;
const MAX_QUEUED_HASHES = 64;
const HASH_QUEUE_WAIT_MS = 30_000;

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

export function createSessions(db: Db, now: () => number, wait: (ms: number) => Promise<void> = delay) {
  const listeners = new Set<{ userId: number; check: () => void }>();
  const addressDelays = new Map<string, number>();
  const loginDelays = new Map<string, number>();
  let windowStarted = now();
  let activeHashes = 0;
  const waitingHashes: (() => void)[] = [];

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

  function waitForHashSlot(): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = waitingHashes.indexOf(admit);
        if (index === -1) return;
        waitingHashes.splice(index, 1);
        resolve(false);
      }, HASH_QUEUE_WAIT_MS);
      function admit() {
        clearTimeout(timer);
        resolve(true);
      }
      waitingHashes.push(admit);
    });
  }

  async function usingHashSlot<T>(work: () => Promise<T>, enqueue = false): Promise<T | undefined> {
    if (activeHashes < MAX_HASHES) {
      activeHashes++;
    } else {
      if (!enqueue || waitingHashes.length >= MAX_QUEUED_HASHES || !await waitForHashSlot()) return;
    }
    try {
      return await work();
    } finally {
      const next = waitingHashes.shift();
      if (next) next(); // Transfer the reserved slot before new work can take it.
      else activeHashes--;
    }
  }

  async function delayFailure(address: string, name: string | undefined): Promise<void> {
    const at = now();
    if (at - windowStarted >= FAILURE_WINDOW_MS) {
      addressDelays.clear();
      loginDelays.clear();
      windowStarted = at;
    }
    const addressDelay = increaseDelay(addressDelays, address);
    const loginDelay = name === undefined ? 0 : increaseDelay(loginDelays, name);
    await wait(Math.max(addressDelay, loginDelay));
  }

  function increaseDelay(delays: Map<string, number>, key: string): number {
    const ms = Math.min((delays.get(key) ?? FIRST_FAILURE_DELAY_MS / 2) * 2, MAX_FAILURE_DELAY_MS);
    delays.set(key, ms);
    return ms;
  }

  async function signIn(name: string | undefined, password: string | undefined, address: string, previousToken: string | undefined) {
    const account = await usingHashSlot(async () => {
      const candidate = name === undefined ? undefined : data.findAccount(db, name);
      const stored = password !== undefined && candidate?.enabled === 1 ? candidate.password_hash : undefined;
      const verified = await verifyPassword(password ?? "", stored);
      return verified && candidate ? candidate : null;
    }, true);
    if (account === undefined) return { status: 429, retry: 1 } as const;
    if (account === null) {
      await delayFailure(address, name);
      return { status: 401 } as const;
    }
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
    if (!signedIn) {
      await delayFailure(address, name);
      return { status: 401 } as const;
    }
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
