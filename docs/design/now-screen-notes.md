# Now screen on sample data: notes

Task 10 (slice 1). Built to [now-screen-data.md](now-screen-data.md). "The app" means this project.

## Run it

```sh
npm ci
npm run dev:sample          # builds, then serves the app on 127.0.0.1, port 4317
PORT=5000 npm run dev:sample  # another port
```

- The header carries a yellow **Sample data** tag with a scenario picker: `normal`, `edges`, `viewer`, `quiet`,
  `empty`. Or open `/?scenario=edges`.
- `normal` plays a short scripted day (a run starts, work finishes and moves to review, runtime health drops and
  recovers, a run passes its deadline and is resolved), then restarts with a new boot, which shows a reload.
- Buttons post to the sample server. It answers `202` and publishes the resulting change on the stream about
  0.6 s later; the button stays pending until then. These replies are scripted, not engine rules.
- Keyboard: Tab through cards and buttons, Enter opens the drawer, Esc closes it (focus returns to the card),
  arrow keys move between cards and lanes, Tab stays inside the open drawer.
- Narrow screens: under 1000 px the lanes scroll sideways; under 700 px they stack and the drawer fills the screen.
- Light and dark themes follow the system setting.

## Where things are

| Path | What |
|---|---|
| `src/now/contract.ts` | The contract types (sections 2, 3.1, 7). Task 9 should export these from its module, or take this file over |
| `src/now/apply.ts` | Applying `Op`s to a snapshot (section 3.1); shared by the screen and the sample server |
| `src/now/sample/` | Sample "world", the scenarios, stream fixtures, the rule checker and the sample server |
| `src/web/` | Stream logic (`client.ts`, section 3.3), rendering (`view.ts`), browser glue (`main.ts`), page and CSS |
| `test/now-sample.test.mjs`, `test/now-render.test.mjs` | Rules and coverage of section 7.1, fixtures driven through the stream logic, rendering of each state |

The scenarios are written as stored facts; `world.ts` derives the snapshot from them as section 4 says, and
stream messages are diffs of two derived snapshots, so every message lists every changed object (rule 2).
`rules.ts` checks every snapshot and every expected state against section 7 rules 4 to 7.

## Unclear points and deviations

One line each, with the reason.

1. `no_free_slot` is only in `normal`, not `edges`: `fix_server_busy` needs a free worker slot elsewhere, and then no worker role is fully busy.
2. Added a fifth scenario `quiet` (cards, no entries, empty lanes, a card with no runs): these cannot share a snapshot with `empty`.
3. After a put, the screen re-sorts batches by section 4.6, entries oldest first and servers by name, so the list matches a fresh snapshot; fixtures compare state in order.
4. `expect_state` ignores `serverTime`: a later snapshot always has a later clock reading.
5. Activity `cardId` may name a card that left the board (after `day.put`), contradicting rule 6; the checker skips it and the screen shows the text without a link.
6. The viewer scenario disables even plain links (open issue, PR, agent thread), as 7.1 says; this looks stricter than needed.
7. "Remove from batch" has no endpoint in section 1; it posts `{ command: "remove", cardId }` to the batch command endpoint.
8. EventSource cannot tell a server close from a network drop or show a 401. A dropped connection reconnects from the last applied seq; a failed request reloads, and a 401 on the snapshot shows sign-in.
9. "Offline" shows after 10 s of failed reconnecting (the contract leaves the threshold open).
10. The sample time zone is UTC, so `dayStart` is a UTC midnight; another zone needs the open point 4 setting.
11. `free` on a disabled server counts its unleased slots; the contract does not say whether disabled slots count as free.
12. Agent-thread links point at a sample placeholder page (`/sample/agent/{runId}`), since the agent tool's URLs are not public.
13. Card status lines, wait texts and server lines are sample sentences; task 9 writes the real ones.
14. Links from the server are followed only for http(s) URLs and same-origin paths; any other link shows as a disabled control.
15. The sample ring buffer stores neutral objects and fills `enabled`/`disabledText` per stream at send time (rule 7); task 9 needs the same split.
16. Redraws are whole-page; scroll positions, the open activity log, focus and unsent notes are kept across them.

## Not checked

- The browser glue in `main.ts` (scroll and focus keeping, drafts, the live region) has no automated test; the
  first browser review found the issues fixed in fix round 1. The owner's visual review is still needed.

## Real database server (task 9)

Build once before creating the first account. Use the offline bootstrap procedure in
[ADR 0002](../adr/0002-local-auth-and-keys.md), then start the app.

```sh
npm run build
node dist/auth/bootstrap.js "$DB_FILE" "$ADMIN_LOGIN" < "$PASSWORD_FILE"
APP_DB_FILE="$DB_FILE" PORT=4317 npm run start
```

The default database is `app.db` and the default listener is loopback. Set `APP_HOST` for the bind
address and `APP_ORIGINS` to a comma-separated list of exact public origins when using a reverse proxy.
Set `APP_TIMEZONE` to override `display_timezone`, which the server reads at startup and defaults to UTC.
Sign in with a same-origin JSON POST to `/api/auth/session` to get the cookie before loading the screens.
ADR 0002 keeps the HTML and assets behind authentication. Agent report intake uses the separate
scoped bearer credentials in [ADR 0003](../adr/0003-agent-reports.md) when `APP_REPORT_SIGNING_KEY`
is configured. Supply the dedicated signing key as 32 bytes encoded in base64. The browser sign-in
API and offline bootstrap serve their existing roles.

- The process owns the database connection. Future engine and runtime adapters should use
  `app.write` for each transaction and `app.setRuntimeHealth` for published health. Maintenance
  writes run with the HTTP process stopped. Now also uses reachability recorded by Settings tests
  for servers and the runtime. A newer adapter observation takes precedence for the runtime.
- The shared need-kind type now includes `awaiting_pr` and `task_closed`, which the design and engine
  already specify. An open-PR link is disabled until the branch is known. Agent links also need a
  runtime adapter that can turn an opaque reference into a safe URL.
- The database has five size classes. The compact card view shows XS as S and XL as L. An imported
  PR number with no recorded SHA carries an empty `headSha` until the task source supplies it.
- The scheduler's wait reasons come from `want` and `assign`. A card currently eligible for a grant uses
  the slot wait with “Waiting for scheduling.” until a run is reserved. The clock publishes a new
  day at the next 15-second beat. A project's saved fix-round default supplies its card limit.
- Batch commands accept `add` and `remove` with a card id, using the engine's membership rules.
  Tests write the existing sample scenarios through SQLite constraints, including full commit SHAs,
  unique pull requests and run attempts, and a start time for starting runs.

- A snapshot with a new access revision erases decision-note drafts and closes their editor. A
  refresh with the same access revision keeps the draft.
