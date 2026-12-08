import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest } from "./journal.ts";
import { checkStateMounts } from "./platform.ts";

export const NATIVE_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export interface NativeTurn {
  readonly reference: string;
  readonly key: string;
}
export interface NativeStore {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly session: string;
  readonly history: string;
  readonly contents: string;
}

function privateDirectory(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) !== 0n ||
      realpathSync(path) !== path) throw new Error("Unsafe native store directory.");
  return stat;
}

function storeSlot(state: string, turn: NativeTurn, create = false): string {
  privateDirectory(state);
  checkStateMounts(state);
  // A separate runner root inside an existing state could land in a worker's checkout, scratch or relay mount.
  for (let parent = dirname(state); parent !== state; parent = dirname(parent)) {
    if (existsSync(join(parent, "journal.db"))) throw new Error("Native store root overlaps another runner state.");
    if (parent === dirname(parent)) break;
  }
  const root = join(state, "native-codex");
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  privateDirectory(root);
  const slot = join(root, digest([turn.reference, turn.key]));
  if (create) mkdirSync(slot, { mode: 0o700 });
  privateDirectory(slot);
  return slot;
}

export function reserveNativeStore(state: string, turn: NativeTurn): string {
  return storeSlot(state, turn, true);
}

export function nativeHistory(history: string, session: string): boolean {
  return NATIVE_UUID.test(session) && history.length <= 160 &&
    /^sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[\dTZ:-]+-[0-9a-f-]{36}\.jsonl$/.test(history) &&
    history.endsWith("-" + session + ".jsonl");
}

function historyBytes(path: string, history: string, session: string, sealed: boolean): Buffer {
  if (!nativeHistory(history, session)) throw new Error("Invalid native session history.");
  const parts = history.split("/");
  let parent = path;
  for (const [index, part] of parts.entries()) {
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (sealed && (stat.mode & 0o077) !== 0)) {
      throw new Error("Unsafe native history directory.");
    }
    if (sealed) {
      const names = readdirSync(parent).sort();
      const expected = index === 0 ? ["config.toml", "sessions"] : [part];
      if (names.length !== expected.length || !expected.every((name, index) => names[index] === name)) {
        throw new Error("Unexpected native store contents.");
      }
    }
    parent = join(parent, part);
  }
  const file = lstatSync(parent);
  if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 ||
      (sealed && (file.mode & 0o777) !== 0o400) || !file.size || file.size > 8 * 1024 * 1024) {
    throw new Error("Unsafe native session history.");
  }
  return readFileSync(parent);
}

export function nativeStoreStamp(path: string, history: string, session: string): NativeStore {
  const { dev, ino } = privateDirectory(path);
  const contents = contentStamp(history, historyBytes(path, history, session, true));
  const config = lstatSync(join(path, "config.toml"));
  if (!config.isFile() || config.uid !== process.getuid?.() || config.nlink !== 1 ||
      (config.mode & 0o777) !== 0o444 || config.size !== 0) throw new Error("Unsafe native config mount point.");
  return { path, device: String(dev), inode: String(ino), contents, session, history };
}

function contentStamp(history: string, bytes: Buffer): string {
  return digest({ "config.toml": "", [history]: bytes.toString("base64") });
}

export function sameNativeStore(store: NativeStore, current: NativeStore): boolean {
  return store.path === current.path && store.device === current.device && store.inode === current.inode &&
    store.session === current.session && store.history === current.history && store.contents === current.contents;
}

function writeHistory(path: string, history: string, bytes: Buffer, mode: number): void {
  const file = join(path, history);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes, { flag: "wx", mode });
}

/** Retain just the selected rollout and the empty mount point for separately sealed config. */
export function recordNativeStore(slot: string, turn: NativeTurn, source: string, history: string, session: string): NativeStore {
  const bytes = historyBytes(source, history, session, false);
  const path = join(slot, "home");
  mkdirSync(path, { mode: 0o700 });
  writeHistory(path, history, bytes, 0o400);
  const config = join(path, "config.toml");
  writeFileSync(config, "", { flag: "wx", mode: 0o444 });
  chmodSync(config, 0o444);
  const store = nativeStoreStamp(path, history, session);
  writeFileSync(join(slot, "provision.json"), JSON.stringify({ reference: turn.reference, key: turn.key, store }),
    { flag: "wx", mode: 0o400 });
  return store;
}

export function readNativeStore(state: string, turn: NativeTurn, session: string): NativeStore {
  const slot = storeSlot(state, turn);
  const path = join(slot, "provision.json");
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 ||
      (file.mode & 0o777) !== 0o400 || file.size > 8192) throw new Error("Unsafe native provisioning record.");
  const record = JSON.parse(readFileSync(path, "utf8")) as { reference: string; key: string; store: NativeStore };
  if (record.reference !== turn.reference || record.key !== turn.key || record.store.session !== session ||
      record.store.path !== join(slot, "home")) throw new Error("Invalid native provisioning record.");
  const store = nativeStoreStamp(record.store.path, record.store.history, session);
  if (!sameNativeStore(record.store, store)) throw new Error("Native session changed after provisioning.");
  return store;
}

export function copyNativeHistory(store: NativeStore, directory: string): void {
  const bytes = historyBytes(store.path, store.history, store.session, true);
  if (contentStamp(store.history, bytes) !== store.contents) throw new Error("Native history changed before verification.");
  writeHistory(directory, store.history, bytes, 0o600);
}
