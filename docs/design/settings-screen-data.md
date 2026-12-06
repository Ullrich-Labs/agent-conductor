# What the Settings screens need from the server

Status: design for slice 1. Draft for review. It is the contract between the server (task 9, with sign-in from task 7)
and the Settings screens (task 11). Both build to this document; a change to it is a change to both.

Read [now-screen-data.md](now-screen-data.md) first: this contract uses the same snapshot-and-stream pattern, the
same stream rules and the same screen logic. Only what differs is written here. "The app" means this project.

## 1. Summary

- Settings shows four sections: **Connections** (GitHub, the agent runtime), **Projects** (repository, rules
  defaults), **Servers** (slots per role, enable or disable, reachability) and the **Audit log** (read-only).
- The screens make **one snapshot request** and follow **one stream of small changes**, exactly as the Now screen
  does (Now contract sections 3.2 and 3.3). The settings stream has its own `boot`, `seq` and ring buffer.
- **Keys are write-only.** No request ever returns a key, a part of a key, its length or a hash of it. The
  snapshot says only whether a key is set, when it was replaced and by whom. A key can be replaced, never read.
- Each connection, project and server has a **Test** button. A test runs on the server; its result (pass or fail,
  with one sentence) arrives on the stream.
- **The server derives everything that depends on a rule**: states, lines, the checklist, which commands are
  allowed and why not. The screens show what they get.
- Every change to settings, keys, projects and servers writes one `audit` row. Tests are not changes and write none.

| Request | Purpose |
|---|---|
| `GET /api/settings` | The snapshot (section 2) |
| `GET /api/settings/stream?boot=…&after=…&access=…` | The live changes (section 3), as server-sent events |
| `POST /api/settings/command` | Body: one `SettingsCommand` (section 4) |

A post returns `202 Accepted` or an error (section 4.2). As on the Now screen, the screen does **not** change its
state on a post: the button or form shows as pending until the resulting change arrives on the stream.

## 2. The snapshot

```ts
type Role = "viewer" | "operator" | "admin";

interface SettingsSnapshot {
  boot: string;
  seq: number;
  serverTime: Ms;
  timezone: string;
  viewer: { role: Role; access: string };      // as on the Now screen
  checklist: ChecklistItem[];                  // setup steps, in a fixed order
  connections: ConnectionView[];               // fixed order: "github", then runtimes by name
  projects: SettingsProject[];                 // by name, disabled ones too
  servers: SettingsServer[];                   // by name, disabled ones too
  audit: AuditEntry[];                         // highest id first, at most 50
  choices: Choices;
  create: { project: CommandView; server: CommandView };   // "Add project", "Add server"
}

interface ChecklistItem { id: string; text: string; done: boolean }   // text written by the server

interface CommandView {
  command: CommandName;
  enabled: boolean;              // per viewer
  disabledText: string | null;   // per viewer
}

type CommandName =
  | "test" | "key.replace" | "project.add" | "project.edit" | "server.add" | "server.edit" | "server.set_enabled" | "server.pair";

interface TestView {
  state: "running" | "passed" | "failed";
  startedAt: Ms;
  finishedAt: Ms | null;         // null while running
  text: string;                  // one sentence, written by the server
}

interface Choices {
  models: string[];              // for the rules defaults
  maxSlotsPerRole: number;       // slice 1: 8
  maxParallelLimit: number;      // slice 1: 10
  maxFixRounds: number;          // slice 1: 10
}
```

### 2.1 Connections and keys

```ts
interface ConnectionView {
  id: string;                    // "github", "runtime.t3code"; stable
  kind: "github" | "agent_runtime";
  name: string;                  // "GitHub", "Agent runtime: T3 Code"
  state: "not_set_up" | "untested" | "connected" | "failing";
  line: string;                  // what it can do or why it fails, written by the server
  keys: KeyView[];
  test: TestView | null;         // the latest test; null if never tested
  commands: CommandView[];       // "test", "key.replace"
}

interface KeyView {
  name: string;                  // "token"; stable, used in key.replace
  label: string;                 // "Token", "Access token"
  set: boolean;
  updatedAt: Ms | null;
  updatedBy: string | null;      // display name
}
```

`state` is derived: `not_set_up` while a key is not set; else `untested` while there is no test that finished after
the latest key change; else `connected` or `failing` from that test. A running test does not change `state`.

### 2.2 Projects

```ts
interface SettingsProject {
  id: Id;
  name: string;                  // the repository name part
  repo: string;                  // "owner/name"
  url: string;                   // the repository page
  defaultBranch: string;
  enabled: boolean;
  rules: RulesDefaults;
  line: string;                  // "4 cards open · Batch 7 running", written by the server
  test: TestView | null;         // can the GitHub key read issues in this repository?
  commands: CommandView[];       // "test", "project.edit"
}

interface RulesDefaults {
  parallelLimit: number;         // for new batches, 1 to choices.maxParallelLimit
  maxFixRounds: number;          // 0 to choices.maxFixRounds
  workModel: string;             // one of choices.models
  reviewModel: string;           // one of choices.models
}
```

