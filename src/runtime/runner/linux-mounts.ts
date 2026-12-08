import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { within } from "./platform.ts";

type Mount = {
  readonly id: string;
  readonly device: string;
  readonly root: string;
  readonly point: string;
  readonly filesystem: string;
};
type MountObject = { readonly path: string; readonly mountId: string; readonly identities: readonly string[] };
const identity = ({ dev, ino }: { dev: bigint; ino: bigint }) => dev + ":" + ino;
// Linux O_PATH pins a directory, a regular file or the Unix socket without reading its data.
const O_PATH = 0o10000000;
// The alias check needs native filesystem-relative paths and device/inode identities.
const workerFilesystems = new Set([
  "ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "bcachefs", "zfs", "tmpfs", "ramfs", "squashfs", "erofs",
]);

export function parseLinuxMountInfo(text: string): ReadonlyMap<string, Mount> {
  const mounts = new Map<string, Mount>();
  const path = (field: string) => field.replace(/\\(040|011|012|134)/g,
    (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  for (const line of text.trimEnd().split("\n")) {
    const fields = line.split(" ");
    const [id, parent, device, rootField, pointField] = fields;
    const separator = fields.indexOf("-", 6);
    if (!/^\d+$/.test(id) || !/^\d+$/.test(parent) || !/^\d+:\d+$/.test(device) ||
        !rootField || !pointField || separator < 6 || fields.length < separator + 4 || mounts.has(id)) {
      throw new Error("Invalid Linux mount table.");
    }
    const filesystem = fields[separator + 1];
    // nsfs describes a mounted namespace file with an opaque root.
    const root = filesystem === "nsfs" && /^[a-z_]+:\[\d+\]$/.test(rootField)
      ? "/" + rootField : path(rootField);
    const point = path(pointField);
    if (!isAbsolute(root) || !isAbsolute(point) || root !== normalize(root) || point !== normalize(point)) {
      throw new Error("Invalid Linux mount table path.");
    }
    mounts.set(id, { id, device, root, point, filesystem });
  }
  return mounts;
}

/** Bind mounts add aliases without changing the underlying filesystem-relative path. */
function mountedSubtree(object: MountObject, table: ReadonlyMap<string, Mount>): Mount[] {
  const mount = table.get(object.mountId);
  if (!mount || !within(mount.point, object.path)) throw new Error("Could not identify worker or broker mount.");
  const covering = { ...mount, root: join(mount.root, relative(mount.point, object.path)) };
  // A recursive bind can include any nested mount, however deep its mount point is.
  return [covering, ...Array.from(table.values()).filter(({ id, point }) => id !== mount.id && within(object.path, point))];
}

export function assertWorkerMountIsolation(broker: MountObject, sources: readonly MountObject[],
  table: ReadonlyMap<string, Mount>): void {
  const brokerTree = mountedSubtree(broker, table);
  const unsupported = [...table.values()].filter(({ filesystem }) => !workerFilesystems.has(filesystem));
  for (const source of sources) {
    const sourceTree = mountedSubtree(source, table);
    // An ancestor can determine lookup semantics. A nested mount can be included in the recursive bind.
    const unsafe = unsupported.find(({ point }) => within(point, source.path) || within(source.path, point));
    if (unsafe) throw new Error("Unsupported worker filesystem: " + unsafe.filesystem);
    if (sourceTree.some(({ id }) => id === broker.mountId)) throw new Error("Worker mount shares the broker mount.");
    if (source.identities.includes(broker.identities[0]) || broker.identities.includes(source.identities[0]) ||
        sourceTree.some((left) => brokerTree.some((right) => left.device === right.device &&
          (within(left.root, right.root) || within(right.root, left.root))))) {
      throw new Error("Broker directory overlaps a worker mount source.");
    }
  }
}

export function pinLinuxMountSource(path: string): number {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() && !stat.isFile() && !stat.isSocket()) throw new Error("Invalid worker mount source type.");
  const fd = openSync(path, O_PATH | constants.O_NOFOLLOW | (stat.isDirectory() ? constants.O_DIRECTORY : 0));
  try {
    if (identity(stat) !== identity(fstatSync(fd, { bigint: true }))) {
      throw new Error("Worker mount source changed while opening.");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function inspectLinuxMountSource(path: string, fd: number): MountObject {
  const mountId = /^mnt_id:\s*(\d+)$/m.exec(readFileSync("/proc/self/fdinfo/" + fd, "utf8"))?.[1];
  const opened = identity(fstatSync(fd, { bigint: true }));
  const identities: string[] = [];
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    identities.push(identity(lstatSync(ancestor, { bigint: true })));
    if (ancestor === dirname(ancestor)) break;
  }
  if (!mountId || opened !== identities[0]) throw new Error("Worker or broker mount source changed.");
  return { path, identities, mountId };
}
