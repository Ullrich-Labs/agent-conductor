import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function repositoryFiles(root) {
  const names = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8" },
  );
  return [...new Set(names.split("\0").filter(Boolean))].sort();
}

export function readRepositoryText(root, file) {
  try {
    const absolutePath = join(realpathSync(root), file);
    const parent = dirname(absolutePath);
    if (realpathSync(parent) !== parent) return null;
    const stat = lstatSync(absolutePath, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return readlinkSync(absolutePath);
    if (!stat?.isFile()) return null;

    const bytes = readFileSync(absolutePath);
    return bytes.includes(0) ? null : utf8.decode(bytes);
  } catch (error) {
    if (["ERR_ENCODING_INVALID_ENCODED_DATA", "ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}
