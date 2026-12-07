# SSH inventory prototype

Run the standalone collector on demand with Node.js and OpenSSH. It reads a private JSON file with
one to eight hosts and up to eight absolute repository directories per host. Use an existing SSH account
and host key already trusted by OpenSSH. Keep real configuration and reports outside the checkout.

```json
{
  "hosts": [
    {
      "host": "example.invalid",
      "user": "reader",
      "repositories": ["/data/example checkout"]
    }
  ]
}
```

```sh
node scripts/ops/ssh-inventory.mjs /path/to/private-inventory.json
```

`host` takes a DNS name or IP address. `port` defaults to 22. The command uses OpenSSH's default trusted
host-key files, SSH agent and default identity files. It skips SSH config files, prompts, agent forwarding
and automatic host-key updates. Use an empty `repositories` array for a host-only sample. `dockerSocket`
defaults to `/var/run/docker.sock`. Supply an absolute socket path for an existing rootless or Docker Desktop
installation if needed.

| Probe | Result |
|---|---|
| Load | One-, five- and fifteen-minute averages from `uptime` |
| Disk | Total, used and available bytes and usage percent for the root filesystem and each configured repository's filesystem |
| Git | Each configured checkout root or bare repository's worktrees and local branches, with commit IDs |
| Docker | ID, name and state for running and stopped containers from the target host's Unix socket |

The collector runs the probes serially. Each SSH invocation has up to 3 seconds and a 64 KiB buffer per
output stream, with up to 12 seconds per host. The timeout bounds the local wait. A transport failure stops
further probes for that host, and the next configured host still runs. Other failures are attached to their
probe, so successful portions remain available. Probe errors use fixed status codes. The report contains
parsed values, and can include private paths, branch names, container names and hostnames.
The report records `startedAt` and `finishedAt` in UTC milliseconds so the
[cleanup proposal preview](cleanup-preview.md) can check freshness.

Exit code 0 means every probe succeeded, 1 means a report has a partial or unavailable result, and 2 means
the inputs are invalid. `missing_tool` indicates a command is absent. `invalid_repository` indicates Git
could not confirm the configured directory as a checkout root or bare repository. `ssh_failed` includes a
key verification failure, denied login or connection failure. `ssh_unavailable` indicates the local SSH
client could not start.

Fixture verification runs from the checkout with `node --test test/ssh-inventory.test.mjs`.
