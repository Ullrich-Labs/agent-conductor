import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The fake SSH executable checks exactly what would cross the local process boundary.
if (process.argv[2] !== undefined) {
  const { appendFileSync, readFileSync } = await import("node:fs");
  const assert = (await import("node:assert/strict")).default;
  appendFileSync(new URL("ssh-spawns", import.meta.url), ".");
  const expected = JSON.parse(readFileSync(new URL("expected-ssh.json", import.meta.url), "utf8"));
  assert.deepEqual(process.argv.slice(2), expected);
  assert.deepEqual(Object.keys(process.env).filter((key) => !["PATH", "HOME", "SSH_AUTH_SOCK", "LANG"].includes(key)), []);
  assert.equal(process.env.PATH, "/usr/bin:/bin");
  assert.equal(process.env.LANG, "C");
} else if (process.env.SSH_ORIGINAL_COMMAND !== "app-cli-runner") {
  process.exit(1);
}
const connection = connect(join(fileURLToPath(new URL(".", import.meta.url)), "runner.sock"), { allowHalfOpen: true });
connection.on("error", () => { process.exitCode = 1; });
let replied = false;
connection.on("data", () => { replied = true; });
connection.on("end", () => { if (!replied) process.exitCode = 1; });
process.stdin.pipe(connection);
connection.pipe(process.stdout);
