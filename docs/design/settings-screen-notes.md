# Settings screen notes

Tasks 9, 11 and 13 (slice 1). Built to [settings-screen-data.md](settings-screen-data.md).

## Server reachability

Settings displays the result and timestamp from the same stored reachability observation. Automatic probes
and manual tests update them together when they establish reachability. The manual test row retains its
own result and completion time, including credential errors and timeouts.

Added environment identity status and the operator pairing action so background health probes cannot change which runtime the app trusts.

## Run it

Start the app and sign in using the [startup steps](now-screen-notes.md#run-it). Open `/settings` or
click **Settings** on Now. Signing in from Settings returns to Settings. Sections use
`#connections`, `#projects`, `#servers` and `#audit`.

The screen loads the SQLite snapshot from `/api/settings` and follows `/api/settings/stream`. Forms
post to `/api/settings/command` and settle when the matching change arrives. Start a fresh setup
in Connections, then add a GitHub repository under Projects and separate worker and reviewer servers
under Servers.

- Keyboard: Tab through links and buttons, Enter submits a form, Esc closes it and returns focus to its button.
- Narrow screens: under 1000 px the section links sit on top; under 700 px rows stack and the audit log becomes a list.

## Where things are

| Path | What |
|---|---|
| `src/settings/contract.ts`, `src/settings/apply.ts` | The contract types and applying changes (sections 2 to 5) |
| `test/fixtures/settings/` | Scripted scenarios and HTTP command fixtures for tests |
| `src/web/settings-view.ts`, `src/web/settings-main.ts` | Rendering and browser glue |
| `src/web/client.ts`, `src/web/transport.ts`, `src/web/chrome.ts` | Now shared by both screens: stream logic, browser transport, header |
| `test/settings-sample.test.mjs`, `test/settings-render.test.mjs` | Sample rules, commands, roles, keys, stream logic, rendering |

## Unclear points and deviations

1. The draft shows the last characters of a key (`••••a1b2`); the contract shows none, so a key gives nothing away.
2. Added a fifth scenario `operator` (the `edges` data with that role), so `edges` can show admin forms.
3. Phone alerts, the second runtime and the language-model key from the draft are later slices and are left out.
4. The role note at the top is shown when "Add project" is not allowed; that command has no state-based reason, so
   its reason is the role's.
5. Not-allowed buttons use `aria-disabled` instead of `disabled`, so they stay focusable and their reason is read.
6. On phones, test sentences and audit details wrap instead of clipping, since tooltips do not exist there.
7. Task 13 keeps scripted scenarios in tests and leaves the snapshot, stream and command formats intact.
8. Empty Projects and Servers sections tell readers without setup access that an administrator can finish setup.

## Real database server (task 9)

- The model picker uses the engine's `default` route in the standalone server. A runtime integration
  can provide the supported choices. Project defaults are saved with the project edit.
- Key replacement requires the master key ring from [ADR 0002](../adr/0002-local-auth-and-keys.md).
  A replacement revision distinguishes two writes in the same millisecond. It stays server-side.
- Test commands write a `settings_test` action to the existing outbox with the target and optional
  command id. The startup worker resumes pending checks and checks GitHub authentication or project
  issue read access. The connection check accepts user credentials and GitHub App installation
  tokens. A project test reports issue read access.
- Set `APP_T3CODE_HEALTH_URL` to the T3 Code bridge’s authenticated GET health endpoint. A 2xx response
  means ready. The optional `APP_T3CODE_SERVER_HEALTH_URL` takes a `server` query parameter and uses the
  same response convention. Use HTTPS or loopback HTTP. The worker reports a missing health endpoint
  as a configuration issue and uses a ten-second timeout for a request. A queued check still
  unfinished after 60 seconds expires at the next heartbeat. Both updates carry the command id.
- A successful probe or confirmed outage updates the server or runtime reachability shown on Now.
  Credential and configuration errors have their own result text and preserve reachability.
- Connection test state is based on the key revision verified by the test. A test result is kept
  for display if the key was replaced while it ran. That result cannot establish connectivity
  for the replacement key.

- A snapshot with a new access revision clears the open form and erases its unsent fields. A
  refresh with the same access revision keeps the draft.
