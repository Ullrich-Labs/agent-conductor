# Collect T3 Code agent usage

Copy [the example configuration](../../config/examples/agent-usage.json) to
`~/.config/agent-usage/config.json` and edit it there. Use `AGENT_USAGE_CONFIG` to choose another
private configuration file. Set `outputPath` to an absolute path in an existing private directory
outside the checkout. Use a stable, unique `name` for each server so reruns update its existing turns.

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

`collection_status` shows the last collection attempt, last successful collection and latest error
for each server. Readers run concurrently with a 60-second deadline each. A failed reader leaves
its previous rows intact while the remaining readers can still succeed. The command exits with 0
when all servers succeed, 1 when any server fails, or 2 when setup fails.
