# SQLite trial on the target

On 2026-12-06, the trial ran on Linux x86-64 with Node 24.21.0 and npm 11.19.0. It used a throwaway service to exercise the app's one-process, one-database design.

## Reproduce

Run this command from the repository root as a regular user.

```bash
bash scripts/ops/target-trial.sh
```

The script stages the service in a directory created by `mktemp`, runs `node --check service.mjs`, then runs `node service.mjs node:sqlite`. It installs `better-sqlite3@13.2.0` with `npm install --ignore-scripts`, compiles the addon with npm's bundled `node-gyp` using `rebuild --release --force_build=1`, then runs `node service.mjs better-sqlite3`.

## Results

| Driver | SQLite | Source / restored HTTP port | Result |
| --- | --- | --- | --- |
| `node:sqlite` | 3.53.4 | 46273 / 35613 | Ran with the installed Node runtime. |
| `better-sqlite3@13.2.0` | 3.54.1 | 46059 / 38521 | Compiled from source and ran. The compiler reported an implicit fallthrough warning in the addon. |

- The kernel bound each source and restored HTTP listener to a free IPv4 loopback port. The trial sent HTTP requests only to those listeners; only the dependency install contacted the public npm registry.
- Each driver used its SQLite online backup API while the source service was running in WAL mode. After the backup copied its first page, the same database connection committed another row. The source accepted a fifth row after the backup finished.
- The trial copied the completed backup into a fresh data directory and opened it with the service. For each driver, all four expected row IDs and values matched over HTTP, including the row written during backup. The fifth row was absent and `PRAGMA integrity_check` returned `ok`.
- The listeners and database connections closed. The temporary directory, including the service copy, databases, backups, native build, and npm cache, was removed and verified absent.

The built-in driver required only Node. The native build used existing Node headers, a C/C++ compiler, Make, and Python. The trial ran as a regular user and required neither root nor a permanent service. Verification covered Node 24.21.0.

## Still open

This trial used a standalone test service. Build, start, back up and restore of the real application skeleton are repeated when it exists (slice 1, task 12 prerequisites).
