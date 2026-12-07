import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";

const maxHosts = 8;
const maxRepositories = 8;
const hostBudgetMs = 12_000;
const probeBudgetMs = 3_000;
const outputLimit = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const sshOptions = [
  "-F", "/dev/null", "-n", "-T", "-a",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "UpdateHostKeys=no",
  "-o", "BatchMode=yes",
  "-o", "ClearAllForwardings=yes",
  "-o", "ConnectTimeout=3",
  "-o", "ConnectionAttempts=1",
];

const gitProbe = [
  "command -v git >/dev/null 2>&1 || exit 127",
  // Start with an empty environment to drop all Git tracing and configuration overrides.
  "inventory_git() {",
  '  env -i PATH="$PATH" HOME="${HOME-}" LC_ALL=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \\',
  '    GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 git -c core.fsmonitor=false -c trace2.eventTarget= "$@"',
  "}",
  'root=$(inventory_git -C "$1" rev-parse --is-inside-work-tree --is-bare-repository --show-prefix) || exit 42',
  "case \"$root\" in 'true\nfalse') ;;",
  '  "false\ntrue") [ "$(inventory_git -C "$1" rev-parse --git-dir)" = . ] || exit 42 ;;',
  "  *) exit 42 ;; esac",
].join("\n");

const checkoutPathProbe = String.raw`command -v python3 >/dev/null 2>&1 || exit 127
exec python3 -I -S -B -X utf8 - "$1" <<'PY'
import json
import os
import re
import sys


def mount_table():
    with open("/proc/self/mountinfo", "rb") as stream:
        return stream.read()


def mount_path(value):
    return os.fsdecode(re.sub(rb"\\([0-7]{3})", lambda match: bytes([int(match[1], 8)]), value))


def checkout_path(path, mounts):
    try:
        real_path = os.path.realpath(path, strict=True)
        fd = os.open(real_path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            with open("/proc/self/fdinfo/" + str(fd), "rb") as stream:
                mount_id = next(line.split()[1] for line in stream if line.startswith(b"mnt_id:"))
            device, mount_root, mount_point, filesystem = mounts[mount_id]
            current = os.stat(path)
            if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
                return {"path": path}
        finally:
            os.close(fd)
    except (OSError, KeyError, StopIteration):
        return {"path": path}

    if device != f"{os.major(info.st_dev)}:{os.minor(info.st_dev)}":
        return {"path": path}
    prefix = real_path.casefold().rstrip("/") + "/"
    return {
        "path": path, "realPath": real_path, "device": device, "inode": str(info.st_ino),
        "mountId": mount_id.decode("ascii"), "mountPoint": mount_point, "mountRoot": mount_root,
        "filesystem": filesystem,
        "hasSubmounts": any(point.casefold().startswith(prefix) for _, _, point, _ in mounts.values()),
    }


before = mount_table()
mounts = {}
for line in before.splitlines():
    fields = line.split(b" ")
    mount_id, _, device, root, point = fields[:5]
    if mount_id in mounts:
        sys.exit(1)
    mounts[mount_id] = (device.decode("ascii"), mount_path(root), mount_path(point),
                        fields[fields.index(b"-") + 1].decode("ascii"))

paths = [checkout_path(path, mounts) for path in json.loads(sys.argv[1])]
if mount_table() != before:
    sys.exit(1)
print(json.dumps(paths))
PY`;

function absolutePath(value) {
  return typeof value === "string" && value.startsWith("/") &&
    value.length <= 4096 && !value.includes("\0");
}

function validHost(host) {
  return typeof host === "string" && (isIP(host) !== 0 ||
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(host));
}

