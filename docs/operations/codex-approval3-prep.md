# Approval 3 readiness

**Status** The second fake-only native rehearsal returned `READY`, wrote a private report and confirmed worker exit. The live launcher and host-only broker have offline test coverage. Activation still requires Approval 3.

**Needed from you** Approve the data, throwaway repository and starting version, verified provider routes, SSH pins and private report path before authorizing the exact trial configuration. [Trial plan](codex-trial-plan.md)

## Progress

| Prerequisite | Status | Evidence or remaining work |
| --- | --- | --- |
| Runner host and deadline tool | Met | Verified Linux on the rehearsal host, OpenSSH, and a compatible timeout that stopped an inert process. |
| SSH runner setup | Offline runner passed | The real exchange and supervisor ran through a local SSH executable stand-in. Live inventory, host keys, authenticated SSH and the installed entry point remain pending. |
| Offline sandbox | Met for native capture | Bubblewrap provided private loopback and a private process view. The bridge checked that it had no outside interface or routes, no DNS resolution, and no host home. The only provider connection was the fake receiver's private socket. |
| Fresh session creation | Met offline | The runner provisioned and independently verified a native session. The native SSH worker resumed a copy of its sealed rollout using `exec resume`. |
| Approval 1 fixture rehearsal | Met | The earlier run passed fixture isolation, session selection, the 8,192-byte limit, and confirmed cancellation. |
| Native rehearsal and passing rerun | Met offline | The first run proved cancellation and measured the request. The second run passed the approved policy with the fixed reply, private report and confirmed exit. |
| Approval 2 request format | Approved | Use the measured structured Responses request format. |
| Approval 2 size limits | Approved | Cap incoming and rebuilt bodies at 65,536 bytes. |
| Approval 2 routes | Approved | Allow exactly one `POST /v1/responses` to the fake provider only. |
| Approval 2 account header | Forwarding declined | Block account-identifying headers. The fake receives the rebuilt body without incoming headers. |
| Host-only login broker | Built offline | The broker requires the live flag and owner approval before reading its private login. It pins each approved endpoint, handles refresh on the host and admits one model request per attempt. |
| Live launcher | Built offline | Offline tests check descriptor handoff, in-namespace mount policy, and independently recorded attempt reservations. The local inert `unshare` probe was denied a user namespace mapping. Verify that permission on the chosen host. |
| Approval 3 account and operator | Recorded | The owner operates the trial with a dedicated Codex account. |
| Approval 3 refresh and allowance | Policy recorded | The exact configuration may allow one pinned host-only refresh route and up to three attempts at the fixed turn. Check available allowance before activation. |
| Approval 3 activation | Needs owner | Approve the exact inputs, provider routes, host pins and report destination below. |

## Native rehearsal

Run `node src/runtime/runner/main.ts rehearse-codex <private-runner-config>` from the
task checkout with a disposable private state directory, the installed Codex
binary, and the GPT-6.2 Sol high-effort profile. The local command creates,
verifies and resumes a session in the Codex app-server at standard tier. The
fake receiver holds one request for cancellation and writes a redacted summary
to stdout. The command uses an empty checkout in the sandbox. Its configuration
rejects a reporting origin and existing runner journal.

- **Sender and saved conversation.** Codex CLI 0.174.0, sandbox PID `3`.
  The receiver closed its listener after the bridge connected and before
  Codex started. The bridge matched the request's TCP socket inode to the
  child and checked its executable against the sealed binary bind. That
  process read and resumed the sealed saved conversation. Exact session
  evidence stayed in the private rehearsal output.
  Codex requires the same provider name at creation and resume, so the runner
  establishes the fake-provider configuration before creating the session. This
  run removed the disposable native store after confirming exit.
- **Request size and contents.** The fake receiver saw `POST /v1/responses`
  with a 51,620-byte JSON body. It had five input items, including two tool
  namespaces, developer and user messages, and the fixed prompt. Text inside
  message items totaled 29,455 bytes. The body requested high reasoning effort,
  streaming, and `store: false`, with fields for client metadata, caching and
  tool selection. It had no separate `instructions`, `tools` or
  `max_output_tokens` field.
- **Headers (names only).** `accept`, `accept-encoding`, `content-length`,
  `content-type`, `host`, `originator`, `session-id`, `thread-id`,
  `user-agent`, `x-client-request-id`, `x-codex-beta-features`,
  `x-codex-exclude`, `x-codex-exclude-stream-fields`,
  `x-codex-turn-metadata`, `x-codex-window-id` and
  `x-openai-internal-codex-responses-lite`. No authorization or account header
  was present. Session and request identifier values stayed private.
- **Cancellation and exit.** The sender reported the turn interrupted and the
  fake connection closed before the supervisor ended app-server input. The
  supervisor reaped the sandbox. This was a capture and interruption run.
  The second rehearsal below covers the reply and SSH `exec resume` path.
- **Check setup incident.** During an initial type check, npm's update notifier
  made a public registry request outside the rehearsal. That environment held
  no trial data or login material. Subsequent full checks disabled the notifier
  and ran without an external route.

## Approval 2 decisions

The owner approved these dispositions on **2026-12-08**. They apply to the fake
provider only. [Decision D-021](../decisions.md)

