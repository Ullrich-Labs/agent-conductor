# Codex live run: owner checklist

**Status** The offline rehearsals passed. The live run still needs host setup, a dedicated login and Approval 3. Nothing here sends a provider request.

**Needed from you** Work through Part A in order. An agent can do everything in Part B. Decide the open items in Part D (defaults proposed).

Background: [Approval 3 readiness](codex-approval3-prep.md), [trial plan](codex-trial-plan.md), [broker design](../design/cli-runtime.md#approval-3-host-broker), decisions D-021 and D-022 in the [decision register](../decisions.md).

## Part A. What only you can do

Do these on the trial host, signed in as the host account that will run the broker (the "broker user"). Never paste login contents into chat, Git or a ticket.

1. **Pick the trial host.** It must be Linux with Bubblewrap and allow private namespaces. The current rehearsal host passes the namespace check in Part C. Run the check on any other host you choose.
2. **Create the dedicated trial account.** Use a Codex subscription separate from your main account (D-022). Check its remaining allowance privately. Three attempts at the fixed turn must fit.
3. **Let an agent create the private folders** (Part B, step 1). Expect two folders outside Git, both yours and closed to others:
   - **Broker folder**, for example `~/.local/state/codex-trial/broker` (mode `700`). It holds the configuration, the trust bundle, the login, the spent markers, the approval file and the local connection point.
   - **Attempt record folder**, for example `~/.local/state/codex-trial/ledger` (mode `700`). It is a separate folder, not inside the broker folder. It holds the attempt record file `ledger.json` (mode `600`).
   - Every parent folder must belong to you or to the system administrator, and no one else may write to it. Neither folder may sit inside a Git checkout or anything the worker sees.
4. **Sign in with the dedicated account, only after Approval 3.** Sign in to Codex in a throwaway Codex home, never in your normal one:
   `CODEX_HOME=$(mktemp -d) codex login` and complete the browser sign-in with the **trial** account.
   Then move the login into the broker folder and lock it down:
   `mv "$CODEX_HOME/auth.json" ~/.local/state/codex-trial/broker/auth.json && chmod 600 ~/.local/state/codex-trial/broker/auth.json`
   Delete the throwaway home afterwards. The file must be a plain file you own, mode `600`, with no other links to it. The broker reads it only after the live switch and your approval file are both present. The token must have at least 60 seconds of life left at start.
5. **Review the exact configuration** the agent prepared (Part B, step 4). Check each line:
   - `live: true` and the expected trial `account` name.
   - `responses`: the model host, path and the public IPv4 addresses you approved.
   - `caSha256`: the fingerprint of the trust bundle file `provider-ca.pem` in the broker folder.
   - `attemptLimit`: `3` or fewer.
   - `attemptState`: the attempt record path, a fresh ID, the identities of both folders, and the fingerprint of the starting attempt record (`spent: 0`, `refreshPending: false`).
   - `allowRefresh` and `refresh` appear **only** if you approve the refresh route. Leave both out to say no.
   - No account-header forwarding setting appears (D-021).
6. **Create the approval file yourself. This is the go switch.** It contains the SHA-256 fingerprint of the folder path, a zero byte and the exact configuration bytes. Run, replacing the two paths:
   ```sh
   DIR=/home/<you>/.local/state/codex-trial/broker
   CFG="$DIR/trial-config.json"
   umask 077
   { printf '%s\0' "$DIR"; cat "$CFG"; } | sha256sum | cut -d' ' -f1 > "$DIR/owner-approval"
   chmod 600 "$DIR/owner-approval"
   ```
   Use the exact folder path, with no trailing slash and no symbolic links. Any later edit to the configuration invalidates the approval. Agents must not create this file.
7. **Record Approval 3.** Answer yes or no to each of the eight items in the [Approval 3 checklist](codex-trial-plan.md#approval-3-checklist).
8. **Afterwards**, delete or rotate the trial login and remove the approval file.

## Part B. What an agent can do for you

1. Create both private folders with the right owner and permissions, and check every parent folder.
2. Write the starting attempt record (`id`, `spent: 0`, `refreshPending: false`, mode `600`) and record its fingerprint and both folder identities.
3. Look up and check the model route (and refresh route if wanted): host, path, public IPv4 addresses and trust bundle. Save the bundle as `provider-ca.pem` with its fingerprint. These are lookups only, with no request to the model.
4. Draft the exact configuration file and a plain-words summary for your review.
5. Build the throwaway repository (one harmless README), record its starting commit, and prepare a freshly rehearsed saved session for it.
6. Check the host: Bubblewrap, private namespaces, outbound network rules for the resolver and the pinned addresses, and the private report folder.
7. Set up the SSH host-key pin and the private report path (Part D).
8. Prepare the local `run-live-codex` command and the companion `operator.json` for owner review.
9. After the run: write the result, allowance change and cleanup record, and tear down the test files.

Agents never read the real login, never create the approval file, and never send a provider request without your Approval 3.

### Operator command

After Part A and Approval 3, run this on the trial host as the broker user. Use
the absolute Node and runner paths recorded for the trial.

```sh
env -i PATH=/usr/bin:/bin LANG=C /absolute/path/to/node /approved/checkout/src/runtime/runner/main.ts run-live-codex /private/state/broker/trial-config.json
```

The exact `trial-config.json` includes `operatorSha256`, the SHA-256 of the private
`operator.json` beside it. The companion file pins the named host, the full
runner source or build tree, the native executable, the saved session, the
README commit and content, and the private report folder identity. The command
compares the dedicated `known_hosts` pin with the ED25519 key the host's local
SSH service currently presents. The companion also pins the verified resolver
and the reviewed host firewall rules. Review the effective outbound rules
for the broker user, including the resolver and each provider address on TCP
443. The command compares the rules against
`sudo -n /usr/sbin/nft -s list ruleset` and requires permission to read them.

The launcher requires one-use proof from the operator command. It hands the
worker the verified executable and a read-only copy of the README. Git
metadata stays on the host. The worker's private mount namespace checks the
broker, ledger and report folder identities. The broker must have a separate
mount backed by a durable filesystem. The report appears in
`reports/codex-trial.json` beside the broker folder. A pending or unconfirmed
report needs owner reconciliation before another attempt.

## Part C. Private namespaces on the current host

The owner installed the AppArmor profile `/etc/apparmor.d/unshare-userns` on 2026-12-09. On the current rehearsal host, `unshare --user --map-root-user --mount true` now succeeds. The launcher's `--map-current-user` check also succeeds.

Before the profile was installed, the launcher's `unshare --user --map-current-user --mount` command failed with `write failed /proc/self/uid_map: Operation not permitted`. AppArmor limited the permissions of `unshare` inside its new namespace. Bubblewrap already had its own AppArmor profile allowing user namespaces.

Settings observed during the failure:

| Setting | Value | Meaning |
| --- | --- | --- |
| `kernel.apparmor_restrict_unprivileged_userns` | `1` | A program without its own profile gets a private namespace with no rights inside it, so it cannot set up the user mapping or mounts. |
| `kernel.apparmor_restrict_unprivileged_unconfined` | `1` | Related tightening. |
| `kernel.unprivileged_userns_clone` | `1` | Namespaces are allowed in general. |
| `user.max_user_namespaces`, `user.max_mnt_namespaces` | `109806` each | Namespace limits were available. |
| Container or VM | none | The session ran directly on the host with no seccomp filter. |

The profile allows local users to create private namespaces with `/usr/bin/unshare`. If another Ubuntu trial host has the same failure, its administrator can install the same profile.

```sh
sudo tee /etc/apparmor.d/unshare-userns >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile unshare-userns /usr/bin/unshare flags=(unconfined) {
  userns,
  include if exists <local/unshare-userns>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/unshare-userns
```

Run `unshare --user --map-current-user --mount --propagation private -- /bin/true` as the broker user. The agent then verifies that the launcher runs the mount verifier and starts Bubblewrap inside the private namespace with synthetic fixtures.

To remove the profile, run `sudo rm /etc/apparmor.d/unshare-userns && sudo aa-remove-unknown`.

**Broader alternative (not recommended).** `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` turns the restriction off for every program until the next restart.

## Part D. Open decisions and proposed defaults

| Decision | Proposed default |
| --- | --- |
| Data sent | Only the fixed prompt `Reply with exactly READY.`, the rehearsed instructions, tool definitions, the selected saved history, request metadata, and any text from the throwaway checkout that the turn reads. Keep the 65,536-byte cap and no account headers. |
| Throwaway repository and starting commit | One local, read-only throwaway checkout with only a harmless README. Record its exact commit and use a fresh rehearsed saved session. |
| Verified model route | `chatgpt.com`, TCP 443, `/backend-api/codex/responses`, with verified public IPv4 pins and trust-bundle fingerprint. Refresh off by default. If on: `auth.openai.com`, TCP 443, `/oauth/token`, with its own pins and client ID. |
| SSH pins | Pin the trial host key out of band in a dedicated known-hosts file. Pin the attempt record identity and the fixed runner entry point. |
| Private report path | `reports/codex-trial.json` in the broker user's private state folder, outside Git and worker mounts, mode `600`. |
| Trial host | The current rehearsal host. A separate host must pass the Part C checks. |

## Next

Approve or change the Part D defaults. An agent then does Part B steps 1 to 8 and brings back the exact configuration for your review (Part A, step 5).
