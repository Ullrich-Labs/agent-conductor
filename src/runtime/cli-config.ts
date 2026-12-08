import { isIP } from "node:net";
import { isAbsolute } from "node:path/posix";

export interface CliProfile {
  readonly provider: "claude" | "codex";
  readonly model: string;
  readonly effort: string;
}

export interface CliHost {
  readonly name: string;
  readonly host: string;
  readonly user: string;
  readonly port: number;
  readonly knownHosts: string;
  readonly identity: string;
  readonly profile: CliProfile;
  readonly projects: Readonly<Record<string, string>>;
}

export const CLI_ID = /^[a-f0-9]{64}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
const USER = /^[a-z_][a-z0-9_.-]{0,63}$/i;
const PROJECT = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/i;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const EFFORT = { claude: ["low", "medium", "high", "xhigh", "max"], codex: ["minimal", "low", "medium", "high", "xhigh"] };

export function cliRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as Record<string, unknown>;
}

function hasOnly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function invalid(): never {
  throw new Error("Invalid CLI runtime inventory.");
}

export function cliProfile(value: unknown): CliProfile | undefined {
  const profile = cliRecord(value);
  if (profile === undefined) return;
  const { provider, model, effort } = profile;
  if ((provider !== "claude" && provider !== "codex") || typeof model !== "string" || !MODEL.test(model) ||
      typeof effort !== "string" || !EFFORT[provider].includes(effort)) return;
  return { provider, model, effort };
}

function parseProjects(value: unknown): CliHost["projects"] {
  const projects = cliRecord(value);
  if (!projects) invalid();
  const entries = Object.entries(projects).map(([repo, path]) => [repo.toLowerCase(), path] as const);
  if (entries.length < 1 || entries.length > 8 || entries.some(([repo, path]) =>
    !PROJECT.test(repo) || !privatePath(path)) || new Set(entries.map(([repo]) => repo)).size !== entries.length) invalid();
  return Object.freeze(Object.fromEntries(entries) as Record<string, string>);
}

function privatePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && Buffer.byteLength(value) <= 4096 && !/\p{Cc}/u.test(value);
}

function parseHost(value: unknown): CliHost {
  const entry = cliRecord(value);
  if (!entry || !hasOnly(entry, ["name", "host", "user", "port", "knownHosts", "identity", "profile", "projects"])) invalid();
  const { name, host, user, port = 22, knownHosts, identity } = entry;
  if (typeof name !== "string" || name.length < 1 || name.length > 80 || name.trim() !== name || /\p{Cc}/u.test(name) ||
      typeof host !== "string" || (isIP(host) === 0 && !HOST.test(host)) || typeof user !== "string" || !USER.test(user) ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !privatePath(knownHosts) || typeof identity !== "string" || !CLI_ID.test(identity)) invalid();
  const profile = cliRecord(entry.profile);
  const settings = cliProfile(profile);
  if (!profile || !settings || !hasOnly(profile, ["provider", "model", "effort"])) invalid();
  return Object.freeze({ name, host, user, port, knownHosts, identity, profile: Object.freeze(settings),
    projects: parseProjects(entry.projects) });
}

export function parseCliInventory(value: unknown): readonly CliHost[] {
  const inventory = cliRecord(value);
  const entries = inventory?.hosts;
  if (!inventory || !hasOnly(inventory, ["hosts"]) || !Array.isArray(entries) || entries.length < 1 || entries.length > 8) invalid();
  const hosts = Array.from(entries, parseHost);
  const endpoints = hosts.map(({ host, user, port }) => JSON.stringify([host.toLowerCase(), port, user]));
  if (new Set(hosts.map((host) => host.name)).size !== hosts.length ||
      new Set(hosts.map((host) => host.identity)).size !== hosts.length ||
      new Set(endpoints).size !== hosts.length) invalid();
  return hosts;
}
