# Collect T3 Code agent usage

Copy [the example configuration](../../config/examples/agent-usage.json) to
`~/.config/agent-usage/config.json` and edit it there. Use `AGENT_USAGE_CONFIG` to choose another
private configuration file. Set `outputPath` to an absolute path in an existing private directory
outside the checkout. Use a stable, unique `name` for each server so reruns update its existing turns.
Set `repositories` to the GitHub repositories to check for later bugs, using `owner/repo` names.
This optional list uses the local `gh` command and its existing read access.

Omit `ssh` for a local database. For a remote database, use an OpenSSH host alias or a
`user@host` destination with an already trusted host key and non-interactive login.
`dbPath` defaults to `.t3/userdata/statev2.sqlite` under the account's home directory on that server.
If Node is absent from the SSH session's PATH, set `node` to its absolute path. The local reader
defaults to the collector's Node executable. Run with Node.js 22.18 or later in the 22 series,
or Node.js 24 or later, on macOS or Linux.

```sh
node scripts/ops/agent-usage/collect.mjs
```

`agent_usage` holds one row per server and provider turn. Each rerun updates the turns it can see
and preserves previously collected turns that T3 Code has since removed. Missing values are SQL
`NULL`. Input tokens already include cached input tokens. Use `usage_status` to identify partial
or unavailable reports. The role guess uses workflow step names first and thread titles as a
fallback. An agent start is inferred from subagent lineage or T3 Code's delegation or launch link.

`ticket_outcomes` holds one row per server and `ticket` workflow run, including its status and
the latest published pull request. Older tickets with no type or size have SQL `NULL` for those
fields. `ticket_threads` links runs to the threads used by their steps. Join it to
`ticket_outcomes` on `server` and `run_id`, and to `agent_usage` on `server` and `thread_id`.
Build, review fixes and repairs that share a thread count its usage once per run. Ticket titles
and pull request links are stored in the private output database.

`later_bug_count` counts issues labeled `bug` whose body has a line like `Caused by #123`.
Each bug counts once per referenced ticket. The pull request identifies the repository. For a
run without a pull request, the collector assumes it belongs to the configured repository when
the list has exactly one entry. The count stays SQL `NULL` until a repository can be matched and
queried successfully. A failed GitHub lookup warns and keeps that repository's previous counts,
and the collection exit status still reflects the server reads and writes.

`collection_status` shows the last collection attempt, last successful collection and latest error
for each server. Readers run concurrently with a 60-second deadline each. A failed reader leaves
its previous usage and workflow data intact while the remaining readers can still succeed.
The command exits with 0 when all servers succeed, 1 when any server fails, or 2 when setup fails.

## View the report

```sh
node scripts/ops/agent-usage/page.mjs
```

The command uses the same `AGENT_USAGE_CONFIG` and reads the local usage database without
contacting any servers. Open the `.html` file the command prints. It appends `.html` to the
database filename and replaces the report on each run. Keep the file private because it
includes collected titles and server names.

Highlights compare the last full UTC week with the four weeks before it. A server is overdue
after 48 hours without a successful collection. The project view combines matching project
titles across servers. Weekly time adds up individual runs. Ticket time measures elapsed time
from start to finish, and ticket tokens cover all linked threads. The report groups ticket runs
by their recorded build setup and counts repeat runs of the same issue once for the quality
sample size.