function readConfig(file) {
  const config = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(config?.hosts) || config.hosts.length < 1 || config.hosts.length > maxHosts) {
    throw new Error("Expected one to eight hosts.");
  }
  return config.hosts.map((entry, index) => {
    const { host, user, port = 22, repositories, dockerSocket = "/var/run/docker.sock" } = entry ?? {};
    if (!validHost(host) || typeof user !== "string" || !/^[a-z_][a-z0-9_.-]{0,63}$/i.test(user) ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !absolutePath(dockerSocket) ||
        !Array.isArray(repositories) || repositories.length > maxRepositories ||
        !repositories.every(absolutePath) || new Set(repositories).size !== repositories.length) {
      throw new Error(`Invalid host configuration at position ${index + 1}.`);
    }
    return { host, user, port, repositories, dockerSocket };
  });
}

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function load(output) {
  const match = output.match(/\bload averages?:\s+([\d.]+),?\s+([\d.]+),?\s+([\d.]+)\s*$/);
  if (!match) return null;
  const [oneMinute, fiveMinutes, fifteenMinutes] = match.slice(1).map(Number);
  return [oneMinute, fiveMinutes, fifteenMinutes].every(Number.isFinite)
    ? { oneMinute, fiveMinutes, fifteenMinutes }
    : null;
}

function disk(output) {
  const lines = output.split("\n");
  if (lines.length !== 3 || lines[2] !== "" || !lines[0].startsWith("Filesystem")) return null;
  const match = lines[1].match(/(?<!\S)(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)%\s+(\/.*)$/);
  const filesystem = match && lines[1].slice(0, match.index).trimEnd();
  if (!filesystem) return null;
  const [, total, used, available, percent, mount] = match;
  const [totalBytes, usedBytes, availableBytes] = [total, used, available].map((blocks) => Number(blocks) * 1024);
  const usedPercent = Number(percent);
  return [totalBytes, usedBytes, availableBytes, usedPercent].every(Number.isSafeInteger)
    ? { filesystem, mount, totalBytes, usedBytes, availableBytes, usedPercent }
    : null;
}

function worktrees(output) {
  if (!output.endsWith("\0\0")) return null;
  const inventory = [];
  for (const record of output.slice(0, -2).split("\0\0")) {
    const [location, ...fields] = record.split("\0");
    if (!location.startsWith("worktree /")) return null;
    const attributes = new Map();
    for (const field of fields) {
      const [name] = field.split(" ", 1);
      if (!["HEAD", "branch", "bare", "detached", "locked", "prunable"].includes(name) ||
          attributes.has(name) || (["bare", "detached"].includes(name) && field !== name)) {
        return null;
      }
      attributes.set(name, field.slice(name.length + 1));
    }
    const bare = attributes.has("bare");
    const detached = attributes.has("detached");
    const head = attributes.get("HEAD") ?? null;
    const branch = attributes.get("branch") ?? null;
    if (bare ? head !== null || branch !== null || detached
      : !objectId.test(head) || (detached ? branch !== null : !branch?.startsWith("refs/heads/"))) {
      return null;
    }
    inventory.push({
      path: location.slice("worktree ".length), head, branch, bare, detached,
      locked: attributes.has("locked"), prunable: attributes.has("prunable"),
    });
  }
  return inventory;
}

function rows(output, parse) {
  if (output === "") return [];
  if (!output.endsWith("\n")) return null;
  const items = output.slice(0, -1).split("\n").map((line) => parse(...line.split("\t")));
  return items.includes(null) ? null : items;
}

function branches(output) {
  if (output === "") return [];
  // for-each-ref adds a newline after the NUL-terminated fields in each record.
  if (!output.endsWith("\0\n")) return null;
  const inventory = [];
  for (const row of output.slice(0, -2).split("\0\n")) {
    const [name, head, extra] = row.split("\0");
    if (!name || head === undefined || extra !== undefined) return null;
    inventory.push({ name, head: objectId.test(head) ? head : null });
  }
  return inventory;
}

function container(id, name, state, extra) {
  return /^[a-f0-9]{12}$/.test(id) && /^[a-z0-9][a-z0-9_.-]*$/i.test(name ?? "") &&
    /^[a-z]+$/.test(state ?? "") && extra === undefined ? { id, name, state } : null;
}

function checkoutPaths(output, paths) {
  try {
    const data = JSON.parse(output);
    return Array.isArray(data) && data.length === paths.length &&
      data.every((location, index) => location?.path === paths[index]) ? data : null;
  } catch {
    return null;
  }
}

