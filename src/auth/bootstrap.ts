// Offline first-admin setup. Read the password from standard input, never an argument.
import { readFileSync } from "node:fs";
import { openDatabase } from "../db/connection.ts";
import { bootstrapAdmin } from "./session.ts";

async function main(): Promise<void> {
  const [file, name, extra] = process.argv.slice(2);
  if (!file || !name || extra !== undefined) throw new Error("Usage requires a database path and a login name.");
  const passphrase = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  const db = openDatabase(file);
  try {
    await bootstrapAdmin(db, name, passphrase);
    console.log("First administrator created.");
  } finally {
    db.close();
  }
}

void main().catch(() => {
  console.error("Bootstrap failed. Check the database path, login name, password length, and whether an account already exists.");
  process.exitCode = 1;
});