A project test verifies issue read access. The passing result says that the GitHub key can read issues in the repository.

The rules editor (routing by size and risk) is not part of slice 1; these are the project's plain defaults.

### 2.3 Servers

```ts
interface SettingsServer {
  id: Id;
  name: string;
  enabled: boolean;
  state: "ok" | "unreachable" | "disabled";    // as on the Now screen
  checkedAt: Ms | null;          // timestamp of the displayed reachability observation
  identityState?: "unpaired" | "paired" | "mismatch"; // configured runtimes with pairing support
  slots: Record<SlotRole, { total: number; busy: number }>;   // total: not retired; busy: open leases
  line: string;                  // "2 runs open · reachable over SSH", written by the server
  test: TestView | null;         // the latest reachability test started from this screen
  commands: CommandView[];       // "test", "server.edit", "server.set_enabled", and pairing when needed
}
```

#A successful reachability test marks the server reachable. A connection refusal, network timeout,
or service-unavailable response marks it unreachable. Credential and configuration errors leave
the last reachability state and timestamp in place. The test text explains the outcome.

Operators pair an unpaired runtime or choose **Pair again** when its identity changes. The app
binds the request to the first probed identity, then verifies it again during the authenticated test.
An interrupted request whose identity was never bound requires a fresh operator action.
Test success, the trusted pin, and the audit entry commit together. Each configured environment
allows one attempt per 30 seconds and five per UTC day. Rate-limited requests increment a counter.

## 2.4 Audit log

```ts
interface AuditEntry {
  id: Id;
  at: Ms;
  user: string;                  // display name
  action: string;                // "Replaced key", "Changed slots", written by the server
  target: string;                // "GitHub token", "linux-1"
  detail: string | null;         // "worker 2 → 3"; never a key or any part of one
}
```

## 3. Live changes

Messages, the stream request, beats, reloads and the screen's handling are those of Now contract sections 3.1 to 3.3,
with these ops:

```ts
type SettingsOp =
  | { op: "connection.put"; connection: ConnectionView }
  | { op: "project.put"; project: SettingsProject }
  | { op: "server.put"; server: SettingsServer }
  | { op: "checklist.put"; checklist: ChecklistItem[] }
  | { op: "create.put"; create: SettingsSnapshot["create"] }
  | { op: "audit.add"; entry: AuditEntry };
```

- There are no drops: nothing is deleted in normal use. A project or server is disabled, not removed.
- A put replaces by id or adds, and keeps the order of section 2. `audit.add` inserts by id, ignores an id it has
  and keeps the 50 highest.
- Rule 2 of the Now contract applies: a key change sends `connection.put` and the `checklist.put` if the checklist
  changed; a lease change sends `server.put`; every write sends its `audit.add`.
- Rule 7 applies: **stored messages are the same for every viewer**. The ring buffer holds `commands` and `create`
  with the state-based value only (section 5, "state" column); each stream fills in the role's restriction at send
  time, and so does the snapshot. A role change closes the stream as on the Now screen.
- A test sends two changes: one when it starts (`test.state` `running`), one when it ends.
- A change message that carries out a command has that command's `commandId` (section 4), if it was sent:
  `{ type: "change", …, ops, commandId?: string }`. Other changes have none.

## 4. Commands

```ts
type SettingsCommand =
  | { command: "test"; target: "connection" | "project" | "server"; id: string | Id }
  | { command: "key.replace"; connectionId: string; key: string; value: string }
  | { command: "project.add"; repo: string; defaultBranch: string; rules: RulesDefaults }
  | { command: "project.edit"; id: Id; defaultBranch: string; enabled: boolean; rules: RulesDefaults }
  | { command: "server.add"; name: string; slots: Record<SlotRole, number> }
  | { command: "server.edit"; id: Id; slots: Record<SlotRole, number> }
  | { command: "server.set_enabled"; id: Id; enabled: boolean }
  | { command: "server.pair"; id: Id };
```

Every command may carry `commandId`: 1 to 64 of `A-Z a-z 0-9 _ -`, chosen by the screen, unique per page load. The
changes the command causes carry it back (section 3), so the screen knows which change answers which post. A
`commandId` of another type or shape gets `400`.

### 4.1 What the server checks

