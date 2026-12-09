import { closeSync, fstatSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { assertWorkerMountIsolation, inspectLinuxMountSource, parseLinuxMountInfo, pinLinuxMountSource } from "./linux-mounts.ts";
import type { TrustedLaunch } from "./launch.ts";
import { SYSTEM_MOUNTS, within } from "./platform.ts";
import { LIVE_CODEX_BRIDGE, REHEARSAL_BRIDGE } from "./rehearsal-transport.ts";

export const WORKER_PROVIDER_FD = 4;
type DirectoryMount = { readonly path: string; readonly fd: number };
type ProtectedMount = { readonly path: string; readonly identity: string };
export type LiveMountHandoff = {
  readonly args: readonly string[];
  readonly sources: readonly string[];
  readonly broker: ProtectedMount;
  readonly state: ProtectedMount;
};

type WorkerLaunch = Pick<TrustedLaunch, "home" | "executable" | "environment" | "args"> & {
  readonly nativeStore?: { readonly path: string };
};

export function planWorkerSandbox(launch: WorkerLaunch, readOnly: boolean, tree: string, relayDir: string,
  bridge?: { readonly home: string; readonly socket: string; readonly live?: true }) {
  const args = [
    "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent",
    ...(bridge?.live ? [] : ["--new-session"]), "--clearenv", "--info-fd", "3",
  ];
  const mounts: { source: string; slot?: number; optional?: true }[] = [];
  function bind(option: "--bind" | "--ro-bind" | "--ro-bind-try", source: string, destination: string) {
    mounts.push({ source, slot: args.length + 1, ...(option === "--ro-bind-try" && { optional: true }) });
    args.push(option, source, destination);
  }
  for (const source of SYSTEM_MOUNTS) bind(source === "/usr" ? "--ro-bind" : "--ro-bind-try", source, source);
  args.push("--symlink", "usr/bin", "/bin", "--dev", "/dev", "--tmpfs", "/tmp");
  let socketSlot: number | undefined;
  if (bridge) {
    args.push("--proc", "/proc");
    socketSlot = args.length + 1;
    bind("--ro-bind", bridge.socket, "/offline-provider.sock");
  }
  bind("--ro-bind", realpathSync(process.execPath), "/runtime/node");
  mounts.push({ source: launch.executable });
  args.push("--ro-bind-fd", String(WORKER_PROVIDER_FD), "/runtime/provider");
  bind(readOnly ? "--ro-bind" : "--bind", join(tree, "checkout"), "/work");
  if (!bridge) {
    bind("--bind", join(tree, "scratch"), "/scratch");
    bind("--ro-bind", relayDir, "/relay");
  }
  if (launch.nativeStore) {
    bind(bridge ? "--bind" : "--ro-bind", bridge?.home ?? launch.nativeStore.path, "/cli-home");
    bind("--ro-bind", join(launch.home, "config.toml"), "/cli-home/config.toml");
  } else {
    bind("--ro-bind", launch.home, "/cli-home");
  }
  const bridgeCommand = bridge ? ["/usr/bin/python3", "-I", "-c", bridge.live ? LIVE_CODEX_BRIDGE : REHEARSAL_BRIDGE] : [];
  args.push("--remount-ro", "/", ...Object.entries(launch.environment).flatMap(([key, value]) => ["--setenv", key, value]),
    "--chdir", launch.nativeStore ? "/work" : "/cli-home", "--",
    ...bridgeCommand, "/runtime/provider", ...launch.args);

  function brokerLayout(state: string, socket: string) {
    if (socketSlot === undefined || bridge?.socket !== socket || join(state, "provider.sock") !== socket ||
        (lstatSync(socket, { throwIfNoEntry: false })?.isSocket() === false)) {
      throw new Error("Invalid broker socket in worker mounts.");
    }
    const checked = [...args];
    const absent: number[] = [];
    const sources = [];
    for (const { source, slot, optional } of mounts) {
      if (slot === socketSlot) continue;
      let canonical: string;
      try {
        canonical = realpathSync(source);
      } catch (error) {
        if (optional && slot !== undefined && (error as NodeJS.ErrnoException).code === "ENOENT") {
          absent.unshift(slot - 1);
          continue;
        }
        throw new Error("Could not verify a worker mount source.", { cause: error });
      }
      if (within(canonical, state) || within(state, canonical)) {
        throw new Error("Broker directory overlaps a worker mount source.");
      }
      if (slot !== undefined) checked[slot] = canonical;
      sources.push({ canonical, slot });
    }
    return { checked, absent, sources, socketSlot };
  }

  function prepareBrokerMounts(directory: DirectoryMount, socket: string, executableFd?: number, state?: DirectoryMount) {
    if (executableFd !== undefined && !fstatSync(executableFd).isFile()) throw new Error("Invalid worker executable descriptor.");
    const { checked, absent, sources, socketSlot } = brokerLayout(directory.path, socket);
    const snapshot = readFileSync("/proc/self/mountinfo", "utf8");
    const table = parseLinuxMountInfo(snapshot);
    const broker = inspectLinuxMountSource(directory.path, directory.fd);
    const fds: number[] = [];
    const paths: string[] = [];
    const close = () => { for (const fd of fds.splice(0)) closeSync(fd); };
    try {
      const inspected = sources.map(({ canonical, slot }) => {
        if (slot === undefined && executableFd !== undefined) return inspectLinuxMountSource(canonical, executableFd);
        const fd = pinLinuxMountSource(canonical);
        fds.push(fd);
        paths.push(canonical);
        if (slot !== undefined && executableFd !== undefined) {
          checked[slot - 1] = checked[slot - 1] === "--bind" ? "--bind-fd" : "--ro-bind-fd";
          checked[slot] = String(WORKER_PROVIDER_FD + fds.length);
        }
        return inspectLinuxMountSource(canonical, fd);
      });
      assertWorkerMountIsolation(broker, inspected, table);
      const ledger = state && inspectLinuxMountSource(state.path, state.fd);
      if (ledger) {
        assertWorkerMountIsolation(broker, [ledger], table, false);
        assertWorkerMountIsolation(ledger, inspected, table, false);
      }
      if (executableFd !== undefined) {
        const socketFd = pinLinuxMountSource(join("/proc/self/fd/" + directory.fd, "provider.sock"));
        fds.push(socketFd);
        paths.push(socket);
        inspectLinuxMountSource(socket, socketFd);
        if (!fstatSync(socketFd).isSocket()) {
          throw new Error("Invalid broker socket in worker mounts.");
        }
        checked[socketSlot - 1] = "--ro-bind-fd";
        checked[socketSlot] = String(WORKER_PROVIDER_FD + fds.length);
      }
      if (snapshot !== readFileSync("/proc/self/mountinfo", "utf8")) {
        throw new Error("Linux mount table changed during broker launch.");
      }
      for (const offset of absent) checked.splice(offset, 3);
      return { args: Object.freeze(checked), fds: Object.freeze([...fds]), close,
        sources: Object.freeze([...(executableFd === undefined ? [] : [realpathSync(launch.executable)]), ...paths]),
        broker: { path: broker.path, identity: broker.identities[0] },
        state: ledger && { path: ledger.path, identity: ledger.identities[0] },
      };
    } catch (error) {
      close();
      throw error;
    }
  }

  return {
    args: Object.freeze(args),
    /** The fake provider has no private state. It shares the existing rehearsal filesystem. */
    brokerArgs(state: string, socket: string): string[] {
      const { checked, absent } = brokerLayout(state, socket);
      for (const offset of absent) checked.splice(offset, 3);
      return checked;
    },
    checkLiveBrokerMounts(directory: DirectoryMount, socket: string, state?: DirectoryMount) {
      prepareBrokerMounts(directory, socket, undefined, state).close();
    },
    pinLiveBrokerMounts(directory: DirectoryMount, socket: string, executableFd: number, state?: DirectoryMount) {
      return prepareBrokerMounts(directory, socket, executableFd, state);
    },
  };
}

export type WorkerSandboxPlan = ReturnType<typeof planWorkerSandbox>;
