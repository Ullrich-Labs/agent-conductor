import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";

for (const leak of [false, true]) {
  test(leak ? "CLI forces process exit after a transport leaves a referenced timer" : "CLI closes the transport and exits gracefully",
    { timeout: 8_000 }, async (t) => {
      const worker = fileURLToPath(new URL("./support/shutdown-worker.ts", import.meta.url));
      const child = spawn(process.execPath, [worker, leak ? "leak" : "close"]);
      const exited = once(child, "close");
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      const stderr: string[] = [];
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
      let output = "";
      let signalSent = false;
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        if (!signalSent && output.includes("is listening") && output.includes("adapter opened")) {
          signalSent = true;
          child.kill("SIGTERM");
        }
      });
      assert.deepEqual(await exited, [leak ? 1 : 0, null], stderr.join(""));
      assert.equal(signalSent, true);
      assert.match(output, /adapter cleanup called/);
      if (leak) assert.match(stderr.join(""), /Shutdown deadline exceeded\. Forcing process exit\./);
    });
}
