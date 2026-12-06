import assert from 'node:assert/strict';
import { once } from 'node:events';
import { constants, copyFileSync, mkdirSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { json, text } from 'node:stream/consumers';

const host = '127.0.0.1';
const driver = process.argv[2];
assert.ok(['node:sqlite', 'better-sqlite3'].includes(driver));
const sqlite = await import(driver);
const Database = sqlite.DatabaseSync ?? sqlite.default;

async function withService(file, check) {
  const db = new Database(file);
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== '/rows') {
        res.writeHead(404).end();
        return;
      }
      if (req.method === 'POST') {
        const value = await text(req);
        const { lastInsertRowid } = insert.run(value);
        res.writeHead(201).end(JSON.stringify({ id: lastInsertRowid, value }));
        return;
      }
      if (req.method !== 'GET') {
        res.writeHead(405).end();
        return;
      }
      res.writeHead(200).end(JSON.stringify(rows.all()));
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  });
  let insert;
  let rows;

  try {
    const { journal_mode: journalMode } = db.prepare('PRAGMA journal_mode = WAL').get();
    assert.equal(journalMode, 'wal');
    db.exec('CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    insert = db.prepare('INSERT INTO entries (value) VALUES (?)');
    rows = db.prepare('SELECT id, value FROM entries ORDER BY id');
    server.listen(0, host);
    await once(server, 'listening');
    const { address, port } = server.address();
    assert.equal(address, host);
    assert.ok(port > 1023);
    await check({ db, insert, port });
  } finally {
    try {
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
        });
      }
      assert.equal(server.listening, false);
    } finally {
      db.close();
    }
  }
}

async function requestRows(port, value) {
  const method = value === undefined ? 'GET' : 'POST';
  const response = await new Promise((resolve, reject) => {
    const client = request({
      host, port, path: '/rows', method, agent: false, signal: AbortSignal.timeout(5000),
    }, resolve);
    client.on('error', reject);
    client.end(value);
  });
  assert.equal(response.statusCode, method === 'GET' ? 200 : 201);
  return json(response);
}

const sourceDir = `${driver}-source`;
const restoreDir = `${driver}-restored`;
const backupFile = `${driver}-backup.db`;
const expected = [];
mkdirSync(sourceDir);

await withService(join(sourceDir, 'trial.db'), async ({ db, insert, port }) => {
  const { version } = db.prepare('SELECT sqlite_version() AS version').get();
  for (const label of ['alpha', 'beta', 'gamma']) {
    const value = `${label}: ${'x'.repeat(8192)}`;
    const row = { id: expected.length + 1, value };
    assert.deepEqual(await requestRows(port, value), row);
    expected.push(row);
  }
  assert.deepEqual(await requestRows(port), expected);

  const marker = { id: 4, value: 'written during online backup' };
  let insertedDuringBackup = false;
  function progress({ totalPages, remainingPages }) {
    if (remainingPages > 0 && remainingPages < totalPages && !insertedDuringBackup) {
      assert.equal(insert.run(marker.value).lastInsertRowid, marker.id);
      insertedDuringBackup = true;
    }
    return 1;
  }
  if (driver === 'node:sqlite') {
    await sqlite.backup(db, backupFile, { rate: 1, progress });
  } else {
    await db.backup(backupFile, { progress });
  }
  assert.ok(insertedDuringBackup, 'Expected a committed write before backup completion');
  expected.push(marker);
  assert.deepEqual(await requestRows(port), expected);
  const afterBackup = { id: 5, value: 'written after online backup' };
  assert.deepEqual(await requestRows(port, afterBackup.value), afterBackup);
  assert.deepEqual(await requestRows(port), [...expected, afterBackup]);
  console.log(`${driver} (SQLite ${version}): wrote over HTTP on port ${port} and backed up during a write.`);
});

mkdirSync(restoreDir);
const restoredFile = join(restoreDir, 'trial.db');
copyFileSync(backupFile, restoredFile, constants.COPYFILE_EXCL);
await withService(restoredFile, async ({ db, port }) => {
  assert.deepEqual(await requestRows(port), expected);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  console.log(`${driver}: restored ${expected.length} matching rows on port ${port}; integrity check passed.`);
});