function probe(target, script, argument, parse, timeout) {
  const command = "sh -c " + quote("export LC_ALL=C\n" + script) + " sh " + quote(argument);
  const result = spawnSync(
    "ssh", [...sshOptions, "-p", String(target.port), "-l", target.user, "--", target.host, command],
    { timeout, maxBuffer: outputLimit, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] },
  );
  const error = result.error?.code;
  if (error === "ETIMEDOUT") return { status: "timeout" };
  if (error === "ENOBUFS") return { status: "output_limit" };
  if (error) return { status: "ssh_unavailable" };
  if (result.status === 255 || result.signal) return { status: "ssh_failed" };
  if (result.status === 127) return { status: "missing_tool" };
  if (result.status === 42 && script.startsWith(gitProbe)) return { status: "invalid_repository" };
  if (result.status !== 0) return { status: "command_failed" };
  let output;
  try {
    output = utf8.decode(result.stdout);
  } catch {
    return { status: "invalid_output" };
  }
  const data = parse(output);
  return data === null ? { status: "invalid_output" } : { status: "ok", data };
}

function inventory(target) {
  const deadline = performance.now() + hostBudgetMs;
  const statuses = [];
  let transportFailed = false;
  function read(script, argument, parse) {
    const remaining = Math.floor(deadline - performance.now());
    const result = transportFailed ? { status: "skipped" }
      : remaining <= 0 ? { status: "host_deadline" }
        : probe(target, script, argument, parse, Math.min(remaining, probeBudgetMs));
    statuses.push(result.status);
    transportFailed ||= ["ssh_unavailable", "ssh_failed"].includes(result.status);
    return result;
  }

  const diskCommand = 'exec df -Pk "$1"';
  const result = {
    host: target.host,
    port: target.port,
    load: read("exec uptime", "", load),
    disk: read(diskCommand, "/", disk),
    containers: read(
      'unset DOCKER_CONTEXT DOCKER_HOST\nexec docker --host "$1" ps --all --format \'{{.ID}}\t{{.Names}}\t{{.State}}\'',
      "unix://" + target.dockerSocket, (output) => rows(output, container),
    ),
    repositories: target.repositories.map((path) => ({
      path,
      disk: read(diskCommand, path, disk),
      worktrees: read(gitProbe + '\ninventory_git -C "$1" worktree list --porcelain -z', path, worktrees),
      branches: read(
        gitProbe + '\ninventory_git -C "$1" for-each-ref --format="%(refname:lstrip=2)%00%(objectname)%00" refs/heads',
        path, branches,
      ),
    })),
  };
  if (result.repositories.length) {
    const paths = [...new Set(result.repositories.flatMap(({ path, worktrees }) => [
      path, ...(worktrees.data ?? []).map((worktree) => worktree.path),
    ]))];
    const argument = JSON.stringify(paths);
    if (Buffer.byteLength(quote(argument)) > outputLimit) {
      result.checkoutPaths = { status: "output_limit" };
      statuses.push("output_limit");
    } else {
      result.checkoutPaths = read(checkoutPathProbe, argument, (output) => checkoutPaths(output, paths));
    }
  }
  const answered = statuses.some((status) => [
    "ok", "missing_tool", "invalid_repository", "command_failed", "invalid_output",
  ].includes(status));
  return { status: statuses.every((status) => status === "ok") ? "ok" : answered ? "partial" : "unavailable", ...result };
}

if (process.argv.length !== 3) {
  console.error("Usage: node scripts/ops/ssh-inventory.mjs <private-config.json>");
  process.exitCode = 2;
} else {
  let targets;
  try {
    targets = readConfig(process.argv[2]);
  } catch {
    console.error("Invalid inventory configuration. Check the file and its host entries.");
    process.exitCode = 2;
  }
  if (targets) {
    const startedAt = Date.now();
    const hosts = targets.map(inventory);
    console.log(JSON.stringify({ startedAt, finishedAt: Date.now(), hosts }, null, 2));
    if (hosts.some((host) => host.status !== "ok")) process.exitCode = 1;
  }
}
