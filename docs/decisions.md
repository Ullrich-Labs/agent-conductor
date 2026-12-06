# Decision register

One row per durable decision. Newest at the bottom. Check that a number is free on the main branch when merging.

| No. | Date | Decision | Why |
|---|---|---|---|
| D-001 | 2026-12-06 | Build a production version from a clean design. The private prototype is retired, not repaired. | Most of its extra code works around two early design choices. |
| D-002 | 2026-12-06 | The product name is a working title and lives in one file, `config/brand.json`. | A rename must be one edit. |
| D-003 | 2026-12-06 | Licence: Apache-2.0. | Free to use and change, with patent protection for users. |
| D-004 | 2026-12-06 | The core merges through GitHub, only after the full test gate passed on that exact commit, one card at a time. | No merge on an agent's word; one agent run less per card. |
| D-005 | 2026-12-06 | Slice 1 supports T3 Code only, behind the agent runtime interface. A second runtime follows in slice 3. | Fastest way to a working version. |
| D-006 | 2026-12-06 | Tasks stay in GitHub Issues. No built-in task tracker and no third-party tracker. One link field per card points to other systems. | A tracker would be a second product to maintain and a second store to keep in sync. |
| D-007 | 2026-12-06 | No permanent chat thread with a language model. Judgement is asked for on demand, in a fresh context. | The permanent thread only restated events, and its context kept growing. |
| D-008 | 2026-12-06 | UI direction: three screens (Now, Insights, Settings) and one card drawer. | Least navigation in normal use; decisions first. |
| D-009 | 2026-12-06 | Run TypeScript in one Node.js process using `node:http` and one SQLite database via `node:sqlite`. Serve HTML, CSS and browser TypeScript from the same origin. Load a snapshot over HTTP and stream changes with server-sent events. See [ADR 0001](adr/0001-runtime-stack.md). | Node supplies HTTP, SQLite and tests. The browser supplies the live connection. npm and TypeScript keep the build small. |
| D-010 | 2026-12-06 | Keep identity local to the app, enforce a single HTTP boundary, and encrypt write-only integration keys using a separately supplied versioned master key. See [ADR 0002](adr/0002-local-auth-and-keys.md). | Accounts, access and credential storage work inside the existing process and database. |
| D-011 | 2026-12-06 | Receive one terminal report per agent run over authenticated HTTP using a run-scoped bearer capability. See [ADR 0003](adr/0003-agent-reports.md). | Remote agents get an idempotent receipt and a credential limited to their own report. |
| D-012 | 2026-12-06 | Close the T3 Code gaps with an app-side bridge (lookup of a lost start by launch key, private delivery of the run-scoped report credential, cancel confirmed by evidence), proven first with one disposable run in an isolated test setup. Real batches need a separate go-ahead. | Avoids waiting on changes in the agent tool; unclear starts and cancels no longer end in manual work. |
| D-013 | 2026-12-06 | Slice 1 is done: a second real batch ran two cards from start through review and three fix rounds to merge in 35 minutes, with the app deciding every step; the only owner actions were Start and the two merges. The first batch found and closed three gaps (fix rounds refused by the bridge, unpushed fix trusted, no hold release). | Meets the slice goal: a real batch runs from start to review to fix without anyone asking an agent for status. |
| D-014 | 2026-12-06 | Publish the accepted agent review in the pull request conversation. A native GitHub approval is optional. The owner can merge a pull request they authored through the existing reviewed-commit and test-gate policy. | Supports a single GitHub account and keeps the agent's review visible on GitHub. |
