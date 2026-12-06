# ADR 0002 · Local sign-in and write-only keys

2026-12-06. See [D-010](../decisions.md).

- **Accounts.** Use a lowercase login name as the display name. Derive password verifiers with
  asynchronous `node:crypto` scrypt (N=131072, r=8, p=1), a random 16-byte salt and a 32-byte hash.
  Compare in constant time and perform the same scrypt work with a dummy verifier for an unknown login.
  New passwords require at least 12 Unicode code points and at most 1024 UTF-8 bytes. Existing
  verifiers remain usable. Legacy user rows remain historical actors.
- **Bootstrap.** With the HTTP process stopped, build and run
  `node dist/auth/bootstrap.js "$DB_FILE" "$ADMIN_LOGIN" < "$PASSWORD_FILE"`. Supply the password
  through standard input from a private file outside the checkout. There is no default password.
  Bootstrap creates only the first account, in a database transaction. An admin creates further
  accounts and changes roles through authenticated requests. Disabling or demoting the last enabled
  admin is refused. There is no account deletion endpoint.
- **HTTP boundary.** Install `createAuthenticatedHandler` as the request listener for the production
  Node server, including static files, reads and both streams. The public sign-in page at
  `/sign-in` and its script and stylesheet can load without a session. The page submits JSON
  to `POST /api/auth/session`, the only public write. The same API path supports authenticated GET and DELETE for looking up
  the current viewer and signing out. Admin writes use `POST /api/auth/users` with name, password
  and role, and `PUT /api/auth/users/{id}/role` with role. Admins list accounts with
  `GET /api/auth/users`, reset a password with `PUT /api/auth/users/{id}/password` and `password`,
  disable or enable with `PUT /api/auth/users/{id}/enabled` and `enabled`, and sign an account out
  everywhere with `DELETE /api/auth/users/{id}/sessions`. Signed-in users change their own password
  with `PUT /api/auth/password` and `oldPassword` and `password`. Credentials are sent in bounded JSON.
  Viewers read, operators act, and admins manage accounts and replace keys. Route-specific permissions
  use `context.require` immediately before a protected operation, including after an asynchronous wait.
- **Host and CSRF.** Configure exact public HTTPS origins, one per host and port. The TLS proxy
  must preserve Host and keep the plain HTTP listener private. Forwarded request headers have no
  influence on security decisions. Every write, including sign-in and sign-out, requires an exact
  matching Origin. GET and HEAD handlers have no side effects. Loopback HTTP is supported for
  local development. The response policy denies framing and cross-origin resource loads, sets HSTS
  for HTTPS, and confines scripts and connections to the app origin. Inline styles support the
  existing meter widths.
- **Session lifecycle.** Use 256 bits of randomness and store only the SHA-256 digest in SQLite.
  Cookies are host-only, HttpOnly and SameSite=Strict. HTTPS uses a Secure `__Host-` cookie.
  Sessions expire after 12 hours. Sign-out deletes the token immediately and sign-in replaces any
  session presented by that browser. Each role change increments a revision. The signed-in browser
  keeps its cookie and takes the new role on the next request. The opaque `viewer.access` changes
  with the revision, so a stale stream request gets one reload. Use `context.openStream` and its
  writer for every replay, update and heartbeat. The writer rechecks access, and open streams close
  on a role change, sign-out or expiry. A password change preserves the current session and ends
  the account's other sessions. Admin password resets, disabling an account and signing it out
  everywhere end all of its sessions and immediately close their streams. Re-enabling permits
  a fresh sign-in. Account changes and session revocations commit together with their audit record.
- **Sign-in limits.** At most two scrypt jobs run at once. Sign-ins wait for a hash slot in
  arrival order, with space for 64 waiting requests and a 30-second wait per request. A full
  queue or an expired wait returns the same short 429 retry before looking up the account or
  checking the password. This is the only throttling exception for correct credentials.
  A failed sign-in releases its slot before waiting to send an empty 401. Delays start at
  125 ms and double up to four seconds independently for each socket address and each login.
  A failure waits for the longer delay. Known and unknown names use the same rules. Success
  skips the delay. Clients behind the same TLS proxy share its socket address. Forwarded
  headers are ignored. Delay history resets every five minutes and on process restart.
- **Keys.** Inject a versioned ring through `APP_SECRET_KEYS` (JSON from integer version to
  base64-encoded 32-byte key) and `APP_SECRET_KEY_VERSION` (current version). Keep it outside
  the repository and separate from database backups. AES-256-GCM uses a new 96-bit nonce per write
  and authenticates the name and version with the ciphertext. The production Settings adapter
  supplies registered key names and trusted provider tests. Those tests receive the key only for
  the duration of their call and must keep diagnostics free of credentials. The key store returns
  only metadata for reads and a fixed status for tests. Provider errors are discarded.
- **Rotation and audit.** With the HTTP process stopped, add a fresh version, switch the current
  version, then run `createKeyStore(...).rotate()` against the database with both versions loaded.
  Re-encryption and its audit rows commit together and preserve replacement metadata. Keep old
  master keys separately for backups that still require them. Account, role, settings, project,
  server and key mutations write audit rows in the same transaction. Session creation and explicit
  revocation are also audited. Every setting audit records its name and a changed marker.
  The audit value allowlist permits nonnegative safe integers for `policy.max_attempts` and
  `policy.max_nudges`. All other settings and value shapes contribute only the name and marker.
  Audit rows are append-only. No release shipped the earlier format, so a historical scrub is
  unnecessary. Expiry cleanup and key tests are transient operations.
