import type { KeyTest } from "../auth/index.ts";
import { checkT3CodeHealth } from "../runtime/index.ts";
import { GitHubTaskSource } from "../task-source/index.ts";

export interface SettingsChecks {
  github: KeyTest;
  project: (repo: string) => KeyTest;
  runtime?: KeyTest;
  server?: (name: string) => KeyTest;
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

export function createSettingsChecks(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): SettingsChecks {
  const runtime = configuredEndpoint(env.APP_T3CODE_HEALTH_URL);
  const server = configuredEndpoint(env.APP_T3CODE_SERVER_HEALTH_URL);
  const github = (repo?: string): KeyTest => (bytes) => new GitHubTaskSource(Buffer.from(bytes).toString(), { fetch: fetcher }).checkAccess(repo);

  function probe(endpoint: URL): KeyTest {
    return async (bytes) => {
      const health = await checkT3CodeHealth({
        async checkHealth() {
          const response = await fetcher(endpoint, {
            redirect: "error",
            headers: { authorization: `Bearer ${Buffer.from(bytes).toString()}` },
            signal: AbortSignal.timeout(10_000),
          });
          await response.body?.cancel();
          return response.ok;
        },
      });
      return health.available;
    };
  }

  return {
    github: github(),
    project: github,
    runtime: runtime && probe(runtime),
    server: server && ((name) => {
      const target = new URL(server);
      target.searchParams.set("server", name);
      return probe(target);
    }),
  };
}
