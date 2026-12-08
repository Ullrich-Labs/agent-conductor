# Approval 3 readiness

**Status** The second fake-only native rehearsal passed under Approval 2. Codex returned `READY`, the SSH runner wrote a private report, and the worker exited. Live use remains gated by Approval 3.

**Needed from you** The owner is the approved Trial Operator. Approval 2 was recorded on 2026-12-08. The owner still needs to decide Approval 3. [Trial plan](codex-trial-plan.md)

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
| Approval 3 host and operator | Needs owner | Approve the host and the operator for the live trial. |
| Approval 3 account | Needs owner | Approve the named subscription and authorize the operator to prepare the host-side login when permitted. |
| Approval 3 repository | Needs owner | Approve the secret-free throwaway repository, exact starting version and private report. |
| Approval 3 data | Needs owner | Approve sending instructions, tool descriptions, saved history and repository text seen in the native rehearsal. |
| Approval 3 model route | Needs owner | Approve the verified model address after the operator verifies it. |
| Approval 3 refresh route | Needs owner | Approve the verified refresh address, or decline and have the operator verify the current login has more than 60 seconds left. |
| Approval 3 allowance | Needs owner | Check available allowance and approve one metered GPT-6.2 Sol request attempt at high effort and standard tier. |
| Approval 3 account terms | Needs owner | Accept the restriction risk to the shared Sol/Astra subscription or decline. |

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

## Next

Before the live decision, verify the live runner inventory and pinned entry
point, the host-only broker and route policy, private report delivery, and
provider-name compatibility with the disposable session selected for the live
trial. Complete the Approval 3 checklist before preparing any live login or
sending a request. The proposed prompt is `Reply with exactly READY.`

## Details

- **Code task** Verify the installed entry point and live report delivery under the pinned SSH setup. The offline test used the real supervisor with a local transport and an owner-only report file. [Worker](../../src/runtime/runner/worker.ts)
- **Code task** Build the host-only login broker and provider-only outbound rules for approved TLS hosts and routes. The current broker is a local fixture. Live credential handling, optional refresh, route verification, and a one-attempt stop rule remain open. [Broker](../../src/runtime/runner/codex-login-broker.ts), [technical design](../design/cli-runtime.md#codex-first-provider-trial)
- **Owner action** Decide Approval 3 after the live prerequisites are verified. A successful live attempt needs the fixed word, private report, confirmed exit, allowance record and cleanup.
- **Operator setup** Pin the SSH host key and journal identity, configure the fixed runner entry point, approve the secret-free trial copy and verify the private report path. Before launch the operator checks the approved account, routes and allowance.
- **Preparation base** The worktree used cached `origin/main` at `3bd5d25a88fc4079338066dce5edf21cb88729cd`. An earlier anonymous fetch in the same checkout had confirmed that revision.
