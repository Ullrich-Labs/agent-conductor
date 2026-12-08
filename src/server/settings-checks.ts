import type { KeyProbe } from "../auth/index.ts";
import { probeT3CodeHealth } from "../runtime/index.ts";
import { GitHubTaskSource } from "../task-source/index.ts";
import type { NtfyChannel } from "./ntfy.ts";
import type { TestOutcome } from "./settings-data.ts";

export interface SettingsChecks {
  github: KeyProbe;
  githubReviewer?: KeyProbe;
  ntfy?: NtfyChannel;
  project: (repo: string) => KeyProbe;
  runtime?: KeyProbe;
  server?: (name: string) => KeyProbe;
  cliServer?: {
    configured(name: string): boolean;
    test(id: number): Promise<TestOutcome>;
  };
  pairing?: {
    scope(id: number): string | undefined;
    identify(id: number): Promise<string | undefined>;
    verify(id: number, expected: string): Promise<boolean>;
  };
}

function configuredEndpoint(value: string | undefined): URL | undefined {
  if (value === undefined) return;
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("Configure an HTTPS or loopback runtime health URL without URL credentials.");
  }
  return url;
}

export function createSettingsChecks(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch, healthFetch = fetcher): SettingsChecks {
  const runtime = configuredEndpoint(env.APP_T3CODE_HEALTH_URL);
  const server = configuredEndpoint(env.APP_T3CODE_SERVER_HEALTH_URL);
  const github = (repo?: string, accountOnly = false): KeyProbe => (bytes) => {
    let source: GitHubTaskSource;
    try {
      source = new GitHubTaskSource(new TextDecoder().decode(bytes), { fetch: fetcher });
    } catch {
      return "credentials_error";
    }
    return source.checkAccess(repo, accountOnly);
  };

  const probe = (endpoint: URL): KeyProbe => (bytes) => probeT3CodeHealth(endpoint, new TextDecoder().decode(bytes), healthFetch);

  return {
    github: github(),
    githubReviewer: github(undefined, true),
    project: github,
    runtime: runtime && probe(runtime),
    server: server && ((name) => {
      const target = new URL(server);
      target.searchParams.set("server", name);
      return probe(target);
    }),
  };
}