| Yes or no decision | Recorded decision and evidence |
| --- | --- |
| Request format | **Yes.** Accept the measured Responses JSON envelope and structured input for the fixed offline turn. Both entry points validate and rebuild the request from recognized fields, including message text, tool specifications, client metadata and cache identifiers. Require the pinned model, high effort, streaming and `store: false`. |
| Size limit | **Yes.** Cap both the incoming body and the rebuilt outbound body at **65,536 bytes** for the next offline run. The 51,620-byte measurement exceeded 8,192 bytes by 43,428 bytes. The proposed cap leaves 13,916 bytes for this fixed turn. |
| Routes and actions | **Yes.** Permit one streaming `POST /v1/responses` through the fake private socket. Refuse other destinations, routes, methods, retries, refresh, redirects and upgrades in this run. Codex made exactly one observed request on that route. Verify live model and optional refresh addresses separately for Approval 3. |
| Account-identifying header forwarding | **No.** Keep dropping `chatgpt-account-id`, `authorization` and worker-supplied session identifiers. The fixture tests dropping the account header. Native fake-provider traffic included session and request identifiers and carried no account header. Any later exception needs explicit approval for a host-owned account value. |

## Second offline rehearsal

On **2026-12-08** the SSH transport invoked the real runner exchange and
supervisor through its local test executable. The runner used a disposable Git
checkout and the host's Codex CLI 0.174.0. The local transport required no SSH
session, provider login, or credential. The worker had a private network with
only loopback and a preconnected bridge to the fake provider socket.

- Codex `exec resume` loaded the verified saved conversation. The bridge
  attributed the request to native sandbox PID `3`. The supervisor kept
  the session and rollout evidence private.
- The receiver admitted one `POST /v1/responses`. The incoming and rebuilt
  bodies each measured **51,769 bytes**. The fake received the validated body
  without headers. Boundary checks accepted 65,536 bytes and rejected 65,537
  bytes, a different route or method, and the former plain-string format.
- The native worker read the fake event stream and emitted exactly `READY`.
  The SSH runner reported the worker stopped. The supervisor also checked the
  recorded sandbox process was gone and published the report and completion
  together in the owner-only journal. Cancellation that commits first prevents
  report publication. The isolated build reported its optional
  Code Mode helper unavailable and proceeded with the fixed text turn.

The fake-only runner profile requires explicit `offlineCodexRehearsal: true`
in a private configuration and a fresh journal. It reserves a single turn and
disables the remote report relay. Use
`node src/runtime/runner/main.ts read-rehearsal-report <private-runner-config>`
to read the completed report locally. The approved attempt leaves the saved store
sealed on the runner until the disposable rehearsal state is removed.

## Recorded owner decisions

On **2026-12-08 and 2026-12-09**, the owner chose the following for Approval 3. These choices establish trial policy. Activation still requires explicit approval of the exact configuration and evidence below. [Decision D-022](../decisions.md)

- **Account and operator** Use a dedicated trial Codex account. The owner is the Trial Operator. Confirm the dedicated account and allowance privately before activation.
- **Refresh** Approve one extra pinned provider route in principle. The host may enable it in the exact owner-approved configuration. The broker logs a pending refresh in its private ledger before sending the grant and saves rotation even if the worker disconnects. An unresolved refresh requires owner re-login or reconciliation. Both modes require 60 seconds of access-token life at startup.
- **Allowance** Permit up to three attempts total for `Reply with exactly READY.`, GPT-6.2 Sol, high effort, standard speed. Each reserved attempt counts even if launch fails or the broker restarts. The broker markers and the independently retained trial ledger must agree. A later attempt waits until the previous worker group is gone. Stop on a boundary failure or unclear outcome and resolve the attempt before considering another.

## Remaining owner decisions

| Decision | Proposed default |
| --- | --- |
| Data sent | Approve only the fixed prompt, rehearsed instructions, tool definitions, selected saved history, request metadata and any text from the approved throwaway checkout that the turn includes. Keep the 65,536-byte limit and omit account-identifying worker headers. |
| Throwaway repository and starting version | Start from one local disposable, read-only checkout containing only a harmless README. Record its exact starting commit and use a freshly rehearsed saved session. |
| Verified provider routes | Verify and approve the model hostname, path, public IPv4 pins and TLS trust-bundle digest. Proposed model route is `chatgpt.com` on TCP 443 at `/backend-api/codex/responses`. If enabling refresh, verify its separate host, path, pins and client grant before approval. The proposed route is `auth.openai.com` on TCP 443 at `/oauth/token`. Keep account-header forwarding out of the configuration. |
| Host SSH pins and private report path | Pin the chosen host key out of band in a dedicated known-hosts file. Pin the journal identity and fixed runner entry point. Use `reports/codex-trial.json` under the host operator’s owner-only state directory, outside Git and worker mounts, with the report at mode `0600`. |

## Next

The Trial Operator verifies the private mount namespace, pinned descriptor handoff, host egress rules, native sender attribution, saved session compatibility and private report handling on the chosen host. The launcher requires Linux user and mount namespace permissions for `unshare` and Bubblewrap. The operator prepares the owner-only trial ledger outside the broker directory and presents its identity and initial digest, the exact configuration, dedicated account and allowance for Approval 3 before preparing the live login or sending a provider request.

## Details

- **Host broker** Only the per-attempt socket is mounted in the worker. The broker keeps its private, persistent mount separate and releases only a locally built fixed reply. It holds the trial lock through worker cleanup in an independently retained directory. [Broker design](../design/cli-runtime.md#approval-3-host-broker)
- **Offline evidence** Tests cover launcher death, restart-safe attempt limits, worker descriptor handoff, refresh rotation and crash cleanup, route pins, redirects, error redaction and default denial. The tests use a fake provider and synthetic login data.
