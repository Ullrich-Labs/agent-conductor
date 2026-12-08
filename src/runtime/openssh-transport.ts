import { spawn, spawnSync } from "node:child_process";
import { cliRecord } from "./cli-config.ts";
import type { CliSshTransport } from "./cli-ssh.ts";

export const CLI_SSH_RUNNER = "app-cli-runner";
export const CLI_SSH_REQUEST_LIMIT = 1024 * 1024;
export const CLI_SSH_REPLY_LIMIT = 64 * 1024;

function exchangeFailed(): Error {
  return new Error("The SSH runner exchange could not be confirmed.");
}

export class CliSshConfigurationError extends Error {
  constructor(deadlineWrapper: string) {
    super(`The deadline wrapper ${deadlineWrapper} is missing or not coreutils-compatible. A compatible wrapper is required on this host.`);
    this.name = "CliSshConfigurationError";
  }
}

function processEnvironment(): NodeJS.ProcessEnv {
  return { PATH: "/usr/bin:/bin", HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, LANG: "C" };
}

export function createCliSshTransport(ssh = "/usr/bin/ssh", deadlineWrapper = "/usr/bin/timeout"): CliSshTransport {
  const probe = spawnSync(deadlineWrapper, ["--foreground", "--kill-after=1s", "1s", "/bin/true"], {
    stdio: "ignore", timeout: 2_000, killSignal: "SIGKILL", env: processEnvironment(),
  });
  if (probe.error || probe.status !== 0) throw new CliSshConfigurationError(deadlineWrapper);

  const shutdown = new AbortController();
  const pending = new Set<Promise<void>>();
  return {
    async exchange(host, request, reporting, signal) {
      const active = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
      if (active.aborted || (reporting !== undefined) !== (request.operation === "enable-relay")) throw exchangeFailed();
      // OpenSSH expands percent tokens and environment variables inside the known-hosts path.
      // Keep this option to one literal filename, including paths containing spaces.
      if (/["\\]/.test(host.knownHosts) || host.knownHosts.includes("${")) throw exchangeFailed();
      const knownHosts = host.knownHosts.replaceAll("%", "%%");
      const args = [
        "-F", "none", "-T", "-p", String(host.port),
        "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile="${knownHosts}"`, "-o", "GlobalKnownHostsFile=none",
        "-o", "VerifyHostKeyDNS=no", "-o", "UpdateHostKeys=no",
        "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
        "--", `${host.user}@${host.host}`, CLI_SSH_RUNNER,
      ];
      const input = JSON.stringify({ identity: host.identity, request, reporting });
      if (Buffer.byteLength(input) > CLI_SSH_REQUEST_LIMIT) throw exchangeFailed();

      const deadline = request.operation === "health" ? "5s" : "10s";
      // The watchdog stays alive if the app exits. It reaps SSH after a deadline
      // or after forwarding a shutdown signal and escalating if necessary.
      const child = spawn(deadlineWrapper, ["--foreground", "--signal=KILL", "--kill-after=1s", deadline, ssh, ...args], {
        detached: true, shell: false, env: processEnvironment(),
      });
      const exchange = new Promise<unknown>((resolve, reject) => {
        let failed = false;
        function stop() {
          if (failed) return;
          failed = true;
          child.kill("SIGTERM");
        }
        const reply: Buffer[] = [];
        let replyBytes = 0;
        let stderrBytes = 0;
        child.stdout.on("data", (chunk: Buffer) => {
          replyBytes += chunk.length;
          if (replyBytes > CLI_SSH_REPLY_LIMIT) stop();
          if (!failed) reply.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderrBytes += chunk.length;
          if (stderrBytes > CLI_SSH_REPLY_LIMIT) stop();
        });
        child.on("error", stop);
        child.stdin.on("error", stop);
        active.addEventListener("abort", stop, { once: true });
        child.once("close", (code) => {
          active.removeEventListener("abort", stop);
          try {
            if (code !== 0 || failed || active.aborted) throw exchangeFailed();
            const decoded = cliRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(reply))));
            if (decoded?.identity !== host.identity) throw exchangeFailed();
            resolve(decoded);
          } catch {
            reject(exchangeFailed());
          }
        });
        child.stdin.end(input);
      });
      const finished = exchange.then(() => undefined, () => undefined);
      pending.add(finished);
      void finished.then(() => pending.delete(finished));
      return exchange;
    },
    async close() {
      shutdown.abort();
      await Promise.all(pending);
    },
  };
}
