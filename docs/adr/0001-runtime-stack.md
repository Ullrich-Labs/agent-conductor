# ADR 0001 · Runtime stack

Accepted 2026-12-06. See [D-009](../decisions.md).

Use strict TypeScript compiled to JavaScript by `tsc`. Support Node.js 22 from 22.18, and Node.js 24 and up. One process will run the engine and serve HTTP through `node:http`. Store application state and the audit trail in one SQLite database through `node:sqlite`. This avoids a separate database service or an npm native add-on. The SQLite API is experimental on Node 22, so exercise the supported Node version in CI when the data layer lands.

Serve HTML, CSS and compiled browser TypeScript from the same origin. The signed-in browser will load a snapshot over HTTP, then use `EventSource` for small server-to-browser changes. User actions use ordinary HTTP requests. The browser can fetch a fresh snapshot when it reconnects. This fits the one-way live updates in the roadmap and keeps the frontend build to TypeScript.

Use npm with a lockfile, the built-in Node test runner and ESLint. The local gate and CI use the same command.