| Command | Checks (the server's own; the screen only adds HTML limits from `choices` and `busy`) |
|---|---|
| `test` | No test of that target is running. A connection test needs every key set |
| `key.replace` | The connection and key exist; `value` is 1 to 4,000 characters with no line break. The value is encrypted and stored; it is never logged, echoed, put in an error, the audit or the stream |
| `project.add` | `repo` matches `owner/name` and is not already a project; `defaultBranch` is a valid branch name; rules in range |
| `project.edit` | As `project.add`; `repo` cannot change |
| `server.add` | `name` is 1 to 40 of `a-z`, `0-9`, `-`, starts with a letter or digit, and is not taken; slots in range |
| `server.edit` | Each role's slots are at least its `busy` count (data model rule 6) and at most `maxSlotsPerRole`. Lowering retires the highest free slots; raising adds slots |
| `server.set_enabled` | None. Disabling stops new runs; open runs finish |
| `server.pair` | An authenticated pairing test must pass before the trusted identity changes |

The checks and the write are one atomic step: the server checks the state again when it writes, so of two commands
that only one may pass (the same name twice, two test starts), the second gets `409` with its sentence.

### 4.2 Answers

| Status | When | Body |
|---|---|---|
| `202` | Accepted; the change follows on the stream | none |
| `400` | Not JSON, unknown command (or not a string), missing field, malformed `commandId` | `{ error: string, field: string \| null }` |
| `401` | No valid session | none |
| `403` | The role does not allow the command | `{ error: string, field: null }` |
| `409` | The state does not allow it now (a test running, slots below busy, name taken) | `{ error, field }` |
| `422` | A value is out of range or malformed | `{ error, field }` |
| `429` | The configured environment has reached a pairing limit | `{ error, field }` |

An edit that changes nothing gets `409` "Nothing changed."; the screen closes a form without posting when its values
equal the current ones. `error` is one sentence for the screen. `field` names the form field it belongs to, if any.

## 5. Roles

| Command | viewer | operator | admin | State-based (stored, every role) |
|---|---|---|---|---|
| `test` | no | yes | yes | Disabled while a test of the target runs ("A test is running."), and on a connection with a key not set ("Add the key first.") |
| `server.set_enabled` | no | yes | yes | Never |
| `server.pair` | no | yes | yes | Disabled while a test is running |
| `key.replace`, `project.add`, `project.edit`, `server.add`, `server.edit` | no | no | yes | Never |

Disabled texts for roles: viewer "Viewers can look but not change settings."; operator "Only an admin can change
this." A role restriction replaces the state-based text. Every role sees every section, the audit log included, and
no role sees a key.

## 6. What the screens do

The Now contract's section 5 applies. In addition:

- Each section is one view under `/settings`, picked by the address fragment (`#connections`, `#projects`,
  `#servers`, `#audit`), so it survives live updates and reloads.
- **One form at a time.** "Replace key", "Edit", "Add project" and "Add server" open one form in place; focus moves
  into it; Esc or Cancel closes it and returns focus to the button that opened it. The form stays open, with its
  typed values, focus and caret, across live updates. It closes when the change carrying its own `commandId`
  arrives, and stays open with the `error` on a failed post. Other changes to the same object do not close it.
- **Key fields** are password inputs with autocomplete off. The value is cleared from the page as soon as it is
  sent, kept nowhere else, and never shown again.
- A test result shows as text next to its button: "Passed · 14:06" or "Failed · 14:06", then the sentence.
- Links from the server (`url`) follow only http(s) and same-origin paths, as on the Now screen.
- Lines that do not fit end with an ellipsis; the full text is in a tooltip.

## 7. Sample data rules for tests

The running app serves SQLite snapshots. The scenarios under `test/fixtures/settings/` exercise the same contract.

1. **Same types**, from `src/settings/contract.ts`. Scenarios: `normal` (admin), `edges` (admin), `operator` and
   `viewer` (the `edges` data with that role), `empty` (admin, a fresh installation).
2. **Neutral store.** The sample server stores neutral objects and fills in role restrictions per stream and per
   snapshot (section 3). A test checks that stored messages are identical for every role.
3. **No key anywhere.** A test sends `key.replace` and checks that the value is in no snapshot, message, audit entry
   or error.
4. **Consistent.** `busy` ≤ `total` ≤ `maxSlotsPerRole`; a disabled server has state `disabled`; a connection's
   `state` follows section 2.1; a running test has `finishedAt` null and its `test` command disabled; rules defaults
   are in range and their models are in `choices.models`.
5. **Public repository.** Invented names only, as in Now contract section 7, rule 8.

### 7.1 States the sample data must show

| Area | States |
|---|---|
| Connections | Connected and tested; `untested` (key replaced after the last test); `failing` with its sentence; `not_set_up` (test disabled) |
| Projects | Enabled with a passed test; disabled; a failed test |
| Servers | Busy slots; a disabled server; an unreachable server with a failed test; a server with a gate slot; a test running |
| Checklist | All done (`normal`); some open (`edges`, `empty`) |
| Audit | Entries of every action; none (`empty`) |
| Roles | `viewer`: every command disabled with the viewer text; `operator`: tests, pairing and enable/disable allowed, the rest disabled with the operator text; `admin` in `normal` and `edges` |
| Empty | No projects, no servers, no audit, connections not set up |
| Live | In `normal`, a short loop: a lease starts and ends, a reachability check, an audit entry by another admin |

## 8. Open points

1. **Adding a server** creates its slots only. How the app learns to reach it (SSH details, or the runtime's list of
   linked servers) is decided with the server collector in slice 2; until then the test asks the agent runtime.
2. **Rules defaults** per project overlap with the global policy (`maxFixRounds`). Proposal: the project value wins;
   the policy value is the default for new projects.
3. **Who changed a key** is shown by display name. Task 7 decides whether display names or sign-in names are stored.
