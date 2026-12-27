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
fallback. Subagent lineage, delegation and launch links, and the `workflowRun` marker on a T3
Code thread all count as agent starts. The next collection corrects older rows for turns still
in the source database.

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

The weekly report appears at the top. It explains what went well, what went wrong, and what
to improve next. Open **Older weekly reports** to see previous weeks. T3 Code generates the
report on Mondays after the daily refresh. Rerunning a week replaces its row in the private
`weekly_reports` table. Keep the reports and their inputs private.

`node scripts/ops/agent-usage/weekly.mjs facts` reads the last full UTC week and compares it with
the four previous weeks. Use `--week YYYY-MM-DD` to select a completed week by its Monday. Runs
count by start time and tickets by end time when known. Missing measurements and stale
collections are flagged. The workflow passes only these facts to Opus with tools disabled.

Highlights name the biggest change in runs, time or tokens for a project or thread origin.
They compare the last full UTC week with the previous four-week average when the group has
at least 50 runs in each week. Time and token comparisons require complete measurements.
A server is overdue after 48 hours without a successful collection.

Weekly usage starts on All projects. Use the project selector to change both the token chart
and the weekly table. Matching project titles are combined across servers. The All projects view
also works with JavaScript disabled. Solid bars show main threads and hatched bars show
agent-started threads. Open **Weekly table** for run counts, summed run time, tokens, and shares
of recorded values. The table also includes rows whose week or origin is unknown.
The report rounds displayed numbers and counts missing values once for each view or section.

Model comparisons show median time and tokens per thread for each role and setup, using
complete measurements. Open **Few examples** for setups with fewer than 10 threads.
Tickets and problems show the five newest entries first. Expand the older entries or open
**Outcomes by build setup** for ticket totals and medians. Ticket time includes waits and
ticket tokens cover all linked threads. Repeat runs of the same issue count once for a
setup's quality sample size.
